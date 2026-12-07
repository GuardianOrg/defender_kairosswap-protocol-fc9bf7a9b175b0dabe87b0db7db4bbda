import { useQuery } from "@tanstack/react-query";

const INFO_URL = "https://api.hyperliquid.xyz/info";
/** Hourly rates to an annual %: Hyperliquid settles funding every hour. */
const TO_ANNUAL_PCT = 24 * 365 * 100;

/**
 * Hyperliquid's predicted funding for `coin`'s hour in progress, annualized in %: the chart's live tail. Only
 * Hyperliquid has it; the settled hours come from the book's own feed, through the API's rate history.
 */
export const useHyperliquidPredictedFunding = (coin: string | undefined) =>
  useQuery({
    queryKey: ["hlPredictedFunding", coin],
    queryFn: async () => {
      const res = await fetch(INFO_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "predictedFundings" }),
      });
      if (!res.ok) throw new Error(`Hyperliquid ${res.status}`);
      const rows = (await res.json()) as [string, [string, { fundingRate: string } | null][]][];
      const venue = rows.find(([c]) => c === coin)?.[1].find(([v]) => v === "HlPerp")?.[1];
      // null, not undefined: react-query rejects an undefined result.
      return venue ? Number(venue.fundingRate) * TO_ANNUAL_PCT : null;
    },
    enabled: !!coin,
    refetchInterval: 60_000,
  }).data ?? undefined;
