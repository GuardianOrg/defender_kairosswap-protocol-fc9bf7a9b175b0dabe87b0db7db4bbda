/**
 * @kairosswap/sdk/react: a React provider and wagmi + react-query hooks over `createKairosClient`.
 *
 * Requires the optional peers react, wagmi and @tanstack/react-query. Render `KairosProvider`
 * inside your app's `WagmiProvider` and `QueryClientProvider`.
 */
export { KairosProvider, useKairos, useKairosClient } from "./provider";
export type { KairosContextValue, KairosProviderConfig, KairosProviderProps } from "./provider";
export {
  DEFAULT_QUOTE_REFETCH_MS,
  useHistoricalSwapRates,
  useLpPositions,
  useMarket,
  useMarketPairs,
  useMarkets,
  usePoolState,
  useReferenceRate,
  useSwapNetAmount,
  useSwapPosition,
  useSwapQuote,
  useSwapsByOwner,
  useWrappedPositions,
} from "./queries";
export type {
  HistoricalSwapRatesData,
  KairosQueryOptions,
  LpPositionsData,
  MarketData,
  MarketPairsData,
  MarketsData,
  PoolStateData,
  ReferenceRateData,
  SwapNetAmountData,
  SwapPositionData,
  SwapQuoteData,
  SwapsByOwnerData,
  WrappedPositionsData,
} from "./queries";
export { kairosQueryKey, kairosQueryKeys } from "./queryKeys";
export type { HistoricalSwapRatesQueryParams, KairosQueryKey, MarketsOptions, SwapsByOwnerOptions } from "./queryKeys";
export { useKairosTransaction } from "./transaction";
export type { KairosTransactionOptions, KairosTransactionProgress, UseKairosTransactionResult } from "./transaction";
