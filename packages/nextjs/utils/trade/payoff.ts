/**
 * Payoff of a /get-started position: what comes back for a given term-average rate, the break-even, the two
 * edges where the result stops moving, and the display rounding that keeps every figure on the buyer's
 * conservative side.
 *
 * Pure and all-bigint. Its one runtime import is utils/orderCalculations (which imports nothing), for the order
 * pipeline's tolerances, so `payoff.test.ts` runs under tsx without wagmi. Rates
 * are SIGNED WAD (1e18 = 100%; Spot markets can go negative, so 0 is a real rate and never "missing"),
 * amounts are swap-token base units, the term is in seconds, and YEAR = 31_536_000 (no leap years). Every
 * division names its rounding; plain bigint `/` truncates toward zero and is only used on non-negatives.
 *
 * What the contracts do (packages/hardhat/contracts), and how this module reads it:
 *
 * - Pricing (SwapCore.buySwap). Up = BUY_FIXED (rateType 0) pays swapRate = ownBase + utilFee + riskPremium
 *   and receives the floating rate. Down = BUY_FLOATING (rateType 1) receives ownBase and pays the floating
 *   rate plus utilFee + riskPremium. Netting Down's fees against its fixed leg (netFixedRateWad) gives one
 *   "fixed leg" per side, and the buyer's full-term result is
 *       raw = ±N·(avg − fixedLeg)·T/(YEAR·WAD)      (+ for Up, − for Down)
 *   where avg is the term average the index implies (SwapFormulas.deriveRateFromIndex). The buyer posts
 *   collateral C (SwapFormulas.calculateBuyerCollateral, off the larger-magnitude quote of the pair), a
 *   bounty C·i/WAD and the protocol fee; the pool locks backing P (calculateLPCollateral, own quote).
 * - Settlement at expiry (Utils.settleSwap, legs from Utils._calculatePayments). A buyer loss is paid out of
 *   C, capped at C; a gain is paid out of P, capped at P. Collateral ± that, plus the bounty, comes back.
 *   The protocol fee never does.
 * - Liquidation before expiry (Utils.isSwapLiquidatable on accrued legs, Utils.calculateLiquidationObligation;
 *   payouts in Utils.liquidateSwap). The buyer is liquidated once the accrued loss reaches C: the pool takes
 *   C and the liquidator the bounty, so everything put in is gone. The pool is liquidated once the accrued
 *   gain reaches P − ⌊P·i/WAD⌋: the buyer gets exactly that, plus C and the bounty back.
 *
 * Simplifications, each conservative or below a base unit:
 * 1. Constant path. The term average is treated as a constant rate path, so the accrued result grows to
 *    its full-term value and a liquidation happens iff the full-term figure reaches the trigger. Under
 *    that path the outcome is a function of the average alone: lost in full when raw ≤ −C, capped at
 *    P − ⌊P·i/WAD⌋ when raw ≥ that, raw otherwise. Real paths differ, which the UI states in its caveats:
 *    a spike can liquidate a position whose average ends fine, and a gain that only builds late can
 *    settle above the pool-liquidation payout (up to P; see `maxGainAtExpiry`).
 * 2. At exactly raw == −C the contract would settle at expiry (an accrued loss below C until the last
 *    second) and refund the bounty; this module says "liquidated". Against the buyer, on a boundary only.
 * 3. Up's compounded accrual is approximated. On Cumulative markets the BUY_FIXED fixed leg accrues on the
 *    compounded curve for liquidation checks (Utils._calculateAccruedPayments, SwapFormulas.accruedFixedLeg),
 *    and the floating index compounds too. Both meet the straight line at maturity and the loss grows
 *    monotonically under (1), so this moves WHEN a liquidation would fire, not whether. (The one exception,
 *    a fee-driven loss that peaks fractionally before maturity, is ~1e-3 of the spread: ignored.)
 * 4. Rounding. The contract truncates each leg's magnitude separately (SwapFormulas.calculateSwapPayment,
 *    Down's fee slice floored on its own) and floors the protocol fee; this module floors the one net leg
 *    toward −∞. The contract's settled figure is between 1 base unit below and 3 above this one (pinned by
 *    the per-leg fuzz in payoff.test.ts), far under the cent the UI shows. Trigger tests are exact integer
 *    comparisons, and the break-even pays exactly 0.
 * 5. "Most you can make" is the pool-liquidation payout P − ⌊P·i/WAD⌋ − fee (founder question 3), not the
 *    settlement cap P − fee that OrderWidget shows as Max profit; that one is exposed as `maxGainAtExpiry`.
 *    A protocol fee can exceed that payout (a high fee on a low-rate or high-leverage market), and then no
 *    average profits: `canProfit` is false and `bestCaseGain` is the (negative) capped result.
 */
