"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";
import { ConnectGate } from "~~/components/ConnectGate";
import { FaultRegion } from "~~/components/trade/FaultLine";
import type { GlassChip } from "~~/components/trade/glass/types";
import {
  NO_EARLY_EXIT_ACK,
  type OrderParts,
  closeEarlyFigure,
  endsEarlyFigure,
  endsFigure,
  money,
} from "~~/components/trade/labels";
import { TicketFinePrint } from "~~/components/trade/steps/TicketFinePrint";
import type { PayoffView, SubmitLock, TradeTerms } from "~~/components/trade/types";
import { QuestionHeader } from "~~/components/trade/ui/QuestionHeader";
import { WalletTrack } from "~~/components/trade/ui/WalletTrack";
import { type Side, formatRatePct, pnlForDisplay } from "~~/utils/trade/payoff";
import type { TicketAction } from "~~/utils/trade/ticketAction";
import { TRADE_STEPS } from "~~/utils/trade/urlState";

/** ticketAction's rule 8: "Tick the box to continue". */
const ACK_RULE = 8;

/**
 * The header chip's short form of a fault the review's fault line explains in full (§4.8 ladder). Chip-length, so it
 * fits beside the card's meta on a phone; never "ready", never a "ticket".
 */
const FAULT_CHIP: Readonly<Record<string, string>> = {
  rejected: "Cancelled in your wallet",
  cancelled: "Cancelled in your wallet",
  replaced: "Replaced in your wallet",
  rateMoved: "The rates moved",
  reverted: "It didn't go through",
  tooSmall: "Under the smallest amount",
  tooLarge: "Over what the term takes",
  full: "This term is full",
  balance: "Not enough in your wallet",
  noEth: "Add ETH for the fee",
  oracle: "Pricing paused",
  hourlyLimit: "Hourly limit used up",
  solveFailed: "Use the closest amount",
  notSent: "Nothing was sent",
  other: "Check Portfolio first",
  unconfirmed: "Sent · not confirmed yet",
  queued: "Waiting on your Safe's owners",
};

/** The chip a side shows when nothing is happening: what the position is, in product words. */
export const sideChip = (side: Side): GlassChip =>
  side === 0 ? { text: "Up · pay fixed", tone: "up" } : { text: "Down · receive fixed", tone: "down" };

/**
 * The glass card's header chip on review (tasks/plan-get-started.md §4.8): only states the order can tell apart. While
 * the allowance is being given, "Allowing USDC"; while the open is in flight (the wallet's prompt and the network's
 * wait, which useSwapOrder cannot separate), "Opening"; a submit that may still open the order (a Safe proposal, a
 * transaction sent and not confirmed, one lost track of mid-send); a fault's short form; otherwise the side. No dot,
 * never "ready"; a spinner only while something is pending. The mined chip ("Fixed 5.56% locked") is the glass's own,
 * from the lock.
 */
export const reviewChip = ({
  side,
  symbol,
  approving,
  buying,
  submitLock,
  faultKind,
}: {
  side: Side;
  symbol: string;
  approving: boolean;
  buying: boolean;
  submitLock: SubmitLock["kind"] | null;
  faultKind: string | null;
}): GlassChip => {
  if (approving) return { text: `Allowing ${symbol}`, tone: "busy", spinner: true };
  if (buying) return { text: "Opening", tone: "busy", spinner: true };
  if (submitLock === "queued") return { text: "Waiting on your Safe's owners", tone: "quiet" };
  if (submitLock === "unconfirmed") return { text: "Sent · not confirmed yet", tone: "quiet" };
  if (submitLock === "sending") return { text: "It may have gone through", tone: "quiet" };
  if (faultKind === "stalled") return { text: "Still working…", tone: "busy", spinner: true };
  if (faultKind) return { text: FAULT_CHIP[faultKind] ?? "Check the details", tone: "quiet" };
  return sideChip(side);
};

