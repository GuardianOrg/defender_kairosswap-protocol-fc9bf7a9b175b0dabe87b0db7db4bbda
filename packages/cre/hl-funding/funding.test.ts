import { describe, expect, test } from "bun:test";
import {
  MAX_HOURS_PER_REPORT,
  annualizeHourlyWad,
  buildReport,
  hourIndexOf,
  parseSignedDecimalWad,
  settlementsOf,
  type ReportHour,
  type Settlement,
} from "./funding";

const H0 = 497_316n; // 2026-09-25T12:00:00Z
const ms = (hour: bigint, jitterMs = 40n) => hour * 3_600_000n + jitterMs;
const MAX_ABS = 40_000_000_000_000_000n; // 4% an hour
const SKIP_AFTER = 6n;

/** Settlements for the given hours, each at 0.00125% an hour. */
const settled = (...hours: bigint[]): Settlement[] =>
  hours.map((h) => ({ hour: h.toString(), settledAtMs: ms(h).toString(), fundingRate: "0.0000125" }));

describe("parseSignedDecimalWad", () => {
  test("parses Hyperliquid's baseline hourly rate exactly", () => {
    expect(parseSignedDecimalWad("0.0000125")).toBe(12_500_000_000_000n);
  });

  test("parses negative rates and zero", () => {
    expect(parseSignedDecimalWad("-0.0000586636")).toBe(-58_663_600_000_000n);
    expect(parseSignedDecimalWad("0")).toBe(0n);
  });

  test("accepts 18 fractional digits and rejects 19", () => {
    expect(parseSignedDecimalWad("0.000000000000000001")).toBe(1n);
    expect(() => parseSignedDecimalWad("0.0000000000000000001")).toThrow();
  });

  test("rejects exponents, plus signs, leading zeros, and blanks", () => {
    for (const bad of ["1.25e-5", "+0.1", "01.0", ".5", "5.", "", " 0.1", "--0.1"]) {
      expect(() => parseSignedDecimalWad(bad)).toThrow();
    }
  });
});

describe("annualizeHourlyWad", () => {
  test("baseline 0.00125%/h is 10.95%/yr", () => {
    expect(annualizeHourlyWad(12_500_000_000_000n)).toBe(109_500_000_000_000_000n);
  });
});

describe("hourIndexOf", () => {
  test("absorbs settlement-time millisecond jitter", () => {
    expect(hourIndexOf(1_790_337_600_040n)).toBe(hourIndexOf(1_790_337_600_000n));
    expect(hourIndexOf(1_790_341_200_017n)).toBe(hourIndexOf(1_790_337_600_000n) + 1n);
  });
});

describe("settlementsOf", () => {
  const body = [
    { coin: "BTC", fundingRate: "0.0000125", premium: "-0.0001", time: Number(ms(H0 + 1n)) },
    { coin: "ETH", fundingRate: "0.0000300", premium: "-0.0001", time: Number(ms(H0 + 1n)) },
    { coin: "BTC", fundingRate: "-0.000002", premium: "-0.0002", time: Number(ms(H0 + 2n)) },
    { coin: "BTC", fundingRate: "0.0000125", premium: "-0.0001", time: Number(ms(H0)) },
  ];

  test("keeps one coin's settlements, oldest first, keyed by hour", () => {
    expect(settlementsOf(body, "BTC", ms(H0 + 3n), 20_000n)).toEqual([
      { hour: H0.toString(), settledAtMs: ms(H0).toString(), fundingRate: "0.0000125" },
      { hour: (H0 + 1n).toString(), settledAtMs: ms(H0 + 1n).toString(), fundingRate: "0.0000125" },
      { hour: (H0 + 2n).toString(), settledAtMs: ms(H0 + 2n).toString(), fundingRate: "-0.000002" },
    ]);
  });

  test("leaves settlements younger than the minimum age for the next run", () => {
    const justAfter = ms(H0 + 2n) + 10_000n;
    expect(settlementsOf(body, "BTC", justAfter, 20_000n).map((s) => s.hour)).toEqual([
      H0.toString(),
      (H0 + 1n).toString(),
    ]);
  });

  test("fails closed on two settlements in one hour or a malformed response", () => {
    const twice = [...body, { coin: "BTC", fundingRate: "0", premium: "0", time: Number(ms(H0, 900n)) }];
    expect(() => settlementsOf(twice, "BTC", ms(H0 + 3n), 0n)).toThrow();
    expect(() => settlementsOf({ error: "bad" }, "BTC", ms(H0), 0n)).toThrow();
    expect(() => settlementsOf([{ coin: "BTC", fundingRate: 1, time: 1 }], "BTC", ms(H0), 0n)).toThrow();
  });
});

