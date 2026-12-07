"use client";

import { useMemo, useState } from "react";
import type { NextPage } from "next";

// ============ Constants ============

const SECONDS_IN_YEAR = 31_536_000;
const SECONDS_IN_DAY = 86_400;
const MIN_RATE = 0.0001; // 0.01% floor per SwapFormulas.effectiveRate

// ============ Types ============

type RateType = "BUY_FIXED" | "BUY_FLOATING";
type Scenario = "constant" | "linear" | "volatile" | "step" | "average";

interface SimulationParams {
  baseRate: number;
  swapTermSeconds: number;
  notional: number;
  utilFee: number;
  riskPremium: number;
  rateType: RateType;
  scenario: Scenario;
  scenarioTargetRate: number;
  scenarioVolatility: number;
  scenarioStepTime: number;
  scenarioStepRate: number;
  scenarioSeed: number;
  earlyExitFee: number;
  earlyExitDiscountFactor: number;
}

interface ExitPoint {
  exitTime: number;
  exitTimeDays: number;
  accruedFixedPayment: number;
  accruedFloatingPayment: number;
  remainingFixedPayment: number;
  remainingFloatingPayment: number;
  projectedFavorsBuyer: boolean;
  settlementAmount: number; // signed: positive = buyer receives, negative = buyer pays
  fairValue: number; // signed: positive = buyer receives, negative = buyer pays
  lpExtraction: number; // fairValue - settlementAmount (positive = LP gains)
  earlyExitFeeAmount: number;
  forfeitureAmount: number;
  buyerOwes: boolean;
  derivedFloatingRate: number;
  currentRate: number;
}

interface SimulationResult {
  exitPoints: ExitPoint[];
  swapRate: number;
  maxLpExtraction: number;
  avgFeeCollected: number;
  avgBuyerDiscount: number;
  forfeitureCount: number;
}

// ============ Seeded PRNG (mulberry32) ============

function mulberry32(seed: number) {
  return function () {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normalRandom(rng: () => number): number {
  const u1 = rng();
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1 || 1e-10)) * Math.cos(2 * Math.PI * u2);
}

// ============ Simulation Engine ============

function effectiveRate(rate: number): number {
  return Math.max(Math.abs(rate), MIN_RATE);
}

function generateRateSeries(params: SimulationParams, numSteps: number): { time: number; rate: number }[] {
  const dt = params.swapTermSeconds / numSteps;
  const series: { time: number; rate: number }[] = [];

  switch (params.scenario) {
    case "constant":
      for (let i = 0; i <= numSteps; i++) {
        series.push({ time: i * dt, rate: params.baseRate });
      }
      break;

    case "linear":
      for (let i = 0; i <= numSteps; i++) {
        const t = i / numSteps;
        series.push({
          time: i * dt,
          rate: params.baseRate + (params.scenarioTargetRate - params.baseRate) * t,
        });
      }
      break;

    case "volatile": {
      const rng = mulberry32(params.scenarioSeed);
      let currentRate = params.baseRate;
      for (let i = 0; i <= numSteps; i++) {
        if (i === 0) {
          series.push({ time: 0, rate: currentRate });
        } else {
          const z = normalRandom(rng);
          const dtYears = dt / SECONDS_IN_YEAR;
          currentRate += params.scenarioVolatility * Math.sqrt(dtYears) * z;
          series.push({ time: i * dt, rate: currentRate });
        }
      }
      break;
    }

    case "step": {
      const stepTime = (params.scenarioStepTime / 100) * params.swapTermSeconds;
      for (let i = 0; i <= numSteps; i++) {
        const time = i * dt;
        series.push({
          time,
          rate: time < stepTime ? params.baseRate : params.scenarioStepRate,
        });
      }
      break;
    }

    case "average":
      for (let i = 0; i <= numSteps; i++) {
        series.push({ time: i * dt, rate: params.scenarioTargetRate });
      }
      break;
  }

  return series;
}

/**
 * Mirrors Utils._calculatePayments
 * Returns signed payments (positive = payment amount in that direction)
 */
function calculatePayments(
  notional: number,
  rateType: RateType,
  swapRate: number,
  baseRate: number,
  utilFee: number,
  riskPremium: number,
  duration: number,
  floatingRate: number,
): { fixedPayment: number; floatingPayment: number } {
  if (rateType === "BUY_FIXED") {
    // BUY_FIXED: fees already baked into swapRate
    const fixedPayment = (notional * effectiveRate(swapRate) * duration) / SECONDS_IN_YEAR;
    const floatingPayment = (notional * effectiveRate(floatingRate) * duration) / SECONDS_IN_YEAR;
    return { fixedPayment, floatingPayment };
  } else {
    // BUY_FLOATING: fixed leg uses baseRate, floating includes fees
    const fixedPayment = (notional * effectiveRate(baseRate) * duration) / SECONDS_IN_YEAR;
    const floatingBase = (notional * effectiveRate(floatingRate) * duration) / SECONDS_IN_YEAR;
    const feePortion = (notional * (utilFee + riskPremium) * duration) / SECONDS_IN_YEAR;
    return { fixedPayment, floatingPayment: floatingBase + feePortion };
  }
}

/**
 * Mirrors Utils.calculateEarlyExitSettlement (lines 374-459)
 */
