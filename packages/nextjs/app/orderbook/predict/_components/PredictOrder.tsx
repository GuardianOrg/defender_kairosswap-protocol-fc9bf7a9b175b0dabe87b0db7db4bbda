import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ApprovalProgress } from "../../_components/ApprovalProgress";
import { type Offset, type TradeResult, offsetOf, tradeFromReceipt } from "../../_components/TradeSuccess";
import { bookSide, tradeAction, useBookWrite } from "../../_components/useBookWrite";
import type { ScheduledBook } from "../../_components/useOrderBook";
import { createPortal } from "react-dom";
import {
  type Address,
  type Hex,
  decodeFunctionResult,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  parseUnits,
} from "viem";
import { useAccount, usePublicClient } from "wagmi";
import { BoltIcon } from "@heroicons/react/24/solid";
import { ConnectGate } from "~~/components/ConnectGate";
import { InfoTip } from "~~/components/InfoTip";
import {
  type Direction,
  MAX_TAKES,
  QUOTE_BUDGET,
  SIDE_OF,
  formatSignedPct,
  previewTakes,
  reachableLiquidity,
  resultIfHolds,
} from "~~/components/predict/predictQuote";
import { LocaleNumberInput } from "~~/components/ui/LocaleNumberInput";
import { RATE_ORDER_BOOK_ABI } from "~~/contracts/rateOrderBookAbi";
import { celebrateSwapOpened } from "~~/services/fx/fx";
import { trackTx, useTicketBlocked } from "~~/utils/analytics";
import {
  MAX_FILLS,
  MAX_STALE_CLEAN,
  Side,
  WAD,
  YEAR,
  bookApproval,
  clampTo,
  crosses,
  formatCompactUsdc,
  formatDuration,
  formatRate,
  formatSignedBp,
  formatUsdc,
  largestNotionalWithin,
  marketLimitTick,
  selfTradeCancels,
  settlingRate,
  toCent,
  topUpFor,
} from "~~/utils/rateOrderBook";
import { notification } from "~~/utils/scaffold-eth";
import { useAllowanceGate } from "~~/utils/swapMarkets";

const USDC = 10n ** 6n;
/** A USDC amount in dollars, "$10.12": USDC is a dollar, and a $ reads at a glance. */
const usd = (amount: bigint, digits = 2) => `$${formatUsdc(amount, digits)}`;
const signedUsd = (amount: bigint) => `${amount < 0n ? "−" : "+"}${usd(amount < 0n ? -amount : amount)}`;

/** Sizes one tap away under the amount, in USDC. */
const AMOUNT_CHIPS = [5n, 10n, 25n, 50n].map(n => n * USDC);
const DEFAULT_SLIPPAGE_BP = "10";

const parseUsdc = (value: string) => {
  try {
    return parseUnits(value || "0", 6);
  } catch {
    return 0n;
  }
};
const usdcNumber = (amount: bigint) => Number(formatUnits(amount, 6));

const sideName = (side: Side) => (side === Side.PAY_FIXED ? "Up" : "Down");

/**
 * Tells the buyer that an order on `direction` closes some or all of the position they hold; a full close with the
 * `result` it locks in (before fees) and this order's `fee`.
 */
export const offsetNote = (offset: Offset, side: Side, claim?: bigint, locked?: { result: bigint; fee: bigint }) => {
  const held = `You hold ${sideName(offset.held)} on ${formatUsdc(offset.heldNotional, 0)} USDC.`;
  if (offset.kind === "reduce")
    return `${held} This order closes ${formatUsdc(offset.heldNotional - offset.afterNotional, 0)} USDC of it, leaving ${sideName(offset.held)} on ${formatUsdc(offset.afterNotional, 0)} USDC.`;
  if (offset.kind === "flip")
    return `${held} This order closes all of it and opens ${sideName(side)} on the remaining ${formatUsdc(offset.afterNotional, 0)} USDC.`;
  const claimed =
    claim === undefined
      ? "you claim your collateral and the result once the series settles"
      : `you'll claim ${formatUsdc(claim > 0n ? claim : 0n)} USDC once the series settles (your collateral plus the result, every fee taken out)`;
  if (!locked) return `${held} This order closes all of it, so your result no longer depends on the rate: ${claimed}.`;
  return `${held} This order closes all of it, locking in a result of ${signedUsd(locked.result)} (${signedUsd(locked.result - locked.fee)} after this fee): ${claimed}.`;
};

