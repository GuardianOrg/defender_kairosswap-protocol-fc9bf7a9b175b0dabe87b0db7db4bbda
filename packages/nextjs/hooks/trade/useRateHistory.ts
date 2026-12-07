import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { API_BASE, historyBeginstamp } from "~~/utils/apiBase";
import {
  HISTORY_TIMEFRAME,
  type RateHistory,
  apiNetworkFor,
  historyFrom,
  historyQuery,
  parseRateHistory,
} from "~~/utils/trade/rateHistory";

export type { RateHistory, RatePoint } from "~~/utils/trade/rateHistory";

const DAY_MS = 86_400_000;
/** How long a history stays fresh: the API's table is rewritten every 5 minutes. */
const STALE_MS = 5 * 60_000;

/** No rows for this market and tenor: the API answers 404, which is "no history", not a failure. */
class NoHistory extends Error {}

/**
 * The rate over the last `days` for one rate card (tasks/plan-get-started.md §6.3): `/historical_swap_rates` in
 * hourly bars for one market and one tenor (the endpoint's default, 5-minute bars across every tenor, would hit its
 * 10,000-row limit before 30 days). `beginstamp` is bucketed to the hour (historyBeginstamp), so every card and every
 * visit within the hour asks for the same URL and the API's Cache-Control applies.
 *
 * `loading` until the answer lands; `loaded` with two or more readings; `unavailable` for anything else: a 404 (no
 * rows), an error, a chain the API keeps no history for (a local chain), or no market. A card then says the range is
 * unavailable and draws no line; nothing is ever made up.
 */
export const useRateHistory = (chainId: number, marketId?: string, termSec?: number, days = 30): RateHistory => {
  const network = apiNetworkFor(chainId);
  const enabled = network !== null && !!marketId && days > 0;
  const query = useQuery({
    queryKey: ["rateHistory", network, marketId?.toLowerCase(), termSec, days],
    enabled,
    staleTime: STALE_MS,
    // A 404 is an answer; anything else gets the app's usual retries.
    retry: (count, error) => !(error instanceof NoHistory) && count < 2,
    queryFn: async ({ signal }) => {
      if (!network || !marketId) throw new NoHistory();
      const url = new URL(`${API_BASE}/historical_swap_rates`);
      for (const [k, v] of Object.entries(historyQuery({ network, marketId, termSec }))) url.searchParams.set(k, v);
      url.searchParams.set("beginstamp", historyBeginstamp(days * DAY_MS, HISTORY_TIMEFRAME));
      const res = await fetch(url.toString(), { signal, headers: { Accept: "application/json" } });
      if (res.status === 404) throw new NoHistory();
      if (!res.ok) throw new Error(`historical_swap_rates: HTTP ${res.status}`);
      return parseRateHistory(await res.json());
    },
  });
  const { data, isError } = query;
  return useMemo<RateHistory>(() => {
    if (!enabled || isError) return { status: "unavailable", points: [] };
    if (!data) return { status: "loading", points: [] };
    return historyFrom(data);
  }, [enabled, isError, data]);
};