function calculateEarlyExitSettlement(
  params: SimulationParams,
  swapRate: number,
  exitTime: number,
  derivedFloatingRate: number,
  projectedRate: number,
): Omit<ExitPoint, "exitTimeDays" | "currentRate"> {
  const timeRemaining = params.swapTermSeconds - exitTime;

  // Step 1: Accrued payments (elapsed time, actual rate)
  const accrued = calculatePayments(
    params.notional,
    params.rateType,
    swapRate,
    params.baseRate,
    params.utilFee,
    params.riskPremium,
    exitTime,
    derivedFloatingRate,
  );

  // Step 2: Remaining payments (projected rate)
  const remaining = calculatePayments(
    params.notional,
    params.rateType,
    swapRate,
    params.baseRate,
    params.utilFee,
    params.riskPremium,
    timeRemaining,
    projectedRate,
  );

  // Step 3: Discount remaining payments
  const df = params.earlyExitDiscountFactor;
  const discRemainingFixed = remaining.fixedPayment * df;
  const discRemainingFloating = remaining.floatingPayment * df;

  // Step 4: Asymmetric forfeiture check
  // BUY_FIXED: buyer receives floating, pays fixed → favorable if floating > fixed
  // BUY_FLOATING: buyer receives fixed, pays floating → favorable if fixed > floating
  const projectedFavorsBuyer =
    (params.rateType === "BUY_FIXED" && discRemainingFloating > discRemainingFixed) ||
    (params.rateType === "BUY_FLOATING" && discRemainingFixed > discRemainingFloating);

  // Step 5: Total payments based on forfeiture
  let totalFixed: number;
  let totalFloating: number;

  if (projectedFavorsBuyer) {
    // Buyer forfeits projected gains
    totalFixed = accrued.fixedPayment;
    totalFloating = accrued.floatingPayment;
  } else {
    // Buyer pays projected losses
    totalFixed = accrued.fixedPayment + discRemainingFixed;
    totalFloating = accrued.floatingPayment + discRemainingFloating;
  }

  // Step 6: Net obligation (mirrors SwapFormulas.calculateNetObligation)
  const net = totalFixed - totalFloating;
  let buyerOwes = net > 0;
  let netObligation = Math.abs(net);

  // BUY_FLOATING inverts direction
  if (params.rateType === "BUY_FLOATING") {
    buyerOwes = !buyerOwes;
  }

  // Step 7: Apply early exit fee
  const earlyExitFeeAmount = netObligation * params.earlyExitFee;

  if (buyerOwes) {
    netObligation += earlyExitFeeAmount;
  } else {
    if (earlyExitFeeAmount >= netObligation) {
      netObligation = earlyExitFeeAmount - netObligation;
      buyerOwes = true;
    } else {
      netObligation -= earlyExitFeeAmount;
    }
  }

  // Settlement amount: positive = buyer receives, negative = buyer pays
  const settlementAmount = buyerOwes ? -netObligation : netObligation;

  // Step 8: Fair value (no discount, no fee, no forfeiture)
  const fairFixed = accrued.fixedPayment + remaining.fixedPayment;
  const fairFloating = accrued.floatingPayment + remaining.floatingPayment;
  const fairNet = fairFixed - fairFloating;
  let fairBuyerOwes = fairNet > 0;
  const fairNetObligation = Math.abs(fairNet);
  if (params.rateType === "BUY_FLOATING") {
    fairBuyerOwes = !fairBuyerOwes;
  }
  const fairValue = fairBuyerOwes ? -fairNetObligation : fairNetObligation;

  // Step 9: LP extraction = what LP gains from early exit vs fair settlement
  // From LP perspective: if buyer gets less than fair value, LP benefits
  const lpExtraction = fairValue - settlementAmount;

  // Step 10: Forfeiture amount
  let forfeitureAmount = 0;
  if (projectedFavorsBuyer) {
    // What buyer forfeits = the discounted remaining net that would have favored them
    const remainingNet = discRemainingFixed - discRemainingFloating;
    let remainingBuyerOwes = remainingNet > 0;
    if (params.rateType === "BUY_FLOATING") remainingBuyerOwes = !remainingBuyerOwes;
    if (!remainingBuyerOwes) {
      forfeitureAmount = Math.abs(remainingNet);
    }
  }

  return {
    exitTime,
    accruedFixedPayment: accrued.fixedPayment,
    accruedFloatingPayment: accrued.floatingPayment,
    remainingFixedPayment: remaining.fixedPayment,
    remainingFloatingPayment: remaining.floatingPayment,
    projectedFavorsBuyer,
    settlementAmount,
    fairValue,
    lpExtraction,
    earlyExitFeeAmount,
    forfeitureAmount,
    buyerOwes,
    derivedFloatingRate,
  };
}

function runSimulation(params: SimulationParams): SimulationResult {
  const numSteps = 200;
  const rateSeries = generateRateSeries(params, numSteps);

  const swapRate =
    params.rateType === "BUY_FIXED" ? params.baseRate + params.utilFee + params.riskPremium : params.baseRate;

  // Build floating index
  let currentIndex = 1.0;
  const indexSeries: number[] = [currentIndex];
  for (let i = 1; i < rateSeries.length; i++) {
    const dt = rateSeries[i].time - rateSeries[i - 1].time;
    const rateAdjustment = (rateSeries[i - 1].rate * dt) / SECONDS_IN_YEAR;
    currentIndex = currentIndex * Math.max(1 + rateAdjustment, 1e-10);
    indexSeries.push(currentIndex);
  }

  const entryIndex = indexSeries[0];
  const exitPoints: ExitPoint[] = [];

  for (let i = 1; i < rateSeries.length; i++) {
    const time = rateSeries[i].time;
    const rate = rateSeries[i].rate;
    const floatingIndex = indexSeries[i];

    // Derive TWAR from index
    const growthFactor = floatingIndex / entryIndex - 1;
    const derivedFloatingRate = (growthFactor * SECONDS_IN_YEAR) / time;

    // Projected rate = baseRate from the base swap rate oracle (SwapCore.sol:1030)
    // The contract uses baseRate (not the actual floating rate) for projected remaining payments
    const projectedRate = params.baseRate;

    const point = calculateEarlyExitSettlement(params, swapRate, time, derivedFloatingRate, projectedRate);

    exitPoints.push({
      ...point,
      exitTimeDays: time / SECONDS_IN_DAY,
      currentRate: rate,
    });
  }

  // Aggregate metrics
  const maxLpExtraction = Math.max(...exitPoints.map(p => p.lpExtraction), 0);
  const avgFeeCollected = exitPoints.reduce((sum, p) => sum + p.earlyExitFeeAmount, 0) / Math.max(exitPoints.length, 1);

  // Average buyer discount: how much worse the settlement is vs fair value (as %)
  const discounts = exitPoints
    .filter(p => Math.abs(p.fairValue) > 0.01)
    .map(p => ((p.fairValue - p.settlementAmount) / Math.abs(p.fairValue)) * 100);
  const avgBuyerDiscount = discounts.length > 0 ? discounts.reduce((a, b) => a + b, 0) / discounts.length : 0;

  const forfeitureCount = exitPoints.filter(p => p.projectedFavorsBuyer).length;

  return {
    exitPoints,
    swapRate,
    maxLpExtraction,
    avgFeeCollected,
    avgBuyerDiscount,
    forfeitureCount,
  };
}