import type { SwapOrder } from "~~/hooks/useSwapOrder";
import { DEFAULT_TOTAL_IN_SLIPPAGE_BPS, REFINE_TOLERANCE_RECIPROCAL } from "~~/utils/orderCalculations";
import type { MarketData } from "~~/utils/swapMarkets";

/** SwapFormulas.SECONDS_IN_YEAR. */
export const YEAR = 31_536_000n;
export const WAD = 10n ** 18n;
/** One percentage point (1%) in WAD. */
export const POINT_WAD = 10n ** 16n;
/** Display resolution for rates: 0.01% in WAD. */
export const RATE_DISPLAY_STEP_WAD = 10n ** 14n;
/** Share of the marks' span added on each side of the chart's x-axis. */
export const CHART_PADDING_PCT = 15n;
const BPS = 10_000n;
const BPS_WAD = 10n ** 14n;
/** raw = numerator / SPREAD_DENOMINATOR, with numerator = N·spread·T. */
const SPREAD_DENOMINATOR = YEAR * WAD;

/** market.rateType: 0 = Up (BUY_FIXED, gains when the average rises), 1 = Down (BUY_FLOATING). */
export type Side = 0 | 1;
export type Rounding = "floor" | "ceil";
export type PayoffOutcome = "liquidated" | "settled" | "maxGain";
/** Which side profits at an average: above Up's break-even, below Down's, or neither ("fees"). */
export type Zone = "up" | "fees" | "down";

export interface PayoffQuote {
  side: Side;
  /** Notional, base units. */
  notional: bigint;
  termSec: bigint;
  /** Up: swapRate (own base + util fee + risk premium). Down: own base − (util fee + risk premium). */
  fixedLegWad: bigint;
  /** Admin.PROTOCOL_FEE_RATE: a yearly rate on notional. */
  protocolFeeRateWad: bigint;
  /** C: buyer collateral, the most a settlement can take. */
  buyerCollateral: bigint;
  /** Prefunded liquidation bounty, returned unless liquidated. */
  bounty: bigint;
  /** Protocol fee, charged at entry and never returned. */
  protocolFee: bigint;
  /** Everything pulled from the wallet: C + bounty + protocol fee (totalBuyerRequired). */
  totalIn: bigint;
  /** P: the pool's backing, the most a settlement can pay. */
  poolBacking: bigint;
  /** market.liquidationIncentive (WAD). */
  liqIncentiveWad: bigint;
  /** Lowest average the reference can produce: 0n on a Cumulative (index) market, null when rates are signed. */
  rateFloorWad: bigint | null;
}

export interface PayoffSummary {
  /**
   * Average at which the result is zero: Up fixedLeg + protocol fee rate, Down fixedLeg − it. When `canProfit`
   * is false it lies beyond the gain edge, where the result is capped below zero, so it is never reached.
   */
  breakEvenWad: bigint;
  /** Everything put in (totalIn). */
  maxLoss: bigint;
  /**
   * max(0, P − ⌊P·i/WAD⌋ − fee): the pool-liquidation payout net of the fee. Clamped, so 0 can mean "even the
   * cap loses" (a fee above the cap); read `canProfit` / `bestCaseGain` before showing it as a gain.
   */
  maxGain: bigint;
  /** max(0, P − fee): the settlement cap net of the fee, = useSwapOrder's maxProfit. */
  maxGainAtExpiry: bigint;
  /** The last average (on the WAD grid) at which everything is lost: below it for Up, above it for Down. */
  lossEdgeWad: bigint;
  /** The first average at which the gain is capped: above it for Up, below it for Down. */
  gainEdgeWad: bigint;
  /** False iff a floor is set and Down's gain edge sits below it, so the cap cannot be reached. */
  maxGainReachable: boolean;
  /**
   * The best result any average can give: the capped result P − ⌊P·i/WAD⌋ − fee when the cap is reachable
   * (unclamped), else the result at the floor. Signed: negative when no average profits (a protocol fee above
   * the cap, or a Down break-even below the floor), which a caller must not render as a gain.
   */
  bestCaseGain: bigint;
  /**
   * bestCaseGain > 0: some average profits. When false the position can only lose, so "Profits if it averages
   * above X%" and "Most you can make" do not apply; the host says so instead.
   */
  canProfit: boolean;
  /** Change in the result, base units, per percentage point of average (between the edges). */
  unitsPerPoint: bigint;
}

