"use client";

import React, { useMemo, useState } from "react";
import { Area, AreaChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { formatUnits } from "viem";
import { InfoTip } from "~~/components/InfoTip";
import { LoadingText } from "~~/components/ui/LoadingText";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useMarketSharePriceHistory, useMarketSupplyApy } from "~~/hooks/useIndexer";
import { indexerChainName } from "~~/utils/scaffold-eth";
import { useMarketPoolState, usePoolSharePrice } from "~~/utils/swapMarkets";

type TimeframeKey = "7D" | "30D" | "90D" | "1Y" | "ALL";

// `days` for ALL is large enough that it never trims the series.
const TIMEFRAMES: { key: TimeframeKey; days: number }[] = [
  { key: "7D", days: 7 },
  { key: "30D", days: 30 },
  { key: "90D", days: 90 },
  { key: "1Y", days: 365 },
  { key: "ALL", days: 36_500 },
];

const DEFAULT_TIMEFRAME: TimeframeKey = "7D";
const DAY_SECONDS = 86_400;

// Chart chrome colors. DaisyUI 5 exposes whole colors under `--color-*`; the v4
// `--p` / `--bc` / `--b2` HSL triples this file used to interpolate no longer
// exist, so `hsl(var(--p))` parsed as an invalid color — SVG then fell back to
// the property's initial value (stroke `none`, fill black), which is what blanked
// the burn line and the grid. Alpha comes from color-mix, not an `/ x` suffix.
const FAINT_GRID = "color-mix(in srgb, var(--color-base-content) 10%, transparent)";
const FAINT_BORDER = "color-mix(in srgb, var(--color-base-content) 15%, transparent)";
const MUTED_TEXT = "color-mix(in srgb, var(--color-base-content) 70%, transparent)";

const formatSharePrice = (wad: bigint | undefined | null, digits = 6): string => {
  if (wad === undefined || wad === null) return "--";
  return Number(formatUnits(wad, 18)).toFixed(digits);
};

type ChartPoint = { date: string; mintPrice: number; burnPrice: number };

/** UTC day label ("2026-09-23") for a unix-seconds instant — the chart's x key. */
const dayLabel = (unixSeconds: number): string => new Date(unixSeconds * 1000).toISOString().slice(0, 10);

/**
 * Format already-daily price points (sourced from `marketMetricsDaily`) for the
 * recharts area chart. Each input point's `timestamp` is the UTC midnight of a
 * UTC day in unix seconds. Rows indexed before the mint/burn split have null
 * mint/burn prices — fall back to the fair price, which WAS the execution
 * price before the split shipped.
 */
function toChartSeries(
  points: { timestamp: number; sharePrice: bigint; mintPrice: bigint | null; burnPrice: bigint | null }[],
): ChartPoint[] {
  return points.map(p => ({
    date: dayLabel(p.timestamp),
    mintPrice: Number(formatUnits(p.mintPrice ?? p.sharePrice, 18)),
    burnPrice: Number(formatUnits(p.burnPrice ?? p.sharePrice, 18)),
  }));
}

/**
 * Carry the series up to the live prices the stat cards are reading.
 *
 * `marketMetricsDaily` rows are written ONLY on value-moving events, so a market
 * with a quiet week has no rows for that week even though its mark moved every
 * block — the line stopped days back while the Burn Price card above it showed
 * today's number, and the % Change card measured to a point the chart never
 * plotted. One live point closes that gap.
 *
 * Today's row, if it exists, is that day's close as of its last event; the live
 * read is strictly fresher, so it REPLACES rather than appends — two entries
 * sharing an x label would otherwise double the day.
 */
function withLivePoint(
  series: ChartPoint[],
  mintPrice: bigint | undefined,
  burnPrice: bigint | undefined,
): ChartPoint[] {
  // An empty series stays empty: one live dot on its own is not a history, and the
  // caller's "nothing indexed yet" message says more than a lone point would.
  if (series.length === 0 || mintPrice === undefined || burnPrice === undefined) return series;
  const live: ChartPoint = {
    date: dayLabel(Math.floor(Date.now() / 1000)),
    mintPrice: Number(formatUnits(mintPrice, 18)),
    burnPrice: Number(formatUnits(burnPrice, 18)),
  };
  const last = series[series.length - 1];
  if (last && last.date === live.date) return [...series.slice(0, -1), live];
  return [...series, live];
}

