"use client";

import { useMemo, useState } from "react";
import type { NextPage } from "next";

// ============ Constants ============

const SECONDS_IN_DAY = 86_400;
// const SECONDS_IN_YEAR = 31_536_000;
const BLOCK_TIME = 2; // Base L2 block time

// ============ Engine ============

/**
 * Break-even rate differential for the loop attack.
 *
 * The projected rate for remaining payments uses baseRate (from the oracle), not the
 * actual floating rate. In both directions, fees create a structural cost that the
 * attacker must overcome:
 *
 * BUY_FIXED (fees on fixed leg):
 *   - fixedPayment uses swapRate = baseRate + utilFee + riskPremium (no extra fees)
 *   - floatingPayment uses baseRate (projected, no fees)
 *   - Remaining net: (swapRate - baseRate) = utilFee + riskPremium → favors pool → no forfeiture
 *
 * BUY_FLOATING (fees on floating leg):
 *   - fixedPayment uses swap.baseRate (stored at entry, no fees)
 *   - floatingPayment uses baseRate + utilFee + riskPremium (projected + fees)
 *   - Remaining net: floating - fixed = (baseRate + fees) - baseRate = fees → favors pool → no forfeiture
 *   - (Only if baseRate drops by > fees between entry and exit could forfeiture trigger)
 *
 * In both cases the buyer must pay:
 *   - discounted remaining: (utilFee + riskPremium) × timeRemaining × discountFactor
 *   - protocol fee: notional × protocolFeeRate × swapTerm / YEAR
 *   - early exit fee: % of net obligation
 *
 * Break-even:
 *   rateDiff × holdTime = (utilFee + riskPremium) × timeRemaining × discountFactor
 *   rateDiff = (utilFee + riskPremium) × timeRemaining × discountFactor / holdTime
 */
function computeBreakEvenRateDiff(
  swapTermSeconds: number,
  holdBlocks: number,
  utilFee: number,
  riskPremium: number,
  discountFactor: number,
  earlyExitFee: number,
  protocolFeeRate: number,
): number {
  const holdTime = holdBlocks * BLOCK_TIME;
  const timeRemaining = swapTermSeconds - holdTime;
  if (holdTime <= 0 || timeRemaining <= 0) return Infinity;

  // The discounted remaining cost the buyer must pay
  // (this is the fee/premium portion of the remaining term, discounted)
  const remainingCost = (utilFee + riskPremium) * timeRemaining * discountFactor;

  // Protocol fee cost (proportional to full term)
  const protocolFeeCost = protocolFeeRate * swapTermSeconds;

  // Total cost the accrued gain must overcome
  // After exit fee, the attacker keeps (1 - earlyExitFee) of net gain
  // But the remaining cost is added to what they owe, not subtracted from gain
  // So: net = accruedGain - remainingCost
  // After exit fee on |net|: complex, but for break-even we want net = 0 before fees
  // Actually: the net obligation combines accrued + remaining
  // For the attacker to break even (net obligation = 0 before exit fee):
  //   accruedGain = remainingCost + protocolFeeCost
  //   rateDiff × holdTime = remainingCost + protocolFeeCost
  //   rateDiff = (remainingCost + protocolFeeCost) / holdTime
  //
  // With exit fee, the attacker needs slightly more because even at net=0 the exit fee is 0
  // Exit fee only matters when there IS a net obligation, so at break-even it's negligible
  // But to be precise: if net is positive for buyer, exit fee reduces it
  // profit = (rateDiff × holdTime - remainingCost) × (1 - earlyExitFee) - protocolFeeCost
  // Setting to 0:
  // rateDiff × holdTime - remainingCost = protocolFeeCost / (1 - earlyExitFee)
  // rateDiff = (remainingCost + protocolFeeCost / (1 - earlyExitFee)) / holdTime

  if (earlyExitFee >= 1) return Infinity;
  const adjustedProtocolCost = protocolFeeCost / (1 - earlyExitFee);
  return (remainingCost + adjustedProtocolCost) / holdTime;
}

