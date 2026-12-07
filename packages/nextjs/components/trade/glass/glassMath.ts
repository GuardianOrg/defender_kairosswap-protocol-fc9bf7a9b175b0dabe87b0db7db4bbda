import type {
  GlassChip,
  GlassInput,
  GlassLabel,
  GlassLock,
  GlassModel,
  GlassSize,
  GlassStep,
  OutcomeRow,
  OutcomeRowKey,
  PreviewReport,
  TodayClause,
  WhatIfResult,
  WorkedExampleInput,
  WorkedExampleModel,
} from "~~/components/trade/glass/types";
import {
  currencyPrefix,
  endsMeta,
  isShortTerm,
  money,
  ownerAtStart,
  stampDate,
  termLabel,
  termListText,
  utcClock,
} from "~~/components/trade/labels";
import { LEVEL_STEP_WAD, ceilTo, floorTo, todayTarget } from "~~/components/trade/levelMath";
import {
  POINT_WAD,
  type PayoffQuote,
  type PayoffSummary,
  type Side,
  WAD,
  YEAR,
  formatAmount,
  formatRatePct,
  payoffAtAverage,
  pnlForDisplay,
  summarize,
  thresholdForDisplay,
  todayForDisplay,
} from "~~/utils/trade/payoff";

/**
 * The glass's pure maths (tasks/plan-get-started.md §3.4–§3.8): the logo's geometry, the lower bulb's scale, label
 * placement, the outcome rows, the worked example, the what-if's result, today's clause and the model the card draws.
 * No React and no DOM,
 * so all of it runs under tsx (glassMath.test.ts). Every figure comes from utils/trade/payoff (summarize,
 * payoffAtAverage and its display rounding), never from the rounded text on screen.
 */

const DAY_SEC = 86_400;

// ───────────────────────────── Geometry (§3.4) ─────────────────────────────

/** A preset's fixed numbers. `width: null` follows the container (a ResizeObserver on the card). */
export type GlassPreset = { width: number | null; height: number; h: number; cx: number; top: number };

/**
 * The presets of §3.4. The SVG is drawn 1:1 in CSS pixels, so every size here is a rendered size. `desktop` is the
 * aside card at ≥1024 px (one geometry, so it never re-mounts) and the slot cards from 761 to 1023 px.
 */
export const GLASS_SIZES: Readonly<Record<GlassSize, GlassPreset>> = {
  desktop: { width: null, height: 452, h: 400, cx: 142, top: 20 },
  strip: { width: null, height: 180, h: 150, cx: 78, top: 14 },
  /** The side step on phones: the strip, shorter, so both side rows' titles clear the sticky bar at 390 (§3.10). */
  side: { width: null, height: 156, h: 130, cx: 72, top: 10 },
  sealed: { width: null, height: 198, h: 150, cx: 78, top: 14 },
  rows: { width: null, height: 312, h: 252, cx: 96, top: 22 },
  stamp: { width: 132, height: 214, h: 180, cx: 66, top: 18 },
  intro: { width: 128, height: 214, h: 186, cx: 58, top: 12 },
};

/** public/logo.svg: `M30 15 L70 15 L50 50 L70 85 L30 85 L50 50 Z`, half-width 20 over a bar-to-bar height of 70. */
export const LOGO_HALF_WIDTH_RATIO = 20 / 70;

/** The `rows` preset below this container width (a 360–374 px phone) moves the glass left and narrows the bars. */
const NARROW_ROWS_WIDTH = 314;

/**
 * Below this container width (a phone under 380 px) the strip, side and sealed glasses are shorter (build r2),
 * so the rate step's second card, the side step's Down title, the term step's third row and the review's worked
 * example stay above the sticky bar at 360 and 375 px. Same outline and label rules, a smaller `h`.
 */
const SHORT_WIDTH = 320;
const SHORT_PRESETS: Partial<Readonly<Record<GlassSize, GlassPreset>>> = {
  strip: { width: null, height: 148, h: 130, cx: 72, top: 10 },
  side: { width: null, height: 128, h: 112, cx: 66, top: 8 },
  sealed: { width: null, height: 174, h: 130, cx: 72, top: 12 },
};

export type GlassGeometry = {
  size: GlassSize;
  /** Every preset but `desktop`: no SVG filters, phone type sizes and gaps. */
  phone: boolean;
  /** SVG width and height (CSS px, viewBox 1:1). */
  W: number;
  H: number;
  /** Bar-to-bar height, the glass's centre x and its top bar's y. */
  h: number;
  cx: number;
  top: number;
  /** Half-width, h × 20/70. */
  hw: number;
  neck: number;
  floor: number;
  /** Each bulb's height, h/2. */
  bulb: number;
  /** Inset of the fills from the outline. */
  ins: number;
  /** Where the label column starts. */
  labelX: number;
  minGap: number;
  twoLineGap: number;
  /** Room kept under the lowest label (one line / two lines), so its last line never meets the caption. */
  reserveOne: number;
  reserveTwo: number;
  /** The outcome rows' column (x) and the longest bar (half the bar column minus 4 px). */
  rowX: number;
  rowBarMax: number;
  /**
   * Phones start the rows 14 px above the neck (the top row is the neck's own wall row): low enough that a phone's
   * fold under the amount card falls on the glass's sand, never on the top row's gain (amendment R14).
   */
  rowPadTop: number;
  /** The 360–374 px `rows` layout. */
  narrow: boolean;
  /** Outline and bar strokes. */
  stroke: number;
  barStroke: number;
};

/**
 * The glass for a preset at a container width: the logo's outline scaled by `h` and placed by `cx` and `top`
 * (§3.4). `grip` reserves room for the what-if's grip before the label column on phones.
 */
export const geometry = (size: GlassSize, width: number, { grip = false }: { grip?: boolean } = {}): GlassGeometry => {
  const p = (width < SHORT_WIDTH ? SHORT_PRESETS[size] : undefined) ?? GLASS_SIZES[size];
  const phone = size !== "desktop";
  const narrow = size === "rows" && width < NARROW_ROWS_WIDTH;
  const cx = narrow ? 90 : p.cx;
  const hw = p.h * LOGO_HALF_WIDTH_RATIO;
  const W = Math.max(1, Math.round(p.width ?? width));
  return {
    size,
    phone,
    W,
    H: p.height,
    h: p.h,
    cx,
    top: p.top,
    hw,
    neck: p.top + p.h / 2,
    floor: p.top + p.h,
    bulb: p.h / 2,
    ins: phone ? 4 : 6,
    labelX: cx + hw + (phone ? (grip ? 48 : 16) : 30),
    minGap: phone ? 18 : 26,
    twoLineGap: phone ? 34 : 36,
    reserveOne: phone ? 12 : 14,
    reserveTwo: phone ? 20 : 22,
    rowX: cx + hw + (phone ? 12 : 14),
    rowBarMax: phone ? (narrow ? 16 : 25) : 26,
    rowPadTop: phone ? -14 : 0,
    narrow,
    stroke: phone ? 2 : 2.6,
    barStroke: phone ? 5 : 8,
  };
};

/** The outline's six points, in order: top-left, top-right, neck, bottom-right, bottom-left, neck. */
export const outlinePoints = (g: GlassGeometry): [number, number][] => [
  [g.cx - g.hw, g.top],
  [g.cx + g.hw, g.top],
  [g.cx, g.neck],
  [g.cx + g.hw, g.floor],
  [g.cx - g.hw, g.floor],
  [g.cx, g.neck],
];

/** The wall's offset from the centre at height `y`: hw × |y − neck| / (h/2). */
export const wallAt = (g: GlassGeometry, y: number) => (g.hw * Math.abs(y - g.neck)) / g.bulb;

// ───────────────────────────── The lower bulb's scale (§3.5) ─────────────────────────────

export type GlassDomain = GlassModel["domain"];

const toUnit = (num: bigint, den: bigint) => (den > 0n ? Number((num * 1_000_000n) / den) / 1_000_000 : 0.5);

/**
 * A rate's height on the lower bulb: `floor − (r − lo)/(hi − lo) × h/2`. Increasing upward and never flipped: the
 * floor is the domain's low end, the neck its high end, for both sides.
 */
export const rateToY = (g: GlassGeometry, d: GlassDomain, wad: bigint) =>
  g.floor - toUnit(wad - d.loWad, d.hiWad - d.loWad) * g.bulb;

/** The inverse of rateToY: the rate at a height of the lower bulb (not clamped). */
export const yToRate = (g: GlassGeometry, d: GlassDomain, y: number): bigint =>
  d.loWad + ((d.hiWad - d.loWad) * BigInt(Math.round(((g.floor - y) / g.bulb) * 1_000_000))) / 1_000_000n;

/** The domain of a priced quote: Up [loss edge, gain edge], Down [gain edge, loss edge], floored at the 0% floor. */
export const domainFromSummary = (s: PayoffSummary, side: Side, rateFloorWad: bigint | null): GlassDomain => {
  if (side === 0) return fixSpan({ loWad: s.lossEdgeWad, hiWad: s.gainEdgeWad, floorIsRateFloor: false });
  if (!s.maxGainReachable && rateFloorWad !== null) {
    return fixSpan({ loWad: rateFloorWad, hiWad: s.lossEdgeWad, floorIsRateFloor: true });
  }
  return fixSpan({ loWad: s.gainEdgeWad, hiWad: s.lossEdgeWad, floorIsRateFloor: false });
};

