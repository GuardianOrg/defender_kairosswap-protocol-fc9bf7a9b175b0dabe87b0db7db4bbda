import type { PayoffQuote, PayoffSummary, Side } from "~~/utils/trade/payoff";

/**
 * The glass's contract (tasks/plan-get-started.md §6.3): the model the hourglass draws, the input TradeFlow builds it
 * from, and what TradeOrder and the side previews report up. Types and one pure helper only, so every package codes
 * against the same shapes and this file runs under tsx.
 */

/** Which marks the glass shows (§3.6, §10.2). Review, opening and locked are the ticket step's phases. */
export type GlassStep = "intro" | "rate" | "side" | "term" | "amount" | "review" | "opening" | "locked";

/** The geometry presets (§3.4, glassMath.GLASS_SIZES). */
export type GlassSize = "desktop" | "strip" | "side" | "sealed" | "rows" | "stamp" | "intro";

/** The card header's chip (§4.8 ladder). No dot; `spinner` adds DaisyUI's loading-spinner. */
export type GlassChip = { text: string; tone: "up" | "down" | "live" | "busy" | "locked" | "quiet"; spinner?: boolean };

/** The open position's stamp, from the receipt and its block: never the client clock (§1.2). */
export type GlassLock = {
  phase: "sending" | "mined";
  txHash: `0x${string}` | null;
  blockNumber: bigint | null;
  /** The block's timestamp (the event's entryTimestamp, else getBlock), unix seconds. */
  blockTimeSec: number | null;
  txUrl: string | null;
  positionId: string | null;
};

/** One labelled mark beside the glass. `atWad` places it on the lower bulb's scale, or on a fixed part of the glass. */
export type GlassLabel = {
  key: string;
  atWad: bigint | "neck" | "floor" | "sand";
  value?: string;
  name: string;
  sub?: string;
  tone: "float" | "fixed" | "avg" | "down" | "ink" | "dim";
  /** Higher survives longer when labels cannot all fit (glassMath.placeLabels, §3.5). */
  priority: number;
};

/** `whatIf` is the what-if's own row, captioned "What if" (§10.3). */
export type OutcomeRowKey = "gainsStop" | "bestCase" | "jump" | "whatIf" | "breakEven" | "today" | "fall" | "allLost";

/** One row of the lower bulb's readable table (§3.8). */
export type OutcomeRow = {
  key: OutcomeRowKey;
  avgWad: bigint;
  rateText: string;
  caption: string;
  pnl: bigint;
  pnlText: string;
  /** pnl / max(maxLoss, bestCaseGain), so always −1..1. */
  bar: number;
};

/**
 * The worked example (§3.8, §10.4: in the Amount step's Details): `notional × (what-if − break-even) × days/365 ≈
 * result` (Down: break-even − what-if). `mode: "today"` is the `!canProfit` form, worked at today's rate (`target`
 * is the what-if form; an internal name). `cappedText` is set when the what-if is beyond a wall. `resultText` is
 * always payoffAtAverage's result, never the product of the display-rounded operands. Named `…Model` so it never
 * clashes with the `glass/WorkedExample` component that renders it.
 */
export type WorkedExampleModel = {
  mode: "target" | "today";
  title: string;
  notionalText: string;
  /** The what-if's rate, or today's in `today` mode. */
  rateText: string;
  breakEvenText: string;
  /** For the key line: "5.57% BREAK-EVEN (FIXED 5.56% + FEES)". */
  fixedText: string;
  days: number;
  side: Side;
  resultText: string;
  cappedText: string | null;
  staysLine: string;
};

/** What glassMath.workedExample works the example from. Every figure comes from `quote` and `summary`. */
export type WorkedExampleInput = {
  quote: PayoffQuote;
  summary: PayoffSummary;
  /** The display what-if (GlassModel.targetWad: the user's, or the default, clamped to the walls). */
  targetWad: bigint | null;
  /** The rate now: the `!canProfit` form and the stays line use it. */
  todayWad: bigint | undefined;
  decimals: number;
  /** "USDC": the notional's unit and the result's currency. */
  symbol: string;
};

/** Today's clause in a side row (G13), from the sign of payoffAtAverage(today) for that side. */
export type TodayClause = { text: string; tone: "loss" | "gain" | "even" };

/**
 * The Amount step's what-if answer at one average (§10.3): payoffAtAverage's result through pnlForDisplay, rounded
 * against the user (a gain down to whole units, a loss up). `lead` + `figure` (bold) + `tail` is the sentence:
 * "You'd make about " + "+$19" + ".". `phrase` is the same in lower case without the stop, for the glass slider's
 * value text ("6.10%, you'd make about +$19").
 */
export type WhatIfResult = {
  /** `capped`: at or past the gain edge (the most it can make); `allLost`: at or past the all-lost edge. */
  kind: "gain" | "loss" | "even" | "capped" | "allLost";
  lead: string;
  figure: string;
  tail: string;
  text: string;
  phrase: string;
};

/** What a PreviewSource reports (§6.2): `status` says whether the side can be priced right now. */
export type PreviewStatus = "loading" | "ready" | "unavailable" | "oracleInvalid";
export type PreviewReport = { quote: PayoffQuote | null; summary: PayoffSummary | null; status: PreviewStatus };

