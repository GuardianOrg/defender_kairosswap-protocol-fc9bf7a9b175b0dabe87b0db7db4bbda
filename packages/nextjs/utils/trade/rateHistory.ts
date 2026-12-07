/**
 * The rate over the last weeks, for the rate cards' sparkline and range (tasks/plan-get-started.md §2 row 10, §6.3).
 * Pure, no React: the request's parts, the row parser and the sparkline's geometry, so all of it runs under tsx
 * (rateHistory.test.ts). hooks/trade/useRateHistory reads it.
 *
 * The source is the Kairos API's `/historical_swap_rates` (api/src/routes/swapRates.ts), one row per hour per market
 * and tenor. Its `reference_rate` is the market's reference (a borrow rate) as a decimal fraction, null when the
 * oracle read failed. A rate with no history is shown as unavailable: a line is never made up.
 */

/** One reading: unix seconds and the rate in percent (5.1 for 5.10%). */
export type RatePoint = { t: number; pct: number };

/** What a rate card draws: `loaded` has at least two readings; anything less is `unavailable`. */
export type RateHistory = { status: "loading" | "loaded" | "unavailable"; points: RatePoint[] };

/** The networks `/historical_swap_rates` accepts (swapRates.ts `validNetworks`). */
export type ApiNetwork = "mainnet" | "sepolia" | "base" | "arbitrum" | "optimism" | "polygon";

const API_NETWORKS: Readonly<Record<number, ApiNetwork>> = {
  1: "mainnet",
  11155111: "sepolia",
  8453: "base",
  84532: "base",
  42161: "arbitrum",
  10: "optimism",
  137: "polygon",
};

/**
 * The API's network name for a chain, or null when it keeps no history for it (a local chain, an unknown one). The
 * flow never borrows another network's history for a chain it cannot name.
 */
export const apiNetworkFor = (chainId: number): ApiNetwork | null => API_NETWORKS[chainId] ?? null;

/** The bar widths the endpoint stores (swapRates.ts `validTimeframes`). */
export type HistoryTimeframe = "5m" | "1h" | "1d" | "1w" | "1mo";

/** The bar width the cards ask for: an hour, so 30 days is 720 rows of one tenor (the endpoint's default is 5m). */
export const HISTORY_TIMEFRAME: HistoryTimeframe = "1h";

/** The request's query, without its `beginstamp` (the hook adds a bucketed one so the URL can be cached). */
export const historyQuery = ({
  network,
  marketId,
  termSec,
  timeframe = HISTORY_TIMEFRAME,
}: {
  network: ApiNetwork;
  marketId: string;
  termSec?: number;
  /** Bar width; hourly unless a caller needs a longer window than hourly bars can carry. */
  timeframe?: HistoryTimeframe;
}): Record<string, string> => ({
  network,
  market_id: marketId,
  timeframe,
  ...(termSec !== undefined && Number.isInteger(termSec) && termSec > 0 ? { tenor: String(termSec) } : {}),
});

/** A cell that may be a number, a numeric string (MySQL DECIMAL) or null, as a finite number or null. */
const finite = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

/** A row's time as unix seconds: an ISO string ("2026-10-13T14:00:00Z") or a number of seconds or milliseconds. */
const seconds = (v: unknown): number | null => {
  if (typeof v === "number") return Number.isFinite(v) ? (v > 1e12 ? Math.floor(v / 1000) : Math.floor(v)) : null;
  if (typeof v !== "string" || !v) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
};

/**
 * The readings in a `/historical_swap_rates` body (or its `data` array): oldest first, one per timestamp (the first
 * row wins, in case several tenors come back), rows without a time or a rate skipped. `reference_rate` is a fraction,
 * so 0.051 reads 5.1.
 */
export const parseRateHistory = (body: unknown): RatePoint[] => {
  const rows = Array.isArray(body)
    ? body
    : body && typeof body === "object" && Array.isArray((body as { data?: unknown }).data)
      ? (body as { data: unknown[] }).data
      : [];
  const byTime = new Map<number, number>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const r = row as { timestamp?: unknown; reference_rate?: unknown };
    const t = seconds(r.timestamp);
    const rate = finite(r.reference_rate);
    if (t === null || rate === null || byTime.has(t)) continue;
    byTime.set(t, rate * 100);
  }
  return [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(([t, pct]) => ({ t, pct }));
};

/**
 * One reading of both legs, in percent (5.1 for 5.10%), at unix seconds `t`. Either leg is null when its oracle read
 * was invalid at that sample (rates are signed, so 0 is a real reading and never stands in for a missing one).
 */
export type SwapRatePoint = { t: number; fixed: number | null; reference: number | null };

/**
 * A row's fixed rate as a fraction. The risk premium rides the fixed leg the way the market chart draws it
 * (RateChartWidget's buildChartRow): added on a BUY_FIXED row, where the buyer pays it, deducted on a BUY_FLOATING
 * row, where the buyer receives the fixed leg net of it. A null premium is an invalid read (a market without a
 * premium oracle stores a real 0), so the fixed leg is then unknown rather than quoted without it. A legacy row
 * with no side keeps the bare base rate.
 */
