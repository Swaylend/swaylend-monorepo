/**
 * Envio queries backing the market charts.
 *
 * Replaces the Sentio ClickHouse SQL that used to live in
 * `getSingleMarketQuery.ts` / `getMarketsCombinedQuery.ts`. Two differences
 * matter:
 *
 * 1. Snapshots are sparse. The indexer writes a row only on a day the market
 *    saw a relevant event, so a quiet week leaves a gap. The old SQL used
 *    ClickHouse `ORDER BY ... WITH FILL`, which fills gap days with zeros and
 *    drew the pool dropping to nothing and back. We carry the last known value
 *    forward instead.
 *
 * 2. Because of that, a window query alone is not enough: an asset whose
 *    balance last changed before the window starts has no row inside it.
 *    sDAI, for instance, last moved in September 2025. The `*Seed` aliases
 *    fetch the most recent row before the window so such assets start from
 *    their real balance rather than zero.
 */

const SNAPSHOT_FIELDS = `
  blockDate
  totalSupplyBase
  totalBorrowBase
  supplyApr
  borrowApr
`;

export const MARKET_CHART_DOCUMENT = /* GraphQL */ `
  query MarketChart($market: String!, $from: String!) {
    snapshots: MarketSnapshot(
      where: { market: { _eq: $market }, blockDate: { _gte: $from } }
      order_by: { blockDate: asc }
    ) { ${SNAPSHOT_FIELDS} }

    snapshotSeed: MarketSnapshot(
      where: { market: { _eq: $market }, blockDate: { _lt: $from } }
      order_by: { blockDate: desc }
      limit: 1
    ) { ${SNAPSHOT_FIELDS} }

    collateral: CollateralPoolSnapshot(
      where: { market: { _eq: $market }, blockDate: { _gte: $from } }
      order_by: { blockDate: asc }
    ) {
      blockDate
      collateralAsset
      totalAmount
    }

    # One row per asset: its latest state before the window opens.
    collateralSeed: CollateralPoolSnapshot(
      distinct_on: [collateralAsset]
      order_by: [{ collateralAsset: asc }, { blockDate: desc }]
      where: { market: { _eq: $market }, blockDate: { _lt: $from } }
    ) {
      blockDate
      collateralAsset
      totalAmount
    }

    MarketConfiguartion {
      baseTokenDecimals
      baseTokenPriceFeedId
    }

    CollateralAsset {
      id
      decimals
      priceFeedId
    }
  }
`;

export type MarketSnapshotRow = {
  blockDate: string;
  totalSupplyBase: string;
  totalBorrowBase: string;
  supplyApr: string;
  borrowApr: string;
};

export type CollateralSnapshotRow = {
  blockDate: string;
  collateralAsset: string;
  totalAmount: string;
};

export type MarketChartQuery = {
  snapshots: MarketSnapshotRow[];
  snapshotSeed: MarketSnapshotRow[];
  collateral: CollateralSnapshotRow[];
  collateralSeed: CollateralSnapshotRow[];
  MarketConfiguartion: Array<{
    baseTokenDecimals: number;
    baseTokenPriceFeedId: string;
  }>;
  CollateralAsset: Array<{
    id: string;
    decimals: number;
    priceFeedId: string;
  }>;
};
