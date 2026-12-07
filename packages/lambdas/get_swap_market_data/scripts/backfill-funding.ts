/**
 * One-off backfill of a funding source's chart history from Hyperliquid's fundingHistory: the settlements
 * the source relays on-chain, so the rows match what the scheduled runs read from it. Writes a 1h row for
 * every settled hour of the last `--days` the database lacks, then the 1d / 1w / 1mo average of each
 * scheduled run (a day, a Sunday, the 1st; stamped at the hour before its midnight) with no row since the
 * run before it: those before the Lambda's first, and those it skipped for a missing hour. Re-running
 * writes nothing new. Dry run unless `--write`.
 *
 *   AWS_PROFILE=kairos SECRET_NAME=kairos/lambda/swap-market-data/<dev|prod> \
 *     npx tsx scripts/backfill-funding.ts <source address> <coin> [--days 365] [--write]
 */
import { parseUnits } from "viem";
import { FUNDING_SOURCES, initializeSecrets } from "../constants";
import { annualizeHourlyFunding, indexSourceRow } from "../util/contractUtils";
import { fetchHistoricalMarketData, getLookbackHoursForTimeframe } from "../util/averageUtils";
import { storeMarketData } from "../util/databaseUtils";
import { MarketData } from "../types";

const INFO_URL = "https://api.hyperliquid.xyz/info";
const HOUR_MS = 3600 * 1000;
/** fundingHistory returns at most this many rows a request. */
const PAGE = 500;
const INSERT_BATCH = 1000;

/** Whether each timeframe's scheduled run fires at a given UTC midnight (deploy/deploy-lambdas.sh). */
const CADENCE: Record<string, (midnight: Date) => boolean> = {
  "1d": () => true,
  "1w": (midnight) => midnight.getUTCDay() === 0,
  "1mo": (midnight) => midnight.getUTCDate() === 1,
};

/** The scheduled run before the one at `midnight` (an hour index): the latest earlier midnight `fires` at. */
const previousRun = (fires: (midnight: Date) => boolean, midnight: number): number => {
  let run = midnight - 24;
  while (!fires(new Date(run * HOUR_MS))) run -= 24;
  return run;
};

/** Every settled hour of `coin`'s funding since `startMs`: its WAD hourly rate, by hour index. */
async function fundingHistory(coin: string, startMs: number): Promise<Map<number, bigint>> {
  const byHour = new Map<number, bigint>();
  for (let from = startMs; ; ) {
    const res = await fetch(INFO_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "fundingHistory", coin, startTime: from }),
    });
    if (!res.ok) throw new Error(`Hyperliquid ${res.status}`);
    const rows = (await res.json()) as { time: number; fundingRate: string }[];
    for (const r of rows) {
      const hour = Math.floor(r.time / HOUR_MS);
      // As the CRE feed does, refuse rather than guess between two settlements in one hour.
      if (byHour.has(hour)) throw new Error(`two ${coin} settlements in hour ${hour}`);
      byHour.set(hour, parseUnits(r.fundingRate, 18));
    }
    if (rows.length < PAGE) return byHour;
    from = rows[rows.length - 1].time + 1;
  }
}

/** The hour indices of the source's stored `timeframe` rows since `sinceHour`. */
async function storedHours(id: string, network: string, timeframe: string, sinceHour: number): Promise<number[]> {
  const rows = await fetchHistoricalMarketData(id, network, id, 0, Date.now() / HOUR_MS - sinceHour, { timeframe });
  return rows.map((r) => r.timestamp.getTime() / HOUR_MS);
}