export interface PayoffAtAverage {
  /** Result net of everything put in: gain positive, loss negative. */
  pnl: bigint;
  /** What returns to the wallet: totalIn + pnl (0 when liquidated). */
  getBack: bigint;
  outcome: PayoffOutcome;
  /** pnl / totalIn in basis points, rounded toward −∞ (a gain down, a loss up). */
  returnBps: bigint;
}

export interface PayoffPoint {
  rateWad: bigint;
  pnl: bigint;
}

/** Floor division (toward −∞) for a positive divisor. */
const floorDiv = (a: bigint, b: bigint): bigint => {
  const q = a / b;
  return a % b !== 0n && a < 0n ? q - 1n : q;
};
/** Ceiling division (toward +∞) for a positive divisor. */
const ceilDiv = (a: bigint, b: bigint): bigint => -floorDiv(-a, b);
const roundTo = (value: bigint, step: bigint, dir: Rounding): bigint =>
  (dir === "ceil" ? ceilDiv(value, step) : floorDiv(value, step)) * step;
const minOf = (xs: bigint[]): bigint => xs.reduce((a, b) => (b < a ? b : a));
const maxOf = (xs: bigint[]): bigint => xs.reduce((a, b) => (b > a ? b : a));

/** The pool-liquidation payout P − ⌊P·i/WAD⌋ (Utils.isSwapLiquidatable's trigger, liquidateSwap's payout). */
const gainCap = (q: PayoffQuote): bigint => q.poolBacking - (q.poolBacking * q.liqIncentiveWad) / WAD;

const requireQuotable = (q: PayoffQuote) => {
  if (q.notional <= 0n || q.termSec <= 0n) {
    throw new RangeError("payoff: notional and termSec must be positive; build quotes with toPayoffQuote");
  }
};

/** Break-even average for a side: the fee rate is on notional, so it adds to Up's fixed leg and comes off Down's. */
export const breakEvenFor = (side: Side, fixedLegWad: bigint, protocolFeeRateWad: bigint): bigint =>
  side === 0 ? fixedLegWad + protocolFeeRateWad : fixedLegWad - protocolFeeRateWad;

/** The result if the reference averages `avgWad` over the whole term (constant path; see the module header). */
export const payoffAtAverage = (q: PayoffQuote, avgWad: bigint): PayoffAtAverage => {
  const spread = q.side === 0 ? avgWad - q.fixedLegWad : q.fixedLegWad - avgWad;
  const numerator = q.notional * spread * q.termSec;
  const cap = gainCap(q);
  let outcome: PayoffOutcome;
  let pnl: bigint;
  if (numerator <= -(q.buyerCollateral * SPREAD_DENOMINATOR)) {
    outcome = "liquidated";
    pnl = -q.totalIn;
  } else if (numerator >= cap * SPREAD_DENOMINATOR) {
    outcome = "maxGain";
    pnl = cap - q.protocolFee;
  } else {
    outcome = "settled";
    pnl = floorDiv(numerator, SPREAD_DENOMINATOR) - q.protocolFee;
  }
  return {
    pnl,
    getBack: q.totalIn + pnl,
    outcome,
    returnBps: q.totalIn > 0n ? floorDiv(pnl * BPS, q.totalIn) : 0n,
  };
};

/**
 * Break-even, edges and bounds. The edges are the exact boundaries `payoffAtAverage` uses on the WAD grid:
 * fixedLeg ∓ ⌈C·YEAR·WAD/(N·T)⌉ and fixedLeg ± ⌈(P − ⌊P·i/WAD⌋)·YEAR·WAD/(N·T)⌉ (top sign Up), so the loss
 * edge itself is "liquidated", one wei inside is "settled" (a step of exactly the bounty), and the gain edge
 * itself is "maxGain".
 */
