"use client";

import { type RateLabel, RateName, rateLabelText } from "./shared";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import {
  type ChartRow,
  type LegReading,
  fixedField,
  formatRatePct,
  formatSpreadBps,
  rateAxis,
  referenceField,
  smoothField,
} from "~~/utils/referenceRates";
import type { HistoryTimeframe } from "~~/utils/trade/rateHistory";

/** One market on the chart: its rate, colour and newest readings over the plotted window. */
export type ChartSeries = {
  key: string;
  label: RateLabel;
  color: string;
  fixed: LegReading | undefined;
  reference: LegReading | undefined;
};

/** A market's two lines. Each is toggled on its own; its id is the chart field it plots (fixedField / referenceField). */
export type Leg = "fixed" | "reference";
export const LEGS: readonly Leg[] = ["fixed", "reference"];
export const lineId = (seriesKey: string, leg: Leg) =>
  leg === "fixed" ? fixedField(seriesKey) : referenceField(seriesKey);

const LEG_NAME: Readonly<Record<Leg, string>> = { fixed: "Fixed", reference: "Ref" };
const LEG_TEXT: Readonly<Record<Leg, string>> = { fixed: "fixed rate", reference: "reference rate" };

const isRate = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Axis dates in UTC, so every visitor reads the same day for the same bar. */
const DAY_FMT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const DAY_YEAR_FMT = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});
const HOUR_FMT = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZone: "UTC",
});

/** A bar's time for the tooltip: the hour for hourly bars, the day for daily ones. */
const barTime = (t: number, timeframe: HistoryTimeframe) =>
  timeframe === "1d" ? DAY_YEAR_FMT.format(t * 1000) : `${HOUR_FMT.format(t * 1000)} UTC`;

/** A line's mark as the chart draws it: solid for the fixed rate, dashed for the reference rate. */
const LegMark = ({ color, leg }: { color: string; leg: Leg }) => (
  <svg width="18" height="6" viewBox="0 0 18 6" aria-hidden="true" className="shrink-0">
    <line
      x1="1"
      y1="3"
      x2="17"
      y2="3"
      stroke={color}
      strokeWidth={leg === "fixed" ? 2 : 1.5}
      strokeDasharray={leg === "fixed" ? undefined : "4 3"}
      strokeLinecap="round"
    />
  </svg>
);

/**
 * The legend: a card per market, in catalogue order, with one switch per line (its fixed rate and its reference
 * rate), each carrying that line's newest reading. A switched-off line keeps its card, number and colour, so turning
 * it back on finds it where it was; nothing is ever repainted.
 */
export const SeriesLegend = ({
  series,
  hidden,
  onToggle,
}: {
  series: readonly ChartSeries[];
  hidden: ReadonlySet<string>;
  onToggle: (lineId: string) => void;
}) => (
  <ul className="m-0 grid list-none gap-2 p-0 sm:grid-cols-2 lg:grid-cols-3">
    {series.map(s => {
      const spread = s.fixed && s.reference ? formatSpreadBps(s.fixed.pct, s.reference.pct) : undefined;
      return (
        <li key={s.key} className="grid gap-2 rounded-xl border border-base-content/15 p-2.5">
          <div className="flex items-center justify-between gap-3 px-0.5">
            <RateName label={s.label} />
            {spread && (
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-base-content/60">
                <span className="sr-only">Spread </span>
                {spread}
              </span>
            )}
          </div>
          <div role="group" aria-label={`${rateLabelText(s.label)} lines`} className="grid grid-cols-2 gap-1.5">
            {LEGS.map(leg => {
              const id = lineId(s.key, leg);
              const on = !hidden.has(id);
              const reading = leg === "fixed" ? s.fixed : s.reference;
              return (
                <button
                  key={leg}
                  type="button"
                  aria-pressed={on}
                  aria-label={`${rateLabelText(s.label)} ${LEG_TEXT[leg]}${
                    reading ? ` ${formatRatePct(reading.pct)}` : ""
                  }`}
                  onClick={() => onToggle(id)}
                  className={`flex min-h-11 items-center gap-2 rounded-lg border px-2.5 text-left transition-[opacity,background-color,border-color] duration-200 motion-reduce:transition-none hover:bg-base-content/[0.05] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary lg:min-h-9 ${
                    on
                      ? "border-base-content/15 bg-base-content/[0.03]"
                      : "border-dashed border-base-content/15 opacity-45"
                  }`}
                >
                  <LegMark color={s.color} leg={leg} />
                  <span className="text-xs text-base-content/70">{LEG_NAME[leg]}</span>
                  <span className="ml-auto font-mono text-[13px] tabular-nums text-base-content">
                    {reading ? formatRatePct(reading.pct) : null}
                  </span>
                </button>
              );
            })}
          </div>
        </li>
      );
    })}
  </ul>
);

type TooltipPayload = { active?: boolean; payload?: readonly { payload?: unknown }[] };

/**
 * Crosshair readout: every line that is on at the hovered bar, values first, then the market. The values are the
 * bar's own readings, never the smoothed line.
 */
