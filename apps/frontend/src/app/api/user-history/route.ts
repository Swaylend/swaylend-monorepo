import { appConfig } from '@/configs';
import {
  fetchDailyCloses,
  priceOn,
  storkAssetFor,
  toUsd,
} from '@/lib/prices/history';
import {
  alignToDays,
  dayRange,
  daysBefore,
  groupBy,
  utcDayStart,
  utcToday,
} from '@/lib/charts/series';
import { type NextRequest, NextResponse } from 'next/server';

/**
 * Daily USD history of one user's position, for the portfolio chart.
 *
 * This used to be a Sentio ClickHouse query issued straight from the browser
 * (`useUserHistory`), which meant the Sentio key shipped in the bundle as a
 * NEXT_PUBLIC_ variable. Sentio is gone, and its replacement - raw amounts
 * from Envio priced with Stork daily closes - needs the Stork credential, so
 * the work moved server-side and the browser calls this route instead.
 */

export const dynamic = 'force-dynamic';

/** Matches the old query's `INTERVAL 6 DAY`, i.e. seven days inclusive. */
const HISTORY_WINDOW_DAYS = 6;

/** Fuel addresses are b256: 0x + 64 hex digits. */
const ACCOUNT_PATTERN = /^0x[0-9a-f]{64}$/;

