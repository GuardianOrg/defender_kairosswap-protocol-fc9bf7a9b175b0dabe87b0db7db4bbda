import type { Address, Hex } from "viem";
import { KAIROS_ENDPOINTS, indexerChainName, isSupportedChainId } from "../chains";
import type { SupportedChainId } from "../chains";

/** Bar width of a `/historical_swap_rates` series. */
export type RateTimeframe = "5m" | "1h" | "1d" | "1w" | "1mo";
export const RATE_TIMEFRAMES: readonly RateTimeframe[] = ["5m", "1h", "1d", "1w", "1mo"];

/** Maximum rows the API returns per request (the route's SQL `LIMIT`). */
export const HISTORICAL_RATES_ROW_LIMIT = 10_000;

/**
 * One sample of a market's rates. Rates are signed DECIMAL FRACTIONS of APR (0.0416 = 4.16%),
 * not WAD; null when the oracle read was invalid at sample time (0 is a real rate).
 * Liquidity fields are whole-token amounts (decimals already applied).
 */
export interface HistoricalSwapRate {
  /** Sample time, unix seconds. */
  timestamp: number;
  marketId: Hex;
  /** "buy_fix" = buyer pays fixed (BUY_FIXED); "buy_var" = buyer pays floating. Null on legacy rows. */
  marketType: "buy_fix" | "buy_var" | null;
  /** Floating reference rate from the market's oracle. */
  referenceRate: number | null;
  /** Quoted base (fixed) rate. */
  baseRate: number | null;
  /** Risk premium added on top. A swap rate is (baseRate or referenceRate) + riskPremiumRate depending on marketType. */
  riskPremiumRate: number | null;
  /** Swap term, seconds. */
  tenor: number | null;
  /** Capacity for new swaps, whole tokens. */
  availableLiquidity: number | null;
  /** LP collateral, whole tokens. */
  lpCollateral: number | null;
  /** API network name ("base", "mainnet", "sepolia"). */
  network: string;
  swapCoreAddress: Address | null;
}

export interface HistoricalSwapRates {
  /** Oldest first. Empty when the API has no rows for the query. */
  items: HistoricalSwapRate[];
  /**
   * True when the API returned its row limit, so later samples may be missing. Narrow
   * `from` or use a coarser timeframe.
   */
  truncated: boolean;
  /** The exact `beginstamp` sent (ISO-8601), after bucketing. */
  beginstamp: string;
}

export interface HistoricalSwapRatesParams {
  chainId: SupportedChainId;
  marketId: string;
  timeframe: RateTimeframe;
  /**
   * Start of the series: a Date or unix MILLISECONDS. Rounded down to the timeframe's bucket
   * (see `historyBeginstamp`).
   */
  from: Date | number;
  /** Swap term in seconds. Omit to get rows for every tenor recorded against the market. */
  tenor?: number;
  signal?: AbortSignal;
}

export type ApiErrorKind = "http" | "timeout" | "aborted" | "network" | "invalid-response";

export class ApiError extends Error {
  override readonly name = "ApiError";
  readonly kind: ApiErrorKind;
  readonly status: number | undefined;

  constructor(message: string, opts: { kind: ApiErrorKind; status?: number; cause?: unknown }) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.kind = opts.kind;
    this.status = opts.status;
  }
}

export interface ApiClientConfig {
  /** API base URL. Defaults to production (`KAIROS_ENDPOINTS.production.api`). */
  url?: string;
  /** Fetch implementation. Defaults to `globalThis.fetch`. */
  fetch?: typeof globalThis.fetch;
  /** Per-request timeout in ms. Default 15 000. */
  timeoutMs?: number;
}

export interface ApiClient {
  readonly url: string;
  /** Historical rate samples for one market (public `/historical_swap_rates`). */
  getHistoricalSwapRates(params: HistoricalSwapRatesParams): Promise<HistoricalSwapRates>;
}

// Bucket width per timeframe; coarser timeframes share a one-day bucket. Mirrors the Kairos app.
const BEGINSTAMP_BUCKET_MS: Partial<Record<RateTimeframe, number>> = { "5m": 300_000, "1h": 3_600_000 };
const DAY_MS = 86_400_000;
/** Below this, a numeric `from` is almost certainly unix seconds (1e11 ms is 1973). */
const MIN_PLAUSIBLE_MS = 1e11;

/**
 * `beginstamp` for a history request starting at `from`, rounded DOWN to the timeframe's
 * bucket (5 min for 5m, 1 h for 1h, 1 day otherwise). The history table is rewritten every
 * 5 minutes, so the response only changes on that cadence; an unrounded timestamp gives every
 * request a unique URL that neither the browser nor the CDN can cache. The range grows by
 * less than one bucket.
 */
export function historyBeginstamp(from: Date | number, timeframe: RateTimeframe): string {
  const ms = from instanceof Date ? from.getTime() : from;
  if (!Number.isFinite(ms)) throw new TypeError("from must be a valid Date or unix milliseconds");
  if (!(from instanceof Date) && ms < MIN_PLAUSIBLE_MS) {
    throw new TypeError(`from must be unix MILLISECONDS; ${ms} looks like seconds`);
  }
  const bucket = BEGINSTAMP_BUCKET_MS[timeframe] ?? DAY_MS;
  return new Date(Math.floor(ms / bucket) * bucket).toISOString();
}

