"use client";

import { ConnectGate } from "~~/components/ConnectGate";
import { InfoTip } from "~~/components/InfoTip";
import { RESULT_ROUNDS, RateUpDownMarketData, useRateUpDownMarket } from "~~/hooks/useRateUpDownMarket";
import {
  STATUS_LABEL,
  formatAmount,
  formatMultiple,
  formatRate,
  formatRateDiff,
  formatRateRange,
  formatReadingWindow,
  formatUtcDay,
  formatUtcTime,
  hours,
  refundText,
} from "~~/utils/rateUpDown/format";
import { BetMarket } from "~~/utils/rateUpDown/markets";
import {
  CHECKPOINT_WINDOW,
  DAY,
  DayRange,
  OUTCOME,
  READINGS_PER_DAY,
  Resolution,
  canSettle,
  checkpointRecordableNow,
  closedMedians,
  dayKnown,
  dayRange,
  filledHours,
  hourStart,
  inPokeLookback,
  isBounded,
  isClosed,
  isNoReadingTie,
  multipleWad,
  nextReadingHour,
  roundStanding,
  settleAt,
  settledRefundReason,
  updateReasons,
} from "~~/utils/rateUpDown/math";
import { BetAction, useRateUpDownWrite } from "~~/utils/rateUpDown/write";

/**
 * A day's median so far, how many of its 24 hourly rates are known and how many take a gap's average, and while it is
 * in progress the range its median can still end in, as the contract computes them.
 */
const DayCell = ({
  label,
  day,
  started,
  inProgress,
  filled,
}: {
  label: string;
  /** undefined = not loaded yet; null = no hour known yet. */
  day: DayRange | null | undefined;
  started: boolean;
  inProgress: boolean;
  /** Hours certain to take the average across a gap (a checkpoint around them was missed). */
  filled: number | undefined;
}) => {
  const filledNote = filled ? ` · ${filled} missed (gap average)` : "";
  return (
    <div className="min-w-0">
      <div className="prediction-card__label truncate">{label}</div>
      <div className="font-mono font-semibold tabular-nums">
        {day ? formatRate(day.median) : day === undefined && started ? "…" : "—"}
      </div>
      <div className="text-[11px] text-base-content/55">
        {!started
          ? "not started"
          : day
            ? `${day.count}/${READINGS_PER_DAY} hours${inProgress ? " so far" : ""}${filledNote}`
            : day === null
              ? `no hourly rate yet${filledNote}`
              : ""}
      </div>
      {inProgress && day && day.count < READINGS_PER_DAY && isBounded(day) && (
        <div className="text-[11px] text-base-content/55 tabular-nums">
          Could end {formatRateRange(day.low, day.high)}
        </div>
      )}
    </div>
  );
};

/** Badge for a round that is decided (or certain to refund) before settlement. */
const OutcomeBadge = ({ outcome }: { outcome: number }) =>
  outcome === OUTCOME.Up ? (
    <span className="badge badge-success badge-sm">Up ↑</span>
  ) : outcome === OUTCOME.Down ? (
    <span className="badge badge-secondary badge-sm">Down ↓</span>
  ) : outcome === OUTCOME.Tie ? (
    <span className="badge badge-ghost badge-sm">Tie</span>
  ) : (
    <span className="badge badge-outline badge-sm">Refund</span>
  );

/** What a resolution means for everyone, in a few words. */
const resolutionText = (resolution: Resolution): string =>
  resolution.outcome === OUTCOME.Tie
    ? "within 0.01 pp (1 bp): everyone refunded"
    : resolution.reason
      ? `everyone refunded: ${refundText(resolution.reason)}`
      : "";

/** "2 hours filled from gaps", or nothing when no hour was. */
const FilledNote = ({ n }: { n: number }) => (n > 0 ? <span>{hours(n)} filled from gaps</span> : null);