/** A scale to draw before anything is priced: three points either side of today's rate (5% without one). */
export const fallbackDomain = (todayWad: bigint | undefined, rateFloorWad: bigint | null): GlassDomain => {
  const mid = todayWad ?? 5n * POINT_WAD;
  let lo = mid - 3n * POINT_WAD;
  if (rateFloorWad !== null && lo < rateFloorWad) lo = rateFloorWad;
  return fixSpan({ loWad: lo, hiWad: lo + 6n * POINT_WAD, floorIsRateFloor: false });
};

const fixSpan = (d: GlassDomain): GlassDomain => (d.hiWad > d.loWad ? d : { ...d, hiWad: d.loWad + POINT_WAD });

const clampWad = (v: bigint, lo: bigint, hi: bigint) => (v < lo ? lo : v > hi ? hi : v);

/** The scale's ticks: whole percents (and halves on desktop), with which ones carry a label (§3.5). */
export type GlassTick = { pct: number; y: number; major: boolean; label: string | null };

/**
 * How far apart whole-percent ticks must be for each to carry a label: desktop 16 px (10.5 px text beside half-percent
 * ticks); phones 10 px, so the small cards label every tick as the prototype does (7%…3%), the side card under 380 px
 * too (10.5 px apart, round 4), and fall back to even percents only when the labels would touch. A 10 px Space Mono
 * digit is about 7 px tall, so 10 px apart still leaves 3 px between labels.
 */
const TICK_LABEL_GAP = { desktop: 16, phone: 10 } as const;

export const scaleTicks = (g: GlassGeometry, d: GlassDomain): GlassTick[] => {
  const lo = Number(d.loWad) / 1e16;
  const hi = Number(d.hiWad) / 1e16;
  const pxPerPoint = g.bulb / (hi - lo || 1);
  // A label on every whole percent when they are far enough apart, otherwise on even percents only.
  const every = pxPerPoint >= (g.phone ? TICK_LABEL_GAP.phone : TICK_LABEL_GAP.desktop);
  const out: GlassTick[] = [];
  const step = g.phone ? 1 : 0.5;
  for (let r = Math.ceil(lo / step) * step; r <= hi + 1e-9; r += step) {
    const pct = Math.round(r * 2) / 2;
    const major = Number.isInteger(pct);
    const y = g.floor - ((pct - lo) / (hi - lo || 1)) * g.bulb;
    // Nothing within 8 px of the neck: the neck has its own mark.
    if (y < g.neck + 8) continue;
    const labelled = major && (every || pct % 2 === 0);
    out.push({ pct, y, major, label: labelled ? `${pct < 0 ? "−" : ""}${Math.abs(pct)}%` : null });
  }
  return out;
};

// ───────────────────────────── The top bulb: the term ─────────────────────────────

/**
 * How deep the sand stands in the top bulb, as a share of the bulb's height (0..1), for a term of `days` out of the
 * longest on offer. The top bulb is a triangle with its apex at the neck, so the sand's area grows with the square of
 * its depth: depth = √(days / maxDays), and the area is exactly days / maxDays of the bulb.
 */
export const sandSurface = (days: number, maxDays: number) =>
  maxDays > 0 ? Math.sqrt(Math.min(1, Math.max(0, days / maxDays))) : 0;

/** The shallowest the top bulb's sand is drawn (A5): 1/90 of the bulb would be a 2-3 px sliver on phones. */
export const MIN_TERM_DEPTH = 0.24;

/**
 * The sand's depth for a term that is `fraction` of the longest on offer: `sandSurface`, never shallower than
 * `MIN_TERM_DEPTH` (A5); 0 for no term. The fill, the term ticks and the term label all use it, so they agree.
 */
export const termDepth = (fraction: number) => (fraction > 0 ? Math.max(MIN_TERM_DEPTH, sandSurface(fraction, 1)) : 0);

/** The sand surface's height for a depth share: the inset bulb's apex sits 6 px into the neck. */
export const sandY = (g: GlassGeometry, depth: number) => g.neck - (g.bulb - g.ins - 6) * depth;

/** The closest two term-tick labels may sit (px): the labels are 10 px Space Mono (§9.2.5). */
export const TERM_TICK_PITCH = 10;

export type TermTick = {
  /** The term in days, its tick's height and the wall's x there. */
  d: number;
  y: number;
  ex: number;
  /** The chosen term. */
  on: boolean;
  /** Its "30D" label is drawn (the tick always is). */
  label: boolean;
};

/**
 * The term step's ticks in the top bulb, one per term on offer, at the same depth as its sand would stand. Labels are
 * placed from the chosen term outwards, and one closer than `TERM_TICK_PITCH` to a label already placed is not drawn
 * (its tick stays): the chosen term's label always shows, and on a short phone glass the unchosen one of 60D/90D
 * drops its label.
 */
export const termTicks = (
  g: GlassGeometry,
  term: Pick<NonNullable<GlassModel["term"]>, "days" | "fraction" | "offeredDays">,
): TermTick[] => {
  const maxDays = term.fraction > 0 ? term.days / term.fraction : term.days;
  const chosen = Math.round(term.days);
  const ticks = term.offeredDays.map(d => {
    const y = sandY(g, termDepth(maxDays > 0 ? d / maxDays : 0));
    return { d, y, ex: g.cx - wallAt(g, y), on: d === chosen, label: false };
  });
  const from = Math.max(
    0,
    ticks.findIndex(t => t.on),
  );
  const order = ticks.map((_, i) => i).sort((a, b) => Math.abs(a - from) - Math.abs(b - from) || a - b);
  const placed: number[] = [];
  for (const i of order) {
    const t = ticks[i];
    if (placed.every(y => Math.abs(y - t.y) >= TERM_TICK_PITCH)) {
      t.label = true;
      placed.push(t.y);
    }
  }
  return ticks;
};

// ───────────────────────────── Labels (§3.5) ─────────────────────────────

export type LabelItem = { key: string; y: number; lines: number; priority: number };
export type PlacedLabel = { key: string; y: number; ly: number; lines: number };
export type PlaceOptions = {
  minGap: number;
  twoLineGap: number;
  top: number;
  bottom: number;
  reserveOne?: number;
  reserveTwo?: number;
};

/** How much vertical room a label of `lines` lines claims: minGap for one line, twoLineGap for two, more beyond. */
export const labelSpan = (lines: number, o: Pick<PlaceOptions, "minGap" | "twoLineGap">) =>
  lines <= 1 ? o.minGap : o.twoLineGap + (lines - 2) * (o.twoLineGap - o.minGap);

/** The least distance between two neighbouring labels' centres. */
export const labelGap = (a: { lines: number }, b: { lines: number }, o: Pick<PlaceOptions, "minGap" | "twoLineGap">) =>
  (labelSpan(a.lines, o) + labelSpan(b.lines, o)) / 2;

const layoutLabels = (items: LabelItem[], o: PlaceOptions): number[] | null => {
  const n = items.length;
  if (n === 0) return [];
  const ly = items.map(it => it.y);
  ly[0] = Math.max(ly[0], o.top);
  for (let i = 1; i < n; i++) ly[i] = Math.max(items[i].y, ly[i - 1] + labelGap(items[i - 1], items[i], o));
  const last = items[n - 1];
  const reserve =
    last.lines >= 2
      ? (o.reserveTwo ?? 0) + (last.lines - 2) * ((o.reserveTwo ?? 0) - (o.reserveOne ?? 0))
      : (o.reserveOne ?? 0);
  ly[n - 1] = Math.min(ly[n - 1], o.bottom - reserve);
  for (let i = n - 2; i >= 0; i--) ly[i] = Math.min(ly[i], ly[i + 1] - labelGap(items[i], items[i + 1], o));
  return ly[0] >= o.top - 0.5 ? ly : null;
};

/**
 * Places labels in their column without overlap (§3.5): a forward pass pushes them down, a backward pass pulls them up
 * inside [top, bottom − reserve]. When they cannot all fit, the lowest priority goes first (on a tie, the lower one on
 * the glass), and the caller shows that number elsewhere (the outcome rows or the left column).
 */
export const placeLabels = (items: LabelItem[], o: PlaceOptions): { placed: PlacedLabel[]; dropped: string[] } => {
  const live = [...items].sort((a, b) => a.y - b.y || b.priority - a.priority);
  const dropped: string[] = [];
  for (;;) {
    const ly = layoutLabels(live, o);
    if (ly) return { placed: live.map((it, i) => ({ key: it.key, y: it.y, ly: ly[i], lines: it.lines })), dropped };
    let worst = 0;
    for (let i = 1; i < live.length; i++) if (live[i].priority <= live[worst].priority) worst = i;
    dropped.push(live[worst].key);
    live.splice(worst, 1);
  }
};

/**
 * A label's rendered width in Space Mono (every glyph is 0.6 em), so the renderer knows whether it fits on one line:
 * the bold value, a gap, then the caps name with its letter-spacing.
 */
export const labelWidth = (l: { value?: string; name: string; sub?: string }, phone: boolean) => {
  const valuePx = phone ? 12.5 : 14;
  const namePx = phone ? 10 : 10.5;
  const nameAdvance = namePx * (0.6 + 0.09);
  const value = l.value ? l.value.length * valuePx * 0.59 + (phone ? 6 : 8) : 0;
  const line1 = value + l.name.length * nameAdvance;
  const line2 = l.sub ? l.sub.length * nameAdvance : 0;
  return Math.max(line1, line2);
};

export type SplitLine = { key: string; y: number; kind: "today" | "average" | "other" };
export type LineHalf = "full" | "left" | "right";