export const summarize = (q: PayoffQuote): PayoffSummary => {
  requireQuotable(q);
  const direction = q.side === 0 ? 1n : -1n;
  const nt = q.notional * q.termSec;
  const cap = gainCap(q);
  const lossEdgeWad = q.fixedLegWad - direction * ceilDiv(q.buyerCollateral * SPREAD_DENOMINATOR, nt);
  const gainEdgeWad = q.fixedLegWad + direction * ceilDiv(cap * SPREAD_DENOMINATOR, nt);
  const atCap = cap - q.protocolFee;
  const maxGainReachable = q.rateFloorWad === null || q.side === 0 || gainEdgeWad >= q.rateFloorWad;
  // The result is monotone in the average and capped, so the best case is at the cap or, when the floor cuts
  // Down off before it, at the floor.
  const bestCaseGain = maxGainReachable || q.rateFloorWad === null ? atCap : payoffAtAverage(q, q.rateFloorWad).pnl;
  return {
    breakEvenWad: breakEvenFor(q.side, q.fixedLegWad, q.protocolFeeRateWad),
    maxLoss: q.totalIn,
    maxGain: atCap > 0n ? atCap : 0n,
    maxGainAtExpiry: q.poolBacking > q.protocolFee ? q.poolBacking - q.protocolFee : 0n,
    lossEdgeWad,
    gainEdgeWad,
    maxGainReachable,
    bestCaseGain,
    canProfit: bestCaseGain > 0n,
    unitsPerPoint: (q.notional * POINT_WAD * q.termSec) / SPREAD_DENOMINATOR,
  };
};

/**
 * Which side profits at `avgWad`. On a break-even itself the result is zero, so equality is "fees". With
 * inverted break-evens (Down's above Up's, which positive fees rule out) an average between them reads "up".
 */
export const zoneAt = (avgWad: bigint, upBreakEvenWad: bigint, downBreakEvenWad: bigint): Zone =>
  avgWad > upBreakEvenWad ? "up" : avgWad < downBreakEvenWad ? "down" : "fees";

/**
 * The payoff as a polyline over [minWad, maxWad], ascending by rate: both ends, the break-even and the gain edge
 * when in range, and the loss edge as a vertical step of exactly the bounty (liquidated ↔ settled). The result
 * is linear between consecutive points of different rates; the only two points sharing a rate are that step.
 * On a range end the edge keeps only the side of the step inside the range, so an end never doubles back:
 * a range that ends where everything is lost stays flat, one that starts there steps once.
 */
export const payoffCurve = (q: PayoffQuote, minWad: bigint, maxWad: bigint): PayoffPoint[] => {
  const lo = minWad <= maxWad ? minWad : maxWad;
  const hi = minWad <= maxWad ? maxWad : minWad;
  const s = summarize(q);
  const edge = s.lossEdgeWad;
  // The edge itself is liquidated; the other side of the step is the settled limit (raw → −C, bounty back).
  const liquidated = { rateWad: edge, pnl: -q.totalIn };
  const settled = { rateWad: edge, pnl: -(q.buyerCollateral + q.protocolFee) };
  // Up loses everything at or below the edge, Down at or above it.
  const [below, above] = q.side === 0 ? [liquidated, settled] : [settled, liquidated];
  const kinks: PayoffPoint[] = [
    { rateWad: s.breakEvenWad, pnl: payoffAtAverage(q, s.breakEvenWad).pnl },
    { rateWad: s.gainEdgeWad, pnl: payoffAtAverage(q, s.gainEdgeWad).pnl },
  ].filter(p => p.rateWad >= lo && p.rateWad <= hi);
  // Each side of the step only where the range extends to that side of the edge.
  if (lo < edge && edge <= hi) kinks.push(below);
  if (lo <= edge && edge < hi) kinks.push(above);
  // Array.prototype.sort is stable and `below` goes in before `above`, so the step keeps its order.
  kinks.sort((a, b) => (a.rateWad < b.rateWad ? -1 : a.rateWad > b.rateWad ? 1 : 0));
  const points = [
    { rateWad: lo, pnl: payoffAtAverage(q, lo).pnl },
    ...kinks,
    { rateWad: hi, pnl: payoffAtAverage(q, hi).pnl },
  ];
  return points.filter((p, i) => i === 0 || p.rateWad !== points[i - 1].rateWad || p.pnl !== points[i - 1].pnl);
};

