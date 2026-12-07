import { useCallback } from "react";
import { type UseQueryResult, useQueries } from "@tanstack/react-query";
import { API_BASE, historyBeginstamp } from "~~/utils/apiBase";
import {
  type HistoryTimeframe,
  type SwapRatePoint,
  apiNetworkFor,
  historyQuery,
  parseSwapRateHistory,
} from "~~/utils/trade/rateHistory";

/** One market to read: `key` names the series it feeds; `termSec` scopes the rows to its tenor. */
export type SeriesRequest = { key: string; marketId: string; termSec: number };

/**
 * `ready` once the API answered (zero points is a real answer: the market has no rows yet); `error` while a read is
 * failing with nothing to show; `unavailable` on a chain the API keeps no history for. A read that fails after one
 * succeeded keeps the last good points (react-query holds them through the failed refetch).
 */
export type SeriesStatus = "loading" | "ready" | "error" | "unavailable";
export type SeriesResult = {
  key: string;
  status: SeriesStatus;
  points: SwapRatePoint[];
  updatedAt: number;
  /** Reads this market again (a "Try again" after an error). */
  refetch: () => void;
};

const NOOP = () => undefined;

/** The API's table is rewritten every 5 minutes; reading it more often returns the same rows. */
const REFRESH_MS = 5 * 60_000;
const EMPTY: SwapRatePoint[] = [];

/**
 * Both legs of each market's rate history (`/historical_swap_rates`), one query per market, over the last
 * `lookbackMs` in `timeframe` bars. `beginstamp` is bucketed to the bar (historyBeginstamp), so every visit within a
 * bar asks for the same URL and the API's Cache-Control applies. Queries refresh on the API's cadence while the tab
 * is visible (react-query pauses intervals in a hidden tab).
 *
 * Pass a memoised `requests`: the combined result keeps its identity until a request or an answer changes.
 */
export const useSwapRateSeries = (
  chainId: number,
  requests: readonly SeriesRequest[],
  timeframe: HistoryTimeframe,
  lookbackMs: number,
): SeriesResult[] => {
  const network = apiNetworkFor(chainId);

  const combine = useCallback(
    (results: UseQueryResult<SwapRatePoint[]>[]): SeriesResult[] =>
      requests.map((request, i) => {
        const q = results[i];
        const status: SeriesStatus =
          network === null ? "unavailable" : q?.data ? "ready" : q?.isError ? "error" : "loading";
        return {
          key: request.key,
          status,
          points: q?.data ?? EMPTY,
          updatedAt: q?.dataUpdatedAt ?? 0,
          refetch: q ? () => void q.refetch() : NOOP,
        };
      }),
    [requests, network],
  );

  return useQueries({
    queries: requests.map(request => ({
      queryKey: ["swapRateSeries", network, request.marketId.toLowerCase(), request.termSec, timeframe, lookbackMs],
      enabled: network !== null,
      staleTime: REFRESH_MS,
      refetchInterval: REFRESH_MS,
      queryFn: async ({ signal }: { signal: AbortSignal }): Promise<SwapRatePoint[]> => {
        if (network === null) return EMPTY;
        const url = new URL(`${API_BASE}/historical_swap_rates`);
        const query = historyQuery({ network, marketId: request.marketId, termSec: request.termSec, timeframe });
        for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
        url.searchParams.set("beginstamp", historyBeginstamp(lookbackMs, timeframe));
        const res = await fetch(url.toString(), { signal, headers: { Accept: "application/json" } });
        // No rows for this market and tenor yet: an answer ("no history"), not a failure.
        if (res.status === 404) return EMPTY;
        if (!res.ok) throw new Error(`historical_swap_rates: HTTP ${res.status}`);
        return parseSwapRateHistory(await res.json());
      },
    })),
    combine,
  });
};
