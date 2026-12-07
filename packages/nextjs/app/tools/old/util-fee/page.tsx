"use client";

import { useMemo, useState } from "react";
import type { NextPage } from "next";

// ============ Fee Calculation (mirrors SwapFormulas.calculateUtilizationFee) ============

function calculateFee(utilization: number, slope: number, kink: number, maxKinkFee: number): number {
  if (utilization <= kink) {
    return utilization * slope;
  }
  const feeAtKink = kink * slope;
  const excess = utilization - kink;
  const maxExcess = 1 - kink;
  if (maxExcess <= 0) return feeAtKink;
  const normalized = excess / maxExcess;
  return feeAtKink + normalized * normalized * maxKinkFee;
}

// ============ Chart Component ============

const CHART_W = 800;
const CHART_H = 360;
const PAD = { top: 30, right: 60, bottom: 40, left: 70 };

function FeeCurveChart({
  slope,
  kink,
  maxKinkFee,
  probeUtil,
}: {
  slope: number;
  kink: number;
  maxKinkFee: number;
  probeUtil: number | null;
}) {
  const numPoints = 200;

  const points = useMemo(() => {
    const pts: { util: number; fee: number }[] = [];
    for (let i = 0; i <= numPoints; i++) {
      const util = i / numPoints;
      pts.push({ util, fee: calculateFee(util, slope, kink, maxKinkFee) });
    }
    return pts;
  }, [slope, kink, maxKinkFee]);

  const maxFee = Math.max(calculateFee(1, slope, kink, maxKinkFee), 0.001);
  const yMax = maxFee * 1.15;

  const xScale = (u: number) => PAD.left + (u / 1) * (CHART_W - PAD.left - PAD.right);
  const yScale = (f: number) => CHART_H - PAD.bottom - (f / yMax) * (CHART_H - PAD.top - PAD.bottom);

  const path = points.map((p, i) => `${i === 0 ? "M" : "L"} ${xScale(p.util)} ${yScale(p.fee)}`).join(" ");

  // Axis ticks
  const xTicks = [0, 0.2, 0.4, 0.6, 0.8, 1.0];
  const yTickCount = 5;
  const yTicks = Array.from({ length: yTickCount + 1 }, (_, i) => (yMax * i) / yTickCount);

  const feeAtKink = calculateFee(kink, slope, kink, maxKinkFee);

  return (
    <svg viewBox={`0 0 ${CHART_W} ${CHART_H}`} className="w-full" preserveAspectRatio="xMidYMid meet">
      <rect width={CHART_W} height={CHART_H} fill="transparent" />

      {/* Grid lines */}
      {yTicks.map((v, i) => (
        <line
          key={`yg-${i}`}
          x1={PAD.left}
          x2={CHART_W - PAD.right}
          y1={yScale(v)}
          y2={yScale(v)}
          stroke="currentColor"
          strokeOpacity={0.1}
        />
      ))}

      {/* X axis */}
      <line
        x1={PAD.left}
        x2={CHART_W - PAD.right}
        y1={CHART_H - PAD.bottom}
        y2={CHART_H - PAD.bottom}
        stroke="currentColor"
        strokeOpacity={0.3}
      />
      {xTicks.map((v, i) => (
        <text
          key={`xt-${i}`}
          x={xScale(v)}
          y={CHART_H - PAD.bottom + 16}
          textAnchor="middle"
          fill="currentColor"
          fontSize="10"
          opacity={0.6}
        >
          {(v * 100).toFixed(0)}%
        </text>
      ))}
      <text
        x={(PAD.left + CHART_W - PAD.right) / 2}
        y={CHART_H - 4}
        textAnchor="middle"
        fill="currentColor"
        fontSize="11"
        opacity={0.5}
      >
        Utilization
      </text>

      {/* Y axis */}
      <line
        x1={PAD.left}
        x2={PAD.left}
        y1={PAD.top}
        y2={CHART_H - PAD.bottom}
        stroke="currentColor"
        strokeOpacity={0.3}
      />
      {yTicks.map((v, i) => (
        <text
          key={`yt-${i}`}
          x={PAD.left - 6}
          y={yScale(v) + 3}
          textAnchor="end"
          fill="currentColor"
          fontSize="10"
          opacity={0.6}
        >
          {(v * 100).toFixed(2)}%
        </text>
      ))}
      <text
        x={14}
        y={(PAD.top + CHART_H - PAD.bottom) / 2}
        textAnchor="middle"
        fill="currentColor"
        fontSize="11"
        opacity={0.5}
        transform={`rotate(-90, 14, ${(PAD.top + CHART_H - PAD.bottom) / 2})`}
      >
        Fee
      </text>

      {/* Kink vertical line */}
      <line
        x1={xScale(kink)}
        x2={xScale(kink)}
        y1={PAD.top}
        y2={CHART_H - PAD.bottom}
        stroke="var(--color-warning)"
        strokeWidth="1"
        strokeDasharray="4,4"
        strokeOpacity={0.6}
      />
      <text x={xScale(kink) + 4} y={PAD.top + 12} fill="var(--color-warning)" fontSize="10">
        Kink ({(kink * 100).toFixed(0)}%)
      </text>

      {/* Fee at kink horizontal line */}
      <line
        x1={PAD.left}
        x2={xScale(kink)}
        y1={yScale(feeAtKink)}
        y2={yScale(feeAtKink)}
        stroke="var(--color-warning)"
        strokeWidth="1"
        strokeDasharray="2,4"
        strokeOpacity={0.4}
      />

      {/* Fee curve */}
      <path d={path} fill="none" stroke="var(--color-primary)" strokeWidth="2.5" />

      {/* Kink point marker */}
      <circle cx={xScale(kink)} cy={yScale(feeAtKink)} r="4" fill="var(--color-warning)" />

      {/* Max fee point marker */}
      <circle cx={xScale(1)} cy={yScale(maxFee)} r="4" fill="var(--color-error)" />

      {/* Probe point */}
      {probeUtil !== null &&
        probeUtil >= 0 &&
        probeUtil <= 1 &&
        (() => {
          const probeFee = calculateFee(probeUtil, slope, kink, maxKinkFee);
          return (
            <>
              <line
                x1={xScale(probeUtil)}
                x2={xScale(probeUtil)}
                y1={PAD.top}
                y2={CHART_H - PAD.bottom}
                stroke="var(--color-success)"
                strokeWidth="1"
                strokeDasharray="3,3"
                strokeOpacity={0.5}
              />
              <line
                x1={PAD.left}
                x2={xScale(probeUtil)}
                y1={yScale(probeFee)}
                y2={yScale(probeFee)}
                stroke="var(--color-success)"
                strokeWidth="1"
                strokeDasharray="3,3"
                strokeOpacity={0.5}
              />
              <circle cx={xScale(probeUtil)} cy={yScale(probeFee)} r="5" fill="var(--color-success)" />
              <text
                x={xScale(probeUtil) + 8}
                y={yScale(probeFee) - 8}
                fill="var(--color-success)"
                fontSize="10"
                fontWeight="bold"
              >
                {(probeFee * 100).toFixed(3)}%
              </text>
            </>
          );
        })()}

      {/* Legend */}
      <rect x={PAD.left + 10} y={PAD.top + 4} width="8" height="8" fill="var(--color-primary)" />
      <text x={PAD.left + 22} y={PAD.top + 12} fill="currentColor" fontSize="10">
        Utilization Fee
      </text>
      <rect x={PAD.left + 10} y={PAD.top + 18} width="8" height="8" fill="var(--color-warning)" />
      <text x={PAD.left + 22} y={PAD.top + 26} fill="currentColor" fontSize="10">
        Kink Point
      </text>
    </svg>
  );
}

