"use client";

import { type ReactNode, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import type { GlassLock } from "~~/components/trade/glass/types";
import {
  NO_EARLY_EXIT_LINE,
  blockText,
  earlyExitFeeLine,
  earlyExitGainCappedCopy,
  endsMeta,
  endsProse,
  money,
  orderParts,
  weekdayDay,
} from "~~/components/trade/labels";
import { OrderSplit } from "~~/components/trade/steps/AmountStep";
import { earlyCloseMove, earlyCloseRisk } from "~~/components/trade/steps/DirectionStep";
import type { TicketDone, TradeTerms } from "~~/components/trade/types";
import { Details } from "~~/components/trade/ui/Details";
import { NextTimeline, ReminderLink, type TimelineBeat } from "~~/components/trade/ui/NextTimeline";
import { QuestionHeader } from "~~/components/trade/ui/QuestionHeader";
import { positionRef } from "~~/hooks/trade/useLockStamp";
import {
  type Side,
  filledQuote,
  formatAmount,
  formatRatePct,
  summarize,
  swapFillFromLog,
  thresholdForDisplay,
} from "~~/utils/trade/payoff";

/** How long "Copied" stays on the Copy ID link. */
const COPIED_MS = 2000;

/** "Copy ID": the whole position ID to the clipboard (the eyebrow shows its short form). */
const CopyId = ({ id }: { id: string }) => {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <button
      type="button"
      className="tr-eyebrow-link"
      aria-label={copied ? "Position ID copied" : `Copy the position ID, ${id}`}
      onClick={() => {
        void navigator.clipboard
          ?.writeText(id)
          .then(() => setCopied(true))
          .catch(() => undefined);
      }}
    >
      {copied ? "Copied" : "Copy ID"}
    </button>
  );
};

/** "#1,284" for a numbered position, "#3f2a…9c1b" for a bytes32 one. */
const positionLabel = (id: string) => {
  const ref = positionRef(id);
  return `#${/^\d+$/.test(ref) ? ref.replace(/\B(?=(\d{3})+(?!\d))/g, ",") : ref}`;
};

/**
 * What closing early costs (§4.9, in Details since §10.4), with one worked case on the loss side so the fee is not a
 * surprise there; NO_EARLY_EXIT_LINE where it cannot (A1); and the gain-capped wording where an early exit can only
 * cut a loss.
 */
const earlyExitLine = (allowed: boolean, feeWad: bigint, gainCapped: boolean, symbol: string, protocolFee: boolean) => {
  if (!allowed) return NO_EARLY_EXIT_LINE;
  if (gainCapped) return earlyExitGainCappedCopy(feeWad);
  return earlyExitFeeLine(feeWad, symbol, { protocolFee });
};

export type SuccessStepProps = {
  side: Side;
  terms: TradeTerms;
  decimals: number;
  /** The fill: the receipt's result and what the order showed when it was sent. */
  done: TicketDone;
  /** The block and its time from the chain (useLockStamp), never the client clock; null until read. */
  lock: GlassLock | null;
  earlyExitAllowed: boolean;
  earlyExitFeeWad: bigint;
  earlyExitGainCapped: boolean;
  /** The same rate, term and side, a new amount. */
  onOpenAnother: () => void;
  /** Held while a submit may still open an order (a lock) or a wallet action is pending. */
  openAnotherDisabled: boolean;
  /** The success slot's stamp card below 1024 px (§6.2); undefined where the aside card is used. */
  glass?: ReactNode;
};

/**
 * The success (tasks/plan-get-started.md §4.9, §10.4, png/success-*, png/lock-*): "Your fixed rate is locked in." One
 * line that says what was locked ("You pay 5.56% fixed and receive Aave's rate."); the stamp card in its slot on
 * phones (the glass and the block's time are the moment, played by the card); then a dated timeline of what happens
 * next, a title and at most one short line each (opened; follow the average, with where it is ahead and how it can end
 * early; claim in Portfolio, with "Add a reminder"); one closed Details with the rest (what it took, part by part, the
 * size and the end, the side's risk in full, the break-even where fees part it from the fixed rate, closing early and
 * the claim); and one primary action, "See it in Portfolio", with one quiet link, "Open another position". No
 * countdown, no receipt, no Share, Post or Edit.
 *
 * Every figure is the position as it filled: the SwapCreated log's fill over the quote it was sent with
 * (filledQuote), which is only the fallback when the log could not be read. The time is the block's, from the lock.
 * It fires no analytics for the lock (Get Started Completed is TradeFlow's).
 */
