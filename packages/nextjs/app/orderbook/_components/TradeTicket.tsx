import { ReactNode, useMemo, useRef, useState } from "react";
import { ApprovalProgress } from "./ApprovalProgress";
import { type TradeResult, TradeSuccess, offsetOf, tradeFromReceipt } from "./TradeSuccess";
import { bookSide, tradeAction, useBookWrite } from "./useBookWrite";
import { OrderBookData, ScheduledBook } from "./useOrderBook";
import { type Hex, decodeFunctionResult, encodeFunctionData, formatUnits, parseUnits } from "viem";
import { useAccount, usePublicClient } from "wagmi";
import { ArrowsUpDownIcon } from "@heroicons/react/24/outline";
import { ConnectGate } from "~~/components/ConnectGate";
import { InfoTip } from "~~/components/InfoTip";
import { LocaleNumberInput } from "~~/components/ui/LocaleNumberInput";
import { RATE_ORDER_BOOK_ABI } from "~~/contracts/rateOrderBookAbi";
import { celebrateSwapOpened } from "~~/services/fx/fx";
import { trackTx, useTicketBlocked } from "~~/utils/analytics";
import type { BookProfile } from "~~/utils/orderBooks";
import {
  CENT,
  MAX_FILLS,
  MAX_STALE_CLEAN,
  Side,
  WAD,
  YEAR,
  bookApproval,
  clampTo,
  crosses,
  formatBp,
  formatLocalTime,
  formatRate,
  formatSignedBp,
  formatSignedUsdc,
  formatUsdc,
  formatUsdcFee,
  largestNotionalWithin,
  marketLimitTick,
  restingHeadroom,
  selfTradeCancels,
  settlingRate,
  topUpFor,
} from "~~/utils/rateOrderBook";
import { notification } from "~~/utils/scaffold-eth";
import { useAllowanceGate } from "~~/utils/swapMarkets";

/** Market fills now within a slippage of the best price; limit fills what crosses and rests the rest. */
export type OrderType = "market" | "limit";
/** Which amount the trader types: the notional, or the margin the order may use (the notional is solved). */
type SizeMode = "notional" | "margin";

type Props = {
  data: ScheduledBook;
  side: Side;
  onSideChange: (side: Side) => void;
  rate: string;
  onRateChange: (rate: string) => void;
  orderType: OrderType;
  onOrderTypeChange: (orderType: OrderType) => void;
  /** A market order's max slippage in bp, as typed. */
  slippage: string;
  onSlippageChange: (slippage: string) => void;
  /**
   * Loads a size into the ticket from outside, a notional (e.g. to close a position) or a total to spend; `key`
   * changes per request.
   */
  preset?: { key: number; notional: bigint } | { key: number; margin: bigint };
  /**
   * Ended series whose payouts the order claims into the open series first, in its own transaction: `amount`
   * counts as the account's collateral, and the ticket opens on spending it all, as a market order only.
   */
  roll?: { expiries: number[]; amount: bigint };
  /** Runs once a trade's confirmation is closed (a ticket in a modal closes it). */
  onDone?: () => void;
};

const SIDE_LABEL = { [Side.PAY_FIXED]: "Pay fixed", [Side.RECEIVE_FIXED]: "Receive fixed" } as const;
/** The same sides in long/short terms: paying fixed gains if the rate rises. */
const SIDE_HINT = { [Side.PAY_FIXED]: "Long rate", [Side.RECEIVE_FIXED]: "Short rate" } as const;

const sideBlurb = (side: Side, profile: BookProfile) =>
  side === Side.PAY_FIXED
    ? `Pay a fixed rate and receive ${profile.rate} until the series ends. You profit if the rate averages above your fixed rate.`
    : `Receive a fixed rate and pay ${profile.rate} until the series ends. You profit if the rate averages below your fixed rate.`;

/** Optional order lifetimes; 0 rests until filled, cancelled or the series ends. */
const EXPIRY_OPTIONS = [
  { label: "Series end", seconds: 0 },
  { label: "15 min", seconds: 15 * 60 },
  { label: "1 h", seconds: 3600 },
  { label: "4 h", seconds: 4 * 3600 },
] as const;
/** The contract wants an expiry at least 15 min after the block the order lands in, not the one it was quoted in. */
const EXPIRY_SLACK = 120;
const ONE_USDC = 10n ** 6n;
/** How far past the best price a market order may fill, in bp of rate. */
export const DEFAULT_SLIPPAGE_BP = 10;

/**
 * Why the book takes no order now, whatever is typed: its series isn't open, trading has closed, the funding hour
 * isn't reported yet, or nothing rests to fill a market order on any of `marketSides`. Undefined when it takes one.
 */
export const bookBlocker = (data: OrderBookData, marketSides: Side[]) => {
  if (!data.series || data.series.openedAt === 0n) return "This series is not open yet";
  if (data.cutoff !== undefined && data.expiry !== undefined && data.now + data.cutoff >= data.expiry)
    return "Trading has closed for this series";
  if (data.awaitingHour !== undefined) return "Waiting for this hour's funding report";
  const empty = (s: Side) => (s === Side.PAY_FIXED ? data.fillableAsks : data.fillableBids).length === 0;
  if (marketSides.length > 0 && marketSides.every(empty))
    return marketSides.length > 1
      ? "No orders on the book"
      : marketSides[0] === Side.PAY_FIXED
        ? "No offers on the book"
        : "No bids on the book";
  return undefined;
};

/**
 * The order that closes the account's position in the open series: a market order for its size, with slippage
 * reaching the worst level it needs. Undefined without a position.
 */
export const closingOrder = (data: OrderBookData) => {
  const { account, index, math } = data;
  if (!account || index === undefined || !math || account.indexUnits === 0n) return undefined;
  const close = math.closingTrade(account.indexUnits, index, data.fillableAsks, data.fillableBids);
  const best = (close.side === Side.PAY_FIXED ? data.fillableAsks : data.fillableBids)[0];
  const reach =
    best && close.limitTick !== undefined ? (Math.abs(close.limitTick - best.tick) * Number(math.tickSize)) / 1e14 : 0;
  return {
    side: close.side,
    notional: close.notional,
    slippage: String(Math.max(DEFAULT_SLIPPAGE_BP, Math.ceil(reach * 10) / 10)),
  };
};

