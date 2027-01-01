import { appConfig } from '@/configs';
import BigNumber from 'bignumber.js';

/**
 * Upper bound on how many events of each kind we pull per market.
 *
 * Unlike the old Sentio SQL, the transaction list is assembled from two
 * separate Envio entities (`UserBaseEvent` and `UserCollateralEvent`) that have
 * to be interleaved by timestamp, which cannot be expressed as a single
 * server-side `LIMIT`/`OFFSET`. We therefore fetch the user's events and
 * paginate client-side; this cap keeps the request bounded.
 */
export const MAX_USER_EVENTS_PER_ENTITY = 1000;

export const GetUserTransactionEventsDocument = /* GraphQL */ `
  query GetUserTransactionEvents($account: String!, $limit: Int!) {
    MarketConfiguartion {
      baseTokenDecimals
    }
    UserBaseEvent(
      where: { user_id: { _eq: $account }, amount: { _gt: 0 } }
      order_by: [{ timestamp: desc }, { id: desc }]
      limit: $limit
    ) {
      id
      amount
      actionType
      timestamp
      transactionHash
    }
    UserCollateralEvent(
      where: { user_id: { _eq: $account }, amount: { _gt: 0 } }
      order_by: [{ timestamp: desc }, { id: desc }]
      limit: $limit
    ) {
      id
      amount
      actionType
      timestamp
      transactionHash
      collateralAsset_id
      collateralAsset {
        decimals
      }
    }
  }
`;

type BaseEventRow = {
  id: string;
  amount: string;
  actionType: string;
  timestamp: number;
  transactionHash?: string | null;
};

type CollateralEventRow = BaseEventRow & {
  collateralAsset_id: string;
  collateralAsset?: { decimals: number } | null;
};

type GetUserTransactionEventsQuery = {
  MarketConfiguartion: Array<{ baseTokenDecimals: number }>;
  UserBaseEvent: BaseEventRow[];
  UserCollateralEvent: CollateralEventRow[];
};

export type UserTransactionEvent = {
  id: string;
  market: string;
  timestamp: number;
  transactionHash: string;
  /** Asset symbol, e.g. `USDC`. Falls back to the raw asset id when unknown. */
  token: string;
  /** Decimal-normalized token amount, as a plain string. */
  amount: string;
  /** `Supply` | `Withdraw` | `Borrow` | `Repay` */
  eventType: string;
};

/**
 * Every event entity is keyed `{transactionId}_{logIndex}` (base events add a
 * `_1`/`_2` suffix when one log produces two events), so the transaction hash
 * is recoverable from the id if the indexer has not yet been redeployed with
 * the explicit `transactionHash` column.
 */
const transactionHashOf = (row: BaseEventRow) =>
  row.transactionHash ?? row.id.split('_')[0];

/**
 * Envio stores raw on-chain amounts, so normalize with the asset's decimals.
 * `toFixed()` (rather than `toString()`) keeps very small/large values out of
 * exponential notation.
 */
const normalizeAmount = (amount: string, decimals?: number | null) => {
  const value = BigNumber(amount);
  if (value.isNaN()) return '0';
  if (decimals == null) return value.toFixed();
  return value.shiftedBy(-decimals).toFixed();
};

export const getUserTransactions = async (
  account: string,
  market: string
): Promise<UserTransactionEvent[]> => {
  const url = appConfig.markets[market]?.graphqlUrl;

  if (!url) return [];

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      query: GetUserTransactionEventsDocument,
      variables: {
        account,
        limit: MAX_USER_EVENTS_PER_ENTITY,
      },
    }),
  });

  if (!response.ok) {
    throw new Error('Failed to fetch transaction history.');
  }

  const jsonResponse = await response.json();

  if (!jsonResponse.data) {
    throw new Error('Failed to fetch transaction history.');
  }

  const data = jsonResponse.data as GetUserTransactionEventsQuery;

  const baseTokenDecimals = data.MarketConfiguartion?.[0]?.baseTokenDecimals;

  const baseEvents: UserTransactionEvent[] = (data.UserBaseEvent ?? []).map(
    (row) => ({
      id: row.id,
      market,
      timestamp: row.timestamp,
      transactionHash: transactionHashOf(row),
      // The market key is the base asset symbol (e.g. `USDC`).
      token: market,
      amount: normalizeAmount(row.amount, baseTokenDecimals),
      eventType: row.actionType,
    })
  );

  const collateralEvents: UserTransactionEvent[] = (
    data.UserCollateralEvent ?? []
  ).map((row) => ({
    id: row.id,
    market,
    timestamp: row.timestamp,
    transactionHash: transactionHashOf(row),
    token: appConfig.assets[row.collateralAsset_id] ?? row.collateralAsset_id,
    amount: normalizeAmount(row.amount, row.collateralAsset?.decimals),
    eventType: row.actionType,
  }));

  return [...baseEvents, ...collateralEvents];
};
