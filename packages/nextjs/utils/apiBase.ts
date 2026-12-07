// Env-switched base URLs for Kairos backend services.
// Prod builds (NEXT_PUBLIC_ENV="prod") hit the prod services; dev/preview/local hit the dev ones.
export const API_BASE =
  process.env.NEXT_PUBLIC_ENV === "prod" ? "https://api.kairosswap.com" : "https://apidev.kairosswap.com";

// Ponder indexer GraphQL endpoint. NEXT_PUBLIC_INDEXER_URL is an explicit
// override (e.g. http://localhost:42069/graphql for a local indexer).
// `||` (not `??`) so the empty value in a copied .env.example falls through
// to the env-derived default instead of becoming a "" endpoint.
export const INDEXER_URL =
  process.env.NEXT_PUBLIC_INDEXER_URL ||
  (process.env.NEXT_PUBLIC_ENV === "prod"
    ? "https://idx.kairosswap.com/graphql"
    : "https://idxdev.kairosswap.com/graphql");

// Bucket width (ms) for a /historical_swap_rates `beginstamp`, keyed by the API's
// timeframe names. Coarser timeframes (1d, 1w, 1mo) share a one-day bucket.
const BEGINSTAMP_BUCKET_MS: Record<string, number> = { "5m": 300_000, "1h": 3_600_000 };
const DAY_MS = 86_400_000;

/**
 * `beginstamp` for a /historical_swap_rates request looking back `lookbackMs` from now.
 *
 * The history table is refreshed by a cron lambda every 5 minutes, so the response only
 * changes on that cadence — but a raw `now - lookback` differs every millisecond, giving
 * every request a unique URL that neither the browser nor the CDN can ever cache. Rounding
 * the start DOWN to the timeframe's bucket makes all requests within a bucket share a URL,
 * so the API's Cache-Control is honoured. The range grows by less than one bar's width.
 */
export function historyBeginstamp(lookbackMs: number, timeframe: string): string {
  const bucket = BEGINSTAMP_BUCKET_MS[timeframe] ?? DAY_MS;
  const start = Date.now() - lookbackMs;
  return new Date(Math.floor(start / bucket) * bucket).toISOString();
}