/**
 * The chart's x-range: both edges, the break-even and today's rate (when known), each clamped up to the floor,
 * padded by 15% of their span on each side, snapped outward to 0.01% and never below the floor.
 */
export const chartDomain = (
  s: PayoffSummary,
  todayWad?: bigint | null,
  floorWad?: bigint | null,
): { minWad: bigint; maxWad: bigint } => {
  const floor = floorWad ?? null;
  const marks = [s.lossEdgeWad, s.gainEdgeWad, s.breakEvenWad];
  if (todayWad !== undefined && todayWad !== null) marks.push(todayWad);
  const clamped = floor === null ? marks : marks.map(m => (m < floor ? floor : m));
  const lo = minOf(clamped);
  const hi = maxOf(clamped);
  const span = hi - lo;
  const pad = span > 0n ? (span * CHART_PADDING_PCT) / 100n : POINT_WAD;
  let minWad = roundTo(lo - pad, RATE_DISPLAY_STEP_WAD, "floor");
  if (floor !== null && minWad < floor) minWad = floor;
  const maxWad = roundTo(hi + pad, RATE_DISPLAY_STEP_WAD, "ceil");
  return { minWad, maxWad: maxWad > minWad ? maxWad : minWad + POINT_WAD };
};

/** A rate rounded to 0.01% in the given direction (toward −∞ or +∞, sign-correct). */
export const roundRateForDisplay = (wad: bigint, dir: Rounding): bigint => roundTo(wad, RATE_DISPLAY_STEP_WAD, dir);

/**
 * A threshold the buyer must clear (break-even, either edge), rounded away from them: up for Up, down for
 * Down. Rounded this way, every threshold makes the trade look harder, never easier: the break-even and the
 * gain edge further off, the zone where everything is lost wider.
 */
export const thresholdForDisplay = (side: Side, wad: bigint): bigint =>
  roundRateForDisplay(wad, side === 0 ? "ceil" : "floor");

/**
 * Today's rate for one side, rounded against the buyer: down for Up, up for Down. It never reads closer to the
 * side's profit zone than it is, and a scenario evaluated at it is never better than one at today's exact rate.
 */
export const todayForDisplay = (side: Side, wad: bigint): bigint =>
  roundRateForDisplay(wad, side === 0 ? "floor" : "ceil");

/** A return in basis points as a whole percent, rounded toward −∞ (a gain down, a loss up): −1,701 bps → −18. */
export const wholePctForDisplay = (bps: bigint): bigint => floorDiv(bps, 100n);

/** Base units rounded to `dp` decimals of the token (whole base units when the token has no more). */
export const roundAmount = (amount: bigint, decimals: number, dir: Rounding, dp = 2): bigint => {
  const step = decimals > dp ? 10n ** BigInt(decimals - dp) : 1n;
  return roundTo(amount, step, dir);
};

/** A signed result for display: rounded toward −∞, so a gain rounds down and a loss rounds up. */
export const pnlForDisplay = (pnl: bigint, decimals: number): bigint => roundAmount(pnl, decimals, "floor");

const groupThousands = (digits: string): string => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/**
 * Base units as "1,204.33", rounded in `dir` first. `signed` prefixes "+" to a positive figure; a negative one
 * always reads "−" (U+2212), as elsewhere in the app.
 */
export const formatAmount = (
  amount: bigint,
  decimals: number,
  dir: Rounding,
  { dp = 2, signed = false }: { dp?: number; signed?: boolean } = {},
): string => {
  const rounded = roundAmount(amount, decimals, dir, dp);
  const abs = rounded < 0n ? -rounded : rounded;
  const scale = 10n ** BigInt(decimals);
  const whole = groupThousands((abs / scale).toString());
  const fracDigits = (abs % scale).toString().padStart(decimals, "0").padEnd(dp, "0").slice(0, dp);
  const sign = rounded < 0n ? "−" : signed && rounded > 0n ? "+" : "";
  return `${sign}${whole}${dp > 0 ? `.${fracDigits}` : ""}`;
};

