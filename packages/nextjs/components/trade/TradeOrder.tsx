"use client";

import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useAccount } from "wagmi";
import { type FaultAction, FaultLine } from "~~/components/trade/FaultLine";
import { type StageMove, StagePresence, stageMotion } from "~~/components/trade/StagePresence";
import type { GlassChip, GlassLock, OrderGlass } from "~~/components/trade/glass/types";
import {
  amountToBase,
  baseToInput,
  bpsAsPct,
  money,
  orderParts,
  termAdjective,
  tokens,
  utcClock,
  wholeToBase,
} from "~~/components/trade/labels";
import { AmountStep, type AmountWhatIf } from "~~/components/trade/steps/AmountStep";
import { ReviewStep, reviewChip } from "~~/components/trade/steps/ReviewStep";
import { SuccessStep } from "~~/components/trade/steps/SuccessStep";
import type {
  PayoffView,
  SubmitLock,
  SubmitTracker,
  TicketDone,
  TicketNotice,
  TradeSnapshot,
  TradeTerms,
} from "~~/components/trade/types";
import { useIsoLayoutEffect, useLatest } from "~~/components/trade/ui/hooks";
import { useEarlyExitGainCapped } from "~~/hooks/trade/useEarlyExitGainCapped";
import { useLockStamp } from "~~/hooks/trade/useLockStamp";
import { useTradeBalances } from "~~/hooks/trade/useTradeBalances";
import { useConnectGate } from "~~/hooks/useConnectGate";
import { type SwapOrderSubmitOutcome, type SwapOrderSubmitResult, useSwapOrder } from "~~/hooks/useSwapOrder";
import { celebrateSwapOpened } from "~~/services/fx/fx";
import { track } from "~~/utils/analytics";
import { isSafeConnector } from "~~/utils/safeWallet";
import { getBlockExplorerTxLink } from "~~/utils/scaffold-eth";
import type { MarketData } from "~~/utils/swapMarkets";
import { buyErrorDetail, classifyBuyError, clearsAcknowledgement, lacksGasFunds } from "~~/utils/trade/errors";
import {
  type PayoffQuote,
  type Side,
  filledQuote,
  formatAmount,
  maxSpendFromBalance,
  pnlForDisplay,
  summarize,
  swapFillFromLog,
  toPayoffQuote,
  withTotalInAllowance,
} from "~~/utils/trade/payoff";
import { type AmountFault, continueAction, ticketAction } from "~~/utils/trade/ticketAction";
import { broadcastHashOf, cancelReasonOf } from "~~/utils/transactorOutcome";

/** How long a quote may stay unresolved before "Still working…" and Retry (§3). */
const STALL_MS = 10_000;
/** A typed amount must rest this long before its fault shows, so typing "1" on the way to "100" stays quiet. */
const TYPING_PAUSE_MS = 450;
/** The amount a newcomer starts on ($100), when the term takes it. */
const STARTING_AMOUNT = 100;

/** The one line under the amount field, or above the review's button: what is in the way and how to fix it. */
export type Fault = { kind: string; tone: "error" | "neutral"; message: string; actions?: FaultAction[] };

/** Every field of a quote: two quotes with the same key show the same figures. */
const quoteKey = (q: PayoffQuote) =>
  [
    q.side,
    q.notional,
    q.termSec,
    q.fixedLegWad,
    q.protocolFeeRateWad,
    q.buyerCollateral,
    q.bounty,
    q.protocolFee,
    q.totalIn,
    q.poolBacking,
    q.liqIncentiveWad,
    q.rateFloorWad,
  ].join(":");

/** The order's three screens, in flow order: a later one rises in, an earlier one descends (§3.9). */
const SCREEN_ORDER = { amount: 0, review: 1, success: 2 } as const;
type OrderScreen = keyof typeof SCREEN_ORDER;

/** The lock while the open is in flight: no hash, block or time exists before the receipt (useTransactor). */
const SENDING_LOCK: GlassLock = {
  phase: "sending",
  txHash: null,
  blockNumber: null,
  blockTimeSec: null,
  txUrl: null,
  positionId: null,
};

/**
 * The live order behind step 4 (amount) and step 5 (review), and the success after it (tasks/plan-get-started.md
 * §4.7-§4.9, §6, §10). Mounted per market (keyed by marketId), so the one `useSwapOrder` and any pending approval or buy
 * survive moving between the amount and the review; the three screens swap inside it (a rise forward, a descent back,
 * and a 150 ms crossfade from review to success).
 *
 * The amount rule: the typed amount is applied as the spend target only when it is inside the term's bounds right
 * now; otherwise the target is cleared and the fault is shown. The hook would silently clamp an out-of-range spend
 * onto a bound, which would quote (and could buy) a position the user never typed. The chips only offer amounts
 * inside the bounds; a typed one outside them is kept as typed, with its fault.
 *
 * It reports what the glass needs up to the flow through `onGlass` (the quote, or after a fill the position as it
 * filled; the header chip; the lock from the receipt; the quote's time), from a layout effect keyed on primitives, so
 * the flow's next render lands before paint and a report that changes nothing never loops (§6.2).
 */
