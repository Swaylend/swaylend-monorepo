import { getStorkFeed } from '@/configs/storkFeeds';

/**
 * Historical (daily close) prices from Stork.
 *
 * Sentio used to price positions for us - its snapshot tables carried
 * `suppliedAmountUsd`, `borrowedAmountUsd` and `collateralAmountUsd` directly,
 * computed by its built-in `getPriceBySymbol`. The Envio indexer deliberately
 * stores raw on-chain token amounts only, so USD is applied here, at query
 * time.
 *
 * Server-only: Stork's REST API authenticates with a Basic token. Next does
 * not inline non-NEXT_PUBLIC env vars into client bundles, so a stray client
 * import could not leak STORK_API_KEY - it would just silently read as
 * undefined, which is a confusing way to fail. The guard below turns that into
 * a loud one. (The `server-only` package would do this at build time, but it
 * is not a dependency of this workspace.) The browser's live-price path is
 * `/api/stork` + `src/lib/stork.ts`; this is the history path.
 *
 * Mirrors liquidity-mining-rewards/src/lib/stork.ts, which does the same job
 * for reward campaigns.
 */

if (typeof window !== 'undefined') {
  throw new Error('@/lib/prices/history must not be imported from the browser');
}

const DEFAULT_STORK_API_URL = 'https://rest.jp.stork-oracle.network';

/** Stork's TradingView-style history response. */
type HistoryResponse = {
  /** Bar open times, unix seconds. */
  t: number[];
  /** Close prices. */
  c: number[];
};

/** A day's close per Stork asset name, keyed by `YYYY-MM-DD` (UTC). */
export type DailyCloses = Map<string, Map<string, number>>;

/** `YYYY-MM-DD` for a unix-seconds instant, in UTC. */
export const utcDate = (unixSeconds: number): string =>
  new Date(unixSeconds * 1000).toISOString().slice(0, 10);

/**
 * Daily closes for one Stork asset over [fromUnix, toUnix], keyed by UTC date.
 *
 * Stork returns the whole range in a single request, so callers fetch the
 * window once up front and then look days up locally rather than issuing a
 * request per day.
 */
const fetchAssetCloses = async (
  asset: string,
  fromUnix: number,
  toUnix: number
): Promise<Map<string, number>> => {
  const apiKey = process.env.STORK_API_KEY;
  if (!apiKey) throw new Error('STORK_API_KEY is not set');

  const baseUrl = (process.env.STORK_API_URL ?? DEFAULT_STORK_API_URL).replace(
    /\/$/,
    ''
  );

  const response = await fetch(
    `${baseUrl}/v1/tradingview/history` +
      `?symbol=${asset}&resolution=1D&from=${fromUnix}&to=${toUnix}`,
    {
      headers: { Authorization: `Basic ${apiKey}` },
      // Closes for past days never change, and today's moves slowly relative
      // to a chart refreshed hourly. Matches the callers' revalidate window.
      next: { revalidate: 3600 },
      signal: AbortSignal.timeout(10_000),
    }
  );

  if (!response.ok) {
    throw new Error(`Stork history ${response.status} for ${asset}`);
  }

  const body = (await response.json()) as
    | HistoryResponse
    | { data: HistoryResponse };
  const history = 'data' in body ? body.data : body;

  const closes = new Map<string, number>();
  for (let i = 0; i < history.t.length; i++) {
    const close = history.c[i];
    if (Number.isFinite(close)) closes.set(utcDate(history.t[i]), close);
  }
  return closes;
};

/**
 * Daily closes for several Stork assets at once.
 *
 * One asset failing must not blank the whole chart, so each is settled
 * independently and failures are simply absent from the result; callers treat
 * a missing price as an unpriceable row rather than as zero.
 */
export const fetchDailyCloses = async (
  assets: string[],
  fromUnix: number,
  toUnix: number
): Promise<DailyCloses> => {
  const unique = Array.from(new Set(assets));

  const settled = await Promise.allSettled(
    unique.map((asset) => fetchAssetCloses(asset, fromUnix, toUnix))
  );

  const byAsset: DailyCloses = new Map();
  settled.forEach((result, i) => {
    if (result.status === 'fulfilled') {
      byAsset.set(unique[i], result.value);
    } else {
      console.error(
        `[prices] no history for ${unique[i]}:`,
        result.reason instanceof Error ? result.reason.message : result.reason
      );
    }
  });
  return byAsset;
};

/**
 * Looks a price up for a given day, walking backwards if that day is missing.
 *
 * Stork publishes no bar on a day it had no data, and the indexer can hold a
 * snapshot for a day Stork skipped. Falling back to zero there would draw a
 * cliff in the chart, so the most recent earlier close is carried forward -
 * the same thing the chart does with position amounts.
 */
const MAX_PRICE_CARRY_DAYS = 7;

export const priceOn = (
  closes: Map<string, number> | undefined,
  date: string
): number | undefined => {
  if (!closes) return undefined;

  const exact = closes.get(date);
  if (exact !== undefined) return exact;

  const day = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(day)) return undefined;

  for (let back = 1; back <= MAX_PRICE_CARRY_DAYS; back++) {
    const earlier = new Date(day - back * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const close = closes.get(earlier);
    if (close !== undefined) return close;
  }
  return undefined;
};

/**
 * Converts a raw on-chain amount to USD.
 *
 * Amounts are BigInt strings in the token's own units, which for 18-decimal
 * assets overflow float64 - so the integer and fractional parts are split
 * before converting, instead of `Number(raw) / 10 ** decimals`.
 */
export const toUsd = (
  rawAmount: string,
  decimals: number,
  price: number
): number => {
  const raw = BigInt(rawAmount);
  const scale = 10n ** BigInt(decimals);
  const whole = raw / scale;
  const fraction = raw % scale;
  const amount = Number(whole) + Number(fraction) / Number(scale);
  return amount * price;
};

/** Stork asset name for a Pyth price feed id, or undefined if uncarried. */
export const storkAssetFor = (priceFeedId: string): string | undefined =>
  getStorkFeed(priceFeedId)?.asset;