/** Numeric API field → number, or null when missing/invalid. Never 0 for "unknown". */
function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

function parseRow(row: Record<string, unknown>): HistoricalSwapRate {
  const ts = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
  if (!Number.isFinite(ts)) throw new ApiError(`Invalid row timestamp: ${JSON.stringify(row.timestamp)}`, { kind: "invalid-response" });
  const marketType = row.market_type === "buy_fix" || row.market_type === "buy_var" ? row.market_type : null;
  return {
    timestamp: Math.floor(ts / 1000),
    marketId: String(row.market_id ?? "").toLowerCase() as Hex,
    marketType,
    referenceRate: toNumber(row.reference_rate),
    baseRate: toNumber(row.base_rate),
    riskPremiumRate: toNumber(row.risk_premium_rate),
    tenor: toNumber(row.tenor),
    availableLiquidity: toNumber(row.available_liquidity),
    lpCollateral: toNumber(row.lp_collateral),
    network: String(row.network ?? ""),
    swapCoreAddress: typeof row.swap_core_address === "string" && row.swap_core_address
      ? (row.swap_core_address.toLowerCase() as Address)
      : null,
  };
}

/**
 * Client for the public Kairos REST API. Only public market data is exposed; compliance
 * endpoints (terms, referrals, geo) are intentionally out of scope.
 */
export function createApiClient(config: ApiClientConfig = {}): ApiClient {
  const url = (config.url ?? KAIROS_ENDPOINTS.production.api).replace(/\/+$/, "");
  const timeoutMs = config.timeoutMs ?? 15_000;
  if (!(timeoutMs > 0)) throw new TypeError(`timeoutMs must be positive, got ${timeoutMs}`);
  const doFetch: typeof globalThis.fetch = config.fetch ?? ((input, init) => globalThis.fetch(input, init));

  async function getHistoricalSwapRates(params: HistoricalSwapRatesParams): Promise<HistoricalSwapRates> {
    if (!isSupportedChainId(params.chainId)) throw new TypeError(`Unsupported chainId ${String(params.chainId)}`);
    if (!/^0x[0-9a-fA-F]{64}$/.test(params.marketId)) {
      throw new TypeError(`marketId must be a 32-byte hex id, got ${JSON.stringify(params.marketId)}`);
    }
    if (!RATE_TIMEFRAMES.includes(params.timeframe)) {
      throw new TypeError(`timeframe must be one of ${RATE_TIMEFRAMES.join(", ")}`);
    }
    if (params.tenor !== undefined && (!Number.isSafeInteger(params.tenor) || params.tenor < 0)) {
      throw new TypeError(`tenor must be a non-negative integer (seconds), got ${params.tenor}`);
    }
    const beginstamp = historyBeginstamp(params.from, params.timeframe);

    // Same parameter order as the Kairos app so identical queries share a CDN cache key.
    const search = new URLSearchParams();
    search.append("market_id", params.marketId.toLowerCase());
    search.append("beginstamp", beginstamp);
    search.append("network", indexerChainName(params.chainId));
    search.append("timeframe", params.timeframe);
    if (params.tenor !== undefined) search.append("tenor", String(params.tenor));

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = () => controller.abort();
    if (params.signal?.aborted) controller.abort();
    else params.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      let res: Response;
      let text: string;
      try {
        // Accept only (no content-type) keeps this a CORS "simple" request: no preflight.
        res = await doFetch(`${url}/historical_swap_rates?${search.toString()}`, {
          method: "GET",
          headers: { accept: "application/json" },
          signal: controller.signal,
        });
        text = await res.text();
      } catch (e) {
        if (timedOut) throw new ApiError(`API request timed out after ${timeoutMs}ms`, { kind: "timeout", cause: e });
        if (params.signal?.aborted) throw new ApiError("API request aborted", { kind: "aborted", cause: e });
        throw new ApiError(`API request failed: ${e instanceof Error ? e.message : String(e)}`, { kind: "network", cause: e });
      }

      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
      // The route answers 404 with a JSON body echoing the query when it has no rows. Any
      // other 404 (wrong base URL, missing route) is a real error.
      if (res.status === 404 && body && typeof body === "object" && "market_id" in body) {
        return { items: [], truncated: false, beginstamp };
      }
      if (!res.ok) {
        throw new ApiError(`API HTTP ${res.status}: ${text.slice(0, 200)}`, { kind: "http", status: res.status });
      }
      const data = body && typeof body === "object" ? (body as { data?: unknown }).data : undefined;
      if (!Array.isArray(data)) {
        throw new ApiError(`API returned no data array: ${text.slice(0, 200)}`, { kind: "invalid-response", status: res.status });
      }
      const items = data.map(row => parseRow(row as Record<string, unknown>));
      return { items, truncated: items.length >= HISTORICAL_RATES_ROW_LIMIT, beginstamp };
    } finally {
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
    }
  }

  return { url, getHistoricalSwapRates };
}
