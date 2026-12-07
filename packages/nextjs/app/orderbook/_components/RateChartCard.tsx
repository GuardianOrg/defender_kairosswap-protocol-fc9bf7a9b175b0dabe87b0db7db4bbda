import { useState } from "react";
import { useHyperliquidPredictedFunding } from "./useHyperliquidPredictedFunding";
import { ScheduledBook } from "./useOrderBook";
import { TWAR_WINDOWS, type Twars, useRateTwars } from "./useRateTwars";
import { InfoTip } from "~~/components/InfoTip";
import { RateChart } from "~~/components/RateChartWidget";
import { RATE_HISTORY_MARKET, formatRate } from "~~/utils/rateOrderBook";

const TIMEFRAMES = ["5m", "1H", "1D", "1W", "1M"] as const;
/** Funding settles hourly, so a funding book has no 5-minute view. */
const FUNDING_TIMEFRAMES = TIMEFRAMES.filter(tf => tf !== "5m");

type Props = {
  data: ScheduledBook;
  /** The rate in the ticket (in %), drawn across the chart. */
  selectedRate: number | undefined;
};

/** The variable rate's history, with the settlement band and the settled and trailing TWARs under it. */
export const RateChartCard = ({ data, selectedRate }: Props) => {
  const { profile, math, series, expiry } = data;
  const funding = profile.kind === "funding";
  const [timeframe, setTimeframe] = useState<(typeof TIMEFRAMES)[number]>("1D");
  // A funding feed's history is recorded under its own address (the swap market data Lambda's FUNDING_SOURCES).
  const historyMarket = funding
    ? data.indexSource?.toLowerCase()
    : data.indexSource
      ? RATE_HISTORY_MARKET[data.indexSource.toLowerCase()]
      : undefined;
  const { twars, error } = useRateTwars(historyMarket, funding);
  const predicted = useHyperliquidPredictedFunding(funding ? profile.hlCoin : undefined);
  const band = series && math && series.openedAt !== 0n ? math.bandRates(series, expiry) : undefined;
  const reference = selectedRate !== undefined ? { rate: selectedRate, label: "Rate" } : undefined;
  const hasHistory = !!historyMarket;
  // The rate now, from the book's own source: the history's stored samples run a few minutes behind it. A
  // funding book has no rate between settlements, so its tail is the prediction for the hour in progress.
  const rateNow = !funding ? data.currentRate : undefined;
  const live = funding
    ? predicted === undefined
      ? undefined
      : { t: Date.now(), rate: predicted, label: "Predicted, this hour" }
    : rateNow === undefined
      ? undefined
      : { t: data.now * 1000, rate: Number(rateNow) / 1e16, label: "Now" };

  return (
    <div className="card h-full bg-base-200 border border-base-content/10">
      <div className="card-body p-5 gap-3">
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="text-xl m-0">Variable rate</h2>
          {rateNow !== undefined && (
            <span className="text-sm text-base-content/60">
              Now <span className="tabular-nums text-base text-base-content">{formatRate(rateNow, 2)}</span>
            </span>
          )}
          {funding && predicted !== undefined && (
            <span className="inline-flex items-center gap-1 text-sm text-base-content/60">
              Predicted <span className="tabular-nums text-base text-base-content">{predicted.toFixed(2)}%</span>
              <InfoTip width="w-64" align="right" label="Predicted funding">
                {profile.venue}&apos;s estimate of the funding for the hour in progress, annualized, from its public
                API. It follows the perp&apos;s premium over the index price so far this hour, so it moves until the
                hour settles. Trades settle on the settled hourly rates, not this estimate.
              </InfoTip>
            </span>
          )}
        </div>
        {hasHistory ? (
          <>
            <div className="rate-chart-widget__timeframes" role="group" aria-label="Chart timeframe">
              {(funding ? FUNDING_TIMEFRAMES : TIMEFRAMES).map(tf => (
                <TimeframeButton key={tf} label={tf} active={timeframe === tf} onClick={() => setTimeframe(tf)} />
              ))}
            </div>
            <RateChart
              timeframe={timeframe}
              marketId={historyMarket}
              variableOnly={profile.chartLabel}
              height={420}
              reference={reference}
              live={live}
              chainId={data.chainId}
            />
          </>
        ) : (
          <p className="px-3 py-2 text-sm text-base-content/50">No rate history is recorded for this index yet.</p>
        )}
        {band && (
          <div className="flex items-center justify-between gap-2 rounded-lg bg-base-300/40 px-3 py-2 text-sm">
            <span className="flex items-center gap-1 text-base-content/70">
              Settlement band
              <InfoTip width="w-64">
                At the end, the series&apos; average rate is held inside this range before trades settle. It caps every
                trade&apos;s win and loss, which is why collateral covers the worst case and nothing is liquidated.
                It&apos;s centred on the prior 24h average.
              </InfoTip>
            </span>
            <span className="tabular-nums">
              {formatRate(band.lo, 2)} – {formatRate(band.hi, 2)}
            </span>
          </div>
        )}
        {/* Without a history the trailing TWARs read "—", but the last series' result still shows. */}
        <TwarRow
          twars={twars}
          error={!hasHistory || error}
          lastSeries={math?.settledTwar(data.prevSeries, data.prevExpiry)}
          source={`the hourly rate history of ${profile.rate} the chart plots`}
        />
      </div>
    </div>
  );
};

const TimeframeButton = ({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) => (
  <button
    type="button"
    aria-pressed={active}
    className={`rate-chart-widget__tf-btn ${active ? "rate-chart-widget__tf-btn--active" : ""}`}
    onClick={onClick}
  >
    {label}
  </button>
);

/** The previous series' settled TWAR, then trailing TWARs of the variable rate, under the chart. */
const TwarRow = ({
  twars,
  error,
  lastSeries,
  source,
}: {
  twars: Twars | null;
  error: boolean;
  lastSeries: { rate: bigint; atBandLimit: boolean } | undefined;
  /** Where the trailing TWARs come from, for the tooltip. */
  source: string;
}) => {
  const trailing = (value: number | null | undefined) =>
    value === undefined ? (error ? "—" : "…") : value === null ? "—" : `${(value * 100).toFixed(2)}%`;
  return (
    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 rounded-lg border border-base-content/10 p-3 text-center">
      <Twar
        value={lastSeries ? formatRate(lastSeries.rate, 2) : "—"}
        note={lastSeries?.atBandLimit ? "band limit" : undefined}
        label="Last series"
        tip="The rate the previous series settled at, from its on-chain index. If it hit the settlement band, it settled on the band edge, not the actual rate."
      />
      {TWAR_WINDOWS.map((w, i) => (
        <Twar
          key={w.label}
          value={trailing(twars?.[w.label])}
          label={`${w.label} TWAR`}
          tip={
            i === TWAR_WINDOWS.length - 1
              ? `Time-weighted average over the last 24 hours, 48 hours and 7 days, from ${source}.`
              : undefined
          }
          align="right"
        />
      ))}
    </div>
  );
};

const Twar = ({
  value,
  note,
  label,
  tip,
  align = "center",
}: {
  value: string;
  note?: string;
  label: string;
  tip?: string;
  align?: "center" | "right";
}) => (
  <div>
    <div className="tabular-nums text-base">
      {value}
      {note && <span className="ml-1 text-[11px] text-base-content/50">({note})</span>}
    </div>
    <div className="inline-flex items-center gap-1 text-xs text-base-content/60">
      {label}
      {tip && (
        <InfoTip width="w-64" align={align}>
          {tip}
        </InfoTip>
      )}
    </div>
  </div>
);
