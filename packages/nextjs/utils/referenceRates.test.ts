/**
 * Run: pnpm test:reference-rates (or tsx utils/referenceRates.test.ts)
 */
import {
  type ChartRow,
  DEFAULT_RANGE,
  RANGES,
  defaultTenor,
  findTenor,
  fixedField,
  formatRatePct,
  formatSpreadBps,
  latestLegs,
  mergeSeries,
  pairedAsset,
  rangeFor,
  rateAxis,
  rateDetail,
  referenceField,
  seriesSlot,
  smoothField,
  smoothRows,
  smoothingSpan,
  tenorKey,
  tenorShortLabel,
  tenorsOf,
} from "./referenceRates";
import type { SwapRatePoint } from "./trade/rateHistory";

let failures = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  const ok = a === b;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${a}, want ${b}`);
};

const DAY = 86_400;

// ── Ranges ──
eq("default range", rangeFor(undefined).key, DEFAULT_RANGE);
eq("a named range, any case", rangeFor("90D").key, "90d");
eq("an unknown range falls back", rangeFor("1y").key, DEFAULT_RANGE);
eq(
  "short ranges read hourly bars",
  RANGES.filter(r => r.days <= 30).every(r => r.timeframe === "1h"),
  true,
);
eq("90 days reads daily bars", rangeFor("90d").timeframe, "1d");

// ── Tenors ──
eq("tenor key in days", tenorKey(30 * DAY), "30d");
eq("tenor key for a sub-day term", tenorKey(12 * 3600), "12h");
eq("toggle label", tenorShortLabel(DAY), "1D");
const groups = [
  { terms: [{ termSec: 90 * DAY }, { termSec: DAY }, { termSec: 30 * DAY }] },
  { terms: [{ termSec: 30 * DAY }, { termSec: 60 * DAY }] },
];
eq("every tenor once, ascending", tenorsOf(groups), [DAY, 30 * DAY, 60 * DAY, 90 * DAY]);
eq("no rates, no tenors", tenorsOf([]), []);
const tenors = tenorsOf(groups);
eq("find a tenor by key", findTenor(tenors, "60d"), 60 * DAY);
eq("find is case-insensitive", findTenor(tenors, " 90D "), 90 * DAY);
eq("a tenor nobody offers is not found", findTenor(tenors, "7d"), undefined);
eq("no key, no tenor", findTenor(tenors, null), undefined);
eq("default tenor: 30 days when offered", defaultTenor(tenors), 30 * DAY);
eq("default tenor: else the shortest of a week or more", defaultTenor([DAY, 60 * DAY, 90 * DAY]), 60 * DAY);
eq("default tenor: else the shortest", defaultTenor([DAY, 2 * DAY]), DAY);
eq("default tenor: none", defaultTenor([]), undefined);

// ── mergeSeries: one time grid, gaps kept ──
const T0 = Date.parse("2026-11-01T00:00:00Z") / 1000;
const a: SwapRatePoint[] = [
  { t: T0 + 2, fixed: 5.1, reference: 4.8 },
  { t: T0 + 3600 + 1, fixed: null, reference: 4.9 },
];
const b: SwapRatePoint[] = [
  { t: T0, fixed: 6.0, reference: 5.5 },
  // Two readings in one bar: the newer one wins.
  { t: T0 + 7200, fixed: 6.1, reference: 5.6 },
  { t: T0 + 7200 + 30, fixed: 6.2, reference: 5.7 },
];
const merged = mergeSeries(
  [
    { key: "a", points: a },
    { key: "b", points: b },
  ],
  "1h",
);
eq(
  "rows on the hourly grid, oldest first",
  merged.map(r => r.t - T0),
  [0, 3600, 7200],
);
eq("readings a second apart share a row", [merged[0][fixedField("a")], merged[0][fixedField("b")]], [5.1, 6.0]);
eq("an invalid leg stays null (a gap, never 0)", merged[1][fixedField("a")], null);
eq("the other leg of that reading is kept", merged[1][referenceField("a")], 4.9);
eq("a market with no row in a bar has no field there", fixedField("b") in merged[1], false);
eq("newest reading in a bar wins", merged[2][fixedField("b")], 6.2);
eq(
  "daily bars group a day",
  mergeSeries([{ key: "a", points: a }], "1d").map(r => r.t - T0),
  [0],
);
eq("no series, no rows", mergeSeries([], "1h"), []);
{
  // A collector outage: no market has a row for two hours. Each missing bar still gets an (empty) row, so the chart
  // and the smoothing see a gap there instead of joining the readings on either side.
  const outage = mergeSeries(
    [
      {
        key: "a",
        points: [
          { t: T0, fixed: 5, reference: 4 },
          { t: T0 + 3 * 3600, fixed: 9, reference: 8 },
        ],
      },
      { key: "b", points: [{ t: T0 + 3 * 3600 + 5, fixed: 6, reference: 5 }] },
    ],
    "1h",
  );
  eq(
    "every bar from the first reading to the last has a row",
    outage.map(r => r.t - T0),
    [0, 3600, 7200, 10800],
  );
  eq("a bar nobody read is empty: a gap for every market", [outage[1], outage[2]].map(Object.keys), [["t"], ["t"]]);
  eq(
    "smoothing does not average across the outage",
    smoothRows(outage, [fixedField("a")], 2).map(r => r[smoothField(fixedField("a"))]),
    [5, undefined, undefined, 9],
  );
}

// ── smoothRows: display-only, never across a gap, ends kept ──
{
  const f = "fixed:a";
  const sf = smoothField(f);
  const rowsOf = (values: (number | null | undefined)[]) =>
    values.map((v, i): ChartRow => (v === undefined ? { t: i } : { t: i, [f]: v }));
  const smooth = (values: (number | null | undefined)[], h: number) =>
    smoothRows(rowsOf(values), [f], h).map(r => (sf in r ? r[sf] : "absent"));
  eq("a spike is spread, the ends stay put", smooth([5, 5, 8, 5, 5], 1), [5, 5.75, 6.5, 5.75, 5]);
  eq("half-width 0 is the readings", smooth([5, 7, 6], 0), [5, 7, 6]);
  // Middle: weights 1,2,3,2,1 → 39/9. Next to the end the window is one bar either side: (3 + 2·10 + 5) / 4.
  eq(
    "the window narrows evenly at the ends",
    smooth([1, 2, 3, 10, 5], 2).map(v => (typeof v === "number" ? Math.round(v * 1e6) / 1e6 : v)),
    [1, 2, 4.333333, 7, 5],
  );
  eq("never across a gap; the gap stays", smooth([5, 6, null, 8, 9], 2), [5, 6, null, 8, 9]);
  eq("a missing row is a gap too", smooth([4, 6, 4, undefined, 7], 1), [4, 5, 4, "absent", 7]);
  const raw = rowsOf([5, 5, 8, 5, 5]);
  const out = smoothRows(raw, [f], 1);
  eq(
    "the readings are left as they were",
    out.map(r => r[f]),
    [5, 5, 8, 5, 5],
  );
  eq("the input rows are not changed", sf in raw[2], false);
  eq("one point per bar, as before", out.length, raw.length);
}
eq("smoothing span, hourly", smoothingSpan(rangeFor("30d")), "9 hours");
eq("smoothing span, daily", smoothingSpan(rangeFor("90d")), "3 days");
eq("no smoothing, no span", smoothingSpan({ ...rangeFor("7d"), smoothBars: 0 }), undefined);

// ── latestLegs ──
eq("newest valid reading per leg", latestLegs(a), {
  fixed: { pct: 5.1, t: T0 + 2 },
  reference: { pct: 4.9, t: T0 + 3601 },
});
eq("nothing valid, nothing shown", latestLegs([{ t: T0, fixed: null, reference: null }]), {});
eq("a 0% reading is a real one", latestLegs([{ t: T0, fixed: 0, reference: 0 }]).fixed, { pct: 0, t: T0 });

// ── Formatting ──
eq("percent", formatRatePct(5.123), "5.12%");
eq("percent rounds", formatRatePct(5.125001), "5.13%");
eq("zero", formatRatePct(0), "0.00%");
eq("negative with a true minus", formatRatePct(-0.4), "−0.40%");
eq("a negative that rounds to zero reads 0.00%", formatRatePct(-0.001), "0.00%");
eq("spread above", formatSpreadBps(5.12, 4.8), "+32 bps");
eq("spread below", formatSpreadBps(4.75, 4.8), "−5 bps");
eq("no spread", formatSpreadBps(4.8, 4.8), "0 bps");

eq("percent with fewer places", formatRatePct(5.5, 1), "5.5%");
eq("whole percent", formatRatePct(5, 0), "5%");

// ── rateAxis: round steps, at most six gaps, snapped outward ──
eq("4.6 to 6.4 steps by a half point", rateAxis(4.6, 6.4), {
  domain: [4.5, 6.5],
  ticks: [4.5, 5, 5.5, 6, 6.5],
  decimals: 1,
});
eq("a wide spread steps by whole points", rateAxis(3.85, 6.75).ticks, [3, 4, 5, 6, 7]);
eq("a tight spread steps finely", rateAxis(4.81, 4.93), {
  domain: [4.75, 5],
  ticks: [4.75, 4.8, 4.85, 4.9, 4.95, 5],
  decimals: 2,
});
eq("a reading on a tick still gets room", rateAxis(5, 5.5).domain, [4.8, 5.6]);
eq("a flat series gets a step either side", rateAxis(5, 5).ticks.length >= 2, true);
eq("negative readings", rateAxis(-0.4, 0.3).ticks, [-0.6, -0.4, -0.2, 0, 0.2, 0.4]);
eq("no float noise in ticks", rateAxis(0.15, 0.4).ticks, [0.1, 0.2, 0.3, 0.4, 0.5]);

// ── Labels ──
eq("paired asset of a Morpho market", pairedAsset("Morpho Blue cbBTC/USDC borrow index", "USDC"), "cbBTC");
eq("paired asset, either order", pairedAsset("Morpho Blue USDC/cbBTC borrow index", "usdc"), "cbBTC");
eq("no pair named", pairedAsset("Aave V3 Ethereum USDC variable borrow index", "USDC"), undefined);
eq("no description", pairedAsset(null, "USDC"), undefined);
eq("Aave detail", rateDetail("Aave V3", "Aave V3 Ethereum USDC variable borrow index", "USDC"), "Aave V3");
eq(
  "Morpho detail names the collateral",
  rateDetail("Morpho Blue", "Morpho Blue cbBTC/USDC borrow index", "USDC"),
  "Morpho Blue · cbBTC",
);
eq("venue from the description when the catalogue has none", rateDetail(null, "Aave V3 USDT index", "USDT"), "Aave V3");
eq("nothing known", rateDetail(null, null, "USDC"), undefined);

// ── Series colour slots ──
eq("slots follow catalogue order", [0, 1, 2, 3].map(seriesSlot), [1, 2, 3, 4]);
eq("past the validated slots: neutral", seriesSlot(4), null);
eq("no index: neutral", seriesSlot(-1), null);

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall passed");
