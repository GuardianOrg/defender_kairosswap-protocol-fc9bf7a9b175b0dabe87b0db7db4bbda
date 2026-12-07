/**
 * Run: pnpm test:trade
 *
 * Every fixture is sized here from the contract formulas, independently of payoff.ts: buyer collateral and LP
 * backing as SwapFormulas.calculateBuyerCollateral / calculateLPCollateral (double ceil, collateral off the
 * larger-magnitude quote of the pair), bounty and protocol fee as SwapCore.buySwap. The headline figures are
 * pinned as exact base-unit literals and each is re-derived a second way, in floating point, below.
 */
import {
  type PayoffOrderInput,
  type PayoffQuote,
  type Side,
  chartDomain,
  filledQuote,
  formatAmount,
  formatRatePct,
  maxSpendFromBalance,
  payoffAtAverage,
  payoffCurve,
  pnlForDisplay,
  previewQuote,
  roundAmount,
  roundRateForDisplay,
  summarize,
  swapFillFromLog,
  thresholdForDisplay,
  toPayoffQuote,
  todayForDisplay,
  wholePctForDisplay,
  withTotalInAllowance,
  zoneAt,
} from "./payoff";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_TOTAL_IN_SLIPPAGE_BPS, REFINE_TOLERANCE_RECIPROCAL } from "~~/utils/orderCalculations";

let failures = 0;
const check = (name: string, ok: boolean, detail: string) => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
};
const eq = (name: string, got: unknown, want: unknown) =>
  check(name, got === want, `got ${String(got)}, want ${String(want)}`);
const near = (name: string, got: number, want: number, tol: number) =>
  check(name, Math.abs(got - want) <= tol, `got ${got}, want ${want} ±${tol}`);
const truthy = (name: string, ok: boolean) => check(name, ok, String(ok));

// ---------- Contract mirror (independent of payoff.ts) ----------

const W = 10n ** 18n;
const Y = 31_536_000n;
const DAY = 86_400n;
/** A percentage with up to two decimals as WAD: pct(5.31) = 0.0531e18. */
const pct = (p: number) => BigInt(Math.round(p * 100)) * 10n ** 14n;
const abs = (x: bigint) => (x < 0n ? -x : x);
const ceilU = (a: bigint, b: bigint) => (a + b - 1n) / b;
/** SwapFormulas.effectiveRate: |rate| floored at MIN_RATE (0.01%). */
const effRate = (r: bigint) => (abs(r) < 10n ** 14n ? 10n ** 14n : abs(r));
/** WAD → percent, for the float cross-checks. */
const toPct = (wad: bigint) => Number(wad) / 1e16;
const usdc = (units: bigint) => Number(units) / 1e6;

interface Mkt {
  side: Side;
  ownBase: bigint;
  twinBase: bigint;
  utilFee: bigint;
  premium: bigint;
  pfRate: bigint;
  termSec: bigint;
  leverage: bigint;
  incentive: bigint;
  floor: bigint | null;
}

const quoteFor = (m: Mkt, notional: bigint): PayoffQuote => {
  const collateralBase = abs(m.twinBase) > abs(m.ownBase) ? m.twinBase : m.ownBase; // SwapCore.buySwap
  const collateralRate = effRate(collateralBase) + m.utilFee + m.premium;
  const buyerCollateral = ceilU(notional * ceilU(collateralRate * m.termSec, Y), m.leverage);
  const poolBacking = ceilU(notional * ceilU(effRate(m.ownBase) * m.termSec, Y), m.leverage);
  const bounty = (buyerCollateral * m.incentive) / W;
  const protocolFee = (notional * m.pfRate * m.termSec) / (Y * W);
  return {
    side: m.side,
    notional,
    termSec: m.termSec,
    fixedLegWad: m.side === 0 ? m.ownBase + m.utilFee + m.premium : m.ownBase - m.utilFee - m.premium,
    protocolFeeRateWad: m.pfRate,
    buyerCollateral,
    bounty,
    protocolFee,
    totalIn: buyerCollateral + bounty + protocolFee,
    poolBacking,
    liqIncentiveWad: m.incentive,
    rateFloorWad: m.floor,
  };
};

/** The largest notional whose total in is at most `target` (where a converged total-mode solve lands). */
const notionalForTotal = (m: Mkt, target: bigint): bigint => {
  let lo = 0n;
  let hi = 1n;
  while (quoteFor(m, hi).totalIn <= target) hi *= 2n;
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (quoteFor(m, mid).totalIn <= target) lo = mid;
    else hi = mid;
  }
  return lo;
};

const base: Omit<Mkt, "side"> = {
  ownBase: pct(5.0),
  twinBase: pct(4.95),
  utilFee: pct(0.31),
  premium: 0n,
  pfRate: 0n,
  termSec: 30n * DAY,
  leverage: 2n * W,
  incentive: pct(2),
  floor: 0n,
};
const HUNDRED = 100_000_000n;

// ---------- Fixture A: Up, 30 days, 2x, base 5.00% (Down 4.95%), pool fee 0.31%, 100.00 USDC in ----------

const A_UP: Mkt = { side: 0, ...base };
const nA = notionalForTotal(A_UP, HUNDRED);
const qA = quoteFor(A_UP, nA);
const sA = summarize(qA);
const termYears = 30 / 365;

eq("A: notional", nA, 44_926_947_696n);
eq("A: collateral", qA.buyerCollateral, 98_039_216n);
eq("A: bounty", qA.bounty, 1_960_784n);
eq("A: pool backing", qA.poolBacking, 92_315_646n);
eq("A: total in is exactly 100.00", qA.totalIn, HUNDRED);
// Second method: the same sizing in floating point.
const nAf = 100 / ((0.0531 * termYears) / 2) / 1.02;
near("A float: notional for 100.00 in", usdc(nA), nAf, 1e-3);
near("A float: collateral", usdc(qA.buyerCollateral), (usdc(nA) * 0.0531 * termYears) / 2, 2e-6);
near("A float: bounty", usdc(qA.bounty), (usdc(nA) * 0.0531 * termYears * 0.02) / 2, 2e-6);
near("A float: pool backing", usdc(qA.poolBacking), (usdc(nA) * 0.05 * termYears) / 2, 2e-6);
// The spec's sizing line (to the cent, nearest): notional 44,927, collateral 98.04, bounty 1.96, backing 92.32.
eq("A spec: notional 44,927", Math.round(usdc(nA)), 44_927);
eq("A spec: collateral 98.04", Math.round(usdc(qA.buyerCollateral) * 100), 9804);
eq("A spec: bounty 1.96", Math.round(usdc(qA.bounty) * 100), 196);
eq("A spec: pool backing 92.32", Math.round(usdc(qA.poolBacking) * 100), 9232);