const Y_TICK_TARGET = 5;
// Hard ceiling on the tick count. Snapping the step up and the window out adds at most one
// tick per edge, so this never binds in practice; it is the structural guarantee that the
// array stays small whatever the series looks like.
const Y_TICK_MAX = 8;
// Floor for the y-axis span, as a fraction of the price level. Share prices sit near par
// and can differ by parts per million; without a floor the axis span collapses toward zero.
const MIN_Y_SPAN_RATIO = 1e-4;
// The step is snapped up to one of these times a power of ten, so ticks land on round
// values and par falls on a gridline whenever it lies inside the window.
const NICE_STEPS = [1, 2, 5, 10];

/**
 * Explicit y-axis domain, tick positions and label precision for the price series.
 *
 * The axis is derived here rather than left to recharts' `domain={["auto","auto"]}`,
 * which builds its own tick array: on a near-flat series the derived step underflows
 * relative to the domain, and recharts' range generator only stops at a hardcoded
 * 100_000-entry guard — React then renders an axis tick element per entry and blocks
 * the main thread. Deriving the ticks bounds that array by construction.
 *
 * Precision is derived from the tick step for the same reason: a fixed 4dp formatter
 * renders every tick of a sub-basis-point spread as the same string.
 */
function buildYAxis(rows: { mintPrice: number; burnPrice: number }[]): {
  domain: [number, number];
  ticks: number[];
  decimals: number;
} {
  const values = rows.flatMap(r => [r.mintPrice, r.burnPrice]).filter(v => Number.isFinite(v));
  // An all-non-finite series can't reach the chart (it renders only for a non-empty
  // series), but anchor at par rather than falling back to an auto domain.
  let lo = values.length ? values.reduce((a, b) => Math.min(a, b)) : 1;
  let hi = values.length ? values.reduce((a, b) => Math.max(a, b)) : 1;

  const dataLo = lo;
  const minSpan = Math.max(Math.abs(hi), 1) * MIN_Y_SPAN_RATIO;
  if (hi - lo < minSpan) {
    const mid = (lo + hi) / 2;
    lo = mid - minSpan / 2;
    hi = mid + minSpan / 2;
  } else {
    const pad = (hi - lo) * 0.05;
    lo -= pad;
    hi += pad;
  }
  // Opening the window can reach below zero on a pool priced near the share-price floor.
  // A share price is never negative, so don't let the axis imply it can be.
  if (dataLo >= 0 && lo < 0) lo = 0;

  const rawStep = (hi - lo) / (Y_TICK_TARGET - 1);
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const step = (NICE_STEPS.find(n => n >= rawStep / magnitude - 1e-12) ?? 10) * magnitude;

  // Snap the window outward to multiples of the step, so every tick is a round value.
  const min = Math.floor(lo / step) * step;
  const max = Math.ceil(hi / step) * step;
  const count = Math.min(Y_TICK_MAX, Math.round((max - min) / step) + 1);

  return {
    domain: [min, max],
    ticks: Array.from({ length: count }, (_, i) => min + step * i),
    decimals: Math.min(8, Math.max(2, Math.ceil(-Math.log10(step)) + 1)),
  };
}

const StatCard: React.FC<{
  label: string;
  value: string;
  tip?: string;
  /** Bubble growth direction — "right" for cards near the widget's right edge. */
  tipAlign?: "center" | "left" | "right";
  tone?: "default" | "success" | "error";
}> = ({ label, value, tip, tipAlign = "center", tone = "default" }) => (
  <div className="stat bg-base-200 p-4">
    <div className="stat-title text-xs uppercase tracking-wider">
      {label}
      {tip && (
        <InfoTip width="w-64" align={tipAlign}>
          {tip}
        </InfoTip>
      )}
    </div>
    <div
      className="stat-value text-xl font-mono"
      style={{
        color: tone === "success" ? "var(--color-success)" : tone === "error" ? "var(--color-error)" : undefined,
      }}
    >
      {value}
    </div>
  </div>
);

/**
 * Daily LP share-price history chart + headline stats for a single market.
 * Mirrors the detail view at `/tools/lp-share-price/[marketId]` so the market
 * page's "earn" view shows LP economics in place of the Rate History chart.
 *
 * The timeframe selector drives everything that HAS a period — the chart range,
 * Start Price and % Change — so those always describe the same window. The APY
 * tile is deliberately outside it: it is a spot fee yield off the live book, so
 * it has no window to agree about.
 */