// ============ Chart Components ============

const CHART_W = 800;
const CHART_H = 360;
const PAD = { top: 20, right: 20, bottom: 40, left: 70 };
const PLOT_W = CHART_W - PAD.left - PAD.right;
const PLOT_H = CHART_H - PAD.top - PAD.bottom;

function SettlementChart({ result, compResult }: { result: SimulationResult; compResult: SimulationResult | null }) {
  const points = result.exitPoints;
  const maxTime = points[points.length - 1]?.exitTime || 1;

  // Collect all values for Y scale
  const allValues = [
    ...points.map(p => p.settlementAmount),
    ...points.map(p => p.fairValue),
    ...points.map(p => p.earlyExitFeeAmount),
  ];
  if (compResult) {
    allValues.push(
      ...compResult.exitPoints.map(p => p.settlementAmount),
      ...compResult.exitPoints.map(p => p.fairValue),
    );
  }
  const minVal = Math.min(...allValues);
  const maxVal = Math.max(...allValues);
  const range = Math.max(maxVal - minVal, 1);
  const padded = range * 0.1;

  const xScale = (t: number) => PAD.left + (t / maxTime) * PLOT_W;
  const yScale = (v: number) => PAD.top + PLOT_H - ((v - (minVal - padded)) / (range + padded * 2)) * PLOT_H;

  const buildPath = (pts: ExitPoint[], accessor: (p: ExitPoint) => number) =>
    pts.map((p, i) => `${i === 0 ? "M" : "L"} ${xScale(p.exitTime)} ${yScale(accessor(p))}`).join(" ");

  const settlementPath = buildPath(points, p => p.settlementAmount);
  const fairValuePath = buildPath(points, p => p.fairValue);
  const feePath = buildPath(points, p => p.earlyExitFeeAmount);

  // Shaded region between fair value and settlement
  const fillPath =
    points.map((p, i) => `${i === 0 ? "M" : "L"} ${xScale(p.exitTime)} ${yScale(p.fairValue)}`).join(" ") +
    " " +
    [...points]
      .reverse()
      .map((p, i) => `${i === 0 ? "L" : "L"} ${xScale(p.exitTime)} ${yScale(p.settlementAmount)}`)
      .join(" ") +
    " Z";

  // Y-axis ticks
  const yMin = minVal - padded;
  const yMax = maxVal + padded;
  const yTicks = Array.from({ length: 6 }, (_, i) => yMin + ((yMax - yMin) * i) / 5);

  // X-axis ticks
  const maxDays = maxTime / SECONDS_IN_DAY;
  const xTickCount = Math.min(Math.ceil(maxDays), 10);
  const xTicks = Array.from({ length: xTickCount + 1 }, (_, i) => (maxDays * i) / xTickCount);

  // Zero line
  const zeroY = yScale(0);
  const showZero = minVal < 0 && maxVal > 0;

  return (
    <svg width="100%" viewBox={`0 0 ${CHART_W} ${CHART_H}`} className="bg-base-300">
      {/* Grid */}
      {yTicks.map((v, i) => (
        <line
          key={i}
          x1={PAD.left}
          x2={CHART_W - PAD.right}
          y1={yScale(v)}
          y2={yScale(v)}
          stroke="currentColor"
          strokeOpacity={0.1}
        />
      ))}
      {yTicks.map((v, i) => (
        <text key={i} x={PAD.left - 8} y={yScale(v) + 4} textAnchor="end" fill="currentColor" fontSize="10">
          ${formatCompact(v)}
        </text>
      ))}
      {xTicks.map((d, i) => (
        <text
          key={i}
          x={xScale(d * SECONDS_IN_DAY)}
          y={CHART_H - 8}
          textAnchor="middle"
          fill="currentColor"
          fontSize="10"
        >
          {d.toFixed(maxDays < 3 ? 1 : 0)}d
        </text>
      ))}

      {/* Zero line */}
      {showZero && (
        <line
          x1={PAD.left}
          x2={CHART_W - PAD.right}
          y1={zeroY}
          y2={zeroY}
          stroke="currentColor"
          strokeOpacity={0.3}
          strokeDasharray="4,4"
        />
      )}

      {/* LP extraction shaded region */}
      <path d={fillPath} fill="#5decf0" fillOpacity={0.1} />

      {/* Fair value line */}
      <path d={fairValuePath} fill="none" stroke="#ffcf72" strokeWidth="2" strokeDasharray="6,4" />

      {/* Settlement line */}
      <path d={settlementPath} fill="none" stroke="#5decf0" strokeWidth="2" />

      {/* Fee line */}
      <path d={feePath} fill="none" stroke="#ff8863" strokeWidth="1.5" strokeDasharray="4,3" />

      {/* Comparison settlement */}
      {compResult && (
        <path
          d={buildPath(compResult.exitPoints, p => p.settlementAmount)}
          fill="none"
          stroke="#34eeb6"
          strokeWidth="2"
          strokeDasharray="4,2"
        />
      )}

      {/* Forfeiture markers */}
      {points
        .filter((p, i) => p.projectedFavorsBuyer && (i === 0 || !points[i - 1].projectedFavorsBuyer))
        .map((p, i) => (
          <line
            key={i}
            x1={xScale(p.exitTime)}
            x2={xScale(p.exitTime)}
            y1={PAD.top}
            y2={PAD.top + PLOT_H}
            stroke="#a78bfa"
            strokeWidth="1"
            strokeDasharray="2,4"
            strokeOpacity={0.5}
          />
        ))}

      {/* Legend */}
      {(() => {
        const items: { color: string; label: string; dashed?: boolean }[] = [
          { color: "#5decf0", label: "Settlement Amount" },
          { color: "#ffcf72", label: "Fair Value", dashed: true },
          { color: "#ff8863", label: "Exit Fee", dashed: true },
        ];
        if (compResult) items.push({ color: "#34eeb6", label: "Settlement (B)", dashed: true });
        return items.map((item, idx) => {
          const y = PAD.top + 4 + idx * 14;
          return (
            <g key={idx}>
              <line
                x1={PAD.left + 10}
                y1={y + 4}
                x2={PAD.left + 18}
                y2={y + 4}
                stroke={item.color}
                strokeWidth="2"
                strokeDasharray={item.dashed ? "4,2" : "none"}
              />
              <text x={PAD.left + 22} y={y + 8} fill="currentColor" fontSize="10">
                {item.label}
              </text>
            </g>
          );
        });
      })()}
    </svg>
  );
}