eq("A: break-even 5.31%", sA.breakEvenWad, pct(5.31));
eq("A: break-even pays exactly 0", payoffAtAverage(qA, sA.breakEvenWad).pnl, 0n);
eq("A: max loss is everything in", sA.maxLoss, HUNDRED);
eq("A: loss edge", sA.lossEdgeWad, 26_549_999_999_899_095n);
near(
  "A float: loss edge = 5.31 − C/(N·T)",
  toPct(sA.lossEdgeWad),
  5.31 - (usdc(qA.buyerCollateral) / (usdc(nA) * termYears)) * 100,
  1e-9,
);
near("A float: loss edge ≈ 5.31 × (1 − 1/2)", toPct(sA.lossEdgeWad), 2.655, 1e-6);
eq("A: gain edge", sA.gainEdgeWad, 77_600_000_262_233_113n);
near(
  "A float: gain edge = 5.31 + 0.98·P/(N·T)",
  toPct(sA.gainEdgeWad),
  5.31 + ((usdc(qA.poolBacking) * 0.98) / (usdc(nA) * termYears)) * 100,
  // The liquidator's cut ⌊P·i⌋ is floored, so the payout sits up to a base unit (2.7e-8 points here) above 0.98 P.
  3e-8,
);
near("A float: gain edge ≈ 5.31 + 5.00/2 × 0.98", toPct(sA.gainEdgeWad), 7.76, 1e-6);
eq("A: max gain is the pool-liquidation payout", sA.maxGain, 90_469_334n);
near("A float: max gain = 0.98 P", usdc(sA.maxGain), usdc(qA.poolBacking) * 0.98, 1e-6);
// OrderWidget / useSwapOrder: maxProfit = lpCollateralRequired − protocolFeeAmount.
eq("A: maxGainAtExpiry = maxProfit", sA.maxGainAtExpiry, qA.poolBacking - qA.protocolFee);
eq("A: maxGainAtExpiry", sA.maxGainAtExpiry, 92_315_646n);
truthy("A: Up's cap is reachable over a 0 floor", sA.maxGainReachable);
eq("A: best case is the max gain", sA.bestCaseGain, sA.maxGain);
truthy("A: can profit", sA.canProfit);
eq("A: units per point", sA.unitsPerPoint, 36_926_258n);
near("A float: 0.10 point ≈ 3.69 USDC", usdc(sA.unitsPerPoint) / 10, usdc(nA) * 0.001 * termYears, 1e-6);

// Display, rounded against the buyer. The spec's "+90.47", "7.76%", "+10.71" and "92.32" are nearest-rounded.
eq("A display: break-even", formatRatePct(thresholdForDisplay(0, sA.breakEvenWad), "ceil"), "5.31%");
eq("A display: loss edge 2.655% shows 2.66%", formatRatePct(thresholdForDisplay(0, sA.lossEdgeWad), "ceil"), "2.66%");
eq(
  "A display: gain edge 7.76000003% shows 7.77%",
  formatRatePct(thresholdForDisplay(0, sA.gainEdgeWad), "ceil"),
  "7.77%",
);
eq("A display: max gain 90.469334 shows +90.46", formatAmount(sA.maxGain, 6, "floor", { signed: true }), "+90.46");
eq("A display: max at expiry 92.315646 shows 92.31", formatAmount(sA.maxGainAtExpiry, 6, "floor"), "92.31");
eq("A display: could lose 100.00", formatAmount(sA.maxLoss, 6, "ceil"), "100.00");

// Payoff at several averages (spec: 5.60/4.90/5.12% → +10.71/−15.14/−7.02).
const expectA: [number, bigint, string, bigint][] = [
  [5.6, 10_708_614n, "+10.70", 1070n],
  [4.9, -15_139_766n, "−15.14", -1514n],
  [5.12, -7_015_990n, "−7.02", -702n],
];
for (const [avg, pnl, shown, bps] of expectA) {
  const r = payoffAtAverage(qA, pct(avg));
  eq(`A at ${avg}%: pnl`, r.pnl, pnl);
  eq(`A at ${avg}%: settled`, r.outcome, "settled");
  eq(`A at ${avg}%: shown`, formatAmount(r.pnl, 6, "floor", { signed: true }), shown);
  eq(`A at ${avg}%: returnBps`, r.returnBps, bps);
  eq(`A at ${avg}%: getBack = totalIn + pnl`, r.getBack, HUNDRED + pnl);
  near(`A float at ${avg}%`, usdc(r.pnl), usdc(nA) * ((avg - 5.31) / 100) * termYears, 1e-6);
}
eq("A at 5.12%: you'd get back 92.98", formatAmount(payoffAtAverage(qA, pct(5.12)).getBack, 6, "floor"), "92.98");
// Float sweep across the linear section: the bigint result is the float one floored to a base unit.
for (let bp = 270; bp <= 770; bp += 5) {
  const avg = bp / 100;
  const r = payoffAtAverage(qA, pct(avg));
  const f = usdc(nA) * ((avg - 5.31) / 100) * termYears * 1e6;
  check(`A sweep ${avg}%`, r.outcome === "settled" && Number(r.pnl) <= f && Number(r.pnl) > f - 1, `${r.pnl} vs ${f}`);
}

// Loss edge: liquidated on the edge (everything lost), settled one wei inside with the bounty back.
const atLoss = payoffAtAverage(qA, sA.lossEdgeWad);
const insideLoss = payoffAtAverage(qA, sA.lossEdgeWad + 1n);
eq("A loss edge: liquidated", atLoss.outcome, "liquidated");
eq("A loss edge: loses everything", atLoss.pnl, -HUNDRED);
eq("A loss edge: gets back nothing", atLoss.getBack, 0n);
eq("A loss edge: returnBps −100%", atLoss.returnBps, -10_000n);
eq("A loss edge + 1 wei: settled", insideLoss.outcome, "settled");
eq("A loss edge + 1 wei: loses the collateral", insideLoss.pnl, -qA.buyerCollateral);
eq("A loss edge: the step is the bounty", insideLoss.pnl - atLoss.pnl, qA.bounty);
eq("A far below: liquidated", payoffAtAverage(qA, pct(1)).outcome, "liquidated");
eq("A at the shown 2.66%: not liquidated", payoffAtAverage(qA, pct(2.66)).outcome, "settled");

// Gain edge: capped on the edge, continuous one wei below, capped far above.
eq("A gain edge: maxGain", payoffAtAverage(qA, sA.gainEdgeWad).outcome, "maxGain");
eq("A gain edge: pnl = max gain", payoffAtAverage(qA, sA.gainEdgeWad).pnl, sA.maxGain);
eq("A gain edge − 1 wei: settled", payoffAtAverage(qA, sA.gainEdgeWad - 1n).outcome, "settled");
eq("A gain edge − 1 wei: continuous", payoffAtAverage(qA, sA.gainEdgeWad - 1n).pnl, sA.maxGain - 1n);
eq("A at 20%: capped", payoffAtAverage(qA, pct(20)).pnl, sA.maxGain);
eq("A at the shown 7.77%: capped", payoffAtAverage(qA, pct(7.77)).outcome, "maxGain");

// ---------- Down twin: same pair, own base 4.95% (collateral still off the larger 5.00%) ----------

