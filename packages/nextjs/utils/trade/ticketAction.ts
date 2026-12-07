/**
 * The /get-started review button: which label it shows, whether it can be pressed, and what pressing it does
 * (tasks/plan-guided-trade.md §4 "Button"). The first rule that holds decides; the order is the contract, and
 * ticketAction.test.ts checks every rule against every rule after it.
 *
 * Rules keep their §4 numbers, and apply in §4 order with two exceptions:
 * - The two wallet actions in flight, 10 ("Approve in your wallet…") and 12 ("Opening your position…"), are checked
 *   first. While a signature or a mined transaction is pending nothing else on the review can change what happens,
 *   but the quote keeps re-solving (useSwapOrder's reads watch blocks, and its total-mode refine has no isBuying
 *   guard) and the balance poll can read the post-trade balance before the receipt lands. Under the literal §4 order
 *   either one replaced the in-flight label with "Getting your quote…" or "Not enough USDC" mid-transaction, as if
 *   the order had been dropped.
 * - The submit lock, 13, comes next. It covers both submits that may yet open this position: a proposal queued in
 *   the user's Safe ("Sent to your Safe") and a transaction sent but not confirmed ("Check Portfolio first"). Its
 *   label must hold whatever the quote, the balance (a buy that did go through spent it) or the box then says, so
 *   the reason the button is off stays on it until the user changes the order.
 *
 * Render it inside <ConnectGate>: geofence, wallet connection, screening and Terms are not checked here.
 */

/** Why the typed amount cannot be used as is (§5): under the E503 floor, over the term's capacity, or none left. */
export type AmountFault = "tooSmall" | "tooLarge" | "full";

/** What the button does when pressed. Only rules 11 (approve) and 14 (submit) do anything. */
export type TicketActionKind = "approve" | "submit" | null;

/**
 * Why this order may not be submitted again: `sending`, a submit was still on its way when this flow lost track of it
 * (the page was left or reloaded mid-send); `queued`, the last submit is a proposal waiting in the user's Safe;
 * `unconfirmed`, it was sent and nothing confirmed how it ended. Each may have opened the position.
 */
export type SubmitLockKind = "sending" | "queued" | "unconfirmed";

/**
 * Everything the button depends on. The order-pipeline flags are `useSwapOrder`'s fields of the same name; the
 * rest are /get-started's own state.
 */
export type TicketState = {
  /** `order.oracleInvalid`: the risk-premium oracle reports invalid, so a buy would revert E605. */
  oracleInvalid: boolean;
  /** The user has typed a positive amount. */
  hasAmount: boolean;
  /** Set when the typed amount is outside what this term takes right now; null when it is in bounds. */
  amountFault: AmountFault | null;
  /** `order.solveFailed`: no notional prices at exactly the typed amount. */
  solveFailed: boolean;
  /** `order.quoteIsFresh`: the quote on screen was solved for the notional on screen. */
  quoteIsFresh: boolean;
  /** `order.notionalSolveSettling`. */
  notionalSolveSettling: boolean;
  /** `order.totalRequiredSettling`. */
  totalRequiredSettling: boolean;
  /** `order.totalSolvePending`. */
  totalSolvePending: boolean;
  /** `order.slippageQuoteMissing`: a slippage anchor has not been read yet. */
  slippageQuoteMissing: boolean;
  /** `order.awaitingTotalSeed`. */
  awaitingTotalSeed: boolean;
  /** The wallet holds less of the token than the buy may pull (§6 "Insufficient balance"). False while unknown. */
  insufficientBalance: boolean;
  /**
   * The account that pays this transaction's gas has none: the connected wallet's ETH balance has loaded and is
   * zero. False while it is loading, and false under a Safe, whose executing owner pays the gas from their own
   * wallet (useTradeBalances leaves `ethBalance` undefined there). Not "the connected address holds 0 ETH".
   */
  noEth: boolean;
  /** The acknowledgement box is ticked. */
  acknowledged: boolean;
  /** `order.isAllowanceLoaded`. */
  isAllowanceLoaded: boolean;
  /** `order.isApproving`. */
  isApproving: boolean;
  /** `order.needsApproval`. */
  needsApproval: boolean;
  /** `order.isBuying`. */
  isBuying: boolean;
  /** The last submit of this very order (same market and amount) is queued in a Safe or unconfirmed; else null. */
  submitLock: SubmitLockKind | null;
  /** `order.canSubmit`: the hook's own submit gate. */
  canSubmit: boolean;
  /** Swap token symbol, e.g. "USDC". */
  symbol: string;
  /** `market.rateType`: 0 is Up (BUY_FIXED), 1 is Down (BUY_FLOATING). */
  side: 0 | 1;
  /** The typed amount, already formatted for display, e.g. "100.00". */
  amountText: string;
};

