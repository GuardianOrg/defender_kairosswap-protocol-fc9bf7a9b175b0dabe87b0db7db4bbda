"use client";

import { ReactNode } from "react";
import Image from "next/image";
import { CheckCircleIcon, ClockIcon, HandRaisedIcon, SparklesIcon } from "@heroicons/react/24/outline";
import { BetRow, bothSides } from "~~/components/bet/betRows";
import { SidePill } from "~~/components/bet/sides";
import { RateUpDownMarketData } from "~~/hooks/useRateUpDownMarket";
import {
  STATUS_BADGE,
  STATUS_LABEL,
  formatAmount,
  formatMultiple,
  formatRate,
  formatReadingWindow,
  formatSignedAmount,
  formatUtcDay,
  formatUtcTime,
  refundText,
} from "~~/utils/rateUpDown/format";
import {
  DAY,
  OUTCOME,
  dayRange,
  multipleWad,
  nextReadingHour,
  roundStanding,
  settleAt,
  settledRefundReason,
} from "~~/utils/rateUpDown/math";
import { useRateUpDownWrite } from "~~/utils/rateUpDown/write";
import TOKEN_IMAGES from "~~/utils/tokenImgs";

/** Instrument Serif, the theme's display face, for the question. */
const SERIF = "font-[family-name:var(--font-instrument-serif)]";

const STEPS = ["Betting", "Day 1", "Day 2", "Result"] as const;

/** Which of STEPS the round is on: betting open, Day 1 or Day 2 being measured, or past its result time. */
const stepOf = (row: BetRow, now: number): number => {
  const t = row.bet.t;
  if (row.status === "open") return 0;
  if (row.status === "measuring") return now < t + DAY ? 1 : 2;
  return 3;
};

/** What the wallet's stake returns if `side` wins, and that minus everything it staked in the round. */
const scenario = (row: BetRow, side: "up" | "down") => {
  const { bet } = row;
  const paid = (side === "up" ? bet.ifUp : bet.ifDown) ?? undefined;
  return paid === undefined ? undefined : { paid, net: paid - bet.up - bet.down };
};