// ============ Page Component ============

const FeeCurvePage: NextPage = () => {
  const [slopeStr, setSlopeStr] = useState("1.0");
  const [kinkStr, setKinkStr] = useState("80");
  const [maxKinkFeeStr, setMaxKinkFeeStr] = useState("5.0");
  const [probeStr, setProbeStr] = useState("");

  const slope = (parseFloat(slopeStr) || 0) / 100;
  const kink = (parseFloat(kinkStr) || 80) / 100;
  const maxKinkFee = (parseFloat(maxKinkFeeStr) || 0) / 100;

  const probeUtil = probeStr !== "" ? (parseFloat(probeStr) || 0) / 100 : null;
  const probeFee =
    probeUtil !== null ? calculateFee(Math.max(0, Math.min(1, probeUtil)), slope, kink, maxKinkFee) : null;

  const feeAt25 = calculateFee(0.25, slope, kink, maxKinkFee);
  const feeAt50 = calculateFee(0.5, slope, kink, maxKinkFee);
  const feeAtKink = calculateFee(kink, slope, kink, maxKinkFee);
  const feeAt90 = calculateFee(0.9, slope, kink, maxKinkFee);
  const feeAt100 = calculateFee(1.0, slope, kink, maxKinkFee);

  const wadValues = useMemo(
    () => ({
      slope: `${(slope * 1e18).toExponential(2)}`,
      kink: `${(kink * 1e18).toExponential(2)}`,
      maxKinkFee: `${(maxKinkFee * 1e18).toExponential(2)}`,
    }),
    [slope, kink, maxKinkFee],
  );

  return (
    <div className="p-6 max-w-5xl mx-auto">
      <h1 className="text-2xl font-bold mb-6">Util Fee</h1>

      {/* Parameters */}
      <div className="card bg-base-200 mb-6">
        <div className="card-body">
          <h2 className="card-title text-lg mb-4">Fee Parameters</h2>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <label className="form-control">
              <div className="label">
                <span className="label-text">Slope — utilFeeSlopeWad (%)</span>
                <span className="label-text-alt">{slopeStr}%</span>
              </div>
              <input
                type="range"
                min="0"
                max="10"
                step="0.1"
                value={slopeStr}
                onChange={e => setSlopeStr(e.target.value)}
                className="range range-primary range-sm"
              />
              <input
                type="number"
                step="0.1"
                min="0"
                value={slopeStr}
                onChange={e => setSlopeStr(e.target.value)}
                className="input input-bordered input-sm w-full mt-2"
              />
              <div className="label">
                <span className="label-text-alt text-base-content/40">Fee per unit utilization (linear region)</span>
              </div>
            </label>

            <label className="form-control">
              <div className="label">
                <span className="label-text">Kink — kinkUtilization (%)</span>
                <span className="label-text-alt">{kinkStr}%</span>
              </div>
              <input
                type="range"
                min="10"
                max="99"
                step="1"
                value={kinkStr}
                onChange={e => setKinkStr(e.target.value)}
                className="range range-warning range-sm"
              />
              <input
                type="number"
                step="1"
                min="10"
                max="99"
                value={kinkStr}
                onChange={e => setKinkStr(e.target.value)}
                className="input input-bordered input-sm w-full mt-2"
              />
              <div className="label">
                <span className="label-text-alt text-base-content/40">Utilization where quadratic kicks in</span>
              </div>
            </label>

            <label className="form-control">
              <div className="label">
                <span className="label-text">Max Kink Fee — maxKinkFeeWad (%)</span>
                <span className="label-text-alt">{maxKinkFeeStr}%</span>
              </div>
              <input
                type="range"
                min="0"
                max="20"
                step="0.1"
                value={maxKinkFeeStr}
                onChange={e => setMaxKinkFeeStr(e.target.value)}
                className="range range-error range-sm"
              />
              <input
                type="number"
                step="0.1"
                min="0"
                value={maxKinkFeeStr}
                onChange={e => setMaxKinkFeeStr(e.target.value)}
                className="input input-bordered input-sm w-full mt-2"
              />
              <div className="label">
                <span className="label-text-alt text-base-content/40">Max additional fee from quadratic portion</span>
              </div>
            </label>
          </div>
        </div>
      </div>

      {/* Key Metrics */}
      <div className="stats stats-vertical lg:stats-horizontal shadow bg-base-200 w-full mb-6">
        <div className="stat">
          <div className="stat-title">Fee @ 25%</div>
          <div className="stat-value text-lg">{(feeAt25 * 100).toFixed(3)}%</div>
        </div>
        <div className="stat">
          <div className="stat-title">Fee @ 50%</div>
          <div className="stat-value text-lg">{(feeAt50 * 100).toFixed(3)}%</div>
        </div>
        <div className="stat">
          <div className="stat-title">Fee @ Kink ({(kink * 100).toFixed(0)}%)</div>
          <div className="stat-value text-lg text-warning">{(feeAtKink * 100).toFixed(3)}%</div>
        </div>
        <div className="stat">
          <div className="stat-title">Fee @ 90%</div>
          <div className="stat-value text-lg">{(feeAt90 * 100).toFixed(3)}%</div>
        </div>
        <div className="stat">
          <div className="stat-title">Fee @ 100%</div>
          <div className="stat-value text-lg text-error">{(feeAt100 * 100).toFixed(3)}%</div>
        </div>
      </div>

      {/* Lookup */}
      <div className="card bg-base-200 mb-6">
        <div className="card-body py-4">
          <div className="flex items-center gap-4">
            <span className="text-sm font-medium whitespace-nowrap">Fee Lookup</span>
            <input
              type="number"
              step="1"
              min="0"
              max="100"
              placeholder="Utilization %"
              value={probeStr}
              onChange={e => setProbeStr(e.target.value)}
              className="input input-bordered input-sm w-32"
            />
            {probeFee !== null && <span className="text-success font-bold">{(probeFee * 100).toFixed(3)}%</span>}
          </div>
        </div>
      </div>

      {/* Chart */}
      <div className="card bg-base-200 mb-6">
        <div className="card-body">
          <h2 className="card-title text-lg">Fee Curve</h2>
          <FeeCurveChart slope={slope} kink={kink} maxKinkFee={maxKinkFee} probeUtil={probeUtil} />
        </div>
      </div>

      {/* WAD Values */}
      <div className="card bg-base-200 mb-6">
        <div className="card-body">
          <h2 className="card-title text-lg mb-2">Solidity Values (WAD)</h2>
          <div className="overflow-x-auto">
            <table className="table table-sm">
              <thead>
                <tr>
                  <th>Parameter</th>
                  <th>Human</th>
                  <th>WAD (18 decimals)</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>utilFeeSlopeWad</td>
                  <td>{slopeStr}%</td>
                  <td>
                    <code className="text-xs">{wadValues.slope}</code>
                  </td>
                </tr>
                <tr>
                  <td>kinkUtilization</td>
                  <td>{kinkStr}%</td>
                  <td>
                    <code className="text-xs">{wadValues.kink}</code>
                  </td>
                </tr>
                <tr>
                  <td>maxKinkFeeWad</td>
                  <td>{maxKinkFeeStr}%</td>
                  <td>
                    <code className="text-xs">{wadValues.maxKinkFee}</code>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Info */}
      <div className="alert bg-base-200">
        <div>
          <h3 className="font-bold mb-2">How This Works</h3>
          <p className="text-sm text-base-content/70">
            This tool visualizes the kinked utilization fee model from SwapFormulas.sol. Below the kink point, the fee
            grows linearly: <code className="text-xs">fee = utilization * slope</code>. Above the kink, a quadratic
            component kicks in:{" "}
            <code className="text-xs">fee = (kink * slope) + ((util - kink) / (1 - kink))&sup2; * maxKinkFee</code>. The
            util fee is a congestion pricing mechanism — it discourages over-utilization of the LP pool so that
            liquidity remains available for LP withdrawals. LPs are primarily compensated through the swap payment
            itself (rate differential + risk premium), not through this fee.
          </p>
        </div>
      </div>
    </div>
  );
};

export default FeeCurvePage;