/** How long the acknowledgement stays lit after "Tick the box to continue" brought it into view. */
const ACK_NUDGE_MS = 1400;

/** A summary figure still waiting for its quote. */
const pending = (
  <span className="skeleton tr-sum__pending">
    <span className="sr-only">Loading</span>
  </span>
);

/**
 * One row of the review's summary (§10.4): a DM Sans label, a Space Mono value; `data-row` is the harness's key.
 * `tone` "gain" is teal; "words" (a value in words, not a figure) is a step quieter, so the figures lead.
 */
const SumRow = ({
  row,
  label,
  value,
  tone,
}: {
  row: string;
  label: string;
  value: ReactNode | null;
  tone?: "gain" | "words";
}) => (
  <div className="tr-sum__row" data-row={row}>
    <dt>{label}</dt>
    <dd data-tone={tone}>{value ?? pending}</dd>
  </div>
);

export type ReviewStepProps = {
  side: Side;
  terms: TradeTerms;
  decimals: number;
  /** The order's figures (the harness reads this prop). */
  view: PayoffView;
  /** The typed amount, base units (the harness reads this prop). */
  amountBase: bigint;
  /**
   * The most the buy may pull, when quoted (the harness reads this prop): TradeOrder's ceiling, held while the same
   * amount re-solves.
   */
  maxTotalIn: bigint | null;
  /** What the order takes, part by part (labels.orderParts); null until quoted. Said in Details' rows. */
  parts: OrderParts | null;
  rateSlippageBps: string;
  feeSlippageBps: string;
  totalInSlippageBps: string;
  earlyExitAllowed: boolean;
  earlyExitFeeWad: bigint;
  /** useEarlyExitGainCapped: an early exit pays no gain (true while that is not known). */
  earlyExitGainCapped: boolean;
  /** `ticketAction`'s result: the CTA's label, verbatim, and what pressing it does. */
  action: TicketAction;
  /** A line under the CTA while the wallet is being screened; null otherwise. */
  helper: string | null;
  onAction: () => void;
  /** Whether step 1 (the allowance) is still to do; null while unknown (no wallet, or reading). */
  needsApproval: boolean | null;
  /** The open is in flight (wallet prompt or network wait). */
  opening: boolean;
  /** A wallet transaction is pending: Back and the box are held. */
  busy: boolean;
  acknowledged: boolean;
  onAcknowledge: (value: boolean) => void;
  /**
   * The most the buy may pull, with its tolerance for a rate move ("$100.51", the summary's unit): the summary's "Most
   * you can lose" and the acknowledgement's figure.
   */
  allowance: string | null;
  fault: { kind: string } | null;
  faultNode: ReactNode;
  /** The glass card's header chip: announced politely while something is pending and no fault line speaks. */
  status: GlassChip;
  /** A wallet is connected (otherwise the "You'll accept the Terms…" line shows). */
  connected: boolean;
  /** "← Back" to the amount. */
  onBack?: () => void;
  /** The glass card for this step's slot below 1024 px (§6.2); undefined where the aside card is used. */
  glass?: ReactNode;
};

/**
 * Step 5, review (tasks/plan-get-started.md §10.4, png/review-*, png/opening-*): "Check it, then open it." A compact
 * summary (the side and its fixed rate, the amount in, the most it can lose and make, when it ends, what ends it early
 * and whether it can be closed early), the sealed glass in its slot on phones, the two wallet steps as a track on the
 * page, the one acknowledgement, one closed Details (what it takes and why, the caveats, the counterparty, the
 * position in full), and the CTA. No lead paragraph and no worked example: the what-if lives only on Amount.
 *
 * The CTA's label is `ticketAction`'s, verbatim; this step never overrides it. It lives in this section's own
 * `.ts-review-bar` (sticky above the tab bar below 1024 px), never in FlowBar, so the flow's Enter shortcut can never
 * allow or open. The buy button stays inside ConnectGate and keeps `.ts-cta`. The status is the glass card's chip:
 * there is no printer, no receipt and no status row here.
 */