/**
 * The line split rule (§3.5): the rate's line and an average line closer than `minGap` (6 px phones, 8 px desktop)
 * share the bulb, today on the left half and the average on the right half, both at their exact heights.
 */
export const splitLines = (lines: SplitLine[], minGap: number): Record<string, LineHalf> => {
  const out: Record<string, LineHalf> = {};
  for (const l of lines) out[l.key] = "full";
  for (const t of lines) {
    if (t.kind !== "today") continue;
    for (const a of lines) {
      if (a.kind === "average" && Math.abs(t.y - a.y) < minGap) {
        out[t.key] = "left";
        out[a.key] = "right";
      }
    }
  }
  return out;
};

// ───────────────────────────── Outcome rows (§3.8) ─────────────────────────────

export const ROW_CAPTIONS: Readonly<Record<OutcomeRowKey, string>> = {
  gainsStop: "Gains capped",
  bestCase: "Best case",
  jump: "A jump",
  // The what-if's own row (§10.3).
  whatIf: "What if",
  breakEven: "Break-even",
  today: "Today's rate",
  fall: "A fall",
  allLost: "All lost",
};

/** A jump or a fall is dropped when it sits within this of another row. */
const ROW_NEIGHBOUR_WAD = POINT_WAD / 4n;

export type MoneyFormat = { decimals: number; symbol: string };

const signedMoney = (base: bigint, f: MoneyFormat) => money(base, f.decimals, "floor", f.symbol, { signed: true });

/** The whole percent nearest `wad` (half rounds up). */
const nearestWholePoint = (wad: bigint) => floorTo(wad + POINT_WAD / 2n, POINT_WAD);

/**
 * What "all lost" names (build r2, review r7): the one ceiling, what the buy may pull with its margin for a rate move
 * (TradeOrder's maxTotalIn, the acknowledgement's figure), when it is that margin above what the order takes; else what
 * it takes. The amount's and the review's glass, the what-if's "You'd lose all" and both steps' "Most you can lose"
 * then never name two different "most"s.
 */
export const lossShown = (summary: PayoffSummary, maxTotalIn?: bigint | null) =>
  maxTotalIn !== undefined && maxTotalIn !== null && maxTotalIn > summary.maxLoss && maxTotalIn < 2n * summary.maxLoss
    ? maxTotalIn
    : summary.maxLoss;

/**
 * Where an average sits against the walls as they are printed (thresholdForDisplay, rounded against the buyer): at or
 * past the printed all-lost edge it is "lost", at or past the printed gain edge "capped", else null (review r7). The
 * what-if's answer and its row follow this, so at the printed "≥ 7.55% all lost" a what-if of 7.55% reads all lost too,
 * never a smaller loss one row below it. Rounded against the buyer, the printed loss edge sits inside the true one and
 * the printed gain edge outside it, so this only ever reads worse than payoffAtAverage, never better.
 */
const wallAtAverage = (summary: PayoffSummary, side: Side, avgWad: bigint): "lost" | "capped" | null => {
  const loss = thresholdForDisplay(side, summary.lossEdgeWad);
  if (side === 0 ? avgWad <= loss : avgWad >= loss) return "lost";
  const gain = thresholdForDisplay(side, summary.gainEdgeWad);
  if (summary.maxGainReachable && (side === 0 ? avgWad >= gain : avgWad <= gain)) return "capped";
  return null;
};

/**
 * The lower bulb's readable table, neck to floor (§3.8): the two walls, break-even, today's rate, the what-if, plus a
 * jump and a fall (whole percents halfway to each wall), each with payoffAtAverage's result rounded for display.
 * Break-even, today and the what-if never drop (only a jump or a fall that crowds another row does); break-even is left
 * out when no average can reach it (`!canProfit`). All lost reads the ceiling (lossShown), and the what-if at or past a
 * printed wall reads that wall's result (wallAtAverage).
 */
export const outcomeRows = (
  summary: PayoffSummary,
  quote: PayoffQuote,
  todayWad: bigint | undefined,
  targetWad: bigint | null,
  side: Side,
  fmt: MoneyFormat,
  maxTotalIn?: bigint | null,
): OutcomeRow[] => {
  const d = domainFromSummary(summary, side, quote.rateFloorWad);
  const bestGain = summary.bestCaseGain > 0n ? summary.bestCaseGain : 0n;
  const lost = lossShown(summary, maxTotalIn);
  const scale = lost > bestGain ? lost : bestGain;
  const make = (key: OutcomeRowKey, avgWad: bigint, rateText: string, at: bigint = avgWad): OutcomeRow => {
    const allLost = key === "allLost" || (key === "whatIf" && wallAtAverage(summary, side, at) === "lost");
    const pnl = allLost
      ? pnlForDisplay(-lost, fmt.decimals)
      : pnlForDisplay(payoffAtAverage(quote, at).pnl, fmt.decimals);
    const bar = scale > 0n ? Math.max(-1, Math.min(1, Number((pnl * 10_000n) / scale) / 10_000)) : 0;
    return { key, avgWad, rateText, caption: ROW_CAPTIONS[key], pnl, pnlText: signedMoney(pnl, fmt), bar };
  };

  // The walls: Up gains are capped at the neck and all is lost at the floor; Down the other way round, and when the
  // rate's floor cuts Down off before its cap, the floor is the best case at 0%.
  const gainKey: OutcomeRowKey = summary.canProfit ? "gainsStop" : "bestCase";
  const shown = (wad: bigint) => formatRatePct(thresholdForDisplay(side, wad), side === 0 ? "ceil" : "floor");
  let top: OutcomeRow;
  let bottom: OutcomeRow;
  if (side === 0) {
    top = make(gainKey, summary.gainEdgeWad, `≥ ${shown(summary.gainEdgeWad)}`);
    bottom = make("allLost", summary.lossEdgeWad, `≤ ${shown(summary.lossEdgeWad)}`);
  } else {
    top = make("allLost", summary.lossEdgeWad, `≥ ${shown(summary.lossEdgeWad)}`);
    bottom = d.floorIsRateFloor
      ? make("bestCase", d.loWad, formatRatePct(d.loWad, "floor"))
      : make(gainKey, summary.gainEdgeWad, `≤ ${shown(summary.gainEdgeWad)}`);
  }

  const middle: OutcomeRow[] = [];
  const inside = (wad: bigint) => wad > d.loWad && wad < d.hiWad;
  if (targetWad !== null) middle.push(make("whatIf", targetWad, formatRatePct(targetWad, "floor")));
  if (inside(summary.breakEvenWad)) {
    middle.push(make("breakEven", summary.breakEvenWad, shown(summary.breakEvenWad)));
  }
  let todayRow: bigint | null = null;
  if (todayWad !== undefined) {
    // Worked at today rounded against the side; printed as every screen prints today (todayRateText).
    todayRow = todayForDisplay(side, todayWad);
    middle.push(make("today", todayRow, todayRateText(todayWad)));
  }

  // A jump and a fall: the whole percent nearest the midpoint between the upper (lower) wall and the higher (lower) of
  // today and break-even.
  const be = clampWad(summary.breakEvenWad, d.loWad, d.hiWad);
  const ref = todayRow ?? be;
  const upperBase = ref > be ? ref : be;
  const lowerBase = ref < be ? ref : be;
  const candidates: [OutcomeRowKey, bigint][] = [
    ["jump", nearestWholePoint((upperBase + d.hiWad) / 2n)],
    ["fall", nearestWholePoint((lowerBase + d.loWad) / 2n)],
  ];
  const taken = [top.avgWad, bottom.avgWad, ...middle.map(r => r.avgWad)];
  for (const [key, wad] of candidates) {
    const crowded = taken.some(t => (t > wad ? t - wad : wad - t) < ROW_NEIGHBOUR_WAD);
    if (!inside(wad) || crowded) continue;
    middle.push(make(key, wad, formatRatePct(wad, "floor")));
    taken.push(wad);
  }
  // Neck to floor: higher rates first. On a tie the what-if goes first, so the selected row stays put.
  const order: OutcomeRowKey[] = ["jump", "whatIf", "breakEven", "today", "fall"];
  middle.sort((a, b) =>
    a.avgWad === b.avgWad ? order.indexOf(a.key) - order.indexOf(b.key) : a.avgWad > b.avgWad ? -1 : 1,
  );
  return [top, ...middle, bottom];
};

/** Rows shown on phones: the walls, break-even, today and the what-if (no jump or fall). */
export const compactRows = (rows: OutcomeRow[]) => rows.filter(r => r.key !== "jump" && r.key !== "fall");

/** Where each row sits: evenly spaced from the neck (phones: 30 px above it) down to the floor. */
export const rowLayout = (g: GlassGeometry, count: number): number[] => {
  const y0 = g.neck + g.rowPadTop;
  if (count <= 1) return [y0];
  return Array.from({ length: count }, (_, i) => y0 + ((g.floor - y0) * i) / (count - 1));
};

/** A row's bar length in px: |bar| of the longest bar, at least 6 px when there is any result at all. */
export const rowBarLength = (bar: number, g: Pick<GlassGeometry, "rowBarMax">) =>
  bar === 0 ? 0 : Math.max(6, Math.min(1, Math.abs(bar)) * g.rowBarMax);

// ───────────────────────────── Today's clause (G13) and the worked example (§3.8) ─────────────────────────────

/**
 * The rate now as every screen prints it: the rail, the rate card, the intro, the glass, the side rows, the outcome
 * row and the stays line all read the same figure. What it would do to a side is still worked at today rounded
 * against that side (payoff's todayForDisplay), so a clause's result is never kinder than today's exact rate.
 */
