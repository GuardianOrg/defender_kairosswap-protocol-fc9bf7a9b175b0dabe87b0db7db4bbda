"use client";

import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { RateMap, type RateMapRow } from "./RateMap";
import { CHART_BOX, ReferenceRatesSkeleton } from "./ReferenceRatesSkeleton";
import { type ChartSeries, LEGS, type Leg, SeriesLegend, TenorChart, lineId } from "./TenorChart";
import { ChoiceChips, rateLabelOf, seriesColor } from "./shared";
import { TermSegmentedControl } from "~~/components/TermSegmentedControl";
import { termAdjective } from "~~/components/trade/labels";
import { EmptyState } from "~~/components/ui/EmptyState";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { type TradeCatalogue, useTradeCatalogue } from "~~/hooks/trade/useTradeCatalogue";
import { type SeriesRequest, type SeriesResult, useSwapRateSeries } from "~~/hooks/useSwapRateSeries";
import {
  type ChartRow,
  DEFAULT_RANGE,
  LATEST_LOOKBACK_MS,
  LATEST_TIMEFRAME,
  type LegReading,
  RANGES,
  type RangeKey,
  type RangeOption,
  defaultTenor,
  findTenor,
  latestLegs,
  mergeSeries,
  rangeFor,
  smoothRows,
  smoothingSpan,
  tenorKey,
  tenorShortLabel,
  tenorsOf,
} from "~~/utils/referenceRates";

const DAY_MS = 86_400_000;

/** Bulk switches over every market's lines; each line also switches on its own in the legend. */
type ShowPreset = "both" | Leg;
const SHOW_OPTIONS: readonly { value: ShowPreset; label: string }[] = [
  { value: "both", label: "Both" },
  { value: "fixed", label: "Fixed" },
  { value: "reference", label: "Reference" },
];
/** Which legs a preset leaves on. */
const presetShows = (preset: ShowPreset, leg: Leg) => preset === "both" || preset === leg;

type LineStyle = "smooth" | "raw";
const LINE_OPTIONS: readonly { value: LineStyle; label: string }[] = [
  { value: "smooth", label: "Smooth" },
  { value: "raw", label: "Raw" },
];
const RANGE_OPTIONS: readonly { value: RangeKey; label: string }[] = RANGES.map(r => ({
  value: r.key,
  label: r.label,
}));

const EYEBROW = "font-mono text-[11px] uppercase tracking-widest text-base-content/60";

/** A rate-map cell's request key: the rate and the tenor. */
const cellKey = (rateKey: string, termSec: number) => `${rateKey}@${termSec}`;

/** One chart as drawn: its tenor, rows and markets, and the range they were read over. */
type ChartModel = { tenor: number; rows: ChartRow[]; series: ChartSeries[]; range: RangeOption };

const retryFailed = (results: readonly SeriesResult[]) => {
  for (const r of results) if (r.status === "error") r.refetch();
};

/** A centred message in the chart's box (no history, an error, everything hidden). */
const ChartNotice = ({ children }: { children: ReactNode }) => (
  <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-sm text-base-content/70">
    {children}
  </div>
);

const METHODOLOGY = [
  {
    title: "Fixed rate",
    body: "What a market quotes to lock its rate for the whole tenor: its base-rate oracle's quote for that term plus the market's risk premium. It is shown before the pool's utilization fee and the protocol fee, which depend on trade size, so a quote on the market page can sit a little higher.",
  },
  {
    title: "Reference rate",
    body: "The floating rate a market settles on, annualised from the growth of the lending venue's onchain borrow index. Every tenor on one index settles on the same reference, so the gap between the lines is what each tenor's fixed rate adds or saves.",
  },
  {
    title: "Readings",
    body: "Sampled from the oracles every 5 minutes and averaged into hourly and daily bars. An invalid oracle read is left out of the average, and a bar with no valid read is drawn as a gap: never a zero, never a carried-over value. The chart smooths its lines over a few bars to read the trend (Raw turns it off); every number on the page is a reading.",
  },
] as const;

