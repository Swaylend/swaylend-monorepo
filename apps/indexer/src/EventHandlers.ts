import { Market } from 'generated';
import type {
  MarketConfiguartion,
  MarketState,
  handlerContext,
} from 'generated';

const MARKET_ID = 'MARKET_ID';
const PUASE_CONFIGURATION_ID = 'PUASE_CONFIGURATION_ID';
const MARKET_CONFIGURATION_ID = 'MARKET_CONFIGURATION_ID';

const I256_INDENT = 2n ** 255n;

const FACTOR_SCALE_15 = 10n ** 15n;
const FACTOR_SCALE_18 = 10n ** 18n;
const SECONDS_PER_YEAR = 365n * 24n * 60n * 60n;

// Fuel stores `last_accrual_time` as a TAI64 timestamp, while `event.block.time`
// is unix seconds. TAI64_NULL is the offset between the two.
const TAI64_NULL = 2n ** 62n + 10n;

/////////////////////////////////////////////////
// Interest rate maths (ported from the market //
// contract / the old Sentio processor)        //
/////////////////////////////////////////////////

// Per-second borrow rate, scaled by 1e18. Kink model.
const getBorrowRate = (
  marketConfiguration: MarketConfiguartion,
  utilization: bigint
): bigint => {
  if (utilization <= marketConfiguration.borrowKink) {
    return (
      marketConfiguration.borrowPerSecondInterestRateBase +
      (marketConfiguration.borrowPerSecondInterestRateSlopeLow * utilization) /
        FACTOR_SCALE_18
    );
  }

  return (
    marketConfiguration.borrowPerSecondInterestRateBase +
    (marketConfiguration.borrowPerSecondInterestRateSlopeLow *
      marketConfiguration.borrowKink) /
      FACTOR_SCALE_18 +
    (marketConfiguration.borrowPerSecondInterestRateSlopeHigh *
      (utilization - marketConfiguration.borrowKink)) /
      FACTOR_SCALE_18
  );
};

// Per-second supply rate, scaled by 1e18. Kink model.
const getSupplyRate = (
  marketConfiguration: MarketConfiguartion,
  utilization: bigint
): bigint => {
  if (utilization <= marketConfiguration.supplyKink) {
    return (
      marketConfiguration.supplyPerSecondInterestRateBase +
      (marketConfiguration.supplyPerSecondInterestRateSlopeLow * utilization) /
        FACTOR_SCALE_18
    );
  }

  return (
    marketConfiguration.supplyPerSecondInterestRateBase +
    (marketConfiguration.supplyPerSecondInterestRateSlopeLow *
      marketConfiguration.supplyKink) /
      FACTOR_SCALE_18 +
    (marketConfiguration.supplyPerSecondInterestRateSlopeHigh *
      (utilization - marketConfiguration.supplyKink)) /
      FACTOR_SCALE_18
  );
};

// Annualise a per-second rate. Result is a fraction scaled by 1e18,
// i.e. 1e18 == 100%. (The Sentio version returned a percentage BigDecimal;
// we keep full precision as a BigInt and let the consumer divide.)
const getApr = (ratePerSecond: bigint): bigint =>
  ratePerSecond * SECONDS_PER_YEAR;

// Principal -> present value, in raw token units.
const getPresentValue = (principal: bigint, index: bigint): bigint =>
  (principal * index) / FACTOR_SCALE_15;

// Utilization as a fraction scaled by 1e18. Takes principal totals.
const getUtilization = (
  totalSupplyBase: bigint,
  totalBorrowBase: bigint,
  baseSupplyIndex: bigint,
  baseBorrowIndex: bigint
): bigint => {
  const presentValueSupply = getPresentValue(totalSupplyBase, baseSupplyIndex);
  const presentValueBorrow = getPresentValue(totalBorrowBase, baseBorrowIndex);

  if (presentValueSupply === 0n) {
    return 0n;
  }

  return (presentValueBorrow * FACTOR_SCALE_18) / presentValueSupply;
};