/** A WAD rate as "5.31%", rounded to 0.01% in `dir` first; negatives read "−". */
export const formatRatePct = (wad: bigint, dir: Rounding): string => {
  const steps = roundRateForDisplay(wad, dir) / RATE_DISPLAY_STEP_WAD;
  const abs = steps < 0n ? -steps : steps;
  return `${steps < 0n ? "−" : ""}${abs / 100n}.${(abs % 100n).toString().padStart(2, "0")}%`;
};

/**
 * useSwapOrder's maxTotalInArg for a quoted total at its default allowance (DEFAULT_TOTAL_IN_SLIPPAGE_BPS, which
 * /get-started never edits): total × (WAD + 50 bps) / WAD, floored like the hook.
 */
export const withTotalInAllowance = (total: bigint): bigint =>
  (total * (WAD + DEFAULT_TOTAL_IN_SLIPPAGE_BPS * BPS_WAD)) / WAD;

/**
 * The largest spend (base units, floored to cents) the balance covers once the buy is quoted. The hook's solve may
 * land up to target / REFINE_TOLERANCE_RECIPROCAL above the typed total, and the balance check is against
 * maxTotalInArg, DEFAULT_TOTAL_IN_SLIPPAGE_BPS above that, so with today's 10_000 and 50 the cap is
 * balance / (1.0001 × 1.005), exactly balance × 10_000 × 10_000 / (10_050 × 10_001). Then floored to cents, so the
 * chip never rounds up. Both constants are the hook's own (utils/orderCalculations), so the two cannot drift.
 */
export const maxSpendFromBalance = (balance: bigint, decimals: number): bigint => {
  if (balance <= 0n) return 0n;
  const cap =
    (balance * BPS * REFINE_TOLERANCE_RECIPROCAL) /
    ((BPS + DEFAULT_TOTAL_IN_SLIPPAGE_BPS) * (REFINE_TOLERANCE_RECIPROCAL + 1n));
  return roundAmount(cap, decimals, "floor");
};

/** SwapFormulas.MIN_RATE: the floor effectiveRate puts under |base rate|. */
const MIN_RATE_WAD = 10n ** 14n;
const absWad = (x: bigint): bigint => (x < 0n ? -x : x);
/** SwapFormulas.effectiveRate: |rate| floored at MIN_RATE. */
const effectiveRateWad = (rate: bigint): bigint => (absWad(rate) < MIN_RATE_WAD ? MIN_RATE_WAD : absWad(rate));

/** The reads a side's step 2 preview is priced from: useSideQuote's, at its size (1% of available liquidity). */
export interface PreviewInput {
  side: Side;
  /** The preview's notional, base units. */
  notional: bigint;
  termSec: bigint;
  /** This market's own base-rate quote (Views.getBaseRate). Signed. */
  ownBaseWad: bigint;
  /** The twin market's quote; null when the market has no twin. Signed. */
  twinBaseWad: bigint | null;
  /** Utilisation fee at `notional` (Views.previewUtilizationFee). */
  utilFeeWad: bigint;
  riskPremiumWad: bigint;
  /** Admin.PROTOCOL_FEE_RATE: a yearly rate on notional. */
  protocolFeeRateWad: bigint;
  /** market.leverageMultiplier (WAD). */
  leverageWad: bigint;
  /** market.liquidationIncentive (WAD). */
  liqIncentiveWad: bigint;
  rateFloorWad: bigint | null;
}

/**
 * The position SwapCore.buySwap would open for `notional` at these reads, as a PayoffQuote, so step 2 can state
 * its preview with the same maths as the review (net of the protocol fee, over everything put in, capped at
 * both ends). Sized like the contract: buyer collateral off the larger-magnitude base of the pair plus the pool
 * fee (SwapFormulas.calculateBuyerCollateral, double ceil), the bounty ⌊C·i⌋, the protocol fee ⌊N·rate·T/YEAR⌋,
 * and the pool backing off this market's own base (calculateLPCollateral). A preview only: a buy is always
 * priced by useSwapOrder. Null for a non-positive notional, term or leverage.
 */