/**
 * The Predict modal's order form on an order book, for the side picked on the card (closing the modal is how to pick
 * the other), on one screen with the action in the modal's pinned footer: a size typed in dollars as the total it ties
 * up (10 to start, the size the cards quote, with quick picks) and the position and its leverage under it; then the
 * APR if the rate holds, large, as the cards lead with it, over the flat return to the series' end and the spread past
 * the break-even; then Max profit beside the most it can lose. Nothing else: the rest of the quote and the slippage
 * setting live on the order book page, kept off the path to a first trade. Always a market order: it takes the book as
 * deep as its size needs, all of it if asked (as several takes in one transaction past one take's fills), with the
 * default slippage past the rates quoted, topping up the series' collateral from the wallet when it is short.
 */
/** How long the confirmation waits for the receipt of a write the transactor has already seen mined. */
const RECEIPT_TIMEOUT_MS = 20_000;

export const PredictOrder = ({
  data,
  direction,
  onFilled,
  onBusyChange,
  footer,
}: {
  data: ScheduledBook;
  direction: Direction;
  /** Where the action goes: the modal's pinned footer, so it is always on screen. Inline below the form without one. */
  footer?: HTMLElement | null;
  /** A buy that filled, for the host to confirm once this form has closed. */
  onFilled: (trade: TradeResult) => void;
  /** Whether an approval or a trade is under way, from its simulation to its receipt: the host keeps the form open. */
  onBusyChange?: (busy: boolean) => void;
}) => {
  const { address } = useAccount();
  const client = usePublicClient({ chainId: data.chainId });
  const txAnalytics = { product: "predict_book", market: data.profile.title };
  const { send, pending } = useBookWrite(data.book, data.chainId, data.refetch, txAnalytics);
  const { series, account, index, math, tickSize, profile } = data;
  const side = SIDE_OF[direction];
  const isUp = direction === "up";

  // Undefined until the visitor types a total: the form then opens on its default.
  const [totalTyped, setTotalTyped] = useState<string>();
  // The default slippage, not a setting here: the order book page has it, with the rest of the quote.
  const slippage = DEFAULT_SLIPPAGE_BP;
  const [closeAll, setCloseAll] = useState(true);

  const tau = math ? math.tau(data.now, data.expiry) : 0n;
  const seriesOpen = !!series && series.openedAt !== 0n;
  const tradingClosed = data.cutoff !== undefined && data.now + data.cutoff >= data.expiry;

  // The resting side this order takes, best price first (the caller's own and expired orders left out).
  const orders = side === Side.PAY_FIXED ? data.fillableAsks : data.fillableBids;
  const minOrder = data.minOrderNotional ?? 0n;
  // An order against a position held on the other side starts sized to close all of it, exactly (the position's
  // notional at today's index), until a total is typed: a round total instead leaves a sliver open.
  const opposite = !!account && account.indexUnits !== 0n && account.indexUnits > 0n !== (side === Side.PAY_FIXED);
  // What one order can buy: the whole book, as deep as one transaction's takes reach (MAX_TAKES of MAX_FILLS fills).
  // The series' open-interest cap isn't held against it here: a fill from a maker closing their own position moves
  // open interest rather than adding to it, which the contract allows at the cap, and only the makers' positions
  // (not read here) would tell. The contract has the last word: a take past the cap fails in the wallet's estimate,
  // before anything is signed.
  const liquidity = useMemo(() => reachableLiquidity(orders), [orders]);
  // The book's far end, so a preview fills as deep as its size needs.
  const walkTick = data.maxTick === undefined ? undefined : side === Side.PAY_FIXED ? data.maxTick : 0;

  // An order of `n` against `book` (the book as it is now, unless given), as the takes one transaction runs: its fills,
  // and what it ties up (the change in the margin the account must hold, plus the fee).
  const preview = useMemo(() => {
    if (!series || !account || index === undefined || !math || walkTick === undefined) return undefined;
    const { restingLossLo: restLo, restingLossHi: restHi } = account;
    const usedNow = math.marginUsed(account.fixedCash, account.indexUnits, series, index, restLo, restHi);
    return (n: bigint, book: { tick: number; remaining: bigint }[] = orders) => {
      const p = previewTakes(math, side, book, n, walkTick, account, series, tau, index, minOrder);
      const usedAfter = math.marginUsed(p.fixedCash, p.indexUnits, series, index, restLo, restHi);
      return { ...p, usedNow, cost: usedAfter - usedNow + p.fee };
    };
  }, [series, account, index, math, walkTick, side, orders, tau, minOrder]);

  const closeNotional =
    opposite && math && index !== undefined ? math.notionalOf(account.indexUnits, index) : undefined;
  const closing = closeAll && closeNotional !== undefined;
  const setTotal = (value: string) => {
    setCloseAll(false);
    setTotalTyped(value);
  };

  // What taking all of that costs, walked once per book change for the cap.
  const fullCost = useMemo(
    () => (preview && liquidity > 0n ? preview(liquidity).cost : undefined),
    [preview, liquidity],
  );

  // Typing past what one order can buy clamps to it: the total rounded up to the cent so it still reaches all of it
  // (sizeCap is that depth in whole USDC). Only once every order is known: the first view holds just those near the
  // best prices, and a cap from it would cut a size the full book can fill.
  const sizeCap = data.ordersLoaded ? (liquidity / USDC) * USDC : 0n;
  const totalCap = data.ordersLoaded && fullCost !== undefined && fullCost > 0n ? toCent(fullCost) : 0n;
  // What the total opens on: QUOTE_BUDGET, raised to what the book's smallest order costs and cut to what one order can
  // take.
  const minOrderCost = preview && data.minOrderNotional ? toCent(preview(data.minOrderNotional).cost) : 0n;
  const defaultTotal = minOrderCost > QUOTE_BUDGET ? minOrderCost : QUOTE_BUDGET;
  const total = totalTyped ?? formatUnits(totalCap > 0n && defaultTotal > totalCap ? totalCap : defaultTotal, 6);
  const totalBudget = parseUsdc(total);
  // At the cap, all of it, to the last unit: the search works in whole USDC, which would leave a sliver resting.
  const amount =
    closing && closeNotional !== undefined
      ? closeNotional
      : preview && totalBudget > 0n
        ? totalCap > 0n && totalBudget >= totalCap
          ? liquidity
          : largestNotionalWithin(n => preview(n).cost, totalBudget, liquidity)
        : 0n;

  const quote = useMemo(() => {
    if (!preview || !series || index === undefined || !math || amount === 0n) return undefined;
    const p = preview(amount);
    const range = math.payoutRange(p.fixedCash, p.indexUnits, series, index);
    // The fee as a rate on what fills, so break-even reads straight off the fixed rate.
    const feeRate = p.filled > 0n && tau > 0n ? (p.fee * WAD * YEAR) / (p.filled * tau) : 0n;
    const breakEven = p.filled === 0n ? undefined : isUp ? p.avgRate + feeRate : p.avgRate - feeRate;
    const offset = account
      ? offsetOf(account.indexUnits, p.indexUnits, units => math.notionalOf(units, index))
      : undefined;
    // Once flat, the result no longer depends on the rate: fixed now, this order's fee included.
    // A full close's claim is exact: the collateral (every fee, this one too, taken out) plus the flat position's value.
    const claim = offset?.kind === "close" && account ? account.collateral - p.fee + range.worst : undefined;
    return { ...p, range, breakEven, offset, claim };
  }, [preview, series, index, math, amount, tau, isUp, account]);

  // The order's limit: the worst price its fills reach now, moved by the slippage for the book changing before it lands.
  const limitTick =
    tickSize && data.maxTick !== undefined && quote && quote.fills.length > 0
      ? marketLimitTick(side, quote.fills.slice(-1), Number(slippage || "0"), tickSize, data.maxTick)
      : undefined;

  // What each take asks the book for: what fills of it now, so orders arriving before it lands can't grow it past the
  // quote (never under the book's minimum, which the contract checks on the size asked).
  const planned = quote ? quote.takes.map(t => t.filled) : [];
  const asks = planned.map(filled => (filled > minOrder ? filled : minOrder));
  const takeSize = asks.reduce((sum, ask) => sum + ask, 0n);
  // The collateral free if all of it fills at the limit, the worst rate the slippage accepts.
  const worst =
    preview && limitTick !== undefined && takeSize > 0n
      ? preview(takeSize, [{ tick: limitTick, remaining: takeSize }])
      : undefined;
  const worstFree = worst ? (account?.collateral ?? 0n) - worst.usedNow - worst.cost : 0n;

  // Short on collateral for that worst case: deposit the gap first, its drift measured from the worst fixed rate the
  // order can fill at.
  const room = data.depositRoom;
  const topUp = topUpFor({
    shortfall: worstFree < 0n ? -worstFree : 0n,
    positionNotional: worst && math && index !== undefined ? math.notionalOf(worst.indexUnits, index) : 0n,
    fixedRate: math && limitTick !== undefined ? math.tickRate(limitTick) : undefined,
    floatingRate: data.currentRate,
    funding: profile.kind === "funding",
    room,
  });
  // What the deposit holds beyond the quote's own need (the slippage cover and the buffer), shown as one figure.
  const quoteFree = quote ? (account?.collateral ?? 0n) - quote.usedNow - quote.cost : 0n;
  const quoteNeed = quoteFree < 0n ? -quoteFree : 0n;
  const slippageBuffer = topUp > quoteNeed ? topUp - quoteNeed : 0n;
  const { isAllowanceLoaded, requiresApproval, approveMax, isApproving, isConfirmingApproval } = useAllowanceGate(
    data.collateralToken,
    address,
    data.book,
    data.chainId,
    topUp > 0n ? topUp : undefined,
    txAnalytics,
    bookApproval(topUp),
  );

  // The wallet's own resting orders on the other side that this take reaches: the contract cancels them, not fills.
  const selfCancels =
    limitTick !== undefined && takeSize > 0n
      ? selfTradeCancels(side, orders, data.myOrders, takeSize, limitTick, MAX_TAKES * MAX_FILLS)
      : [];
  // Expired orders in the take's path, which the preview leaves out: cleared in the same transaction, so they don't
  // use up the take's visits and leave it filling less than quoted.
  const makerSide = isUp ? Side.RECEIVE_FIXED : Side.PAY_FIXED;
  const staleIds =
    limitTick === undefined
      ? []
      : data.expiredOrders
          .filter(o => o.side === makerSide && crosses(side, o.tick, limitTick))
          .slice(0, MAX_STALE_CLEAN)
          .map(o => o.id);
  const filledNow = !!quote && quote.filled > 0n;
  // Against the rate settlement can pay, as the cards measure it: past the band, the current rate overstates it.
  const settling =
    data.currentRate !== undefined && math && series && index !== undefined
      ? settlingRate(math, series, index, data.currentRate, tau)
      : undefined;
  const spread =
    quote?.breakEven === undefined || settling === undefined
      ? undefined
      : isUp
        ? settling - quote.breakEven
        : quote.breakEven - settling;
  const leverage = quote && quote.cost > 0n ? usdcNumber(quote.filled) / usdcNumber(quote.cost) : undefined;

  let blocker: string | null = null;
  if (!seriesOpen) blocker = "This series is not open yet";
  else if (tradingClosed) blocker = "Closed for this series";
  else if (data.awaitingHour !== undefined) blocker = "Waiting for this hour's funding report";
  else if (orders.length === 0) blocker = isUp ? "No offers on the book" : "No bids on the book";
  // Under the minimum only while the book holds more: a side holding less than the minimum can still be bought whole,
  // the take asking for the minimum and filling what there is.
  else if (amount === 0n || (amount < minOrder && amount < liquidity))
    blocker = `Minimum position is ${usd(minOrder, 0)}`;
  // Until the account and the quote load there's no limit to send the take at.
  else if (limitTick === undefined) blocker = "Loading quote...";
  else if (topUp > 0n && (data.walletUsdc ?? 0n) < topUp) blocker = "Insufficient USDC balance";
  else if (topUp > 0n && room !== undefined && topUp > room)
    blocker = `Needs a ${usd(topUp)} deposit; the deposit cap has ${usd(room)} left`;

  // For Ticket Blocked: the blockers above that the book causes whatever is typed, once its orders have loaded,
  // and only for a connected wallet, so it counts visitors ready to trade. The cards report what they show to everyone.
  const blockReason = !seriesOpen
    ? undefined
    : tradingClosed
      ? "trading_closed"
      : data.awaitingHour !== undefined
        ? "awaiting_report"
        : orders.length === 0 && data.ordersLoaded
          ? "no_liquidity"
          : undefined;
  useTicketBlocked(address ? blockReason : undefined, { ...txAnalytics, side: bookSide(side) });

  /**
   * What each take fills as the book would execute them now, read-only with no minimums (a maker found underfunded is
   * cancelled, not filled).
   */
  const executableFills = async (before: Hex[], takes: Hex[]) => {
    if (!client || !address || !data.book) return undefined;
    try {
      const { result } = await client.simulateContract({
        address: data.book,
        abi: RATE_ORDER_BOOK_ABI,
        functionName: "multicall",
        args: [[...before, ...takes]],
        account: address,
      });
      return (result as readonly Hex[])
        .slice(before.length)
        .map(data => decodeFunctionResult({ abi: RATE_ORDER_BOOK_ABI, functionName: "take", data }));
    } catch {
      return undefined;
    }
  };

  const placeTrade = async () => {
    if (limitTick === undefined) return;
    // One tap runs the whole thing: the approval first (switching the wallet to the book's chain if needed), then the
    // trade straight after it, once the allowance reads back. A wallet that only queues the approval (a Safe) stops
    // here, and the next tap trades. A failed approval has already been reported.
    if (topUp > 0n && requiresApproval) {
      try {
        await approveMax();
      } catch {
        return;
      }
      if (!client || !address || !data.collateralToken || !data.book) return;
      const allowed = await client
        .readContract({
          address: data.collateralToken as Address,
          abi: erc20Abi,
          functionName: "allowance",
          args: [address, data.book as Address],
        })
        .catch(() => 0n);
      if (allowed < topUp) return;
    }
    const exp = BigInt(data.expiry);
    // Clear the expired orders in the way and top up first, in the same transaction as the take.
    const before: Hex[] = [];
    if (staleIds.length > 0)
      before.push(encodeFunctionData({ abi: RATE_ORDER_BOOK_ABI, functionName: "cleanExpired", args: [staleIds] }));
    if (topUp > 0n)
      before.push(encodeFunctionData({ abi: RATE_ORDER_BOOK_ABI, functionName: "deposit", args: [exp, topUp] }));
    // One take per MAX_FILLS fills of the quote, each from where the last stopped, in the same transaction.
    const takeArgs = (i: number, minFilled: bigint) =>
      [exp, side, limitTick, asks[i], minFilled, BigInt(MAX_FILLS)] as const;
    const takes = (mins: bigint[]) =>
      asks.map((_, i) =>
        encodeFunctionData({ abi: RATE_ORDER_BOOK_ABI, functionName: "take", args: takeArgs(i, mins[i]) }),
      );
    const tx = { action: tradeAction(quote?.offset, "book_take"), side: bookSide(side) };
    // Each take fills at least what the book gives it now, or the transaction reverts; never more than the preview
    // showed.
    const executable = await executableFills(before, takes(asks.map(() => 0n)));
    if (executable !== undefined && executable.every(filled => filled === 0n)) {
      trackTx("Failed", { ...txAnalytics, ...tx }, { reason: "precheck" });
      notification.error("Nothing fills right now: the orders at these rates can't be filled. Refresh and try again.");
      return;
    }
    const mins = planned.map((want, i) => (executable !== undefined && executable[i] < want ? executable[i] : want));
    // A failure has already been reported by the transaction toasts.
    const hash = await (
      before.length === 0 && asks.length === 1
        ? send("trade", "take", takeArgs(0, mins[0]), tx)
        : send("trade", "multicall", [[...before, ...takes(mins)]], tx)
    ).catch(() => undefined);
    if (!hash || !client || !math) return;

    // The confirmation reads what actually filled from the receipt, not the quote.
    // Waited for, not read once: the read can land on a node a block behind the one that confirmed the write.
    const receipt = await client
      .waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS })
      .catch(() => undefined);
    const result =
      receipt && address
        ? tradeFromReceipt({
            receipt,
            owner: address,
            expiry: data.expiry,
            side,
            math,
            account,
            index,
            tau,
            deposited: topUp,
          })
        : undefined;
    if (!result || result.filled === 0n) return;
    celebrateSwapOpened({ notionalAmount: result.filled, tokenDecimals: 6, tokenSymbol: "USDC", rateType: side });
    onFilled({
      ...result,
      marketTitle: profile.title,
      side,
      deposited: topUp,
      collateral: quote && quote.cost > 0n ? quote.cost : 0n,
      expiry: data.expiry,
      txHash: hash,
      chainId: data.chainId,
    });
  };

  // Busy from the click to the receipt, which outlasts the write's own pending state (the simulation before it,
  // the receipt read after): closing the form then would let a second trade start before the first lands.
  // The ref is the guard: state lags a click by a render, so a second click during the simulation would get through.
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);
  const submit = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    try {
      await placeTrade();
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };
  const busy = submitting || isApproving;
  useEffect(() => onBusyChange?.(busy), [busy, onBusyChange]);

  const sideText = (
    <>
      {isUp ? "Up" : "Down"} <span aria-hidden="true">{isUp ? "↑" : "↓"}</span>
    </>
  );

  // The order is as large as one order can be, typed there; a total typed well past it is clamped to it.
  const atCap = !closing && totalCap > 0n && amount >= sizeCap;

  // Sans, so it doesn't take the theme's serif from a large figure beside it.
  const unit = <span className="font-sans text-xs font-normal text-base-content/50">USDC</span>;
  // The amounts read in dollars ($ before each), the token named once, beside the amount typed.
  const amountText = usd(totalBudget, totalBudget % USDC === 0n ? 0 : 2);
  // The fee comes out of collateral, not the position's payoff, so it is taken off here.
  const maxProfit = quote && filledNow ? (quote.range.best - quote.fee > 0n ? quote.range.best - quote.fee : 0n) : 0n;
  // The most this order can lose: what it ties up, at the worst fill the slippage allows (nothing for a close).
  const maxLoss =
    quote && filledNow && quote.cost > 0n ? (worst && worst.cost > quote.cost ? worst.cost : quote.cost) : undefined;
  // The APR the cards lead with, for the order typed, and the result itself over the time left: none for an order
  // that frees collateral (a close).
  const rateNow = data.currentRate;
  const holds =
    quote &&
    filledNow &&
    quote.cost > 0n &&
    tau > 0n &&
    series &&
    account &&
    math &&
    index !== undefined &&
    rateNow !== undefined
      ? resultIfHolds(math, series, index, rateNow, tau, account, quote, quote.fee, quote.cost)
      : undefined;
  const aprText = holds ? formatSignedPct(holds.apr) : "--";
  const returnText = holds ? formatSignedPct(holds.returnToEnd) : "--";
  const spreadText = spread !== undefined ? formatSignedBp(spread) : "--";
  // Green only for what reads as a gain once rounded, as on the cards, and muted otherwise, never red: the sign says
  // which way it is. The brand teal is too pale to read as text on the light theme, so there it is deepened to the ink.
  const gainColor = (text: string) =>
    text.startsWith("+")
      ? "text-success [[data-theme=light]_&]:text-[color-mix(in_oklab,var(--color-success)_70%,var(--color-base-content))]"
      : "text-base-content/50";
  // The figures under the APR and in the panel below it: the theme's serif (text-2xl takes it), a size down on short
  // screens.
  const figure =
    "truncate text-2xl font-bold leading-7 [@media(max-height:640px)]:text-xl [@media(max-height:640px)]:leading-6";
  const fundingNote =
    quote &&
    (quote.cost < 0n
      ? `Frees ${usd(-quote.cost)} of your collateral in this series`
      : topUp > 0n
        ? `${usd(topUp)} USDC from your wallet` +
          (slippageBuffer > 0n ? ` · ${usd(slippageBuffer)} buffer returned at settlement` : "")
        : "Covered by your collateral in this series");

  // One notice at most, the one that matters most: what this order does to a position held on the other side (with
  // the exact close one tap away), then own orders it would cancel, then a partial fill, then the cap.
  const notice: ReactNode =
    closeNotional !== undefined ? (
      <>
        {quote?.offset
          ? offsetNote(quote.offset, side, quote.claim, { result: quote.range.worst, fee: quote.fee })
          : null}{" "}
        <button
          type="button"
          className="link link-primary font-semibold no-underline hover:underline"
          onClick={() => setCloseAll(!closing)}
        >
          {closing ? "Enter an amount instead" : `Close all ${usd(closeNotional, 0)}`}
        </button>
      </>
    ) : selfCancels.length > 0 && math ? (
      `This order reaches ${
        selfCancels.length === 1 ? "your own resting order" : `${selfCancels.length} of your own resting orders`
      }; you can't trade with yourself, so the book cancels ${selfCancels.length === 1 ? "it" : "them"} instead.`
    ) : filledNow && quote.filled < amount ? (
      `Only ${usd(quote.filled, 0)} of ${usd(amount, 0)} fills: that's all one order can take now.`
    ) : atCap ? (
      orders.length > MAX_TAKES * MAX_FILLS ? (
        `Capped at the best ${MAX_TAKES * MAX_FILLS} orders, all one trade can take`
      ) : (
        "Capped at what the book can fill"
      )
    ) : null;

  const needsApproval = !!address && topUp > 0n && requiresApproval && !blocker;
  const action = (
    <div>
      {needsApproval && (
        <p className="mb-2 text-center text-[11px] text-base-content/60">
          ① Approve USDC (one time) › ② Buy {sideText}
        </p>
      )}
      <ConnectGate className="btn btn-primary btn-lg w-full">
        {() => (
          <button
            type="button"
            className="btn btn-primary btn-lg w-full"
            disabled={!!blocker || !!pending || submitting || isApproving || (topUp > 0n && !isAllowanceLoaded)}
            onClick={submit}
          >
            {isApproving ? (
              <ApprovalProgress confirming={isConfirmingApproval} />
            ) : pending === "trade" || submitting ? (
              <span className="loading loading-spinner loading-sm" />
            ) : blocker ? (
              blocker
            ) : needsApproval ? (
              <>Approve &amp; buy {sideText}</>
            ) : quote?.offset?.kind === "close" ? (
              `Close your ${sideName(quote.offset.held)} position`
            ) : (
              <>
                Buy {sideText} · {amountText}
              </>
            )}
          </button>
        )}
      </ConnectGate>
    </div>
  );

  // Between the groups. On a full-height sheet (a phone under 680px tall, the modal's "adaptive" sheet): the room to
  // spare, shared out (up to 3rem each); none on a short phone, where the groups' own margins are all the gap there
  // is. On a taller phone the sheet is as tall as the form, with no room to share, so the gaps are a fixed 1.5rem.
  // The sheet then never scrolls and never sits half empty.
  const spacer = <div aria-hidden="true" className="max-h-12 min-h-0 flex-1 [@media(min-height:680px)]:min-h-6" />;

  const main = (
    <div className="flex flex-1 flex-col">
      <div className="rounded-xl border border-base-300 px-3 py-2">
        <div className="flex items-center justify-between gap-2 text-xs text-base-content/60">
          <span>{closing ? "Position to close" : "Amount"}</span>
          {data.walletUsdc !== undefined && <span className="tabular-nums">Balance {usd(data.walletUsdc)}</span>}
        </div>
        {closing ? (
          <div className="truncate text-3xl font-bold tabular-nums">{usd(closeNotional, 0)}</div>
        ) : (
          <>
            <div className="flex items-baseline gap-1">
              <span className="text-3xl font-bold text-base-content/50" aria-hidden="true">
                $
              </span>
              <LocaleNumberInput
                className="w-full min-w-0 border-none bg-transparent p-0 text-3xl font-bold tabular-nums outline-none"
                value={total}
                onValueChange={clampTo(totalCap, setTotal)}
                maxDecimals={2}
                aria-label="Amount in USDC"
              />
              {unit}
            </div>
            {/* The position and its leverage, always shown (10 USDC's to start) and following the amount as it is
                typed, on one line of fixed height so the form never shifts. */}
            <div className="mt-0.5 flex h-5 flex-nowrap items-center gap-x-2 overflow-hidden text-[11px] text-base-content/60">
              <span className="min-w-0 truncate tabular-nums" title={amount > 0n ? usd(amount, 0) : undefined}>
                ≈ {amount > 0n ? `$${formatCompactUsdc(amount)}` : "--"} position
              </span>
              <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-primary/40 bg-gradient-to-r from-primary/25 to-accent/15 px-2 font-semibold leading-4 text-primary">
                <BoltIcon className="size-3 shrink-0" aria-hidden="true" />
                <span className="font-mono font-bold">
                  {leverage !== undefined ? `${Math.round(leverage).toLocaleString("en-US")}x` : "--"}
                </span>
                leverage
                <InfoTip width="w-64">
                  Effective leverage: your position size (the notional your fixed and floating payments are worked out
                  on) divided by what you put in, how much notional each dollar carries.
                </InfoTip>
              </span>
            </div>
          </>
        )}
      </div>

      {/* One tap to a round size. */}
      {!closing && (
        <div className="mt-2 flex gap-2" role="group" aria-label="Quick amounts">
          {AMOUNT_CHIPS.map(chip => {
            const on = totalBudget === chip;
            // More than the book can fill now: it would only clamp to the cap, so it is off.
            const tooBig = totalCap > 0n && chip > totalCap;
            return (
              <button
                key={String(chip)}
                type="button"
                aria-pressed={on}
                disabled={tooBig}
                onClick={() => setTotal(formatUnits(chip, 6))}
                className={`min-h-8 flex-1 rounded-full border text-xs font-semibold tabular-nums transition-colors disabled:cursor-not-allowed disabled:opacity-40 [@media(max-height:640px)]:min-h-7 ${
                  on
                    ? "border-primary bg-primary/15 text-primary"
                    : "border-base-300 text-base-content/70 enabled:hover:border-primary/60 enabled:hover:text-base-content"
                }`}
              >
                {usd(chip, 0)}
              </button>
            );
          })}
        </div>
      )}

      {spacer}
      {/* The APR the cards lead with, for this size: the hook, so the largest figure here, with what it is right under
          it. Past a hairline, the two figures it comes from: the flat return over the time left, and the spread past
          the rate to beat, centred. Every figure is serif over a sans caption, as in the panel below, so the two read as
          one table; every line has a fixed height and truncates, so nothing wraps or shifts as the quote moves. Short
          screens take a smaller APR and tighter spacing, so the sheet still never scrolls. */}
      <div className="mt-3 text-center [@media(max-height:640px)]:mt-2">
        {/* The glow only on the dark theme: on the light one it reads as a smudge. */}
        <div
          className={`whitespace-nowrap font-[family-name:var(--font-instrument-serif)] text-[44px] font-bold leading-none tabular-nums [@media(max-height:640px)]:text-4xl ${gainColor(aprText)} ${
            aprText.startsWith("+")
              ? "[[data-theme=dark]_&]:[text-shadow:0_0_28px_color-mix(in_oklab,var(--color-success)_40%,transparent)]"
              : ""
          }`}
        >
          {aprText}
        </div>
        <div className="mt-1 flex h-4 items-center justify-center text-xs text-base-content/60 [@media(max-height:640px)]:mt-0.5">
          APR if the rate holds
          <InfoTip width="w-64" label="APR if the rate holds">
            What this order would make if the rate averaged where it is now until the series ends, as a share of what
            you put in, over a year. The rate moves, so the result can be higher, lower or a loss.
          </InfoTip>
        </div>
        <div className="mt-2.5 grid grid-cols-2 divide-x divide-base-content/10 border-t border-base-content/10 pt-2 tabular-nums [@media(max-height:640px)]:mt-2 [@media(max-height:640px)]:pt-1.5">
          <div className="min-w-0 px-3">
            <div className={figure}>
              <span className={gainColor(returnText)}>{returnText}</span>
              {holds && <span className="ml-2 text-base-content/60">{signedUsd(holds.result)}</span>}
            </div>
            <div className="truncate text-[11px] leading-4 text-base-content/60">
              Return in {formatDuration(data.expiry - data.now)}
            </div>
          </div>
          <div className="min-w-0 px-3">
            <div className={`${figure} ${gainColor(spreadText)}`}>{spreadText}</div>
            <div className="truncate text-[11px] leading-4 text-base-content/60">
              Spread vs {quote?.breakEven !== undefined ? `${formatRate(quote.breakEven, 2)} ` : ""}break-even
            </div>
          </div>
        </div>
      </div>

      {spacer}
      {/* The most it can make, beside the most it can lose: figures over captions, as above. */}
      <div className="mt-3 grid grid-cols-2 divide-x divide-base-content/10 rounded-xl border border-base-content/10 bg-base-content/[0.03] py-2.5 tabular-nums [@media(max-height:640px)]:py-2">
        <div className="min-w-0 px-3">
          <div className={figure}>{quote && filledNow ? usd(maxProfit) : "--"}</div>
          <div className="flex h-4 items-center text-[11px] text-base-content/60">
            Max profit
            <InfoTip width="w-64" align="left" label="Max profit">
              The most your position in this series can pay you, after this order&apos;s taker fee: its result if the
              rate settles at the far end of the settlement band. The extreme case, not the expected one.
            </InfoTip>
          </div>
        </div>
        <div className="min-w-0 px-3">
          <div className={`${figure} text-base-content/70`}>{maxLoss !== undefined ? usd(maxLoss) : "--"}</div>
          <div className="flex h-4 items-center text-[11px] text-base-content/60">
            Most you can lose
            <InfoTip width="w-64" align="right" label="Most you can lose">
              What this order ties up, its collateral plus the taker fee, at the worst fill the slippage allows. Your
              collateral comes back when the series settles, plus any gain or minus any loss.
            </InfoTip>
          </div>
        </div>
      </div>

      {/* The deposit, on a line held even before it shows (two on a phone, where it wraps; one on a short screen, where
          every line counts), so nothing shifts. */}
      <p className="mt-2 min-h-[1lh] text-[11px] text-base-content/60 max-lg:min-h-[2lh] [@media(max-height:640px)]:min-h-[1lh]">
        {fundingNote}
      </p>
      {notice && (
        <p role="status" className="mt-1 text-xs text-info">
          {notice}
        </p>
      )}
    </div>
  );

  return (
    // No card of its own: the modal is the card. The action sits in the modal's pinned footer when it has one, so it
    // never scrolls out of view.
    <div className="flex min-h-full flex-col">
      {main}
      {footer ? createPortal(action, footer) : <div className="mt-4">{action}</div>}
    </div>
  );
};
