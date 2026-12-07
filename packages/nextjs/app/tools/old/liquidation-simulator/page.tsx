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
  leverageMultiplier: number;
  liquidationIncentive: number;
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
  indexUpdateInterval: number; // seconds between floating index updates (simulates crank frequency)
}

interface TimeStep {
  time: number;
  rate: number;
  floatingIndex: number;
  derivedFloatingRate: number;
  fixedPayment: number;
  floatingPayment: number;
  netObligation: number;
  buyerOwes: boolean;
  isBuyerLiquidatable: boolean;
  isPoolLiquidatable: boolean;
}

interface LiquidationEvent {
  time: number;
  rate: number;
  party: "buyer" | "pool";
  netObligation: number;
  liquidatorReward: number;
  winnerRecovery: number;
}

interface SimulationResult {
  timeSteps: TimeStep[];
  buyerCollateral: number;
  poolCollateral: number;
  liquidationEvent: LiquidationEvent | null;
  thresholdIncentiveValid: boolean;
  swapRate: number;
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

// Box-Muller transform for normal distribution
function normalRandom(rng: () => number): number {
  const u1 = rng();
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1 || 1e-10)) * Math.cos(2 * Math.PI * u2);
}

// ============ Simulation Engine ============

function effectiveRate(rate: number): number {
  return Math.max(Math.abs(rate), MIN_RATE);
}

function calculateBuyerCollateral(
  notional: number,
  baseRate: number,
  utilFee: number,
  riskPremium: number,
  termSeconds: number,
  threshold: number,
): number {
  const collateralRate = effectiveRate(baseRate) + utilFee + riskPremium;
  const rateTimeFraction = (collateralRate * termSeconds) / SECONDS_IN_YEAR;
  return (notional * rateTimeFraction) / threshold;
}