const SharePriceChartWidget: React.FC<{
  marketId: string;
  marketDescription?: string;
}> = ({ marketId, marketDescription }) => {
  const { targetNetwork } = useTargetNetwork();
  const chain = indexerChainName(targetNetwork);

  const [timeframe, setTimeframe] = useState<TimeframeKey>(DEFAULT_TIMEFRAME);
  const timeframeDays = TIMEFRAMES.find(t => t.key === timeframe)?.days ?? 7;

  const { data: currentSharePriceRaw } = usePoolSharePrice(marketId);
  const currentSharePrice = currentSharePriceRaw as bigint | undefined;
  // Live mint/burn prices for the headline cards (Views lens). Falls back to the
  // fair midpoint while the new lens isn't deployed on this chain.
  const { poolState } = useMarketPoolState(marketId);
  const currentMintPrice = poolState?.mintPrice ?? currentSharePrice;
  const currentBurnPrice = poolState?.burnPrice ?? currentSharePrice;
  // Supply APY is a SPOT rate off the live book, so it is deliberately outside the
  // timeframe selector — the selector drives the chart, Start Price and % Change only.
  const {
    apy: supplyApy,
    apyFormatted,
    isLoading: apyLoading,
    hasInsufficientData,
  } = useMarketSupplyApy(marketId, chain, poolState?.totalCollateral);

  const { points, isLoading: historyLoading } = useMarketSharePriceHistory(marketId, chain);

  // Trim the full daily history to the selected timeframe. Start at the last
  // snapshot AT or BEFORE the cutoff, so the chart, Start Price and % Change all
  // span exactly the same window (the APY tile is a spot rate and spans none).
  // Falls back to the earliest point for markets younger than the window. ALL
  // keeps everything.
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

  const daily = useMemo(
    () => withLivePoint(toChartSeries(visiblePoints), currentMintPrice, currentBurnPrice),
    [visiblePoints, currentMintPrice, currentBurnPrice],
  );
  const yAxis = useMemo(() => buildYAxis(daily), [daily]);

  // % change over the visible window, MINT-to-mint: from the first visible
  // snapshot's mint price (the Start Price card) to the live mint price. The mint
  // price is the accrued mark with no vesting deduction, which makes it the pool's
  // earned value per share — so a forced exit lands in the window it was earned in
  // and the drip that follows moves this number not at all. Burn-to-burn instead
  // reports a settlement windfall as a LOSS: the reserve is withheld the moment it
  // is booked and only returns over the following 30 days. What a share fetches on
  // exit is the Burn Price card's job, right beside this one. Pre-split rows and
  // old lenses fall back to the fair price on their respective side.
  const pctChange = useMemo(() => {
    if (visiblePoints.length === 0 || currentMintPrice === undefined) return null;
    const start = Number(formatUnits(visiblePoints[0].mintPrice ?? visiblePoints[0].sharePrice, 18));
    const end = Number(formatUnits(currentMintPrice, 18));
    if (!start) return null;
    return (end / start - 1) * 100;
  }, [visiblePoints, currentMintPrice]);

  const startPrice = visiblePoints[0] ? (visiblePoints[0].mintPrice ?? visiblePoints[0].sharePrice) : undefined;

  // "(Current)" is part of the NAME because the tile beside it carries a window: without it,
  // a spot rate and a trailing return sit adjacent with nothing saying they measure different
  // things, and a market that had a great week on a book that has since emptied just looks like
  // an arithmetic error. Fee yield is never negative, so this tile has no error tone.
  const apyValue = hasInsufficientData ? "N/A" : apyLoading ? "--" : (apyFormatted ?? "--");
  const apyTone: "default" | "success" = supplyApy == null || supplyApy === 0 ? "default" : "success";

  return (
    // overflow visible so InfoTip bubbles escape the aurora `.card { overflow: hidden }`
    // clip — same override every other tooltip-bearing card widget carries.
    <div className="card" style={{ overflow: "visible" }}>
      <div className="card-body">
        {/* Tablets put this card in a half-width column beside the supply form, so the header stacks
            there as it does on phones instead of squeezing the title beside the timeframes. */}
        <div className="rate-chart-widget__header md:max-lg:flex-col! md:max-lg:items-start!">
          <div className="min-w-0">
            <h3 className="rate-chart-widget__title">Share Price History</h3>
            <p className="rate-chart-widget__subtitle">
              {marketDescription === "Loading..." ? (
                <LoadingText className="w-40" />
              ) : (
                marketDescription || `Market: ${marketId}`
              )}
            </p>
          </div>
          <div className="rate-chart-widget__timeframes" role="group" aria-label="Chart timeframe">
            {TIMEFRAMES.map(t => (
              <button
                key={t.key}
                type="button"
                aria-pressed={timeframe === t.key}
                className={`rate-chart-widget__tf-btn ${
                  timeframe === t.key ? "rate-chart-widget__tf-btn--active" : ""
                }`}
                onClick={() => setTimeframe(t.key)}
              >
                {t.key}
              </button>
            ))}
          </div>
        </div>

        {/* Five across only once the card is full width; the tablet half-width column keeps two. */}
        <div className="grid grid-cols-2 md:grid-cols-5 md:max-lg:grid-cols-2 gap-3 mt-2">
          <StatCard
            label="Start Price"
            value={formatSharePrice(startPrice)}
            tip="Mint price at the start of the selected timeframe — what one share was worth then, on the same basis as the Mint Price beside it."
          />
          <StatCard
            label="Mint Price"
            value={formatSharePrice(currentMintPrice)}
            tip="Price a new deposit converts at right now — the pool's earned value per share, including settlement gains still vesting in. The gap to the burn price is mostly that pending vest: a deposit pays full freight for it instead of skimming it from the LPs it is owed to."
          />
          <StatCard
            label="Burn Price"
            value={formatSharePrice(currentBurnPrice)}
            tip="Price one share fetches on withdrawal right now, before any profit-vest cap. While a settlement reserve is vesting in this sits below the mint price, because exiting early forfeits your share of the pending vest — so it is your exit value, not what the position is worth if you hold."
          />
          <StatCard
            label={`% Change (${timeframe})`}
            value={pctChange === null ? "--" : `${pctChange >= 0 ? "+" : ""}${pctChange.toFixed(4)}%`}
            tone={pctChange === null ? "default" : pctChange >= 0 ? "success" : "error"}
            tip="Change in the pool's value per share over the selected timeframe — what the pool earned, including settlement gains still vesting in. Backward-looking, so it can differ sharply from the APY beside it."
            tipAlign="right"
          />
          <StatCard
            label="APY (Current)"
            value={apyValue}
            tone={apyTone}
            tip="Annualized fee income the market's live swaps are paying, over the whole pool — the forward rate on today's book, not a return over the timeframe. Excludes rate P&L, which is the LP's risk rather than their yield and shows up in the Mint/Burn spread."
            tipAlign="right"
          />
        </div>

        <div className="mt-4">
          <h4 className="font-mono text-sm uppercase tracking-wider text-base-content/60 mb-3">
            Daily Mint & Burn Price History
          </h4>
          {historyLoading ? (
            <div className="flex items-center justify-center h-[260px]">
              <div className="loading loading-spinner loading-sm" />
            </div>
          ) : daily.length === 0 ? (
            <div className="flex items-center justify-center h-[260px] text-base-content/40 text-sm">
              {points.length === 0
                ? "No share-price events indexed for this market yet."
                : "No share-price data in the selected timeframe."}
            </div>
          ) : (
            <ResponsiveContainer width="100%" height={260}>
              <AreaChart data={daily} margin={{ top: 4, right: 12, bottom: 0, left: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke={FAINT_GRID} />
                <XAxis dataKey="date" tick={{ fontSize: 10, fill: "var(--color-base-content)" }} tickLine={false} />
                <YAxis
                  tick={{ fontSize: 10, fill: "var(--color-base-content)" }}
                  tickLine={false}
                  width={70}
                  domain={yAxis.domain}
                  ticks={yAxis.ticks}
                  tickFormatter={(v: number) => v.toFixed(yAxis.decimals)}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "var(--color-base-200)",
                    border: `1px solid ${FAINT_BORDER}`,
                    fontSize: 12,
                    borderRadius: 0,
                  }}
                  labelStyle={{ color: MUTED_TEXT }}
                  formatter={(value: number, name: string) => [value.toFixed(6), name]}
                />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                {/* Burn (what shares fetch on exit) is the filled primary series; mint
                    (what a deposit pays) is a stroke-only overlay. The two bound the
                    fair midpoint, so no separate fair line is drawn.

                    `linear` with a dot per point, NOT `monotone`: rows land only on
                    value-moving events, so a quiet stretch is a gap in observation, not
                    a smooth glide. A spline through two points a week apart draws a
                    confident curve over data that does not exist — the straight segment
                    plus visible endpoints lets a reader see which values were measured
                    and which are interpolation. */}
                <Area
                  type="linear"
                  dataKey="burnPrice"
                  name="Burn Price"
                  stroke="var(--color-primary)"
                  fill="var(--color-primary)"
                  fillOpacity={0.2}
                  dot={{ r: 2, fill: "var(--color-primary)", strokeWidth: 0 }}
                  activeDot={{ r: 4 }}
                />
                <Area
                  type="linear"
                  dataKey="mintPrice"
                  name="Mint Price"
                  stroke="var(--color-warning)"
                  fill="none"
                  fillOpacity={0}
                  dot={{ r: 2, fill: "var(--color-warning)", strokeWidth: 0 }}
                  activeDot={{ r: 4 }}
                />
              </AreaChart>
            </ResponsiveContainer>
          )}
        </div>
      </div>
    </div>
  );
};

export default SharePriceChartWidget;