export const todayRateText = (todayWad: bigint) => formatRatePct(todayWad, "floor");

/** Today's clause split for colouring: "If it stays at today's " + "5.10%" (amber) + ", you lose about 17% …". */
export type TodayClauseParts = TodayClause & { lead: string; rateText: string; tail: string };

/** Within 0.01% of what the order takes is "about break even" (a cent on $100; previews carry no token decimals). */
const nearlyEven = (pnl: bigint, summary: PayoffSummary) => (pnl < 0n ? -pnl : pnl) <= summary.maxLoss / 10_000n;

/**
 * A preview's result as a share of what the order takes, said plainly (the side rows, before an amount is chosen: a
 * share carries over to any amount, a dollar figure would not). Rounded against the buyer: a loss up, a gain down.
 * "you lose about 17% of your amount" (at least 1%), "you make about 8% on your amount" ("under 1%" below one), "you
 * about break even".
 */
const resultShare = (pnl: bigint, summary: PayoffSummary): { tone: TodayClause["tone"]; words: string } => {
  if (summary.maxLoss <= 0n || nearlyEven(pnl, summary)) return { tone: "even", words: "you about break even" };
  if (pnl < 0n) {
    const pct = (-pnl * 100n + summary.maxLoss - 1n) / summary.maxLoss;
    return { tone: "loss", words: `you lose about ${pct}% of your amount` };
  }
  const pct = (pnl * 100n) / summary.maxLoss;
  return { tone: "gain", words: `you make ${pct < 1n ? "under 1%" : `about ${pct}%`} on your amount` };
};

/** The order's result in money (amount and review): "you lose about $16.26", "you make about $15.89". */
const resultMoney = (pnl: bigint, summary: PayoffSummary, fmt: MoneyFormat): string => {
  if (nearlyEven(pnl, summary)) return "you about break even";
  const shown = pnlForDisplay(pnl, fmt.decimals);
  return shown < 0n
    ? `you lose about ${money(-shown, fmt.decimals, "ceil", fmt.symbol)}`
    : `you make about ${money(shown, fmt.decimals, "floor", fmt.symbol)}`;
};

/** Today's clause with its parts, so a row can colour today's rate amber. Null while either input is loading. */
export const todayClauseParts = (
  quote: PayoffQuote | null,
  todayWad: bigint | undefined,
  summary: PayoffSummary | null,
): TodayClauseParts | null => {
  if (!quote || !summary || todayWad === undefined) return null;
  const { tone, words } = resultShare(payoffAtAverage(quote, todayForDisplay(quote.side, todayWad)).pnl, summary);
  const lead = "If it stays at today's ";
  const rateText = todayRateText(todayWad);
  const tail = `, ${words}.`;
  return { text: `${lead}${rateText}${tail}`, tone, lead, rateText, tail };
};

/**
 * A side row's clause about today's rate (G13): "If it stays at today's 5.09%, you lose about 17% of your amount."
 * The result is payoffAtAverage(quote, today) for that side's preview, worked at today rounded against the side, and
 * said as a share of what the order takes; today itself is printed as everywhere else (todayRateText), so both rows
 * and the glass name the same rate. Null while today's rate or the preview is loading, and the row then shows no
 * clause.
 */
export const todayClause = (
  quote: PayoffQuote | null,
  todayWad: bigint | undefined,
  summary: PayoffSummary | null,
): TodayClause | null => {
  const parts = todayClauseParts(quote, todayWad, summary);
  return parts && { text: parts.text, tone: parts.tone };
};

/** The term in days for the formula's "× 30/365" (two decimals for a term that is not whole days). */
const termDays = (termSec: bigint) => Math.round((Number(termSec) / DAY_SEC) * 100) / 100;

/** Floor division (toward −∞) for a positive divisor. */
const floorDiv = (a: bigint, b: bigint) => {
  const q = a / b;
  return a % b !== 0n && a < 0n ? q - 1n : q;
};

/** The straight-line result at an average, before either wall caps it (what the formula multiplies out to). */
const linearPnl = (q: PayoffQuote, avgWad: bigint) => {
  const spread = q.side === 0 ? avgWad - q.fixedLegWad : q.fixedLegWad - avgWad;
  return floorDiv(q.notional * spread * q.termSec, YEAR * WAD) - q.protocolFee;
};

/**
 * The stays line (§3.7): "If it just stays at 5.09%, you pay 5.56% and receive 5.09%, so you lose about $16.26."
 * The result is the order's, worked at today rounded against the side, in money. Where the order pays a protocol fee
 * the line names it, so the rates it states add up to the result (build r2), by the name the split gives it (round 4,
 * not "fees"): "…you receive 4.67% and pay 5.10%, plus the $14.57 protocol fee, so you lose about $27.10." Empty while
 * today's rate is unknown.
 */
export const staysLine = (
  quote: PayoffQuote,
  summary: PayoffSummary,
  todayWad: bigint | undefined,
  fmt: MoneyFormat,
) => {
  if (todayWad === undefined) return "";
  const today = todayRateText(todayWad);
  const fixed = fixedText(quote);
  const words = resultMoney(payoffAtAverage(quote, todayForDisplay(quote.side, todayWad)).pnl, summary, fmt);
  const legs = quote.side === 0 ? `you pay ${fixed} and receive ${today}` : `you receive ${fixed} and pay ${today}`;
  const fee = quote.protocolFee > 0n ? money(quote.protocolFee, fmt.decimals, "ceil", fmt.symbol) : null;
  const fees = fee && !/^\D*0\.00\b/.test(fee) ? `, plus the ${fee} protocol fee` : "";
  return `If it just stays at ${today}, ${legs}${fees}, so ${words}.`;
};

/** A side's fixed rate as the copy shows it, rounded against the buyer (Up pays it: up; Down receives it: down). */
const fixedText = (q: PayoffQuote) =>
  formatRatePct(thresholdForDisplay(q.side, q.fixedLegWad), q.side === 0 ? "ceil" : "floor");

/**
 * The worked example for the Amount step's Details (§3.8, §10.4): `notional × (what-if − break-even) × days/365 ≈
 * result` (Down: break-even − what-if). The result is always payoffAtAverage's, never the product of the rounded
 * operands, so the UI shows "≈". A what-if beyond a wall keeps the straight-line figure in `cappedText` beside the
 * capped result. When no average can profit (`!canProfit`) it is worked at today's rate instead. Null when there is
 * nothing to work out (no what-if, or no today for the `!canProfit` form).
 */
export const workedExample = (input: WorkedExampleInput): WorkedExampleModel | null => {
  const { quote, summary, decimals, symbol } = input;
  const side = quote.side;
  const mode: WorkedExampleModel["mode"] = summary.canProfit ? "target" : "today";
  const at =
    mode === "target" ? input.targetWad : input.todayWad === undefined ? null : todayForDisplay(side, input.todayWad);
  if (at === null) return null;
  const fmt = { decimals, symbol };
  const result = payoffAtAverage(quote, at);
  const pnl = pnlForDisplay(result.pnl, decimals);
  const linear = pnlForDisplay(linearPnl(quote, at), decimals);
  // Today (the `!canProfit` form) is worked at today rounded against the side, and printed as everywhere else.
  const rateText =
    mode === "today" && input.todayWad !== undefined ? todayRateText(input.todayWad) : formatRatePct(at, "floor");
  return {
    mode,
    title: mode === "target" ? "How it's worked out" : `If it stays at today's ${rateText}`,
    notionalText: `${formatAmount(quote.notional, decimals, "floor", { dp: 0 })} ${symbol}`.trim(),
    rateText,
    breakEvenText: formatRatePct(thresholdForDisplay(side, summary.breakEvenWad), side === 0 ? "ceil" : "floor"),
    fixedText: fixedText(quote),
    days: termDays(quote.termSec),
    side,
    resultText: signedMoney(pnl, fmt),
    cappedText: result.outcome !== "settled" && linear !== pnl ? signedMoney(linear, fmt) : null,
    staysLine: staysLine(quote, summary, input.todayWad, fmt),
  };
};

/**
 * The slider's value text before the order is quoted (its relation to break-even): "6.10%, above break-even 5.57%".
 * Once quoted it says the what-if's result instead (whatIfValueText).
 */
export const targetValueText = (targetWad: bigint, side: Side, breakEvenWad: bigint | undefined) => {
  const value = formatRatePct(targetWad, "floor");
  if (breakEvenWad === undefined) return value;
  const be = formatRatePct(thresholdForDisplay(side, breakEvenWad), side === 0 ? "ceil" : "floor");
  const where = targetWad > breakEvenWad ? "above" : targetWad < breakEvenWad ? "below" : "at";
  return `${value}, ${where} break-even ${be}`;
};

/**
 * The what-if's figures: whole units for a dollar stablecoin ("+$19", "$16"), two decimals otherwise (a whole WETH
 * would hide most results), and the smallest result that is not "about break even" at that precision.
 */
const whatIfPrecision = (f: MoneyFormat) => {
  const dp = currencyPrefix(f.symbol) ? 0 : 2;
  return { dp, unit: f.decimals > dp ? 10n ** BigInt(f.decimals - dp) : 1n };
};