export const SuccessStep = ({
  side,
  terms,
  decimals,
  done,
  lock,
  earlyExitAllowed,
  earlyExitFeeWad,
  earlyExitGainCapped,
  onOpenAnother,
  openAnotherDisabled,
  glass,
}: SuccessStepProps) => {
  const { symbol, termSec } = terms;
  const up = side === 0;
  const tight = terms.tight ?? false;

  // The fill can land anywhere inside the price protection, so the confirmed quote is only the fallback.
  const confirmed = done.snapshot.view;
  const filled = useMemo(() => {
    const fill = swapFillFromLog(done.result.swapCreatedArgs);
    const q = fill && confirmed.quote ? filledQuote(confirmed.quote, fill) : null;
    return q ? { quote: q, summary: summarize(q) } : null;
  }, [done, confirmed]);
  const { quote, summary } = filled ?? confirmed;
  const event = done.result.successDetails;
  const took =
    event?.buyerCollateral !== undefined
      ? event.buyerCollateral + (event.protocolFee ?? 0n) + (event.liquidationBounty ?? 0n)
      : (quote?.totalIn ?? done.snapshot.amountBase);
  const tookText = money(took, decimals, "ceil", symbol);
  // What it took, part by part: the receipt's own figures, else the fill's (final review round: the protocol fee is
  // named with its figure, never "small fees").
  const parts =
    event?.buyerCollateral !== undefined && event.protocolFee !== undefined && event.liquidationBounty !== undefined
      ? orderParts(
          { collateral: event.buyerCollateral, bounty: event.liquidationBounty, protocolFee: event.protocolFee },
          decimals,
          symbol,
        )
      : quote
        ? orderParts(
            { collateral: quote.buyerCollateral, bounty: quote.bounty, protocolFee: quote.protocolFee },
            decimals,
            symbol,
          )
        : null;

  // When it ends: the event's own entry time and term, else the block's time and the quote's term. Only the client's
  // estimate (for the day's name, "about" its time) when neither was read; then there is no reminder to offer. Under
  // 7 days the end names its UTC time too (A3).
  const blockTime = lock?.blockTimeSec ?? null;
  const endsAtSec =
    event?.entryTimestamp !== undefined && event.swapTermSeconds !== undefined && event.entryTimestamp > 0
      ? event.entryTimestamp + event.swapTermSeconds
      : blockTime !== null && quote
        ? blockTime + Number(quote.termSec)
        : null;
  const endsSec = endsAtSec ?? Math.floor(terms.endsAboutMs / 1000);
  const endsDay = endsProse(endsSec, termSec, { about: endsAtSec === null });
  const endsWhen = endsMeta(endsSec, termSec);
  const fixed = quote ? formatRatePct(quote.fixedLegWad, up ? "ceil" : "floor") : null;
  // The line it wins against, once open (build r2): the break-even, which fees can part from the fixed rate. Rounded
  // away from the buyer, as on every screen before.
  const breakEven = summary
    ? formatRatePct(thresholdForDisplay(side, summary.breakEvenWad), up ? "ceil" : "floor")
    : null;
  const feesApart = breakEven !== null && fixed !== null && breakEven !== fixed;
  const notional = quote ? `${formatAmount(quote.notional, decimals, "floor", { dp: 0 })} ${symbol}` : null;
  // What the difference is settled against: the whole order, or with a protocol fee (which never comes back), only
  // the collateral (round 4: "against your $100.01" beside "a $14.57 protocol fee (never returned)").
  const settledAgainst = parts?.fee ? (
    <>
      <b className="tr-num">{parts.collateral}</b> collateral
    </>
  ) : (
    <b className="tr-num">{tookText}</b>
  );
  const fullId = event?.swapId ?? done.result.createdSwapId ?? null;
  const block = lock?.blockNumber ?? null;

  // How it can end early, short (§10.4: "ends early" is liquidation or the gain cap, L2): the side's own move without
  // the rate it happens in, which the lead and the glass already name. Details has it in full.
  const endsEarly = `${earlyCloseMove(side, tight)} can end it early.`;
  const ahead = breakEven !== null && summary?.canProfit;

  const beats: TimelineBeat[] = [
    {
      key: "opened",
      state: "done",
      when: blockTime !== null ? `Today · ${weekdayDay(blockTime)}` : "Today",
      title: "Opened",
    },
    {
      key: "follow",
      state: "now",
      when: `Until ${endsWhen}`,
      title: "Follow the average",
      children: (
        <p>
          {ahead && (
            <>
              Ahead while it averages {up ? "above" : "below"} <b className="tr-num">{breakEven}</b>.{" "}
            </>
          )}
          {endsEarly}
        </p>
      ),
    },
    {
      key: "claim",
      state: "later",
      when: endsWhen,
      title: "Claim in Portfolio",
      children: endsAtSec !== null ? <ReminderLink endsAtSec={endsAtSec} /> : undefined,
    },
  ];

  const another = (
    <button type="button" className="ts-link" onClick={onOpenAnother} disabled={openAnotherDisabled}>
      Open another position
    </button>
  );

  return (
    <section className="tr-success" aria-labelledby="trade-success-title">
      <QuestionHeader
        stepKey="success"
        eyebrow={{
          label: fullId ? `Position ${positionLabel(fullId)} · open` : "Opened",
          aside: (fullId || lock?.txUrl) && (
            <span className="tr-desk-only tr-eyebrow-links">
              {fullId && <CopyId id={fullId} />}
              {lock?.txUrl && (
                <a href={lock.txUrl} target="_blank" rel="noopener noreferrer" className="tr-eyebrow-link">
                  View transaction ↗
                </a>
              )}
            </span>
          ),
        }}
        title="Your fixed rate is"
        accent="locked in."
        headingId="trade-success-title"
      />
      <p className="tr-lead">
        {up ? "You pay " : "You receive "}
        {fixed ? (
          <>
            <b className="tr-num">{fixed}</b> fixed
          </>
        ) : (
          "a fixed rate"
        )}
        {up ? " and receive" : " and pay"} {terms.rateOwner}&apos;s rate.
      </p>
      {glass && <div className="tr-slot">{glass}</div>}
      <NextTimeline beats={beats} />
      {/* Only when the log could not be read are the figures above the confirmed quote rather than the fill. */}
      {!filled && (
        <p className="tr-note">
          {summary
            ? summary.canProfit
              ? "The break-even and the most you can make are as quoted when you confirmed. "
              : "The best case is as quoted when you confirmed. "
            : ""}
          {event
            ? "Portfolio has the exact figures."
            : "Your position should appear in Portfolio shortly; it will have the exact figures."}
        </p>
      )}
      <Details>
        <ul className="tr-fine__list">
          <li>
            Your order took {tookText}
            {block !== null ? ` at block ${blockText(block)}` : ""}
            {parts ? (
              <>
                : <OrderSplit parts={parts} />
              </>
            ) : null}
            .
          </li>
          <li>
            It runs
            {notional ? (
              <>
                {" "}
                on <b className="tr-num">{notional}</b>
              </>
            ) : null}{" "}
            until <b className="tr-num">{endsDay}</b>. Only the difference is settled, against your {settledAgainst}.
          </li>
          <li>
            {up && !tight
              ? `If ${terms.rateOwner}'s rate falls hard, it can be closed early and you lose the ${tookText}.`
              : `${earlyCloseRisk(terms.rateOwner, side, tight)} can close it early, and you lose the ${tookText}.`}
          </li>
          {/* The line it wins against, where fees part it from the fixed rate (build r2). */}
          {ahead && feesApart && (
            <li>
              Your break-even, <b className="tr-num">{breakEven}</b>, is the fixed {fixed} {up ? "plus" : "less"} fees.
            </li>
          )}
          <li>{earlyExitLine(earlyExitAllowed, earlyExitFeeWad, earlyExitGainCapped, symbol, Boolean(parts?.fee))}</li>
          <li>
            When it ends on {endsDay}, claim it in Portfolio (a keeper, an automated helper, may do it for you):
            what&apos;s left of your {tookText}, plus any gain.
          </li>
        </ul>
      </Details>
      <p className="tr-another tr-phone-only">{another}</p>
      {/* The success's own bar, like the review's: never .ts-flow-bar, which the flow's Enter shortcut presses. */}
      <div className="ts-review-bar">
        <div className="ts-cta-row">
          <Link href="/portfolio" className="btn btn-primary ts-cta">
            See it in Portfolio
          </Link>
          <div className="ts-cta-row__after tr-desk-only">{another}</div>
        </div>
      </div>
    </section>
  );
};