const USER_HISTORY_DOCUMENT = /* GraphQL */ `
  query UserHistory($user: String!, $market: String!, $from: String!) {
    base: BasePositionSnapshot(
      where: {
        user: { _eq: $user }
        market: { _eq: $market }
        blockDate: { _gte: $from }
      }
      order_by: { blockDate: asc }
    ) {
      blockDate
      suppliedAmount
      borrowedAmount
    }

    baseSeed: BasePositionSnapshot(
      where: {
        user: { _eq: $user }
        market: { _eq: $market }
        blockDate: { _lt: $from }
      }
      order_by: { blockDate: desc }
      limit: 1
    ) {
      blockDate
      suppliedAmount
      borrowedAmount
    }

    collateral: CollateralPositionSnapshot(
      where: {
        user: { _eq: $user }
        market: { _eq: $market }
        blockDate: { _gte: $from }
      }
      order_by: { blockDate: asc }
    ) {
      blockDate
      collateralAsset
      amount
    }

    collateralSeed: CollateralPositionSnapshot(
      distinct_on: [collateralAsset]
      order_by: [{ collateralAsset: asc }, { blockDate: desc }]
      where: {
        user: { _eq: $user }
        market: { _eq: $market }
        blockDate: { _lt: $from }
      }
    ) {
      blockDate
      collateralAsset
      amount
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

type BaseRow = {
  blockDate: string;
  suppliedAmount: string;
  borrowedAmount: string;
};

type CollateralRow = {
  blockDate: string;
  collateralAsset: string;
  amount: string;
};

type UserHistoryQuery = {
  base: BaseRow[];
  baseSeed: BaseRow[];
  collateral: CollateralRow[];
  collateralSeed: CollateralRow[];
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

export async function GET(request: NextRequest) {
  if (!process.env.STORK_API_KEY) {
    return NextResponse.json(
      { error: 'Pricing is not configured' },
      { status: 503 }
    );
  }

  const account = request.nextUrl.searchParams.get('account')?.toLowerCase();
  if (!account || !ACCOUNT_PATTERN.test(account)) {
    return NextResponse.json({ error: 'Invalid account' }, { status: 400 });
  }

  const today = utcToday();
  const from = daysBefore(today, HISTORY_WINDOW_DAYS);
  const days = dayRange(from, today);

  // Testnet has no indexer deployment and its markets carry an empty
  // graphqlUrl; fetching that throws `Failed to parse URL from `, which reads
  // like a bug rather than a missing deployment.
  const markets = Object.values(appConfig.markets).filter(
    (market) => market.graphqlUrl
  );

  if (markets.length === 0) {
    return NextResponse.json(
      { error: 'No indexer is configured for this environment' },
      { status: 503 }
    );
  }

  try {
    const fetched = await Promise.all(
      markets.map(async (market) => {
        const response = await fetch(market.graphqlUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query: USER_HISTORY_DOCUMENT,
            variables: {
              user: account,
              market: market.marketAddress,
              from,
            },
          }),
          cache: 'no-store',
          signal: AbortSignal.timeout(15_000),
        });

        if (!response.ok) {
          throw new Error(`Indexer request failed (${response.status})`);
        }

        const body = (await response.json()) as {
          data?: UserHistoryQuery;
          errors?: Array<{ message: string }>;
        };
        if (body.errors?.length) {
          throw new Error(`Indexer error: ${body.errors[0].message}`);
        }
        if (!body.data) throw new Error('Indexer returned no data');

        return body.data;
      })
    );

    const storkAssets = new Set<string>();
    for (const data of fetched) {
      const baseFeed = data.MarketConfiguartion[0]?.baseTokenPriceFeedId;
      const baseAsset = baseFeed ? storkAssetFor(baseFeed) : undefined;
      if (baseAsset) storkAssets.add(baseAsset);
      for (const asset of data.CollateralAsset) {
        const name = storkAssetFor(asset.priceFeedId);
        if (name) storkAssets.add(name);
      }
    }

    const closes = await fetchDailyCloses(
      Array.from(storkAssets),
      utcDayStart(daysBefore(from, 8)),
      utcDayStart(today) + 86_400
    );

    const history = days.map((day) => ({
      timestamp: utcDayStart(day),
      suppliedValueUsd: 0,
      borrowedValueUsd: 0,
      collateralValueUsd: 0,
    }));

    for (const data of fetched) {
      const config = data.MarketConfiguartion[0];
      if (!config) continue;

      const baseStorkAsset = storkAssetFor(config.baseTokenPriceFeedId);
      const baseCloses = baseStorkAsset
        ? closes.get(baseStorkAsset)
        : undefined;

      const baseByDay = alignToDays<BaseRow>(
        data.base,
        data.baseSeed[0],
        days
      );

      const collateralRows = groupBy(
        data.collateral,
        (row) => row.collateralAsset
      );
      const collateralSeed = new Map(
        data.collateralSeed.map((row) => [row.collateralAsset, row])
      );
      const assetMeta = new Map(
        data.CollateralAsset.map((asset) => [asset.id, asset])
      );

      for (const assetId of new Set([
        ...collateralRows.keys(),
        ...collateralSeed.keys(),
      ])) {
        const meta = assetMeta.get(assetId);
        if (!meta) continue;

        const storkAsset = storkAssetFor(meta.priceFeedId);
        const assetCloses = storkAsset ? closes.get(storkAsset) : undefined;

        const series = alignToDays<CollateralRow>(
          collateralRows.get(assetId) ?? [],
          collateralSeed.get(assetId),
          days
        );

        series.forEach((row, i) => {
          if (!row) return;
          const price = priceOn(assetCloses, days[i]);
          if (price === undefined) return;
          history[i].collateralValueUsd += toUsd(
            row.amount,
            meta.decimals,
            price
          );
        });
      }

      baseByDay.forEach((row, i) => {
        if (!row) return;
        const price = priceOn(baseCloses, days[i]);
        if (price === undefined) return;
        history[i].suppliedValueUsd += toUsd(
          row.suppliedAmount,
          config.baseTokenDecimals,
          price
        );
        history[i].borrowedValueUsd += toUsd(
          row.borrowedAmount,
          config.baseTokenDecimals,
          price
        );
      });
    }

    return NextResponse.json(
      history.map((point) => ({
        timestamp: point.timestamp,
        suppliedValueUsd: Number(point.suppliedValueUsd.toFixed(2)),
        borrowedValueUsd: Number(point.borrowedValueUsd.toFixed(2)),
        collateralValueUsd: Number(point.collateralValueUsd.toFixed(2)),
      })),
      {
        headers: {
          // Per-account, and the underlying data only changes once a day, but
          // keep it short: the chart's last point is overwritten with live
          // values by the view anyway.
          'Cache-Control': 'private, max-age=60',
        },
      }
    );
  } catch (error) {
    console.error('[user-history] failed:', error);
    return NextResponse.json(
      { error: 'Failed to build user history' },
      { status: 502 }
    );
  }
}