/** A round whose betting has closed and whose Day 1 (phase 1) or Day 2 (phase 2) is being measured now. */
const RoundInProgress = ({ data, t, phase }: { data: RateUpDownMarketData; t: number; phase: 1 | 2 }) => {
  const { roundByT, ratesByT, ratesLastHour, settings, symbol, decimals, now } = data;
  const round = roundByT.get(t);
  if (!settings || now === undefined) return null;
  const rates = ratesByT.get(t);
  const day1 = rates ? dayRange(rates, 0) : undefined;
  const day2 = phase === 1 ? null : rates ? dayRange(rates, 1) : undefined;
  // Rates are judged against the lastHour read with them (settings.lastHour is a separate read, newer or older).
  const [filled1, filled2] =
    rates && ratesLastHour !== undefined ? filledHours(t, now, ratesLastHour, rates) : [undefined, undefined];
  const fee = settings.feeBps;
  const standing =
    round?.started && rates && ratesLastHour !== undefined
      ? roundStanding({
          t,
          nowSec: now,
          lastHour: ratesLastHour,
          rates,
          poolUp: round.poolUp,
          poolDown: round.poolDown,
        })
      : undefined;
  const filled = (filled1 ?? 0) + (filled2 ?? 0);

  return (
    <div className="rounded-xl bg-base-200 p-3 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-semibold">Closed {formatUtcTime(t)}</span>
        <span className="badge badge-ghost badge-sm">Day {phase} of 2</span>
      </div>
      <div className="grid grid-cols-2 gap-3 mt-3 text-sm">
        {/* A day is in progress until the checkpoint that closes its last hour is in. */}
        <DayCell
          label={`Day 1 · ${formatUtcDay(t)}`}
          day={day1}
          started
          inProgress={!rates || !dayKnown(rates, 0)}
          filled={filled1}
        />
        <DayCell
          label={`Day 2 · ${formatUtcDay(t + DAY)}`}
          day={day2}
          started={phase === 2}
          inProgress={phase === 2 && (!rates || !dayKnown(rates, 1))}
          filled={phase === 2 ? filled2 : undefined}
        />
      </div>

      {/* Divs, not p: InfoTip renders a div bubble. */}
      {standing?.kind === "decided" && (
        <div className="mt-3 text-sm flex flex-wrap items-center gap-2">
          <OutcomeBadge outcome={standing.outcome} />
          <span className="text-base-content/70">
            The hours left can&apos;t change this; only an Aave rate-curve change (or a days-long outage of the rate
            source) could still refund it.
          </span>
        </div>
      )}
      {standing?.kind === "refund" && (
        <div className="mt-3 text-sm flex flex-wrap items-center gap-2">
          <OutcomeBadge outcome={OUTCOME.Refund} />
          <span className="text-base-content/70">Everyone will be refunded: {refundText(standing.reason)}.</span>
        </div>
      )}
      {standing?.kind === "open" && standing.lead && day1 && day2 && (
        <div className="mt-3 text-sm">
          {standing.lead === "up" ? (
            <span className="badge badge-success badge-sm mr-2">Up ahead</span>
          ) : standing.lead === "down" ? (
            <span className="badge badge-secondary badge-sm mr-2">Down ahead</span>
          ) : (
            <span className="badge badge-ghost badge-sm mr-2">Too close so far</span>
          )}
          <span className="text-base-content/70 tabular-nums">
            Day 2 so far is {formatRateDiff(day2.median - day1.median)} vs Day 1.
          </span>
          <InfoTip width="w-64">
            Up needs Day 2&apos;s median at least 0.01 percentage points (1 bp) above Day 1&apos;s, Down at least that
            far below; anything closer is a tie. Day 2 ends {formatUtcTime(t + 2 * DAY)}.
          </InfoTip>
        </div>
      )}
      {standing && standing.kind !== "refund" && filled > 0 && (
        <p className="mt-2 text-xs text-base-content/60">
          {hours(filled)} missed, each counted at the average rate across its gap; the round still resolves.
        </p>
      )}
      {phase === 1 && <p className="mt-3 text-xs text-base-content/60">Day 2 starts {formatUtcTime(t + DAY)}.</p>}

      <p className="mt-2 text-xs text-base-content/70 tabular-nums">
        {round?.started ? (
          <>
            Pot {formatAmount(round.poolUp + round.poolDown, decimals)} {symbol}: Up pays{" "}
            {formatMultiple(multipleWad(round.poolUp, round.poolDown, fee))}, Down pays{" "}
            {formatMultiple(multipleWad(round.poolDown, round.poolUp, fee))} (final: betting is closed).
          </>
        ) : round ? (
          "No bets in this round."
        ) : (
          "…"
        )}
      </p>
    </div>
  );
};

