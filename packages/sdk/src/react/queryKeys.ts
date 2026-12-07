import { historyBeginstamp, type GetMarketsOptions, type RateTimeframe, type SwapStatus } from "@kairosswap/sdk";

/** Every key the Kairos hooks use: `["kairos", chainId, scope, ...args]`, JSON-safe. */
export type KairosQueryKey = readonly ["kairos", number, ...unknown[]];

/** Market listing options the hooks accept (the chain comes from the provider). */
export type MarketsOptions = Omit<GetMarketsOptions, "chainId">;

/** Indexer filter for `useSwapsByOwner`. */
export interface SwapsByOwnerOptions {
  status?: SwapStatus;
}

/** `useHistoricalSwapRates` inputs. The query stays disabled until marketId, timeframe and from are set. */
export interface HistoricalSwapRatesQueryParams {
  marketId: string | undefined;
  timeframe: RateTimeframe | undefined;
  /** Start of the series: a Date or unix MILLISECONDS. */
  from: Date | number | undefined;
  /** Swap term in seconds; omit for every tenor. */
  tenor?: number;
}

/**
 * Make a value safe for react-query's key hashing (JSON.stringify, which throws on bigint):
 * bigints become decimal strings, Dates their epoch ms, undefined object fields are dropped.
 */
function toKeyPart(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.getTime();
  if (Array.isArray(value)) return value.map(toKeyPart);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = toKeyPart(v);
    return out;
  }
  return value;
}

/** Build a Kairos query key. Every hook key goes through here, so bigint arguments never throw. */
export function kairosQueryKey(chainId: number, ...parts: readonly unknown[]): KairosQueryKey {
  return ["kairos", chainId, ...parts.map(toKeyPart)];
}

/** Ids and addresses compare case-insensitively, so key them lowercase to share cache entries. */
const lower = (s: string | undefined) => s?.toLowerCase();

function marketsKeyOptions(opts: MarketsOptions) {
  return {
    marketIds: opts.marketIds?.map(id => id.toLowerCase()),
    includeUnlisted: opts.includeUnlisted,
    activeOnly: opts.activeOnly,
  };
}

/**
 * Query keys of every Kairos hook, for invalidation and prefetching:
 *
 * ```ts
 * queryClient.invalidateQueries({ queryKey: kairosQueryKeys.all(chainId) });
 * queryClient.invalidateQueries({ queryKey: kairosQueryKeys.market(chainId, marketId) });
 * ```
 */
export const kairosQueryKeys = {
  /** Prefix of every Kairos query on a chain. */
  all: (chainId: number) => kairosQueryKey(chainId),
  markets: (chainId: number, opts: MarketsOptions = {}) => kairosQueryKey(chainId, "markets", marketsKeyOptions(opts)),
  market: (chainId: number, marketId: string | undefined) => kairosQueryKey(chainId, "market", lower(marketId)),
  marketPairs: (chainId: number, opts: MarketsOptions = {}) =>
    kairosQueryKey(chainId, "marketPairs", marketsKeyOptions(opts)),
  poolState: (chainId: number, marketId: string | undefined) => kairosQueryKey(chainId, "poolState", lower(marketId)),
  referenceRate: (chainId: number, marketId: string | undefined) =>
    kairosQueryKey(chainId, "referenceRate", lower(marketId)),
  swapQuote: (chainId: number, marketId: string | undefined, notional: bigint | undefined) =>
    kairosQueryKey(chainId, "swapQuote", lower(marketId), notional),
  swapPosition: (chainId: number, swapId: string | undefined) => kairosQueryKey(chainId, "swapPosition", lower(swapId)),
  swapNetAmount: (chainId: number, swapId: string | undefined) =>
    kairosQueryKey(chainId, "swapNetAmount", lower(swapId)),
  lpPositions: (chainId: number, account: string | undefined) =>
    kairosQueryKey(chainId, "lpPositions", lower(account)),
  swapsByOwner: (chainId: number, owner: string | undefined, opts: SwapsByOwnerOptions = {}) =>
    kairosQueryKey(chainId, "swapsByOwner", lower(owner), { status: opts.status }),
  wrappedPositions: (chainId: number, owner: string | undefined) =>
    kairosQueryKey(chainId, "wrappedPositions", lower(owner)),
  historicalSwapRates: (chainId: number, params: HistoricalSwapRatesQueryParams) =>
    kairosQueryKey(chainId, "historicalSwapRates", {
      marketId: lower(params.marketId),
      timeframe: params.timeframe,
      from: bucketedFrom(params),
      tenor: params.tenor,
    }),
} as const;

/**
 * Key `from` by the beginstamp the API will actually be asked for, so a `from` derived from
 * `Date.now()` on every render keeps one cache entry per bucket instead of one per millisecond.
 * Invalid input keys by its raw value; the query function then reports the error.
 */
function bucketedFrom(params: HistoricalSwapRatesQueryParams): unknown {
  if (params.from === undefined || params.timeframe === undefined) return params.from;
  try {
    return historyBeginstamp(params.from, params.timeframe);
  } catch {
    return params.from;
  }
}