/** A "what happens next" panel: an icon, a title and the steps to take. */
const NextStep = ({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) => (
  <div className="flex gap-3 rounded-xl bg-base-200 p-3 sm:p-4">
    <span className="shrink-0 text-primary">{icon}</span>
    <div className="min-w-0">
      <div className="text-sm font-semibold leading-5">{title}</div>
      <div className="text-xs text-base-content/70 mt-1 leading-relaxed">{children}</div>
    </div>
  </div>
);

/**
 * One of the wallet's bets that is still in play or has something to claim, as its own card: the question it answers,
 * which side(s) it is on, where the round is in its two measured days (and who is ahead), what each result pays, and
 * exactly what to do next, including a Claim button once there is something to claim. Used on the bet page's "My bets"
 * and the Portfolio's Bets tab.
 */
export const BetPositionCard = ({
  data,
  row,
  write,
}: {
  data: RateUpDownMarketData;
  row: BetRow;
  write: ReturnType<typeof useRateUpDownWrite>;
}) => {
  const { market, symbol, decimals, settings, now, ratesByT, ratesLastHour } = data;
  if (!settings || now === undefined) return null;
  const { bet, status, canClaim, toClaim } = row;
  const t = bet.t;
  const round = bet.round;
  const fmt = (v: bigint) => `${formatAmount(v, decimals)} ${symbol}`;
  const staked = bet.up + bet.down;
  const hedged = bothSides(bet);
  const step = stepOf(row, now);
  const busy = write.pending !== null;
  const icon = TOKEN_IMAGES[market.symbol.toLowerCase()];
  const resultAt = settleAt(t);

  // Who is ahead in a round being measured (or decided before it settles), from its hourly rates so far.
  const rates = ratesByT.get(t);
  const standing =
    status !== "open" && round?.started && rates && ratesLastHour !== undefined
      ? roundStanding({
          t,
          nowSec: now,
          lastHour: ratesLastHour,
          rates,
          poolUp: round.poolUp,
          poolDown: round.poolDown,
        })
      : undefined;
  const day1 = rates ? dayRange(rates, 0) : null;
  const day2 = rates && now >= t + DAY ? dayRange(rates, 1) : null;
  /** The direction the round leans (or is decided) toward, if the readings say. */
  const leaning: "up" | "down" | "tie" | null =
    standing?.kind === "decided"
      ? standing.outcome === OUTCOME.Up
        ? "up"
        : "down"
      : standing?.kind === "open"
        ? standing.lead
        : null;
  const ifUp = scenario(row, "up");
  const ifDown = scenario(row, "down");
  /** Whether the wallet comes out ahead if `side` wins. */
  const goodFor = (side: "up" | "down") => {
    const s = side === "up" ? ifUp : ifDown;
    return s !== undefined && s.net > 0n;
  };

  const upMultiple = round ? multipleWad(round.poolUp, round.poolDown, settings.feeBps) : null;
  const downMultiple = round ? multipleWad(round.poolDown, round.poolUp, settings.feeBps) : null;
  const showScenarios = status === "open" || status === "measuring" || status === "awaiting" || toClaim === undefined;
  const refundReason = round ? settledRefundReason(round) : null;
  const accent = canClaim ? "border-success/50 shadow-success/10" : "border-base-300";

  const scenarioTile = (side: "up" | "down") => {
    const s = side === "up" ? ifUp : ifDown;
    const multiple = side === "up" ? upMultiple : downMultiple;
    const onSide = side === "up" ? bet.up > 0n : bet.down > 0n;
    return (
      <div
        key={side}
        className={`rounded-xl border p-3 ${
          leaning === side ? (side === "up" ? "border-success/40" : "border-secondary/40") : "border-base-content/8"
        }`}
      >
        <div className="prediction-card__label">If {side === "up" ? "Up ↑" : "Down ↓"} wins</div>
        {s === undefined ? (
          <div className="font-mono font-semibold mt-1">…</div>
        ) : (
          <>
            <div className="font-mono text-lg font-bold tabular-nums mt-0.5">{fmt(s.paid)}</div>
            <div className={`text-xs font-mono tabular-nums ${s.net > 0n ? "text-success" : "text-base-content/60"}`}>
              {s.net === 0n ? "break even" : `net ${formatSignedAmount(s.net, decimals)}`}
              {onSide && multiple !== null && (
                <span className="text-base-content/50"> · {formatMultiple(multiple)}</span>
              )}
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <article className={`card bg-base-100 border shadow-lg ${accent}`}>
      <div className="card-body p-5 sm:p-6 gap-4">
        {/* Market and status */}
        <header className="flex flex-wrap items-center gap-2">
          {icon && <Image src={icon} alt="" width={20} height={20} className="shrink-0" />}
          <span className="prediction-card__label">
            {symbol} · Round {status === "open" ? "closing" : "closed"} {formatUtcDay(t)}
          </span>
          <span className={`badge badge-sm ml-auto ${STATUS_BADGE[status]}`}>{STATUS_LABEL[status]}</span>
        </header>

        {/* The question this bet answers */}
        <h4 className={`${SERIF} text-xl leading-snug tracking-tight -mt-1`}>
          Will the {market.rateName} be higher on {formatUtcDay(t + DAY)} than on {formatUtcDay(t)}?
        </h4>

        {/* Your position */}
        <div>
          <div className="prediction-card__label mb-2">Your bet</div>
          <div className="flex flex-wrap items-center gap-2">
            {bet.up > 0n && <SidePill up amount={fmt(bet.up)} />}
            {bet.down > 0n && <SidePill up={false} amount={fmt(bet.down)} />}
            {hedged && <span className="text-xs text-base-content/60 tabular-nums">{fmt(staked)} in all</span>}
          </div>
          {hedged && (
            <p className="text-[11px] text-base-content/55 mt-1.5">
              You&apos;re on both sides, so one side&apos;s win pays back part of the other&apos;s stake.
            </p>
          )}
        </div>

        {/* Where the round is */}
        <div>
          <ul className="steps w-full text-[11px]" aria-label="Round progress">
            {STEPS.map((label, i) => (
              <li
                key={label}
                className={`step ${i <= step ? "step-primary" : ""}`}
                aria-current={i === step ? "step" : undefined}
              >
                <span className={i === step ? "font-semibold text-base-content" : "text-base-content/55"}>{label}</span>
              </li>
            ))}
          </ul>
          <div className="grid grid-cols-4 text-center text-[10px] text-base-content/50 tabular-nums -mt-1">
            <span>closes {formatUtcTime(t).replace(" UTC", "")}</span>
            <span>{formatUtcDay(t)}</span>
            <span>{formatUtcDay(t + DAY)}</span>
            <span>after {formatUtcTime(resultAt).replace(" UTC", "")}</span>
          </div>
        </div>

        {/* Live readings while the days are measured */}
        {status !== "open" && round?.outcome === OUTCOME.Pending && (day1 || standing) && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-base-content/8 px-3 py-2.5 text-xs tabular-nums">
            {day1 && (
              <span>
                <span className="text-base-content/55">Day 1 </span>
                <span className="font-mono font-semibold">{formatRate(day1.median)}</span>
              </span>
            )}
            {day2 && (
              <span>
                <span className="text-base-content/55">Day 2{standing?.kind === "result" ? "" : " so far"} </span>
                <span className="font-mono font-semibold">{formatRate(day2.median)}</span>
              </span>
            )}
            {leaning === "up" || leaning === "down" ? (
              <span className="ml-auto flex items-center gap-1.5">
                <span className={`badge badge-sm ${leaning === "up" ? "badge-success" : "badge-secondary"}`}>
                  {leaning === "up" ? "Up" : "Down"} {standing?.kind === "decided" ? "has it" : "ahead"}
                </span>
                <span className={goodFor(leaning) ? "text-success" : "text-base-content/60"}>
                  {goodFor(leaning) ? "in your favour" : "not your side so far"}
                </span>
              </span>
            ) : leaning === "tie" ? (
              <span className="ml-auto badge badge-ghost badge-sm">Too close so far</span>
            ) : standing?.kind === "refund" ? (
              <span className="ml-auto text-base-content/70">Refund: {refundText(standing.reason)}</span>
            ) : null}
          </div>
        )}

        {/* What each result pays */}
        {showScenarios && (
          <div>
            <div className="grid grid-cols-2 gap-2">
              {scenarioTile("up")}
              {scenarioTile("down")}
            </div>
            <p className="text-[11px] text-base-content/55 mt-1.5">
              {status === "open"
                ? "At current pools: every bet until betting closes moves these. "
                : "Final: betting is closed. "}
              A tie or a refund returns your {fmt(staked)}.
            </p>
          </div>
        )}

        {/* What happens next, and how to claim */}
        {status === "open" && (
          <NextStep icon={<ClockIcon className="size-5" />} title="Nothing to do yet">
            Betting closes {formatUtcTime(t)}; until then you can add to either side from the bet card. The two days are
            then measured and the result lands after {formatUtcTime(resultAt)}. If you win, come back here or to your
            Portfolio to claim.
          </NextStep>
        )}
        {status === "measuring" && (
          <NextStep icon={<ClockIcon className="size-5" />} title="Your payout is locked in, the result is pending">
            {now < t + DAY ? "Day 1" : "Day 2"} is being measured from Aave&apos;s hourly borrow rate. After{" "}
            {formatUtcTime(resultAt)} a Claim button appears here (and in Portfolio → Bets) if you won or the round
            refunds. Nothing to do until then.
          </NextStep>
        )}
        {status === "awaiting" && (
          <NextStep icon={<ClockIcon className="size-5" />} title="Waiting for the last hourly reading">
            The round&apos;s closing reading was missed; it gets recorded in the next window (
            {formatReadingWindow(nextReadingHour(now))}). After that you can claim, and claiming settles the round too.
          </NextStep>
        )}
        {canClaim && status !== "open" && status !== "measuring" && status !== "awaiting" && (
          <NextStep
            icon={status === "refund" ? <HandRaisedIcon className="size-5" /> : <SparklesIcon className="size-5" />}
            title={
              status === "refund"
                ? "Your stake is refunded"
                : toClaim !== undefined && hedged && toClaim < staked
                  ? "Part of your stake comes back"
                  : status === "won"
                    ? "You won"
                    : "The result is in"
            }
          >
            {toClaim !== undefined ? (
              <>
                Claim{" "}
                <span className="font-semibold text-base-content tabular-nums">
                  {fmt(toClaim)}
                  {hedged ? ` (net ${formatSignedAmount(toClaim - staked, decimals)})` : ""}
                </span>{" "}
                to your wallet.{" "}
              </>
            ) : (
              "Claiming settles the round and pays what is due. "
            )}
            {status === "refund" && refundReason && <>Everyone is refunded: {refundText(refundReason)}. </>}
            {round?.outcome === OUTCOME.Tie && <>Within 0.01 pp (1 bp): a tie, everyone is refunded. </>}
            {status === "settling" &&
              "It hasn't been settled on-chain yet; your claim settles it in the same transaction. "}
            One transaction, you pay only gas. Claims never expire.
          </NextStep>
        )}
        {status === "settling" && !canClaim && (
          <NextStep icon={<CheckCircleIcon className="size-5" />} title="Result ready">
            Checking what claiming pays you…
          </NextStep>
        )}

        {canClaim && (
          <button className="btn btn-success w-full" disabled={busy} onClick={() => void write.claim(t)}>
            {write.pending?.kind === "claim" && write.pending.t === t && (
              <span className="loading loading-spinner loading-sm" />
            )}
            Claim{toClaim !== undefined ? ` ${fmt(toClaim)}` : ""}
          </button>
        )}
      </div>
    </article>
  );
};