const A_DN: Mkt = { side: 1, ...base, ownBase: pct(4.95), twinBase: pct(5.0) };
const nD = notionalForTotal(A_DN, HUNDRED);
const qD = quoteFor(A_DN, nD);
const sD = summarize(qD);
eq("Down: same notional (same collateral rate)", nD, nA);
eq("Down: collateral", qD.buyerCollateral, 98_039_216n);
eq("Down: pool backing (own 4.95%)", qD.poolBacking, 91_392_490n);
near("Down float: pool backing", usdc(qD.poolBacking), (usdc(nD) * 0.0495 * termYears) / 2, 2e-6);
eq("Down: break-even 4.64%", sD.breakEvenWad, pct(4.64));
eq("Down: break-even pays exactly 0", payoffAtAverage(qD, sD.breakEvenWad).pnl, 0n);
eq("Down: loss edge", sD.lossEdgeWad, 72_950_000_000_100_905n);
near(
  "Down float: loss edge ≈ 7.295%",
  toPct(sD.lossEdgeWad),
  4.64 + (usdc(qD.buyerCollateral) / (usdc(nD) * termYears)) * 100,
  1e-9,
);
eq("Down: gain edge", sD.gainEdgeWad, 22_144_999_648_313_818n);
near(
  "Down float: gain edge ≈ 2.2145%",
  toPct(sD.gainEdgeWad),
  4.64 - ((usdc(qD.poolBacking) * 0.98) / (usdc(nD) * termYears)) * 100,
  3e-8,
);
eq("Down: max gain", sD.maxGain, 89_564_641n);
eq("Down: best case is the max gain", sD.bestCaseGain, sD.maxGain);
truthy("Down: can profit", sD.canProfit);
eq("Down display: max gain 89.56", formatAmount(sD.maxGain, 6, "floor"), "89.56");
eq("Down display: break-even (floored)", formatRatePct(thresholdForDisplay(1, sD.breakEvenWad), "floor"), "4.64%");
eq(
  "Down display: loss edge 7.295% shows 7.29%",
  formatRatePct(thresholdForDisplay(1, sD.lossEdgeWad), "floor"),
  "7.29%",
);
eq(
  "Down display: gain edge 2.2145% shows 2.21%",
  formatRatePct(thresholdForDisplay(1, sD.gainEdgeWad), "floor"),
  "2.21%",
);
eq("Down at 5.12%: pnl", payoffAtAverage(qD, pct(5.12)).pnl, -17_724_605n);
near("Down float at 5.12%", usdc(payoffAtAverage(qD, pct(5.12)).pnl), usdc(nD) * -0.0048 * termYears, 1e-6);
// Step 2's readout: "If it averages today's 5.12%: Up about −7%, Down about −18% of what's put in."
eq("readout: Up about −7%", Math.round(Number(payoffAtAverage(qA, pct(5.12)).returnBps) / 100), -7);
eq("readout: Down about −18%", Math.round(Number(payoffAtAverage(qD, pct(5.12)).returnBps) / 100), -18);
eq("Down at 4.30%: pnl", payoffAtAverage(qD, pct(4.3)).pnl, 12_554_927n);
const dnAtLoss = payoffAtAverage(qD, sD.lossEdgeWad);
const dnInsideLoss = payoffAtAverage(qD, sD.lossEdgeWad - 1n);
eq("Down loss edge: liquidated", dnAtLoss.outcome, "liquidated");
eq("Down loss edge − 1 wei: settled", dnInsideLoss.outcome, "settled");
eq("Down loss edge: the step is the bounty", dnInsideLoss.pnl - dnAtLoss.pnl, qD.bounty);
eq("Down gain edge: maxGain", payoffAtAverage(qD, sD.gainEdgeWad).outcome, "maxGain");
eq("Down gain edge + 1 wei: continuous", payoffAtAverage(qD, sD.gainEdgeWad + 1n).pnl, sD.maxGain - 1n);

// ---------- Protocol fee ----------

const PF_UP: Mkt = { ...A_UP, pfRate: pct(0.06) };
const qPf = quoteFor(PF_UP, notionalForTotal(PF_UP, HUNDRED));
const sPf = summarize(qPf);
eq("fee 0.06%: Up break-even 5.37%", sPf.breakEvenWad, pct(5.37));
eq("fee 0.06%: Up pays 0 at break-even", payoffAtAverage(qPf, sPf.breakEvenWad).pnl, 0n);
truthy("fee 0.06%: Up loses at 5.36%", payoffAtAverage(qPf, pct(5.36)).pnl < 0n);
truthy("fee 0.06%: Up gains at 5.38%", payoffAtAverage(qPf, pct(5.38)).pnl > 0n);
near("fee 0.06% float: fee", usdc(qPf.protocolFee), usdc(qPf.notional) * 0.0006 * termYears, 1e-6);
eq("fee 0.06%: total in still ≤ 100.00", qPf.totalIn <= HUNDRED, true);
eq("fee 0.06%: maxGainAtExpiry = P − fee", sPf.maxGainAtExpiry, qPf.poolBacking - qPf.protocolFee);
eq(
  "fee 0.06%: max gain = P − ⌊P·i⌋ − fee",
  sPf.maxGain,
  qPf.poolBacking - (qPf.poolBacking * qPf.liqIncentiveWad) / W - qPf.protocolFee,
);
eq("fee 0.06%: loss edge result is everything in", payoffAtAverage(qPf, sPf.lossEdgeWad).pnl, -qPf.totalIn);
const PF_DN: Mkt = { ...A_DN, pfRate: pct(0.06) };
const qPfD = quoteFor(PF_DN, notionalForTotal(PF_DN, HUNDRED));
eq("fee 0.06%: Down break-even 4.58%", summarize(qPfD).breakEvenWad, pct(4.58));
eq("fee 0.06%: Down pays 0 at break-even", payoffAtAverage(qPfD, pct(4.58)).pnl, 0n);
// The :8548 mock chain: protocol fee 0.5%/yr and a 20 bp risk premium.
const MOCK_UP: Mkt = { ...A_UP, pfRate: pct(0.5), premium: pct(0.2) };
const qMock = quoteFor(MOCK_UP, notionalForTotal(MOCK_UP, HUNDRED));
eq("mock 8548: Up break-even 6.01%", summarize(qMock).breakEvenWad, pct(6.01));
eq("mock 8548: Up pays 0 there", payoffAtAverage(qMock, pct(6.01)).pnl, 0n);
near(
  "mock 8548 float: collateral includes the premium",
  usdc(qMock.buyerCollateral),
  (usdc(qMock.notional) * 0.0551 * termYears) / 2,
  2e-6,
);
const MOCK_DN: Mkt = { ...A_DN, pfRate: pct(0.5), premium: pct(0.2) };
const qMockD = quoteFor(MOCK_DN, notionalForTotal(MOCK_DN, HUNDRED));
eq("mock 8548: Down break-even 3.94%", summarize(qMockD).breakEvenWad, pct(3.94));
eq("mock 8548: Down pays 0 there", payoffAtAverage(qMockD, pct(3.94)).pnl, 0n);

// ---------- 1 day at 8x: a narrow range ----------

const ONE_DAY: Mkt = { ...A_UP, termSec: DAY, leverage: 8n * W };
const qDay = quoteFor(ONE_DAY, notionalForTotal(ONE_DAY, HUNDRED));
const sDay = summarize(qDay);
near("1d 8x float: loss edge 5.31 × 7/8", toPct(sDay.lossEdgeWad), 4.64625, 1e-6);
near("1d 8x float: gain edge 5.31 + 5.00/8 × 0.98", toPct(sDay.gainEdgeWad), 5.9225, 1e-6);
eq("1d 8x display: loss edge", formatRatePct(thresholdForDisplay(0, sDay.lossEdgeWad), "ceil"), "4.65%");
eq("1d 8x display: gain edge", formatRatePct(thresholdForDisplay(0, sDay.gainEdgeWad), "ceil"), "5.93%");

// ---------- A protocol fee above the cap: no average profits ----------

// The capped result P − ⌊P·i⌋ − fee is negative when the fee rate beats the cap's rate, 0.98 × base / leverage:
// the :8548 fee (0.5%/yr) on a 1-day 8x market at 3% (0.3675%), or the Admin cap (3%/yr) on Fixture A (2.45%).
const FEE_OVER_CAP: [string, Mkt, number, number][] = [
  [
    "mock fee, 1d 8x at 3%",
    { ...A_UP, ownBase: pct(3), twinBase: pct(2.95), termSec: DAY, leverage: 8n * W, pfRate: pct(0.5) },
    3.81,
    0.03 / 8,
  ],
  ["3% fee on A", { ...A_UP, pfRate: pct(3) }, 8.31, 0.05 / 2],
];
for (const [name, m, beyond, capRate] of FEE_OVER_CAP) {
  const q = quoteFor(m, notionalForTotal(m, HUNDRED));
  const s = summarize(q);
  const years = Number(m.termSec) / 31_536_000;
  const atCap = q.poolBacking - (q.poolBacking * q.liqIncentiveWad) / W - q.protocolFee;
  truthy(`${name}: the capped result is a loss`, atCap < 0n);
  near(
    `${name} float: capped result = N·T·(0.98 × cap rate − fee rate)`,
    usdc(atCap),
    usdc(q.notional) * years * (0.98 * capRate - toPct(m.pfRate) / 100),
    3e-6,
  );
  eq(`${name}: break-even`, s.breakEvenWad, pct(beyond));
  truthy(`${name}: break-even beyond the gain edge`, s.breakEvenWad > s.gainEdgeWad);
  eq(`${name}: max gain clamps to 0`, s.maxGain, 0n);
  eq(`${name}: cap reachable`, s.maxGainReachable, true);
  eq(`${name}: best case is the (negative) capped result`, s.bestCaseGain, atCap);
  eq(`${name}: cannot profit`, s.canProfit, false);
  eq(`${name}: 20% gives the best case`, payoffAtAverage(q, pct(20)).pnl, s.bestCaseGain);
  eq(`${name}: at the break-even it is still capped`, payoffAtAverage(q, s.breakEvenWad).outcome, "maxGain");
  let best = -q.totalIn - 1n;
  for (let bp = 0; bp <= 2_000; bp += 5) {
    const r = payoffAtAverage(q, BigInt(bp) * 10n ** 14n).pnl;
    if (r > best) best = r;
  }
  eq(`${name}: no average from 0% to 20% beats the best case`, best, s.bestCaseGain);
  const c = payoffCurve(q, pct(0), pct(20));
  eq(
    `${name}: curve tops out at the best case`,
    c.reduce((a, p) => (p.pnl > a ? p.pnl : a), c[0].pnl),
    s.bestCaseGain,
  );
}

