import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { WAD, parseDecimalWad, parsePercentWad } from "./decimal";
import {
  FUNDING_PRINT_MAX_AGE_HOURS,
  MS_PER_DAY,
  MS_PER_HOUR,
  REVERSION_ANCHOR_WAD,
  basisAtTenor,
  boros30d,
  computeCenters,
  hyperliquidHourlyApr,
  spreadEndHour,
  trailing24hMean,
  venueSpread,
  type FundingPrint,
  type BorosMarket,
  type CenterInputs,
} from "./pricing";

type Fixture = {
  asOfMs: number;
  hyperliquid: [number, string][];
  binanceFunding: [number, string, number][];
  binanceBasis: { timeMs: number; spot: string; futures: { expiryMs: number; price: string }[] };
  boros: { tokenId: number; maturitySec: number; lastTradedApr: string; volume24h: string }[];
  expectedPercent: Record<string, number>;
};

const fx: Fixture = JSON.parse(readFileSync(join(import.meta.dir, "testdata/snapshot-2026-10-01.json"), "utf8"));
const pct = (x: bigint) => Number(x) / 1e16;
const pctWad = (x: number) => parsePercentWad(String(x));
/** quote_today.py works in float64; 1e-9 percentage points is far below anything posted. */
const TOLERANCE_WAD = 10n ** 7n;
const expectClose = (actual: bigint | null, expectedPercent: number, label: string) => {
  expect(actual, label).not.toBeNull();
  const diff = actual! - pctWad(expectedPercent);
  expect(diff < 0n ? -diff : diff, `${label}: ${pct(actual!)} vs ${expectedPercent}`).toBeLessThanOrEqual(TOLERANCE_WAD);
};

const hl = hyperliquidHourlyApr(fx.hyperliquid.map(([t, r]) => ({ timeMs: BigInt(t), rateWad: parseDecimalWad(r) })));
const binance: FundingPrint[] = fx.binanceFunding.map(([t, r, i]) => ({
  timeMs: BigInt(t),
  rateWad: parseDecimalWad(r),
  intervalHours: BigInt(i),
}));
const asOfMs = BigInt(fx.asOfMs);
const asOfHour = asOfMs / MS_PER_HOUR;
const futures = fx.binanceBasis.futures.map((f) => ({ expiryMs: BigInt(f.expiryMs), priceWad: parseDecimalWad(f.price) }));
const spot = parseDecimalWad(fx.binanceBasis.spot);
const basisTime = BigInt(fx.binanceBasis.timeMs);
const boros: BorosMarket[] = fx.boros.map((m) => ({
  tokenId: m.tokenId,
  maturityMs: BigInt(m.maturitySec) * 1000n,
  aprWad: parseDecimalWad(m.lastTradedApr),
  volume24h: parseDecimalWad(m.volume24h),
}));

describe("golden: research snapshot 2026-10-01 17:00 UTC vs quote_today.py", () => {
  const e = fx.expectedPercent;
  const inputs: CenterInputs = {
    boros30: boros30d(boros, asOfMs),
    basis30: basisAtTenor(futures, spot, basisTime, 30n),
    basis90: basisAtTenor(futures, spot, basisTime, 90n),
    spread: venueSpread(hl, binance, asOfHour),
    hl24hMean: trailing24hMean(hl, asOfHour),
    borosMaxGapWad: null,
  };

  test("intermediates", () => {
    expectClose(inputs.hl24hMean, e.hl24hMean, "HL 24h mean");
    expectClose(inputs.spread, e.venueSpread, "venue spread");
    expectClose(inputs.boros30, e.boros30, "Boros 30d");
    expectClose(inputs.basis30, e.basis30, "basis 30d");
    expectClose(basisAtTenor(futures, spot, basisTime, 60n), e.basis60, "basis 60d");
    expectClose(inputs.basis90, e.basis90, "basis 90d");
  });

  test("centers and their sources", () => {
    const c = computeCenters(inputs);
    expectClose(c[30].rateWad, e.center30, "30d center");
    expectClose(c[60].rateWad, e.center60, "60d center");
    expectClose(c[90].rateWad, e.center90, "90d center");
    expect([c[30].source, c[60].source, c[90].source]).toEqual(["boros", "midpoint", "basis+spread"]);
  });
});

describe("fallbacks (pipeline note; not exercised by the answer key)", () => {
  const base: CenterInputs = {
    boros30: pctWad(8.3),
    basis30: pctWad(5.0),
    basis90: pctWad(5.1),
    spread: pctWad(2.4),
    hl24hMean: pctWad(20),
    borosMaxGapWad: null,
  };

  test("30d falls back to basis + spread without Boros, and when Boros fails the cross-check", () => {
    expect(computeCenters({ ...base, boros30: null })[30]).toEqual({ rateWad: pctWad(7.4), source: "basis+spread" });
    const checked = { ...base, borosMaxGapWad: pctWad(0.5) };
    expect(computeCenters(checked)[30]).toEqual({ rateWad: pctWad(7.4), source: "basis+spread" });
    expect(computeCenters({ ...checked, borosMaxGapWad: pctWad(1) })[30].source).toBe("boros");
  });

  test("without the Binance feed, 60d and 90d revert and 30d keeps Boros", () => {
    const c = computeCenters({ ...base, basis30: null, basis90: null, spread: null });
    expect(c[30].source).toBe("boros");
    // 10.95 + 0.2 × (20 − 10.95) = 12.76; at 30d β = 0.3 gives 13.665
    expect(c[60]).toEqual({ rateWad: pctWad(12.76), source: "reversion" });
    expect(c[90]).toEqual({ rateWad: pctWad(12.76), source: "reversion" });
    const none = computeCenters({ ...base, boros30: null, basis30: null, basis90: null, spread: null });
    expect(none[30]).toEqual({ rateWad: pctWad(13.665), source: "reversion" });
  });

  test("the anchor is 10.95% and a missing 24h mean fails closed only when reversion is needed", () => {
    expect(REVERSION_ANCHOR_WAD).toBe(pctWad(10.95));
    expect(() => computeCenters({ ...base, hl24hMean: null })).not.toThrow();
    expect(() => computeCenters({ ...base, spread: null, hl24hMean: null })).toThrow();
  });
});