function ExtractionChart({ result, compResult }: { result: SimulationResult; compResult: SimulationResult | null }) {
  const points = result.exitPoints;
  const maxTime = points[points.length - 1]?.exitTime || 1;

  const allValues = [...points.map(p => p.lpExtraction), ...points.map(p => p.forfeitureAmount)];
  if (compResult) allValues.push(...compResult.exitPoints.map(p => p.lpExtraction));

  const minVal = Math.min(...allValues, 0);
  const maxVal = Math.max(...allValues, 1);
  const range = maxVal - minVal || 1;
  const padded = range * 0.1;

  const xScale = (t: number) => PAD.left + (t / maxTime) * PLOT_W;
  const yScale = (v: number) => PAD.top + PLOT_H - ((v - (minVal - padded)) / (range + padded * 2)) * PLOT_H;

  const buildPath = (pts: ExitPoint[], accessor: (p: ExitPoint) => number) =>
    pts.map((p, i) => `${i === 0 ? "M" : "L"} ${xScale(p.exitTime)} ${yScale(accessor(p))}`).join(" ");

  // Fill below LP extraction line to zero
  const zeroY = yScale(0);
  const extractionFill =
    points.map((p, i) => `${i === 0 ? "M" : "L"} ${xScale(p.exitTime)} ${yScale(p.lpExtraction)}`).join(" ") +
    ` L ${xScale(points[points.length - 1].exitTime)} ${zeroY}` +
    ` L ${xScale(points[0].exitTime)} ${zeroY} Z`;

  const yMin = minVal - padded;
  const yMax = maxVal + padded;
  const yTicks = Array.from({ length: 6 }, (_, i) => yMin + ((yMax - yMin) * i) / 5);
  const maxDays = maxTime / SECONDS_IN_DAY;
  const xTickCount = Math.min(Math.ceil(maxDays), 10);
  const xTicks = Array.from({ length: xTickCount + 1 }, (_, i) => (maxDays * i) / xTickCount);

  return (
    <svg width="100%" viewBox={`0 0 ${CHART_W} ${CHART_H}`} className="bg-base-300">
      {yTicks.map((v, i) => (
        <line
          key={i}
          x1={PAD.left}
          x2={CHART_W - PAD.right}
          y1={yScale(v)}
          y2={yScale(v)}
          stroke="currentColor"
          strokeOpacity={0.1}
        />
      ))}
      {yTicks.map((v, i) => (
        <text key={i} x={PAD.left - 8} y={yScale(v) + 4} textAnchor="end" fill="currentColor" fontSize="10">
          ${formatCompact(v)}
        </text>
      ))}
      {xTicks.map((d, i) => (
        <text
          key={i}
          x={xScale(d * SECONDS_IN_DAY)}
          y={CHART_H - 8}
          textAnchor="middle"
          fill="currentColor"
          fontSize="10"
        >
          {d.toFixed(maxDays < 3 ? 1 : 0)}d
        </text>
      ))}

      {/* Zero line */}
      <line
        x1={PAD.left}
        x2={CHART_W - PAD.right}
        y1={zeroY}
        y2={zeroY}
        stroke="currentColor"
        strokeOpacity={0.3}
        strokeDasharray="4,4"
      />

      {/* LP extraction fill */}
      <path d={extractionFill} fill="#34eeb6" fillOpacity={0.15} />

      {/* LP extraction line */}
      <path d={buildPath(points, p => p.lpExtraction)} fill="none" stroke="#34eeb6" strokeWidth="2" />

      {/* Forfeiture line */}
      <path
        d={buildPath(points, p => p.forfeitureAmount)}
        fill="none"
        stroke="#a78bfa"
        strokeWidth="1.5"
        strokeDasharray="4,3"
      />

      {/* Comparison */}
      {compResult && (
        <path
          d={buildPath(compResult.exitPoints, p => p.lpExtraction)}
          fill="none"
          stroke="#ffcf72"
          strokeWidth="2"
          strokeDasharray="4,2"
        />
      )}

      {/* Legend */}
      {(() => {
        const items: { color: string; label: string; dashed?: boolean }[] = [
          { color: "#34eeb6", label: "LP Extraction" },
          { color: "#a78bfa", label: "Forfeiture Amount", dashed: true },
        ];
        if (compResult) items.push({ color: "#ffcf72", label: "LP Extraction (B)", dashed: true });
        return items.map((item, idx) => {
          const y = PAD.top + 4 + idx * 14;
          return (
            <g key={idx}>
              <line
                x1={PAD.left + 10}
                y1={y + 4}
                x2={PAD.left + 18}
                y2={y + 4}
                stroke={item.color}
                strokeWidth="2"
                strokeDasharray={item.dashed ? "4,2" : "none"}
              />
              <text x={PAD.left + 22} y={y + 8} fill="currentColor" fontSize="10">
                {item.label}
              </text>
            </g>
          );
        });
      })()}
    </svg>
  );
}

