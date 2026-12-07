import { IndexSource, MarketData } from "../types";
import { fetchFundingHours, indexSourceRow } from "./contractUtils";
import { getLatestMarketData } from "./databaseUtils";
import { calculateAverageRate, fetchHistoricalMarketData, getLookbackHoursForTimeframe } from "./averageUtils";
import logger from "./logger";

const HOUR_MS = 3600 * 1000;

/**
 * A funding source's rows for a run of `timeframe`, each stamped at the settlement hour it runs to, so the
 * chart lines up with the venue's own prints. 5m: the 1h rows, every settled hour since the last one stored,
 * read on-chain. They're the 5m run's because the 1h run fires on the hour, before the feed has reported
 * the hour just settled; this way an hour lands within minutes of its report. 1d / 1w / 1mo: the average of
 * the 24 / 168 / 720 stored 1h rows through the latest one, once per hour it reaches and only once all of
 * them are stored. 1h: none.
 */
async function fundingSourceRows(source: IndexSource, timeframe: string): Promise<MarketData[]> {
  const id = source.address.toLowerCase();
  if (timeframe === "5m") {
    const stored = await getLatestMarketData(id, source.network, "1h");
    return fetchFundingHours(source, stored ? new Date(stored.timestamp).getTime() / HOUR_MS : undefined);
  }
  const hours = timeframe === "1h" ? 0 : getLookbackHoursForTimeframe(timeframe);
  if (hours === 0) return [];

  const latestHour = await getLatestMarketData(id, source.network, "1h");
  if (!latestHour) return [];
  const until = new Date(latestHour.timestamp);
  const stored = await getLatestMarketData(id, source.network, timeframe);
  if (stored && new Date(stored.timestamp).getTime() >= until.getTime()) return [];

  // The `hours` hourly rows through `until`: the first sits hours − 1 before it. Counted by hour, as a run
  // delivered twice or one racing the backfill can store an hour twice. A window missing any (a new source,
  // an outage) writes nothing rather than a partial average; the backfill script fills it.
  const rows = await fetchHistoricalMarketData(id, source.network, id, 0, hours - 1, { timeframe: "1h", until });
  const byHour = [...new Map(rows.map((row) => [row.timestamp.getTime(), row])).values()];
  if (byHour.length < hours) {
    logger(`Skipping the ${timeframe} funding average for ${id}: ${byHour.length} of ${hours} hours stored`, "warn");
    return [];
  }
  return [
    {
      ...indexSourceRow(source.network, source.address, calculateAverageRate(byHour, timeframe, "reference_rate")),
      timeframe,
      timestamp: until,
    },
  ];
}

/** Every funding source's rows for `timeframe` (fundingSourceRows); a source that fails is skipped. */
export async function fetchFundingSourceData(sources: IndexSource[], timeframe: string): Promise<MarketData[]> {
  const perSource = await Promise.all(
    sources.map((source) =>
      fundingSourceRows(source, timeframe).catch((error) => {
        logger(`Failed to fetch ${timeframe} funding rows for ${source.address} on ${source.network}: ${error}`, "error");
        return [];
      }),
    ),
  );
  return perSource.flat();
}