// ---------- Unreachable Down cap over a 0 floor ----------

// At 1x Down's gain edge is 4.64 − 4.95 × 0.98 = −0.211%: an index rate can't average there.
const DN_1X: Mkt = { ...A_DN, leverage: W };
const q1x = quoteFor(DN_1X, notionalForTotal(DN_1X, HUNDRED));
const s1x = summarize(q1x);
near("1x Down float: gain edge", toPct(s1x.gainEdgeWad), 4.64 - 4.95 * 0.98, 1e-6);
eq("1x Down: cap unreachable", s1x.maxGainReachable, false);
eq("1x Down: best case is the result at 0%", s1x.bestCaseGain, payoffAtAverage(q1x, 0n).pnl);
eq("1x Down: settled at 0%", payoffAtAverage(q1x, 0n).outcome, "settled");
near("1x Down float: best case = N × 4.64% × T", usdc(s1x.bestCaseGain), usdc(q1x.notional) * 0.0464 * termYears, 1e-6);
truthy("1x Down: best case below the cap", s1x.bestCaseGain < s1x.maxGain);
const s1xSigned = summarize({ ...q1x, rateFloorWad: null });
eq("1x Down, signed rates: cap reachable", s1xSigned.maxGainReachable, true);
eq("1x Down, signed rates: best case is the cap", s1xSigned.bestCaseGain, s1xSigned.maxGain);
truthy("1x Down: can profit (at 0%)", s1x.canProfit);
// Down with its break-even below the 0 floor (base 0.20%, fee 0.31%: −0.11%): even 0% loses.
const DN_LOW: Mkt = { ...A_DN, ownBase: pct(0.2), twinBase: pct(0.25) };
const qLow = quoteFor(DN_LOW, notionalForTotal(DN_LOW, HUNDRED));
const sLow = summarize(qLow);
eq("low Down: break-even −0.11%", sLow.breakEvenWad, pct(-0.11));
eq("low Down: cap unreachable over 0", sLow.maxGainReachable, false);
eq("low Down: best case is the result at 0%", sLow.bestCaseGain, payoffAtAverage(qLow, 0n).pnl);
near(
  "low Down float: best case = −N × 0.11% × T",
  usdc(sLow.bestCaseGain),
  -usdc(qLow.notional) * 0.0011 * termYears,
  2e-6,
);
eq("low Down: cannot profit", sLow.canProfit, false);
eq("low Down, signed rates: can profit below 0%", summarize({ ...qLow, rateFloorWad: null }).canProfit, true);
eq("1x Down: chart starts at the floor", chartDomain(s1x, pct(5.12), 0n).minWad, 0n);

// ---------- Signed rates (no floor): a Spot market below zero ----------

const SPOT_UP: Mkt = { ...A_UP, ownBase: pct(-2), twinBase: pct(-2.1), floor: null };
const qSpot = quoteFor(SPOT_UP, notionalForTotal(SPOT_UP, HUNDRED));
const sSpot = summarize(qSpot);
eq("spot Up: fixed leg −1.69%", qSpot.fixedLegWad, pct(-1.69));
eq("spot Up: break-even −1.69%", sSpot.breakEvenWad, pct(-1.69));
eq("spot Up: 0 at break-even", payoffAtAverage(qSpot, pct(-1.69)).pnl, 0n);
near("spot Up float: loss edge −1.69 − 2.41/2", toPct(sSpot.lossEdgeWad), -2.895, 1e-6);
near("spot Up float: gain edge −1.69 + 2.00/2 × 0.98", toPct(sSpot.gainEdgeWad), -0.71, 1e-6);
eq("spot Up: −3% liquidated", payoffAtAverage(qSpot, pct(-3)).outcome, "liquidated");
truthy("spot Up: −1% (above break-even, still negative) gains", payoffAtAverage(qSpot, pct(-1)).pnl > 0n);
eq("spot Up: −0.5% capped", payoffAtAverage(qSpot, pct(-0.5)).outcome, "maxGain");
truthy("spot Up: −2% loses", payoffAtAverage(qSpot, pct(-2)).pnl < 0n);
eq("spot Up: reachable without a floor", sSpot.maxGainReachable, true);
truthy("spot Up: chart reaches below zero", chartDomain(sSpot, pct(-1.8), null).minWad < pct(-2.895));
eq(
  "spot Up display: loss edge rounds toward +∞",
  formatRatePct(thresholdForDisplay(0, sSpot.lossEdgeWad), "ceil"),
  "−2.89%",
);
const SPOT_DN: Mkt = { ...A_DN, ownBase: pct(-2.1), twinBase: pct(-2), floor: null };
const qSpotD = quoteFor(SPOT_DN, notionalForTotal(SPOT_DN, HUNDRED));
eq("spot Down: fixed leg −2.41%", qSpotD.fixedLegWad, pct(-2.41));
truthy("spot Down: −3% gains", payoffAtAverage(qSpotD, pct(-3)).pnl > 0n);
truthy("spot Down: −2% loses", payoffAtAverage(qSpotD, pct(-2)).pnl < 0n);
eq(
  "spot Down display: break-even rounds toward −∞",
  formatRatePct(thresholdForDisplay(1, pct(-2.41) - 1n), "floor"),
  "−2.42%",
);

// ---------- Settlement legs, as the contract books them ----------