export type TicketAction = {
  label: string;
  /** True only for rules 11 and 14. */
  enabled: boolean;
  /** Show a spinner: rules 5, 9, 10 and 12. */
  busy: boolean;
  action: TicketActionKind;
  /** Which of the 15 rules fired, by its §4 number (1-based). */
  rule: number;
  /** The line under the button: rule 11 explains the approval, rules 12 and 14 the buy. Null otherwise. */
  helper: string | null;
};

const AMOUNT_FAULT_LABEL: Readonly<Record<AmountFault, string>> = {
  tooSmall: "Amount too small",
  tooLarge: "More than this term can take",
  full: "This term is full",
};

const sideLabel = (side: 0 | 1) => (side === 0 ? "Up" : "Down");

const approveHelper = (symbol: string) =>
  `Step 1 of 2 · Lets Kairos move ${symbol} from your wallet. You do this once per token.`;
const BUY_HELPER = "Step 2 of 2 · Opens the position. Your wallet also pays a small Ethereum network fee in ETH.";

const QUOTING = "Getting your quote…";
const ORACLE_PAUSED = "Pricing paused for this term";
const NO_AMOUNT = "Enter an amount";

const make = (
  rule: number,
  label: string,
  opts: { enabled?: boolean; busy?: boolean; action?: TicketActionKind; helper?: string | null } = {},
): TicketAction => ({
  label,
  enabled: opts.enabled ?? false,
  busy: opts.busy ?? false,
  action: opts.action ?? null,
  rule,
  helper: opts.helper ?? null,
});

const SUBMIT_LOCK_LABEL: Readonly<Record<SubmitLockKind, string>> = {
  sending: "Check Portfolio first",
  queued: "Sent to your Safe",
  unconfirmed: "Check Portfolio first",
};

/**
 * The §4 precedence list (wallet actions in flight, then the submit lock, first; see the file comment): the first
 * condition that holds.
 */
export const ticketAction = (s: TicketState): TicketAction => {
  // In flight: a signature or a mined transaction is pending, so the label says so until it resolves.
  if (s.isApproving) return make(10, "Approve in your wallet…", { busy: true });
  if (s.isBuying) return make(12, "Opening your position…", { busy: true, helper: BUY_HELPER });
  // The last submit of this order may still open it: never offer it again until the order changes.
  if (s.submitLock) return make(13, SUBMIT_LOCK_LABEL[s.submitLock]);
  if (s.oracleInvalid) return make(1, ORACLE_PAUSED);
  if (!s.hasAmount) return make(2, NO_AMOUNT);
  if (s.amountFault) return make(3, AMOUNT_FAULT_LABEL[s.amountFault]);
  if (s.solveFailed) return make(4, "Use the closest amount above");
  if (
    !s.quoteIsFresh ||
    s.notionalSolveSettling ||
    s.totalRequiredSettling ||
    s.totalSolvePending ||
    s.slippageQuoteMissing ||
    s.awaitingTotalSeed
  ) {
    return make(5, QUOTING, { busy: true });
  }
  if (s.insufficientBalance) return make(6, `Not enough ${s.symbol}`);
  if (s.noEth) return make(7, "Add ETH for the network fee");
  if (!s.acknowledged) return make(8, "Tick the box to continue");
  if (!s.isAllowanceLoaded) return make(9, "Checking approval…", { busy: true });
  if (s.needsApproval) {
    return make(11, `Allow ${s.symbol}`, { enabled: true, action: "approve", helper: approveHelper(s.symbol) });
  }
  if (s.canSubmit) {
    return make(14, `Open ${sideLabel(s.side)} position · ${s.amountText} ${s.symbol}`, {
      enabled: true,
      action: "submit",
      helper: BUY_HELPER,
    });
  }
  return make(15, QUOTING);
};

/** Everything the amount step's Continue depends on: `TicketState`'s first three, and whether the bounds are read. */
export type ContinueState = Pick<TicketState, "oracleInvalid" | "hasAmount" | "amountFault"> & {
  /** The term's size bounds have been read, so `amountFault` is known (it is null until then). */
  boundsReady: boolean;
};

export type ContinueAction = { label: string; enabled: boolean; busy: boolean };

/**
 * The amount step's Continue (§2 step 3): `ticketAction`'s rules 1-3, in its order and with its labels, so the two
 * buttons never word the same fault differently, plus "Checking limits…" (with a spinner) while the bounds that
 * rule 3 needs are read. Continue does not wait for the solver, so nothing after rule 3 applies.
 */
export const continueAction = (s: ContinueState): ContinueAction => {
  const off = (label: string, busy = false): ContinueAction => ({ label, enabled: false, busy });
  if (s.oracleInvalid) return off(ORACLE_PAUSED);
  if (!s.hasAmount) return off(NO_AMOUNT);
  if (!s.boundsReady) return off("Checking limits…", true);
  if (s.amountFault) return off(AMOUNT_FAULT_LABEL[s.amountFault]);
  return { label: "Continue", enabled: true, busy: false };
};
