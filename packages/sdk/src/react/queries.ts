import { skipToken, useQuery, type UseQueryOptions, type UseQueryResult } from "@tanstack/react-query";
import type { Address } from "viem";
import type { HistoricalSwapRates, KairosClient, WrappedPosition } from "@kairosswap/sdk";
import { useKairos } from "./provider";
import {
  kairosQueryKeys,
  type HistoricalSwapRatesQueryParams,
  type KairosQueryKey,
  type MarketsOptions,
  type SwapsByOwnerOptions,
} from "./queryKeys";

/**
 * react-query options every Kairos query hook accepts (staleTime, refetchInterval, select,
 * enabled...). `queryKey` and `queryFn` are owned by the hook. A caller's `enabled` only adds
 * a condition: the hook stays disabled while its inputs or the client are missing.
 */
export type KairosQueryOptions<TQueryFnData, TData = TQueryFnData> = Omit<
  UseQueryOptions<TQueryFnData, Error, TData, KairosQueryKey>,
  "queryKey" | "queryFn"
>;

/** Resolved value of a `KairosClient` method. */
type ClientResult<K extends keyof KairosClient> = KairosClient[K] extends (...args: never[]) => Promise<infer R> ? R : never;

export type MarketsData = ClientResult<"getMarkets">;
export type MarketData = ClientResult<"getMarket">;
export type MarketPairsData = ClientResult<"getMarketPairs">;
export type PoolStateData = ClientResult<"getPoolState">;
export type ReferenceRateData = ClientResult<"getReferenceRate">;
export type SwapQuoteData = ClientResult<"getSwapQuote">;
export type SwapPositionData = ClientResult<"getSwapPosition">;
export type SwapNetAmountData = ClientResult<"getSwapNetAmount">;
export type LpPositionsData = ClientResult<"getLpPositions">;
export type SwapsByOwnerData = ClientResult<"getSwapsByOwner">;
export type WrappedPositionsData = WrappedPosition[];
export type HistoricalSwapRatesData = HistoricalSwapRates;

/** Default `useSwapQuote` refresh: roughly one block on mainnet. */
export const DEFAULT_QUOTE_REFETCH_MS = 12_000;

/**
 * Shared plumbing: the key is always built (so it is stable and inspectable), the query only
 * runs when there is a client and `run` is non-null (inputs present).
 */
function useKairosQuery<T, TData>(
  key: (chainId: number) => KairosQueryKey,
  run: ((client: KairosClient, signal: AbortSignal) => Promise<T>) | null,
  query: KairosQueryOptions<T, TData> | undefined,
): UseQueryResult<TData, Error> {
  const { client, chainId } = useKairos();
  const ready = client !== null && run !== null;
  return useQuery({
    ...query,
    queryKey: key(client?.chainId ?? chainId),
    queryFn: ready ? ({ signal }) => run(client, signal) : skipToken,
    enabled: ready ? (query?.enabled ?? true) : false,
  });
}

/** Listed markets on the current chain (see `GetMarketsOptions` for unlisted/terminated). */
export function useMarkets<TData = MarketsData>(
  opts: MarketsOptions = {},
  query?: KairosQueryOptions<MarketsData, TData>,
) {
  return useKairosQuery(chainId => kairosQueryKeys.markets(chainId, opts), c => c.getMarkets(opts), query);
}

/** One market by id. Disabled while `marketId` is undefined. */
export function useMarket<TData = MarketData>(marketId: string | undefined, query?: KairosQueryOptions<MarketData, TData>) {
  return useKairosQuery(
    chainId => kairosQueryKeys.market(chainId, marketId),
    marketId ? c => c.getMarket(marketId) : null,
    query,
  );
}

/** Markets grouped into pay-fixed / receive-fixed pairs. */
export function useMarketPairs<TData = MarketPairsData>(
  opts: MarketsOptions = {},
  query?: KairosQueryOptions<MarketPairsData, TData>,
) {
  return useKairosQuery(chainId => kairosQueryKeys.marketPairs(chainId, opts), c => c.getMarketPairs(opts), query);
}

/** LP pool pricing and utilization for a market. */
export function usePoolState<TData = PoolStateData>(
  marketId: string | undefined,
  query?: KairosQueryOptions<PoolStateData, TData>,
) {
  return useKairosQuery(
    chainId => kairosQueryKeys.poolState(chainId, marketId),
    marketId ? c => c.getPoolState(marketId) : null,
    query,
  );
}