export type GlassModel = {
  step: GlassStep;
  side: Side | undefined;
  /** Who sets the rate, as the copy names it mid-sentence (labels.rateOwnerFrom). */
  rateOwner: string;
  /** The rate's full venue for labels (labels.rateVenueFrom): "Aave V3", "Morpho Blue"; null with no description. */
  rateVenue: string | null;
  /** Lower-bulb scale: floor (lo) → neck (hi), rate WAD, increasing upward. */
  domain: { loWad: bigint; hiWad: bigint; floorIsRateFloor: boolean };
  todayWad: bigint | undefined;
  fixedWad: bigint | undefined;
  breakEvens: { up?: bigint; down?: bigint };
  /**
   * The display what-if (§10.3), on the Amount step only: targetWad ?? todayTarget(…), inside sliderRange (§3.8).
   * Null on every other step: review, opening and locked show no what-if line or label.
   */
  targetWad: bigint | null;
  term: { days: number; fraction: number; endsText: string; offeredDays: number[] } | undefined;
  zones: { up: number; down: number; feeGap: boolean; tappable: boolean } | null;
  labels: GlassLabel[];
  rows: OutcomeRow[] | null;
  worked: WorkedExampleModel | null;
  /** The what-if's result at `targetWad` (Amount, once quoted); null otherwise. */
  whatIf: WhatIfResult | null;
  seal: "none" | "sealed" | "open";
  lock: GlassLock | null;
  /** "USDC · AAVE V3 · 30 DAYS · $100". */
  meta: string;
  chip: GlassChip;
  /** The card's plain sentence for this step. */
  caption: string | null;
};

export type GlassInput = {
  step: GlassStep;
  side?: Side;
  symbol?: string;
  /** Who sets the rate, as the copy names it mid-sentence (labels.rateOwnerFrom). */
  rateOwner: string;
  /** The rate's full venue for labels (labels.rateVenueFrom): "Aave V3", "Morpho Blue"; null with no description. */
  rateVenue: string | null;
  /** labels.chainDisplayName: "Ethereum Mainnet". */
  chainName: string;
  todayWad?: bigint;
  /** The PreviewSources' reports (summary and status). */
  preview: { up?: PreviewReport; down?: PreviewReport };
  /** The chosen side's preview quote, steps 2 and 3. */
  previewQuote: PayoffQuote | null;
  /** TradeOrder's quote, from the amount step on. */
  quote: PayoffQuote | null;
  decimals?: number;
  termSec?: number;
  offeredTermSec: number[];
  endsAtSec?: number;
  /** The what-if the user set (the flow's, committed); null until they move it, and the default shows. */
  targetWad: bigint | null;
  status: GlassChip | null;
  lock: GlassLock | null;
  quoteAgeText?: string;
  /**
   * The most the buy may pull (TradeOrder's maxTotalIn: what it takes plus the margin for a price move before it
   * lands), on review and while opening: the review glass's "most you can lose" names this ceiling, the same figure
   * as the acknowledgement (build r2). Null elsewhere, or while unquoted.
   */
  maxTotalIn?: bigint | null;
  /** For the display-target fallback (§3.8: break-even when priced, today when unavailable or oracle-invalid). */
  rateFloorWad: bigint | null;
};

/** Tx hashes whose lock has already played (TradeFlow owns it; §6.2). A React ref fits. */
export type PlayedLocks = { current: Set<string> };

/** What TradeOrder reports up through `onGlass` (§6.2). */
export type OrderGlass = Pick<GlassInput, "quote" | "decimals" | "status" | "lock" | "quoteAgeText" | "maxTotalIn">;

/** Every field of a quote, so a field added to PayoffQuote fails to compile here until it is compared. */
const QUOTE_FIELDS: { readonly [K in keyof PayoffQuote]-?: true } = {
  side: true,
  notional: true,
  termSec: true,
  fixedLegWad: true,
  protocolFeeRateWad: true,
  buyerCollateral: true,
  bounty: true,
  protocolFee: true,
  totalIn: true,
  poolBacking: true,
  liqIncentiveWad: true,
  rateFloorWad: true,
};
const QUOTE_KEYS = Object.keys(QUOTE_FIELDS) as (keyof PayoffQuote)[];

const sameQuote = (a: PayoffQuote | null, b: PayoffQuote | null) =>
  a === b || (a !== null && b !== null && QUOTE_KEYS.every(k => a[k] === b[k]));

const sameChip = (a: GlassChip | null, b: GlassChip | null) =>
  a === b || (a !== null && b !== null && a.text === b.text && a.tone === b.tone && !!a.spinner === !!b.spinner);

const sameLock = (a: GlassLock | null, b: GlassLock | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.phase === b.phase &&
    a.txHash === b.txHash &&
    a.blockNumber === b.blockNumber &&
    a.blockTimeSec === b.blockTimeSec &&
    a.txUrl === b.txUrl &&
    a.positionId === b.positionId);

/**
 * Whether two order reports show the same thing, compared field by field on primitives (a quote by its values, not
 * its identity). TradeFlow's setter keeps the previous object when this is true, so a report that changes nothing
 * never re-renders the flow, and handing a new `glass` element back down never triggers another report (§6.2).
 */
export const sameOrderGlass = (a: OrderGlass | null, b: OrderGlass): boolean =>
  a !== null &&
  sameQuote(a.quote, b.quote) &&
  a.decimals === b.decimals &&
  sameChip(a.status, b.status) &&
  sameLock(a.lock, b.lock) &&
  a.quoteAgeText === b.quoteAgeText &&
  (a.maxTotalIn ?? null) === (b.maxTotalIn ?? null);
