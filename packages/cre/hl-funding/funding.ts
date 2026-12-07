import { z } from "zod";

// Hyperliquid settles funding hourly. The receiver keeps hourly rates as WAD fractions and annualizes
// them for SwapCore over a 365-day year (SwapFormulas.SECONDS_IN_YEAR): annual = hourly × 8760.
const HOURS_PER_YEAR = 8760n;
export const MS_PER_HOUR = 3_600_000n;
const WAD_DECIMALS = 18;
/** CreFundingFeed.MAX_HOURS_PER_REPORT. */
export const MAX_HOURS_PER_REPORT = 24;

const fundingHistorySchema = z.array(
  z.object({
    coin: z.string(),
    fundingRate: z.string(),
    time: z.number().int().nonnegative(),
  }),
);

/** One settlement as a node observed it; strings so identical consensus compares exact values. */
export type Settlement = { hour: string; settledAtMs: string; fundingRate: string };

/** One hour of a report. `settledAt` (seconds) is 0 for an hour Hyperliquid never settled. */
export type ReportHour = { hour: bigint; hourlyRateWad: bigint; settledAt: bigint };

/** Signed decimal string → WAD bigint. Rejects exponents, signs other than a leading '-', and >18 decimals. */
export function parseSignedDecimalWad(value: string): bigint {
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d{1,18}))?$/.exec(value);
  if (!match) throw new Error(`not a signed decimal with at most ${WAD_DECIMALS} fractional digits: ${value}`);
  const [, sign, whole, fraction = ""] = match;
  const magnitude = BigInt(whole) * 10n ** BigInt(WAD_DECIMALS) + BigInt(fraction.padEnd(WAD_DECIMALS, "0"));
  return sign === "-" ? -magnitude : magnitude;
}

export const annualizeHourlyWad = (hourlyWad: bigint): bigint => hourlyWad * HOURS_PER_YEAR;

export const hourIndexOf = (settledAtMs: bigint): bigint => settledAtMs / MS_PER_HOUR;

/**
 * Every `coin` settlement in a fundingHistory response that is at least `minAgeMs` old at `nowMs`,
 * oldest first. Fails closed on a malformed response or two settlements in one hour.
 */
export function settlementsOf(body: unknown, coin: string, nowMs: bigint, minAgeMs: bigint): Settlement[] {
  const entries = fundingHistorySchema
    .parse(body)
    .filter((e) => e.coin === coin && BigInt(e.time) + minAgeMs <= nowMs)
    .sort((a, b) => a.time - b.time);
  const settlements: Settlement[] = [];
  for (const e of entries) {
    const hour = hourIndexOf(BigInt(e.time)).toString();
    // Never seen in Oct 2024–Oct 2026 (one settlement every hour, latest 14m47s after the mark). If it
    // happens, Hyperliquid replayed a halt, changed its interval, or issued a correction, and each needs
    // different handling, so this stops every run until a reviewed fix ships (see the README).
    if (settlements.length > 0 && settlements[settlements.length - 1].hour === hour) {
      throw new Error(`two ${coin} settlements in hour ${hour}`);
    }
    settlements.push({ hour, settledAtMs: String(e.time), fundingRate: e.fundingRate });
  }
  return settlements;
}

/**
 * The consecutive hours from `firstHour` to report next, at most MAX_HOURS_PER_REPORT, ending at a
 * settled hour (empty when there is nothing new).
 *
 * An hour with no settlement while a later one exists is a hole. It is reported as unsettled (rate 0,
 * `settledAt` 0) only once it is at least `skipAfterHours` old, since Hyperliquid paid no funding for
 * it; until then the report stops before it, so an API that is merely slow never loses an hour.
 *
 * A hole of MAX_HOURS_PER_REPORT hours or more fills a whole report with no settled hour to end on, so
 * that report goes out as nothing but unsettled hours (the receiver accepts exactly that case) and the
 * next run continues past it.
 */
export function buildReport(
  settlements: Settlement[],
  firstHour: bigint,
  nowMs: bigint,
  skipAfterHours: bigint,
  maxAbsHourlyWad: bigint,
): ReportHour[] {
  const byHour = new Map(settlements.map((s) => [BigInt(s.hour), s]));
  const lastSettled = settlements.length === 0 ? -1n : BigInt(settlements[settlements.length - 1].hour);
  const nowHour = hourIndexOf(nowMs);

  const report: ReportHour[] = [];
  for (let hour = firstHour; hour <= lastSettled && report.length < MAX_HOURS_PER_REPORT; hour++) {
    const s = byHour.get(hour);
    if (s) {
      const hourlyRateWad = parseSignedDecimalWad(s.fundingRate);
      if (hourlyRateWad > maxAbsHourlyWad || hourlyRateWad < -maxAbsHourlyWad) {
        throw new Error(`hour ${hour} funding ${s.fundingRate} exceeds ±${maxAbsHourlyWad} WAD`);
      }
      report.push({ hour, hourlyRateWad, settledAt: BigInt(s.settledAtMs) / 1000n });
    } else if (nowHour - hour >= skipAfterHours) {
      report.push({ hour, hourlyRateWad: 0n, settledAt: 0n });
    } else {
      break;
    }
  }
  let end = report.length;
  while (end > 0 && report[end - 1].settledAt === 0n) end--;
  if (end === 0 && report.length === MAX_HOURS_PER_REPORT) return report;
  return report.slice(0, end);
}
