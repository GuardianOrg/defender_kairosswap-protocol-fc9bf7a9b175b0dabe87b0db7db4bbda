import { venueFromDescription } from "~~/utils/marketProtocol";
import { MIN_DEFAULT_TERM_SECONDS, SECONDS_PER_DAY } from "~~/utils/trade/rateGroups";
import type { HistoryTimeframe, SwapRatePoint } from "~~/utils/trade/rateHistory";

/**
 * The /reference-rates page: every listed rate, one chart per tenor. Pure, no React, so it runs under tsx
 * (referenceRates.test.ts); the page and hooks/useSwapRateSeries read it.
 *
 * A tenor's chart plots, for each market on that tenor, the fixed rate it quotes for the term and the floating
 * reference rate it settles on. Tenors and markets come from the market list (useTradeCatalogue); nothing here names
 * a market, a tenor or a token.
 */

/** The chart's time window: how far back it reads and the bar width that keeps the request small. */
export type RangeKey = "7d" | "30d" | "90d";
export type RangeOption = {
  key: RangeKey;
  label: string;
  days: number;
  timeframe: HistoryTimeframe;
  /**
   * Half-width, in bars, of the display smoothing (smoothRows): the line averages this many bars either side of
   * each reading. Sized to the range, so it stays a few pixels wide on screen.
   */
  smoothBars: number;
};

/** Hourly bars up to 30 days (720 rows per market); daily bars past that. */
export const RANGES: readonly RangeOption[] = [
  { key: "7d", label: "7D", days: 7, timeframe: "1h", smoothBars: 2 },
  { key: "30d", label: "30D", days: 30, timeframe: "1h", smoothBars: 4 },
  { key: "90d", label: "90D", days: 90, timeframe: "1d", smoothBars: 1 },
];
export const DEFAULT_RANGE: RangeKey = "30d";

/** The range a `?range=` value names, else the default. */
export const rangeFor = (key: string | null | undefined): RangeOption => {
  const wanted = key?.toLowerCase();
  return RANGES.find(r => r.key === wanted) ?? (RANGES.find(r => r.key === DEFAULT_RANGE) as RangeOption);
};

/**
 * The rate map's "now": hourly bars over the last few hours, the newest valid reading of each leg. A market with no
 * reading in that window shows no number rather than an old one.
 */
export const LATEST_TIMEFRAME: HistoryTimeframe = "1h";
export const LATEST_LOOKBACK_MS = 6 * 3_600_000;

/** Each bar width in seconds, to put every market's rows on one shared time grid. */
const TIMEFRAME_SECONDS: Readonly<Record<HistoryTimeframe, number>> = {
  "5m": 300,
  "1h": 3_600,
  "1d": SECONDS_PER_DAY,
  "1w": 7 * SECONDS_PER_DAY,
  "1mo": 30 * SECONDS_PER_DAY,
};

// ── Tenors ─────────────────────────────────────────────────────────────────────────────

/** "30d" for a whole number of days, else "12h": the `?tenor=` value. */
export const tenorKey = (termSec: number): string =>
  termSec % SECONDS_PER_DAY === 0 ? `${termSec / SECONDS_PER_DAY}d` : `${Math.round(termSec / 3_600)}h`;

/** "30D", "12H": the tenor toggle's label. */
export const tenorShortLabel = (termSec: number): string => tenorKey(termSec).toUpperCase();

/** Every tenor any rate offers, ascending. */
export const tenorsOf = (groups: readonly { terms: readonly { termSec: number }[] }[]): number[] =>
  [...new Set(groups.flatMap(g => g.terms.map(t => t.termSec)))].sort((a, b) => a - b);

/** The offered tenor a `?tenor=` value names (any case), if any. */
export const findTenor = (tenors: readonly number[], key: string | null | undefined): number | undefined => {
  const wanted = key?.trim().toLowerCase();
  return wanted ? tenors.find(t => tenorKey(t) === wanted) : undefined;
};

/** rateGroups.defaultTerm's rule, across every rate: 30 days, else the shortest of 7 days or more, else the shortest. */
export const defaultTenor = (tenors: readonly number[]): number | undefined =>
  tenors.find(t => t === 30 * SECONDS_PER_DAY) ?? tenors.find(t => t >= MIN_DEFAULT_TERM_SECONDS) ?? tenors[0];

// ── Chart rows ─────────────────────────────────────────────────────────────────────────

/** The chart row fields of one series: its fixed and its reference leg. */
export const fixedField = (seriesKey: string) => `fixed:${seriesKey}`;
export const referenceField = (seriesKey: string) => `reference:${seriesKey}`;

