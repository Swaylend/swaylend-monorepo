import { appConfig } from '@/configs';
import {
  fetchDailyCloses,
  priceOn,
  storkAssetFor,
  toUsd,
} from '@/lib/prices/history';
import {
  type CollateralSnapshotRow,
  MARKET_CHART_DOCUMENT,
  type MarketChartQuery,
  type MarketSnapshotRow,
} from './queries';
import {
  alignToDays,
  dayRange,
  daysBefore,
  groupBy,
  utcDayStart,
  utcToday,
} from './series';

/**
 * Market TVL / supply / borrow charts.
 *
 * Previously served by Sentio, whose snapshot tables carried USD values
 * computed by its own price oracle. Sentio is gone (the account was banned in
 * November 2026), so this reads raw token amounts from the Envio indexer and
 * prices them here against Stork daily closes.
 *
 * Runs on the server only - it holds the Stork credential - and the callers
 * are React Server Components, so the work happens once per revalidation
 * window rather than once per visitor.
 */

/** How far back the charts go. Matches the old `INTERVAL 1 MONTH`. */
const CHART_WINDOW_DAYS = 30;

/** Matches the `next.revalidate` the Sentio version used. */
const REVALIDATE_SECONDS = 3600;

export type ChartData = {
  timestamp: number;
  suppliedValueUsd: number;
  borrowedValueUsd: number;
  collateralValueUsd: number;
  /**
   * Fractions, not percentages: 0.0146 is 1.46%.
   *
   * The indexer stores APRs scaled by 1e18. Sentio stored percentages, but
   * nothing consumed these - `MarketChart` has a standing TODO to plot them -
   * so this exposes the unrounded fraction and leaves formatting to the view.
   */
  supplyApr: number;
  borrowApr: number;
};

export type MarketData = {
  [market: string]: ChartData[];
};

/** APRs and utilization are fractions scaled by 1e18 in the indexer. */
const WAD = 1e18;
const fromWad = (value: string | undefined): number =>
  value === undefined ? 0 : Number(value) / WAD;

const envioQuery = async <T>(
  url: string,
  query: string,
  variables: Record<string, unknown>
): Promise<T> => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
    next: { revalidate: REVALIDATE_SECONDS },
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    throw new Error(`Indexer request failed (${response.status})`);
  }

  const body = (await response.json()) as {
    data?: T;
    errors?: Array<{ message: string }>;
  };

  if (body.errors?.length) {
    throw new Error(`Indexer error: ${body.errors[0].message}`);
  }
  if (!body.data) throw new Error('Indexer returned no data');

  return body.data;
};

export const getChartData = async (): Promise<
  { singleMarketData: MarketData; marketsCombinedData: ChartData[] } | undefined