function FairnessChart({ result, compResult }: { result: SimulationResult; compResult: SimulationResult | null }) {
  const points = result.exitPoints;
  const maxTime = points[points.length - 1]?.exitTime || 1;

  // Buyer discount % = (fairValue - settlement) / |fairValue| * 100
  const discounts = points.map(p =>
    Math.abs(p.fairValue) > 0.01 ? ((p.fairValue - p.settlementAmount) / Math.abs(p.fairValue)) * 100 : 0,
  );
  const compDiscounts = compResult
    ? compResult.exitPoints.map(p =>
        Math.abs(p.fairValue) > 0.01 ? ((p.fairValue - p.settlementAmount) / Math.abs(p.fairValue)) * 100 : 0,
      )
    : [];

  const allDiscounts = [...discounts, ...compDiscounts];
  const minVal = Math.min(...allDiscounts, 0);
  const maxVal = Math.max(...allDiscounts, 1);
  const range = maxVal - minVal || 1;
  const padded = range * 0.1;

  const xScale = (t: number) => PAD.left + (t / maxTime) * PLOT_W;
  const yScale = (v: number) => PAD.top + PLOT_H - ((v - (minVal - padded)) / (range + padded * 2)) * PLOT_H;

  const discountPath = points
    .map((p, i) => `${i === 0 ? "M" : "L"} ${xScale(p.exitTime)} ${yScale(discounts[i])}`)
    .join(" ");

  const yMin = minVal - padded;
  const yMax = maxVal + padded;
  const yTicks = Array.from({ length: 6 }, (_, i) => yMin + ((yMax - yMin) * i) / 5);
  const maxDays = maxTime / SECONDS_IN_DAY;
  const xTickCount = Math.min(Math.ceil(maxDays), 10);
  const xTicks = Array.from({ length: xTickCount + 1 }, (_, i) => (maxDays * i) / xTickCount);

  // Color forfeiture zones
  const forfeitureZones: { start: number; end: number }[] = [];
  let zoneStart: number | null = null;
  for (let i = 0; i < points.length; i++) {
    if (points[i].projectedFavorsBuyer && zoneStart === null) {
      zoneStart = points[i].exitTime;
    } else if (!points[i].projectedFavorsBuyer && zoneStart !== null) {
      forfeitureZones.push({ start: zoneStart, end: points[i - 1].exitTime });
      zoneStart = null;
    }
  }
  if (zoneStart !== null) forfeitureZones.push({ start: zoneStart, end: points[points.length - 1].exitTime });

  return (
    <svg width="100%" viewBox={`0 0 ${CHART_W} ${CHART_H}`} className="bg-base-300">
      {yTicks.map((v, i) => (
        <line
          key={i}
          x1={PAD.left}
          x2={CHART_W - PAD.right}
          y1={yScale(v)}
          y2={yScale(v)}
          stroke="currentColor"
          strokeOpacity={0.1}
        />
      ))}
      {yTicks.map((v, i) => (
        <text key={i} x={PAD.left - 8} y={yScale(v) + 4} textAnchor="end" fill="currentColor" fontSize="10">
          {v.toFixed(1)}%
        </text>
      ))}
      {xTicks.map((d, i) => (
        <text
          key={i}
          x={xScale(d * SECONDS_IN_DAY)}
          y={CHART_H - 8}
          textAnchor="middle"
          fill="currentColor"
          fontSize="10"
        >
          {d.toFixed(maxDays < 3 ? 1 : 0)}d
        </text>
      ))}

      {/* Zero line */}
      <line
        x1={PAD.left}
        x2={CHART_W - PAD.right}
        y1={yScale(0)}
        y2={yScale(0)}
        stroke="currentColor"
        strokeOpacity={0.3}
        strokeDasharray="4,4"
      />

      {/* Forfeiture zones */}
      {forfeitureZones.map((zone, i) => (
        <rect
          key={i}
          x={xScale(zone.start)}
          y={PAD.top}
          width={xScale(zone.end) - xScale(zone.start)}
          height={PLOT_H}
          fill="#a78bfa"
          fillOpacity={0.08}
        />
      ))}

      {/* Buyer discount line */}
      <path d={discountPath} fill="none" stroke="#5decf0" strokeWidth="2" />

      {/* Comparison */}
      {compResult && (
        <path
          d={compResult.exitPoints
            .map((p, i) => `${i === 0 ? "M" : "L"} ${xScale(p.exitTime)} ${yScale(compDiscounts[i])}`)
            .join(" ")}
          fill="none"
          stroke="#ffcf72"
          strokeWidth="2"
          strokeDasharray="4,2"
        />
      )}

      {/* Legend */}
      {(() => {
        const items: { color: string; label: string; dashed?: boolean }[] = [
          { color: "#5decf0", label: "Buyer Discount from Fair Value (%)" },
        ];
        if (forfeitureZones.length > 0) items.push({ color: "#a78bfa", label: "Forfeiture Zone" });
        if (compResult) items.push({ color: "#ffcf72", label: "Buyer Discount (B)", dashed: true });
        return items.map((item, idx) => {
          const y = PAD.top + 4 + idx * 14;
          return (
            <g key={idx}>
              {item.label === "Forfeiture Zone" ? (
                <rect x={PAD.left + 10} y={y} width="8" height="8" fill={item.color} fillOpacity={0.3} />
              ) : (
                <line
                  x1={PAD.left + 10}
                  y1={y + 4}
                  x2={PAD.left + 18}
                  y2={y + 4}
                  stroke={item.color}
                  strokeWidth="2"
                  strokeDasharray={item.dashed ? "4,2" : "none"}
                />
              )}
              <text x={PAD.left + 22} y={y + 8} fill="currentColor" fontSize="10">
                {item.label}
              </text>
            </g>
          );
        });
      })()}
    </svg>
  );
}

// ============ Helpers ============

function formatCompact(n: number): string {
  if (Math.abs(n) >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
  if (Math.abs(n) >= 1_000) return (n / 1_000).toFixed(1) + "K";
  return n.toFixed(0);
}

function formatUSD(n: number): string {
  return n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });
}

function formatDays(seconds: number): string {
  const days = seconds / SECONDS_IN_DAY;
  return days < 1 ? `${(days * 24).toFixed(1)}h` : `${days.toFixed(1)}d`;
}

// ============ Page Component ============