/**
 * One chart row: unix seconds `t`, and per series both legs in percent under fixedField / referenceField. A leg is
 * null at an invalid read and absent where its market has no row; either way the line breaks there.
 */
export type ChartRow = { t: number; [field: string]: number | null };

/**
 * Every series on one time grid: each reading is floored to its bar (`timeframe`), so markets written in the same
 * run share a row even when their stored times differ by a second. Within a bar the newest reading wins (points are
 * oldest first). Rows come out oldest first, one per bar from the first reading to the last, with no bar skipped.
 */
export const mergeSeries = (
  series: readonly { key: string; points: readonly SwapRatePoint[] }[],
  timeframe: HistoryTimeframe,
): ChartRow[] => {
  const bar = TIMEFRAME_SECONDS[timeframe];
  const rows = new Map<number, ChartRow>();
  for (const { key, points } of series) {
    for (const p of points) {
      const t = Math.floor(p.t / bar) * bar;
      let row = rows.get(t);
      if (!row) {
        row = { t };
        rows.set(t, row);
      }
      row[fixedField(key)] = p.fixed;
      row[referenceField(key)] = p.reference;
    }
  }
  if (rows.size === 0) return [];
  // Every bar from the first reading to the last gets a row, an empty one where no market has a reading (a collector
  // outage). Without it the readings either side would sit next to each other: the chart would join them and the
  // smoothing would average across the outage. An empty row is a gap for every line, as an invalid read is.
  const times = [...rows.keys()];
  const last = Math.max(...times);
  const filled: ChartRow[] = [];
  for (let t = Math.min(...times); t <= last; t += bar) filled.push(rows.get(t) ?? { t });
  return filled;
};

/** A leg's newest valid reading and when it was taken. */
export type LegReading = { pct: number; t: number };

/** The newest valid reading of each leg; each leg on its own, since one can be invalid at the newest sample. */
export const latestLegs = (
  points: readonly SwapRatePoint[],
): { fixed: LegReading | undefined; reference: LegReading | undefined } => {
  let fixed: LegReading | undefined;
  let reference: LegReading | undefined;
  for (let i = points.length - 1; i >= 0 && (!fixed || !reference); i--) {
    const p = points[i];
    if (!fixed && p.fixed !== null) fixed = { pct: p.fixed, t: p.t };
    if (!reference && p.reference !== null) reference = { pct: p.reference, t: p.t };
  }
  return { fixed, reference };
};

// ── Smoothing ──────────────────────────────────────────────────────────────────────────

const isRate = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Where smoothRows writes a field's smoothed line, beside the reading it leaves untouched. */
export const smoothField = (field: string) => `smooth:${field}`;

/**
 * The window a range's smoothing spans, for its label: "9 hours", "3 days". Undefined when it does not smooth.
 */
export const smoothingSpan = ({ smoothBars, timeframe }: RangeOption): string | undefined => {
  if (smoothBars <= 0) return undefined;
  const bars = 2 * smoothBars + 1;
  return timeframe === "1d" ? `${bars} days` : `${bars} hours`;
};

/**
 * A display-only line for each field: a centred moving average with triangular weights over `halfWidth` bars
 * either side, written under smoothField(field). The readings themselves are left as they are (the tooltip and the
 * legend read them), and every bar keeps its own point, so the time resolution is unchanged.
 *
 * It never reaches across a gap (a null, or a row without the field): each run of readings is smoothed on its own,
 * and the window narrows evenly toward a run's ends, so a run starts and ends on its own readings and the newest
 * point is never moved. A gap stays a gap.
 */
export const smoothRows = (rows: readonly ChartRow[], fields: readonly string[], halfWidth: number): ChartRow[] => {
  const out = rows.map(row => ({ ...row }));
  for (const field of fields) {
    const target = smoothField(field);
    let i = 0;
    while (i < rows.length) {
      if (!isRate(rows[i][field])) {
        if (field in rows[i]) out[i][target] = null;
        i++;
        continue;
      }
      let end = i;
      while (end + 1 < rows.length && isRate(rows[end + 1][field])) end++;
      for (let k = i; k <= end; k++) {
        const h = Math.max(0, Math.min(halfWidth, k - i, end - k));
        let sum = 0;
        let weights = 0;
        for (let d = -h; d <= h; d++) {
          const w = h + 1 - Math.abs(d);
          sum += w * (rows[k + d][field] as number);
          weights += w;
        }
        out[k][target] = sum / weights;
      }
      i = end + 1;
    }
  }
  return out;
};