// Accrue the supply/borrow indices forward from the market's last accrual time
// to the current block. Pure: the accrued values are used for the snapshot only
// and are never written back to MarketState (the contract owns that).
const accrueIndices = (
  marketState: MarketState,
  marketConfiguration: MarketConfiguartion,
  blockTime: number
): { baseSupplyIndex: bigint; baseBorrowIndex: bigint } => {
  let baseSupplyIndex = marketState.baseSupplyIndex;
  let baseBorrowIndex = marketState.baseBorrowIndex;

  const now = TAI64_NULL + BigInt(blockTime);
  const lastAccrualTime = marketState.lastAccrualTime;

  // lastAccrualTime === 0 means the market has never accrued yet.
  if (lastAccrualTime >= TAI64_NULL && now > lastAccrualTime) {
    const timeElapsed = now - lastAccrualTime;

    const utilization = getUtilization(
      marketState.totalSupplyBase,
      marketState.totalBorrowBase,
      baseSupplyIndex,
      baseBorrowIndex
    );

    const supplyRate = getSupplyRate(marketConfiguration, utilization);
    const borrowRate = getBorrowRate(marketConfiguration, utilization);

    baseSupplyIndex +=
      (baseSupplyIndex * supplyRate * timeElapsed) / FACTOR_SCALE_18;
    baseBorrowIndex +=
      (baseBorrowIndex * borrowRate * timeElapsed) / FACTOR_SCALE_18;
  }

  return { baseSupplyIndex, baseBorrowIndex };
};

/////////////////////
// Snapshot writers //
/////////////////////

// UTC calendar day of a unix-seconds timestamp, as YYYY-MM-DD.
const getBlockDate = (timestamp: number): string =>
  new Date(timestamp * 1000).toISOString().slice(0, 10);

const collateralPoolId = (
  chainId: number,
  market: string,
  assetId: string
): string => `${chainId}_${market}_${assetId}`;

// MarketSnapshot: `{chainId}_{market}_{YYYY-MM-DD}`
const writeMarketSnapshot = (
  context: handlerContext,
  chainId: number,
  market: string,
  blockTime: number,
  marketState: MarketState,
  marketConfiguration: MarketConfiguartion | undefined
): void => {
  // Without the market configuration there are no rate parameters, so APR and
  // utilization cannot be derived. Skip rather than write placeholder values.
  if (!marketConfiguration) return;

  const { baseSupplyIndex, baseBorrowIndex } = accrueIndices(
    marketState,
    marketConfiguration,
    blockTime
  );

  const utilization = getUtilization(
    marketState.totalSupplyBase,
    marketState.totalBorrowBase,
    baseSupplyIndex,
    baseBorrowIndex
  );

  const blockDate = getBlockDate(blockTime);

  context.MarketSnapshot.set({
    id: `${chainId}_${market}_${blockDate}`,
    blockDate,
    timestamp: blockTime,
    market,
    totalSupplyBase: getPresentValue(
      marketState.totalSupplyBase,
      baseSupplyIndex
    ),
    totalBorrowBase: getPresentValue(
      marketState.totalBorrowBase,
      baseBorrowIndex
    ),
    supplyApr: getApr(getSupplyRate(marketConfiguration, utilization)),
    borrowApr: getApr(getBorrowRate(marketConfiguration, utilization)),
    utilization,
  });
};

// BasePositionSnapshot: `{chainId}_{market}_{user}_{YYYY-MM-DD}`
const writeBasePositionSnapshot = (
  context: handlerContext,
  chainId: number,
  market: string,
  blockTime: number,
  user: string,
  principal: bigint,
  marketState: MarketState | undefined,
  marketConfiguration: MarketConfiguartion | undefined
): void => {
  // Present value needs the market indices; skip if the market hasn't been seen.
  if (!marketState || !marketConfiguration) return;

  const { baseSupplyIndex, baseBorrowIndex } = accrueIndices(
    marketState,
    marketConfiguration,
    blockTime
  );

  const isNegative = principal < 0n;
  const absPrincipal = isNegative ? -principal : principal;
  const presentValue = getPresentValue(
    absPrincipal,
    isNegative ? baseBorrowIndex : baseSupplyIndex
  );

  const blockDate = getBlockDate(blockTime);

  context.BasePositionSnapshot.set({
    id: `${chainId}_${market}_${user}_${blockDate}`,
    blockDate,
    timestamp: blockTime,
    user,
    market,
    suppliedAmount: isNegative ? 0n : presentValue,
    borrowedAmount: isNegative ? presentValue : 0n,
  });
};

