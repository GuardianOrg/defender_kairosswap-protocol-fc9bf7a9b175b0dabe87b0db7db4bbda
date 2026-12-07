"use client";

import React, { useMemo, useState } from "react";
import { useTheme } from "next-themes";
import { Area, AreaChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { formatUnits } from "viem";
import { InfoTip } from "~~/components/InfoTip";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { LpPortfolioPoint, useLpPortfolioHistory, useTokenPricesUsd } from "~~/hooks/useIndexer";
import { getChartColors, palettes } from "~~/styles/theme";
import { indexerChainName } from "~~/utils/scaffold-eth";

type TimeframeKey = "7D" | "30D" | "90D" | "1Y" | "ALL";

const TIMEFRAMES: { key: TimeframeKey; days: number }[] = [
  { key: "7D", days: 7 },
  { key: "30D", days: 30 },
  { key: "90D", days: 90 },
  { key: "1Y", days: 365 },
  { key: "ALL", days: 36_500 },
];

const DEFAULT_TIMEFRAME: TimeframeKey = "30D";
const DAY_SECONDS = 86_400;
const YEAR_SECONDS = 31_536_000;
// Below one day of history the annualization exponent (YEAR / elapsed) exceeds
// 365 and any intraday wiggle compounds into noise — same gate as useRealizedAPY.
const MIN_APY_WINDOW_SECONDS = DAY_SECONDS;

// Chart chrome. DaisyUI 5 dropped the v4 `--bc` / `--b2` HSL triples, so
// `hsl(var(--bc) / 0.1)` parsed as an invalid color and the grid/tooltip fell
// back to their initial values. Whole colors under `--color-*`, alpha via color-mix.
const FAINT_GRID = "color-mix(in srgb, var(--color-base-content) 10%, transparent)";
const FAINT_BORDER = "color-mix(in srgb, var(--color-base-content) 15%, transparent)";
const MUTED_TEXT = "color-mix(in srgb, var(--color-base-content) 70%, transparent)";

const formatUsd = (value: number): string => {
  if (!Number.isFinite(value)) return "--";
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${sign}$${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(2)}K`;
  return `${sign}$${abs.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
};

const formatUsdSigned = (value: number): string => {
  if (!Number.isFinite(value)) return "--";
  const prefix = value > 0 ? "+" : value < 0 ? "−" : "";
  const abs = Math.abs(value);
  return `${prefix}${formatUsd(abs).replace(/^-/, "")}`;
};

const formatPctSigned = (value: number): string => `${value >= 0 ? "+" : "−"}${Math.abs(value).toFixed(2)}%`;

/**
 * Time-weighted return over a run of daily portfolio points: each day's
 * `dayReturn` (built by utils/lpPortfolioPoints from share-price growth with
 * the portfolio revalued at every deposit and withdrawal, so flows and
 * token-price moves do not register), chain-linked. Unlike the cumulative
 * Return %, capital added late does not dilute it — this is the rate the
 * deployed capital earned, not the share of it. Days with no position open
 * are skipped. Returns the decimal growth over the run (0.012 = +1.2%), or
 * null when no day carried capital or the position was wiped out.
 */
function timeWeightedReturn(days: LpPortfolioPoint[]): number | null {
  let growth = 1;
  let periods = 0;
  for (const p of days) {
    if (p.dayReturn == null) continue;
    growth *= 1 + p.dayReturn;
    periods += 1;
  }
  if (periods === 0 || !Number.isFinite(growth) || growth <= 0) return null;
  return growth - 1;
}

const StatCard: React.FC<{
  label: string;
  value: string;
  tip?: string;
  /** Bubble growth direction — "right" for cards near the widget's right edge. */
  tipAlign?: "center" | "left" | "right";
  tone?: "default" | "success" | "error";
}> = ({ label, value, tip, tipAlign = "center", tone = "default" }) => (
  <div className="stat bg-base-200 p-4 min-w-0 max-sm:!px-3">
    <div className="stat-title text-xs uppercase tracking-wider">
      {label}
      {tip && (
        <InfoTip width="w-64" align={tipAlign}>
          {tip}
        </InfoTip>
      )}
    </div>
    <div
      className="stat-value text-[15px] sm:text-xl font-mono tabular-nums min-w-0 max-lg:whitespace-normal max-lg:[overflow-wrap:anywhere]"
      style={{
        color: tone === "success" ? "var(--color-success)" : tone === "error" ? "var(--color-error)" : undefined,
      }}
    >
      {value}
    </div>
  </div>
);

/**
 * Aggregated LP portfolio chart for the connected (or browsed) wallet:
 * cumulative supplied (cost basis) vs. mark-to-market value, both in USD,
 * summed across every market the wallet has supplied to. Headline stats are
 * derived from the most recent visible point so they always match what the
 * chart's right edge is showing.
 */
const LpPortfolioChartWidget: React.FC<{
  /** Wallet address whose LP positions should be aggregated. */
  account?: string;
  /**
   * Per-token live mark-to-market value (token base units) keyed by lowercased
   * swapToken address. Sourced from on-chain reads in the parent so the chart's
   * rightmost point and headline stats reflect accrued interest between indexed
   * events (`marketMetricsDaily.sharePrice` only writes on value-moving events,
   * so it goes stale between supplies/withdraws/settlements).
   */
  liveLpValueByToken?: Map<string, bigint>;
  /**
   * Per-market live fair share price (WAD) keyed by lowercased marketId, from
   * the same on-chain reads. Passed to the history hook as a price observation
   * at "now", so today's yield includes accrual since the last indexed close
   * without any dependence on the live share count (a deposit or withdrawal
   * made after the history was fetched cannot show up as yield).
   */
  liveSharePriceByMarket?: Map<string, bigint>;
}> = ({ account, liveLpValueByToken, liveSharePriceByMarket }) => {
  const { targetNetwork } = useTargetNetwork();
  const chain = indexerChainName(targetNetwork);
  const [timeframe, setTimeframe] = useState<TimeframeKey>(DEFAULT_TIMEFRAME);

  const { points: rawPoints, isLoading, error } = useLpPortfolioHistory(account, chain, liveSharePriceByMarket);
  // Token decimals + USD prices for converting live LP value to USD.
  const { priceByToken, decimalsByToken } = useTokenPricesUsd(chain);

  // USD-converted live current value across every LP position. `null` until
  // prices/decimals resolve — leaves the indexer-derived value in place.
  const liveValueUsd = useMemo(() => {
    if (!liveLpValueByToken || liveLpValueByToken.size === 0) return null;
    let total = 0;
    for (const [token, value] of liveLpValueByToken.entries()) {
      const decimals = decimalsByToken.get(token);
      const price = priceByToken.get(token);
      if (decimals === undefined || price === undefined) return null;
      total += Number(formatUnits(value, decimals)) * price;
    }
    return total;
  }, [liveLpValueByToken, priceByToken, decimalsByToken]);

  // Patch the rightmost point's `valueUsd` with the live withdrawable value so
  // Current Value / Net Return reflect what the position fetches right now.
  // Yield is not patched here: the hook already folds the live fair share
  // price into the point build (see `liveSharePriceByMarket`), so today's
  // `yieldUsd` carries the accrual since the last indexed close.
  const points = useMemo(() => {
    if (rawPoints.length === 0 || liveValueUsd == null) return rawPoints;
    const last = rawPoints[rawPoints.length - 1];
    return [...rawPoints.slice(0, -1), { ...last, valueUsd: liveValueUsd }];
  }, [rawPoints, liveValueUsd]);

  // Timeframes longer than the indexed history show the exact same points as
  // ALL, so grey them out. 7D (shortest) and ALL (longest) stay clickable, and
  // a selection that becomes unavailable falls back to ALL rather than pinning
  // the chart to a disabled button.
  const historySpanDays = useMemo(() => {
    if (points.length === 0) return 0;
    return (Math.floor(Date.now() / 1000) - points[0].timestamp) / DAY_SECONDS;
  }, [points]);
  const isTimeframeDisabled = (t: { key: TimeframeKey; days: number }) =>
    t.key !== "7D" && t.key !== "ALL" && t.days > historySpanDays;
  const effectiveTimeframe = TIMEFRAMES.some(t => t.key === timeframe && isTimeframeDisabled(t)) ? "ALL" : timeframe;
  const timeframeDays = TIMEFRAMES.find(t => t.key === effectiveTimeframe)?.days ?? 30;

  // Trim to selected window using the same "anchor at last point ≤ cutoff" rule
  // as SharePriceChartWidget so the Net Return number reflects gains from the
  // start of the window, not the all-time start.
  const visiblePoints = useMemo(() => {
    if (timeframeDays >= 36_500) return points;
    const cutoff = Math.floor(Date.now() / 1000) - timeframeDays * DAY_SECONDS;
    let anchorIdx = 0;
    for (let i = 0; i < points.length; i++) {
      if (points[i].timestamp <= cutoff) anchorIdx = i;
      else break;
    }
    return points.slice(anchorIdx);
  }, [points, timeframeDays]);

  const chartData = useMemo(
    () =>
      visiblePoints.map(p => ({
        date: new Date(p.timestamp * 1000).toISOString().slice(0, 10),
        supplied: p.suppliedUsd,
        value: p.valueUsd,
      })),
    [visiblePoints],
  );

  // Auto-fit the Y axis to the data instead of anchoring at $0: supplied vs.
  // current value can sit well under 1% apart, and a zero-based axis collapses
  // both series into a single flat line regardless of portfolio size.
  const yDomain = useMemo<[number, number] | [number, string]>(() => {
    if (chartData.length === 0) return [0, "auto"];
    let min = Infinity;
    let max = -Infinity;
    for (const p of chartData) {
      min = Math.min(min, p.supplied, p.value);
      max = Math.max(max, p.supplied, p.value);
    }
    const span = max - min;
    // Flat or single-point data gets a ±0.5%-of-magnitude band (min $1) so the
    // line renders mid-chart instead of hugging an edge.
    const pad = span > 0 ? span * 0.15 : Math.max(Math.abs(max) * 0.005, 1);
    return [Math.max(0, min - pad), max + pad];
  }, [chartData]);

  // Both stats reflect cumulative return on cost basis at the latest point so
  // the $ and % numbers describe the same thing. The timeframe selector scopes
  // the chart view only — not these headline stats — which keeps the percentage
  // meaningful on positions that have only one indexed event in the window.
  const latest = visiblePoints[visiblePoints.length - 1];
  const netReturn = latest ? latest.valueUsd - latest.suppliedUsd : null;
  const returnPct = latest && latest.suppliedUsd > 0 ? (netReturn! / latest.suppliedUsd) * 100 : null;

  // APY is the exception: it is a time-weighted return over the shown window,
  // compounded to a year, anchored at the first visible point exactly like the
  // share-price widget's realized APY — so the day count in the tooltip is the
  // window the chart is drawing. The days after the anchor carry the return
  // (each point is an end-of-day close, the last one running to now), and the
  // return is annualized over the time capital was actually deployed in those
  // days — not wall-clock time — so a position closed for weeks and reopened
  // an hour ago is neither annualized over the idle weeks nor let past the
  // one-day gate on their strength.
  const apy = useMemo(() => {
    if (visiblePoints.length < 2) return null;
    const days = visiblePoints.slice(1);
    const investedSec = days.reduce((sum, p) => sum + p.investedSeconds, 0);
    if (investedSec < MIN_APY_WINDOW_SECONDS) return null;
    const twr = timeWeightedReturn(days);
    if (twr == null) return null;
    const annualized = Math.pow(1 + twr, YEAR_SECONDS / investedSec) - 1;
    if (!Number.isFinite(annualized)) return null;
    const windowSec = Math.floor(Date.now() / 1000) - (visiblePoints[0].timestamp + DAY_SECONDS);
    return { pct: annualized * 100, windowDays: windowSec / DAY_SECONDS, investedDays: investedSec / DAY_SECONDS };
  }, [visiblePoints]);
  // "Annualized" is in the label so nobody reads the figure as the return over
  // the window; the window itself is named in the tooltip, and so is the time
  // capital was deployed when that is materially shorter than the window.
  const apyWindowText = !apy
    ? "the shown timeframe"
    : apy.windowDays - apy.investedDays > 0.5
      ? `the last ${Math.round(apy.windowDays)} days (annualized over the ${apy.investedDays.toFixed(1)} days your capital was deployed)`
      : `the last ${Math.round(apy.windowDays)} days`;
  const apyTip = `Annualized growth of the pool share price across your LP positions over ${apyWindowText}, with the portfolio revalued at every deposit and withdrawal and compounded to a full year. Deposits, withdrawals and token-price moves don't move it; entry/exit spreads show in Return %, not here. Needs at least one day with capital deployed.`;
  // "--" while nothing is loaded (matches the other cards); "N/A" once there is
  // history but not enough of it to annualize.
  const apyValue = apy ? formatPctSigned(apy.pct) : latest ? "N/A" : "--";

  // The aurora chart palette (bright cyan + bright blue) reads great on dark
  // mode but washes out on the light base100 (#F7F7FA). Swap to near-black +
  // medium grey in light mode so the lines, fills, and legend dots stay legible.
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme !== "light";
  const colors = getChartColors("aurora");
  const valueColor = isDark ? colors.variableRate : palettes.aurora.chartInkLight;
  const suppliedColor = isDark ? colors.fixedRate : palettes.aurora.chartMutedLight;

  return (
    // overflow visible so InfoTip bubbles escape the aurora `.card { overflow: hidden }`
    // clip — same override every other tooltip-bearing card widget carries.
    <div className="card" style={{ overflow: "visible" }}>
      <div className="card-body">
        <div className="rate-chart-widget__header">
          <div className="min-w-0">
            <h3 className="rate-chart-widget__title">LP Portfolio Performance</h3>
            <p className="rate-chart-widget__subtitle">
              Aggregate supplied capital vs. current value across all of your LP positions, in USD.
            </p>
          </div>
          <div className="rate-chart-widget__timeframes">
            {TIMEFRAMES.map(t => (
              <button
                key={t.key}
                className={`rate-chart-widget__tf-btn ${
                  effectiveTimeframe === t.key ? "rate-chart-widget__tf-btn--active" : ""
                } disabled:opacity-40 disabled:cursor-not-allowed`}
                disabled={isTimeframeDisabled(t)}
                title={isTimeframeDisabled(t) ? "Not enough history yet" : undefined}
                onClick={() => setTimeframe(t.key)}
              >
                {t.key}
              </button>
            ))}
          </div>
        </div>

        {/* APY is the flagship LP number, so it gets the whole width above the row.
            The figure skips `.stat-value` on purpose: the blueprint theme pins that
            class to 24px / primary with !important, which would flatten both the
            emphasis and the gain/loss tone. */}
        <div className="stat bg-base-200 p-5 mt-2">
          <div className="stat-title text-xs uppercase tracking-wider">
            Annualized APY
            <InfoTip width="w-64" align="left">
              {apyTip}
            </InfoTip>
          </div>
          <div
            className="font-mono font-bold text-4xl md:text-5xl leading-tight mt-1"
            style={{
              color: apy == null ? undefined : apy.pct >= 0 ? "var(--color-success)" : "var(--color-error)",
            }}
          >
            {apyValue}
          </div>
          <div className="text-xs text-base-content/50 mt-1">
            {apy
              ? `Time-weighted return over ${apyWindowText}, compounded to a year.`
              : latest
                ? "Needs at least one day with capital deployed."
                : "No LP history indexed yet."}
          </div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mt-3">
          <StatCard label="Supplied" value={latest ? formatUsd(latest.suppliedUsd) : "--"} />
          <StatCard label="Current Value" value={latest ? formatUsd(latest.valueUsd) : "--"} />
          <StatCard
            label="Net Return"
            value={netReturn == null ? "--" : formatUsdSigned(netReturn)}
            tone={netReturn == null ? "default" : netReturn >= 0 ? "success" : "error"}
          />
          <StatCard
            label="Return %"
            value={returnPct == null ? "--" : formatPctSigned(returnPct)}
            tone={returnPct == null ? "default" : returnPct >= 0 ? "success" : "error"}
            tip="Cumulative net return on your net supplied capital, since your first deposit. Not annualized."
            tipAlign="right"
          />
        </div>

        <div className="mt-4">
          {isLoading ? (
            <div className="flex items-center justify-center h-[280px]">
              <div className="loading loading-spinner loading-sm" />
            </div>
          ) : error ? (
            <div className="flex items-center justify-center h-[280px] text-error/80 text-sm">
              Failed to load portfolio history.
            </div>
          ) : chartData.length === 0 ? (
            <div className="flex items-center justify-center h-[280px] text-base-content/40 text-sm">
              No LP history indexed yet.
            </div>
          ) : (
            <ResponsiveContainer width="100%" height={280}>
              <AreaChart data={chartData} margin={{ top: 4, right: 12, bottom: 0, left: 4 }}>
                <defs>
                  <linearGradient id="lpValueFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={valueColor} stopOpacity={0.35} />
                    <stop offset="100%" stopColor={valueColor} stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke={FAINT_GRID} />
                <XAxis dataKey="date" tick={{ fontSize: 12, fill: "var(--color-base-content)" }} tickLine={false} />
                <YAxis
                  tick={{ fontSize: 12, fill: "var(--color-base-content)" }}
                  tickLine={false}
                  width={80}
                  domain={yDomain}
                  tickFormatter={(v: number) => formatUsd(v)}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "var(--color-base-200)",
                    border: `1px solid ${FAINT_BORDER}`,
                    fontSize: 12,
                    borderRadius: 0,
                  }}
                  labelStyle={{ color: MUTED_TEXT }}
                  formatter={(v: number, name: string) => [
                    formatUsd(v),
                    name === "value" ? "Current Value" : "Supplied",
                  ]}
                />
                <Legend
                  verticalAlign="top"
                  height={28}
                  iconType="plainline"
                  iconSize={18}
                  formatter={(name: string) => (name === "value" ? "Current Value" : "Supplied")}
                  wrapperStyle={{ fontSize: 14 }}
                />
                <Area
                  type="monotone"
                  dataKey="value"
                  stroke={valueColor}
                  strokeWidth={2}
                  fill="url(#lpValueFill)"
                  dot={{ fill: valueColor, stroke: "none", strokeWidth: 0, r: 5 }}
                  isAnimationActive={false}
                />
                <Area
                  type="stepAfter"
                  dataKey="supplied"
                  stroke={suppliedColor}
                  strokeWidth={2}
                  strokeDasharray="4 3"
                  fill="none"
                  dot={{ fill: suppliedColor, stroke: "none", strokeWidth: 0, r: 5 }}
                  isAnimationActive={false}
                />
              </AreaChart>
            </ResponsiveContainer>
          )}
        </div>
      </div>
    </div>
  );
};

export default LpPortfolioChartWidget;
