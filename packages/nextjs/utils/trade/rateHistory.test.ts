/**
 * Run: pnpm test:trade (or tsx utils/trade/rateHistory.test.ts)
 */
import {
  type RatePoint,
  apiNetworkFor,
  historyFrom,
  historyQuery,
  historyRange,
  historyRangeText,
  parseRateHistory,
  parseSwapRateHistory,
  sparkline,
} from "./rateHistory";

let failures = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  const ok = a === b;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${a}, want ${b}`);
};
const ok = (name: string, cond: boolean) => {
  if (!cond) failures++;
  console.log(`${cond ? "PASS" : "FAIL"} ${name}`);
};

// ── apiNetworkFor: the API's own names, nothing for a chain it keeps no history for ──
eq("mainnet", apiNetworkFor(1), "mainnet");
eq("sepolia (the API accepts it)", apiNetworkFor(11155111), "sepolia");
eq("base", apiNetworkFor(8453), "base");
eq("base sepolia reads base", apiNetworkFor(84532), "base");
eq("arbitrum", apiNetworkFor(42161), "arbitrum");
eq("optimism", apiNetworkFor(10), "optimism");
eq("polygon", apiNetworkFor(137), "polygon");
eq("a local chain has no history (never base)", apiNetworkFor(31337), null);
eq("an unknown chain has no history", apiNetworkFor(999), null);

// ── historyQuery: hourly bars of one tenor ──
eq("query with a tenor", historyQuery({ network: "mainnet", marketId: "0xabc", termSec: 2_592_000 }), {
  network: "mainnet",
  market_id: "0xabc",
  timeframe: "1h",
  tenor: "2592000",
});
eq("query without a tenor", historyQuery({ network: "sepolia", marketId: "0xabc" }), {
  network: "sepolia",
  market_id: "0xabc",
  timeframe: "1h",
});
eq(
  "a term that is not a positive whole number of seconds is left out",
  historyQuery({ network: "base", marketId: "0xabc", termSec: 1.5 }),
  { network: "base", market_id: "0xabc", timeframe: "1h" },
);

// ── parseRateHistory ──
const T0 = Date.parse("2026-10-01T00:00:00Z") / 1000;
const iso = (s: number) => new Date(s * 1000).toISOString().replace(/\.000Z$/, "Z");
const rows = [
  // Out of order on purpose; the parser sorts.
  { timestamp: iso(T0 + 7200), reference_rate: 0.0612, tenor: 2592000 },
  { timestamp: iso(T0), reference_rate: 0.051, tenor: 2592000 },
  // A failed oracle read: skipped, never drawn as 0.
  { timestamp: iso(T0 + 3600), reference_rate: null, tenor: 2592000 },
  // MySQL DECIMAL comes back as a string.
  { timestamp: iso(T0 + 10800), reference_rate: "0.0475", tenor: 2592000 },
  // A second tenor at a time already seen: the first row wins.
  { timestamp: iso(T0 + 7200), reference_rate: 0.09, tenor: 5184000 },
  // No time, or junk: skipped.
  { reference_rate: 0.05 },
  { timestamp: "not a date", reference_rate: 0.05 },
  { timestamp: iso(T0 + 14400), reference_rate: "abc" },
  null,
];
const parsed = parseRateHistory({ data: rows, count: rows.length });
eq(
  "parses, sorts, dedupes by time and skips nulls",
  parsed.map(p => [p.t - T0, Math.round(p.pct * 1e6) / 1e6]),
  [
    [0, 5.1],
    [7200, 6.12],
    [10800, 4.75],
  ],
);
eq("a bare array parses the same", parseRateHistory(rows).length, 3);
eq("a 404 body (no data) is empty", parseRateHistory({ error: "No historical swap rate data found" }), []);
eq("garbage is empty", parseRateHistory("nope"), []);
eq("a numeric time in ms", parseRateHistory([{ timestamp: T0 * 1000, reference_rate: 0.05 }])[0].t, T0);
eq("a numeric time in s", parseRateHistory([{ timestamp: T0, reference_rate: 0.05 }])[0].t, T0);
eq("a 0% rate is a real reading", parseRateHistory([{ timestamp: iso(T0), reference_rate: 0 }])[0].pct, 0);

// ── historyFrom: two readings or nothing (a line is never made up) ──
eq("no readings: unavailable", historyFrom([]), { status: "unavailable", points: [] });
eq("one reading: unavailable, no line", historyFrom([{ t: T0, pct: 5 }]), { status: "unavailable", points: [] });
eq("two readings: loaded", historyFrom(parsed.slice(0, 2)).status, "loaded");

// ── range ──
const pts: RatePoint[] = [
  { t: 0, pct: 5.6 },
  { t: 1, pct: 4.62 },
  { t: 2, pct: 6.21 },
  { t: 3, pct: 5.1 },
];
eq("range", historyRange(pts), { lo: 4.62, hi: 6.21 });
eq("range text", historyRangeText(pts), "4.62–6.21%");
eq(
  "range text rounds outward",
  historyRangeText([
    { t: 0, pct: 4.6251 },
    { t: 1, pct: 6.2049 },
  ]),
  "4.62–6.21%",
);
eq(
  "float noise does not move an exact hundredth",
  historyRangeText([
    { t: 0, pct: 0.051 * 100 },
    { t: 1, pct: 0.0621 * 100 },
  ]),
  "5.10–6.21%",
);
eq(
  "negative rates read with a minus",
  historyRangeText([
    { t: 0, pct: -0.5 },
    { t: 1, pct: 1 },
  ]),
  "−0.50–1.00%",
);
eq("no range without readings", historyRangeText([]), null);

// ── sparkline ──
eq("no line from one reading", sparkline([{ t: 0, pct: 5 }], 300, 40), null);
const s = sparkline(pts, 300, 40);
ok("a line", !!s && s.line.startsWith("M3 ") && s.line.split("L").length === 4);
ok("the last point sits on the right edge (inside the padding)", !!s && s.last.x === 297);
ok("the area closes along the bottom", !!s && s.area.endsWith(" L297 40 L3 40 Z"));
{
  // The highest reading is drawn highest (smallest y), the lowest lowest, both inside the box.
  const ys = (s?.line ?? "")
    .split(/[ML]/)
    .filter(Boolean)
    .map(seg => Number(seg.trim().split(" ")[1]));
  ok("high reading is highest", ys[2] === Math.min(...ys));
  ok("low reading is lowest", ys[1] === Math.max(...ys));
  ok(
    "inside the box",
    ys.every(y => y >= 3 && y <= 37),
  );
}
{
  // Spaced by time: a gap in the data is a straight stretch, not evenly spread points.
  const gap = sparkline(
    [
      { t: 0, pct: 5 },
      { t: 1, pct: 5.2 },
      { t: 10, pct: 5.1 },
    ],
    100,
    20,
    { pad: 0 },
  );
  ok("x follows time", !!gap && gap.line.includes("L10 "));
}
{
  const flat = sparkline(
    [
      { t: 0, pct: 5 },
      { t: 1, pct: 5 },
    ],
    100,
    20,
    { pad: 0 },
  );
  ok("a flat history sits in the middle", !!flat && flat.last.y === 10);
}

// ── historyQuery: a caller can ask for wider bars ──
eq(
  "daily bars",
  historyQuery({ network: "mainnet", marketId: "0xabc", termSec: 7_776_000, timeframe: "1d" }).timeframe,
  "1d",
);

// ── parseSwapRateHistory: both legs, the premium on the fixed leg ──
{
  const swapRows = [
    // Out of order on purpose; the parser sorts.
    {
      timestamp: iso(T0 + 3600),
      market_type: "buy_fix",
      reference_rate: "0.0480",
      base_rate: "0.0500",
      risk_premium_rate: "0.0012",
    },
    { timestamp: iso(T0), market_type: "buy_fix", reference_rate: 0.047, base_rate: 0.049, risk_premium_rate: 0.001 },
    // Premium read invalid: the fixed leg is unknown, the reference is still a reading.
    {
      timestamp: iso(T0 + 7200),
      market_type: "buy_fix",
      reference_rate: 0.046,
      base_rate: 0.05,
      risk_premium_rate: null,
    },
    // Both legs invalid: kept as a gap.
    { timestamp: iso(T0 + 10800), market_type: "buy_fix", reference_rate: null, base_rate: null, risk_premium_rate: 0 },
    // A second row at a time already seen: the first wins.
    { timestamp: iso(T0), market_type: "buy_fix", reference_rate: 0.09, base_rate: 0.09, risk_premium_rate: 0 },
    { reference_rate: 0.05, base_rate: 0.05 },
    null,
  ];
  const legs = parseSwapRateHistory({ data: swapRows });
  const r6 = (v: number | null) => (v === null ? null : Math.round(v * 1e6) / 1e6);
  eq(
    "parses, sorts, dedupes and keeps gaps",
    legs.map(p => [p.t - T0, r6(p.fixed), r6(p.reference)]),
    [
      [0, 5, 4.7],
      [3600, 5.12, 4.8],
      [7200, null, 4.6],
      [10800, null, null],
    ],
  );
  const one = (row: Record<string, unknown>) => r6(parseSwapRateHistory([{ timestamp: iso(T0), ...row }])[0].fixed);
  eq(
    "BUY_FLOATING deducts the premium",
    one({ market_type: "buy_var", base_rate: 0.05, risk_premium_rate: 0.002 }),
    4.8,
  );
  eq(
    "a legacy row without a side keeps the base rate",
    one({ market_type: null, base_rate: 0.05, risk_premium_rate: 0.002 }),
    5,
  );
  eq("a zero premium is real", one({ market_type: "buy_fix", base_rate: 0.05, risk_premium_rate: 0 }), 5);
  eq("negative rates pass through", one({ market_type: "buy_fix", base_rate: -0.01, risk_premium_rate: 0.002 }), -0.8);
  eq("a 404 body is empty", parseSwapRateHistory({ error: "No historical swap rate data found" }), []);
}

if (failures > 0) {
  console.log(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall rateHistory tests passed");