// ── Axis ───────────────────────────────────────────────────────────────────────────────

/** Round percent steps the axis may use, finest first. */
const AXIS_STEPS = [0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10];
/** At most this many gaps between gridlines. */
const MAX_AXIS_INTERVALS = 6;
/** Room between the extreme readings and the frame, in percentage points, so a line never runs along an edge. */
const AXIS_PAD = 0.03;

/** Snaps float noise (0.1 * 3 = 0.30000000000000004) off a tick. */
const tidy = (v: number) => Math.round(v * 1e6) / 1e6;

/**
 * The percent axis for readings between `min` and `max`: the finest round step that spans them in at most six
 * gaps, the domain snapped outward to that step, and its ticks. A flat series gets one step either side. Signed:
 * negative readings work the same way. `decimals` is what the tick labels need to show the step exactly.
 */
export const rateAxis = (min: number, max: number): { domain: [number, number]; ticks: number[]; decimals: number } => {
  const lo = Math.min(min, max) - AXIS_PAD;
  const hi = Math.max(min, max) + AXIS_PAD;
  const step =
    AXIS_STEPS.find(s => Math.ceil(hi / s) - Math.floor(lo / s) <= MAX_AXIS_INTERVALS) ??
    AXIS_STEPS[AXIS_STEPS.length - 1];
  const first = Math.floor(lo / step);
  const last = Math.max(Math.ceil(hi / step), first + 1);
  const ticks = Array.from({ length: last - first + 1 }, (_, i) => tidy((first + i) * step));
  const decimals = step >= 1 ? 0 : step >= 0.1 && tidy(step * 10) % 1 === 0 ? 1 : 2;
  return { domain: [ticks[0], ticks[ticks.length - 1]], ticks, decimals };
};

// ── Formatting ─────────────────────────────────────────────────────────────────────────

/** "5.12%", "−0.40%": two places (or `decimals`), a true minus sign. Rates are signed; 0 is a real rate. */
export const formatRatePct = (pct: number, decimals = 2): string => {
  const scale = 10 ** decimals;
  const rounded = Math.round(pct * scale) / scale;
  // −0.001 rounds to −0: read it as 0.00%, not "−0.00%".
  const sign = rounded < 0 ? "−" : "";
  return `${sign}${Math.abs(rounded).toFixed(decimals)}%`;
};

/** Fixed minus reference in basis points, rounded: "+32 bps", "−5 bps", "0 bps". */
export const formatSpreadBps = (fixedPct: number, referencePct: number): string => {
  const bps = Math.round((fixedPct - referencePct) * 100);
  if (bps === 0) return "0 bps";
  return `${bps > 0 ? "+" : "−"}${Math.abs(bps)} bps`;
};

// ── Labels ─────────────────────────────────────────────────────────────────────────────

/**
 * The other asset of a pair the oracle description names ("Morpho Blue cbBTC/USDC borrow index" with USDC →
 * "cbBTC"), which is what tells two rates in the same token on the same venue apart. Undefined when the description
 * names no pair.
 */
export const pairedAsset = (description: string | null | undefined, symbol: string | undefined): string | undefined => {
  const pair = description
    ?.split(/\s+/)
    .find(w => w.includes("/"))
    ?.replace(/[(),]/g, "");
  if (!pair) return undefined;
  const own = symbol?.toLowerCase();
  const others = pair.split("/").filter(p => p && p.toLowerCase() !== own);
  return others.length > 0 ? others.join("/") : undefined;
};

/**
 * A rate's subtitle under its token: the venue, then the paired asset when there is one ("Aave V3",
 * "Morpho Blue · cbBTC"). `venue` is the catalogue's own (labels.rateVenueFrom); without one the description's known
 * venue is used. Undefined when neither names anything.
 */
export const rateDetail = (
  venue: string | null | undefined,
  description: string | null | undefined,
  symbol: string | undefined,
): string | undefined => {
  const parts = [venue ?? venueFromDescription(description), pairedAsset(description, symbol)].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : undefined;
};

/**
 * The series colour slot (1-based) for the rate at `index` in the catalogue's order. Colour follows the rate, never
 * its place on one tenor's chart, so switching tenors never repaints a market. Four slots are validated (the
 * categorical palette in globals.aurora.css); a fifth rate and beyond return null and draw in the neutral ink.
 */
export const SERIES_SLOTS = 4;
export const seriesSlot = (index: number): number | null => (index >= 0 && index < SERIES_SLOTS ? index + 1 : null);