// CollateralPool (running total) + CollateralPoolSnapshot
// (`{chainId}_{market}_{asset}_{YYYY-MM-DD}`).
const applyCollateralPoolDelta = (
  context: handlerContext,
  chainId: number,
  market: string,
  blockTime: number,
  collateralAsset: string,
  previousTotal: bigint,
  delta: bigint
): void => {
  const totalAmount = previousTotal + delta;

  context.CollateralPool.set({
    id: collateralPoolId(chainId, market, collateralAsset),
    market,
    collateralAsset,
    totalAmount,
  });

  const blockDate = getBlockDate(blockTime);

  context.CollateralPoolSnapshot.set({
    id: `${chainId}_${market}_${collateralAsset}_${blockDate}`,
    blockDate,
    timestamp: blockTime,
    market,
    collateralAsset,
    totalAmount,
  });
};

// CollateralPositionSnapshot: `{chainId}_{market}_{user}_{asset}_{YYYY-MM-DD}`
const writeCollateralPositionSnapshot = (
  context: handlerContext,
  chainId: number,
  market: string,
  blockTime: number,
  user: string,
  collateralAsset: string,
  amount: bigint
): void => {
  const blockDate = getBlockDate(blockTime);

  context.CollateralPositionSnapshot.set({
    id: `${chainId}_${market}_${user}_${collateralAsset}_${blockDate}`,
    blockDate,
    timestamp: blockTime,
    user,
    market,
    collateralAsset,
    amount,
  });
};

// Add Collateral Asset
Market.CollateralAssetAdded.handler(async ({ event, context }) => {
  const assetId = event.params.asset_id.bits;

  context.CollateralAsset.set({
    id: assetId,
    priceFeedId: event.params.configuration.price_feed_id,
    decimals: event.params.configuration.decimals,
    borrowCollateralFactor: event.params.configuration.borrow_collateral_factor,
    liquidateCollateralFactor:
      event.params.configuration.liquidate_collateral_factor,
    liquidationPenalty: event.params.configuration.liquidation_penalty,
    supplyCap: event.params.configuration.supply_cap,
    paused: event.params.configuration.paused,
  });
});

// Update collateral asset
Market.CollateralAssetUpdated.handler(async ({ event, context }) => {
  const assetId = event.params.asset_id.bits;

  context.CollateralAsset.set({
    id: assetId,
    priceFeedId: event.params.configuration.price_feed_id,
    decimals: event.params.configuration.decimals,
    borrowCollateralFactor: event.params.configuration.borrow_collateral_factor,
    liquidateCollateralFactor:
      event.params.configuration.liquidate_collateral_factor,
    liquidationPenalty: event.params.configuration.liquidation_penalty,
    supplyCap: event.params.configuration.supply_cap,
    paused: event.params.configuration.paused,
  });
});

// Pause Collateral Asset
Market.CollateralAssetPaused.handlerWithLoader({
  loader: async ({ event, context }) => {
    const assetId = event.params.asset_id.bits;
    return { collateralAsset: await context.CollateralAsset.get(assetId) };
  },
  handler: async ({ event, context, loaderReturn }) => {
    const { collateralAsset } = loaderReturn;

    if (collateralAsset) {
      context.CollateralAsset.set({
        ...collateralAsset,
        paused: true,
      });
    }
  },
});

// Resume Collateral Asset
Market.CollateralAssetResumed.handlerWithLoader({
  loader: async ({ event, context }) => {
    const assetId = event.params.asset_id.bits;
    return { collateralAsset: await context.CollateralAsset.get(assetId) };
  },
  handler: async ({ event, context, loaderReturn }) => {
    const { collateralAsset } = loaderReturn;

    if (collateralAsset) {
      context.CollateralAsset.set({
        ...collateralAsset,
        paused: false,
      });
    }
  },
});