/** One recently finished round: its result, or when it will have one. */
const ResultRow = ({ data, t }: { data: RateUpDownMarketData; t: number }) => {
  const { roundByT, ratesByT, ratesLastHour, settings, now } = data;
  const round = roundByT.get(t);
  if (!settings || now === undefined) return null;
  const label = <span className="text-sm font-semibold">Closed {formatUtcDay(t)}</span>;
  const row = (badge: React.ReactNode, detail: React.ReactNode) => (
    <li className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2">
      <span className="flex items-center gap-2">
        {label}
        {badge}
      </span>
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-base-content/60 tabular-nums">
        {detail}
      </span>
    </li>
  );

  if (!round) return row(null, data.roundsError ? "Couldn't load" : "…");
  if (!round.started) return row(null, "No bets");

  const medians = (m1: bigint, m2: bigint) => (
    <span>
      Day 1 {formatRate(m1)} → Day 2 {formatRate(m2)}
    </span>
  );

  if (round.outcome === OUTCOME.Pending) {
    const { lastHour } = settings;
    // A call can count on recording this hour's reading itself only before the window's last minute.
    const recordsNow = checkpointRecordableNow(now, settings.checkpointDue);
    const status = canSettle(t, now, lastHour, recordsNow) ? "settling" : now > settleAt(t) ? "awaiting" : "measuring";
    const badge = <span className="badge badge-sm badge-ghost">{STATUS_LABEL[status]}</span>;
    // When it settles. Past its settlement time without its closing checkpoint, a call inside the next checkpoint
    // window records that reading and settles.
    const when =
      status === "measuring" ? (
        <span>Result after {formatUtcTime(settleAt(t))}</span>
      ) : !isClosed(t, lastHour) && !recordsNow ? (
        <span>
          Waiting for the next hourly reading ({formatReadingWindow(nextReadingHour(now))}); claiming then also settles
          it
        </span>
      ) : (
        <span>
          {inPokeLookback(t, now) ? "Settles with the next market update or claim" : "Settles when someone claims it"}
        </span>
      );
    // The rates are judged against the lastHour read with them; the status and `when` above against the settings.
    const rates = ratesByT.get(t);
    const standing =
      rates && ratesLastHour !== undefined
        ? roundStanding({
            t,
            nowSec: now,
            lastHour: ratesLastHour,
            rates,
            poolUp: round.poolUp,
            poolDown: round.poolDown,
          })
        : undefined;
    if (rates && ratesLastHour !== undefined && standing?.kind === "result") {
      // Every reading is in, so the outcome is known before it is settled on-chain.
      const noReading = rates.known === 0;
      const { median1, median2 } = closedMedians(rates);
      const [filled1, filled2] = filledHours(t, now, ratesLastHour, rates);
      return row(
        badge,
        <>
          <span className="flex items-center gap-1.5">
            <OutcomeBadge outcome={standing.resolution.outcome} />
            {noReading ? "no reading during the round: everyone refunded" : resolutionText(standing.resolution)}
          </span>
          {!noReading && medians(median1, median2)}
          {!noReading && <FilledNote n={filled1 + filled2} />}
          {when}
        </>,
      );
    }
    if (standing?.kind === "refund") {
      return row(
        badge,
        <>
          <span className="flex items-center gap-1.5">
            <OutcomeBadge outcome={OUTCOME.Refund} />
            everyone refunded: {refundText(standing.reason)}
          </span>
          {when}
        </>,
      );
    }
    return row(badge, when);
  }

  const noReading = isNoReadingTie(round);
  // A refund settled without both days' medians (the rate source went dead) stores 0 for them.
  const showMedians = !noReading && !(round.outcome === OUTCOME.Refund && round.median1 === 0n && round.median2 === 0n);
  const filled = noReading ? 0 : round.filled1 + round.filled2;
  switch (round.outcome) {
    case OUTCOME.Up:
    case OUTCOME.Down: {
      const up = round.outcome === OUTCOME.Up;
      const paid = up
        ? multipleWad(round.poolUp, round.poolDown, settings.feeBps)
        : multipleWad(round.poolDown, round.poolUp, settings.feeBps);
      return row(
        <OutcomeBadge outcome={round.outcome} />,
        <>
          {showMedians && medians(round.median1, round.median2)}
          <FilledNote n={filled} />
          <span>Winners got {formatMultiple(paid)}</span>
        </>,
      );
    }
    case OUTCOME.Tie:
      return row(
        <OutcomeBadge outcome={OUTCOME.Tie} />,
        <>
          {showMedians && medians(round.median1, round.median2)}
          <FilledNote n={filled} />
          <span>
            {noReading ? "No reading during the round: everyone refunded" : "Within 0.01 pp (1 bp): everyone refunded"}
          </span>
        </>,
      );
    default: {
      const reason = settledRefundReason(round);
      return row(
        <span className="badge badge-sm badge-outline">Refunded</span>,
        <>
          {showMedians && medians(round.median1, round.median2)}
          <span>Everyone refunded{reason ? `: ${refundText(reason)}` : ""}</span>
        </>,
      );
    }
  }
};

