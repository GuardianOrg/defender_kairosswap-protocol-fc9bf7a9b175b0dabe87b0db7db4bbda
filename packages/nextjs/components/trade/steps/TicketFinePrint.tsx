"use client";

import type { ReactNode } from "react";
import {
  NO_EARLY_EXIT_LINE,
  type OrderParts,
  bpsAsPct,
  bpsAsPoints,
  dayAndTime,
  earlyExitFeeLine,
  earlyExitGainCappedCopy,
  money,
  termAdjective,
} from "~~/components/trade/labels";
import { earlyCloseRisk } from "~~/components/trade/steps/DirectionStep";
import type { TradeTerms } from "~~/components/trade/types";
import { Details } from "~~/components/trade/ui/Details";
import {
  type PayoffQuote,
  type PayoffSummary,
  type Side,
  formatAmount,
  formatRatePct,
  pnlForDisplay,
} from "~~/utils/trade/payoff";

/**
 * The early-exit sentence, keyed on the market's own setting, fee and gain cap (§3 caveat 4): the review body's own
 * line (§4.11, the same as the success's), then what "at that point" counts.
 */
const earlyExitCopy = (allowed: boolean, feeWad: bigint, gainCapped: boolean, symbol: string, protocolFee: boolean) =>
  !allowed
    ? NO_EARLY_EXIT_LINE
    : gainCapped
      ? earlyExitGainCappedCopy(feeWad)
      : `${earlyExitFeeLine(feeWad, symbol, { protocolFee })} At that point it settles what has built up plus the market's estimate for the time left: an expected future loss is charged then, and an expected future gain isn't paid.`;

/**
 * What a newcomer must know before signing (tasks/plan-get-started.md §4.8): what it settles on, and that early close
 * is different (losses before the end can close it, side by side with the move that does it), gains are capped, early
 * exit, how it ends (the claim), and the quote is not a promise.
 */
const caveats = ({
  side,
  summary,
  terms,
  decimals,
  earlyExitAllowed,
  earlyExitFeeWad,
  earlyExitGainCapped,
  protocolFee,
}: {
  side: Side;
  summary: PayoffSummary | null;
  terms: TradeTerms;
  decimals: number;
  earlyExitAllowed: boolean;
  earlyExitFeeWad: bigint;
  earlyExitGainCapped: boolean;
  protocolFee: boolean;
}) => {
  // In the summary's unit ("$90.88"), as every money figure on the review.
  const cap = summary ? money(pnlForDisplay(summary.bestCaseGain, decimals), decimals, "floor", terms.symbol) : null;
  return [
    `It settles on the rate's average over the whole ${termAdjective(terms.termSec)} term, not where it ends. Early close is different:`,
    `If losses before the end use up your collateral, the position is closed early and you lose everything your order took, even if the rate recovers later. ${earlyCloseRisk(
      terms.rateOwner,
      side,
      terms.tight,
    )} can do this.`,
    !summary || !cap
      ? "Gains are capped, however far the rate moves."
      : !summary.canProfit
        ? "At today's fees no average makes a profit: the most this position can pay out is less than the fees."
        : summary.maxGainReachable
          ? `Gains stop at about ${cap}, however far the rate moves. Once gains reach that, anyone can close the position early and pay it out.`
          : `The most it can make is about ${cap}, if the rate averages 0%. It can't go lower than that.`,
    earlyExitCopy(earlyExitAllowed, earlyExitFeeWad, earlyExitGainCapped, terms.symbol, protocolFee),
    // "Keeper" is glossed where it is explained (build amendments: a newcomer does not know the word).
    "When it ends, claim it in Portfolio (a keeper, an automated helper, may do it for you).",
    "Quoted at the current rates and fees, not a promise. Numbers move until your transaction confirms.",
  ];
};

/**
 * The protection against rate moves the buy is sent with (useSwapOrder's bounds; SwapCore.buySwap checks each on its
 * own). Up has one bound on its all-in fixed rate (E510) besides the total pulled (E513). Down has two: its base rate
 * (E510) and the pool fee's markup (E511). Both can move to their limit at once, so what Down receives can end up
 * worse by their sum.
 */
const protection = (up: boolean, rateSlippageBps: string, feeSlippageBps: string, totalInSlippageBps: string) => {
  const total = bpsAsPct(totalInSlippageBps);
  if (up) {
    return {
      value: `${bpsAsPoints(rateSlippageBps)} / ${total}`,
      sub: "If the rates move more than this before it confirms, nothing opens.",
    };
  }
  const both = String(Number(rateSlippageBps) + Number(feeSlippageBps));
  return {
    value: `${bpsAsPoints(rateSlippageBps, false)} + ${bpsAsPoints(feeSlippageBps)} / ${total}`,
    sub: `Your fixed rate can move ${bpsAsPoints(rateSlippageBps)} and the pool fee ${bpsAsPoints(
      feeSlippageBps,
    )} (up to ${bpsAsPoints(both)} on what you receive) before it confirms. If either moves more, nothing opens.`,
  };
};