// User Basic Event
Market.UserBasicEvent.handlerWithLoader({
  loader: async ({ event, context }) => {
    // TODO: Verify if this needs to be handled differently
    // case -> address or contractId
    const address = event.params.account.payload.bits;

    const [user, marketState, marketConfiguration] = await Promise.all([
      context.User.get(address),
      context.MarketState.get(MARKET_ID),
      context.MarketConfiguartion.get(MARKET_CONFIGURATION_ID),
    ]);

    return { user, marketState, marketConfiguration };
  },
  handler: async ({ event, context, loaderReturn }) => {
    const { user, marketState, marketConfiguration } = loaderReturn;

    const principalValue =
      event.params.user_basic.principal.underlying - I256_INDENT;

    const address = event.params.account.payload.bits;

    if (!user) {
      context.User.set({
        id: address,
        address: address,
        principal: principalValue,
        baseTrackingIndex: event.params.user_basic.base_tracking_index,
        baseTrackingAccrued: event.params.user_basic.base_tracking_accrued,
        totalCollateralBought: BigInt(0),
        totalValueLiquidated: BigInt(0),
      });
    } else {
      context.User.set({
        ...user,
        principal: principalValue,
        baseTrackingIndex: event.params.user_basic.base_tracking_index,
        baseTrackingAccrued: event.params.user_basic.base_tracking_accrued,
      });
    }

    writeBasePositionSnapshot(
      context,
      event.chainId,
      event.srcAddress,
      event.block.time,
      address,
      principalValue,
      marketState,
      marketConfiguration
    );
  },
});

// Market Basic Event
Market.MarketBasicEvent.handlerWithLoader({
  loader: async ({ context }) => {
    return {
      marketConfiguration: await context.MarketConfiguartion.get(
        MARKET_CONFIGURATION_ID
      ),
    };
  },
  handler: async ({ event, context, loaderReturn }) => {
    const { marketConfiguration } = loaderReturn;

    const marketState: MarketState = {
      id: MARKET_ID,
      baseBorrowIndex: event.params.market_basic.base_borrow_index,
      baseSupplyIndex: event.params.market_basic.base_supply_index,
      lastAccrualTime: event.params.market_basic.last_accrual_time,
      totalBorrowBase: event.params.market_basic.total_borrow_base,
      totalSupplyBase: event.params.market_basic.total_supply_base,
      trackingBorrowIndex: event.params.market_basic.tracking_borrow_index,
      trackingSupplyIndex: event.params.market_basic.tracking_supply_index,
    };

    context.MarketState.set(marketState);

    writeMarketSnapshot(
      context,
      event.chainId,
      event.srcAddress,
      event.block.time,
      marketState,
      marketConfiguration
    );
  },
});

// User Collateral Events
Market.UserSupplyCollateralEvent.handlerWithLoader({
  loader: async ({ event, context }) => {
    const address = event.params.account.payload.bits;
    const assetId = event.params.asset_id.bits;

    const userCollateralId = `${address}-${assetId}`;

    const [userCollateral, user, collateralPool] = await Promise.all([
      context.UserCollateral.get(userCollateralId),
      context.User.get(address),
      context.CollateralPool.get(
        collateralPoolId(event.chainId, event.srcAddress, assetId)
      ),
    ]);

    return {
      userCollateral,
      user,
      collateralPool,
    };
  },
  handler: async ({ event, context, loaderReturn }) => {
    const { userCollateral, user, collateralPool } = loaderReturn;
    const id = `${event.transaction.id}_${event.logIndex}`;
    const address = event.params.account.payload.bits;
    const assetId = event.params.asset_id.bits;

    // Create user if it doesn't exist
    if (!user) {
      context.User.set({
        id: address,
        address: address,
        principal: BigInt(0),
        baseTrackingIndex: BigInt(0),
        baseTrackingAccrued: BigInt(0),
        totalCollateralBought: BigInt(0),
        totalValueLiquidated: BigInt(0),
      });
    }

    context.UserCollateralEvent.set({
      id,
      user_id: address,
      collateralAsset_id: assetId,
      amount: event.params.amount,
      actionType: 'Supply',
      timestamp: event.block.time,
      transactionHash: event.transaction.id,
      blockNumber: event.block.height,
    });

    // Also update the many-to-many relationship
    const userCollateralId = `${address}-${assetId}`;

    const previousAmount = userCollateral ? userCollateral.amount : 0n;
    const newAmount = previousAmount + event.params.amount;

    context.UserCollateral.set({
      id: userCollateralId,
      user_id: address,
      collateralAsset_id: assetId,
      amount: newAmount,
    });

    applyCollateralPoolDelta(
      context,
      event.chainId,
      event.srcAddress,
      event.block.time,
      assetId,
      collateralPool ? collateralPool.totalAmount : 0n,
      newAmount - previousAmount
    );

    writeCollateralPositionSnapshot(
      context,
      event.chainId,
      event.srcAddress,
      event.block.time,
      address,
      assetId,
      newAmount
    );
  },
});