const fixedOf = (marketType: unknown, base: number | null, premium: number | null): number | null => {
  if (marketType !== "buy_fix" && marketType !== "buy_var") return base;
  if (base === null || premium === null) return null;
  return marketType === "buy_fix" ? base + premium : base - premium;
};

/**
 * Both legs of a `/historical_swap_rates` body (or its `data` array): oldest first, one per timestamp (the first row
 * wins), rows without a time skipped. A row whose legs are both invalid is kept as a gap, so a line breaks there
 * instead of bridging the outage. `reference_rate` is the floating rate the market settles on; the fixed rate is
 * `base_rate` with the risk premium applied (fixedOf).
 */
export const parseSwapRateHistory = (body: unknown): SwapRatePoint[] => {
  const rows = Array.isArray(body)
    ? body
    : body && typeof body === "object" && Array.isArray((body as { data?: unknown }).data)
      ? (body as { data: unknown[] }).data
      : [];
  const byTime = new Map<number, SwapRatePoint>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const r = row as {
      timestamp?: unknown;
      market_type?: unknown;
      reference_rate?: unknown;
      base_rate?: unknown;
      risk_premium_rate?: unknown;
    };
    const t = seconds(r.timestamp);
    if (t === null || byTime.has(t)) continue;
    const reference = finite(r.reference_rate);
    const fixed = fixedOf(r.market_type, finite(r.base_rate), finite(r.risk_premium_rate));
    byTime.set(t, {
      t,
      fixed: fixed === null ? null : fixed * 100,
      reference: reference === null ? null : reference * 100,
    });
  }
  return [...byTime.values()].sort((a, b) => a.t - b.t);
};

/** A card's history from its readings: two or more draw a line; fewer say "unavailable". */
export const historyFrom = (points: RatePoint[]): RateHistory =>
  points.length >= 2 ? { status: "loaded", points } : { status: "unavailable", points: [] };

/** The lowest and highest reading. Null without readings. */
export const historyRange = (points: readonly RatePoint[]): { lo: number; hi: number } | null => {
  if (points.length === 0) return null;
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of points) {
    if (p.pct < lo) lo = p.pct;
    if (p.pct > hi) hi = p.pct;
  }
  return { lo, hi };
};

/** A percent to two places, the low end rounded down and the high end up, so the range never reads narrower. */
const pct2 = (v: number, dir: "floor" | "ceil") => {
  const scaled = v * 100;
  // A reading like 5.1 is 509.99999… in floating point: snap within a millionth of a hundredth first.
  const near = Math.round(scaled);
  const hundredths = Math.abs(scaled - near) < 1e-6 ? near : dir === "floor" ? Math.floor(scaled) : Math.ceil(scaled);
  const sign = hundredths < 0 ? "−" : "";
  const abs = Math.abs(hundredths);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
};

/** "4.62–6.21%": the range a card shows under its sparkline. Null without readings. */
export const historyRangeText = (points: readonly RatePoint[]): string | null => {
  const range = historyRange(points);
  if (!range) return null;
  return `${pct2(range.lo, "floor")}–${pct2(range.hi, "ceil")}%`;
};

/**
 * The sparkline in a `w` × `h` box: the line's path, the area under it (closed along the bottom) and its last point.
 * Readings are spaced by their time, so a gap in the data shows as a straight stretch, never as invented wiggles. The
 * rate is padded by 0.15 points above and below, and a flat history sits in the middle. Null with fewer than two
 * readings.
 */
export const sparkline = (
  points: readonly RatePoint[],
  w: number,
  h: number,
  { pad = 3 }: { pad?: number } = {},
): { line: string; area: string; last: { x: number; y: number } } | null => {
  if (points.length < 2) return null;
  const range = historyRange(points);
  if (!range) return null;
  const t0 = points[0].t;
  const t1 = points[points.length - 1].t;
  const span = t1 - t0;
  const lo = range.lo - 0.15;
  const hi = range.hi + 0.15;
  const innerW = w - 2 * pad;
  const innerH = h - 2 * pad;
  const x = (t: number) => pad + (span > 0 ? ((t - t0) / span) * innerW : innerW);
  const y = (pct: number) => pad + (hi > lo ? ((hi - pct) / (hi - lo)) * innerH : innerH / 2);
  const r = (n: number) => Math.round(n * 10) / 10;
  const coords = points.map(p => [r(x(p.t)), r(y(p.pct))] as const);
  const line = coords.map(([cx, cy], i) => `${i ? "L" : "M"}${cx} ${cy}`).join(" ");
  const [lx, ly] = coords[coords.length - 1];
  const [fx] = coords[0];
  const area = `${line} L${lx} ${h} L${fx} ${h} Z`;
  return { line, area, last: { x: lx, y: ly } };
};