/**
 * The what-if's answer at an average (§10.3): payoffAtAverage's result (through pnlForDisplay, as the glass rows),
 * rounded against the user to whole units. A gain of a unit or more reads "You'd make about +$19." (rounded down), a
 * loss of a unit or more "You'd lose about $16." (rounded up), anything under a unit either way "You'd about break
 * even."; at or past the printed gain edge (or Down's best case at the floor) "You'd make about +$90, the most it
 * can make.", and at or past the printed all-lost edge "You'd lose all $100.51." (the ceiling, lossShown, to the cent,
 * rounded up). The walls are the printed ones (wallAtAverage), so the answer and the glass's rows agree at the edge.
 */
export const whatIfResult = (
  quote: PayoffQuote,
  summary: PayoffSummary,
  avgWad: bigint,
  fmt: MoneyFormat,
  maxTotalIn?: bigint | null,
): WhatIfResult => {
  const result = payoffAtAverage(quote, avgWad);
  const pnl = pnlForDisplay(result.pnl, fmt.decimals);
  const { dp, unit } = whatIfPrecision(fmt);
  const answer = (kind: WhatIfResult["kind"], lead: string, figure = "", tail = ""): WhatIfResult => {
    const text = `${lead}${figure}${tail}`;
    const phrase = `${text.charAt(0).toLowerCase()}${text.slice(1)}`.replace(/\.$/, "");
    return { kind, lead, figure, tail, text, phrase };
  };
  const wall = wallAtAverage(summary, quote.side, avgWad);
  if (wall === "lost" || result.outcome === "liquidated") {
    const lost = lossShown(summary, maxTotalIn);
    return answer("allLost", "You'd lose all ", money(lost, fmt.decimals, "ceil", fmt.symbol), ".");
  }
  if (pnl >= unit) {
    const figure = money(pnl, fmt.decimals, "floor", fmt.symbol, { dp, signed: true });
    // The printed gain edge, or Down's best case where the rate's floor cuts it off before the cap (its row reads the
    // floor's own rate). Between the true and the printed gain edge the figure is the cap's, said plainly.
    const best = wall === "capped" || (!summary.maxGainReachable && result.pnl >= summary.bestCaseGain);
    return best
      ? answer("capped", "You'd make about ", figure, ", the most it can make.")
      : answer("gain", "You'd make about ", figure, ".");
  }
  if (-pnl >= unit)
    return answer("loss", "You'd lose about ", money(-pnl, fmt.decimals, "ceil", fmt.symbol, { dp }), ".");
  return answer("even", "You'd about break even.");
};

/** The glass slider's value text once quoted (§10.3): "6.10%, you'd make about +$19". */
export const whatIfValueText = (avgWad: bigint, result: WhatIfResult) =>
  `${formatRatePct(avgWad, "floor")}, ${result.phrase}`;

// ───────────────────────────── The lock (§1.2, §6.2) ─────────────────────────────

/**
 * What a card shows for a lock: "play" the neck opening (a mined lock whose hash has not played yet), "settled" (a
 * mined lock that already played, or one with no hash to remember it by), or "none" (nothing mined). Pure: the caller
 * adds the hash to the set when it starts playing (markPlayed).
 */
export const lockPlay = (lock: GlassLock | null, played: ReadonlySet<string>): "play" | "settled" | "none" => {
  if (!lock || lock.phase !== "mined") return "none";
  if (!lock.txHash || played.has(lock.txHash.toLowerCase())) return "settled";
  return "play";
};

/** Records that a lock has played, so every later card (a remount, a return, a reload's fresh card) shows it settled. */
export const markPlayed = (lock: GlassLock | null, played: Set<string>) => {
  if (lock?.phase === "mined" && lock.txHash) played.add(lock.txHash.toLowerCase());
};

// ───────────────────────────── Copy helpers ─────────────────────────────

/** One run of a caption: plain, or a coloured word (`{float:right now}` in the source string). */
export type CaptionPart = { text: string; tone?: "float" | "fixed" | "avg" | "cyan" | "em" } | { br: true };

/**
 * Splits a caption's `{tone:words}` runs and line breaks into parts the card renders as text nodes (no HTML), so a
 * caption can colour "right now" amber without markup.
 */
export const captionParts = (caption: string): CaptionPart[] => {
  const out: CaptionPart[] = [];
  const lines = caption.split("\n");
  lines.forEach((line, i) => {
    if (i > 0) out.push({ br: true });
    const re = /\{(float|fixed|avg|cyan|em):([^}]+)\}/g;
    let at = 0;
    for (let m = re.exec(line); m; m = re.exec(line)) {
      if (m.index > at) out.push({ text: line.slice(at, m.index) });
      out.push({ text: m[2], tone: m[1] as "float" | "fixed" | "avg" | "cyan" | "em" });
      at = m.index + m[0].length;
    }
    if (at < line.length) out.push({ text: line.slice(at) });
  });
  return out;
};

/** A caption as plain words (for an aria-label). */
export const captionText = (caption: string) =>
  captionParts(caption)
    .map(p => ("br" in p ? " " : p.text))
    .join("");

/**
 * The phone form of the card's meta line: "USDC · Aave V3 · 30 days · $100" → "USDC · 30D · $100". The venue
 * goes once a term is named, the term is abbreviated, and the position number moves to the page's eyebrow.
 */
export const compactMeta = (meta: string, rateVenue: string | null) => {
  const parts = meta.split(" · ");
  const hasTerm = parts.some(p => /^\d+ (days?|hours?)$/i.test(p));
  return parts
    .filter(p => !(hasTerm && p === rateVenue) && !p.startsWith("#"))
    .map(p => p.replace(/^(\d+) days?$/i, "$1D").replace(/^(\d+) hours?$/i, "$1H"))
    .join(" · ");
};

// ───────────────────────────── The model (§3.6) ─────────────────────────────

const SIDE_CHIP: Readonly<Record<Side, GlassChip>> = {
  0: { text: "Up · pay fixed", tone: "up" },
  1: { text: "Down · receive fixed", tone: "down" },
};

/** Which steps draw which marks (§3.6). */
const AFTER: Readonly<Record<GlassStep, number>> = {
  intro: -1,
  rate: 0,
  side: 1,
  term: 2,
  amount: 3,
  review: 4,
  opening: 4,
  locked: 5,
};
const atLeast = (step: GlassStep, from: GlassStep) => AFTER[step] >= AFTER[from];
const isTicket = (step: GlassStep) => step === "review" || step === "opening" || step === "locked";

/** Label priorities (§3.5): zone labels < term < today < fixed / break-even < average so far < walls. */
export const LABEL_PRIORITY = {
  zone: 10,
  ghostTerm: 15,
  term: 20,
  today: 30,
  fixed: 40,
  avgSoFar: 45,
  wall: 60,
  intro: 70,
} as const;

/**
 * The term label's anchor: the one non-rate place on the glass a label points at. Named once here (the contract's
 * literal for the top bulb), so every label that points at the term goes through it.
 */
const AT_TERM: GlassLabel["atWad"] = "sand";

/** Every model buildGlassModel made, with its input, so a live what-if can be redrawn from the same figures. */
const MODEL_INPUTS = new WeakMap<GlassModel, GlassInput>();

/**
 * The model with a different what-if (a drag, a key, a row pick, −/+ in flight), rebuilt from the same input, so the
 * line, the selected row, the worked example and the what-if's result are payoffAtAverage's at the live value. A model
 * not made by buildGlassModel is returned as it is.
 */
export const retargetModel = (model: GlassModel, targetWad: bigint | null): GlassModel => {
  const input = MODEL_INPUTS.get(model);
  if (!input || input.targetWad === targetWad) return model;
  return buildGlassModel({ ...input, targetWad });
};

type Priced = { quote: PayoffQuote; summary: PayoffSummary };

const summarized = (q: PayoffQuote | null): Priced | null => {
  if (!q) return null;
  try {
    return { quote: q, summary: summarize(q) };
  } catch {
    return null;
  }
};

const previewPriced = (p: PreviewReport | undefined): Priced | null =>
  p?.quote && p.summary ? { quote: p.quote, summary: p.summary } : summarized(p?.quote ?? null);

/** A threshold or fixed rate for a side, rounded against the buyer (payoff.thresholdForDisplay). */
const sideRate = (side: Side, wad: bigint) =>
  formatRatePct(thresholdForDisplay(side, wad), side === 0 ? "ceil" : "floor");

/**
 * Everything the card draws for one step (§3.6), from live figures only: the lower bulb's scale (the order's quote
 * from the amount step on, the chosen side's preview before it, Up's on the rate and side steps so a zone tap never
 * rescales the glass under the finger), the marks and their labels, the outcome rows, worked example and what-if
 * result, the seal, the header's meta and chip, and the caption.
 *
 * The what-if (the violet line, Amount only, §10.3) is the user's, or the default when there is none (today's rate on
 * the grid, levelMath.todayTarget; nothing while it loads), kept inside the slider's range. The default is
 * display-only and never written back.
 */