export const previewQuote = (p: PreviewInput): PayoffQuote | null => {
  if (p.notional <= 0n || p.termSec <= 0n || p.leverageWad <= 0n) return null;
  const collateralBase =
    p.twinBaseWad !== null && absWad(p.twinBaseWad) > absWad(p.ownBaseWad) ? p.twinBaseWad : p.ownBaseWad;
  const poolFee = p.utilFeeWad + p.riskPremiumWad;
  const sized = (rateWad: bigint) => ceilDiv(p.notional * ceilDiv(rateWad * p.termSec, YEAR), p.leverageWad);
  const buyerCollateral = sized(effectiveRateWad(collateralBase) + poolFee);
  const bounty = (buyerCollateral * p.liqIncentiveWad) / WAD;
  const protocolFee = (p.notional * p.protocolFeeRateWad * p.termSec) / SPREAD_DENOMINATOR;
  return {
    side: p.side,
    notional: p.notional,
    termSec: p.termSec,
    fixedLegWad: p.side === 0 ? p.ownBaseWad + poolFee : p.ownBaseWad - poolFee,
    protocolFeeRateWad: p.protocolFeeRateWad,
    buyerCollateral,
    bounty,
    protocolFee,
    totalIn: buyerCollateral + bounty + protocolFee,
    poolBacking: sized(effectiveRateWad(p.ownBaseWad)),
    liqIncentiveWad: p.liqIncentiveWad,
    rateFloorWad: p.rateFloorWad,
  };
};

/** The fields `toPayoffQuote` reads from useSwapOrder's return, declared structurally (no runtime import). */
export interface PayoffOrderInput {
  quoteIsFresh: boolean;
  notionalPending: boolean;
  notionalSolveSettling: boolean;
  totalRequiredSettling: boolean;
  oracleInvalid: boolean;
  notionalForCalc: bigint;
  requiredCollateralBN: bigint | null;
  liquidationBounty: bigint;
  protocolFeeAmount: bigint | null;
  totalBuyerRequired: bigint | null;
  lpCollateralRequired: bigint | null;
  liveSwapRateWad?: bigint;
  ownBaseRateValue?: bigint;
  utilFee?: bigint;
  riskPremiumWad: bigint;
  riskPremiumLoading: boolean;
  protocolFeeRateWad?: bigint;
}

/** The market fields `toPayoffQuote` reads (a subset of MarketData). */
export interface PayoffMarketInput {
  rateType: number;
  swapTerm: bigint;
  liquidationIncentive: bigint;
}

type Satisfies<T extends U, U> = T;
/** Compile-time only: fails type-checking if the hook's return or MarketData stops fitting the inputs above. */
export type PayoffInputsFitHook = [Satisfies<SwapOrder, PayoffOrderInput>, Satisfies<MarketData, PayoffMarketInput>];

/**
 * A payoff quote from the live order, or null until it is complete: fresh, nothing settling, the oracle valid
 * and every input read. A 0n rate is a real reading (rates are signed), never "missing". `rateFloorWad` is 0n
 * on a Cumulative market and null where rates can go negative. A failed total-mode solve (`solveFailed`) still
 * quotes the closest position the hook settled on; showing that fault is the host's job.
 */
export const toPayoffQuote = (
  order: PayoffOrderInput,
  market: PayoffMarketInput,
  rateFloorWad: bigint | null,
): PayoffQuote | null => {
  if (market.rateType !== 0 && market.rateType !== 1) return null;
  const side: Side = market.rateType;
  if (
    !order.quoteIsFresh ||
    order.notionalPending ||
    order.notionalSolveSettling ||
    order.totalRequiredSettling ||
    order.oracleInvalid ||
    order.riskPremiumLoading ||
    order.utilFee === undefined ||
    order.protocolFeeRateWad === undefined ||
    order.protocolFeeAmount === null ||
    order.requiredCollateralBN === null ||
    order.totalBuyerRequired === null ||
    order.lpCollateralRequired === null ||
    order.notionalForCalc <= 0n ||
    order.requiredCollateralBN <= 0n ||
    market.swapTerm <= 0n
  ) {
    return null;
  }
  let fixedLegWad: bigint;
  if (side === 0) {
    if (order.liveSwapRateWad === undefined) return null;
    fixedLegWad = order.liveSwapRateWad;
  } else {
    if (order.ownBaseRateValue === undefined) return null;
    // netFixedRateWad(ownBase, utilFee + riskPremium), inlined to keep this module free of runtime imports.
    fixedLegWad = order.ownBaseRateValue - (order.utilFee + order.riskPremiumWad);
  }
  return {
    side,
    notional: order.notionalForCalc,
    termSec: market.swapTerm,
    fixedLegWad,
    protocolFeeRateWad: order.protocolFeeRateWad,
    buyerCollateral: order.requiredCollateralBN,
    bounty: order.liquidationBounty,
    protocolFee: order.protocolFeeAmount,
    totalIn: order.totalBuyerRequired,
    poolBacking: order.lpCollateralRequired,
    liqIncentiveWad: market.liquidationIncentive,
    rateFloorWad,
  };
};