Market.UserWithdrawCollateralEvent.handlerWithLoader({
  loader: async ({ event, context }) => {
    const address = event.params.account.payload.bits;
    const assetId = event.params.asset_id.bits;
    const userCollateralId = `${address}-${assetId}`;

    const [userCollateral, collateralPool] = await Promise.all([
      context.UserCollateral.get(userCollateralId),
      context.CollateralPool.get(
        collateralPoolId(event.chainId, event.srcAddress, assetId)
      ),
    ]);

    return { userCollateral, collateralPool };
  },
  handler: async ({ event, context, loaderReturn }) => {
    const { userCollateral, collateralPool } = loaderReturn;

    const id = `${event.transaction.id}_${event.logIndex}`;
    const address = event.params.account.payload.bits;
    const assetId = event.params.asset_id.bits;

    context.UserCollateralEvent.set({
      id,
      user_id: address,
      collateralAsset_id: assetId,
      amount: event.params.amount,
      actionType: 'Withdraw',
      timestamp: event.block.time,
      transactionHash: event.transaction.id,
      blockNumber: event.block.height,
    });

    // Also update the many-to-many relationship
    const userCollateralId = `${address}-${assetId}`;

    const previousAmount = userCollateral ? userCollateral.amount : 0n;
    // NOTE: pre-existing behaviour - when the UserCollateral row is missing the
    // withdrawn amount is stored as-is rather than subtracted. Kept unchanged so
    // the pool total stays equal to the sum of UserCollateral amounts.
    const newAmount = userCollateral
      ? previousAmount - event.params.amount
      : event.params.amount;

    context.UserCollateral.set({
      id: userCollateralId,
      user_id: address,
      collateralAsset_id: assetId,
      amount: newAmount,
    });

    applyCollateralPoolDelta(
      context,
      event.chainId,
      event.srcAddress,
      event.block.time,
      assetId,
      collateralPool ? collateralPool.totalAmount : 0n,
      newAmount - previousAmount
    );

    writeCollateralPositionSnapshot(
      context,
      event.chainId,
      event.srcAddress,
      event.block.time,
      address,
      assetId,
      newAmount
    );
  },
});

// User Base Asset Events
Market.UserSupplyBaseEvent.handler(async ({ event, context }) => {
  const id = `${event.transaction.id}_${event.logIndex}`;
  const address = event.params.account.payload.bits;

  if (event.params.repay_amount > 0) {
    context.UserBaseEvent.set({
      id: `${id}_1`,
      user_id: address,
      amount: event.params.repay_amount,
      actionType: 'Repay',
      timestamp: event.block.time,
      transactionHash: event.transaction.id,
      blockNumber: event.block.height,
    });
  }

  if (event.params.supply_amount > 0) {
    context.UserBaseEvent.set({
      id: `${id}_2`,
      user_id: address,
      amount: event.params.supply_amount,
      actionType: 'Supply',
      timestamp: event.block.time,
      transactionHash: event.transaction.id,
      blockNumber: event.block.height,
    });
  }
});

Market.UserWithdrawBaseEvent.handler(async ({ event, context }) => {
  const id = `${event.transaction.id}_${event.logIndex}`;
  const address = event.params.account.payload.bits;

  if (event.params.withdraw_amount > 0) {
    context.UserBaseEvent.set({
      id: `${id}_1`,
      user_id: address,
      amount: event.params.withdraw_amount,
      actionType: 'Withdraw',
      timestamp: event.block.time,
      transactionHash: event.transaction.id,
      blockNumber: event.block.height,
    });
  }

  if (event.params.borrow_amount > 0) {
    context.UserBaseEvent.set({
      id: `${id}_2`,
      user_id: address,
      amount: event.params.borrow_amount,
      actionType: 'Borrow',
      timestamp: event.block.time,
      transactionHash: event.transaction.id,
      blockNumber: event.block.height,
    });
  }
});

