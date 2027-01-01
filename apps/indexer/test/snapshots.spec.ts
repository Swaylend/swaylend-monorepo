import assert from 'node:assert';
import { TestHelpers } from 'generated';
const { MockDb, Market, Addresses } = TestHelpers;

const ASSET =
  '0x17c2876b5dd4cec132ba8c7b5ea1b38d0522c6c3ca697471242f52f4ab3adbf5';
const ALICE = Addresses.mockAddresses[1];
const FACTOR_SCALE_15 = 10n ** 15n;
const FACTOR_SCALE_18 = 10n ** 18n;
const TAI64_NULL = 2n ** 62n + 10n;
const T0 = 1735689600; // 2025-01-01T00:00:00Z

const at = (e: any, time: number, height: number) => ({
  ...e,
  block: { ...e.block, time, height },
});

const CFG = (over: any = {}) => ({
  base_token: { bits: '0xbase' },
  base_token_decimals: 6,
  base_token_price_feed_id: '0xfeed',
  supply_kink: 0n,
  borrow_kink: 0n,
  supply_per_second_interest_rate_slope_low: 0n,
  supply_per_second_interest_rate_slope_high: 0n,
  supply_per_second_interest_rate_base: 0n,
  borrow_per_second_interest_rate_slope_low: 0n,
  borrow_per_second_interest_rate_slope_high: 0n,
  borrow_per_second_interest_rate_base: 0n,
  store_front_price_factor: 0n,
  base_tracking_index_scale: 0n,
  base_tracking_supply_speed: 0n,
  base_tracking_borrow_speed: 0n,
  base_min_for_rewards: 0n,
  base_borrow_min: 0n,
  target_reserves: 0n,
  ...over,
});