export function buildGlassModel(input: GlassInput): GlassModel {
  const { step, rateFloorWad } = input;
  const side: Side | undefined = input.side;
  const viewSide: Side = side ?? 0;
  const symbol = input.symbol ?? "";
  const decimals = input.decimals;

  // ── Pricing: the order from the amount step on, else the previews ──
  const order = atLeast(step, "amount") && step !== "intro" ? summarized(input.quote) : null;
  const up = previewPriced(input.preview.up);
  const down = previewPriced(input.preview.down);
  const chosenPreview = side === 1 ? (down ?? summarized(input.previewQuote)) : (up ?? summarized(input.previewQuote));
  const scalePreview = step === "rate" || step === "side" || step === "intro" ? up : chosenPreview;
  const priced: Priced | null = order ?? scalePreview;
  const pricedSide: Side = order ? order.quote.side : step === "rate" || step === "side" ? 0 : viewSide;

  const domain = priced
    ? domainFromSummary(priced.summary, pricedSide, priced.quote.rateFloorWad ?? rateFloorWad)
    : fallbackDomain(input.todayWad, rateFloorWad);

  // The fixed line: the chosen side's fixed leg (Up's before a side is chosen).
  const fixedSource = order ?? (side === 1 ? down : up) ?? chosenPreview;
  const fixedWad = atLeast(step, "side") || step === "intro" ? fixedSource?.quote.fixedLegWad : undefined;
  const fixedSide: Side = fixedSource?.quote.side ?? viewSide;

  // Both break-evens for the zones: the previews', else mirrored about whichever quote there is.
  const mirror = fixedSource?.quote;
  const breakEvens = {
    up:
      (order?.quote.side === 0 ? order.summary.breakEvenWad : undefined) ??
      up?.summary.breakEvenWad ??
      (mirror ? mirror.fixedLegWad + mirror.protocolFeeRateWad : undefined),
    down:
      (order?.quote.side === 1 ? order.summary.breakEvenWad : undefined) ??
      down?.summary.breakEvenWad ??
      (mirror ? mirror.fixedLegWad - mirror.protocolFeeRateWad : undefined),
  };
  const sideBreakEven = side === undefined ? undefined : side === 0 ? breakEvens.up : breakEvens.down;

  // ── The display what-if (§3.8, §10.3): the Amount step only; review, opening and locked show none ──
  // The user's, else today's rate on the grid (levelMath.todayTarget: the nothing-changes case, so the first answer a
  // newcomer reads is what happens if it just stays put, review r7), nothing while today's rate loads. Kept inside
  // the slider's range (the walls), so a value restored from an old link or draft after the rates moved never sits off
  // the scale the slider and −/+ use (review r7), and a row picked at a wall keeps that wall's exact rate.
  let targetWad: bigint | null = null;
  if (step === "amount" && side !== undefined) {
    const raw = input.targetWad ?? (input.todayWad === undefined ? null : todayTarget(side, input.todayWad));
    const range = sliderRange(domain);
    targetWad = raw === null ? null : clampWad(raw, range.minWad, range.maxWad);
  }

  // ── The term ──
  const offeredDays = input.offeredTermSec.map(s => Math.round(s / DAY_SEC)).filter(d => d > 0);
  const blockTime = input.lock?.blockTimeSec ?? null;
  const lockedEnds = blockTime !== null && input.quote ? blockTime + Number(input.quote.termSec) : undefined;
  const endsAtSec = step === "locked" ? (lockedEnds ?? input.endsAtSec) : input.endsAtSec;
  const termDaysValue = input.termSec !== undefined ? input.termSec / DAY_SEC : undefined;
  const term =
    atLeast(step, "term") && termDaysValue !== undefined
      ? {
          days: termDaysValue,
          fraction: termDaysValue / Math.max(termDaysValue, ...offeredDays),
          endsText: endsAtSec === undefined ? "" : endsMeta(endsAtSec, input.termSec ?? 0),
          offeredDays,
        }
      : step === "intro"
        ? // Illustrative sand (30 of 90 days); the callout names the terms really on offer.
          { days: 30, fraction: 1 / 3, endsText: "", offeredDays }
        : undefined;
  const termWords = input.termSec !== undefined ? termLabel(input.termSec) : undefined;

  // ── Zones (§3.6) ──
  const chosen = (on: number, off: number) => ({ up: side === 1 ? off : on, down: side === 1 ? on : off });
  const zones: GlassModel["zones"] =
    step === "intro"
      ? { up: 0.55, down: 0.18, feeGap: false, tappable: false }
      : step === "side"
        ? side === undefined
          ? { up: 0.35, down: 0.35, feeGap: true, tappable: true }
          : { ...chosen(1, 0.3), feeGap: true, tappable: true }
        : step === "term"
          ? { ...chosen(0.55, 0.15), feeGap: false, tappable: false }
          : step === "amount"
            ? { ...chosen(0.9, 0.12), feeGap: false, tappable: false }
            : step === "review" || step === "opening"
              ? { ...chosen(0.85, 0.12), feeGap: false, tappable: false }
              : step === "locked"
                ? { ...chosen(0.55, 0.12), feeGap: false, tappable: false }
                : null;

  // ── Labels ──
  const labels: GlassLabel[] = [];
  const todayWad = input.todayWad;
  const todayShown = todayWad === undefined ? undefined : todayForDisplay(pricedSide, todayWad);
  const todayText = todayWad === undefined ? undefined : todayRateText(todayWad);
  const fixedValue = fixedWad === undefined ? undefined : sideRate(fixedSide, fixedWad);
  const today = (name: string) => {
    if (todayShown === undefined) return;
    labels.push({
      key: "today",
      atWad: todayShown,
      value: todayText,
      name,
      tone: "float",
      priority: LABEL_PRIORITY.today,
    });
  };
  const fixedLabel = (name: string): GlassLabel => ({
    key: "fixed",
    atWad: fixedWad ?? 0n,
    value: fixedValue,
    name,
    tone: "fixed",
    priority: LABEL_PRIORITY.fixed,
  });
  /** The chosen side's break-even, with "fixed 5.56% + fee" under it unless the two read the same. */
  const breakEvenLabel = (): GlassLabel | null => {
    if (sideBreakEven === undefined || side === undefined || fixedWad === undefined) return null;
    const value = sideRate(side, sideBreakEven);
    return {
      key: "breakEven",
      atWad: sideBreakEven,
      value,
      name: "Break-even",
      sub: value === fixedValue ? undefined : `fixed ${fixedValue} ${side === 0 ? "+" : "−"} fee`,
      tone: "fixed",
      priority: LABEL_PRIORITY.fixed,
    };
  };
  const termLabelFor = (sub?: string) => {
    if (!term) return;
    labels.push({
      key: "term",
      atWad: AT_TERM,
      value: termWords,
      name: "the term",
      sub,
      tone: "fixed",
      priority: LABEL_PRIORITY.term,
    });
  };

  const orderSummary = order?.summary;
  let rows: OutcomeRow[] | null = null;
  let worked: WorkedExampleModel | null = null;
  let whatIf: WhatIfResult | null = null;

  const ownerName = ownerAtStart(input.rateOwner);

  // The intro's glass is illustrative (§5.3): today's line where the rate is, the fixed line and an average half a
  // point apart above it, and no live figure labelled.
  const intro =
    step === "intro"
      ? (() => {
          const t = todayWad ?? (domain.loWad + domain.hiWad) / 2n;
          const f = clampWad(fixedWad ?? t + POINT_WAD / 2n, domain.loWad, domain.hiWad);
          const g = clampWad(f + POINT_WAD / 2n, domain.loWad, domain.hiWad);
          return { t, f, g };
        })()
      : null;

  if (intro) {
    const { t, f, g } = intro;
    labels.push(
      { key: "intro1", atWad: t, name: `${ownerName}'s rate, live`, tone: "float", priority: LABEL_PRIORITY.intro },
      {
        key: "intro2",
        atWad: g,
        name: "Its average over the term: what it settles on",
        tone: "avg",
        priority: LABEL_PRIORITY.intro,
      },
      {
        key: "intro3",
        atWad: f,
        name: "Up or Down: above or below the fixed line",
        tone: "fixed",
        priority: LABEL_PRIORITY.intro,
      },
      {
        key: "intro4",
        atWad: "floor",
        name: "What you could make or lose: the neck and the floor",
        tone: "ink",
        priority: LABEL_PRIORITY.intro,
      },
      {
        key: "intro5",
        atWad: AT_TERM,
        name: `The term: ${termListText(offeredDays) || "how long it runs"}, in the top`,
        tone: "fixed",
        priority: LABEL_PRIORITY.intro,
      },
    );
  } else if (step === "rate") {
    today(`${ownerName}'s rate now`);
    labels.push({
      key: "ghostTerm",
      atWad: AT_TERM,
      name: "The term · step 3",
      tone: "dim",
      priority: LABEL_PRIORITY.ghostTerm,
    });
  } else if (step === "side") {
    today(`${ownerName}'s rate now`);
    // Before a side is chosen each side's own fixed rate is named, when the two differ: Up's is the teal line, Down's
    // the hatch's lower edge (build r2: one unnamed "fixed" line read as the rate both sides share).
    const downFixedWad = side === undefined ? down?.quote.fixedLegWad : undefined;
    const both =
      fixedWad !== undefined &&
      downFixedWad !== undefined &&
      fixedSide === 0 &&
      sideRate(1, downFixedWad) !== fixedValue;
    if (fixedWad !== undefined) {
      labels.push({
        key: "fixed",
        atWad: fixedWad,
        value: fixedValue,
        name: both ? `Up's fixed${termWords ? ` · ${termWords}` : ""}` : termWords ? `Fixed · ${termWords}` : "Fixed",
        tone: "fixed",
        priority: LABEL_PRIORITY.fixed,
      });
    }
    if (both && downFixedWad !== undefined) {
      labels.push({
        key: "fixedDown",
        atWad: downFixedWad,
        value: sideRate(1, downFixedWad),
        name: `Down's fixed${termWords ? ` · ${termWords}` : ""}`,
        tone: "down",
        priority: LABEL_PRIORITY.fixed,
      });
    }
    if (breakEvens.up !== undefined) {
      const at = breakEvens.up + ((domain.hiWad - breakEvens.up) * 4n) / 10n;
      labels.push({
        key: "zoneUp",
        atWad: clampWad(at, domain.loWad, domain.hiWad),
        name: `Up ahead above ${sideRate(0, breakEvens.up)}`,
        tone: side === 0 ? "fixed" : "dim",
        priority: LABEL_PRIORITY.zone,
      });
    }
    if (breakEvens.down !== undefined) {
      const at = domain.loWad + ((breakEvens.down - domain.loWad) * 2n) / 10n;
      labels.push({
        key: "zoneDown",
        atWad: clampWad(at, domain.loWad, domain.hiWad),
        name: `Down ahead below ${sideRate(1, breakEvens.down)}`,
        tone: side === 1 ? "down" : "dim",
        priority: LABEL_PRIORITY.zone,
      });
    }
    labels.push({
      key: "ghostTerm",
      atWad: AT_TERM,
      name: "The term · step 3",
      tone: "dim",
      priority: LABEL_PRIORITY.ghostTerm,
    });
  } else if (step === "term") {
    // Under 7 days the end's UTC time follows the day (A3): "ends thu 15 oct 2026 · 14:05 utc".
    const endTime =
      endsAtSec !== undefined && input.termSec !== undefined && isShortTerm(input.termSec)
        ? ` · ${utcClock(endsAtSec, { seconds: false }).toLowerCase()}`
        : "";
    termLabelFor(endsAtSec === undefined ? undefined : `ends ${stampDate(endsAtSec).toLowerCase()}${endTime}`);
    today(`${ownerName}'s rate now`);
    if (fixedWad !== undefined) {
      labels.push({
        key: "fixed",
        atWad: fixedWad,
        value: fixedValue,
        name: termWords ? `Fixed for ${termWords}` : "Fixed",
        tone: "fixed",
        priority: LABEL_PRIORITY.fixed,
      });
    }
  } else if (step === "amount") {
    termLabelFor();
  } else if (step === "review" || step === "opening") {
    termLabelFor();
    if (orderSummary && order && decimals !== undefined) {
      const fmt = { decimals, symbol };
      const s = orderSummary;
      const up = order.quote.side === 0;
      // Each wall says where on the scale it sits, as the amount step's rows do: "if it averages ≥ 8.13%" (build r2: a
      // bare "gains capped at 8.13%" read as a cap on the return, beside a +91% "most you can make").
      const gainAt = `if it averages ${up ? "≥" : "≤"} ${sideRate(order.quote.side, s.gainEdgeWad)}`;
      const lossAt = `if it averages ${up ? "≤" : "≥"} ${sideRate(order.quote.side, s.lossEdgeWad)}`;
      // The most it can lose is the review's one ceiling: what the buy may pull with its margin for a price move
      // (the acknowledgement's figure), never a second, lower "most" beside it (build r2).
      const lossBase = lossShown(s, input.maxTotalIn);
      const gain = {
        value: signedMoney(pnlForDisplay(payoffAtAverage(order.quote, s.gainEdgeWad).pnl, decimals), fmt),
        name: s.canProfit ? "most you can make" : "best case",
        sub: gainAt,
        tone: (s.canProfit ? (up ? "fixed" : "down") : "ink") as GlassLabel["tone"],
      };
      const loss = {
        value: signedMoney(pnlForDisplay(-lossBase, decimals), fmt),
        name: "most you can lose",
        sub: lossAt,
        tone: "ink" as const,
      };
      const floorGain = domain.floorIsRateFloor
        ? {
            ...gain,
            value: signedMoney(pnlForDisplay(s.bestCaseGain, decimals), fmt),
            name: "best case",
            sub: `if it averages ${formatRatePct(domain.loWad, "floor")}`,
          }
        : gain;
      const [neck, floor] = up ? [gain, loss] : [loss, floorGain];
      labels.push(
        { key: "neck", atWad: "neck", ...neck, priority: LABEL_PRIORITY.wall },
        { key: "floor", atWad: "floor", ...floor, priority: LABEL_PRIORITY.wall },
      );
    }
    today(`${ownerName} now`);
    // The teal line is break-even here (the number the intro promised before you sign); the fixed rate is its sub
    // only where fees move it at display precision. No what-if line or label (§10.3).
    if (fixedWad !== undefined) labels.push(breakEvenLabel() ?? fixedLabel("Fixed"));
  } else if (step === "locked") {
    if (fixedWad !== undefined) {
      labels.push({
        key: "fixed",
        atWad: fixedWad,
        value: fixedValue,
        name: "Fixed · locked",
        tone: "fixed",
        priority: LABEL_PRIORITY.fixed,
      });
    }
    // Where fees part the break-even from the fixed rate, the line the position wins against stays on the glass once
    // it is open (build r2: on a fee market the average can sit on the winning side of the fixed line and still lose).
    const be = breakEvenLabel();
    if (be?.sub) labels.push({ ...be, sub: `fixed ${fixedValue} ${side === 0 ? "+" : "−"} fees` });
    // The average so far is the rate as it has run, so amber, like every other mark of the rate (build r2).
    // No what-if (§10.3).
    if (todayShown !== undefined) {
      labels.push({
        key: "avgSoFar",
        atWad: todayShown,
        value: todayText,
        name: `${ownerName}'s average so far`,
        sub: term
          ? isShortTerm(term.days * DAY_SEC)
            ? `hour 0 of ${Math.round(term.days * 24)}`
            : `day 0 of ${Math.round(term.days)}`
          : undefined,
        tone: "float",
        priority: LABEL_PRIORITY.avgSoFar,
      });
    }
  }

  // ── The rows, the worked example and the what-if's result, from the order's own quote (Amount only) ──
  if (order && decimals !== undefined && step === "amount") {
    const fmt = { decimals, symbol };
    const ceiling = input.maxTotalIn ?? null;
    rows = outcomeRows(order.summary, order.quote, todayWad, targetWad, order.quote.side, fmt, ceiling);
    worked = workedExample({ quote: order.quote, summary: order.summary, targetWad, todayWad, decimals, symbol });
    if (targetWad !== null) whatIf = whatIfResult(order.quote, order.summary, targetWad, fmt, ceiling);
  }

  // ── Header: meta and chip ──
  const parts: string[] = [];
  if (step === "intro") parts.push("How to read the glass");
  else {
    if (symbol) parts.push(symbol);
    if (input.rateVenue) parts.push(input.rateVenue);
    if (atLeast(step, "side") && termWords) parts.push(termWords);
    if (step === "locked" && side !== undefined) parts.push(side === 0 ? "Up" : "Down");
    if ((step === "amount" || isTicket(step)) && order && decimals !== undefined && step !== "locked") {
      parts.push(money(order.quote.totalIn, decimals, "ceil", symbol).replace(/\.00$/, ""));
    }
    if (step === "locked" && input.lock?.positionId) parts.push(`#${groupDigits(input.lock.positionId)}`);
  }

  let chip: GlassChip;
  if (step === "intro") chip = { text: "", tone: "quiet" };
  else if (step === "rate") chip = { text: `Live on ${input.chainName}`, tone: "live" };
  else if (step === "side") {
    chip =
      side === undefined
        ? { text: "Up or Down", tone: "quiet" }
        : { text: `Your side · ${side === 0 ? "Up" : "Down"}`, tone: side === 0 ? "up" : "down" };
  } else if (input.lock?.phase === "mined" && fixedValue !== undefined)
    chip = { text: `Fixed ${fixedValue} locked`, tone: "locked" };
  else if (isTicket(step) && input.status) chip = input.status;
  else chip = side === undefined ? { text: "", tone: "quiet" } : SIDE_CHIP[side];

  // ── Caption (desktop only: phones show no sentence in or under the glass, §10.4) ──
  const caption = captionFor(step, input);

  const model: GlassModel = {
    step,
    side,
    domain,
    todayWad: intro ? intro.t : todayWad,
    fixedWad: intro ? intro.f : fixedWad,
    breakEvens: intro ? { up: intro.f, down: intro.f } : breakEvens,
    targetWad: intro ? intro.g : targetWad,
    term,
    zones,
    labels,
    rows,
    worked,
    whatIf,
    seal: step === "review" || step === "opening" ? "sealed" : step === "locked" ? "open" : "none",
    lock: input.lock,
    rateOwner: input.rateOwner,
    rateVenue: input.rateVenue,
    meta: parts.join(" · "),
    chip,
    caption,
  };
  MODEL_INPUTS.set(model, input);
  return model;
}