const EarlyExitSimulatorPage: NextPage = () => {
  // Market parameters
  const [baseRate, setBaseRate] = useState("5.0");
  const [swapTermDays, setSwapTermDays] = useState("7");
  const [notional, setNotional] = useState("100000");
  const [utilFee, setUtilFee] = useState("1.0");
  const [riskPremium, setRiskPremium] = useState("0.5");
  const [rateType, setRateType] = useState<RateType>("BUY_FIXED");

  // Early exit parameters
  const [earlyExitFee, setEarlyExitFee] = useState("5");
  const [discountFactor, setDiscountFactor] = useState("80");

  // Scenario
  const [scenario, setScenario] = useState<Scenario>("linear");
  const [scenarioTargetRate, setScenarioTargetRate] = useState("12.0");
  const [scenarioVolatility, setScenarioVolatility] = useState("3.0");
  const [scenarioStepTime, setScenarioStepTime] = useState("50");
  const [scenarioStepRate, setScenarioStepRate] = useState("15.0");
  const [scenarioSeed, setScenarioSeed] = useState("42");

  // Comparison
  const [compEnabled, setCompEnabled] = useState(false);
  const [compEarlyExitFee, setCompEarlyExitFee] = useState("10");
  const [compDiscountFactor, setCompDiscountFactor] = useState("90");

  // Chart view
  const [viewMode, setViewMode] = useState<"settlement" | "extraction" | "fairness">("settlement");

  const params: SimulationParams = useMemo(
    () => ({
      baseRate: parseFloat(baseRate) / 100 || 0,
      swapTermSeconds: (parseFloat(swapTermDays) || 1) * SECONDS_IN_DAY,
      notional: parseFloat(notional) || 0,
      utilFee: parseFloat(utilFee) / 100 || 0,
      riskPremium: parseFloat(riskPremium) / 100 || 0,
      rateType,
      scenario,
      scenarioTargetRate: parseFloat(scenarioTargetRate) / 100 || 0,
      scenarioVolatility: parseFloat(scenarioVolatility) / 100 || 0,
      scenarioStepTime: parseFloat(scenarioStepTime) || 50,
      scenarioStepRate: parseFloat(scenarioStepRate) / 100 || 0,
      scenarioSeed: Number.isNaN(parseInt(scenarioSeed)) ? 42 : parseInt(scenarioSeed),
      earlyExitFee: parseFloat(earlyExitFee) / 100 || 0,
      earlyExitDiscountFactor: parseFloat(discountFactor) / 100 || 0,
    }),
    [
      baseRate,
      swapTermDays,
      notional,
      utilFee,
      riskPremium,
      rateType,
      scenario,
      scenarioTargetRate,
      scenarioVolatility,
      scenarioStepTime,
      scenarioStepRate,
      scenarioSeed,
      earlyExitFee,
      discountFactor,
    ],
  );

  const compParams: SimulationParams = useMemo(
    () => ({
      ...params,
      earlyExitFee: parseFloat(compEarlyExitFee) / 100 || 0,
      earlyExitDiscountFactor: parseFloat(compDiscountFactor) / 100 || 0,
    }),
    [params, compEarlyExitFee, compDiscountFactor],
  );

  const result = useMemo(() => runSimulation(params), [params]);
  const compResult = useMemo(() => (compEnabled ? runSimulation(compParams) : null), [compEnabled, compParams]);

  // Sample timeline rows
  const timelineRows = useMemo(() => {
    const pts = result.exitPoints;
    const sampleSize = 20;
    const interval = Math.max(1, Math.floor(pts.length / sampleSize));
    return pts.filter((_, i) => i % interval === 0 || i === pts.length - 1);
  }, [result]);

  return (
    <div className="container mx-auto px-4 py-8">
      {/* Header */}
      <div className="mb-8">
        <h1 className="text-4xl font-bold mb-2">Early Exit Fee Simulator</h1>
        <p className="text-base-content/60">
          Explore how early exit fee and discount factor parameters affect settlement outcomes. Optimize LP protection
          and buyer fairness under different rate scenarios.
        </p>
      </div>

      {/* Market Parameters */}
      <div className="card bg-base-200 mb-6">
        <div className="card-body">
          <h2 className="card-title text-lg mb-4">Market Parameters</h2>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-4">
            <label className="form-control">
              <div className="label">
                <span className="label-text">Base Rate (%)</span>
              </div>
              <input
                type="number"
                step="0.1"
                value={baseRate}
                onChange={e => setBaseRate(e.target.value)}
                className="input input-bordered input-sm w-full"
              />
            </label>
            <label className="form-control">
              <div className="label">
                <span className="label-text">Swap Term (days)</span>
              </div>
              <input
                type="number"
                step="1"
                min="1"
                value={swapTermDays}
                onChange={e => setSwapTermDays(e.target.value)}
                className="input input-bordered input-sm w-full"
              />
            </label>
            <label className="form-control">
              <div className="label">
                <span className="label-text">Notional ($)</span>
              </div>
              <input
                type="number"
                step="1000"
                value={notional}
                onChange={e => setNotional(e.target.value)}
                className="input input-bordered input-sm w-full"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-4">
            <label className="form-control">
              <div className="label">
                <span className="label-text">Util Fee (%)</span>
              </div>
              <input
                type="number"
                step="0.1"
                value={utilFee}
                onChange={e => setUtilFee(e.target.value)}
                className="input input-bordered input-sm w-full"
              />
            </label>
            <label className="form-control">
              <div className="label">
                <span className="label-text">Risk Premium (%)</span>
              </div>
              <input
                type="number"
                step="0.1"
                value={riskPremium}
                onChange={e => setRiskPremium(e.target.value)}
                className="input input-bordered input-sm w-full"
              />
            </label>
            <label className="form-control">
              <div className="label">
                <span className="label-text">Rate Type</span>
              </div>
              <select
                value={rateType}
                onChange={e => setRateType(e.target.value as RateType)}
                className="select select-bordered select-sm w-full"
              >
                <option value="BUY_FIXED">BUY_FIXED</option>
                <option value="BUY_FLOATING">BUY_FLOATING</option>
              </select>
            </label>
          </div>

          {/* Early exit parameters */}
          <div className="bg-base-300 p-4 mt-2">
            <h3 className="font-semibold mb-3">Early Exit Parameters{compEnabled ? " (Config A)" : ""}</h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <label className="form-control">
                <div className="label">
                  <span className="label-text">Early Exit Fee (%)</span>
                  <span className="label-text-alt">{earlyExitFee}%</span>
                </div>
                <input
                  type="range"
                  min="0"
                  max="20"
                  step="0.5"
                  value={earlyExitFee}
                  onChange={e => setEarlyExitFee(e.target.value)}
                  className="range range-primary range-sm"
                />
                <input
                  type="number"
                  step="0.5"
                  min="0"
                  max="100"
                  value={earlyExitFee}
                  onChange={e => setEarlyExitFee(e.target.value)}
                  className="input input-bordered input-sm w-full mt-2"
                />
              </label>
              <label className="form-control">
                <div className="label">
                  <span className="label-text">Discount Factor (%)</span>
                  <span className="label-text-alt">{discountFactor}%</span>
                </div>
                <input
                  type="range"
                  min="0"
                  max="100"
                  step="5"
                  value={discountFactor}
                  onChange={e => setDiscountFactor(e.target.value)}
                  className="range range-primary range-sm"
                />
                <input
                  type="number"
                  step="5"
                  min="0"
                  max="100"
                  value={discountFactor}
                  onChange={e => setDiscountFactor(e.target.value)}
                  className="input input-bordered input-sm w-full mt-2"
                />
              </label>
            </div>
            <div className="mt-3 flex gap-2">
              {parseFloat(earlyExitFee) <= 20 ? (
                <span className="badge badge-success">Fee {earlyExitFee}% (valid)</span>
              ) : (
                <span className="badge badge-warning">Fee {earlyExitFee}% (high)</span>
              )}
              <span className="badge badge-info">Discount {discountFactor}%</span>
            </div>
          </div>

          {/* Comparison toggle */}
          <div className="mt-4">
            <button
              className={`btn btn-sm ${compEnabled ? "btn-active btn-secondary" : "btn-outline"}`}
              onClick={() => setCompEnabled(!compEnabled)}
            >
              {compEnabled ? "Disable Comparison" : "Compare Parameters"}
            </button>
          </div>

          {compEnabled && (
            <div className="bg-base-300 p-4 mt-4 border-l-4 border-warning">
              <h3 className="font-semibold mb-3">Config B</h3>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <label className="form-control">
                  <div className="label">
                    <span className="label-text">Exit Fee B (%)</span>
                    <span className="label-text-alt">{compEarlyExitFee}%</span>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="20"
                    step="0.5"
                    value={compEarlyExitFee}
                    onChange={e => setCompEarlyExitFee(e.target.value)}
                    className="range range-warning range-sm"
                  />
                  <input
                    type="number"
                    step="0.5"
                    min="0"
                    max="100"
                    value={compEarlyExitFee}
                    onChange={e => setCompEarlyExitFee(e.target.value)}
                    className="input input-bordered input-sm w-full mt-2"
                  />
                </label>
                <label className="form-control">
                  <div className="label">
                    <span className="label-text">Discount Factor B (%)</span>
                    <span className="label-text-alt">{compDiscountFactor}%</span>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="100"
                    step="5"
                    value={compDiscountFactor}
                    onChange={e => setCompDiscountFactor(e.target.value)}
                    className="range range-warning range-sm"
                  />
                  <input
                    type="number"
                    step="5"
                    min="0"
                    max="100"
                    value={compDiscountFactor}
                    onChange={e => setCompDiscountFactor(e.target.value)}
                    className="input input-bordered input-sm w-full mt-2"
                  />
                </label>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Rate Scenario */}
      <div className="card bg-base-200 mb-6">
        <div className="card-body">
          <h2 className="card-title text-lg mb-4">Rate Scenario</h2>

          <div className="flex flex-wrap gap-2 mb-2">
            {(["constant", "linear", "volatile", "step", "average"] as Scenario[]).map(s => (
              <button
                key={s}
                className={`btn btn-sm ${scenario === s ? "btn-primary" : "btn-outline"}`}
                onClick={() => setScenario(s)}
              >
                {s === "constant"
                  ? "Constant"
                  : s === "linear"
                    ? "Linear Drift"
                    : s === "volatile"
                      ? "Volatile"
                      : s === "step"
                        ? "Step Change"
                        : "Average Rate"}
              </button>
            ))}
          </div>

          <p className="text-sm text-base-content/50 mb-4">
            {scenario === "constant" &&
              "Floating rate stays equal to the base rate. With no rate differential, early exit settlements should be near zero."}
            {scenario === "linear" &&
              "Floating rate drifts linearly from base to target. Shows how early exit outcomes change as rates diverge over time."}
            {scenario === "volatile" &&
              "Random rate fluctuations. Useful for stress-testing early exit fairness under realistic conditions."}
            {scenario === "step" &&
              "Sudden rate jump. Tests how the TWAR-based accrual and projected rate interact at the exit point."}
            {scenario === "average" &&
              "Constant floating rate at your chosen value. Isolates the effect of rate level on early exit economics."}
          </p>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {scenario === "average" && (
              <label className="form-control">
                <div className="label">
                  <span className="label-text">Average Floating Rate (%)</span>
                </div>
                <input
                  type="number"
                  step="0.5"
                  value={scenarioTargetRate}
                  onChange={e => setScenarioTargetRate(e.target.value)}
                  className="input input-bordered input-sm w-full"
                />
              </label>
            )}
            {scenario === "linear" && (
              <label className="form-control">
                <div className="label">
                  <span className="label-text">Target Rate at Expiry (%)</span>
                </div>
                <input
                  type="number"
                  step="0.5"
                  value={scenarioTargetRate}
                  onChange={e => setScenarioTargetRate(e.target.value)}
                  className="input input-bordered input-sm w-full"
                />
              </label>
            )}
            {scenario === "volatile" && (
              <>
                <label className="form-control">
                  <div className="label">
                    <span className="label-text">Annualized Volatility (%)</span>
                  </div>
                  <input
                    type="number"
                    step="0.5"
                    value={scenarioVolatility}
                    onChange={e => setScenarioVolatility(e.target.value)}
                    className="input input-bordered input-sm w-full"
                  />
                </label>
                <label className="form-control">
                  <div className="label">
                    <span className="label-text">Random Seed</span>
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="number"
                      value={scenarioSeed}
                      onChange={e => setScenarioSeed(e.target.value)}
                      className="input input-bordered input-sm flex-1"
                    />
                    <button
                      className="btn btn-sm btn-outline"
                      onClick={() => setScenarioSeed(String(Math.floor(Math.random() * 10000)))}
                    >
                      Reseed
                    </button>
                  </div>
                </label>
              </>
            )}
            {scenario === "step" && (
              <>
                <label className="form-control">
                  <div className="label">
                    <span className="label-text">Step Time (% of term)</span>
                  </div>
                  <input
                    type="number"
                    step="5"
                    min="1"
                    max="99"
                    value={scenarioStepTime}
                    onChange={e => setScenarioStepTime(e.target.value)}
                    className="input input-bordered input-sm w-full"
                  />
                </label>
                <label className="form-control">
                  <div className="label">
                    <span className="label-text">Rate After Step (%)</span>
                  </div>
                  <input
                    type="number"
                    step="0.5"
                    value={scenarioStepRate}
                    onChange={e => setScenarioStepRate(e.target.value)}
                    className="input input-bordered input-sm w-full"
                  />
                </label>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Key Metrics */}
      <div className="stats stats-vertical lg:stats-horizontal shadow bg-base-200 w-full mb-6">
        <div className="stat">
          <div className="stat-title">Max LP Extraction</div>
          <div className="stat-value text-primary text-lg">{formatUSD(result.maxLpExtraction)}</div>
          {compResult && <div className="stat-desc text-warning">B: {formatUSD(compResult.maxLpExtraction)}</div>}
        </div>
        <div className="stat">
          <div className="stat-title">Avg Fee Collected</div>
          <div className="stat-value text-success text-lg">{formatUSD(result.avgFeeCollected)}</div>
          {compResult && <div className="stat-desc text-warning">B: {formatUSD(compResult.avgFeeCollected)}</div>}
        </div>
        <div className="stat">
          <div className="stat-title">Avg Buyer Discount</div>
          <div className="stat-value text-lg">{result.avgBuyerDiscount.toFixed(1)}%</div>
          {compResult && <div className="stat-desc text-warning">B: {compResult.avgBuyerDiscount.toFixed(1)}%</div>}
        </div>
        <div className="stat">
          <div className="stat-title">Forfeiture Events</div>
          <div className="stat-value text-warning text-lg">
            {result.forfeitureCount}/{result.exitPoints.length}
          </div>
          {compResult && (
            <div className="stat-desc text-warning">
              B: {compResult.forfeitureCount}/{compResult.exitPoints.length}
            </div>
          )}
        </div>
      </div>

      {/* Comparison Delta Banner */}
      {compEnabled && compResult && (
        <div className="alert bg-base-200 mb-6">
          <div className="flex flex-wrap gap-4 text-sm">
            <span>
              LP extraction diff: <strong>{formatUSD(compResult.maxLpExtraction - result.maxLpExtraction)}</strong>
            </span>
            <span>
              Fee diff: <strong>{formatUSD(compResult.avgFeeCollected - result.avgFeeCollected)}/avg</strong>
            </span>
            <span>
              Buyer discount diff:{" "}
              <strong>{(compResult.avgBuyerDiscount - result.avgBuyerDiscount).toFixed(1)}pp</strong>
            </span>
          </div>
        </div>
      )}

      {/* Chart */}
      <div className="card bg-base-200 mb-6">
        <div className="card-body">
          <div className="flex items-center justify-between mb-2">
            <h2 className="card-title text-lg">
              {viewMode === "settlement"
                ? "Settlement vs Fair Value"
                : viewMode === "extraction"
                  ? "LP Extraction Over Time"
                  : "Buyer Discount from Fair Value"}
            </h2>
            <div className="flex gap-2">
              <button
                className={`btn btn-xs ${viewMode === "settlement" ? "btn-primary" : "btn-outline"}`}
                onClick={() => setViewMode("settlement")}
              >
                Settlement
              </button>
              <button
                className={`btn btn-xs ${viewMode === "extraction" ? "btn-primary" : "btn-outline"}`}
                onClick={() => setViewMode("extraction")}
              >
                LP Extraction
              </button>
              <button
                className={`btn btn-xs ${viewMode === "fairness" ? "btn-primary" : "btn-outline"}`}
                onClick={() => setViewMode("fairness")}
              >
                Fairness
              </button>
            </div>
          </div>
          {viewMode === "settlement" && <SettlementChart result={result} compResult={compResult} />}
          {viewMode === "extraction" && <ExtractionChart result={result} compResult={compResult} />}
          {viewMode === "fairness" && <FairnessChart result={result} compResult={compResult} />}
        </div>
      </div>

      {/* Timeline Table */}
      <div className="collapse collapse-arrow bg-base-200 mb-6">
        <input type="checkbox" />
        <div className="collapse-title font-medium">Exit Timeline ({timelineRows.length} samples)</div>
        <div className="collapse-content overflow-x-auto">
          <table className="table table-zebra table-xs">
            <thead>
              <tr>
                <th>Exit Time</th>
                <th>Rate</th>
                <th>TWAR</th>
                <th>Settlement</th>
                <th>Fair Value</th>
                <th>LP Extraction</th>
                <th>Fee</th>
                <th>Forfeiture</th>
              </tr>
            </thead>
            <tbody>
              {timelineRows.map((point, i) => (
                <tr key={i} className={point.projectedFavorsBuyer ? "text-warning" : ""}>
                  <td>{formatDays(point.exitTime)}</td>
                  <td>{(point.currentRate * 100).toFixed(3)}%</td>
                  <td>{(point.derivedFloatingRate * 100).toFixed(3)}%</td>
                  <td className={point.buyerOwes ? "text-error" : "text-success"}>
                    {formatUSD(point.settlementAmount)}
                  </td>
                  <td>{formatUSD(point.fairValue)}</td>
                  <td>{formatUSD(point.lpExtraction)}</td>
                  <td>{formatUSD(point.earlyExitFeeAmount)}</td>
                  <td>{point.projectedFavorsBuyer ? formatUSD(point.forfeitureAmount) : "-"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Info */}
      <div className="alert bg-base-200">
        <div>
          <h3 className="font-bold mb-2">How This Works</h3>
          <p className="text-sm text-base-content/70">
            This simulator replicates the early exit settlement logic from Utils.sol. For each potential exit time it
            calculates: (1) accrued payments based on the TWAR-derived floating rate, (2) projected remaining payments
            using the base rate (from the base swap rate oracle, not the actual floating rate), (3) applies the discount
            factor to remaining payments, (4) checks asymmetric forfeiture &mdash; if projected remaining favors the
            buyer, they forfeit all gains and settle only accrued; if it favors the pool, buyer must pay accrued +
            discounted remaining, (5) applies the early exit fee on the net obligation. &ldquo;Fair value&rdquo; is the
            swap&apos;s true mark-to-market without fees, discounts, or forfeiture. &ldquo;LP extraction&rdquo; shows
            how much value LPs gain from the early exit mechanism vs fair settlement.
          </p>
        </div>
      </div>
    </div>
  );
};

export default EarlyExitSimulatorPage;