describe('Snapshot entities', () => {
  it('MarketSnapshot: utilization + APR + present value', async () => {
    let db = MockDb.createMockDb();

    const cfg = at(
      Market.MarketConfigurationEvent.mockData({
        market_config: CFG({
          supply_kink: 850000000000000000n,
          borrow_kink: 850000000000000000n,
          supply_per_second_interest_rate_slope_low: 1000000000n,
          borrow_per_second_interest_rate_slope_low: 2000000000n,
          borrow_per_second_interest_rate_base: 500000000n,
        }),
      } as any),
      T0,
      1
    );
    db = await Market.MarketConfigurationEvent.processEvent({
      event: cfg,
      mockDb: db,
    });

    const basic = at(
      Market.MarketBasicEvent.mockData({
        market_basic: {
          base_supply_index: FACTOR_SCALE_15,
          base_borrow_index: FACTOR_SCALE_15,
          tracking_supply_index: 0n,
          tracking_borrow_index: 0n,
          total_supply_base: 1000000n,
          total_borrow_base: 500000n,
          last_accrual_time: TAI64_NULL + BigInt(T0), // already accrued to this block
        },
      } as any),
      T0,
      42
    );
    db = await Market.MarketBasicEvent.processEvent({
      event: basic,
      mockDb: db,
    });

    const snap = db.entities.MarketSnapshot.get(
      `${basic.chainId}_${basic.srcAddress}_2025-01-01`
    );
    console.log('MarketSnapshot', snap);
    assert.ok(snap);
    assert.equal(snap!.blockDate, '2025-01-01');
    assert.equal(snap!.timestamp, T0);
    assert.equal(snap!.totalSupplyBase, 1000000n);
    assert.equal(snap!.totalBorrowBase, 500000n);
    assert.equal(snap!.utilization, FACTOR_SCALE_18 / 2n);
    assert.equal(snap!.supplyApr, 500000000n * 31536000n);
    assert.equal(snap!.borrowApr, 1500000000n * 31536000n);
  });

  it('MarketSnapshot: indices accrue forward to the event block', async () => {
    let db = MockDb.createMockDb();
    const cfg = at(
      Market.MarketConfigurationEvent.mockData({
        market_config: CFG({
          supply_kink: 10n ** 18n,
          borrow_kink: 10n ** 18n,
          supply_per_second_interest_rate_base: 10n ** 12n, // 1e12/1e18 per second
          borrow_per_second_interest_rate_base: 10n ** 12n,
        }),
      } as any),
      T0,
      1
    );
    db = await Market.MarketConfigurationEvent.processEvent({
      event: cfg,
      mockDb: db,
    });

    const basic = at(
      Market.MarketBasicEvent.mockData({
        market_basic: {
          base_supply_index: FACTOR_SCALE_15,
          base_borrow_index: FACTOR_SCALE_15,
          tracking_supply_index: 0n,
          tracking_borrow_index: 0n,
          total_supply_base: 1000000n,
          total_borrow_base: 0n,
          last_accrual_time: TAI64_NULL + BigInt(T0 - 1000), // 1000s stale
        },
      } as any),
      T0,
      42
    );
    db = await Market.MarketBasicEvent.processEvent({
      event: basic,
      mockDb: db,
    });

    const snap = db.entities.MarketSnapshot.get(
      `${basic.chainId}_${basic.srcAddress}_2025-01-01`
    );
    // index grows by index * rate * dt / 1e18 = 1e15 * 1e12 * 1000 / 1e18 = 1e12
    const expectedIndex = FACTOR_SCALE_15 + 10n ** 12n;
    assert.equal(
      snap!.totalSupplyBase,
      (1000000n * expectedIndex) / FACTOR_SCALE_15
    );
    console.log(
      'accrued totalSupplyBase',
      snap!.totalSupplyBase,
      '(un-accrued would be 1000000)'
    );
  });

  it('collateral pool + position snapshots track supply/withdraw/absorb', async () => {
    let db = MockDb.createMockDb();

    const supply = at(
      Market.UserSupplyCollateralEvent.mockData({
        account: { case: 'Address', payload: { bits: ALICE } },
        asset_id: { bits: ASSET },
        amount: 100n,
      } as any),
      T0,
      1
    );
    db = await Market.UserSupplyCollateralEvent.processEvent({
      event: supply,
      mockDb: db,
    });

    const poolId = `${supply.chainId}_${supply.srcAddress}_${ASSET}`;
    const poolSnapId = `${poolId}_2025-01-01`;
    const posSnapId = `${supply.chainId}_${supply.srcAddress}_${ALICE}_${ASSET}_2025-01-01`;

    assert.equal(db.entities.CollateralPool.get(poolId)!.totalAmount, 100n);
    assert.equal(
      db.entities.CollateralPoolSnapshot.get(poolSnapId)!.totalAmount,
      100n
    );
    assert.equal(
      db.entities.CollateralPositionSnapshot.get(posSnapId)!.amount,
      100n
    );

    const withdraw = at(
      Market.UserWithdrawCollateralEvent.mockData({
        account: { case: 'Address', payload: { bits: ALICE } },
        asset_id: { bits: ASSET },
        amount: 40n,
      } as any),
      T0 + 10,
      2
    );
    db = await Market.UserWithdrawCollateralEvent.processEvent({
      event: withdraw,
      mockDb: db,
    });
    assert.equal(db.entities.CollateralPool.get(poolId)!.totalAmount, 60n);
    assert.equal(
      db.entities.CollateralPoolSnapshot.get(poolSnapId)!.totalAmount,
      60n
    );
    assert.equal(
      db.entities.CollateralPositionSnapshot.get(posSnapId)!.amount,
      60n
    );

    // next UTC day gets its own row, previous day keeps its last value
    const withdraw2 = at(
      Market.UserWithdrawCollateralEvent.mockData({
        account: { case: 'Address', payload: { bits: ALICE } },
        asset_id: { bits: ASSET },
        amount: 10n,
      } as any),
      T0 + 86400,
      3
    );
    db = await Market.UserWithdrawCollateralEvent.processEvent({
      event: withdraw2,
      mockDb: db,
    });
    assert.equal(
      db.entities.CollateralPoolSnapshot.get(poolSnapId)!.totalAmount,
      60n
    );
    assert.equal(
      db.entities.CollateralPoolSnapshot.get(`${poolId}_2025-01-02`)!
        .totalAmount,
      50n
    );

    const absorb = at(
      Market.AbsorbCollateralEvent.mockData({
        account: { case: 'Address', payload: { bits: ALICE } },
        asset_id: { bits: ASSET },
        amount: 50n,
        seize_value: 1n,
        decimals: 9,
      } as any),
      T0 + 86400,
      4
    );
    db = await Market.AbsorbCollateralEvent.processEvent({
      event: absorb,
      mockDb: db,
    });
    assert.equal(db.entities.CollateralPool.get(poolId)!.totalAmount, 0n);
    assert.equal(
      db.entities.UserCollateral.get(`${ALICE}-${ASSET}`)!.amount,
      0n
    );
    assert.equal(
      db.entities.CollateralPositionSnapshot.get(
        `${supply.chainId}_${supply.srcAddress}_${ALICE}_${ASSET}_2025-01-02`
      )!.amount,
      0n
    );
  });

  it('BasePositionSnapshot for supplier and borrower', async () => {
    let db = MockDb.createMockDb();
    const I256_INDENT = 2n ** 255n;

    const cfg = at(
      Market.MarketConfigurationEvent.mockData({ market_config: CFG() } as any),
      T0,
      1
    );
    db = await Market.MarketConfigurationEvent.processEvent({
      event: cfg,
      mockDb: db,
    });

    const basic = at(
      Market.MarketBasicEvent.mockData({
        market_basic: {
          base_supply_index: 2n * FACTOR_SCALE_15,
          base_borrow_index: 3n * FACTOR_SCALE_15,
          tracking_supply_index: 0n,
          tracking_borrow_index: 0n,
          total_supply_base: 1000n,
          total_borrow_base: 100n,
          last_accrual_time: TAI64_NULL + BigInt(T0),
        },
      } as any),
      T0,
      1
    );
    db = await Market.MarketBasicEvent.processEvent({
      event: basic,
      mockDb: db,
    });

    const supplier = at(
      Market.UserBasicEvent.mockData({
        account: { case: 'Address', payload: { bits: ALICE } },
        user_basic: {
          principal: { underlying: I256_INDENT + 500n },
          base_tracking_index: 0n,
          base_tracking_accrued: 0n,
        },
      } as any),
      T0,
      2
    );
    db = await Market.UserBasicEvent.processEvent({
      event: supplier,
      mockDb: db,
    });

    const id = `${supplier.chainId}_${supplier.srcAddress}_${ALICE}_2025-01-01`;
    let s = db.entities.BasePositionSnapshot.get(id);
    console.log('BasePositionSnapshot (supplier)', s);
    assert.equal(s!.suppliedAmount, 1000n); // 500 * 2
    assert.equal(s!.borrowedAmount, 0n);

    const borrower = at(
      Market.UserBasicEvent.mockData({
        account: { case: 'Address', payload: { bits: ALICE } },
        user_basic: {
          principal: { underlying: I256_INDENT - 200n },
          base_tracking_index: 0n,
          base_tracking_accrued: 0n,
        },
      } as any),
      T0,
      3
    );
    db = await Market.UserBasicEvent.processEvent({
      event: borrower,
      mockDb: db,
    });
    s = db.entities.BasePositionSnapshot.get(id);
    console.log('BasePositionSnapshot (borrower)', s);
    assert.equal(s!.suppliedAmount, 0n);
    assert.equal(s!.borrowedAmount, 600n); // 200 * 3
    assert.equal(db.entities.User.get(ALICE)!.principal, -200n);
  });
});