// Liquidation Events
Market.UserLiquidatedEvent.handlerWithLoader({
  loader: async ({ event, context }) => {
    const address = event.params.liquidator.payload.bits;
    const liquidatorId = `${address}`;
    return { liquidator: await context.User.get(liquidatorId) };
  },
  handler: async ({ event, context, loaderReturn }) => {
    const id = `${event.transaction.id}_${event.logIndex}`;
    const address = event.params.liquidator.payload.bits;

    const { liquidator } = loaderReturn;

    // Create liquidator if it doesn't exist
    if (!liquidator) {
      context.User.set({
        id: address,
        address: address,
        principal: BigInt(0),
        baseTrackingIndex: BigInt(0),
        baseTrackingAccrued: BigInt(0),
        totalCollateralBought: BigInt(0),
        totalValueLiquidated: BigInt(event.params.total_base_value),
      });
    } else {
      // Update liquidator
      context.User.set({
        ...liquidator,
        totalValueLiquidated:
          liquidator.totalValueLiquidated + event.params.total_base_value,
      });
    }

    context.LiquidationEvent.set({
      id,
      liquidator_id: address,
      liquidated_id: event.params.account.payload.bits,
      basePaidOut: event.params.base_paid_out,
      basePaidOutValue: event.params.base_paid_out_value,
      totalBase: event.params.total_base,
      totalBaseValue: event.params.total_base_value,
      decimals: event.params.decimals,
      timestamp: event.block.time,
      transactionHash: event.transaction.id,
      blockNumber: event.block.height,
    });
  },
});

Market.AbsorbCollateralEvent.handlerWithLoader({
  loader: async ({ event, context }) => {
    const address = event.params.account.payload.bits;
    const assetId = event.params.asset_id.bits;
    const userCollateralId = `${address}-${assetId}`;

    const [userCollateral, collateralPool] = await Promise.all([
      context.UserCollateral.get(userCollateralId),
      context.CollateralPool.get(
        collateralPoolId(event.chainId, event.srcAddress, assetId)
      ),
    ]);

    return { userCollateral, collateralPool };
  },
  handler: async ({ event, context, loaderReturn }) => {
    const { userCollateral, collateralPool } = loaderReturn;

    const id = `${event.transaction.id}_${event.logIndex}`;
    const address = event.params.account.payload.bits;
    const assetId = event.params.asset_id.bits;

    context.AbsorbCollateralEvent.set({
      id,
      user_id: address,
      collateralAsset_id: assetId,
      amount: event.params.amount,
      seizeValue: event.params.seize_value,
      decimals: event.params.decimals,
      timestamp: event.block.time,
      transactionHash: event.transaction.id,
      blockNumber: event.block.height,
    });

    // Also update the many-to-many relationship
    const userCollateralId = `${address}-${assetId}`;
    const previousAmount = userCollateral ? userCollateral.amount : 0n;

    context.UserCollateral.set({
      id: userCollateralId,
      user_id: address,
      collateralAsset_id: assetId,
      amount: BigInt(0),
    });

    applyCollateralPoolDelta(
      context,
      event.chainId,
      event.srcAddress,
      event.block.time,
      assetId,
      collateralPool ? collateralPool.totalAmount : 0n,
      -previousAmount
    );

    writeCollateralPositionSnapshot(
      context,
      event.chainId,
      event.srcAddress,
      event.block.time,
      address,
      assetId,
      BigInt(0)
    );
  },
});