describe("input rules", () => {
  const day = MS_PER_DAY;
  const now = 1_000n * day;

  test("basis drops a future in its last 7 days and reads the next one flat", () => {
    const fut = (days: bigint, price: string) => ({ expiryMs: now + days * day, priceWad: parseDecimalWad(price) });
    const s = parseDecimalWad("100");
    // 1% over 73 days = 5%/yr; 1% over 6 days would read 60.8%/yr
    const near = fut(6n, "101");
    const next = fut(73n, "101");
    expect(basisAtTenor([near, next], s, now, 30n)).toBe(pctWad(5));
    expect(basisAtTenor([fut(7n, "101"), next], s, now, 7n)).toBe((WAD * 365n) / 700n);
    expect(basisAtTenor([near], s, now, 30n)).toBeNull();
  });

  test("Boros: last-3-day and no-volume gates, dollar markets first, nearest within 20-45 days", () => {
    const m = (days: number, apr: string, tokenId = 3, volume = "1"): BorosMarket => ({
      tokenId,
      maturityMs: now + BigInt(Math.round(days * 24)) * MS_PER_HOUR,
      aprWad: parsePercentWad(apr),
      volume24h: parseDecimalWad(volume),
    });
    expect(boros30d([m(20, "8"), m(40, "10")], now)).toBe(pctWad(9));
    expect(boros30d([m(2, "50"), m(33, "9")], now)).toBe(pctWad(9)); // 2 days left: dropped
    expect(boros30d([m(25, "9"), m(40, "10", 3, "0")], now)).toBe(pctWad(9)); // no trade: dropped
    expect(boros30d([m(25, "9", 1), m(40, "10", 1), m(35, "7", 3)], now)).toBe(pctWad(7)); // dollar market only
    expect(boros30d([m(50, "9")], now)).toBeNull(); // nearest outside 20-45 days
  });

  test("Hyperliquid gaps: buckets by hour, fills at most the first 3 hours of a gap", () => {
    const h = 100n;
    const series = hyperliquidHourlyApr([
      { timeMs: h * MS_PER_HOUR + 59n, rateWad: 0n },
      { timeMs: (h + 6n) * MS_PER_HOUR + 12n, rateWad: 6n * WAD },
    ]);
    expect([...series.keys()].sort()).toEqual([h, h + 1n, h + 2n, h + 3n, h + 6n]);
    expect(series.get(h + 2n)).toBe(2n * WAD * 8760n);
  });

  test("a Binance print stands for at most 15 hours; the spread needs 70% of 90 days", () => {
    const hour = 10_000n;
    const flat = new Map<bigint, bigint>();
    for (let k = 0n; k < 2160n; k++) flat.set(hour - k, pctWad(10));
    const print = (h: bigint): FundingPrint => ({ timeMs: h * MS_PER_HOUR, rateWad: 0n, intervalHours: 8n });
    const prints: FundingPrint[] = [];
    for (let h = hour - 2159n; h <= hour - 16n; h += 8n) prints.push(print(h));
    expect(venueSpread(flat, prints, hour)).toBe(pctWad(10));

    const sparse = prints.filter((_, i) => i < 180); // ~1440 hours covered
    expect(venueSpread(flat, sparse, hour)).toBeNull();
    expect(FUNDING_PRINT_MAX_AGE_HOURS).toBe(15n);
  });

  test("the spread window ends at the latest venue print, so a month-old archive still prices", () => {
    const now = 20_000n;
    const lastPrint = now - 30n * 24n; // archive ends a month back
    const hl = new Map<bigint, bigint>();
    for (let h = lastPrint - 2159n; h <= now; h++) hl.set(h, pctWad(10));
    const prints: FundingPrint[] = [];
    for (let h = lastPrint - 2159n; h <= lastPrint; h += 8n) prints.push({ timeMs: h * MS_PER_HOUR, rateWad: 0n, intervalHours: 8n });

    expect(spreadEndHour(now, prints)).toBe(prints[prints.length - 1].timeMs / MS_PER_HOUR);
    expect(venueSpread(hl, prints, spreadEndHour(now, prints)!)).toBe(pctWad(10));
    expect(venueSpread(hl, prints, now)).toBeNull(); // ending at now, the missing month fails coverage
    expect(spreadEndHour(lastPrint - 10n, prints)).toBe(lastPrint - 10n); // Hyperliquid behind the venue
    expect(spreadEndHour(now, [])).toBeNull();
  });

  test("decimal parsing covers exponent form", () => {
    expect(parseDecimalWad("1.25e-05")).toBe(125n * 10n ** 11n);
    expect(parseDecimalWad("-2.44e-06")).toBe(-244n * 10n ** 10n);
    expect(parseDecimalWad("84612.9")).toBe(846129n * 10n ** 17n);
    expect(() => parseDecimalWad("1,5")).toThrow();
  });
});