/**
 * The /reference-rates view: a tenor toggle over one chart per tenor (each market's fixed rate against the reference
 * rate it settles on), the rate map of every market by every tenor, and how the numbers are made.
 *
 * Markets come from useTradeCatalogue (the discoverable markets grouped by rate, each with its terms: the same list
 * /get-started offers, the 1-day term included). History comes from the API, one query per market: the selected
 * tenor's markets over the selected range for the chart, and the last few hours of every market for the map.
 * `?tenor=` and `?range=` hold the selection, so a link opens the same chart; defaults are left out of the URL.
 */
export const ReferenceRatesView = () => {
  const catalogue = useTradeCatalogue();
  return <ReferenceRatesContent catalogue={catalogue} />;
};

/** The view for a given catalogue: everything below the market list, which is the one read it does not make itself. */
export const ReferenceRatesContent = ({ catalogue }: { catalogue: TradeCatalogue }) => {
  const { targetNetwork } = useTargetNetwork();
  const chainId = targetNetwork.id;
  const { groups } = catalogue;

  // ── Selection, in the URL ────────────────────────────────────────────────────────────
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const tenors = useMemo(() => tenorsOf(groups), [groups]);
  const fallbackTenor = defaultTenor(tenors);
  const tenor = findTenor(tenors, searchParams.get("tenor")) ?? fallbackTenor;
  const range = rangeFor(searchParams.get("range"));

  const setParam = useCallback(
    (name: "tenor" | "range", value: string | null) => {
      const next = new URLSearchParams(searchParams.toString());
      if (value === null) next.delete(name);
      else next.set(name, value);
      const query = next.toString();
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
    },
    [searchParams, router, pathname],
  );
  const selectTenor = useCallback(
    (termSec: number) => setParam("tenor", termSec === fallbackTenor ? null : tenorKey(termSec)),
    [setParam, fallbackTenor],
  );
  const selectRange = useCallback((key: RangeKey) => setParam("range", key === DEFAULT_RANGE ? null : key), [setParam]);

  // Lines switched off, by line id (a market and a leg). Kept across tenors: a market's switches follow it.
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const toggleLine = useCallback(
    (id: string) =>
      setHidden(prev => {
        const next = new Set(prev);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    [],
  );
  const [lineStyle, setLineStyle] = useState<LineStyle>("smooth");
  const smooth = lineStyle === "smooth";

  // ── The selected tenor's chart ───────────────────────────────────────────────────────
  // Each market keeps its catalogue position, which picks its colour on every tenor.
  const onTenor = useMemo(
    () =>
      tenor === undefined
        ? []
        : groups.flatMap((group, index) => {
            const term = group.terms.find(t => t.termSec === tenor);
            return term ? [{ group, index, marketId: term.pair.longRateMarketId }] : [];
          }),
    [groups, tenor],
  );
  const chartRequests = useMemo<SeriesRequest[]>(
    () => (tenor === undefined ? [] : onTenor.map(s => ({ key: s.group.key, marketId: s.marketId, termSec: tenor }))),
    [onTenor, tenor],
  );
  const history = useSwapRateSeries(chainId, chartRequests, range.timeframe, range.days * DAY_MS);
  const settled = history.every(h => h.status !== "loading");

  const current = useMemo<ChartModel | undefined>(() => {
    if (tenor === undefined) return undefined;
    const byKey = new Map(history.map(h => [h.key, h.points]));
    const series = onTenor.map(({ group, index }) => {
      const { fixed, reference } = latestLegs(byKey.get(group.key) ?? []);
      return { key: group.key, label: rateLabelOf(group), color: seriesColor(index), fixed, reference };
    });
    return { tenor, rows: mergeSeries(history, range.timeframe), series, range };
  }, [tenor, history, onTenor, range]);

  // While another tenor or range loads, the last chart stays up, dimmed, instead of flashing a skeleton.
  const [held, setHeld] = useState<ChartModel | undefined>(undefined);
  useEffect(() => {
    if (settled && current) setHeld(current);
  }, [settled, current]);
  const shown = settled ? current : (held ?? current);
  const firstLoad = !settled && held === undefined;
  const refreshing = !settled && held !== undefined;
  const anyLineOn = !!shown?.series.some(s => LEGS.some(leg => !hidden.has(lineId(s.key, leg))));

  // The Show chips set every market's lines at once, and light up only while the lines match one of them.
  const preset = useMemo((): ShowPreset | undefined => {
    if (!shown || shown.series.length === 0) return undefined;
    const matches = (p: ShowPreset) =>
      shown.series.every(s => LEGS.every(leg => hidden.has(lineId(s.key, leg)) !== presetShows(p, leg)));
    return (["both", "fixed", "reference"] as const).find(matches);
  }, [shown, hidden]);
  const applyPreset = useCallback(
    (p: ShowPreset) =>
      setHidden(prev => {
        const next = new Set(prev);
        for (const s of shown?.series ?? []) {
          for (const leg of LEGS) {
            if (presetShows(p, leg)) next.delete(lineId(s.key, leg));
            else next.add(lineId(s.key, leg));
          }
        }
        return next;
      }),
    [shown],
  );

  // Smoothing is for the drawing only: the rows keep every reading, and the smoothed lines sit beside them.
  const plotRows = useMemo(() => {
    if (!shown) return [];
    if (!smooth) return shown.rows;
    const fields = shown.series.flatMap(s => LEGS.map(leg => lineId(s.key, leg)));
    return smoothRows(shown.rows, fields, shown.range.smoothBars);
  }, [shown, smooth]);
  const unavailable = history.length > 0 && history.every(h => h.status === "unavailable");
  const failed = settled && history.length > 0 && history.every(h => h.status === "error");
  const partlyFailed = settled && !failed && history.some(h => h.status === "error");

  // ── The rate map: every market's newest reading ─────────────────────────────────────
  const latestRequests = useMemo<SeriesRequest[]>(
    () =>
      groups.flatMap(g =>
        g.terms.map(t => ({ key: cellKey(g.key, t.termSec), marketId: t.pair.longRateMarketId, termSec: t.termSec })),
      ),
    [groups],
  );
  const latest = useSwapRateSeries(chainId, latestRequests, LATEST_TIMEFRAME, LATEST_LOOKBACK_MS);
  const mapLoading = latest.some(l => l.status === "loading");
  const { mapRows, asOf } = useMemo(() => {
    const legsByKey = new Map(latest.map(l => [l.key, latestLegs(l.points)]));
    let newest: number | undefined;
    const rows: RateMapRow[] = groups.map(g => {
      // Every tenor on a rate reads the same reference; the newest reading among them stands for it.
      let reference: LegReading | undefined;
      const cells = new Map<number, { marketId: string; fixed: LegReading | undefined }>();
      for (const t of g.terms) {
        const legs = legsByKey.get(cellKey(g.key, t.termSec));
        if (legs?.reference && (!reference || legs.reference.t > reference.t)) reference = legs.reference;
        if (legs?.fixed && (newest === undefined || legs.fixed.t > newest)) newest = legs.fixed.t;
        cells.set(t.termSec, { marketId: t.pair.longRateMarketId, fixed: legs?.fixed });
      }
      return { key: g.key, label: rateLabelOf(g), reference, cells };
    });
    return { mapRows: rows, asOf: newest };
  }, [groups, latest]);

  // ── Render ───────────────────────────────────────────────────────────────────────────
  if (catalogue.status === "loading") return <ReferenceRatesSkeleton />;
  if (catalogue.status === "error") {
    return (
      <EmptyState title="Rates are unavailable right now" subtitle="The market list could not be read.">
        <button type="button" className="btn btn-primary btn-sm mt-4 min-h-11 px-6" onClick={catalogue.retry}>
          Try again
        </button>
      </EmptyState>
    );
  }
  if (catalogue.status === "empty" || tenor === undefined || !shown) {
    return <EmptyState title="No rates listed yet" subtitle={`No markets are open on ${targetNetwork.name}.`} />;
  }

  const span = smoothingSpan(shown.range);

  const chartBody = (() => {
    if (unavailable) return <ChartNotice>Rate history is not recorded for {targetNetwork.name}.</ChartNotice>;
    if (firstLoad) return <span className="skeleton block h-full w-full rounded-xl" aria-hidden="true" />;
    if (failed) {
      return (
        <ChartNotice>
          <p className="m-0 font-semibold text-base-content">Couldn&apos;t load rate history</p>
          <button type="button" className="btn btn-primary btn-sm min-h-11 px-6" onClick={() => retryFailed(history)}>
            Try again
          </button>
        </ChartNotice>
      );
    }
    if (shown.rows.length === 0) {
      return <ChartNotice>No readings for this tenor in the last {range.days} days yet.</ChartNotice>;
    }
    if (!anyLineOn) return <ChartNotice>Every line is off. Switch one on above to chart it.</ChartNotice>;
    return (
      <TenorChart
        rows={plotRows}
        series={shown.series}
        hidden={hidden}
        smooth={smooth}
        timeframe={shown.range.timeframe}
      />
    );
  })();

  return (
    // grid-cols-1 is minmax(0, 1fr): without it the rate map's table would widen the column past a phone screen.
    <div className="grid grid-cols-1 gap-12">
      <section aria-labelledby="tenor-chart-title" className="grid grid-cols-1 gap-4">
        {/* One row of controls above the chart they scope. */}
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div className="flex flex-col gap-1.5">
            <span className={EYEBROW}>Tenor</span>
            <TermSegmentedControl
              ariaLabel="Tenor"
              options={tenors.map(t => ({ value: tenorKey(t), label: tenorShortLabel(t) }))}
              value={tenorKey(tenor)}
              onChange={value => {
                const next = findTenor(tenors, value);
                if (next !== undefined) selectTenor(next);
              }}
            />
          </div>
          <div className="flex flex-wrap gap-x-6 gap-y-3">
            <ChoiceChips label="Show" options={SHOW_OPTIONS} value={preset} onChange={applyPreset} />
            <ChoiceChips label="Lines" options={LINE_OPTIONS} value={lineStyle} onChange={setLineStyle} />
            <ChoiceChips label="Range" options={RANGE_OPTIONS} value={range.key} onChange={selectRange} />
          </div>
        </div>

        <div className="card rate-chart-widget">
          <div className="card-body gap-4 p-4 sm:p-6">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <h2 id="tenor-chart-title" className="m-0 text-2xl font-normal md:text-3xl">
                {termAdjective(shown.tenor)} rates
              </h2>
              <p className="m-0 text-xs text-base-content/60" aria-live="polite">
                {shown.range.timeframe === "1d" ? "Daily" : "Hourly"} averages
                {smooth && span ? `, smoothed over ${span}` : ""} · annual rates
                {refreshing ? " · updating…" : ""}
              </p>
            </div>
            <SeriesLegend series={shown.series} hidden={hidden} onToggle={toggleLine} />
            <div
              className={`${CHART_BOX} transition-opacity duration-200 motion-reduce:transition-none ${
                refreshing ? "opacity-50" : ""
              }`}
            >
              {chartBody}
            </div>
            {partlyFailed && (
              <p className="m-0 text-xs text-base-content/70">
                Some markets couldn&apos;t be loaded.{" "}
                <button type="button" className="link" onClick={() => retryFailed(history)}>
                  Try again
                </button>
              </p>
            )}
            <p className="m-0 text-xs leading-relaxed text-base-content/60">
              Solid: the fixed rate each market quotes for a {termAdjective(shown.tenor)} term. Dashed: the floating
              reference rate it settles on. Switch any line on or off in its market&apos;s card.
              {smooth && span
                ? ` Lines are smoothed over ${span}; point at the chart for each ${shown.range.timeframe === "1d" ? "daily" : "hourly"} reading, or pick Raw.`
                : ""}
            </p>
          </div>
        </div>
      </section>

      <section aria-labelledby="rate-map-title" className="grid grid-cols-1 gap-4">
        <div>
          <h2 id="rate-map-title" className="m-0 text-3xl font-normal">
            Rate map
          </h2>
          <p className="m-0 mt-1 text-sm text-base-content/70">Every market at every tenor, at its newest reading.</p>
        </div>
        <RateMap
          rows={mapRows}
          tenors={tenors}
          selected={tenor}
          onSelect={selectTenor}
          loading={mapLoading}
          asOf={asOf}
        />
      </section>

      <section aria-labelledby="methodology-title" className="grid grid-cols-1 gap-4">
        <h2 id="methodology-title" className="m-0 text-3xl font-normal">
          How these rates are made
        </h2>
        <ul className="m-0 grid list-none gap-4 p-0 md:grid-cols-3">
          {METHODOLOGY.map(({ title, body }) => (
            <li key={title} className="card bg-base-200">
              <div className="card-body gap-2 p-5">
                <p className="m-0 font-semibold text-base-content">{title}</p>
                <p className="m-0 text-sm leading-relaxed text-base-content/70">{body}</p>
              </div>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
};