// Utils._calculatePayments: Up pays leg(swapRate) and receives leg(avg); Down receives leg(base) and pays
// leg(avg) plus the fee slice. calculateSwapPayment truncates each leg's magnitude (sign reapplied) and floors
// the fee slice. The module nets the legs first, so a settled result may differ by a few base units; the
// header documents −1..+3 (contract minus module), and a wrong sign or leg would blow far past it.
const leg = (n: bigint, rate: bigint, t: bigint) => (rate < 0n ? -1n : 1n) * ((n * abs(rate) * t) / (Y * W));
let seed = 20_261_010;
const nextRand = () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return seed / 2_147_483_648;
};
const randBig = (lo: number, hi: number) => BigInt(Math.floor(lo + nextRand() * (hi - lo)));
let legMin = 0n;
let legMax = 0n;
let legSettled = 0;
for (let k = 0; k < 20_000; k++) {
  const side: Side = nextRand() < 0.5 ? 0 : 1;
  const n = randBig(1e6, 1e13);
  const t = randBig(3_600, 400 * 86_400);
  const ownBase = randBig(-5e16, 2e17);
  const fees = randBig(0, 3e16);
  const avg = randBig(-1e17, 3e17);
  const pfRate = randBig(0, 3e16);
  const fee = (n * pfRate * t) / (Y * W);
  const contract =
    side === 0
      ? leg(n, avg, t) - leg(n, ownBase + fees, t) - fee
      : leg(n, ownBase, t) - (leg(n, avg, t) + (n * fees * t) / (Y * W)) - fee;
  const huge = 10n ** 30n; // collateral and backing out of reach: the settled branch only
  const r = payoffAtAverage(
    {
      side,
      notional: n,
      termSec: t,
      fixedLegWad: side === 0 ? ownBase + fees : ownBase - fees,
      protocolFeeRateWad: pfRate,
      buyerCollateral: huge,
      bounty: 0n,
      protocolFee: fee,
      totalIn: huge,
      poolBacking: huge,
      liqIncentiveWad: 0n,
      rateFloorWad: null,
    },
    avg,
  );
  if (r.outcome !== "settled") continue;
  legSettled++;
  const gap = contract - r.pnl;
  if (gap < legMin) legMin = gap;
  if (gap > legMax) legMax = gap;
}
eq("legs: every fuzz case settled", legSettled, 20_000);
truthy(`legs: contract − module within −1..+3 (saw ${legMin}..${legMax})`, legMin >= -1n && legMax <= 3n);

// ---------- zoneAt ----------

eq("zone: on Up's break-even is fees", zoneAt(sA.breakEvenWad, sA.breakEvenWad, sD.breakEvenWad), "fees");
eq("zone: on Down's break-even is fees", zoneAt(sD.breakEvenWad, sA.breakEvenWad, sD.breakEvenWad), "fees");
eq("zone: a wei above Up's is up", zoneAt(sA.breakEvenWad + 1n, sA.breakEvenWad, sD.breakEvenWad), "up");
eq("zone: a wei below Down's is down", zoneAt(sD.breakEvenWad - 1n, sA.breakEvenWad, sD.breakEvenWad), "down");
eq("zone: today 5.12% is between", zoneAt(pct(5.12), sA.breakEvenWad, sD.breakEvenWad), "fees");
eq("zone: negative averages", zoneAt(pct(-3), pct(-1.69), pct(-2.41)), "down");

// ---------- chartDomain ----------

const domA = chartDomain(sA, pct(5.12), 0n);
const spanA = toPct(sA.gainEdgeWad) - toPct(sA.lossEdgeWad);
near("domain A float: min", toPct(domA.minWad), Math.floor((toPct(sA.lossEdgeWad) - 0.15 * spanA) * 100) / 100, 1e-9);
near("domain A float: max", toPct(domA.maxWad), Math.ceil((toPct(sA.gainEdgeWad) + 0.15 * spanA) * 100) / 100, 1e-9);
eq("domain A: min 1.88%", domA.minWad, pct(1.88));
eq("domain A: max 8.53%", domA.maxWad, pct(8.53));
const domToday = chartDomain(sA, pct(9), 0n);
eq("domain: today beyond the edges widens it (max)", domToday.maxWad, pct(9.96));
eq("domain: today beyond the edges widens it (min)", domToday.minWad, pct(1.7));
eq("domain: no today", chartDomain(sA).minWad, pct(1.88));
eq("domain D: max", chartDomain(sD, pct(5.12), 0n).maxWad, pct(8.06));

// ---------- payoffCurve ----------