const parseUsdc = (value: string) => {
  try {
    return parseUnits(value || "0", 6);
  } catch {
    return 0n;
  }
};

/** How long the confirmation waits for the receipt of a write the transactor has already seen mined. */
const RECEIPT_TIMEOUT_MS = 20_000;

export const TradeTicket = ({
  data,
  side,
  onSideChange,
  rate,
  onRateChange,
  orderType,
  onOrderTypeChange,
  slippage,
  onSlippageChange,
  preset,
  roll,
  onDone,
}: Props) => {
  const { address } = useAccount();
  const client = usePublicClient({ chainId: data.chainId });
  const [notional, setNotional] = useState("1000000");
  // A roll opens on spending the whole payout.
  const [sizeMode, setSizeMode] = useState<SizeMode>(roll ? "margin" : "notional");
  const [marginInput, setMarginInput] = useState(roll ? formatUnits(roll.amount, 6) : "");
  const [postOnly, setPostOnly] = useState(false);
  // Applied while rendering when a new preset arrives, so the ticket shows it in the same pass.
  const [presetKey, setPresetKey] = useState(preset?.key);
  if (preset && preset.key !== presetKey) {
    setPresetKey(preset.key);
    if ("margin" in preset) {
      setSizeMode("margin");
      setMarginInput(formatUnits(preset.margin, 6));
    } else {
      setSizeMode("notional");
      setNotional(formatUnits(preset.notional, 6));
    }
  }
  const [expiresAfter, setExpiresAfter] = useState(0);
  const [trade, setTrade] = useState<TradeResult | null>(null);
  const txAnalytics = { product: "orderbook", market: data.profile.title };
  const { send, pending } = useBookWrite(data.book, data.chainId, data.refetch, txAnalytics);
  const { series, account: heldAccount, index, tickSize, math, profile } = data;
  // A roll's payouts land in the account before the trade, so the order is sized and margined with them, until the
  // roll is sent: from then the account read holds them, and the series are claimed.
  const [rollSent, setRollSent] = useState(false);
  const pendingRoll = rollSent ? undefined : roll;
  const rollAmount = pendingRoll?.amount ?? 0n;
  const account = useMemo(
    () =>
      heldAccount && rollAmount > 0n
        ? { ...heldAccount, collateral: heldAccount.collateral + rollAmount }
        : heldAccount,
    [heldAccount, rollAmount],
  );

  const tau = math ? math.tau(data.now, data.expiry) : 0n;
  const tradingClosed = data.cutoff !== undefined && data.now + data.cutoff >= data.expiry;
  const seriesOpen = !!series && series.openedAt !== 0n;
  // A lifetime that reaches the series end is the same as none.
  const lifetime = expiresAfter < data.expiry - data.now ? expiresAfter : 0;
  const goodTill = lifetime === 0 ? 0 : data.now + lifetime + EXPIRY_SLACK;

  // The resting side this order would trade against, best price first (the caller's own and expired orders left out).
  const orders = side === Side.PAY_FIXED ? data.fillableAsks : data.fillableBids;
  const typedRate = Number(rate);
  const limitTick = math && rate !== "" && Number.isFinite(typedRate) ? math.pctTick(typedRate) : undefined;
  // pctTick may land off the book's grid of ticks (0 to maxTick).
  const limitOutOfRange =
    limitTick !== undefined && data.maxTick !== undefined && (limitTick < 0 || limitTick > data.maxTick);
  const marketTick =
    tickSize && data.maxTick !== undefined
      ? marketLimitTick(side, orders, Number(slippage || "0"), tickSize, data.maxTick)
      : undefined;
  const orderTick = orderType === "market" ? marketTick : limitTick;

  // The whole effect of an order of `n`: what fills now (a market order's fills, or the part of a limit
  // order that crosses), what rests and the margin it adds, and the margin the order uses in all
  // (negative when it frees some): the change in what the account must hold, plus the fee. Against `book`, the
  // book as it is now unless given.
  const preview = useMemo(() => {
    if (!series || !account || index === undefined || !math || orderTick === undefined) return undefined;
    const { restingLossLo: restLo, restingLossHi: restHi } = account;
    const usedNow = math.marginUsed(account.fixedCash, account.indexUnits, series, index, restLo, restHi);
    const minOrder = data.minOrderNotional ?? 0n;
    return (n: bigint, book: { tick: number; remaining: bigint }[] = orders) => {
      const p = math.previewTake(side, book, n, orderTick, account, series, tau, index);
      const unfilled = n - p.filled;
      // A limit order's remainder rests unless it is below the minimum, or the walk ran out of fills
      // with orders still crossing it (the contract then drops it).
      const next = book[p.fills.length];
      const stillCrosses = p.fills.length >= MAX_FILLS && next !== undefined && crosses(side, next.tick, orderTick);
      const rest = orderType === "limit" && unfilled >= minOrder && !stillCrosses ? unfilled : 0n;
      const losses =
        rest === 0n ? { lo: 0n, hi: 0n } : math.orderLosses(side, rest, math.tickRate(orderTick), tau, index, series);
      const required = math.requiredCollateral(p.fixedCash, p.indexUnits, series, index);
      // What the account must hold after the fills, and once the remainder rests too: against a
      // position, a resting order that would reduce it adds little or nothing.
      const usedAfterFills = math.marginUsed(p.fixedCash, p.indexUnits, series, index, restLo, restHi);
      const usedAfter = math.marginUsed(
        p.fixedCash,
        p.indexUnits,
        series,
        index,
        restLo + losses.lo,
        restHi + losses.hi,
      );
      const lock = usedAfter - usedAfterFills;
      const cost = usedAfter - usedNow + p.fee;
      // A resting remainder also keeps room free over its margin: the book re-checks it at fill time and
      // cancels it if short. `needed` is the collateral the order asks for, that room included.
      const headroom =
        rest > 0n && data.bandHalfWidth !== undefined
          ? restingHeadroom(side, rest, math.tickRate(orderTick), series.bandCentre, data.bandHalfWidth, tau)
          : 0n;
      return { ...p, unfilled, rest, lock, required, usedNow, usedAfterFills, cost, headroom, needed: cost + headroom };
    };
  }, [
    series,
    account,
    index,
    math,
    orderTick,
    orderType,
    side,
    orders,
    tau,
    data.minOrderNotional,
    data.bandHalfWidth,
  ]);

  // The largest order the ticket takes: the liquidity within a market order's limit (up to the fills one take may
  // make), or the series' open-interest cap for a limit order.
  const sizeCap = useMemo(() => {
    if (orderType === "limit") return series?.maxOpenInterest ?? 0n;
    if (orderTick === undefined) return 0n;
    let cap = 0n;
    for (const o of orders.slice(0, MAX_FILLS)) {
      if (!crosses(side, o.tick, orderTick)) break;
      cap += o.remaining;
    }
    return cap;
  }, [orderType, series, orderTick, orders, side]);

  // Margin mode: the largest notional whose margin fits the typed amount, up to that cap.
  const marginBudget = parseUsdc(marginInput);
  const solvedNotional = useMemo(() => {
    if (sizeMode !== "margin" || marginBudget === 0n || !preview || orderTick === undefined || !series)
      return undefined;
    return largestNotionalWithin(n => preview(n).needed, marginBudget, sizeCap);
  }, [sizeMode, marginBudget, preview, orderTick, series, sizeCap]);
  const amount = sizeMode === "margin" ? (solvedNotional ?? 0n) : parseUsdc(notional);

  // Typing past the cap clamps to it, in either unit, as the swap markets' order widget does. A market order's cap waits
  // until every order is known: the first view holds just those near the best price, and a cap from it would cut a
  // size the full book can fill. A zero cap leaves the input alone.
  const clampSize = orderType === "market" && !data.ordersLoaded ? 0n : sizeCap;
  const collateralCap = useMemo(
    () => (preview && clampSize > 0n ? preview(clampSize).needed : 0n),
    [preview, clampSize],
  );
  // The order is as large as it can be, typed or dragged there; a notional typed well past it (a preset, say) is the
  // unfilled-amount note's to explain, not this one's.
  const atCap =
    clampSize > 0n &&
    (sizeMode === "notional" ? amount >= clampSize && amount < clampSize + ONE_USDC : amount + ONE_USDC > clampSize);

  const quote = useMemo(() => {
    if (!preview || !series || !account || index === undefined || !math || orderTick === undefined || amount === 0n)
      return undefined;
    const p = preview(amount);
    const range = math.payoutRange(p.fixedCash, p.indexUnits, series, index);
    // The open position before this order, for the before → after rows.
    const marginBefore = math.requiredCollateral(account.fixedCash, account.indexUnits, series, index);
    const rangeBefore = math.payoutRange(account.fixedCash, account.indexUnits, series, index);
    const free = account.collateral - p.usedNow - p.cost;
    // Break-even: the fills' average with the fee as a rate, and a resting remainder at its own rate.
    const feeRate = p.filled > 0n && tau > 0n ? (p.fee * WAD * YEAR) / (p.filled * tau) : 0n;
    const filledAt = side === Side.PAY_FIXED ? p.avgRate + feeRate : p.avgRate - feeRate;
    const restRate = math.tickRate(orderTick);
    const breakEven =
      p.filled + p.rest === 0n ? undefined : (p.filled * filledAt + p.rest * restRate) / (p.filled + p.rest);
    // Closes the position: what's left is within 10 ppm of it (index drift between blocks leaves dust), as
    // TradeSuccess.offsetOf judges it.
    const abs = (x: bigint) => (x < 0n ? -x : x);
    const closes =
      p.rest === 0n &&
      account.indexUnits !== 0n &&
      p.filled > 0n &&
      (p.indexUnits === 0n ||
        (p.indexUnits > 0n === account.indexUnits > 0n && abs(p.indexUnits) * 100_000n <= abs(account.indexUnits)));
    // Once flat, the payout no longer depends on the rate. What the account then claims is exact: its collateral
    // (every fee, this one too, already taken out of it) plus the closed position's value.
    const claimAfterClose = account.collateral - p.fee + range.worst;
    // Own orders on the other side that this order reaches: the contract cancels them instead of trading.
    const selfCancels =
      orderType === "limit" && postOnly ? [] : selfTradeCancels(side, orders, data.myOrders, amount, orderTick);
    // What the fills do to the position held, for the analytics action; an order that rests is a new order.
    const offset =
      p.rest === 0n ? offsetOf(account.indexUnits, p.indexUnits, units => math.notionalOf(units, index)) : undefined;
    return { ...p, range, marginBefore, rangeBefore, free, breakEven, closes, claimAfterClose, selfCancels, offset };
  }, [preview, series, account, index, math, orderTick, amount, side, tau, orderType, postOnly, orders, data.myOrders]);

  const belowMinimum = data.minOrderNotional !== undefined && amount < data.minOrderNotional;
  // A post-only order may not trade on arrival; the contract counts every resting order, expired ones too.
  // Expired orders this order would reach: cleaned in the same transaction, so they neither use up a
  // take's visits nor block a post-only order.
  const makerSide = side === Side.PAY_FIXED ? Side.RECEIVE_FIXED : Side.PAY_FIXED;
  const staleIds =
    orderTick === undefined
      ? []
      : data.expiredOrders
          .filter(o => o.side === makerSide && crosses(side, o.tick, orderTick))
          .slice(0, MAX_STALE_CLEAN)
          .map(o => o.id);
  // What a post-only order would cross once those are gone: live orders, the caller's own included.
  const liveOpposite = [
    ...orders,
    ...data.myOrders.filter(o => o.side === makerSide && (o.goodTill === 0n || BigInt(data.now) <= o.goodTill)),
  ];
  const limitCrosses = limitTick !== undefined && liveOpposite.some(o => crosses(side, o.tick, limitTick));
  const tradeCost = quote?.needed;
  // What the account is short for the order as quoted, and for the worst it accepts: everything that fills now filling
  // at its limit, as a market order the book moves under (or a limit order's crossing part) can, within the limit.
  const shortOf = (p: { usedNow: bigint; cost: bigint; headroom: bigint } | undefined) => {
    if (!p || !account) return 0n;
    const free = account.collateral - p.usedNow - p.cost;
    return free < p.headroom ? p.headroom - free : 0n;
  };
  const shortfall = shortOf(quote);
  // What of a roll's payout the order leaves unspent, at a smaller size or where the book caps it (noted from a
  // cent): it stays as collateral.
  const rollRemainder = tradeCost === undefined ? 0n : rollAmount - (tradeCost > 0n ? tradeCost : 0n);
  const worst = useMemo(
    () =>
      preview && quote && orderTick !== undefined && quote.filled > 0n
        ? preview(amount, [{ tick: orderTick, remaining: quote.filled }])
        : quote,
    [preview, quote, orderTick, amount],
  );

  // Short on collateral for that worst case: deposit the gap in the same transaction, its drift measured from the
  // order's price.
  const topUp = topUpFor({
    shortfall: shortOf(worst),
    positionNotional: worst && math && index !== undefined ? math.notionalOf(worst.indexUnits, index) : 0n,
    fixedRate: math && orderTick !== undefined ? math.tickRate(orderTick) : undefined,
    floatingRate: data.currentRate,
    funding: profile.kind === "funding",
    room: data.depositRoom,
  });
  const walletCovers = (data.walletUsdc ?? 0n) >= topUp;
  const { isAllowanceLoaded, requiresApproval, approveMax, isApproving, isConfirmingApproval } = useAllowanceGate(
    data.collateralToken,
    address,
    data.book,
    data.chainId,
    topUp > 0n ? topUp : undefined,
    txAnalytics,
    bookApproval(topUp),
  );

  const closing = !!quote?.closes;
  const hasPosition = (account?.indexUnits ?? 0n) !== 0n;
  const filledNow = !!quote && quote.filled > 0n;
  // How far the rate now sits past the break-even, on the side the order gains from (as the predict ticket shows it),
  // measured off the rate settlement can pay: past the band, the current rate overstates it.
  const settling =
    data.currentRate !== undefined && math && series && index !== undefined
      ? settlingRate(math, series, index, data.currentRate, tau)
      : undefined;
  const spread =
    quote?.breakEven === undefined || settling === undefined
      ? undefined
      : side === Side.PAY_FIXED
        ? settling - quote.breakEven
        : quote.breakEven - settling;
  // The spread in USDC: what the whole order makes or loses by the series end if the rate holds.
  const spreadUsdc =
    spread === undefined || !quote ? undefined : (spread * (quote.filled + quote.rest) * tau) / (WAD * YEAR);

  // Re-expresses the same order in the other unit rather than clearing it.
  const switchSizeMode = () => {
    if (sizeMode === "notional") {
      setMarginInput(tradeCost !== undefined && tradeCost > 0n ? formatUnits(tradeCost, 6) : "");
      setSizeMode("margin");
    } else {
      if (amount > 0n) setNotional(formatUnits(amount, 6));
      setSizeMode("notional");
    }
  };

  let blocker: string | null = bookBlocker(data, orderType === "market" ? [side] : []) ?? null;
  if (blocker === null) {
    if (orderType === "limit" && limitTick === undefined) blocker = "Enter a rate";
    else if (orderType === "limit" && limitOutOfRange && math && data.maxTick !== undefined)
      blocker = `Rates on this book run from ${formatRate(math.tickRate(0))} to ${formatRate(math.tickRate(data.maxTick))}`;
    else if (sizeMode === "notional" && amount === 0n) blocker = "Enter a notional";
    else if (sizeMode === "margin" && marginBudget === 0n) blocker = "Enter a total";
    else if (belowMinimum || amount === 0n)
      blocker = `${sizeMode === "margin" ? "Minimum notional" : "Minimum"} is ${formatUsdc(data.minOrderNotional ?? 0n, 0)} USDC`;
    else if (orderType === "limit" && postOnly && limitCrosses) blocker = "Would fill now: untick Post only";
    else if (orderType === "market" && quote?.filled === 0n) blocker = "Nothing fills within your slippage";
    else if (topUp > 0n && !walletCovers) blocker = "Insufficient USDC balance";
    else if (topUp > 0n && data.depositRoom !== undefined && topUp > data.depositRoom)
      blocker = `Needs a ${formatUsdc(topUp)} USDC deposit; the deposit cap has ${formatUsdc(data.depositRoom)} left`;
  }

  // For Ticket Blocked: the blockers above that the book causes whatever is typed, once its orders have loaded,
  // and only for a connected wallet, so it counts visitors ready to trade.
  const blockReason = !seriesOpen
    ? undefined
    : tradingClosed
      ? "trading_closed"
      : data.awaitingHour !== undefined
        ? "awaiting_report"
        : orderType === "market" && orders.length === 0 && data.ordersLoaded
          ? "no_liquidity"
          : undefined;
  useTicketBlocked(address ? blockReason : undefined, {
    ...txAnalytics,
    side: bookSide(side),
    order_type: orderType,
  });

  /**
   * What the take fills against the book as it is now, by running the same calls read-only with no minimum.
   * The preview counts every live opposing order, but at fill time the contract cancels a maker it finds
   * underfunded instead of filling it; a minFilled taken from the preview could then never be met. Undefined
   * when the simulation itself can't run, so the preview's figure stands.
   */
  const executableFill = async (before: Hex[], take: (minFilled: bigint) => Hex) => {
    if (!client || !address || !data.book) return undefined;
    try {
      const { result } = await client.simulateContract({
        address: data.book,
        abi: RATE_ORDER_BOOK_ABI,
        functionName: "multicall",
        args: [[...before, take(0n)]],
        account: address,
      });
      const results = result as readonly Hex[];
      return decodeFunctionResult({
        abi: RATE_ORDER_BOOK_ABI,
        functionName: "take",
        data: results[results.length - 1],
      });
    } catch {
      return undefined;
    }
  };

  // One submission at a time, from the click to the receipt: `pending` only covers the send, so a second click during
  // the pre-trade simulation would start a second trade. The ref is the guard (state lags a click by a render).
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

  const placeTrade = async () => {
    if (orderTick === undefined) return;
    const exp = BigInt(data.expiry);
    if (topUp > 0n && requiresApproval) {
      await approveMax();
      return;
    }
    // Roll the ended series in, clean the expired orders in the way and top up first, in the same transaction as
    // the trade.
    const before: Hex[] = (pendingRoll?.expiries ?? []).map(e =>
      encodeFunctionData({ abi: RATE_ORDER_BOOK_ABI, functionName: "claimInto", args: [BigInt(e), exp] }),
    );
    if (staleIds.length > 0)
      before.push(encodeFunctionData({ abi: RATE_ORDER_BOOK_ABI, functionName: "cleanExpired", args: [staleIds] }));
    if (topUp > 0n)
      before.push(encodeFunctionData({ abi: RATE_ORDER_BOOK_ABI, functionName: "deposit", args: [exp, topUp] }));
    const takeArgs = (minFilled: bigint) => [exp, side, orderTick, amount, minFilled, BigInt(MAX_FILLS)] as const;
    const placeArgs = [exp, side, orderTick, amount, postOnly, BigInt(goodTill)] as const;
    const tx = {
      action: tradeAction(quote?.offset, orderType === "market" ? "book_take" : "book_place"),
      side: bookSide(side),
    };

    let trade: Hex;
    let minFilled = 0n;
    if (orderType === "market") {
      const take = (min: bigint) =>
        encodeFunctionData({ abi: RATE_ORDER_BOOK_ABI, functionName: "take", args: takeArgs(min) });
      // Fills at least what the book gives now, or reverts: one that moves before the transaction lands can't
      // leave a smaller position. Never more than the preview showed.
      const executable = await executableFill(before, take);
      if (executable === 0n) {
        trackTx("Failed", { ...txAnalytics, ...tx }, { reason: "precheck" });
        notification.error(
          "Nothing fills right now: the orders at these rates can't be filled. Refresh and try again.",
        );
        return;
      }
      minFilled = quote?.filled ?? 0n;
      if (executable !== undefined && executable < minFilled) minFilled = executable;
      trade = take(minFilled);
    } else {
      trade = encodeFunctionData({ abi: RATE_ORDER_BOOK_ABI, functionName: "place", args: placeArgs });
    }

    // A failure has already been reported by the transaction toasts.
    const hash = await (
      before.length === 0
        ? orderType === "market"
          ? send("trade", "take", takeArgs(minFilled), tx)
          : send("trade", "place", placeArgs, tx)
        : send("trade", "multicall", [[...before, trade]], tx)
    ).catch(() => undefined);
    if (hash && pendingRoll) setRollSent(true);
    if (!hash || !client || !math || !address) return;

    // The confirmation reads what filled and what rests from the receipt, not the quote.
    // Waited for, not read once: the read can land on a node a block behind the one that confirmed the write.
    const receipt = await client
      .waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS })
      .catch(() => undefined);
    const result = receipt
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
    if (!result) return;
    if (result.filled > 0n)
      celebrateSwapOpened({ notionalAmount: result.filled, tokenDecimals: 6, tokenSymbol: "USDC", rateType: side });
    setTrade({
      ...result,
      marketTitle: profile.title,
      side,
      deposited: topUp,
      collateral: quote && quote.needed > 0n ? quote.needed : 0n,
      expiry: data.expiry,
      txHash: hash,
      chainId: data.chainId,
    });
  };

  const sideLabel = SIDE_LABEL[side];
  const tradeLabel = closing
    ? `Close position at ${formatRate(quote.avgRate)}`
    : orderType === "limit"
      ? `Place ${sideLabel.toLowerCase()} at ${rate || "—"}%`
      : filledNow
        ? `${sideLabel} at ${formatRate(quote.avgRate)}`
        : sideLabel;
  // The trade itself, as the swap markets' button reads; the deposit it takes is noted under the size instead.
  const actionLabel = topUp > 0n && requiresApproval ? "Approve USDC" : tradeLabel;
  // What the deposit holds beyond the order's need as quoted: the cover for filling at the limit, the drift buffer and
  // the rounding to the cent.
  const topUpBuffer = topUp > shortfall ? topUp - shortfall : 0n;
  const fieldLabel = "label-text tabular-nums text-[11px] uppercase tracking-wider text-base-content/60";

  return (
    // `overflow-visible!` outranks the theme's card clipping, which would cut off the rows' tooltips.
    <div className="card bg-base-200 border border-base-content/10 overflow-visible!">
      <div className="card-body p-5 gap-4">
        {!roll && (
          <div role="tablist" className="tabs tabs-boxed w-full">
            {(["market", "limit"] as const).map(t => (
              <button
                key={t}
                type="button"
                role="tab"
                className={`tab flex-1 justify-center ${orderType === t ? "tab-active" : ""}`}
                aria-selected={orderType === t}
                onClick={() => onOrderTypeChange(t)}
              >
                {t === "market" ? "Market" : "Limit"}
              </button>
            ))}
          </div>
        )}

        <div className="join w-full">
          {/* Pay fixed is long the rate (green), receive fixed short (red), matching the book's sides. */}
          {[Side.PAY_FIXED, Side.RECEIVE_FIXED].map(s => (
            <button
              key={s}
              type="button"
              className={`btn btn-sm join-item h-auto flex-1 flex-col gap-0 py-1 leading-tight max-lg:min-h-11! ${
                side !== s ? "btn-outline" : s === Side.PAY_FIXED ? "btn-success" : "btn-error"
              }`}
              onClick={() => onSideChange(s)}
            >
              {SIDE_LABEL[s]}
              <span className="text-[11px] font-normal opacity-80">{SIDE_HINT[s]}</span>
            </button>
          ))}
        </div>
        <p className="text-sm text-base-content/70 m-0">{sideBlurb(side, profile)}</p>

        {orderType === "limit" && (
          <label className="form-control w-full">
            <span className={`${fieldLabel} mb-1`}>Fixed rate (%)</span>
            <LocaleNumberInput
              className="input input-bordered w-full tabular-nums"
              value={rate}
              onValueChange={onRateChange}
              maxDecimals={3}
              allowNegative={(math?.minRate ?? 0n) < 0n}
            />
          </label>
        )}

        <div className="form-control w-full">
          {/* The other unit sits on the label row, so switching just swaps which one is typed. */}
          <div className="mb-1 flex items-baseline justify-between gap-2">
            <span className={`${fieldLabel} inline-flex items-center gap-1`}>
              {sizeMode === "notional" ? (
                "Notional (USDC)"
              ) : (
                <>
                  Total required (USDC)
                  <InfoTip width="w-64">
                    The collateral this order ties up plus its fee: what fills now adds its margin and the fee, and what
                    rests needs its margin plus room to still fill if the rate moves first. The notional is the largest
                    that fits, in whole USDC.
                  </InfoTip>
                </>
              )}
            </span>
            <span className="text-xs text-base-content/60 tabular-nums">
              {sizeMode === "notional"
                ? tradeCost === undefined
                  ? null
                  : tradeCost < 0n
                    ? `Frees ~${formatUsdc(-tradeCost)} collateral`
                    : `~${formatUsdc(tradeCost)} total required`
                : amount > 0n
                  ? `~${formatUsdc(amount, 0)} notional`
                  : null}
            </span>
          </div>
          <div className="flex gap-2">
            <LocaleNumberInput
              className="input input-bordered w-full tabular-nums"
              value={sizeMode === "notional" ? notional : marginInput}
              onValueChange={
                sizeMode === "notional" ? clampTo(clampSize, setNotional) : clampTo(collateralCap, setMarginInput)
              }
              maxDecimals={6}
            />
            {/* No `btn` class, as on OrderWidget's ⇅: the aurora theme's !important button styles would flatten it. */}
            <button
              type="button"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-base-300 bg-base-100 text-base-content transition-colors hover:border-primary hover:text-primary"
              onClick={switchSizeMode}
              title={sizeMode === "notional" ? "Switch to entering a total" : "Switch to entering a notional"}
              aria-label={sizeMode === "notional" ? "Switch to entering a total" : "Switch to entering a notional"}
            >
              <ArrowsUpDownIcon className="h-4 w-4" strokeWidth={2} />
            </button>
          </div>
          {atCap && (
            <p className="m-0 mt-1 text-xs text-base-content/60">
              {orderType === "market"
                ? "Capped at available liquidity within your slippage"
                : "Capped at the largest order this series takes"}
            </p>
          )}
          {rollAmount > 0n && (
            <p className="m-0 mt-1 text-xs text-base-content/60">
              {formatUsdc(rollAmount)} USDC from your ended series, moved in with this trade
              {rollRemainder >= CENT &&
                `. The remaining ${formatUsdc(rollRemainder)} USDC will be deposited into the series and can be used to place a trade or withdrawn.`}
            </p>
          )}
          {topUp > 0n && (
            <p className="m-0 mt-1 text-xs text-base-content/60">
              {formatUsdc(topUp)} USDC deposited from your wallet
              {topUpBuffer > 0n && `, incl. ${formatUsdc(topUpBuffer)} slippage buffer (returned at settlement)`}
            </p>
          )}
        </div>

        {orderType === "market" ? (
          <label className="form-control w-full">
            <div className="mb-1 flex items-baseline justify-between gap-2">
              <span className={`${fieldLabel} inline-flex items-center gap-1`}>
                Max slippage (bp)
                <InfoTip width="w-64">
                  How far past the best {side === Side.PAY_FIXED ? "offer" : "bid"} this order may fill. Anything the
                  book can&apos;t fill within it is left unfilled.
                </InfoTip>
              </span>
              {marketTick !== undefined && math && (
                <span className="text-xs text-base-content/60 tabular-nums">
                  {side === Side.PAY_FIXED ? "Pays at most" : "Receives at least"}{" "}
                  {formatRate(math.tickRate(marketTick))}
                </span>
              )}
            </div>
            <LocaleNumberInput
              className="input input-bordered w-full tabular-nums"
              value={slippage}
              onValueChange={onSlippageChange}
              maxDecimals={1}
            />
          </label>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <label className="flex items-center gap-2 cursor-pointer text-sm">
              <input
                type="checkbox"
                className="checkbox checkbox-sm checkbox-primary"
                checked={postOnly}
                onChange={e => setPostOnly(e.target.checked)}
              />
              Post only
              <InfoTip width="w-64">
                Rests the whole order on the book without filling on arrival, so you only ever trade as the maker. If it
                would fill straight away, it isn&apos;t placed.
                {series && (
                  <>
                    {" "}
                    It never pays the {formatBp(series.takerFeeRate)} taker fee
                    {series.makerRebateRate > 0n && (
                      <>, and earns the {formatBp(series.makerRebateRate)} maker rebate as it fills</>
                    )}
                    .
                  </>
                )}
              </InfoTip>
            </label>
            <label className="flex items-center gap-2">
              <span className={fieldLabel}>Expires</span>
              <select
                className="select select-sm select-bordered w-auto max-lg:min-h-9!"
                value={lifetime}
                onChange={e => setExpiresAfter(Number(e.target.value))}
              >
                {EXPIRY_OPTIONS.map(o => (
                  <option
                    key={o.seconds}
                    value={o.seconds}
                    disabled={o.seconds !== 0 && o.seconds >= data.expiry - data.now}
                  >
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}

        {quote && (
          <div className="rounded-lg border border-base-content/10 p-3 tabular-nums text-sm space-y-1.5">
            {orderType === "market" ? (
              <>
                <Row label="Fills">
                  {formatUsdc(quote.filled, 0)} <Unit>of {formatUsdc(amount, 0)}</Unit>
                </Row>
                <Row label={side === Side.PAY_FIXED ? "Pay fixed (avg.)" : "Receive fixed (avg.)"} emphasis>
                  {filledNow ? formatRate(quote.avgRate) : "—"}
                </Row>
              </>
            ) : (
              <>
                {filledNow && (
                  <Row label="Fills now">
                    {formatUsdc(quote.filled, 0)} <Unit>at</Unit> {formatRate(quote.avgRate)} <Unit>avg.</Unit>
                  </Row>
                )}
                {quote.rest > 0n && (
                  <Row label="Rests on the book" emphasis>
                    {formatUsdc(quote.rest, 0)} <Unit>at</Unit> {rate}%
                  </Row>
                )}
                {quote.unfilled > quote.rest && (
                  <Row label="Not placed">
                    {formatUsdc(quote.unfilled - quote.rest, 0)} <Unit>USDC</Unit>
                  </Row>
                )}
              </>
            )}
            {!closing && data.currentRate !== undefined && (
              <Row
                label={`${side === Side.PAY_FIXED ? "Receive" : "Pay"} ${profile.kind === "funding" ? "funding" : "floating"}`}
              >
                {formatRate(data.currentRate)} <Unit>now</Unit>
              </Row>
            )}
            {quote.selfCancels.length > 0 && (
              <Row
                label={
                  <span className="inline-flex items-center gap-1">
                    Cancels your {quote.selfCancels.length === 1 ? "order" : "orders"}
                    <InfoTip width="w-64">
                      Your own resting {quote.selfCancels.length === 1 ? "order" : "orders"} on the other side that this
                      order reaches. You can&apos;t trade with yourself, so the book cancels{" "}
                      {quote.selfCancels.length === 1 ? "it" : "them"} instead and releases the collateral{" "}
                      {quote.selfCancels.length === 1 ? "it locks" : "they lock"}.
                    </InfoTip>
                  </span>
                }
              >
                {quote.selfCancels.length === 1 && math ? (
                  <>
                    {formatUsdc(quote.selfCancels[0].remaining, 0)} <Unit>at</Unit>{" "}
                    {formatRate(math.tickRate(quote.selfCancels[0].tick))}
                  </>
                ) : (
                  <>
                    {quote.selfCancels.length} <Unit>orders,</Unit>{" "}
                    {formatUsdc(
                      quote.selfCancels.reduce((sum, o) => sum + o.remaining, 0n),
                      0,
                    )}{" "}
                    <Unit>USDC</Unit>
                  </>
                )}
              </Row>
            )}
            {filledNow && series && (
              <Row
                label={
                  <span className="inline-flex items-center gap-1">
                    Fee
                    <InfoTip width="w-64">
                      The taker fee on what fills now: {formatBp(series.takerFeeRate)} a year on its notional until the
                      series ends, the same terms as the fixed rate, so it comes straight off your spread.
                    </InfoTip>
                  </span>
                }
              >
                {formatUsdcFee(quote.fee)} <Unit>USDC ({formatBp(series.takerFeeRate)})</Unit>
              </Row>
            )}
            {quote.rest > 0n && series && series.makerRebateRate > 0n && (
              <Row
                label={
                  <span className="inline-flex items-center gap-1">
                    Maker rebate
                    <InfoTip width="w-64">
                      Paid into your collateral as the resting part fills: {formatBp(series.makerRebateRate)} a year on
                      what fills, until the series ends. The later it fills, the less it pays.
                    </InfoTip>
                  </span>
                }
              >
                <Unit>up to</Unit> {formatUsdcFee((quote.rest * series.makerRebateRate * tau) / (WAD * YEAR))}{" "}
                <Unit>USDC ({formatBp(series.makerRebateRate)})</Unit>
              </Row>
            )}
            {!closing && spread !== undefined && (
              <Row
                label={
                  <span className="inline-flex items-center gap-1">
                    {filledNow ? "Spread after fee" : "Current spread"}
                    <InfoTip width="w-64">
                      How far {profile.rate} sits past this order&apos;s average fixed rate now, on the side it gains
                      from, the fee on what fills now included. Positive means it gains while the rate stays where it
                      is. A rate past the settlement band counts only up to the band&apos;s edge, as settlement pays it.
                      In brackets, what that comes to by the series end once the whole order has filled.
                    </InfoTip>
                  </span>
                }
              >
                <span className={spread > 0n ? "text-success" : ""}>{formatSignedBp(spread)}</span>
                {spreadUsdc !== undefined && (
                  <>
                    {" "}
                    <Unit>(≈ {formatSignedUsdc(spreadUsdc)} USDC)</Unit>
                  </>
                )}
              </Row>
            )}
            {filledNow &&
              (hasPosition ? (
                // With a position open, each figure as it is now → after the fills.
                <>
                  <Row label="Margin">
                    <Change from={formatUsdc(quote.marginBefore)} to={formatUsdc(quote.required)} /> <Unit>USDC</Unit>
                  </Row>
                  {quote.closes ? (
                    <>
                      <CloseResultRow result={quote.range.worst} fee={quote.fee} />
                      <ClaimAfterCloseRow amount={quote.claimAfterClose} />
                    </>
                  ) : (
                    <>
                      <Row
                        label={
                          <span className="inline-flex items-center gap-1">
                            Max loss
                            <InfoTip width="w-64">
                              Your result at settlement for your whole position in this series, now and after this
                              order&apos;s fills (net of its fee), at the worse and better ends of the settlement band.
                              Collateral always covers the max loss.
                            </InfoTip>
                          </span>
                        }
                      >
                        <Change
                          from={formatSignedUsdc(quote.rangeBefore.worst)}
                          to={formatSignedUsdc(quote.range.worst - quote.fee)}
                        />{" "}
                        <Unit>USDC</Unit>
                      </Row>
                      <Row label="Max win">
                        <Change
                          from={formatSignedUsdc(quote.rangeBefore.best)}
                          to={formatSignedUsdc(quote.range.best - quote.fee)}
                        />{" "}
                        <Unit>USDC</Unit>
                      </Row>
                    </>
                  )}
                </>
              ) : (
                <>
                  {(() => {
                    // Positive: the fills tie up more collateral. Negative: they free some back to you.
                    const change = quote.usedAfterFills - quote.usedNow;
                    return (
                      <Row label={change < 0n ? "Margin returned" : "Margin required"}>
                        {formatUsdc(change < 0n ? -change : change)} <Unit>USDC</Unit>
                      </Row>
                    );
                  })()}
                  <Row
                    label={
                      <span className="inline-flex items-center gap-1">
                        Max loss / max win
                        <InfoTip width="w-64">
                          Your result at settlement for your whole position in this series after this order&apos;s
                          fills, net of its fee, at the two ends of the settlement band. Collateral always covers the
                          max loss.
                        </InfoTip>
                      </span>
                    }
                  >
                    {/* The fee comes out of collateral, not the position's payoff, so it is taken off both ends. */}
                    {formatSignedUsdc(quote.range.worst - quote.fee)} / {formatSignedUsdc(quote.range.best - quote.fee)}{" "}
                    <Unit>USDC</Unit>
                  </Row>
                </>
              ))}
            {quote.rest > 0n && (
              <>
                <Row
                  label={
                    <span className="inline-flex items-center gap-1">
                      Collateral needed
                      <InfoTip width="w-64">
                        {formatUsdc(quote.lock)} USDC covers the most this order could lose if it all filled now
                        {quote.headroom > 0n && (
                          <>
                            , and {formatUsdc(quote.headroom)} USDC lets it still fill if the rate moves before it does
                            (the book re-checks your collateral then, and cancels the order if it falls short)
                          </>
                        )}
                        . An order that would reduce your position needs little or nothing, and a bid and an offer
                        together are margined for the larger of the two.
                      </InfoTip>
                    </span>
                  }
                >
                  {formatUsdc(quote.lock + quote.headroom)} <Unit>USDC</Unit>
                </Row>
                <Row label="Rests until">
                  {goodTill === 0
                    ? "Filled, cancelled or series end"
                    : `Filled, cancelled or ${formatLocalTime(goodTill)}`}
                </Row>
              </>
            )}
          </div>
        )}

        <ConnectGate className="btn btn-primary w-full max-lg:min-h-11!">
          {() => (
            <button
              type="button"
              className="btn btn-primary w-full max-lg:min-h-11!"
              disabled={!!blocker || !!pending || submitting || isApproving || (topUp > 0n && !isAllowanceLoaded)}
              onClick={submit}
            >
              {isApproving ? (
                <ApprovalProgress confirming={isConfirmingApproval} />
              ) : pending === "trade" || submitting ? (
                <span className="loading loading-spinner loading-sm" />
              ) : (
                (blocker ?? actionLabel)
              )}
            </button>
          )}
        </ConnectGate>
      </div>
      <TradeSuccess
        trade={trade}
        names="book"
        onClose={() => {
          setTrade(null);
          onDone?.();
        }}
      />
    </div>
  );
};

/** A preview row: muted regular label, value in the main colour at medium weight (semibold for the key figures). */
const Row = ({ label, emphasis, children }: { label: ReactNode; emphasis?: boolean; children: ReactNode }) => (
  <div className="flex items-baseline justify-between gap-4">
    <span className="text-base-content/60">{label}</span>
    <span className={`text-right text-base-content ${emphasis ? "font-semibold" : "font-medium"}`}>{children}</span>
  </div>
);

/** A figure as it is now and after the trade: the current value muted, the new one in the main colour. */
const Change = ({ from, to }: { from: ReactNode; to: ReactNode }) => (
  <>
    <span className="font-normal text-base-content/60">{from}</span>
    <span className="font-normal text-base-content/60" aria-label="to">
      {" "}
      →{" "}
    </span>
    {to}
  </>
);

/** What a closing trade leaves to claim, which no longer depends on the rate. */
/** What a close locks in: the flat position's result before fees, and after this order's fee. */
const CloseResultRow = ({ result, fee }: { result: bigint; fee: bigint }) => (
  <Row
    label={
      <span className="inline-flex items-center gap-1">
        Result
        <InfoTip width="w-64">
          What your position in this series makes or loses once it settles, fixed now that it is closed: its fixed and
          floating payments netted, before fees. In brackets, after this order&apos;s fee; fees on your earlier trades
          in this series come out of your collateral as well.
        </InfoTip>
      </span>
    }
    emphasis
  >
    <span className={result > 0n ? "text-success" : undefined}>{formatSignedUsdc(result)}</span>{" "}
    <Unit>USDC ({formatSignedUsdc(result - fee)} after this fee)</Unit>
  </Row>
);

const ClaimAfterCloseRow = ({ amount }: { amount: bigint }) => (
  <Row
    label={
      <span className="inline-flex items-center gap-1">
        You&apos;ll claim
        <InfoTip width="w-64">
          What you claim for this series once it settles: your collateral plus the closed position&apos;s result, with
          every fee you paid in the series already taken out. It no longer depends on the rate.
        </InfoTip>
      </span>
    }
    emphasis
  >
    {formatUsdc(amount > 0n ? amount : 0n)} <Unit>USDC</Unit>
  </Row>
);

/** Units and connecting words beside a value: muted and regular weight, so the number stands out. */
const Unit = ({ children }: { children: ReactNode }) => (
  <span className="font-normal text-base-content/60">{children}</span>
);