// ============ Chart ============

const CHART_W = 800;
const CHART_H = 400;
const PAD = { top: 30, right: 30, bottom: 50, left: 80 };
const PLOT_W = CHART_W - PAD.left - PAD.right;
const PLOT_H = CHART_H - PAD.top - PAD.bottom;

const EXIT_FEE_PCTS = [0, 2, 5, 10, 15, 20];
const DISCOUNT_FACTOR_PCTS = [100, 90, 80, 60, 40, 20, 0];

const LINE_COLORS = ["#ff8863", "#ffcf72", "#5decf0", "#34eeb6", "#a78bfa", "#f472b6"];

interface ChartRow {
  earlyExitFee: number;
  values: { discountFactor: number; rateDiff: number }[];
}

function BreakEvenChart({ rows, maxY }: { rows: ChartRow[]; maxY: number }) {
  const discounts = rows[0]?.values.map(v => v.discountFactor) ?? [];
  const maxX = Math.max(...discounts, 1);
  const clampedMaxY = maxY;

  const xScale = (v: number) => PAD.left + (v / maxX) * PLOT_W;
  const yScale = (v: number) => PAD.top + PLOT_H - (Math.min(v, clampedMaxY) / clampedMaxY) * PLOT_H;

  const yTickCount = 6;
  const yTicks = Array.from({ length: yTickCount }, (_, i) => (clampedMaxY * i) / (yTickCount - 1));
  const xTicks = discounts;

  return (
    <svg width="100%" viewBox={`0 0 ${CHART_W} ${CHART_H}`} className="bg-base-300">
      {yTicks.map((v, i) => (
        <line
          key={`yg${i}`}
          x1={PAD.left}
          x2={CHART_W - PAD.right}
          y1={yScale(v)}
          y2={yScale(v)}
          stroke="currentColor"
          strokeOpacity={0.1}
        />
      ))}
      {yTicks.map((v, i) => (
        <text key={`yl${i}`} x={PAD.left - 8} y={yScale(v) + 4} textAnchor="end" fill="currentColor" fontSize="10">
          {v >= 1000 ? (v / 1000).toFixed(0) + "K" : v.toFixed(0)}%
        </text>
      ))}
      {xTicks.map((v, i) => (
        <text key={`xl${i}`} x={xScale(v)} y={CHART_H - 10} textAnchor="middle" fill="currentColor" fontSize="10">
          {v}%
        </text>
      ))}

      <text x={PAD.left + PLOT_W / 2} y={CHART_H - 0} textAnchor="middle" fill="currentColor" fontSize="11">
        Early Exit Discount Factor (%)
      </text>
      <text
        x={12}
        y={PAD.top + PLOT_H / 2}
        textAnchor="middle"
        fill="currentColor"
        fontSize="11"
        transform={`rotate(-90, 12, ${PAD.top + PLOT_H / 2})`}
      >
        Min Rate Diff for Attack (%)
      </text>

      {rows.map((row, ri) => {
        const path = row.values
          .map((v, i) => `${i === 0 ? "M" : "L"} ${xScale(v.discountFactor)} ${yScale(v.rateDiff * 100)}`)
          .join(" ");
        return (
          <g key={ri}>
            <path d={path} fill="none" stroke={LINE_COLORS[ri % LINE_COLORS.length]} strokeWidth="2" />
            {row.values.map((v, i) => (
              <circle
                key={i}
                cx={xScale(v.discountFactor)}
                cy={yScale(v.rateDiff * 100)}
                r="3"
                fill={LINE_COLORS[ri % LINE_COLORS.length]}
              />
            ))}
          </g>
        );
      })}

      {rows.map((row, idx) => {
        const y = PAD.top + 4 + idx * 16;
        return (
          <g key={idx}>
            <line
              x1={CHART_W - PAD.right - 130}
              y1={y + 4}
              x2={CHART_W - PAD.right - 118}
              y2={y + 4}
              stroke={LINE_COLORS[idx % LINE_COLORS.length]}
              strokeWidth="2"
            />
            <text x={CHART_W - PAD.right - 114} y={y + 8} fill="currentColor" fontSize="10">
              {row.earlyExitFee}% exit fee
            </text>
          </g>
        );
      })}
    </svg>
  );
}