> => {
  // Charts are optional furniture; without a Stork credential there is no way
  // to value anything, so degrade to "no chart" exactly as the Sentio version
  // did when its key was absent, rather than rendering zeros.
  if (!process.env.STORK_API_KEY) {
    console.warn('[charts] STORK_API_KEY is not set - charts disabled');
    return undefined;
  }

  const today = utcToday();
  const from = daysBefore(today, CHART_WINDOW_DAYS);
  const days = dayRange(from, today);

  try {
    // Testnet has no indexer deployment, so its markets carry an empty
    // graphqlUrl. Fetching that throws `Failed to parse URL from `, which is
    // an unhelpful way to say "not configured here".
    const marketEntries = Object.entries(appConfig.markets).filter(
      ([key, market]) => {
        if (market.graphqlUrl) return true;
        console.warn(`[charts] ${key}: no indexer configured - skipping`);
        return false;
      }
    );

    if (marketEntries.length === 0) return undefined;

    const fetched = await Promise.all(
      marketEntries.map(async ([key, market]) => {
        const data = await envioQuery<MarketChartQuery>(
          market.graphqlUrl,
          MARKET_CHART_DOCUMENT,
          { market: market.marketAddress, from }
        );
        return { key, data };
      })
    );

    // Work out every Stork feed the window needs, then fetch each one once for
    // the whole range - rather than per market, per day, or per row.
    const storkAssets = new Set<string>();
    for (const { data } of fetched) {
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
      // A day either side: Stork bars are stamped at the UTC day open, and the
      // carry-back in `priceOn` needs history from before the window starts.
      utcDayStart(daysBefore(from, 8)),
      utcDayStart(today) + 86_400
    );

    const singleMarketData: MarketData = {};

    for (const { key, data } of fetched) {
      const config = data.MarketConfiguartion[0];
      if (!config) {
        console.warn(`[charts] ${key}: no market configuration indexed`);
        continue;
      }

      const baseStorkAsset = storkAssetFor(config.baseTokenPriceFeedId);
      const baseCloses = baseStorkAsset
        ? closes.get(baseStorkAsset)
        : undefined;

      // Base series: supplied and borrowed, carried forward across quiet days.
      const baseByDay = alignToDays<MarketSnapshotRow>(
        data.snapshots,
        data.snapshotSeed[0],
        days
      );

      // Collateral series: one carried-forward track per asset, summed per day.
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

      const collateralByDay = new Map<
        string,
        Array<CollateralSnapshotRow | undefined>
      >();
      for (const assetId of new Set([
        ...collateralRows.keys(),
        ...collateralSeed.keys(),
      ])) {
        collateralByDay.set(
          assetId,
          alignToDays<CollateralSnapshotRow>(
            collateralRows.get(assetId) ?? [],
            collateralSeed.get(assetId),
            days
          )
        );
      }

      singleMarketData[key] = days.map((day, i) => {
        const snapshot = baseByDay[i];
        const basePrice = priceOn(baseCloses, day);

        // The base asset is USDC, so a missing close costs almost nothing in
        // accuracy - but guessing 1.0 would silently invent data, so the day
        // reads zero and the gap is visible.
        const suppliedValueUsd =
          snapshot && basePrice !== undefined
            ? toUsd(
                snapshot.totalSupplyBase,
                config.baseTokenDecimals,
                basePrice
              )
            : 0;
        const borrowedValueUsd =
          snapshot && basePrice !== undefined
            ? toUsd(
                snapshot.totalBorrowBase,
                config.baseTokenDecimals,
                basePrice
              )
            : 0;

        let collateralValueUsd = 0;
        for (const [assetId, series] of collateralByDay) {
          const row = series[i];
          const meta = assetMeta.get(assetId);
          if (!row || !meta) continue;

          const storkAsset = storkAssetFor(meta.priceFeedId);
          const price = priceOn(
            storkAsset ? closes.get(storkAsset) : undefined,
            day
          );
          if (price === undefined) continue;

          collateralValueUsd += toUsd(row.totalAmount, meta.decimals, price);
        }

        return {
          timestamp: utcDayStart(day),
          suppliedValueUsd: Math.floor(suppliedValueUsd),
          borrowedValueUsd: Math.floor(borrowedValueUsd),
          collateralValueUsd: Math.floor(collateralValueUsd),
          supplyApr: fromWad(snapshot?.supplyApr),
          borrowApr: fromWad(snapshot?.borrowApr),
        };
      });
    }

    // Combined view: the same day grid, summed across markets. Because every
    // market series is aligned to `days`, this is an index-wise add.
    const marketsCombinedData: ChartData[] = days.map((day, i) => {
      const point: ChartData = {
        timestamp: utcDayStart(day),
        suppliedValueUsd: 0,
        borrowedValueUsd: 0,
        collateralValueUsd: 0,
        supplyApr: 0,
        borrowApr: 0,
      };

      for (const series of Object.values(singleMarketData)) {
        const row = series[i];
        if (!row) continue;
        point.suppliedValueUsd += row.suppliedValueUsd;
        point.borrowedValueUsd += row.borrowedValueUsd;
        point.collateralValueUsd += row.collateralValueUsd;
      }
      return point;
    });

    return { singleMarketData, marketsCombinedData };
  } catch (error) {
    // The markets page renders with `chartData?.` everywhere, so returning
    // undefined degrades to a page without charts instead of a 500.
    console.error('[charts] failed to build chart data:', error);
    return undefined;
  }
};