const TenorTooltip = ({
  active,
  payload,
  series,
  hidden,
  timeframe,
}: TooltipPayload & { series: readonly ChartSeries[]; hidden: ReadonlySet<string>; timeframe: HistoryTimeframe }) => {
  const row = payload?.[0]?.payload as ChartRow | undefined;
  if (!active || !row) return null;
  const entries = series
    .map(s => {
      const fixedOn = !hidden.has(lineId(s.key, "fixed"));
      const referenceOn = !hidden.has(lineId(s.key, "reference"));
      const fixed = fixedOn ? row[fixedField(s.key)] : undefined;
      const reference = referenceOn ? row[referenceField(s.key)] : undefined;
      return { s, fixed: isRate(fixed) ? fixed : undefined, reference: isRate(reference) ? reference : undefined };
    })
    .filter(e => e.fixed !== undefined || e.reference !== undefined);
  if (entries.length === 0) return null;
  return (
    <div className="rate-chart__tooltip rate-chart__tooltip--aurora min-w-52">
      <p className="rate-chart__tooltip-time m-0">{barTime(row.t, timeframe)}</p>
      <ul className="m-0 mt-2 grid list-none gap-2 p-0">
        {entries.map(({ s, fixed, reference }) => (
          <li key={s.key} className="grid gap-0.5">
            <span className="flex items-center gap-2 font-mono text-[13px] tabular-nums text-base-content">
              {fixed !== undefined && <strong>{formatRatePct(fixed)}</strong>}
              {reference !== undefined && (
                <span className={fixed !== undefined ? "text-base-content/70" : "font-bold"}>
                  {fixed !== undefined ? `ref ${formatRatePct(reference)}` : `${formatRatePct(reference)} ref`}
                </span>
              )}
              {fixed !== undefined && reference !== undefined && (
                <span className="text-base-content/60">{formatSpreadBps(fixed, reference)}</span>
              )}
            </span>
            <span className="flex items-center gap-1.5 text-xs text-base-content/60">
              <svg width="12" height="4" viewBox="0 0 12 4" aria-hidden="true">
                <line x1="0" y1="2" x2="12" y2="2" stroke={s.color} strokeWidth="2" />
              </svg>
              {rateLabelText(s.label)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
};

/** The lowest and highest value the chart draws. Undefined with nothing to draw. */
const plottedRange = (rows: readonly ChartRow[], fields: readonly string[]) => {
  let min = Infinity;
  let max = -Infinity;
  for (const row of rows) {
    for (const f of fields) {
      const v = row[f];
      if (!isRate(v)) continue;
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  return min <= max ? { min, max } : undefined;
};

/**
 * One tenor's chart: per market, the fixed rate (solid) and the reference rate it settles on (dashed), in the
 * market's colour, on one percent axis, each line drawn only while it is switched on.
 *
 * Lines are monotone curves, which pass through every point they plot. With `smooth` they plot the smoothed fields
 * (smoothRows: a short moving average, one point per bar, the readings left untouched for the tooltip); without it,
 * the readings themselves. Either way a gap stays a gap (connectNulls off): an invalid oracle read is never drawn as
 * 0 or bridged over.
 */
export const TenorChart = ({
  rows,
  series,
  hidden,
  smooth,
  timeframe,
}: {
  /** Chart rows; with `smooth`, they carry the smoothed fields too. */
  rows: ChartRow[];
  series: readonly ChartSeries[];
  /** Line ids (lineId) switched off. */
  hidden: ReadonlySet<string>;
  smooth: boolean;
  timeframe: HistoryTimeframe;
}) => {
  const lines = series.flatMap(s =>
    LEGS.filter(leg => !hidden.has(lineId(s.key, leg))).map(leg => {
      const id = lineId(s.key, leg);
      return { s, leg, id, dataKey: smooth ? smoothField(id) : id };
    }),
  );
  const range = plottedRange(
    rows,
    lines.map(l => l.dataKey),
  );
  // Round steps on the axis, from what is drawn only, so switching a line off rescales to the ones left.
  const axis = range ? rateAxis(range.min, range.max) : undefined;
  return (
    // Fills its parent, which sets the height (shorter on phones).
    <ResponsiveContainer width="100%" height="100%">
      <LineChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
        <CartesianGrid vertical={false} stroke="var(--kv1-glass-border)" />
        <XAxis
          dataKey="t"
          type="number"
          scale="time"
          domain={["dataMin", "dataMax"]}
          axisLine={false}
          tickLine={false}
          tickMargin={10}
          minTickGap={48}
          interval="preserveStartEnd"
          tickFormatter={(t: number) => DAY_FMT.format(t * 1000)}
          tick={{ className: "rate-chart__tick rate-chart__tick--aurora", fill: "currentColor" }}
        />
        <YAxis
          type="number"
          domain={axis?.domain ?? ["auto", "auto"]}
          ticks={axis?.ticks}
          interval={0}
          axisLine={false}
          tickLine={false}
          width={56}
          tickFormatter={(v: number) => formatRatePct(v, axis?.decimals)}
          tick={{ className: "rate-chart__tick rate-chart__tick--aurora", fill: "currentColor" }}
        />
        <Tooltip
          cursor={{ stroke: "var(--kv1-text-muted)", strokeWidth: 1 }}
          content={<TenorTooltip series={series} hidden={hidden} timeframe={timeframe} />}
          isAnimationActive={false}
        />
        {lines.map(({ s, leg, id, dataKey }) => (
          <Line
            key={id}
            type="monotone"
            dataKey={dataKey}
            name={`${rateLabelText(s.label)} ${LEG_TEXT[leg]}`}
            stroke={s.color}
            strokeWidth={leg === "fixed" ? 2 : 1.5}
            strokeDasharray={leg === "fixed" ? undefined : "5 4"}
            strokeLinejoin="round"
            strokeLinecap="round"
            dot={false}
            activeDot={{ r: leg === "fixed" ? 4 : 3.5, strokeWidth: 2, stroke: "var(--color-base-100)", fill: s.color }}
            connectNulls={false}
            isAnimationActive={false}
          />
        ))}
      </LineChart>
    </ResponsiveContainer>
  );
};