const Row = ({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) => (
  <div className="tr-fine__row">
    <dt>{label}</dt>
    <dd className="tr-fine__value">{value}</dd>
    {sub ? <dd className="tr-fine__sub">{sub}</dd> : null}
  </div>
);

const pending = (
  <span className="skeleton tr-fine__pending">
    <span className="sr-only">Loading</span>
  </span>
);

/**
 * Who is on the other side and what the wallet steps leave out (§10.4: moved here from the review's body and the
 * wallet track, which now say only what each step does).
 */
const COUNTERPARTY = "The other side is the Kairos pool: liquidity providers, not a trader.";
/** What the wallet track's "Allow" does, and what it leaves out (review r7 moved its one line here). */
const walletNote = (symbol: string) =>
  `Allow lets Kairos take ${symbol} only when you open. It has no cap, so you do it once; remove it any time (e.g. at revoke.cash). Opening adds a small ETH network fee.`;

/**
 * The review's one Details (tasks/plan-get-started.md §10.4), closed by default, under the acknowledgement: what the
 * order takes and the most it may take (`lead`, the review's own words), the caveats, who is on the other side, what
 * the wallet steps leave out, then the position in full (what the order takes and its parts, its size, the fixed leg,
 * when it ends, what it settles on, and the protection against rate moves). Every figure waits for a fresh quote;
 * costs round up, and the parts are labels.orderParts', so they add up to what the order takes. The rules a newcomer
 * must not miss are in the summary and the acknowledgement above it.
 */
export const TicketFinePrint = ({
  side,
  quote,
  summary,
  parts,
  terms,
  decimals,
  maxTotalIn,
  rateSlippageBps,
  feeSlippageBps,
  totalInSlippageBps,
  earlyExitAllowed,
  earlyExitFeeWad,
  earlyExitGainCapped,
  lead,
}: {
  side: Side;
  quote: PayoffQuote | null;
  summary: PayoffSummary | null;
  /** What the order takes, part by part (labels.orderParts); null until quoted. */
  parts: OrderParts | null;
  terms: TradeTerms;
  decimals: number;
  /** The most the buy may pull (maxTotalInArg), when quoted. */
  maxTotalIn: bigint | null;
  rateSlippageBps: string;
  feeSlippageBps: string;
  totalInSlippageBps: string;
  earlyExitAllowed: boolean;
  earlyExitFeeWad: bigint;
  earlyExitGainCapped: boolean;
  /** "Your order takes $100.01 (up to $100.51 if the rates move before your transaction lands)." */
  lead: ReactNode;
}) => {
  const { symbol } = terms;
  const up = side === 0;
  const guard = protection(up, rateSlippageBps, feeSlippageBps, totalInSlippageBps);
  // Every money figure in the summary's own unit ("$100.01", never "100.01 USDC" beside it: round 4).
  const fee = parts?.fee ?? null;
  const items = [
    ...caveats({
      side,
      summary,
      terms,
      decimals,
      earlyExitAllowed,
      earlyExitFeeWad,
      earlyExitGainCapped,
      protocolFee: fee !== null,
    }),
    COUNTERPARTY,
    walletNote(symbol),
  ];
  return (
    <Details>
      <p>{lead}</p>
      <ul className="tr-fine__list">
        {items.map(text => (
          <li key={text}>{text}</li>
        ))}
      </ul>
      <dl className="tr-fine__rows">
        <Row
          label="What your order takes"
          value={parts ? parts.total : pending}
          // Every gain and loss on the page already counts the protocol fee (payoff's pnl takes it off), so it is
          // never taken off here a second time (round 4: "The 14.57 USDC protocol fee isn't returned" did).
          sub={
            fee
              ? `Comes back when it ends, plus any gain or minus any loss. Every gain and loss shown already counts the ${fee} protocol fee.`
              : "Returned when it ends, plus any gain or minus any loss."
          }
        />
        <Row
          label="Position size"
          value={quote ? `${formatAmount(quote.notional, decimals, "floor", { dp: 0 })} ${symbol}` : pending}
          sub="Interest is worked out on this amount. Nobody lends or borrows it."
        />
        <Row
          label={up ? "You pay fixed" : "You receive fixed"}
          value={quote ? `${formatRatePct(quote.fixedLegWad, up ? "ceil" : "floor")} a year` : pending}
          sub={up ? "Pool fee included." : "Pool fee taken out."}
        />
        <Row label="Collateral" value={parts ? parts.collateral : pending} />
        <Row
          label="Liquidation bounty"
          value={parts ? parts.bounty : pending}
          sub="Returned unless the position is liquidated."
        />
        <Row label="Protocol fee" value={parts ? (fee ?? "None") : pending} sub={fee ? "Not returned." : undefined} />
        <Row
          label="Ends"
          // A3: a UTC day and time for every term, the same day the summary names.
          value={`about ${dayAndTime(Math.floor(terms.endsAboutMs / 1000))}`}
          sub="The exact time is set when it opens."
        />
        <Row
          label="Settles on"
          value={terms.rateDescription ?? "The market's borrow-rate index"}
          sub="Its growth over the term sets the average."
        />
        <Row
          label="If the rates move"
          value={guard.value}
          sub={
            maxTotalIn !== null
              ? `${guard.sub} Your wallet allows up to ${money(maxTotalIn, decimals, "ceil", symbol)}.`
              : guard.sub
          }
        />
      </dl>
    </Details>
  );
};