export const ReviewStep = ({
  side,
  terms,
  decimals,
  view,
  amountBase,
  maxTotalIn,
  parts,
  rateSlippageBps,
  feeSlippageBps,
  totalInSlippageBps,
  earlyExitAllowed,
  earlyExitFeeWad,
  earlyExitGainCapped,
  action,
  helper,
  onAction,
  needsApproval,
  opening,
  busy,
  acknowledged,
  onAcknowledge,
  allowance,
  fault,
  faultNode,
  status,
  connected,
  onBack,
  glass,
}: ReviewStepProps) => {
  const { symbol } = terms;
  const up = side === 0;
  const { quote, summary } = view;
  const takes = quote ? money(quote.totalIn, decimals, "ceil", symbol) : null;
  const typed = amountBase > 0n ? money(amountBase, decimals, "ceil", symbol) : null;
  const cannotProfit = summary !== null && !summary.canProfit;
  const most = summary
    ? money(pnlForDisplay(summary.bestCaseGain, decimals), decimals, "floor", symbol, { signed: true })
    : null;
  // The fixed rate as the fine print's row and the success name it: rounded against the buyer.
  const fixed = quote ? formatRatePct(quote.fixedLegWad, up ? "ceil" : "floor") : null;
  // Under 7 days the end names its UTC time too, "≈" because the exact time is set when it opens (A3).
  const ends = endsFigure(Math.floor(terms.endsAboutMs / 1000), terms.termSec, { about: true });
  // The most the buy may pull (the acknowledgement's figure, and the glass's "most you can lose"), said beside what it
  // takes so the three never disagree. "The rates" (the fixed rate and the pool's fee), never "the price": nothing on
  // this page is called a price (final review round).
  const upTo =
    quote && maxTotalIn !== null && maxTotalIn > quote.totalIn && maxTotalIn < 2n * quote.totalIn
      ? money(maxTotalIn, decimals, "ceil", symbol)
      : null;
  // Details' first line: what it takes, and the most it may take if the rates move before it lands.
  const takesLead = takes ? (
    <>
      Your order takes <b className="tr-num">{takes}</b>
      {upTo && (
        <>
          {" "}
          (up to <b className="tr-num">{upTo}</b> if the rates move before your transaction lands)
        </>
      )}
      .
    </>
  ) : typed ? (
    <>
      Your order takes about <b className="tr-num">{typed}</b>.
    </>
  ) : (
    "Your order takes your amount."
  );

  // "Tick the box to continue" (rule 8) sits in the bar while the box is below the fold on every phone: pressing it
  // brings the box into view, focuses it and lights it briefly, instead of doing nothing.
  const ackBox = useRef<HTMLInputElement>(null);
  const [nudged, setNudged] = useState(0);
  useEffect(() => {
    if (!nudged) return;
    const t = setTimeout(() => setNudged(0), ACK_NUDGE_MS);
    return () => clearTimeout(t);
  }, [nudged]);
  const showAck = () => {
    const box = ackBox.current;
    if (!box) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    box.closest(".tr-ack")?.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" });
    box.focus({ preventScroll: true });
    setNudged(n => n + 1);
  };
  const press = action.enabled ? onAction : action.rule === ACK_RULE ? showAck : undefined;
  // A pending wallet action is said once, politely; a fault line, when one shows, says it instead.
  const announce = status.tone === "busy" && !fault ? status.text : "";

  return (
    <section className="tr-review" aria-labelledby="trade-ticket-title">
      <QuestionHeader
        stepKey="review"
        eyebrow={{
          index: TRADE_STEPS.length,
          total: TRADE_STEPS.length,
          label: "Review",
          back: onBack ? { label: "Back", onClick: onBack, disabled: busy } : undefined,
        }}
        title="Check it, then"
        accent="open it."
        headingId="trade-ticket-title"
      />
      {/* The facts a newcomer must see before signing, as labelled figures (§10.4); the why is in Details. */}
      <dl className="tr-sum">
        <SumRow row="side" label={up ? "Up · you pay fixed" : "Down · you receive fixed"} value={fixed} />
        <SumRow
          row="amount"
          label="Amount in"
          value={
            takes && (
              <>
                {takes}
                {upTo && <span className="tr-sum__aside"> (up to {upTo})</span>}
              </>
            )
          }
        />
        {/* The ceiling, as on the glass and in the acknowledgement, so the three never disagree. */}
        <SumRow row="lose" label="Most you can lose" value={allowance ?? takes} />
        <SumRow
          row="make"
          label={cannotProfit ? "Best case" : "Most you can make"}
          value={most}
          tone={cannotProfit ? undefined : "gain"}
        />
        <SumRow row="ends" label="Ends" value={ends || null} />
        <SumRow
          row="endsEarly"
          label="Ends early"
          value={endsEarlyFigure(summary?.maxGainReachable ?? true)}
          tone="words"
        />
        <SumRow
          row="closeEarly"
          label="Close early"
          tone="words"
          value={closeEarlyFigure({
            allowed: earlyExitAllowed,
            feeWad: earlyExitFeeWad,
            gainCapped: earlyExitGainCapped,
          })}
        />
      </dl>
      {glass && <div className="tr-slot">{glass}</div>}
      {!connected && <p className="tr-next">You&apos;ll accept the Terms and sign a free message.</p>}
      <WalletTrack symbol={symbol} needsApproval={connected ? needsApproval : null} opening={opening} />
      {/* The one acknowledgement: the most the buy may pull (never called an "allowance", which is step 1's word, nor
          a "margin", which reads as collateral), and on a term that can't be closed early, that it can't. */}
      <label className="tr-ack" data-nudge={nudged ? nudged % 2 : undefined}>
        <input
          ref={ackBox}
          type="checkbox"
          className="checkbox checkbox-sm checkbox-primary tr-ack__box"
          checked={acknowledged}
          disabled={busy}
          onChange={e => onAcknowledge(e.target.checked)}
        />
        <span className="tr-ack__text">
          {cannotProfit ? "At today's fees this can only lose. " : ""}
          {allowance
            ? `I can lose up to ${allowance}, even before it ends.`
            : "I can lose all of it, even before it ends."}
          {!earlyExitAllowed && NO_EARLY_EXIT_ACK}
        </span>
      </label>
      <TicketFinePrint
        side={side}
        quote={quote}
        summary={summary}
        parts={parts}
        terms={terms}
        decimals={decimals}
        maxTotalIn={maxTotalIn}
        rateSlippageBps={rateSlippageBps}
        feeSlippageBps={feeSlippageBps}
        totalInSlippageBps={totalInSlippageBps}
        earlyExitAllowed={earlyExitAllowed}
        earlyExitFeeWad={earlyExitFeeWad}
        earlyExitGainCapped={earlyExitGainCapped}
        lead={takesLead}
      />
      <p className="sr-only" role="status">
        {announce}
      </p>
      {/* Never .ts-flow-bar: the flow's Enter shortcut presses only that bar's CTA, so it can never allow or open. */}
      <div className="ts-review-bar">
        <FaultRegion className="tr-bar-fault">{faultNode}</FaultRegion>
        <div className="ts-cta-row">
          <ConnectGate className="ts-cta" connectLabel="Connect wallet">
            {() => (
              <button
                type="button"
                className="btn btn-primary ts-cta"
                aria-disabled={!action.enabled || undefined}
                aria-busy={action.busy || undefined}
                onClick={press}
              >
                {action.busy && <span className="loading loading-spinner loading-sm" aria-hidden="true" />}
                <span className="ts-cta__label">{action.label}</span>
              </button>
            )}
          </ConnectGate>
        </div>
        {helper && <p className="tr-helper">{helper}</p>}
      </div>
    </section>
  );
};