// Buy Collateral Event
Market.BuyCollateralEvent.handlerWithLoader({
  loader: async ({ event, context }) => {
    const address = event.params.caller.payload.bits;
    return { user: await context.User.get(address) };
  },
  handler: async ({ event, context, loaderReturn }) => {
    const id = `${event.transaction.id}_${event.logIndex}`;

    const { user } = loaderReturn;
    const address = event.params.caller.payload.bits;

    // Create user if it doesn't exist
    if (!user) {
      context.User.set({
        id: address,
        address: address,
        principal: BigInt(0),
        baseTrackingIndex: BigInt(0),
        baseTrackingAccrued: BigInt(0),
        totalCollateralBought: event.params.price,
        totalValueLiquidated: BigInt(0),
      });
    } else {
      // Update user
      context.User.set({
        ...user,
        totalCollateralBought: user.totalCollateralBought + event.params.price,
      });
    }

    context.BuyCollateralEvent.set({
      id,
      user_id: address,
      recipient: event.params.recipient.payload.bits,
      collateralAsset_id: event.params.asset_id.bits,
      amount: event.params.amount,
      price: event.params.price,
      timestamp: event.block.time,
      transactionHash: event.transaction.id,
      blockNumber: event.block.height,
    });
  },
});

// Reserves Withdrawn Event
Market.ReservesWithdrawnEvent.handler(async ({ event, context }) => {
  const id = `${event.transaction.id}_${event.logIndex}`;

  context.ReservesWithdrawnEvent.set({
    id,
    recipient: event.params.to.payload.bits,
    caller: event.params.caller.payload.bits,
    amount: event.params.amount,
    timestamp: event.block.time,
  });
});

// Pause Configuration Event
Market.PauseConfigurationEvent.handler(async ({ event, context }) => {
  const pauseConfiguration = event.params.pause_config;

  context.PauseConfiguration.set({
    id: PUASE_CONFIGURATION_ID,
    supplyPaused: pauseConfiguration.supply_paused,
    withdrawPaused: pauseConfiguration.withdraw_paused,
    absorbPaused: pauseConfiguration.absorb_paused,
    buyPaused: pauseConfiguration.buy_paused,
  });
});

// Market Configuration Event
Market.MarketConfigurationEvent.handlerWithLoader({
  loader: async ({ context }) => {
    return { marketState: await context.MarketState.get(MARKET_ID) };
  },
  handler: async ({ event, context, loaderReturn }) => {
    const { marketState } = loaderReturn;
    const marketConfiguration = event.params.market_config;

    const nextConfiguration: MarketConfiguartion = {
      id: MARKET_CONFIGURATION_ID,
      baseToken: marketConfiguration.base_token.bits,
      baseTokenDecimals: marketConfiguration.base_token_decimals,
      baseTokenPriceFeedId: marketConfiguration.base_token_price_feed_id,
      supplyKink: marketConfiguration.supply_kink,
      borrowKink: marketConfiguration.borrow_kink,
      supplyPerSecondInterestRateSlopeLow:
        marketConfiguration.supply_per_second_interest_rate_slope_low,
      supplyPerSecondInterestRateSlopeHigh:
        marketConfiguration.supply_per_second_interest_rate_slope_high,
      supplyPerSecondInterestRateBase:
        marketConfiguration.supply_per_second_interest_rate_base,
      borrowPerSecondInterestRateSlopeLow:
        marketConfiguration.borrow_per_second_interest_rate_slope_low,
      borrowPerSecondInterestRateSlopeHigh:
        marketConfiguration.borrow_per_second_interest_rate_slope_high,
      borrowPerSecondInterestRateBase:
        marketConfiguration.borrow_per_second_interest_rate_base,
      storeFrontPriceFactor: marketConfiguration.store_front_price_factor,
      baseTrackingIndexScale: marketConfiguration.base_tracking_index_scale,
      baseTrackingSupplySpeed: marketConfiguration.base_tracking_supply_speed,
      baseTrackingBorrowSpeed: marketConfiguration.base_tracking_borrow_speed,
      baseMinForRewards: marketConfiguration.base_min_for_rewards,
      baseBorrowMin: marketConfiguration.base_borrow_min,
      targetReserves: marketConfiguration.target_reserves,
    };

    context.MarketConfiguartion.set(nextConfiguration);

    // Rate parameters changed - refresh the day's market snapshot.
    if (marketState) {
      writeMarketSnapshot(
        context,
        event.chainId,
        event.srcAddress,
        event.block.time,
        marketState,
        nextConfiguration
      );
    }
  },
});