const curveA = payoffCurve(qA, domA.minWad, domA.maxWad);
const wantA: [bigint, bigint][] = [
  [pct(1.88), -HUNDRED],
  [sA.lossEdgeWad, -HUNDRED],
  [sA.lossEdgeWad, -qA.buyerCollateral],
  [pct(5.31), 0n],
  [sA.gainEdgeWad, sA.maxGain],
  [pct(8.53), sA.maxGain],
];
eq("curve A: points", curveA.length, wantA.length);
wantA.forEach(([rate, pnl], i) => {
  eq(`curve A[${i}] rate`, curveA[i]?.rateWad, rate);
  eq(`curve A[${i}] pnl`, curveA[i]?.pnl, pnl);
});
const domD = chartDomain(sD, pct(5.12), 0n);
const curveD = payoffCurve(qD, domD.minWad, domD.maxWad);
const wantD: [bigint, bigint][] = [
  [domD.minWad, sD.maxGain],
  [sD.gainEdgeWad, sD.maxGain],
  [pct(4.64), 0n],
  [sD.lossEdgeWad, -qD.buyerCollateral],
  [sD.lossEdgeWad, -HUNDRED],
  [domD.maxWad, -HUNDRED],
];
eq("curve D: points", curveD.length, wantD.length);
wantD.forEach(([rate, pnl], i) => {
  eq(`curve D[${i}] rate`, curveD[i]?.rateWad, rate);
  eq(`curve D[${i}] pnl`, curveD[i]?.pnl, pnl);
});
// Linear between consecutive points: interpolating the polyline reproduces payoffAtAverage.
for (const [q, curve] of [
  [qA, curveA],
  [qD, curveD],
] as const) {
  for (let i = 1; i < curve.length; i++) {
    const a = curve[i - 1];
    const b = curve[i];
    if (a.rateWad === b.rateWad) continue;
    for (const f of [0.25, 0.5, 0.75]) {
      const rate = a.rateWad + BigInt(Math.round(Number(b.rateWad - a.rateWad) * f));
      const interp = Number(a.pnl) + (Number(b.pnl) - Number(a.pnl)) * f;
      const got = Number(payoffAtAverage(q, rate).pnl);
      check(`curve side ${q.side} segment ${i} at ${f}`, Math.abs(got - interp) <= 2, `${got} vs ${interp}`);
    }
  }
}
const inner = payoffCurve(qA, pct(4), pct(6));
eq("curve inside the edges: ends and break-even only", inner.length, 3);
eq("curve inside: middle is break-even", inner[1]?.rateWad, pct(5.31));
eq(
  "curve: reversed bounds give the same curve",
  JSON.stringify(payoffCurve(qA, pct(6), pct(4)), (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
  JSON.stringify(inner, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
);
const fromEdge = payoffCurve(qA, sA.lossEdgeWad, pct(6));
eq("curve starting on the loss edge keeps the step", fromEdge[1]?.pnl, -qA.buyerCollateral);
eq("curve starting on the loss edge: no duplicate", fromEdge[0]?.pnl, -HUNDRED);
const show = (c: { rateWad: bigint; pnl: bigint }[]) => c.map(p => `${p.rateWad}:${p.pnl}`).join(" ");
// A range end on the loss edge keeps only the side of the step inside the range (no spike back).
eq(
  "curve Up ending on the loss edge: flat, no spike",
  show(payoffCurve(qA, pct(1), sA.lossEdgeWad)),
  show([
    { rateWad: pct(1), pnl: -HUNDRED },
    { rateWad: sA.lossEdgeWad, pnl: -HUNDRED },
  ]),
);
eq(
  "curve Up starting on the loss edge: one step up",
  show(payoffCurve(qA, sA.lossEdgeWad, pct(4))),
  show([
    { rateWad: sA.lossEdgeWad, pnl: -HUNDRED },
    { rateWad: sA.lossEdgeWad, pnl: -qA.buyerCollateral },
    { rateWad: pct(4), pnl: payoffAtAverage(qA, pct(4)).pnl },
  ]),
);
eq(
  "curve Down starting on the loss edge: flat, no spike",
  show(payoffCurve(qD, sD.lossEdgeWad, pct(9))),
  show([
    { rateWad: sD.lossEdgeWad, pnl: -HUNDRED },
    { rateWad: pct(9), pnl: -HUNDRED },
  ]),
);
eq(
  "curve Down ending on the loss edge: one step down",
  show(payoffCurve(qD, pct(6), sD.lossEdgeWad)),
  show([
    { rateWad: pct(6), pnl: payoffAtAverage(qD, pct(6)).pnl },
    { rateWad: sD.lossEdgeWad, pnl: -qD.buyerCollateral },
    { rateWad: sD.lossEdgeWad, pnl: -HUNDRED },
  ]),
);
eq("curve on the loss edge alone: one point", payoffCurve(qA, sA.lossEdgeWad, sA.lossEdgeWad).length, 1);
// Every range whose ends sit on, or a wei either side of, a mark: the curve starts and ends on the function,
// never steps except once at the loss edge (by exactly the bounty, toward the loss side), never repeats a point,
// and interpolates payoffAtAverage between points.
for (const [q, s] of [
  [qA, sA],
  [qD, sD],
  [qPf, sPf],
] as const) {
  const marks = [s.lossEdgeWad, s.breakEvenWad, s.gainEdgeWad, pct(0), pct(12)];
  const ends = marks.flatMap(m => [m - 1n, m, m + 1n]);
  let bad = 0;
  let checked = 0;
  for (const lo of ends) {
    for (const hi of ends) {
      if (hi < lo) continue;
      checked++;
      const c = payoffCurve(q, lo, hi);
      const problems: string[] = [];
      if (c[0].rateWad !== lo || c[0].pnl !== payoffAtAverage(q, lo).pnl) problems.push("start");
      const last = c[c.length - 1];
      if (last.rateWad !== hi || last.pnl !== payoffAtAverage(q, hi).pnl) problems.push("end");
      let steps = 0;
      for (let i = 1; i < c.length; i++) {
        const a = c[i - 1];
        const b = c[i];
        if (b.rateWad < a.rateWad) problems.push("order");
        if (b.rateWad === a.rateWad) {
          steps++;
          // Up steps up out of the liquidated zone; Down steps down into it.
          const want = q.side === 0 ? q.bounty : -q.bounty;
          if (a.rateWad !== s.lossEdgeWad || b.pnl - a.pnl !== want) problems.push("step");
        } else {
          for (const f of [0.25, 0.5, 0.75]) {
            const rate = a.rateWad + BigInt(Math.round(Number(b.rateWad - a.rateWad) * f));
            if (rate === a.rateWad || rate === b.rateWad) continue;
            const interp = Number(a.pnl) + (Number(b.pnl) - Number(a.pnl)) * f;
            if (Math.abs(Number(payoffAtAverage(q, rate).pnl) - interp) > 2) problems.push("linear");
          }
        }
      }
      if (steps > 1) problems.push("steps");
      if (new Set(c.map(p => `${p.rateWad}:${p.pnl}`)).size !== c.length) problems.push("repeat");
      if (problems.length) {
        bad++;
        if (bad <= 3) console.log(`  side ${q.side} [${lo}, ${hi}]: ${problems.join(",")} ${show(c)}`);
      }
    }
  }
  check(`curve side ${q.side} fee ${q.protocolFeeRateWad}: ${checked} ranges ending on marks`, bad === 0, `${bad} bad`);
}

// ---------- Rounding against the buyer ----------

eq("rate ceil", roundRateForDisplay(26_549_999_999_899_095n, "ceil"), pct(2.66));
eq("rate floor", roundRateForDisplay(26_549_999_999_899_095n, "floor"), pct(2.65));
eq("negative rate ceil (toward +∞)", roundRateForDisplay(-12_345_000_000_000_000n, "ceil"), pct(-1.23));
eq("negative rate floor (toward −∞)", roundRateForDisplay(-12_345_000_000_000_000n, "floor"), pct(-1.24));
eq("exact rate unchanged (ceil)", roundRateForDisplay(pct(5.31), "ceil"), pct(5.31));
eq("exact rate unchanged (floor)", roundRateForDisplay(pct(5.31), "floor"), pct(5.31));
eq("Up threshold rounds up", thresholdForDisplay(0, pct(5.31) + 1n), pct(5.32));
eq("Down threshold rounds down", thresholdForDisplay(1, pct(4.64) - 1n), pct(4.63));
eq("gain rounds down", pnlForDisplay(10_708_614n, 6), 10_700_000n);
eq("loss rounds up", pnlForDisplay(-15_139_766n, 6), -15_140_000n);
eq("cost rounds up", roundAmount(100_000_001n, 6, "ceil"), 100_010_000n);
eq("exact cost unchanged", roundAmount(HUNDRED, 6, "ceil"), HUNDRED);
eq("format: grouping", formatAmount(1_204_330_000n, 6, "floor"), "1,204.33");
eq("format: zero takes no sign", formatAmount(0n, 6, "floor", { signed: true }), "0.00");
eq("format: 18 decimals", formatAmount((5n * W) / 2n, 18, "floor"), "2.50");
eq("format: 0 decimals", formatAmount(5n, 0, "ceil"), "5.00");
eq("format: rate", formatRatePct(pct(0.05), "floor"), "0.05%");
eq("format: negative rate", formatRatePct(pct(-0.05), "floor"), "−0.05%");

// ---------- maxSpendFromBalance and the 50 bps maxTotalIn allowance ----------

// useSwapOrder: maxTotalInArg = totalBuyerRequired × (WAD + bpsToWad("50")) / WAD, bpsToWad(b) = round(b × 1e14), with
// its default allowance (shared with payoff.ts through utils/orderCalculations).
eq("the hook's default allowance is 50 bps", DEFAULT_TOTAL_IN_SLIPPAGE_BPS, 50n);
const hookMaxTotalIn = (total: bigint) =>
  (total * (W + BigInt(Math.round(Number(DEFAULT_TOTAL_IN_SLIPPAGE_BPS) * 1e14)))) / W;
// …and a converged solve sits within target / 10_000 of the target (withinRefineTolerance).
eq("the hook's solve tolerance is 1/10_000", REFINE_TOLERANCE_RECIPROCAL, 10_000n);
const worstQuote = (target: bigint) => target + target / REFINE_TOLERANCE_RECIPROCAL;
eq("allowance mirrors the hook", withTotalInAllowance(HUNDRED), hookMaxTotalIn(HUNDRED));
eq("allowance: 100.00 → up to 100.50", formatAmount(withTotalInAllowance(HUNDRED), 6, "ceil"), "100.50");
eq("max spend: 40.12 → 39.91", maxSpendFromBalance(40_120_000n, 6), 39_910_000n);
eq("max spend: nothing from nothing", maxSpendFromBalance(0n, 6), 0n);
let overshoots = 0;
let slack = 0;
for (let b = 1_000_000n; b < 2_000_000_000n; b += 1_234_567n) {
  const t = maxSpendFromBalance(b, 6);
  if (hookMaxTotalIn(worstQuote(t)) > b) overshoots++;
  // Within a cent (plus float noise) of the float bound b / (1.0001 × 1.005).
  if (Number(b) / (1.0001 * 1.005) - Number(t) >= 10_000.01) slack++;
}
eq("max spend: never short at the worst converged quote", overshoots, 0);
eq("max spend: within a cent of the bound", slack, 0);
// The spec's b × 10_000 / 10_051 ignores the cross term (1.0001 × 1.005 = 1.0051005): at 5.568254 it offers
// 5.54, whose worst quote needs 5.568256 and would flip to "Not enough USDC".
const naive = ((5_568_254n * 10_000n) / 10_051n / 10_000n) * 10_000n;
truthy("spec formula overshoots at 5.568254", hookMaxTotalIn(worstQuote(naive)) > 5_568_254n);
eq("max spend at 5.568254", maxSpendFromBalance(5_568_254n, 6), 5_530_000n);

// ---------- toPayoffQuote ----------

const orderA: PayoffOrderInput = {
  quoteIsFresh: true,
  notionalPending: false,
  notionalSolveSettling: false,
  totalRequiredSettling: false,
  oracleInvalid: false,
  notionalForCalc: nA,
  requiredCollateralBN: qA.buyerCollateral,
  liquidationBounty: qA.bounty,
  protocolFeeAmount: qA.protocolFee,
  totalBuyerRequired: qA.totalIn,
  lpCollateralRequired: qA.poolBacking,
  liveSwapRateWad: pct(5.31),
  ownBaseRateValue: pct(5),
  utilFee: pct(0.31),
  riskPremiumWad: 0n,
  riskPremiumLoading: false,
  protocolFeeRateWad: 0n,
};
const marketUp = { rateType: 0, swapTerm: 30n * DAY, liquidationIncentive: pct(2) };
const sameQuote = (name: string, got: PayoffQuote | null, want: PayoffQuote) => {
  if (got === null) return check(name, false, "got null");
  for (const key of Object.keys(want) as (keyof PayoffQuote)[]) eq(`${name}: ${key}`, got[key], want[key]);
};
sameQuote("toPayoffQuote Up", toPayoffQuote(orderA, marketUp, 0n), qA);
eq("toPayoffQuote: null floor passes through", toPayoffQuote(orderA, marketUp, null)?.rateFloorWad, null);
const blockers: [string, Partial<PayoffOrderInput>][] = [
  ["stale quote", { quoteIsFresh: false }],
  ["notional pending", { notionalPending: true }],
  ["solve settling", { notionalSolveSettling: true }],
  ["total settling", { totalRequiredSettling: true }],
  ["oracle invalid", { oracleInvalid: true }],
  ["premium loading", { riskPremiumLoading: true }],
  ["util fee unread", { utilFee: undefined }],
  ["fee rate unread", { protocolFeeRateWad: undefined }],
  ["fee unread", { protocolFeeAmount: null }],
  ["collateral unread", { requiredCollateralBN: null }],
  ["total unread", { totalBuyerRequired: null }],
  ["backing unread", { lpCollateralRequired: null }],
  ["no notional", { notionalForCalc: 0n }],
  ["Up swap rate unread", { liveSwapRateWad: undefined }],
];
for (const [name, patch] of blockers)
  eq(`toPayoffQuote null: ${name}`, toPayoffQuote({ ...orderA, ...patch }, marketUp, 0n), null);
eq("toPayoffQuote null: unknown side", toPayoffQuote(orderA, { ...marketUp, rateType: 2 }, 0n), null);
eq("toPayoffQuote null: no term", toPayoffQuote(orderA, { ...marketUp, swapTerm: 0n }, 0n), null);
const orderD: PayoffOrderInput = {
  ...orderA,
  requiredCollateralBN: qMockD.buyerCollateral,
  liquidationBounty: qMockD.bounty,
  protocolFeeAmount: qMockD.protocolFee,
  totalBuyerRequired: qMockD.totalIn,
  lpCollateralRequired: qMockD.poolBacking,
  notionalForCalc: qMockD.notional,
  liveSwapRateWad: undefined, // Views.calculateSwapRate reads 0 for a Cumulative Down market; never used
  ownBaseRateValue: pct(4.95),
  riskPremiumWad: pct(0.2),
  protocolFeeRateWad: pct(0.5),
};
sameQuote("toPayoffQuote Down (fee + premium)", toPayoffQuote(orderD, { ...marketUp, rateType: 1 }, 0n), qMockD);
eq(
  "toPayoffQuote null: Down base unread",
  toPayoffQuote({ ...orderD, ownBaseRateValue: undefined }, { ...marketUp, rateType: 1 }, 0n),
  null,
);
// Rates are signed: 0 is a reading, not a sentinel.
eq(
  "toPayoffQuote: Up swap rate of exactly 0",
  toPayoffQuote({ ...orderA, liveSwapRateWad: 0n }, marketUp, null)?.fixedLegWad,
  0n,
);
eq(
  "toPayoffQuote: Down base of exactly 0",
  toPayoffQuote(
    { ...orderD, ownBaseRateValue: 0n, utilFee: 0n, riskPremiumWad: 0n },
    { ...marketUp, rateType: 1 },
    null,
  )?.fixedLegWad,
  0n,
);

// ---------- Step 2 preview (previewQuote) against the contract mirror ----------

const previewOf = (m: Mkt, notional: bigint, twin = true) =>
  previewQuote({
    side: m.side,
    notional,
    termSec: m.termSec,
    ownBaseWad: m.ownBase,
    twinBaseWad: twin ? m.twinBase : null,
    utilFeeWad: m.utilFee,
    riskPremiumWad: m.premium,
    protocolFeeRateWad: m.pfRate,
    leverageWad: m.leverage,
    liqIncentiveWad: m.incentive,
    rateFloorWad: m.floor,
  });
// Fixture A both sides, the :8548 mock's fees, a 1x market, a low base under the twin, Spot (signed) rates, and a
// base under MIN_RATE: every field matches buySwap's sizing.
const PREVIEW_CASES: [string, Mkt][] = [
  ["A up", A_UP],
  ["A down", A_DN],
  ["mock down", MOCK_DN],
  ["mock up", { ...A_UP, pfRate: pct(0.5), premium: pct(0.2) }],
  ["1x down", DN_1X],
  ["low down", DN_LOW],
  ["spot down", SPOT_DN],
  ["tiny base up", { ...A_UP, ownBase: 5n * 10n ** 13n, twinBase: -(3n * 10n ** 13n) }],
];
for (const [name, m] of PREVIEW_CASES) {
  for (const notional of [nA, 1_234_567_891n, 7n])
    sameQuote(`preview ${name} @${notional}`, previewOf(m, notional), quoteFor(m, notional));
}
// Without a twin, collateral is sized off the own base alone.
sameQuote("preview no twin", previewOf(A_DN, nD, false), quoteFor({ ...A_DN, twinBase: A_DN.ownBase }, nD));
eq("preview: zero notional", previewOf(A_UP, 0n), null);
eq("preview: zero leverage", previewOf({ ...A_UP, leverage: 0n }, nA), null);
eq("preview: zero term", previewOf({ ...A_UP, termSec: 0n }, nA), null);
// Fixture A at the spec's step 2 example: today 5.10%, Up loses, Down gains; whole percent toward -inf.
{
  const up = previewOf(A_UP, nA);
  const dn = previewOf(A_DN, nA);
  if (up && dn) {
    const upBps = payoffAtAverage(up, pct(5.1)).returnBps;
    const dnBps = payoffAtAverage(dn, pct(5.1)).returnBps;
    eq("preview A: Up at 5.10% is the review's figure", upBps, payoffAtAverage(qA, pct(5.1)).returnBps);
    const floorPct = (bps: bigint) => (bps >= 0n ? bps / 100n : -((-bps + 99n) / 100n));
    eq("preview A: Up whole pct rounds toward -inf", wholePctForDisplay(upBps), floorPct(upBps));
    eq("preview A: Down whole pct rounds toward -inf", wholePctForDisplay(dnBps), floorPct(dnBps));
    // Liquidated: everything put in, exactly -100%.
    eq("preview A: Up liquidated is -100%", wholePctForDisplay(payoffAtAverage(up, pct(1)).returnBps), -100n);
  }
}
eq("whole pct: -1 bp is -1%", wholePctForDisplay(-1n), -1n);
eq("whole pct: 99 bps is 0%", wholePctForDisplay(99n), 0n);
eq("whole pct: -10,000 bps is -100%", wholePctForDisplay(-10_000n), -100n);
eq("whole pct: 1,750 bps is 17%", wholePctForDisplay(1_750n), 17n);
// A protocol fee above the cap: no average profits, and the preview says so like the review (summarize).
{
  const capped = previewOf({ ...A_DN, pfRate: pct(3) }, nA);
  truthy("preview: a 3% fee on Fixture A cannot profit", capped !== null && !summarize(capped).canProfit);
}

// ---------- todayForDisplay: today's rate rounded against the buyer ----------

const T_OFF = pct(5.09) + 57n * 10n ** 12n; // 5.0957%
eq("today Up floors", todayForDisplay(0, T_OFF), pct(5.09));
eq("today Down ceils", todayForDisplay(1, T_OFF), pct(5.1));
eq("today on the grid stays (Up)", todayForDisplay(0, pct(5.1)), pct(5.1));
eq("today on the grid stays (Down)", todayForDisplay(1, pct(5.1)), pct(5.1));
eq("today signed: Up floors toward -inf", todayForDisplay(0, -(pct(1.23) + 1n)), -pct(1.24));
eq("today signed: Down ceils toward +inf", todayForDisplay(1, -(pct(1.23) + 1n)), -pct(1.23));
// Never better for the buyer than today's exact rate.
truthy(
  "today Up: scenario no better",
  payoffAtAverage(qA, todayForDisplay(0, T_OFF)).pnl <= payoffAtAverage(qA, T_OFF).pnl,
);
truthy(
  "today Down: scenario no better",
  payoffAtAverage(qD, todayForDisplay(1, T_OFF)).pnl <= payoffAtAverage(qD, T_OFF).pnl,
);

// ---------- Sign agreement with /learn's OUTCOMES table ----------

const learnSrc = fs.readFileSync(path.resolve(__dirname, "../../components/learn/LearnPredict.tsx"), "utf8");
/** A table's doc comment and rows, from `/** ... *\/ const <name> = [` to its closing `];`. */
const learnTable = (name: string) => {
  const block = new RegExp(`/\\*\\*([^*]*)\\*/\\s*const ${name} = \\[([^\\]]*)\\];`).exec(learnSrc);
  return {
    be: block && /break-evens of ([\d.]+)% \(Up\) and ([\d.]+)% \(Down\)/.exec(block[1]),
    rows: block
      ? [...block[2].matchAll(/\{ average: "([\d.]+)%", up: "(Profit|Loss)", down: "(Profit|Loss)" \}/g)]
      : [],
  };
};
const { be: beMatch, rows } = learnTable("OUTCOMES");
truthy("learn: break-evens found", beMatch !== null);
eq("learn: three outcome rows", rows.length, 3);
if (beMatch) {
  // Quotes whose break-evens are the table's, sized like Fixture A so its averages fall inside the edges.
  const learnUp = quoteFor({ ...A_UP, utilFee: pct(Number(beMatch[1])) - pct(5) }, nA);
  const learnDn = quoteFor({ ...A_DN, utilFee: pct(4.95) - pct(Number(beMatch[2])) }, nA);
  eq("learn: Up break-even", summarize(learnUp).breakEvenWad, pct(Number(beMatch[1])));
  eq("learn: Down break-even", summarize(learnDn).breakEvenWad, pct(Number(beMatch[2])));
  const word = (pnl: bigint) => (pnl > 0n ? "Profit" : "Loss");
  for (const [, average, up, down] of rows) {
    eq(`learn ${average}%: Up`, word(payoffAtAverage(learnUp, pct(Number(average))).pnl), up);
    eq(`learn ${average}%: Down`, word(payoffAtAverage(learnDn, pct(Number(average))).pnl), down);
  }
}
// The order book's table: settlement is linear in the average inside the band, so Up profits above its
// break-even and Down below its own.
{
  const { be, rows: bookRows } = learnTable("ORDER_BOOK_OUTCOMES");
  truthy("learn (order book): break-evens found", be !== null);
  eq("learn (order book): three outcome rows", bookRows.length, 3);
  if (be) {
    for (const [, average, up, down] of bookRows) {
      eq(`learn (order book) ${average}%: Up`, Number(average) > Number(be[1]) ? "Profit" : "Loss", up);
      eq(`learn (order book) ${average}%: Down`, Number(average) < Number(be[2]) ? "Profit" : "Loss", down);
    }
  }
}

// ---------- The fill: the success ticket's figures from the SwapCreated log ----------

/** The SwapCreated args a buySwap at `m` for `notional` logs (SwapCore.buySwap), as viem decodes them. */
const createdArgs = (m: Mkt, notional: bigint): Record<string, unknown> => {
  const q = quoteFor(m, notional);
  return {
    rateType: m.side,
    swapTerm: Number(m.termSec),
    notionalAmount: notional,
    // BUY_FLOATING leaves swapRate unset: its fees ride the floating leg.
    swapRate: m.side === 0 ? m.ownBase + m.utilFee + m.premium : 0n,
    baseRate: m.ownBase,
    utilFee: m.utilFee,
    riskPremium: m.premium,
    buyerCollateral: q.buyerCollateral,
    poolCollateralBacking: q.poolBacking,
    protocolFee: q.protocolFee,
    liquidationBounty: q.bounty,
  };
};
const fillCases: [string, Mkt][] = [
  ["Up", A_UP],
  ["Down", A_DN],
  ["Up fee + premium", { ...A_UP, premium: pct(0.2), pfRate: pct(0.5) }],
  ["Down fee + premium", { ...A_DN, premium: pct(0.2), pfRate: pct(0.5) }],
];
for (const [name, m] of fillCases) {
  // The base moved 5 bp against the buyer between the quote and the block, inside the price protection.
  const moved: Mkt = { ...m, ownBase: m.side === 0 ? m.ownBase + pct(0.05) : m.ownBase - pct(0.05) };
  const confirmedQuote = quoteFor(m, nA);
  const fill = swapFillFromLog(createdArgs(moved, nA));
  truthy(`fill ${name}: the log decodes`, fill !== undefined);
  const got = fill ? filledQuote(confirmedQuote, fill) : null;
  sameQuote(`fill ${name}: the moved market's quote`, got, quoteFor(moved, nA));
  if (got) {
    const shown = summarize(got);
    const quoted = summarize(confirmedQuote);
    eq(`fill ${name}: break-even follows the fill`, shown.breakEvenWad, summarize(quoteFor(moved, nA)).breakEvenWad);
    truthy(
      `fill ${name}: the break-even moved against the buyer`,
      m.side === 0 ? shown.breakEvenWad > quoted.breakEvenWad : shown.breakEvenWad < quoted.breakEvenWad,
    );
  }
  // At the quoted price the fill changes nothing.
  sameQuote(
    `fill ${name}: unmoved`,
    (() => {
      const same = swapFillFromLog(createdArgs(m, nA));
      return same ? filledQuote(confirmedQuote, same) : null;
    })(),
    confirmedQuote,
  );
}
const argsA = createdArgs(A_UP, nA);
eq("fill: no log", swapFillFromLog(undefined), undefined);
eq("fill: a uint32 term as bigint", swapFillFromLog({ ...argsA, swapTerm: A_UP.termSec })?.termSec, A_UP.termSec);
const fillMisses: [string, Record<string, unknown>][] = [
  ["no pool backing (an older ABI)", { ...argsA, poolCollateralBacking: undefined }],
  ["no risk premium", { ...argsA, riskPremium: undefined }],
  ["unknown side", { ...argsA, rateType: 2 }],
  ["fractional term", { ...argsA, swapTerm: 1.5 }],
  ["a rate as a string", { ...argsA, swapRate: "53100000000000000" }],
];
for (const [why, args] of fillMisses) eq(`fill: undefined for ${why}`, swapFillFromLog(args), undefined);
const fillA = swapFillFromLog(argsA);
if (fillA) {
  eq("fill: the other side's quote is kept", filledQuote(qD, fillA), null);
  eq("fill: a zero notional is kept", filledQuote(qA, { ...fillA, notional: 0n }), null);
  eq("fill: a zero term is kept", filledQuote(qA, { ...fillA, termSec: 0n }), null);
} else {
  check("fill: Fixture A decodes", false, "undefined");
}

if (failures) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
console.log("All payoff tests passed");