// ============ Page ============

const EarlyExitAttackPage: NextPage = () => {
  const [swapTermDays, setSwapTermDays] = useState("7");
  const [holdBlocks, setHoldBlocks] = useState("1");
  const [utilFee, setUtilFee] = useState("1.0");
  const [riskPremium, setRiskPremium] = useState("0.5");
  const [discountFactor, setDiscountFactor] = useState("80");
  const [protocolFeeRate, setProtocolFeeRate] = useState("0");
  const [earlyExitFee, setEarlyExitFee] = useState("5");

  const swapTermSeconds = (parseFloat(swapTermDays) || 1) * SECONDS_IN_DAY;
  const holdBlocksNum = parseInt(holdBlocks) || 1;
  const holdTime = holdBlocksNum * BLOCK_TIME;
  const timeRemaining = swapTermSeconds - holdTime;
  const utilFeeNum = parseFloat(utilFee) / 100 || 0;
  const riskPremiumNum = parseFloat(riskPremium) / 100 || 0;
  const discountFactorNum = parseFloat(discountFactor) / 100 || 0;
  const protocolFeeRateNum = parseFloat(protocolFeeRate) / 100 || 0;
  const earlyExitFeeNum = parseFloat(earlyExitFee) / 100 || 0;
  const feesTotal = utilFeeNum + riskPremiumNum;

  // The core break-even at current settings
  const currentBreakEven = computeBreakEvenRateDiff(
    swapTermSeconds,
    holdBlocksNum,
    utilFeeNum,
    riskPremiumNum,
    discountFactorNum,
    earlyExitFeeNum,
    protocolFeeRateNum,
  );

  // Remaining cost explanation
  // const remainingCostAnnualized = feesTotal * timeRemaining * discountFactorNum;
  const amplification = (timeRemaining * discountFactorNum) / holdTime;

  // Table: earlyExitFee (rows) × discountFactor (columns)
  const tableData = useMemo(() => {
    return EXIT_FEE_PCTS.map(exitFeePct => {
      const values = DISCOUNT_FACTOR_PCTS.map(dfPct => {
        const diff = computeBreakEvenRateDiff(
          swapTermSeconds,
          holdBlocksNum,
          utilFeeNum,
          riskPremiumNum,
          dfPct / 100,
          exitFeePct / 100,
          protocolFeeRateNum,
        );
        return { discountFactor: dfPct, rateDiff: diff };
      });
      return { earlyExitFee: exitFeePct, values };
    });
  }, [swapTermSeconds, holdBlocksNum, utilFeeNum, riskPremiumNum, protocolFeeRateNum]);

  const allDiffs = tableData.flatMap(r => r.values.map(v => v.rateDiff * 100)).filter(v => isFinite(v) && v > 0);
  const maxY = allDiffs.length > 0 ? Math.max(...allDiffs) * 1.1 : 100;

  return (
    <div className="container mx-auto px-4 py-8">
      <div className="mb-8">
        <h1 className="text-4xl font-bold mb-2">Early Exit Loop Attack</h1>
        <p className="text-base-content/60">
          Can an attacker profitably loop buy → exit (next block) → repeat? In both directions, fees create a structural
          cost that the buyer must pay on early exit. The projected rate uses{" "}
          <code className="text-primary">baseRate</code> (not actual floating), so forfeiture never triggers — the buyer
          always owes the discounted remaining fees.
        </p>
      </div>

      {/* Inputs */}
      <div className="card bg-base-200 mb-6">
        <div className="card-body">
          <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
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
                <span className="label-text">Hold Time (blocks)</span>
              </div>
              <input
                type="number"
                step="1"
                min="1"
                max="1000"
                value={holdBlocks}
                onChange={e => setHoldBlocks(e.target.value)}
                className="input input-bordered input-sm w-full"
              />
            </label>
            <label className="form-control">
              <div className="label">
                <span className="label-text">Protocol Fee Rate (%)</span>
              </div>
              <input
                type="number"
                step="0.01"
                min="0"
                max="1"
                value={protocolFeeRate}
                onChange={e => setProtocolFeeRate(e.target.value)}
                className="input input-bordered input-sm w-full"
              />
            </label>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-4 mt-4">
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
                <span className="label-text">Discount Factor (%)</span>
              </div>
              <input
                type="number"
                step="5"
                min="0"
                max="100"
                value={discountFactor}
                onChange={e => setDiscountFactor(e.target.value)}
                className="input input-bordered input-sm w-full"
              />
            </label>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-4 mt-4">
            <label className="form-control">
              <div className="label">
                <span className="label-text">Early Exit Fee (%)</span>
              </div>
              <input
                type="number"
                step="0.5"
                min="0"
                max="100"
                value={earlyExitFee}
                onChange={e => setEarlyExitFee(e.target.value)}
                className="input input-bordered input-sm w-full"
              />
            </label>
          </div>
        </div>
      </div>

      {/* Key Result */}
      <div className="alert alert-success mb-6">
        <div>
          <span className="text-lg font-bold">
            {currentBreakEven * 100 > 100
              ? "ATTACK IMPOSSIBLE"
              : currentBreakEven * 100 > 20
                ? "ATTACK EFFECTIVELY BLOCKED"
                : "CAUTION — LOW BARRIER"}
          </span>
          <p className="text-sm mt-1">
            At current settings, the attacker needs a{" "}
            <strong>{(currentBreakEven * 100).toLocaleString(undefined, { maximumFractionDigits: 0 })}%</strong> rate
            differential to break even on a single cycle. This is because the buyer must pay{" "}
            <strong>{(feesTotal * 100).toFixed(1)}%</strong> (utilFee + riskPremium) for the remaining{" "}
            {(timeRemaining / SECONDS_IN_DAY).toFixed(2)} days, discounted by {discountFactor}%.
          </p>
          <p className="text-sm mt-1 text-base-content/60">
            Amplification: the remaining cost covers {(timeRemaining / SECONDS_IN_DAY).toFixed(2)} days while the
            attacker only accrues {holdTime}s — a{" "}
            <strong>{amplification.toLocaleString(undefined, { maximumFractionDigits: 0 })}×</strong> ratio.
          </p>
        </div>
      </div>

      {/* Why This Works */}
      <div className="card bg-base-200 mb-6">
        <div className="card-body">
          <h2 className="card-title text-lg mb-2">Why Forfeiture Doesn&apos;t Apply</h2>
          <p className="text-sm text-base-content/70 mb-3">
            The early exit settlement uses <code>baseRate</code> (from the oracle) as the projected floating rate for
            remaining payments — <strong>not</strong> the actual floating rate. Fees are placed on different legs
            depending on direction, but the result is the same:
          </p>
          <div className="overflow-x-auto mb-3">
            <table className="table table-xs">
              <thead>
                <tr>
                  <th className="bg-base-300"></th>
                  <th className="bg-base-300">BUY_FIXED (fees on fixed leg)</th>
                  <th className="bg-base-300">BUY_FLOATING (fees on floating leg)</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td className="font-semibold">Projected fixed</td>
                  <td>
                    <code>swapRate × t</code> = <code>(base + fees) × t</code>
                  </td>
                  <td>
                    <code>swap.baseRate × t</code> (no fees)
                  </td>
                </tr>
                <tr>
                  <td className="font-semibold">Projected floating</td>
                  <td>
                    <code>baseRate × t</code> (no fees)
                  </td>
                  <td>
                    <code>(baseRate + fees) × t</code>
                  </td>
                </tr>
                <tr>
                  <td className="font-semibold">Buyer owes</td>
                  <td>
                    <code>fixed &gt; floating</code> by fees
                  </td>
                  <td>
                    <code>floating &gt; fixed</code> by fees
                  </td>
                </tr>
                <tr>
                  <td className="font-semibold">Net cost</td>
                  <td colSpan={2} className="text-center">
                    <code>(utilFee + riskPremium) × timeRemaining × discountFactor</code>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="text-sm text-base-content/70">
            In both cases, fees ensure the projected remaining <strong>always favors the pool</strong>. Forfeiture only
            triggers when projected favors the buyer, so it <strong>never triggers</strong> (unless the baseRate changes
            by more than utilFee + riskPremium between entry and exit). The buyer must pay the full discounted remaining
            cost on every early exit.
          </p>
        </div>
      </div>

      {/* Table: Exit Fee × Discount Factor */}
      <div className="card bg-base-200 mb-6">
        <div className="card-body">
          <h2 className="card-title text-lg mb-2">Min Rate Differential: Exit Fee × Discount Factor</h2>
          <p className="text-sm text-base-content/50 mb-4">
            Each cell = the rate differential the attacker needs. Discount factor is the primary defense — at 0%
            discount, remaining costs vanish and only protocol fee + exit fee protect the pool.
          </p>
          <div className="overflow-x-auto">
            <table className="table table-xs">
              <thead>
                <tr>
                  <th className="bg-base-300">
                    <div className="text-xs">Exit Fee ↓</div>
                    <div className="text-xs">Disc. Factor →</div>
                  </th>
                  {DISCOUNT_FACTOR_PCTS.map(df => (
                    <th key={df} className="text-center bg-base-300">
                      {df}%
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {tableData.map(row => (
                  <tr key={row.earlyExitFee}>
                    <td className="font-semibold bg-base-300">{row.earlyExitFee}%</td>
                    {row.values.map((v, i) => {
                      const pct = v.rateDiff * 100;
                      let display: string;
                      if (!isFinite(pct)) {
                        display = "∞";
                      } else if (pct >= 10000) {
                        display = `${(pct / 1000).toFixed(0)}K%`;
                      } else if (pct >= 100) {
                        display = `${pct.toFixed(0)}%`;
                      } else if (pct >= 10) {
                        display = `${pct.toFixed(1)}%`;
                      } else {
                        display = `${pct.toFixed(2)}%`;
                      }
                      const colorClass =
                        !isFinite(pct) || pct > 100
                          ? "text-success"
                          : pct > 20
                            ? "text-success"
                            : pct > 5
                              ? "text-warning"
                              : "text-error font-bold";
                      return (
                        <td key={i} className={`text-center ${colorClass}`}>
                          {display}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex gap-4 mt-3 text-xs">
            <span className="text-success">Green: &gt;20% diff needed (safe)</span>
            <span className="text-warning">Yellow: 5-20% diff needed (caution)</span>
            <span className="text-error">Red: &lt;5% diff needed (vulnerable)</span>
          </div>
        </div>
      </div>

      {/* Chart */}
      <div className="card bg-base-200 mb-6">
        <div className="card-body">
          <h2 className="card-title text-lg mb-2">Break-Even Rate Diff vs Discount Factor</h2>
          <BreakEvenChart rows={tableData} maxY={maxY} />
          <p className="text-xs text-base-content/50 mt-2">
            Each line = an earlyExitFee level. The discount factor is the dominant axis — at 0% (right edge), remaining
            costs vanish. At 100% (left edge), the buyer pays the full remaining utilFee + riskPremium.
          </p>
        </div>
      </div>

      {/* Formula */}
      <div className="alert bg-base-200 mb-6">
        <div>
          <h3 className="font-bold mb-2">Formula</h3>
          <code className="text-xs block bg-base-300 p-3 mb-3">
            rateDiff = [(utilFee + riskPremium) × timeRemaining × discountFactor + protocolFeeRate × swapTerm / (1 -
            exitFee)] / holdTime
          </code>
          <p className="text-sm text-base-content/70">
            The dominant term is <code>(utilFee + riskPremium) × timeRemaining × discountFactor / holdTime</code>. With{" "}
            {utilFee}% + {riskPremium}% = {(feesTotal * 100).toFixed(1)}% fees,{" "}
            {(timeRemaining / SECONDS_IN_DAY).toFixed(2)} days remaining, {discountFactor}% discount, and {holdTime}s
            hold: the amplification is{" "}
            <strong>{amplification.toLocaleString(undefined, { maximumFractionDigits: 0 })}×</strong>, requiring a{" "}
            <strong>{(currentBreakEven * 100).toLocaleString(undefined, { maximumFractionDigits: 0 })}%</strong> rate
            differential.
          </p>
          <p className="text-sm text-base-content/70 mt-2">
            The protocol fee and early exit fee are secondary — the discounted remaining cost alone makes the attack
            impossible at any reasonable discount factor.
          </p>
        </div>
      </div>

      {/* Derivation */}
      <div className="collapse collapse-arrow bg-base-200">
        <input type="checkbox" />
        <div className="collapse-title font-medium">Full Derivation</div>
        <div className="collapse-content">
          <div className="text-sm text-base-content/70 space-y-3">
            <p>
              <strong>
                Forfeiture check (<code>Utils.sol:409</code>):
              </strong>
            </p>
            <p>
              The early exit settlement receives <code>projectedRate = baseRate</code> from the oracle (
              <code>SwapCore.sol:1030</code>). The forfeiture check is direction-aware:
            </p>
            <code className="block text-xs bg-base-300 p-2">
              projectedFavorsBuyer = (BUY_FIXED &amp;&amp; floating &gt; fixed) || (BUY_FLOATING &amp;&amp; fixed &gt;
              floating)
            </code>

            <p className="mt-4">
              <strong>BUY_FIXED — fees baked into fixed leg:</strong>
            </p>
            <code className="block text-xs bg-base-300 p-2">
              remainingFixed = swapRate × t = (baseRate + fees) × t{"\n"}
              remainingFloating = baseRate × t{"\n"}
              floating &gt; fixed? → baseRate &gt; baseRate + fees → NO → no forfeiture
            </code>

            <p className="mt-4">
              <strong>BUY_FLOATING — fees added to floating leg:</strong>
            </p>
            <code className="block text-xs bg-base-300 p-2">
              remainingFixed = swap.baseRate × t (stored at entry, no fees){"\n"}
              remainingFloating = (baseRate + utilFee + riskPremium) × t{"\n"}
              fixed &gt; floating? → baseRate &gt; baseRate + fees → NO → no forfeiture{"\n"}
              (triggers only if baseRate drops by &gt; fees between entry and exit)
            </code>

            <p className="mt-4">
              <strong>Settlement with no forfeiture (both directions):</strong>
            </p>
            <code className="block text-xs bg-base-300 p-2">
              Buyer cost = (utilFee + riskPremium) × remaining × df{"\n"}
              Buyer gain = rateDiff × holdTime{"\n"}
              For profit: rateDiff × hold &gt; (utilFee + riskPremium) × remaining × df
            </code>
            <p>
              The remaining cost is proportional to the full term, while the gain is proportional to the tiny hold time
              — making the attack impossible at any reasonable discount factor.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
};

export default EarlyExitAttackPage;