/**
 * A filled position, as its SwapCreated log recorded it: what the contract actually locked, which can differ from
 * the quote the buyer confirmed by anything the price protection allowed (rateBound, maxMarkup, maxTotalIn).
 */
export interface SwapFill {
  side: Side;
  notional: bigint;
  termSec: bigint;
  /** Up's all-in fixed rate (base + util fee + risk premium); 0 on Down, whose fees ride the floating leg. */
  swapRateWad: bigint;
  baseRateWad: bigint;
  utilFeeWad: bigint;
  riskPremiumWad: bigint;
  buyerCollateral: bigint;
  /** P: the pool's backing (`poolCollateralBacking`). */
  poolBacking: bigint;
  protocolFee: bigint;
  bounty: bigint;
}

const isBig = (v: unknown): v is bigint => typeof v === "bigint";
const isWhole = (v: unknown): v is number | bigint =>
  isBig(v) || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0);

/** The SwapCreated args as viem decodes them (uint32 and uint8 as numbers), or undefined if any field is missing. */
export const swapFillFromLog = (args: Record<string, unknown> | undefined): SwapFill | undefined => {
  if (!args) return undefined;
  const { rateType, swapTerm, notionalAmount, swapRate, baseRate, utilFee, riskPremium } = args;
  const { buyerCollateral, poolCollateralBacking, protocolFee, liquidationBounty } = args;
  if (!isWhole(rateType) || !isWhole(swapTerm)) return undefined;
  const side = Number(rateType);
  if (side !== 0 && side !== 1) return undefined;
  if (
    !isBig(notionalAmount) ||
    !isBig(swapRate) ||
    !isBig(baseRate) ||
    !isBig(utilFee) ||
    !isBig(riskPremium) ||
    !isBig(buyerCollateral) ||
    !isBig(poolCollateralBacking) ||
    !isBig(protocolFee) ||
    !isBig(liquidationBounty)
  ) {
    return undefined;
  }
  return {
    side,
    notional: notionalAmount,
    termSec: BigInt(swapTerm),
    swapRateWad: swapRate,
    baseRateWad: baseRate,
    utilFeeWad: utilFee,
    riskPremiumWad: riskPremium,
    buyerCollateral,
    poolBacking: poolCollateralBacking,
    protocolFee,
    bounty: liquidationBounty,
  };
};

/**
 * The confirmed quote with the fill's figures in place of the quoted ones: the fixed leg (Up's swapRate, Down's
 * baseRate net of util fee and risk premium, as toPayoffQuote nets them), notional, term, collateral, bounty,
 * protocol fee and the pool's backing. The protocol fee rate, liquidation incentive and floor are market settings,
 * kept from the quote. Null when the fill is for the other side or cannot be quoted, so the caller keeps the quote.
 */
export const filledQuote = (q: PayoffQuote, fill: SwapFill): PayoffQuote | null => {
  if (fill.side !== q.side || fill.notional <= 0n || fill.termSec <= 0n) return null;
  return {
    ...q,
    notional: fill.notional,
    termSec: fill.termSec,
    fixedLegWad: fill.side === 0 ? fill.swapRateWad : fill.baseRateWad - (fill.utilFeeWad + fill.riskPremiumWad),
    buyerCollateral: fill.buyerCollateral,
    bounty: fill.bounty,
    protocolFee: fill.protocolFee,
    totalIn: fill.buyerCollateral + fill.bounty + fill.protocolFee,
    poolBacking: fill.poolBacking,
  };
};