describe("buildReport", () => {
  test("reports every settled hour from the first one asked for", () => {
    const report = buildReport(settled(H0, H0 + 1n, H0 + 2n), H0 + 1n, ms(H0 + 3n), SKIP_AFTER, MAX_ABS);
    expect(report).toEqual([
      { hour: H0 + 1n, hourlyRateWad: 12_500_000_000_000n, settledAt: ms(H0 + 1n) / 1000n },
      { hour: H0 + 2n, hourlyRateWad: 12_500_000_000_000n, settledAt: ms(H0 + 2n) / 1000n },
    ]);
  });

  test("is empty when nothing settled after the feed's latest hour", () => {
    expect(buildReport(settled(H0, H0 + 1n), H0 + 2n, ms(H0 + 2n), SKIP_AFTER, MAX_ABS)).toEqual([]);
    expect(buildReport([], H0, ms(H0 + 2n), SKIP_AFTER, MAX_ABS)).toEqual([]);
  });

  test("stops at the receiver's per-report limit; the next run continues", () => {
    const hours = Array.from({ length: 30 }, (_, i) => H0 + BigInt(i));
    const report = buildReport(settled(...hours), H0, ms(H0 + 30n), SKIP_AFTER, MAX_ABS);
    expect(report.length).toBe(MAX_HOURS_PER_REPORT);
    expect(report[report.length - 1].hour).toBe(H0 + 23n);
  });

  test("waits at a fresh hole instead of skipping it", () => {
    // H0+1 is missing but only 2 hours old: report up to H0 and stop.
    const report = buildReport(settled(H0, H0 + 2n), H0, ms(H0 + 3n), SKIP_AFTER, MAX_ABS);
    expect(report.map((h) => h.hour)).toEqual([H0]);
  });

  test("reports an old hole as an unsettled zero hour once a later hour has settled", () => {
    const now = ms(H0 + 1n + SKIP_AFTER);
    const report = buildReport(settled(H0, H0 + 2n), H0, now, SKIP_AFTER, MAX_ABS);
    expect(report.map((h) => [h.hour, h.hourlyRateWad, h.settledAt])).toEqual([
      [H0, 12_500_000_000_000n, ms(H0) / 1000n],
      [H0 + 1n, 0n, 0n],
      [H0 + 2n, 12_500_000_000_000n, ms(H0 + 2n) / 1000n],
    ]);
  });

  test("catches up across a gap of any length in reports the receiver accepts", () => {
    // CreFundingFeed: unsettled hours are MIN_UNSETTLED_AGE_HOURS (6) old, and a report ends on a settled
    // hour unless it is full and holds no settled hour (the feed's history already exists here).
    const accepted = (r: ReportHour[], nowHour: bigint) =>
      r.every((h) => h.settledAt !== 0n || h.hour + 6n <= nowHour) &&
      (r[r.length - 1].settledAt !== 0n || (r.length === MAX_HOURS_PER_REPORT && r.every((h) => h.settledAt === 0n)));

    for (const gap of [23n, 24n, 25n, 48n]) {
      // The feed's latest hour is H0 - 1; nothing settles for `gap` hours, then three hours do.
      const resume = H0 + gap;
      const now = ms(resume + 3n + SKIP_AFTER);
      const history = settled(resume, resume + 1n, resume + 2n);
      const reported: ReportHour[] = [];
      for (let next = H0; next <= resume + 2n; ) {
        const report = buildReport(history, next, now, SKIP_AFTER, MAX_ABS);
        expect(report.length).toBeGreaterThan(0);
        expect(accepted(report, hourIndexOf(now))).toBe(true);
        reported.push(...report);
        next = report[report.length - 1].hour + 1n;
      }
      expect(reported.map((h) => h.hour)).toEqual(Array.from({ length: Number(gap) + 3 }, (_, i) => H0 + BigInt(i)));
      expect(reported.filter((h) => h.settledAt === 0n).length).toBe(Number(gap));
    }
  });

  test("never ends a report on an unsettled hour after a settled one", () => {
    // The limit falls right after a hole, so the hole waits for the next report.
    const hours = Array.from({ length: 30 }, (_, i) => H0 + BigInt(i)).filter((h) => h !== H0 + 23n);
    const report = buildReport(settled(...hours), H0, ms(H0 + 40n), SKIP_AFTER, MAX_ABS);
    expect(report.length).toBe(23);
    expect(report[report.length - 1].settledAt).not.toBe(0n);
  });

  test("fails closed on a rate beyond the bound", () => {
    const wild: Settlement[] = [{ hour: H0.toString(), settledAtMs: ms(H0).toString(), fundingRate: "0.05" }];
    expect(() => buildReport(wild, H0, ms(H0 + 1n), SKIP_AFTER, MAX_ABS)).toThrow();
  });
});