const groupDigits = (id: string) => (/^\d+$/.test(id) ? id.replace(/\B(?=(\d{3})+(?!\d))/g, ",") : id);

/** The card's sentence for a step (desktop), with `{tone:words}` runs for the coloured words (captionParts). */
const captionFor = (step: GlassStep, input: GlassInput): string | null => {
  switch (step) {
    case "intro":
      return "{em:Kairos} is Greek for the right moment.\nHere's how to act on one.";
    case "rate":
      return `This line is ${input.rateOwner}'s rate {float:right now}.`;
    case "side":
      return "{fixed:Up} is ahead above the {fixed:fixed line}, {cyan:Down} below it.";
    case "term":
      // One sentence, and no amber key under it (review r7: the amber line's own label names the rate).
      return "The {fixed:term} starts at the block you open in.";
    case "amount":
      return "Move the {avg:violet line} to ask what if.";
    case "review":
    case "opening":
      return input.quoteAgeText ?? null;
    case "locked":
      // No sentence on the success (review r7: 11 words of desktop chrome); the card's foot keeps its key.
      return null;
  }
};

// ───────────────────────────── Zones as drawn ─────────────────────────────

/** A rate's height on the lower bulb, kept just inside it (a mark beyond a wall sits on that wall). */
export const lowerY = (g: GlassGeometry, model: Pick<GlassModel, "domain">, wad: bigint) =>
  Math.min(g.floor - 1, Math.max(g.neck + 1, rateToY(g, model.domain, wad)));