/**
 * Offers poke() when it would do something worth a visitor's gas: record this hour's checkpoint (once the keeper has
 * had a few minutes, and only if a pending round with bets uses the hour or waits for it as its closing reading) or
 * settle a finished round (once the keeper has missed it). Judged on the chain's clock and its own checkpointDue() /
 * dueRound() / lastHour().
 */
const UpdateMarket = ({
  data,
  pending,
  onUpdate,
}: {
  data: RateUpDownMarketData;
  pending: BetAction | null;
  onUpdate: () => void;
}) => {
  const { settings, now } = data;
  if (!settings || now === undefined) return null;
  const reasons = updateReasons({
    nowSec: now,
    checkpointDue: settings.checkpointDue,
    dueRound: settings.dueRound,
    lastHour: settings.lastHour,
    roundPending: data.roundPending,
  });
  if (!reasons.checkpoint && !reasons.settle) return null;
  const minutesLeft = Math.max(1, Math.ceil((hourStart(now) + CHECKPOINT_WINDOW - now) / 60));
  const closes =
    reasons.closing.length > 0
      ? `, which the round that closed ${formatUtcDay(reasons.closing[0])} needs to settle`
      : "";
  const tasks = [
    reasons.checkpoint && `record this hour's Aave rate (${minutesLeft} min left to do it)${closes}`,
    reasons.settle && `settle the round that closed ${formatUtcDay(settings.dueRound)}`,
  ]
    .filter(Boolean)
    .join(" and ");
  // What else would do it, so nobody pays for what their own bet or claim does anyway.
  const alsoBy = reasons.checkpoint
    ? reasons.settle
      ? "Any bet or claim also records the rate, and claiming a stake in that round also settles it."
      : "Any bet or claim also records it."
    : "Claiming a stake in that round also settles it.";
  return (
    <div className="rounded-xl border border-base-300 p-3 sm:p-4">
      <p className="text-sm font-semibold">This market needs an update</p>
      <p className="text-xs text-base-content/60 mt-1 leading-relaxed">
        Anyone can {tasks}; you pay only the gas. {alsoBy}
      </p>
      <div className="mt-3">
        <ConnectGate className="btn-sm w-full" connectLabel="Connect to update">
          {() => (
            <button className="btn btn-sm btn-outline w-full" disabled={pending !== null} onClick={onUpdate}>
              {pending?.kind === "update" && <span className="loading loading-spinner loading-xs" />}
              Update market
            </button>
          )}
        </ConnectGate>
      </div>
    </div>
  );
};

/** The two rounds being measured, the update action, and the latest results, for one market. */
export const RoundsPanel = ({ market, chainId }: { market: BetMarket; chainId: number }) => {
  const data = useRateUpDownMarket(market, chainId);
  const write = useRateUpDownWrite({
    address: data.address,
    chainId,
    analyticsMarket: `${market.symbol} Up/Down`,
    onDone: data.refetch,
  });
  const openT = data.settings?.openT;

  return (
    <div className="card bg-base-100 border border-base-300">
      <div className="card-body p-5 sm:p-6 gap-3">
        <h3 className="text-lg font-semibold">{data.symbol}</h3>
        {openT === undefined || data.now === undefined ? (
          data.isLoading ? (
            <div className="h-40 rounded-xl bg-base-200 animate-pulse" />
          ) : (
            <div className="flex flex-wrap items-center gap-3 text-sm text-base-content/60">
              Couldn&apos;t load this market&apos;s rounds.
              <button className="btn btn-xs btn-outline" onClick={data.retry}>
                Retry
              </button>
            </div>
          )
        ) : (
          <>
            <RoundInProgress data={data} t={openT - 2 * DAY} phase={2} />
            <RoundInProgress data={data} t={openT - DAY} phase={1} />
            <UpdateMarket data={data} pending={write.pending} onUpdate={() => void write.update()} />
            {data.roundsError && (
              <div className="flex flex-wrap items-center gap-3 text-xs text-base-content/60">
                Some of this market&apos;s readings couldn&apos;t load.
                <button className="btn btn-xs btn-outline" onClick={data.retry}>
                  Retry
                </button>
              </div>
            )}
            <div>
              <h4 className="prediction-card__label mt-2">Recent results</h4>
              <ul className="divide-y divide-base-content/8">
                {Array.from({ length: RESULT_ROUNDS }, (_, i) => openT - (3 + i) * DAY).map(t => (
                  <ResultRow key={t} data={data} t={t} />
                ))}
              </ul>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
