import type { Hash } from "viem";
import type { SwapOrderSubmitResult } from "~~/hooks/useSwapOrder";
import type { BuyErrorKind } from "~~/utils/trade/errors";
import type { PayoffQuote, PayoffSummary, Side } from "~~/utils/trade/payoff";
import type { SubmitLockKind } from "~~/utils/trade/ticketAction";

/**
 * A submit that may still open a position, so the same order must not be offered again (§4 rule 13): one still being
 * sent, a proposal queued in the user's Safe, or a transaction sent and not confirmed. It applies to the market and
 * amount it was submitted with, lives in the flow (not the order, which unmounts on steps 1-2) and in the tab's draft
 * (so a visit to Portfolio, a reload or a remount keeps it). A `sending` lock is lifted by its own outcome; otherwise
 * only the user changing the rate, term, side or amount clears it.
 */
export type SubmitLock = {
  kind: SubmitLockKind;
  marketId: string;
  /** The typed amount it was submitted with (canonical, as in the flow's state). */
  amount: string;
  /** The sent transaction, for an explorer link: `unconfirmed` outside a Safe only. */
  txHash?: Hash;
};

/**
 * One submit's progress, from TradeFlow's `onSubmitStart`. Each call updates the flow and, straight away, the tab's
 * stored draft, so an outcome that lands after /get-started unmounted (a visit to Portfolio mid-send) still reaches
 * the next visit.
 */
export type SubmitTracker = {
  /** It may yet open the position (queued in a Safe, or sent and unconfirmed): keep the order locked. */
  lock: (lock: SubmitLock) => void;
  /** Nothing went through (declined, reverted, never sent): the order is free again. */
  clear: () => void;
  /** It filled: the success, and no amount left to send again. */
  filled: () => void;
};

/**
 * How current the payoff on screen is:
 * - `fresh`: solved for the amount on screen, nothing settling;
 * - `updating`: a watch-tick re-solve is running, so the last fresh figures stay up, dimmed;
 * - `pricing`: the first solve for this amount, nothing to show yet.
 */
export type PayoffViewState = "fresh" | "updating" | "pricing";

export type PayoffView = {
  /** Null only while `pricing`. */
  quote: PayoffQuote | null;
  summary: PayoffSummary | null;
  state: PayoffViewState;
};

/** The names a step words the trade with, resolved once from the catalogue and the clock. */
export type TradeTerms = {
  /** Swap token symbol, "USDC". */
  symbol: string;
  /** Who sets the rate, as the copy names it mid-sentence (labels.rateOwnerFrom): "Aave", "Morpho", "the market". */
  rateOwner: string;
  /** The rate's full venue for labels (labels.rateVenueFrom): "Aave V3", "Morpho Blue"; null with no description. */
  rateVenue: string | null;
  /** The oracle's own name for its index, "Morpho Blue Ethereum USDC/cbBTC borrow index"; null when it has none. */
  rateDescription: string | null;
  termSec: number;
  /** "30 days". */
  termLabel: string;
  /** "Nov 9": when a position opened now would end. */
  endsAbout: string;
  /** The same moment in ms (the clock read once per pick), for the review's and the success's longer dates. */
  endsAboutMs: number;
  /** Lowest average the rate can settle at (0n on a Cumulative index), null when it is signed. */
  rateFloorWad: bigint | null;
  /** A2: the term's markets are tight (≥ 4x). Undefined in old snapshots reads as false. */
  tight?: boolean;
};

/** What the review showed when the buy was sent, for the success screen when the receipt has no readable event. */
export type TradeSnapshot = {
  view: PayoffView;
  side: Side;
  terms: TradeTerms;
  decimals: number;
  /** The typed amount, base units. */
  amountBase: bigint;
  /** The network it was sent on, for the explorer link (the target network can change before the receipt). */
  chainId: number;
};

/** What the last submit came back with, as the order words it (the write's own toasts are off in this flow). */
export type TicketNotice = { kind: BuyErrorKind; replaced?: boolean; noGas?: boolean; detail?: string };

/** A buy that filled: the receipt's result and what the order showed when it was sent. */
export type TicketDone = { result: SwapOrderSubmitResult; snapshot: TradeSnapshot };