export const TradeOrder = ({
  market,
  marketId,
  side,
  terms,
  step,
  showDone,
  amount,
  onAmount,
  acknowledged,
  onAcknowledge,
  submitLock,
  onSubmitStart,
  onContinue,
  onEdit,
  onTryAnotherTerm,
  onOpenAnother,
  onTerminated,
  onBusyChange,
  onQuotedTotal,
  onGlass,
  glass,
  whatIf,
}: {
  market: MarketData;
  marketId: string;
  side: Side;
  terms: TradeTerms;
  step: "amount" | "ticket";
  /** The flow is on the ticket's success state. */
  showDone: boolean;
  amount: string;
  onAmount: (amount: string) => void;
  acknowledged: boolean;
  onAcknowledge: (value: boolean) => void;
  /** The flow's submit lock when it applies to this market and amount (§4 rule 13), else null. */
  submitLock: SubmitLock | null;
  /** Locks this order as it is sent; the tracker it returns reports how the submit ended (types `SubmitTracker`). */
  onSubmitStart: (lock: SubmitLock) => SubmitTracker;
  /** Amount step: on to the review. */
  onContinue: () => void;
  /** Review: back to the amount ("← Back"). */
  onEdit: () => void;
  onTryAnotherTerm: () => void;
  /** After the success: the same rate, term and side, a new amount ("Open another position"). */
  onOpenAnother: () => void;
  onTerminated: () => void;
  onBusyChange: (busy: boolean) => void;
  /** What the order takes for `amount` ("100.01"), or null while there is none: the rail's amount shows it. */
  onQuotedTotal: (quoted: { amount: string; text: string } | null) => void;
  /**
   * What the glass needs from the order (§6.2): the quote (after a fill, the position as it filled), its decimals, the
   * review's header chip, the lock (sending, then mined from the receipt) and the quote's time. Called from a layout
   * effect keyed on primitives, only when one of them changes.
   */
  onGlass: (glass: OrderGlass) => void;
  /** The glass card for the current screen's slot below 1024 px, forwarded to the amount, review or success. */
  glass?: ReactNode;
  /** The Amount step's what-if calculator (§10.3): the flow's glass model, its live value and its commit. */
  whatIf?: AmountWhatIf;
}) => {
  const router = useRouter();
  const reduce = useReducedMotion();
  const { address, connector } = useAccount();
  const queryClient = useQueryClient();
  const { screeningStatus } = useConnectGate();
  // `replaced`: a `cancelled` outcome whose nonce went to some other transaction, not a plain cancel. `noGas` and
  // `detail`: why a `notSent` one was refused (the write's own error toasts are off here, so this is the only place).
  const [notice, setNotice] = useState<TicketNotice | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // The order the last submit() was sent for (what a lock it reports applies to), its tracker, and whether the hook
  // reported how it ended. Refs: the submit can outlive this component (a visit to Portfolio mid-send).
  const submitted = useRef<{ marketId: string; amount: string }>({ marketId, amount });
  const tracker = useRef<SubmitTracker | null>(null);
  const reported = useRef(false);
  const [done, setDone] = useState<TicketDone | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  // The screen the order mounts on appears without a cross-fade; later ones fade.
  const [firstScreen, setFirstScreen] = useState(true);
  useEffect(() => setFirstScreen(false), []);

  const onSubmitOutcome = (outcome: SwapOrderSubmitOutcome) => {
    reported.current = true;
    // Either may still open the position: keep the order locked (in the flow and the draft, so leaving cannot forget
    // it).
    if (outcome.kind === "queued") {
      tracker.current?.lock({ kind: "queued", ...submitted.current });
      return;
    }
    const kind = classifyBuyError(outcome.error);
    if (kind === "unconfirmed") {
      // Under a Safe the recorded hash is the proposal's, which no explorer knows.
      const txHash = isSafeConnector(connector) ? undefined : broadcastHashOf(outcome.error);
      tracker.current?.lock({ kind: "unconfirmed", ...submitted.current, txHash });
      return;
    }
    // Nothing went through.
    tracker.current?.clear();
    if (kind === "terminated") {
      onTerminated();
      return;
    }
    if (clearsAcknowledgement(kind)) onAcknowledge(false);
    setNotice({
      kind,
      replaced: kind === "cancelled" && cancelReasonOf(outcome.error) === "replaced",
      noGas: kind === "notSent" && lacksGasFunds(outcome.error),
      detail: kind === "notSent" ? buyErrorDetail(outcome.error) : undefined,
    });
  };

  const order = useSwapOrder({
    market,
    marketId,
    analyticsProduct: "get_started",
    initialInputMode: "total",
    onSubmitOutcome,
  });
  const balances = useTradeBalances(market.swapToken, address);
  const earlyExitGainCapped = useEarlyExitGainCapped(marketId, market.earlyExitAllowed);
  const { symbol } = terms;
  /** "the 1-day term", "the 30-day term": the fault lines' name for the term (§9.2.3). */
  const theTerm = `the ${termAdjective(terms.termSec)} term`;
  const decimals = order.decimalsReady ? order.swapTokenDecimalsNum : undefined;
  const dec = decimals ?? 6;
  /** What the quote on screen takes, part by part (the amount sub and the review lead). */
  const partsOf = (q: PayoffQuote | null) =>
    q ? orderParts({ collateral: q.buyerCollateral, bounty: q.bounty, protocolFee: q.protocolFee }, dec, symbol) : null;

  // ── The amount and its bounds ──────────────────────────────────────────
  const amountBase = amountToBase(amount, decimals);
  const typed = Number(amount);
  const hasAmount = amountBase !== null;
  const boundsReady = order.totalModeReady && order.availableLiquidity !== undefined;
  const { minTotalSize, maxTotalSize } = order;
  const full = boundsReady && (maxTotalSize <= 0 || maxTotalSize < minTotalSize);
  const inBounds = boundsReady && hasAmount && !full && typed >= minTotalSize && typed <= maxTotalSize;
  const minBase = wholeToBase(minTotalSize, dec);
  const maxBase = wholeToBase(maxTotalSize, dec);

  // The amount rule (§6). Keyed on the inputs it reads; `applyTotalTarget` and `totalTarget` are left out on purpose:
  // the hook rebuilds the action every render, and re-running on its own target would fight the solver.
  useEffect(() => {
    if (inBounds) {
      if (Number(order.totalTarget) !== typed) order.applyTotalTarget(typed);
    } else if (Number(order.totalTarget) !== 0) {
      order.applyTotalTarget(0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [amount, order.totalModeReady, minTotalSize, maxTotalSize, inBounds, retryNonce]);

  // A first visit to the amount starts on $100 (or the nearest the term takes). Only an empty amount, and only
  // once per visit: a typed one, in bounds or not, is never replaced, and clearing the field to type another must not
  // refill it. After a fill the amount is cleared, so "Open another" starts on $100 again. Seeded before the first
  // paint, so the step never shows "$0" and a disabled "Enter an amount" for a frame on its way in.
  const seeded = useRef(amount !== "");
  useEffect(() => {
    if (amount !== "") seeded.current = true;
  }, [amount]);
  useEffect(() => {
    if (showDone) seeded.current = false;
  }, [showDone]);
  useIsoLayoutEffect(() => {
    if (seeded.current || step !== "amount" || amount !== "" || !boundsReady || full) return;
    if (minBase === null || maxBase === null) return;
    seeded.current = true;
    if (STARTING_AMOUNT < minTotalSize) onAmount(baseToInput(minBase, dec, "ceil"));
    else if (STARTING_AMOUNT > maxTotalSize) onAmount(baseToInput(maxBase, dec, "floor"));
    else onAmount(String(STARTING_AMOUNT));
  }, [step, amount, boundsReady, full, minBase, maxBase, minTotalSize, maxTotalSize, dec, onAmount]);

  // The quote belongs to this amount only once the target is this amount (the rule above runs after render).
  const targetMatches = inBounds && Number(order.totalTarget) === typed;
  const settled = targetMatches && order.quoteIsFresh && !order.notionalPending;
  const amountFault: AmountFault | null =
    !hasAmount || !boundsReady
      ? null
      : full
        ? "full"
        : typed < minTotalSize || (settled && order.belowMinimum)
          ? "tooSmall"
          : typed > maxTotalSize
            ? "tooLarge"
            : null;

  // ── The payoff on screen: fresh, held while a re-solve runs, or pricing ──
  // One object per set of figures: the hook rebuilds the order every render, and the payoff below (and the glass the
  // flow draws from it) must not be recomputed for a quote that has not changed.
  const solved = targetMatches ? toPayoffQuote(order, market, terms.rateFloorWad) : null;
  const solvedKey = solved ? quoteKey(solved) : "";
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const quote = useMemo(() => solved, [solvedKey]);
  // The most the buy may pull for these figures (maxTotalInArg: what it takes plus the tolerance for a rate move), only
  // while they are fresh; held with them below, so the review's ceiling never blanks while the same order re-solves.
  const liveCeiling = quote ? order.maxTotalInArg : null;
  const [held, setHeld] = useState<{ amount: string; quote: PayoffQuote; ceiling: bigint | null } | null>(null);
  // Held figures only cover a re-solve of the same amount (a watch tick, Retry). An edit, even back to an earlier
  // amount, starts from "Working out your position…". Declared first, so a quote that lands with the edit survives.
  useEffect(() => {
    setHeld(null);
  }, [amount]);
  useEffect(() => {
    if (!quote) return;
    setHeld(h =>
      h && h.amount === amount && quoteKey(h.quote) === quoteKey(quote) && h.ceiling === liveCeiling
        ? h
        : { amount, quote, ceiling: liveCeiling },
    );
  }, [quote, amount, liveCeiling]);
  const heldNow = !quote && held && held.amount === amount && inBounds ? held : null;
  const shown = quote ?? heldNow?.quote ?? null;
  /**
   * The one ceiling (the amount's and the review's "Most you can lose", the acknowledgement's figure, Details' "up to"
   * and the glass's "most you can lose"): the fresh one, or while the same amount re-solves the one last quoted with
   * the figures still on screen, so it never blanks or drops to a lower "most" for a moment (final review round).
   * Display only: the balance check and the buy use the live figures.
   */
  const ceiling = liveCeiling ?? heldNow?.ceiling ?? null;
  const view: PayoffView = {
    quote: shown,
    summary: shown ? summarize(shown) : null,
    state: quote ? "fresh" : shown ? "updating" : "pricing",
  };
  const quotedText = shown ? formatAmount(shown.totalIn, dec, "ceil") : null;
  useEffect(
    () => onQuotedTotal(quotedText !== null ? { amount, text: quotedText } : null),
    [quotedText, amount, onQuotedTotal],
  );
  useEffect(() => () => onQuotedTotal(null), [onQuotedTotal]);

  const waiting = inBounds && view.state !== "fresh" && !order.oracleInvalid;
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    setStalled(false);
    if (!waiting) return;
    const timer = setTimeout(() => setStalled(true), STALL_MS);
    return () => clearTimeout(timer);
  }, [waiting, amount, retryNonce]);
  const retry = () => {
    void queryClient.refetchQueries({ type: "active", predicate: q => q.state.status === "error" });
    // Drop the solve; the amount rule re-applies the same target from a clean start on the next render.
    order.applyTotalTarget(0);
    setRetryNonce(n => n + 1);
  };

  // ── Wallet ─────────────────────────────────────────────────────────────
  const { tokenBalance, ethBalance } = balances;
  const required = amountBase === null ? null : quote ? order.maxTotalInArg : withTotalInAllowance(amountBase);
  const insufficientBalance = tokenBalance !== undefined && required !== null && tokenBalance < required;
  const noEth = ethBalance === 0n;
  const affordable = tokenBalance !== undefined ? maxSpendFromBalance(tokenBalance, dec) : null;

  // A new amount retires the last submit's news; a new side or term remounts this whole order. (A submit lock is the
  // flow's, and the flow clears it on those same edits.)
  useEffect(() => {
    setNotice(null);
  }, [amount]);
  const [typingPaused, setTypingPaused] = useState(true);
  useEffect(() => {
    setTypingPaused(false);
    const timer = setTimeout(() => setTypingPaused(true), TYPING_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [amount]);

  // ── The one fault line ─────────────────────────────────────────────────
  const offer = (base: bigint | null, dir: "floor" | "ceil"): FaultAction[] =>
    base !== null && base > 0n
      ? [{ label: `Use ${formatAmount(base, dec, dir)}`, onClick: () => onAmount(baseToInput(base, dec, dir)) }]
      : [];
  const anotherTerm: FaultAction = { label: "Try another term", onClick: onTryAnotherTerm };
  const smallest = (): Fault => ({
    kind: "tooSmall",
    tone: "error",
    message: `The smallest amount for ${theTerm} is ${minBase !== null ? tokens(minBase, dec, "ceil", symbol) : "more than that"}.`,
    actions: minBase !== null && (amountBase === null || minBase > amountBase) ? offer(minBase, "ceil") : [],
  });
  const largest = (): Fault =>
    maxBase !== null && maxBase > 0n
      ? {
          kind: "tooLarge",
          tone: "error",
          message: `Right now ${theTerm} can take up to ${tokens(maxBase, dec, "floor", symbol)}.`,
          actions: [...offer(maxBase, "floor"), anotherTerm],
        }
      : { kind: "full", tone: "error", message: "This term is full right now.", actions: [anotherTerm] };
  const amountFaultLine = (): Fault | null => {
    if (!amountFault || !typingPaused) return null;
    if (amountFault === "tooSmall") return smallest();
    if (amountFault === "tooLarge") return largest();
    return { kind: "full", tone: "error", message: "This term is full right now.", actions: [anotherTerm] };
  };
  const oracleLine = (): Fault => ({
    kind: "oracle",
    tone: "error",
    message: "Quotes for this term are paused while a price feed updates. Try another term or come back shortly.",
    actions: [anotherTerm],
  });
  const portfolio: FaultAction = { label: "Check Portfolio", onClick: () => router.push("/portfolio") };
  const lockLine = (lock: SubmitLock): Fault => {
    if (lock.kind === "sending") {
      return {
        kind: "unconfirmed",
        tone: "neutral",
        message:
          "This buy was still being sent when we lost track of it, so it may have gone through. Check Portfolio before trying again.",
        actions: [portfolio],
      };
    }
    if (lock.kind === "queued") {
      return {
        kind: "queued",
        tone: "neutral",
        message:
          "Sent to your Safe. Your position opens once your Safe's owners sign and execute it, then it appears in Portfolio.",
        actions: [portfolio],
      };
    }
    const explorer = lock.txHash ? getBlockExplorerTxLink(order.targetNetwork.id, lock.txHash) : "";
    return {
      kind: "unconfirmed",
      tone: "neutral",
      message: `Your transaction was sent, but we couldn't confirm it yet. Check Portfolio${
        explorer ? " or the explorer" : ""
      } before trying again.`,
      actions: explorer ? [portfolio, { label: "View on the explorer", href: explorer }] : [portfolio],
    };
  };
  const noticeLine = (): Fault | null => {
    // While this very submit is in flight its own `sending` lock says nothing: the button says "Opening…".
    if (submitLock && !(submitLock.kind === "sending" && (submitting || order.isBuying))) return lockLine(submitLock);
    if (!notice) return null;
    const moved = `none of your ${symbol} moved`;
    switch (notice.kind) {
      case "rejected":
        return { kind: "rejected", tone: "neutral", message: "You cancelled in your wallet. Nothing was sent." };
      case "cancelled":
        // A replacement by some other transaction is not inspected here: it could itself have been a buy.
        return notice.replaced
          ? {
              kind: "replaced",
              tone: "neutral",
              message:
                "Your wallet replaced it with a different transaction, so this one never ran. Check Portfolio before trying again.",
              actions: [portfolio],
            }
          : { kind: "cancelled", tone: "neutral", message: "It was cancelled in your wallet, so nothing was opened." };
      case "rateMoved":
        return {
          kind: "rateMoved",
          tone: "neutral",
          message: `The rates moved while you were confirming, so nothing was opened and ${moved}. Check the updated numbers and confirm again.`,
        };
      case "reverted":
        return {
          kind: "reverted",
          tone: "neutral",
          message: `The transaction didn't go through: nothing was opened and ${moved}, but the network fee was spent. Check the updated numbers and confirm again.`,
        };
      case "belowMin":
        return smallest();
      case "capacity":
        return largest();
      case "hourlyLimit":
        return {
          kind: "hourlyLimit",
          tone: "error",
          message: "This term's limit for the hour is used up. Try a smaller amount or wait a few minutes.",
        };
      case "oracle":
        return oracleLine();
      case "notSent":
        return {
          kind: "notSent",
          tone: "error",
          message: notice.noGas
            ? "Your wallet doesn't have enough ETH for the network fee, so nothing was sent."
            : `That would fail on-chain${notice.detail ? ` (${notice.detail})` : ""}, so nothing was sent. Check the numbers and try again.`,
        };
      default:
        // Nothing says what happened: a wallet can broadcast and then lose its answer (a dropped WalletConnect
        // session), so this never claims either way.
        return {
          kind: "other",
          tone: "error",
          message:
            "We couldn't tell whether that went through. If your wallet shows it as sent, check Portfolio before trying again.",
          actions: [portfolio],
        };
    }
  };
  const settledTotal = order.solveFailed ? order.settledTotalString() : null;
  const settledBase = settledTotal !== null ? amountToBase(settledTotal, decimals) : null;
  const walletFault = (): Fault | null => {
    if (order.oracleInvalid) return oracleLine();
    if (order.solveFailed && amountBase !== null && targetMatches) {
      return {
        kind: "solveFailed",
        tone: "neutral",
        message: `We couldn't size a position for exactly ${tokens(amountBase, dec, "ceil", symbol)}.${
          settledBase !== null ? ` The closest is ${tokens(settledBase, dec, "ceil", symbol)}.` : ""
        }`,
        actions: settledBase !== null ? offer(settledBase, "ceil") : [],
      };
    }
    if (insufficientBalance && tokenBalance !== undefined && required !== null && amountBase !== null) {
      return {
        kind: "balance",
        tone: "error",
        message: `You need up to ${tokens(required, dec, "ceil", symbol)} (${formatAmount(
          quote ? quote.totalIn : amountBase,
          dec,
          "ceil",
        )} plus up to ${bpsAsPct(order.totalInSlippageBps)} more if the rates move before your transaction lands). You have ${tokens(
          tokenBalance,
          dec,
          "floor",
          symbol,
        )}.`,
        actions: affordable !== null && minBase !== null && affordable >= minBase ? offer(affordable, "floor") : [],
      };
    }
    if (noEth)
      return { kind: "noEth", tone: "error", message: "Your wallet needs a little ETH to pay Ethereum's network fee." };
    return null;
  };
  const stallLine = (): Fault | null =>
    stalled
      ? {
          kind: "stalled",
          tone: "neutral",
          message: "Still working… The network may be slow.",
          actions: [{ label: "Retry", onClick: retry }],
        }
      : null;
  const fault =
    step === "ticket"
      ? (noticeLine() ?? amountFaultLine() ?? walletFault() ?? stallLine())
      : (amountFaultLine() ?? walletFault() ?? stallLine());

  const faultKind = fault?.kind;
  useEffect(() => {
    if (faultKind && faultKind !== "stalled") track("Get Started Fault Shown", { kind: faultKind });
  }, [faultKind]);

  // ── The button ─────────────────────────────────────────────────────────
  // What the button says it opens: the quoted total once there is one (what the order takes), else the typed amount.
  const amountText = quote
    ? formatAmount(quote.totalIn, dec, "ceil")
    : amountBase !== null
      ? formatAmount(amountBase, dec, "ceil")
      : "";
  const action = ticketAction({
    oracleInvalid: order.oracleInvalid,
    hasAmount,
    amountFault,
    solveFailed: order.solveFailed,
    quoteIsFresh: order.quoteIsFresh && targetMatches,
    notionalSolveSettling: order.notionalSolveSettling,
    totalRequiredSettling: order.totalRequiredSettling,
    totalSolvePending: order.totalSolvePending,
    slippageQuoteMissing: order.slippageQuoteMissing,
    awaitingTotalSeed: order.awaitingTotalSeed,
    insufficientBalance,
    noEth,
    acknowledged,
    isAllowanceLoaded: order.isAllowanceLoaded,
    isApproving: order.isApproving,
    needsApproval: order.needsApproval,
    isBuying: order.isBuying || submitting,
    submitLock: submitLock?.kind ?? null,
    canSubmit: order.canSubmit && targetMatches,
    symbol,
    side,
    amountText,
  });

  const busy = order.isApproving || order.isBuying || submitting;
  useEffect(() => onBusyChange(busy), [busy, onBusyChange]);
  // Unmounting (a new side or term, a closed term) never leaves the flow locked.
  useEffect(() => () => onBusyChange(false), [onBusyChange]);

  const submit = async () => {
    if (action.action === "approve") {
      void order.approve();
      return;
    }
    if (action.action !== "submit" || amountBase === null || decimals === undefined) return;
    const snapshot: TradeSnapshot = { view, side, terms, decimals, amountBase, chainId: order.targetNetwork.id };
    setNotice(null);
    submitted.current = { marketId, amount };
    // Locked before the wallet opens, in the flow and the stored draft: if /get-started unmounts mid-send, the next
    // visit must not offer the same order again while this one may still open it.
    const sending = onSubmitStart({ kind: "sending", ...submitted.current });
    tracker.current = sending;
    reported.current = false;
    setSubmitting(true);
    let result: SwapOrderSubmitResult | undefined;
    try {
      result = await order.submit();
    } finally {
      setSubmitting(false);
    }
    if (result) {
      celebrateSwapOpened(result.successDetails);
      setDone({ result, snapshot });
      balances.refetch();
      sending.filled();
    } else if (!reported.current) {
      // Turned back before the wallet (the hook's own gate): nothing was sent.
      sending.clear();
    }
  };

  // Leaving the success any way (Open another, Back, the browser's back) forgets it.
  useEffect(() => {
    if (!showDone) setDone(null);
  }, [showDone]);

  // ── What the glass shows: the chip, the lock and the quote's time (§4.8, §6.2) ──
  const success = showDone && done !== null;
  const buying = order.isBuying || submitting;
  // The block and its time from the receipt, never the client clock; while the open is in flight, a `sending` lock.
  const stamp = useLockStamp(success ? done : null, order.targetNetwork.id);
  const lock: GlassLock | null = stamp ?? (buying ? SENDING_LOCK : null);
  const status: GlassChip | null =
    step === "ticket" && !success
      ? reviewChip({
          side,
          symbol,
          approving: order.isApproving,
          buying,
          submitLock: submitLock?.kind ?? null,
          faultKind: fault?.kind ?? null,
        })
      : null;
  // "Quote 14:01 UTC": stamped here (display only; useSwapOrder exposes no quote time) when the figures change, and
  // held while a wallet action is in flight. Never the lock's time, which is the block's.
  const [quotedAtSec, setQuotedAtSec] = useState<number | null>(null);
  const busyNow = useLatest(busy);
  useEffect(() => {
    if (!solvedKey || busyNow.current) return;
    setQuotedAtSec(Math.floor(Date.now() / 1000));
  }, [solvedKey, busyNow]);
  const quoteTime = quotedAtSec !== null ? `Quote ${utcClock(quotedAtSec, { seconds: false })}` : null;
  const quoteAgeText =
    step !== "ticket" || success ? undefined : (busy || view.state === "fresh") && quoteTime ? quoteTime : "Updating";
  // On the success, the position as it filled (the SwapCreated log over the quote it was sent with): after the fill
  // the live quote is gone, and the pre-fill one would misstate the fixed rate and the size.
  const filledReport = useMemo(() => {
    const sent = done?.snapshot.view.quote ?? null;
    if (!done || !sent) return null;
    const fill = swapFillFromLog(done.result.swapCreatedArgs);
    return (fill ? filledQuote(sent, fill) : null) ?? sent;
  }, [done]);
  const reportQuote = success ? filledReport : view.quote;
  // The one ceiling, on the amount as on the review (r7: the amount once named a lower "most"), so the glass's "most
  // you can lose", its ALL LOST row and the what-if's "You'd lose all" name the acknowledgement's figure.
  const reportMaxTotalIn = success ? null : ceiling;
  const report = useLatest(onGlass);
  const statusText = status?.text;
  const statusTone = status?.tone;
  const statusSpinner = status?.spinner;
  const { phase: lockPhase, txHash, blockNumber, blockTimeSec, txUrl, positionId } = lock ?? {};
  // A layout effect, so the flow's next render (and a fresh slot card on success) lands before the first paint.
  useIsoLayoutEffect(() => {
    report.current({
      quote: reportQuote,
      decimals,
      status:
        statusText !== undefined && statusTone !== undefined
          ? { text: statusText, tone: statusTone, spinner: statusSpinner }
          : null,
      lock:
        lockPhase !== undefined
          ? {
              phase: lockPhase,
              txHash: txHash ?? null,
              blockNumber: blockNumber ?? null,
              blockTimeSec: blockTimeSec ?? null,
              txUrl: txUrl ?? null,
              positionId: positionId ?? null,
            }
          : null,
      quoteAgeText,
      maxTotalIn: reportMaxTotalIn,
    });
  }, [
    report,
    reportQuote,
    reportMaxTotalIn,
    decimals,
    statusText,
    statusTone,
    statusSpinner,
    lockPhase,
    txHash,
    blockNumber,
    blockTimeSec,
    txUrl,
    positionId,
    quoteAgeText,
  ]);

  const faultNode = fault ? (
    <FaultLine tone={fault.tone} actions={fault.actions} compact={step === "ticket"} live={false}>
      {fault.message}
    </FaultLine>
  ) : null;

  let screen;
  let screenKey: OrderScreen;
  if (step === "amount") {
    screenKey = "amount";
    const next = continueAction({ oracleInvalid: order.oracleInvalid, hasAmount, boundsReady, amountFault });
    // A first visit before the term's limits land: the starting amount is on its way, so the step shows it (dimmed)
    // and a busy "Continue to review", not "$0" and "Enter an amount" for the moment it takes.
    const seedComing = amount === "" && !boundsReady && !order.oracleInvalid && !seeded.current;
    const continueLabel = "Continue to review";
    screen = (
      <AmountStep
        amount={amount}
        placeholder={seedComing ? String(STARTING_AMOUNT) : undefined}
        onAmount={onAmount}
        decimals={decimals}
        symbol={symbol}
        bounds={
          boundsReady && !full && minBase !== null && maxBase !== null
            ? { min: minTotalSize, max: maxTotalSize, minBase, maxBase }
            : null
        }
        checking={!boundsReady && !order.oracleInvalid}
        fault={faultNode}
        primary={
          next.enabled
            ? { label: continueLabel, onClick: onContinue }
            : seedComing
              ? { label: continueLabel, busy: true }
              : { label: next.label, disabled: true, busy: next.busy }
        }
        glass={glass}
        notional={view.quote?.notional ?? null}
        maxSpendBase={affordable}
        balanceText={tokenBalance !== undefined ? formatAmount(tokenBalance, dec, "floor") : null}
        totalInText={view.quote ? money(view.quote.totalIn, dec, "ceil", symbol) : null}
        loseText={view.quote ? money(ceiling ?? view.quote.totalIn, dec, "ceil", symbol) : null}
        bestCaseText={
          view.summary
            ? money(pnlForDisplay(view.summary.bestCaseGain, dec), dec, "floor", symbol, { signed: true })
            : null
        }
        canProfit={view.summary?.canProfit ?? true}
        parts={partsOf(view.quote)}
        side={side}
        tight={terms.tight}
        rateOwner={terms.rateOwner}
        whatIf={whatIf}
      />
    );
  } else if (success && done) {
    screenKey = "success";
    screen = (
      <SuccessStep
        side={side}
        terms={terms}
        decimals={dec}
        done={done}
        lock={lock}
        earlyExitAllowed={market.earlyExitAllowed}
        earlyExitFeeWad={market.earlyExitFee}
        earlyExitGainCapped={earlyExitGainCapped}
        onOpenAnother={onOpenAnother}
        openAnotherDisabled={busy || submitLock !== null}
        glass={glass}
      />
    );
  } else {
    screenKey = "review";
    // The acknowledgement's figure: the ceiling (held while the same amount re-solves), else what the balance check
    // asks for before there is a quote.
    // In the lead's own unit ("$100.51", round 4: the acknowledgement said "100.51 USDC" beside the lead's "$100.51").
    const most = ceiling ?? required;
    const allowance = most !== null ? money(most, dec, "ceil", symbol) : null;
    // `ticketAction`'s own helper is not shown: the wallet track says the same. Only the screening note is.
    const helper =
      address && screeningStatus === "screening"
        ? "Finishing wallet checks. If your wallet asks you to sign the Terms, please do."
        : null;
    screen = (
      <ReviewStep
        side={side}
        terms={terms}
        decimals={dec}
        view={view}
        amountBase={amountBase ?? 0n}
        maxTotalIn={ceiling}
        parts={partsOf(view.quote)}
        rateSlippageBps={order.rateSlippageBps}
        feeSlippageBps={order.feeSlippageBps}
        totalInSlippageBps={order.totalInSlippageBps}
        earlyExitAllowed={market.earlyExitAllowed}
        earlyExitFeeWad={market.earlyExitFee}
        earlyExitGainCapped={earlyExitGainCapped}
        action={action}
        helper={helper}
        onAction={() => void submit()}
        needsApproval={order.isAllowanceLoaded ? order.needsApproval : null}
        opening={buying}
        busy={busy}
        acknowledged={acknowledged}
        onAcknowledge={onAcknowledge}
        allowance={allowance}
        fault={fault}
        faultNode={faultNode}
        status={
          status ?? reviewChip({ side, symbol, approving: false, buying: false, submitLock: null, faultKind: null })
        }
        connected={Boolean(address)}
        onBack={onEdit}
        glass={glass}
      />
    );
  }

  // How the screen arrives: forward rises, back descends, and review → success (or leaving the success) crossfades.
  const [arrival, setArrival] = useState<{ key: OrderScreen; move: StageMove }>({ key: screenKey, move: "forward" });
  if (arrival.key !== screenKey) {
    const from = arrival.key;
    const move: StageMove =
      from === "success" || screenKey === "success"
        ? "fade"
        : SCREEN_ORDER[screenKey] > SCREEN_ORDER[from]
          ? "forward"
          : "back";
    setArrival({ key: screenKey, move });
  }
  const motionProps = stageMotion(arrival.key === screenKey ? arrival.move : "fade", reduce, 0);

  return (
    // The amount, the review and the success swap in one grid cell. Keyed by screen, not by step: review and success
    // are both the `ticket` step. The first screen just appears: `initial={false}` on the screen itself, not on
    // AnimatePresence, which would hand it to every motion element inside (the glass's own draw-in included).
    <div className="grid w-full flex-1">
      <AnimatePresence>
        <motion.div
          key={screenKey}
          className="col-start-1 row-start-1 flex min-w-0 flex-col"
          initial={firstScreen ? false : motionProps.initial}
          animate={motionProps.animate}
          exit={motionProps.exit}
        >
          <StagePresence>{screen}</StagePresence>
        </motion.div>
      </AnimatePresence>
    </div>
  );
};