function calculateLPCollateral(notional: number, baseRate: number, termSeconds: number, threshold: number): number {
  const rateTimeFraction = (effectiveRate(baseRate) * termSeconds) / SECONDS_IN_YEAR;
  return (notional * rateTimeFraction) / threshold;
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

function runSimulation(params: SimulationParams): SimulationResult {
  const numSteps = 200;
  const rateSeries = generateRateSeries(params, numSteps);

  const buyerCollateral = calculateBuyerCollateral(
    params.notional,
    params.baseRate,
    params.utilFee,
    params.riskPremium,
    params.swapTermSeconds,
    params.leverageMultiplier,
  );

  const poolCollateral = calculateLPCollateral(
    params.notional,
    params.baseRate,
    params.swapTermSeconds,
    params.leverageMultiplier,
  );

  // For BUY_FIXED: swapRate = baseRate + utilFee + riskPremium (the fixed rate buyer pays)
  // For BUY_FLOATING: the fixed leg uses baseRate
  const swapRate =
    params.rateType === "BUY_FIXED" ? params.baseRate + params.utilFee + params.riskPremium : params.baseRate;

  // Build floating index (only compounds at update interval boundaries, simulating crank frequency)
  const updateInterval = params.indexUpdateInterval;
  let currentIndex = 1.0;
  let lastUpdateTime = 0;
  const indexSeries: number[] = [currentIndex];
  for (let i = 1; i < rateSeries.length; i++) {
    const time = rateSeries[i].time;
    if (time >= lastUpdateTime + updateInterval) {
      // Compound all elapsed time since last update using the rate at the previous step
      const dt = time - lastUpdateTime;
      const rateAdjustment = (rateSeries[i - 1].rate * dt) / SECONDS_IN_YEAR;
      const multiplier = 1 + rateAdjustment;
      currentIndex = currentIndex * Math.max(multiplier, 1e-10);
      lastUpdateTime = time;
    }
    indexSeries.push(currentIndex);
  }

  const entryIndex = indexSeries[0];
  const timeSteps: TimeStep[] = [];
  let liquidationEvent: LiquidationEvent | null = null;

  for (let i = 0; i < rateSeries.length; i++) {
    const time = rateSeries[i].time;
    const rate = rateSeries[i].rate;
    const floatingIndex = indexSeries[i];

    if (time === 0) {
      timeSteps.push({
        time: 0,
        rate,
        floatingIndex,
        derivedFloatingRate: 0,
        fixedPayment: 0,
        floatingPayment: 0,
        netObligation: 0,
        buyerOwes: false,
        isBuyerLiquidatable: false,
        isPoolLiquidatable: false,
      });
      continue;
    }

    // Derive TWAR from index
    const growthFactor = floatingIndex / entryIndex - 1;
    const derivedFloatingRate = (growthFactor * SECONDS_IN_YEAR) / time;

    // Calculate payments based on rate type
    let fixedPayment: number;
    let floatingPayment: number;

    if (params.rateType === "BUY_FIXED") {
      // BUY_FIXED: buyer pays fixed (swapRate), receives floating
      // No fees in payment calc (already baked into swapRate)
      fixedPayment = (params.notional * swapRate * time) / SECONDS_IN_YEAR;
      floatingPayment = (params.notional * derivedFloatingRate * time) / SECONDS_IN_YEAR;
    } else {
      // BUY_FLOATING: buyer pays floating + fees, receives fixed (baseRate)
      fixedPayment = (params.notional * params.baseRate * time) / SECONDS_IN_YEAR;
      const floatingBase = (params.notional * derivedFloatingRate * time) / SECONDS_IN_YEAR;
      const feePortion = (params.notional * (params.utilFee + params.riskPremium) * time) / SECONDS_IN_YEAR;
      floatingPayment = floatingBase + feePortion;
    }

    // Net obligation
    const net = fixedPayment - floatingPayment;
    let buyerOwes = net > 0;
    const netObligation = Math.abs(net);

    // BUY_FLOATING inverts buyerOwes (per Utils.sol:836-839)
    if (params.rateType === "BUY_FLOATING") {
      buyerOwes = !buyerOwes;
    }

    // Liquidation check — trigger early so the liquidator's cut comes from the surplus
    const buyerTriggerThreshold = buyerCollateral * (1 - params.liquidationIncentive);
    const poolTriggerThreshold = poolCollateral * (1 - params.liquidationIncentive);
    const isBuyerLiquidatable = buyerOwes && netObligation >= buyerTriggerThreshold;
    const isPoolLiquidatable = !buyerOwes && netObligation >= poolTriggerThreshold;

    timeSteps.push({
      time,
      rate,
      floatingIndex,
      derivedFloatingRate,
      fixedPayment,
      floatingPayment,
      netObligation,
      buyerOwes,
      isBuyerLiquidatable,
      isPoolLiquidatable,
    });

    // Record first liquidation event
    if (!liquidationEvent && (isBuyerLiquidatable || isPoolLiquidatable)) {
      const party = isBuyerLiquidatable ? "buyer" : "pool";
      const collateral = party === "buyer" ? buyerCollateral : poolCollateral;
      const liquidatorReward = collateral * params.liquidationIncentive;
      liquidationEvent = {
        time,
        rate,
        party,
        netObligation,
        liquidatorReward,
        winnerRecovery: collateral - liquidatorReward,
      };
    }
  }

  return {
    timeSteps,
    buyerCollateral,
    poolCollateral,
    liquidationEvent,
    thresholdIncentiveValid: params.liquidationIncentive < 1,
    swapRate,
  };
}

// ============ Chart Component ============

const CHART_W = 800;
const CHART_H = 360;
const PAD = { top: 20, right: 20, bottom: 40, left: 70 };
const PLOT_W = CHART_W - PAD.left - PAD.right;
const PLOT_H = CHART_H - PAD.top - PAD.bottom;

function SimulationChart({
  result,
  compResult,
  viewMode,
  showFixedPayment,
  showFloatingPayment,
}: {
  result: SimulationResult;
  compResult: SimulationResult | null;
  viewMode: "obligation" | "rate";
  showFixedPayment: boolean;
  showFloatingPayment: boolean;
}) {
  const maxTime = result.timeSteps[result.timeSteps.length - 1]?.time || 1;

  if (viewMode === "rate") {
    return <RateChart result={result} compResult={compResult} maxTime={maxTime} />;
  }

  // Obligation view
  const allObligations = result.timeSteps.map(s => s.netObligation);
  const compObligations = compResult ? compResult.timeSteps.map(s => s.netObligation) : [];
  const paymentMaxes: number[] = [];
  if (showFixedPayment) paymentMaxes.push(...result.timeSteps.map(s => s.fixedPayment));
  if (showFloatingPayment) paymentMaxes.push(...result.timeSteps.map(s => s.floatingPayment));
  const maxObligation = Math.max(
    ...allObligations,
    ...compObligations,
    ...paymentMaxes,
    result.buyerCollateral,
    result.poolCollateral,
    compResult?.buyerCollateral || 0,
    compResult?.poolCollateral || 0,
  );
  const maxY = maxObligation * 1.15 || 1;

  const xScale = (t: number) => PAD.left + (t / maxTime) * PLOT_W;
  const yScale = (v: number) => PAD.top + PLOT_H - (v / maxY) * PLOT_H;

  // Build color-coded obligation segments based on who owes
  const buildSegments = (steps: TimeStep[]) => {
    const segments: { path: string; buyerOwes: boolean }[] = [];
    let currentPath = "";
    let currentOwes = steps[0]?.buyerOwes ?? false;

    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      const x = xScale(s.time);
      const y = yScale(s.netObligation);

      if (i === 0) {
        currentPath = `M ${x} ${y}`;
        continue;
      }

      if (s.buyerOwes !== currentOwes) {
        // End current segment at this point and start new one
        currentPath += ` L ${x} ${y}`;
        segments.push({ path: currentPath, buyerOwes: currentOwes });
        currentPath = `M ${x} ${y}`;
        currentOwes = s.buyerOwes;
      } else {
        currentPath += ` L ${x} ${y}`;
      }
    }
    if (currentPath) segments.push({ path: currentPath, buyerOwes: currentOwes });
    return segments;
  };

  const obligationSegments = buildSegments(result.timeSteps);
  const compPath = compResult
    ? compResult.timeSteps
        .map((s, i) => `${i === 0 ? "M" : "L"} ${xScale(s.time)} ${yScale(s.netObligation)}`)
        .join(" ")
    : "";

  // Y-axis ticks
  const yTicks = Array.from({ length: 6 }, (_, i) => (maxY * i) / 5);
  // X-axis ticks (days)
  const maxDays = maxTime / SECONDS_IN_DAY;
  const xTickCount = Math.min(Math.ceil(maxDays), 10);
  const xTicks = Array.from({ length: xTickCount + 1 }, (_, i) => (maxDays * i) / xTickCount);

  return (
    <svg width="100%" viewBox={`0 0 ${CHART_W} ${CHART_H}`} className="bg-base-300">
      {/* Grid lines */}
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

      {/* Y-axis labels */}
      {yTicks.map((v, i) => (
        <text key={i} x={PAD.left - 8} y={yScale(v) + 4} textAnchor="end" fill="currentColor" fontSize="10">
          ${formatCompact(v)}
        </text>
      ))}

      {/* X-axis labels */}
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

      {/* Buyer collateral line */}
      <line
        x1={PAD.left}
        x2={CHART_W - PAD.right}
        y1={yScale(result.buyerCollateral)}
        y2={yScale(result.buyerCollateral)}
        stroke="#34eeb6"
        strokeWidth="1.5"
        strokeDasharray="6,4"
      />
      <text
        x={CHART_W - PAD.right - 4}
        y={yScale(result.buyerCollateral) - 6}
        textAnchor="end"
        fill="#34eeb6"
        fontSize="10"
      >
        Buyer Collateral{compResult ? " (A)" : ""}
      </text>

      {/* Pool collateral line */}
      <line
        x1={PAD.left}
        x2={CHART_W - PAD.right}
        y1={yScale(result.poolCollateral)}
        y2={yScale(result.poolCollateral)}
        stroke="#60a5fa"
        strokeWidth="1.5"
        strokeDasharray="6,4"
      />
      <text
        x={CHART_W - PAD.right - 4}
        y={yScale(result.poolCollateral) + 14}
        textAnchor="end"
        fill="#60a5fa"
        fontSize="10"
      >
        Pool Collateral{compResult ? " (A)" : ""}
      </text>

      {/* Comparison collateral lines */}
      {compResult && (
        <>
          <line
            x1={PAD.left}
            x2={CHART_W - PAD.right}
            y1={yScale(compResult.buyerCollateral)}
            y2={yScale(compResult.buyerCollateral)}
            stroke="#34eeb6"
            strokeWidth="1"
            strokeDasharray="2,4"
            strokeOpacity={0.5}
          />
          <line
            x1={PAD.left}
            x2={CHART_W - PAD.right}
            y1={yScale(compResult.poolCollateral)}
            y2={yScale(compResult.poolCollateral)}
            stroke="#60a5fa"
            strokeWidth="1"
            strokeDasharray="2,4"
            strokeOpacity={0.5}
          />
        </>
      )}

      {/* Net obligation line (color-coded: green = buyer owes, blue = pool owes) */}
      {obligationSegments.map((seg, i) => (
        <path key={i} d={seg.path} fill="none" stroke={seg.buyerOwes ? "#34eeb6" : "#60a5fa"} strokeWidth="2" />
      ))}

      {/* Comparison obligation line */}
      {compResult && compPath && (
        <path d={compPath} fill="none" stroke="#ffcf72" strokeWidth="2" strokeDasharray="4,2" />
      )}

      {/* Liquidation markers */}
      {result.liquidationEvent && (
        <circle
          cx={xScale(result.liquidationEvent.time)}
          cy={yScale(result.liquidationEvent.netObligation)}
          r="5"
          fill="#ff8863"
          stroke="#ff8863"
          strokeWidth="2"
        />
      )}
      {compResult?.liquidationEvent && (
        <circle
          cx={xScale(compResult.liquidationEvent.time)}
          cy={yScale(compResult.liquidationEvent.netObligation)}
          r="5"
          fill="#ffcf72"
          stroke="#ffcf72"
          strokeWidth="2"
        />
      )}

      {/* Fixed payment line */}
      {showFixedPayment && (
        <path
          d={result.timeSteps
            .map((s, i) => `${i === 0 ? "M" : "L"} ${xScale(s.time)} ${yScale(s.fixedPayment)}`)
            .join(" ")}
          fill="none"
          stroke="#ff8863"
          strokeWidth="1.5"
          strokeDasharray="4,3"
        />
      )}

      {/* Floating payment line */}
      {showFloatingPayment && (
        <path
          d={result.timeSteps
            .map((s, i) => `${i === 0 ? "M" : "L"} ${xScale(s.time)} ${yScale(s.floatingPayment)}`)
            .join(" ")}
          fill="none"
          stroke="#a78bfa"
          strokeWidth="1.5"
          strokeDasharray="4,3"
        />
      )}

      {/* Legend */}
      {(() => {
        const legendY = PAD.top + 4;
        const items: { color: string; label: string }[] = [
          { color: "#34eeb6", label: "Buyer Owes" },
          { color: "#60a5fa", label: "Pool Owes" },
        ];
        if (compResult) items.push({ color: "#ffcf72", label: `Net Obligation (B)` });
        if (showFixedPayment) items.push({ color: "#ff8863", label: "Fixed Payment" });
        if (showFloatingPayment) items.push({ color: "#a78bfa", label: "Floating Payment" });
        return items.map((item, idx) => {
          const y = legendY + idx * 14;
          return (
            <g key={idx}>
              <rect x={PAD.left + 10} y={y} width="8" height="8" fill={item.color} />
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

function RateChart({
  result,
  compResult,
  maxTime,
}: {
  result: SimulationResult;
  compResult: SimulationResult | null;
  maxTime: number;
}) {
  const allRates = result.timeSteps.map(s => s.rate);
  const compRates = compResult ? compResult.timeSteps.map(s => s.rate) : [];
  const minRate = Math.min(...allRates, ...compRates, result.swapRate) * 0.9;
  const maxRate = Math.max(...allRates, ...compRates, result.swapRate) * 1.1;
  const range = maxRate - minRate || 0.01;

  const xScale = (t: number) => PAD.left + (t / maxTime) * PLOT_W;
  const yScale = (v: number) => PAD.top + PLOT_H - ((v - minRate) / range) * PLOT_H;

  const buildRatePath = (steps: TimeStep[]) =>
    steps.map((s, i) => `${i === 0 ? "M" : "L"} ${xScale(s.time)} ${yScale(s.rate)}`).join(" ");

  const ratePath = buildRatePath(result.timeSteps);

  const yTicks = Array.from({ length: 6 }, (_, i) => minRate + (range * i) / 5);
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
          {(v * 100).toFixed(1)}%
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

      {/* Base/swap rate line */}
      <line
        x1={PAD.left}
        x2={CHART_W - PAD.right}
        y1={yScale(result.swapRate)}
        y2={yScale(result.swapRate)}
        stroke="#34eeb6"
        strokeWidth="1.5"
        strokeDasharray="6,4"
      />
      <text x={CHART_W - PAD.right - 4} y={yScale(result.swapRate) - 6} textAnchor="end" fill="#34eeb6" fontSize="10">
        Fixed Rate ({(result.swapRate * 100).toFixed(2)}%)
      </text>

      {/* Floating rate line */}
      <path d={ratePath} fill="none" stroke="#5decf0" strokeWidth="2" />

      {/* Comparison floating rate */}
      {compResult && (
        <path
          d={buildRatePath(compResult.timeSteps)}
          fill="none"
          stroke="#ffcf72"
          strokeWidth="2"
          strokeDasharray="4,2"
        />
      )}

      {/* Liquidation markers */}
      {result.liquidationEvent && (
        <circle
          cx={xScale(result.liquidationEvent.time)}
          cy={yScale(result.liquidationEvent.rate)}
          r="5"
          fill="#ff8863"
        />
      )}

      <rect x={PAD.left + 10} y={PAD.top + 4} width="8" height="8" fill="#5decf0" />
      <text x={PAD.left + 22} y={PAD.top + 12} fill="currentColor" fontSize="10">
        Floating Rate
      </text>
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

const LiquidationSimulatorPage: NextPage = () => {
  // Market parameters
  const [baseRate, setBaseRate] = useState("5.0");
  const [swapTermDays, setSwapTermDays] = useState("7");
  const [notional, setNotional] = useState("100000");
  const [utilFee, setUtilFee] = useState("1.0");
  const [riskPremium, setRiskPremium] = useState("0.5");
  const [rateType, setRateType] = useState<RateType>("BUY_FIXED");

  // Liquidation parameters
  const [threshold, setThreshold] = useState("80");
  const [incentive, setIncentive] = useState("5");

  // Scenario
  const [scenario, setScenario] = useState<Scenario>("linear");
  const [scenarioTargetRate, setScenarioTargetRate] = useState("12.0");
  const [scenarioVolatility, setScenarioVolatility] = useState("3.0");
  const [scenarioStepTime, setScenarioStepTime] = useState("50");
  const [scenarioStepRate, setScenarioStepRate] = useState("15.0");
  const [scenarioSeed, setScenarioSeed] = useState("42");
  const [indexUpdateInterval, setIndexUpdateInterval] = useState("3600");

  // Comparison
  const [compEnabled, setCompEnabled] = useState(false);
  const [compThreshold, setCompThreshold] = useState("90");
  const [compIncentive, setCompIncentive] = useState("2");

  // Chart view
  const [viewMode, setViewMode] = useState<"obligation" | "rate">("obligation");
  const [showFixedPayment, setShowFixedPayment] = useState(false);
  const [showFloatingPayment, setShowFloatingPayment] = useState(false);

  const params: SimulationParams = useMemo(
    () => ({
      baseRate: parseFloat(baseRate) / 100 || 0,
      swapTermSeconds: (parseFloat(swapTermDays) || 1) * SECONDS_IN_DAY,
      leverageMultiplier: parseFloat(threshold) / 100 || 0.8,
      liquidationIncentive: parseFloat(incentive) / 100 || 0.05,
      notional: parseFloat(notional) || 0,
      utilFee: parseFloat(utilFee) / 100 || 0,
      riskPremium: parseFloat(riskPremium) / 100 || 0,
      rateType,
      scenario,
      scenarioTargetRate: parseFloat(scenarioTargetRate) / 100 || 0,
      scenarioVolatility: parseFloat(scenarioVolatility) / 100 || 0,
      scenarioStepTime: parseFloat(scenarioStepTime) || 50,
      scenarioStepRate: parseFloat(scenarioStepRate) / 100 || 0,
      scenarioSeed: parseInt(scenarioSeed) || 42,
      indexUpdateInterval: Math.max(1, parseInt(indexUpdateInterval) || 3600),
    }),
    [
      baseRate,
      swapTermDays,
      threshold,
      incentive,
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
      indexUpdateInterval,
    ],
  );

  const compParams: SimulationParams = useMemo(
    () => ({
      ...params,
      leverageMultiplier: parseFloat(compThreshold) / 100 || 0.9,
      liquidationIncentive: parseFloat(compIncentive) / 100 || 0.02,
    }),
    [params, compThreshold, compIncentive],
  );

  const result = useMemo(() => runSimulation(params), [params]);
  const compResult = useMemo(() => (compEnabled ? runSimulation(compParams) : null), [compEnabled, compParams]);

  // Sample timeline rows
  const timelineRows = useMemo(() => {
    const steps = result.timeSteps;
    const sampleSize = 20;
    const interval = Math.max(1, Math.floor(steps.length / sampleSize));
    return steps.filter((_, i) => i % interval === 0 || i === steps.length - 1);
  }, [result]);

  return (
    <div className="container mx-auto px-4 py-8">
      {/* Header */}
      <div className="mb-8">
        <h1 className="text-4xl font-bold mb-2">Liquidation Simulator</h1>
        <p className="text-base-content/60">
          Explore how liquidation threshold and incentive parameters affect swap outcomes under different rate
          scenarios.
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

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-4">
            <label className="form-control">
              <div className="label">
                <span className="label-text">Index Update Interval (seconds)</span>
              </div>
              <select
                value={indexUpdateInterval}
                onChange={e => setIndexUpdateInterval(e.target.value)}
                className="select select-bordered select-sm w-full"
              >
                <option value="60">Every 60s (1 min)</option>
                <option value="300">Every 300s (5 min)</option>
                <option value="900">Every 900s (15 min)</option>
                <option value="3600">Every 3600s (1 hour)</option>
                <option value="14400">Every 14400s (4 hours)</option>
                <option value="43200">Every 43200s (12 hours)</option>
                <option value="86400">Every 86400s (1 day)</option>
              </select>
            </label>
          </div>

          {/* Liquidation parameters */}
          <div className="bg-base-300 p-4 mt-2">
            <h3 className="font-semibold mb-3">Liquidation Parameters{compEnabled ? " (Config A)" : ""}</h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <label className="form-control">
                <div className="label">
                  <span className="label-text">Liquidation Threshold (%)</span>
                  <span className="label-text-alt">{threshold}%</span>
                </div>
                <input
                  type="range"
                  min="10"
                  max="1000"
                  value={threshold}
                  onChange={e => setThreshold(e.target.value)}
                  className="range range-primary range-sm"
                />
                <input
                  type="number"
                  step="1"
                  min="10"
                  max="1000"
                  value={threshold}
                  onChange={e => setThreshold(e.target.value)}
                  className="input input-bordered input-sm w-full mt-2"
                />
              </label>
              <label className="form-control">
                <div className="label">
                  <span className="label-text">Liquidation Incentive (%)</span>
                  <span className="label-text-alt">{incentive}%</span>
                </div>
                <input
                  type="range"
                  min="0"
                  max="20"
                  step="0.5"
                  value={incentive}
                  onChange={e => setIncentive(e.target.value)}
                  className="range range-primary range-sm"
                />
                <input
                  type="number"
                  step="0.5"
                  min="0"
                  max="50"
                  value={incentive}
                  onChange={e => setIncentive(e.target.value)}
                  className="input input-bordered input-sm w-full mt-2"
                />
              </label>
            </div>

            <div className="mt-3">
              {result.thresholdIncentiveValid ? (
                <span className="badge badge-success">Incentive {incentive}% &lt; 100% (valid)</span>
              ) : (
                <span className="badge badge-error">Warning: Incentive {incentive}% &ge; 100% (invalid)</span>
              )}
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
                    <span className="label-text">Threshold B (%)</span>
                    <span className="label-text-alt">{compThreshold}%</span>
                  </div>
                  <input
                    type="range"
                    min="10"
                    max="1000"
                    value={compThreshold}
                    onChange={e => setCompThreshold(e.target.value)}
                    className="range range-warning range-sm"
                  />
                  <input
                    type="number"
                    step="1"
                    min="10"
                    max="1000"
                    value={compThreshold}
                    onChange={e => setCompThreshold(e.target.value)}
                    className="input input-bordered input-sm w-full mt-2"
                  />
                </label>
                <label className="form-control">
                  <div className="label">
                    <span className="label-text">Incentive B (%)</span>
                    <span className="label-text-alt">{compIncentive}%</span>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="20"
                    step="0.5"
                    value={compIncentive}
                    onChange={e => setCompIncentive(e.target.value)}
                    className="range range-warning range-sm"
                  />
                  <input
                    type="number"
                    step="0.5"
                    min="0"
                    max="50"
                    value={compIncentive}
                    onChange={e => setCompIncentive(e.target.value)}
                    className="input input-bordered input-sm w-full mt-2"
                  />
                </label>
              </div>
              <div className="mt-3">
                {compResult?.thresholdIncentiveValid ? (
                  <span className="badge badge-success">Incentive {compIncentive}% &lt; 100% (valid)</span>
                ) : (
                  <span className="badge badge-error">Warning: Incentive {compIncentive}% &ge; 100% (invalid)</span>
                )}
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
              "Floating rate stays equal to the base rate for the entire term. Useful as a baseline — no liquidation should occur since the fixed and floating legs remain balanced."}
            {scenario === "linear" &&
              "Floating rate moves in a straight line from the base rate to a target rate over the swap term. Simulates a sustained directional trend — useful for testing how far rates need to move before liquidation triggers."}
            {scenario === "volatile" &&
              "Floating rate moves up or down randomly at each time step, simulating real DeFi rate fluctuations. The volatility parameter controls how large the swings are. The seed number determines the specific random path — same seed always produces the same result, so you can reproduce and compare scenarios."}
            {scenario === "step" &&
              "Floating rate holds at the base rate then instantly jumps to a new level at a configurable point in the term. Simulates a sudden regime change — useful for testing how the TWAR smooths out an abrupt rate shock."}
            {scenario === "average" &&
              'Skip the rate path entirely and specify the time-weighted average floating rate directly. The floating rate stays constant at your chosen value for the entire term. Useful for quickly answering "what happens if the average floating rate over the term is X%?" without worrying about the path it takes to get there.'}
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
          <div className="stat-title">Buyer Collateral</div>
          <div className="stat-value text-primary text-lg">{formatUSD(result.buyerCollateral)}</div>
          {compResult && <div className="stat-desc text-warning">B: {formatUSD(compResult.buyerCollateral)}</div>}
        </div>
        <div className="stat">
          <div className="stat-title">Pool Collateral</div>
          <div className="stat-value text-primary text-lg">{formatUSD(result.poolCollateral)}</div>
          {compResult && <div className="stat-desc text-warning">B: {formatUSD(compResult.poolCollateral)}</div>}
        </div>
        <div className="stat">
          <div className="stat-title">Liquidation Time</div>
          <div className={`stat-value text-lg ${result.liquidationEvent ? "text-error" : "text-success"}`}>
            {result.liquidationEvent ? formatDays(result.liquidationEvent.time) : "None"}
          </div>
          {result.liquidationEvent && <div className="stat-desc">{result.liquidationEvent.party} liquidated</div>}
          {compResult && (
            <div className="stat-desc text-warning">
              B: {compResult.liquidationEvent ? formatDays(compResult.liquidationEvent.time) : "None"}
            </div>
          )}
        </div>
        <div className="stat">
          <div className="stat-title">Liquidator Reward</div>
          <div className="stat-value text-warning text-lg">
            {result.liquidationEvent ? formatUSD(result.liquidationEvent.liquidatorReward) : "N/A"}
          </div>
          {compResult && (
            <div className="stat-desc text-warning">
              B: {compResult.liquidationEvent ? formatUSD(compResult.liquidationEvent.liquidatorReward) : "N/A"}
            </div>
          )}
        </div>
        <div className="stat">
          <div className="stat-title">Winner Recovery</div>
          <div className="stat-value text-success text-lg">
            {result.liquidationEvent ? formatUSD(result.liquidationEvent.winnerRecovery) : "N/A"}
          </div>
          {compResult && (
            <div className="stat-desc text-warning">
              B: {compResult.liquidationEvent ? formatUSD(compResult.liquidationEvent.winnerRecovery) : "N/A"}
            </div>
          )}
        </div>
      </div>

      {/* Comparison Delta Banner */}
      {compEnabled && compResult && (
        <div className="alert bg-base-200 mb-6">
          <div className="flex flex-wrap gap-4 text-sm">
            <span>
              Collateral diff (buyer):{" "}
              <strong>
                {formatUSD(compResult.buyerCollateral - result.buyerCollateral)} (
                {(((compResult.buyerCollateral - result.buyerCollateral) / result.buyerCollateral) * 100).toFixed(1)}
                %)
              </strong>
            </span>
            <span>
              Liquidation:{" "}
              <strong>
                {result.liquidationEvent && compResult.liquidationEvent
                  ? `${formatDays(compResult.liquidationEvent.time - result.liquidationEvent.time)} difference`
                  : result.liquidationEvent && !compResult.liquidationEvent
                    ? "B avoids liquidation"
                    : !result.liquidationEvent && compResult.liquidationEvent
                      ? "A avoids liquidation"
                      : "Neither liquidated"}
              </strong>
            </span>
          </div>
        </div>
      )}

      {/* Chart */}
      <div className="card bg-base-200 mb-6">
        <div className="card-body">
          <div className="flex items-center justify-between mb-2">
            <h2 className="card-title text-lg">
              {viewMode === "obligation" ? "Net Obligation vs Collateral" : "Floating Rate vs Fixed Rate"}
            </h2>
            <div className="flex gap-2">
              <button
                className={`btn btn-xs ${viewMode === "obligation" ? "btn-primary" : "btn-outline"}`}
                onClick={() => setViewMode("obligation")}
              >
                Obligation
              </button>
              <button
                className={`btn btn-xs ${viewMode === "rate" ? "btn-primary" : "btn-outline"}`}
                onClick={() => setViewMode("rate")}
              >
                Rate
              </button>
            </div>
          </div>
          {viewMode === "obligation" && (
            <div className="flex gap-3 mb-2">
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={showFixedPayment}
                  onChange={e => setShowFixedPayment(e.target.checked)}
                  className="checkbox checkbox-xs checkbox-error"
                />
                <span className="text-xs text-base-content/70">Fixed Payment</span>
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={showFloatingPayment}
                  onChange={e => setShowFloatingPayment(e.target.checked)}
                  className="checkbox checkbox-xs checkbox-secondary"
                />
                <span className="text-xs text-base-content/70">Floating Payment</span>
              </label>
            </div>
          )}
          <SimulationChart
            result={result}
            compResult={compResult}
            viewMode={viewMode}
            showFixedPayment={showFixedPayment}
            showFloatingPayment={showFloatingPayment}
          />
        </div>
      </div>

      {/* Timeline Table */}
      <div className="collapse collapse-arrow bg-base-200 mb-6">
        <input type="checkbox" />
        <div className="collapse-title font-medium">Timeline Details ({timelineRows.length} samples)</div>
        <div className="collapse-content overflow-x-auto">
          <table className="table table-zebra table-xs">
            <thead>
              <tr>
                <th>Time</th>
                <th>Floating Rate</th>
                <th>TWAR</th>
                <th>Net Obligation</th>
                <th>Buyer Owes</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {timelineRows.map((step, i) => (
                <tr key={i} className={step.isBuyerLiquidatable || step.isPoolLiquidatable ? "text-error" : ""}>
                  <td>{formatDays(step.time)}</td>
                  <td>{(step.rate * 100).toFixed(3)}%</td>
                  <td>{(step.derivedFloatingRate * 100).toFixed(3)}%</td>
                  <td>{formatUSD(step.netObligation)}</td>
                  <td>{step.buyerOwes ? "Yes" : "No"}</td>
                  <td>{step.isBuyerLiquidatable ? "Buyer Liq." : step.isPoolLiquidatable ? "Pool Liq." : "Safe"}</td>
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
            This simulator replicates the collateral and liquidation math from SwapFormulas.sol and Utils.sol.
            Collateral is calculated as <code className="text-xs">notional * rate * term / year / threshold</code>.
            Liquidation triggers early — when{" "}
            <code className="text-xs">netObligation &ge; collateral * (1 - incentive)</code> — so the liquidator&apos;s
            cut comes from the surplus between the obligation and total collateral, not from the winning party&apos;s
            recovery. This means the winning party always receives at least what they&apos;re owed. Threshold values
            above 100% reduce the margin requirement, enabling leveraged positions.
          </p>
        </div>
      </div>
    </div>
  );
};

export default LiquidationSimulatorPage;