/** A market's floating reference rate (WAD), or null when the oracle has no valid rate. */
export function useReferenceRate<TData = ReferenceRateData>(
  marketId: string | undefined,
  query?: KairosQueryOptions<ReferenceRateData, TData>,
) {
  return useKairosQuery(
    chainId => kairosQueryKeys.referenceRate(chainId, marketId),
    marketId ? c => c.getReferenceRate(marketId) : null,
    query,
  );
}

/**
 * A live buySwap quote, refreshed every 12 s by default (override with `refetchInterval`).
 * Disabled until `marketId` is set and `notional > 0`.
 */
export function useSwapQuote<TData = SwapQuoteData>(
  params: { marketId: string | undefined; notional: bigint | undefined },
  query?: KairosQueryOptions<SwapQuoteData, TData>,
) {
  const { marketId, notional } = params;
  return useKairosQuery(
    chainId => kairosQueryKeys.swapQuote(chainId, marketId, notional),
    marketId && notional !== undefined && notional > 0n ? c => c.getSwapQuote({ marketId, notional }) : null,
    { refetchInterval: DEFAULT_QUOTE_REFETCH_MS, ...query },
  );
}

/** On-chain swap position by swap id. */
export function useSwapPosition<TData = SwapPositionData>(
  swapId: string | undefined,
  query?: KairosQueryOptions<SwapPositionData, TData>,
) {
  return useKairosQuery(
    chainId => kairosQueryKeys.swapPosition(chainId, swapId),
    swapId ? c => c.getSwapPosition(swapId) : null,
    query,
  );
}

/** What a swap would settle for now, and who receives it. */
export function useSwapNetAmount<TData = SwapNetAmountData>(
  swapId: string | undefined,
  query?: KairosQueryOptions<SwapNetAmountData, TData>,
) {
  return useKairosQuery(
    chainId => kairosQueryKeys.swapNetAmount(chainId, swapId),
    swapId ? c => c.getSwapNetAmount(swapId) : null,
    query,
  );
}

/** An account's LP positions across the listed markets, priced. */
export function useLpPositions<TData = LpPositionsData>(
  account: Address | undefined,
  query?: KairosQueryOptions<LpPositionsData, TData>,
) {
  return useKairosQuery(
    chainId => kairosQueryKeys.lpPositions(chainId, account),
    account ? c => c.getLpPositions(account) : null,
    query,
  );
}

/** An account's swaps from the indexer, newest first. */
export function useSwapsByOwner<TData = SwapsByOwnerData>(
  owner: Address | undefined,
  opts: SwapsByOwnerOptions = {},
  query?: KairosQueryOptions<SwapsByOwnerData, TData>,
) {
  return useKairosQuery(
    chainId => kairosQueryKeys.swapsByOwner(chainId, owner, opts),
    owner ? c => c.getSwapsByOwner(owner, opts) : null,
    query,
  );
}

/** Active position NFTs (SwapPositionWrapper) held by `owner`, from the indexer. */
export function useWrappedPositions<TData = WrappedPositionsData>(
  owner: Address | undefined,
  query?: KairosQueryOptions<WrappedPositionsData, TData>,
) {
  return useKairosQuery(
    chainId => kairosQueryKeys.wrappedPositions(chainId, owner),
    owner ? c => c.indexer.getWrappedPositions({ chainId: c.chainId, owner }) : null,
    query,
  );
}

/** Historical rate samples for a market from the Kairos API. Disabled until marketId, timeframe and from are set. */
export function useHistoricalSwapRates<TData = HistoricalSwapRatesData>(
  params: HistoricalSwapRatesQueryParams,
  query?: KairosQueryOptions<HistoricalSwapRatesData, TData>,
) {
  const { marketId, timeframe, from, tenor } = params;
  return useKairosQuery(
    chainId => kairosQueryKeys.historicalSwapRates(chainId, params),
    marketId && timeframe && from !== undefined
      ? (c, signal) => c.api.getHistoricalSwapRates({ chainId: c.chainId, marketId, timeframe, from, tenor, signal })
      : null,
    query,
  );
}