async function main() {
  const [address, coin] = process.argv.slice(2);
  const daysArg = process.argv.indexOf("--days");
  const days = daysArg === -1 ? 365 : Number(process.argv[daysArg + 1]);
  const write = process.argv.includes("--write");
  const source = FUNDING_SOURCES.find((s) => s.address.toLowerCase() === address?.toLowerCase());
  if (!source || !coin || !(days > 0)) {
    throw new Error("usage: backfill-funding.ts <source address in FUNDING_SOURCES> <coin> [--days N] [--write]");
  }
  const id = source.address.toLowerCase();

  await initializeSecrets();
  const startHour = Math.floor(Date.now() / HOUR_MS) - days * 24;
  const rates = await fundingHistory(coin, startHour * HOUR_MS);
  const settled = [...rates.keys()].sort((a, b) => a - b);
  console.log(`${coin}: ${settled.length} settled hours from Hyperliquid since hour ${startHour}`);
  if (settled.length === 0) throw new Error(`Hyperliquid has no ${coin} funding history`);
  // An hour Hyperliquid never settled, with a later one that it did, paid no funding: the feed reports it
  // as 0% (packages/cre/hl-funding/funding.ts buildReport), and so does this.
  const reported = Array.from({ length: settled[settled.length - 1] - settled[0] + 1 }, (_, i) => settled[0] + i);
  for (const hour of reported) {
    if (rates.has(hour)) continue;
    console.warn(`hour ${hour} has no ${coin} settlement: recording 0%, as the feed does`);
    rates.set(hour, 0n);
  }
  const rows: MarketData[] = [];

  const storedHourly = new Set(await storedHours(id, source.network, "1h", startHour));
  for (const hour of reported) {
    if (storedHourly.has(hour)) continue;
    rows.push({
      ...indexSourceRow(source.network, source.address, annualizeHourlyFunding(rates.get(hour)!)),
      timeframe: "1h",
      timestamp: new Date(hour * HOUR_MS),
    });
  }

  for (const [timeframe, fires] of Object.entries(CADENCE)) {
    const hours = getLookbackHoursForTimeframe(timeframe);
    const stored = await storedHours(id, source.network, timeframe, startHour);
    // Midnights are the hour indices divisible by 24; the first whose window the fetched history spans.
    const lastMidnight = settled[settled.length - 1] + 1;
    for (let midnight = Math.ceil((startHour + hours) / 24) * 24; midnight <= lastMidnight; midnight += 24) {
      if (!fires(new Date(midnight * HOUR_MS))) continue;
      // A run's slot is the hours after the scheduled run before it (not its averaging window: 720 hours
      // reach back past a 28-day February's 1st), through its own midnight. The Lambda stamps a run at
      // its latest stored hour, the one before the midnight.
      const slotStart = previousRun(fires, midnight);
      if (stored.some((hour) => hour > slotStart && hour <= midnight)) continue;
      // A run at midnight averages the hours through the one before it.
      const stamp = midnight - 1;
      let sum = 0n;
      let complete = true;
      for (let hour = stamp - hours + 1; hour <= stamp && complete; hour++) {
        const rate = rates.get(hour);
        if (rate === undefined) complete = false;
        else sum += rate;
      }
      if (!complete) {
        console.warn(`skipping ${timeframe} at hour ${stamp}: its window starts before Hyperliquid's history`);
        continue;
      }
      rows.push({
        ...indexSourceRow(source.network, source.address, annualizeHourlyFunding(sum / BigInt(hours))),
        timeframe,
        timestamp: new Date(stamp * HOUR_MS),
      });
    }
  }

  for (const timeframe of ["1h", ...Object.keys(CADENCE)]) {
    const due = rows.filter((r) => r.timeframe === timeframe);
    const span =
      due.length === 0 ? "" : ` (${due[0].timestamp!.toISOString()} → ${due[due.length - 1].timestamp!.toISOString()})`;
    console.log(`${timeframe}: ${due.length} rows to write${span}`);
  }
  if (!write) {
    console.log("Dry run: pass --write to store them.");
    return;
  }
  for (let i = 0; i < rows.length; i += INSERT_BATCH) await storeMarketData(rows.slice(i, i + INSERT_BATCH));
  console.log(`Stored ${rows.length} rows for ${id} on ${source.network}.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