/**
 * The Up and Down zones' edges (§3.6): Up from the neck down to Up's break-even, Down from Down's break-even to the
 * floor, the fee gap between them (at least a few px around the fixed line, so it reads). Null without a zone or a
 * line to split on.
 */
export const zoneBands = (model: GlassModel, g: GlassGeometry) => {
  if (!model.zones) return null;
  const fixedY = model.fixedWad !== undefined ? lowerY(g, model, model.fixedWad) : null;
  const upY = model.breakEvens.up !== undefined ? lowerY(g, model, model.breakEvens.up) : fixedY;
  const downY = model.breakEvens.down !== undefined ? lowerY(g, model, model.breakEvens.down) : fixedY;
  if (upY === null || downY === null) return null;
  let yU = Math.min(upY, downY);
  let yD = Math.max(upY, downY);
  const half = g.phone ? 2.5 : 3;
  if (yD - yU < 2 * half) {
    const mid = (yU + yD) / 2;
    yU = mid - half;
    yD = mid + half;
  }
  return { yU, yD, wU: Math.max(0, wallAt(g, yU) - g.ins), wD: Math.max(0, wallAt(g, yD) - g.ins) };
};

// ───────────────────────────── Labels as drawn ─────────────────────────────

/** The grip's dot radius and how far past the wall it sits (GlassSlider draws it; labels start after it). */
export const gripMetrics = (phone: boolean) => {
  const r = phone ? 6 : 6.5;
  return { r, offset: r + 3, reach: 2 * r + 8 };
};

/** Phone names: the label column is narrow, so the names shorten and some labels give way to the card's own text. */
const phoneLabel = (l: GlassLabel, step: GlassStep, rateOwner: string): GlassLabel | null => {
  switch (l.key) {
    case "today":
      return { ...l, name: step === "review" || step === "opening" ? "Now" : `${ownerAtStart(rateOwner)} now` };
    case "fixed":
      return step === "locked" ? null : { ...l, name: l.name.startsWith("Up's") ? "Up fixed" : "Fixed" };
    case "fixedDown":
      return { ...l, name: "Down fixed" };
    case "breakEven":
      // The success's stamp card names it in its legend instead.
      return step === "locked" ? null : { ...l, sub: undefined };
    case "term":
      return step === "term"
        ? { ...l, name: "", sub: l.sub?.replace(/^ends \w+ (\d+ \w+) \d+( · .+)?$/i, "ends $1$2") }
        : null;
    case "ghostTerm":
      return step === "rate" ? { ...l, name: "Term · step 3" } : null;
    case "zoneUp":
    case "zoneDown":
    case "avgSoFar":
      return null;
    default:
      return l.key.startsWith("intro") ? null : l;
  }
};

/** A label as the glass draws it: placed in its column, with its leader's start and whether its name wraps. */
export type DrawnLabel = GlassLabel & {
  /** The mark's height (the leader's start) and the label's placed centre. */
  y: number;
  ly: number;
  /** Where the leader starts (the mark's right end); null for a label with no leader (the zone labels). */
  x1: number | null;
  /** A second leader start (the intro's "what you could make or lose" points at the neck and the floor). */
  also: { x: number; y: number } | null;
  lines: number;
  /** The name goes under the value (a narrow column). */
  stacked: boolean;
};

/** The lowest y a label column may use under the rows' header, and the stamp's band on a locked desktop glass. */
const labelArea = (model: GlassModel, g: GlassGeometry) => {
  let top = g.phone ? 6 : 10;
  let bottom = g.H;
  if (model.rows && model.rows.length > 0) bottom = g.neck + g.rowPadTop - (g.phone ? 24 : 26) - 6;
  if (model.step === "locked" && !g.phone) top = g.neck + 62;
  return { top, bottom };
};

/** A label's anchor on the glass: its mark's height and the right end of the mark. */
const labelAnchor = (l: GlassLabel, model: GlassModel, g: GlassGeometry) => {
  const clampY = (y: number) => Math.min(g.floor, Math.max(g.neck, y));
  if (l.atWad === "neck") return { y: g.neck, x1: g.cx + (g.phone ? 8 : 10) };
  if (l.atWad === "floor") return { y: g.floor, x1: g.cx + g.hw + 4 };
  if (l.atWad === AT_TERM) {
    const depth = l.key === "ghostTerm" ? Math.sqrt(1 / 3) : termDepth(model.term?.fraction ?? 1 / 3);
    const ys = sandY(g, depth);
    const y = l.key === "ghostTerm" ? ys : l.key.startsWith("intro") ? sandY(g, depth / 2) : ys + (g.neck - ys) * 0.35;
    return { y, x1: g.cx + wallAt(g, y) - g.ins };
  }
  const y = clampY(rateToY(g, model.domain, l.atWad));
  if (l.key === "avgSoFar") return { y, x1: g.cx + (g.phone ? 8 : 10) };
  return { y, x1: g.cx + wallAt(g, y) - g.ins };
};

/**
 * The model's labels as one card draws them at this geometry: phone names, each label's mark and leader start,
 * whether its name must go under its value, then placeLabels in the column (§3.5). Pure, so the de-collision can be
 * tested at 360, 390 and 1440 exactly as it renders.
 */
export const resolveLabels = (model: GlassModel, g: GlassGeometry): { labels: DrawnLabel[]; dropped: string[] } => {
  const column = Math.max(0, g.W - g.labelX - 4);
  const shown = model.labels
    .map(l => (g.phone ? phoneLabel(l, model.step, model.rateOwner) : l))
    .filter((l): l is GlassLabel => l !== null);
  const pre = shown.map(l => {
    const a = labelAnchor(l, model, g);
    const intro = l.key.startsWith("intro");
    const stacked = !intro && Boolean(l.value) && labelWidth(l, g.phone) > column;
    const lines = intro ? 2 : 1 + (l.sub ? 1 : 0) + (stacked ? 1 : 0);
    const noLeader = l.key === "zoneUp" || l.key === "zoneDown";
    const also = l.key === "intro4" ? { x: g.cx + (g.phone ? 8 : 10), y: g.neck } : null;
    return { label: l, y: a.y, x1: noLeader ? null : a.x1, also, lines, stacked };
  });
  const area = labelArea(model, g);
  const { placed, dropped } = placeLabels(
    pre.map(p => ({ key: p.label.key, y: p.y, lines: p.lines, priority: p.label.priority })),
    {
      minGap: g.minGap,
      twoLineGap: g.twoLineGap,
      top: area.top,
      bottom: area.bottom,
      reserveOne: g.reserveOne,
      reserveTwo: g.reserveTwo,
    },
  );
  const byKey = new Map(pre.map(p => [p.label.key, p]));
  return {
    labels: placed.map(pl => {
      const p = byKey.get(pl.key)!;
      return { ...p.label, y: p.y, ly: pl.ly, x1: p.x1, also: p.also, lines: p.lines, stacked: p.stacked };
    }),
    dropped,
  };
};

/**
 * Where the what-if's slider (and its −/+) can go: the walls themselves, which need not sit on the 0.05 grid. Values
 * between them move on the grid (snapTarget, the −/+ and the keys), but each wall stays reachable, so picking the
 * "All lost" or "Gains capped" row, or pressing + to the end, answers for that outcome (Neo on #1460: pulled in to the
 * grid, the loss wall at 8.3707% became 8.35% and read "lose about $99" against the row's "all $100.65").
 */
export const sliderRange = (d: GlassDomain) => ({ minWad: d.loWad, maxWad: d.hiWad });

/** A rate snapped to the 0.05 grid inside the slider's range; at or past a wall, or nearest a grid step past it, the wall. */
export const snapTarget = (wad: bigint, range: { minWad: bigint; maxWad: bigint }) => {
  if (wad >= range.maxWad) return range.maxWad;
  if (wad <= range.minWad) return range.minWad;
  return clampWad(floorTo(wad + LEVEL_STEP_WAD / 2n, LEVEL_STEP_WAD), range.minWad, range.maxWad);
};

/**
 * `steps` grid steps from `wad` (negative is down): from a value off the grid (a wall), the first step lands on the
 * nearest grid line in that direction, so leaving a wall never skips one.
 */
export const stepTarget = (wad: bigint, steps: bigint, stepWad: bigint = LEVEL_STEP_WAD) =>
  steps > 0n ? floorTo(wad, stepWad) + steps * stepWad : ceilTo(wad, stepWad) + steps * stepWad;

/** The size a slot card uses for a step below 1024 px (§6.2): phones take the step's preset, 761–1023 px the desktop. */
export const glassSizeFor = (step: GlassStep, phone: boolean): GlassSize => {
  if (!phone) return "desktop";
  switch (step) {
    case "intro":
      return "intro";
    case "side":
      return "side";
    case "rate":
      return "strip";
    case "term":
      // The side's shorter glass, so four term rows clear the sticky bar (§9.2.4).
      return "side";
    case "amount":
      return "rows";
    case "review":
    case "opening":
      return "sealed";
    case "locked":
      return "stamp";
  }
};
