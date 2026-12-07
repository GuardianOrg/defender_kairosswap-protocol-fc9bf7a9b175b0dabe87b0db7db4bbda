"use client";

import Link from "next/link";
import { type TransactionReceipt, parseEventLogs } from "viem";
import { BottomSheet } from "~~/components/ui/BottomSheet";
import { SuccessCheck } from "~~/components/ui/SuccessCheck";
import { useHeldWhileClosing } from "~~/components/ui/useHeldWhileClosing";
import { RATE_ORDER_BOOK_ABI } from "~~/contracts/rateOrderBookAbi";
import { marketClickAttrs } from "~~/utils/analytics";
import {
  type Account,
  type BookMath,
  Side,
  WAD,
  YEAR,
  formatLocal,
  formatLocalTime,
  formatRate,
  formatUsdc,
  formatUsdcFee,
  payoff,
} from "~~/utils/rateOrderBook";
import { getBlockExplorerTxLink } from "~~/utils/scaffold-eth";

const abs = (x: bigint) => (x < 0n ? -x : x);

/** What an order does to a position already held in the series: pay fixed holds index units above zero. */
export type Offset = {
  kind: "reduce" | "close" | "flip";
  held: Side;
  heldNotional: bigint;
  /** The position left after the order: the held side's when reduced, the new side's when flipped. */
  afterNotional: bigint;
};

export const offsetOf = (before: bigint, after: bigint, notionalOf: (units: bigint) => bigint): Offset | undefined => {
  if (before === 0n) return undefined;
  const sameSide = after !== 0n && after > 0n === before > 0n;
  if (sameSide && abs(after) >= abs(before)) return undefined;
  // Within 10 ppm of flat counts as closed: an exact close sized at one block's index leaves that much dust at the
  // next. Anything more is a position still open, however round the order looked.
  const kind = abs(after) * 100_000n <= abs(before) ? "close" : sameSide ? "reduce" : "flip";
  return {
    kind,
    held: before > 0n ? Side.PAY_FIXED : Side.RECEIVE_FIXED,
    heldNotional: notionalOf(before),
    afterNotional: kind === "close" ? 0n : notionalOf(after),
  };
};

/** How a page names the two sides: the order book's own terms, or Predict's Up and Down. */
export type SideNames = "book" | "predict";
const SIDE_NAME: Record<SideNames, Record<Side, string>> = {
  book: { [Side.PAY_FIXED]: "pay-fixed", [Side.RECEIVE_FIXED]: "receive-fixed" },
  predict: { [Side.PAY_FIXED]: "Up", [Side.RECEIVE_FIXED]: "Down" },
};
const BADGE: Record<SideNames, Record<Side, string>> = {
  book: { [Side.PAY_FIXED]: "Pay fixed", [Side.RECEIVE_FIXED]: "Receive fixed" },
  predict: SIDE_NAME.predict,
};

/** What a trade did, from its receipt: what filled, what rests, and what it did to the position held. */
export type TradeResult = {
  marketTitle: string;
  side: Side;
  /** Notional filled now, its average fixed rate before the fee, the rate it breaks even at, and the fee. */
  filled: bigint;
  avgRate: bigint;
  breakEven: bigint;
  fee: bigint;
  /** A remainder placed on the book as a resting order. */
  rested?: { notional: bigint; rate: bigint; goodTill: number };
  offset?: Offset;
  /** On a full close, what the account will claim once the series settles: collateral plus the flat position's value. */
  claim?: bigint;
  /** Collateral deposited from the wallet in the same transaction (0 when the series already held enough). */
  deposited: bigint;
  /** The collateral the order ties up (its fee, and a resting order's room to still fill, included), as quoted. */
  collateral: bigint;
  expiry: number;
  txHash: `0x${string}`;
  chainId: number;
};

/**
 * Reads what a trade did for `owner` from its receipt: its fills as taker (Filled) and any order it placed
 * (OrderPlaced). `account` is the series account before the trade, from which the position after is worked
 * out with the fills' own legs. Undefined when the receipt shows neither.
 */
export const tradeFromReceipt = ({
  receipt,
  owner,
  expiry,
  side,
  math,
  account,
  index,
  tau,
  deposited,
}: {
  receipt: TransactionReceipt;
  owner: string;
  expiry: number;
  side: Side;
  math: BookMath;
  account: Account | undefined;
  index: bigint | undefined;
  tau: bigint;
  /** What the same transaction deposited before the trade. */
  deposited: bigint;
}) => {
  const me = owner.toLowerCase();
  const exp = BigInt(expiry);
  const fills = parseEventLogs({ abi: RATE_ORDER_BOOK_ABI, eventName: "Filled", logs: receipt.logs }).filter(
    l => l.args.taker.toLowerCase() === me && l.args.expiry === exp,
  );
  const placed = parseEventLogs({ abi: RATE_ORDER_BOOK_ABI, eventName: "OrderPlaced", logs: receipt.logs }).find(
    l => l.args.owner.toLowerCase() === me && l.args.expiry === exp,
  );
  const filled = fills.reduce((sum, l) => sum + l.args.notional, 0n);
  if (filled === 0n && !placed) return undefined;
  const fee = fills.reduce((sum, l) => sum + l.args.fee, 0n);
  const avgRate =
    filled === 0n ? 0n : fills.reduce((sum, l) => sum + l.args.notional * math.tickRate(l.args.tick), 0n) / filled;
  const feeRate = filled > 0n && tau > 0n ? (fee * WAD * YEAR) / (filled * tau) : 0n;
  // Paying fixed owes the fixed leg and holds the index units; receiving is the reverse.
  const sign = side === Side.PAY_FIXED ? 1n : -1n;
  const unitsAfter = (account?.indexUnits ?? 0n) + sign * fills.reduce((sum, l) => sum + l.args.indexUnits, 0n);
  const cashAfter = (account?.fixedCash ?? 0n) - sign * fills.reduce((sum, l) => sum + l.args.fixedLeg, 0n);
  const offset =
    filled > 0n && account && index !== undefined
      ? offsetOf(account.indexUnits, unitsAfter, units => math.notionalOf(units, index))
      : undefined;
  return {
    filled,
    avgRate,
    breakEven: side === Side.PAY_FIXED ? avgRate + feeRate : avgRate - feeRate,
    fee,
    rested: placed
      ? {
          notional: placed.args.notional,
          rate: math.tickRate(placed.args.tick),
          goodTill: Number(placed.args.goodTill),
        }
      : undefined,
    offset,
    // The collateral (every fee already out of it) plus what's left of the position at today's index: its fixed
    // cash, and the value of the dust a close leaves (within offsetOf's 10 ppm), as the ticket's figure counts it.
    claim:
      offset?.kind === "close" && account && index !== undefined
        ? account.collateral + deposited - fee + payoff(cashAfter, unitsAfter, index)
        : undefined,
  };
};

const Row = ({ label, value, valueClass }: { label: string; value: React.ReactNode; valueClass?: string }) => (
  <div className="flex items-baseline justify-between gap-3">
    <span className="shrink-0 text-base-content/60">{label}</span>
    <span className={`min-w-0 break-words text-right tabular-nums ${valueClass ?? "font-medium"}`}>{value}</span>
  </div>
);

const TITLE = {
  open: "Position opened",
  reduce: "Position reduced",
  close: "Position closed",
  flip: "Position switched",
};

/** The line under the title: what the trade did to the position held, or what it opened or placed. */
const summary = (t: TradeResult, names: SideNames) => {
  const name = (s: Side) => SIDE_NAME[names][s];
  const rests = t.rested ? " The rest of your order rests on the book." : "";
  if (t.filled === 0n) return "Your order rests on the book until it fills, you cancel it, or it lapses.";
  if (!t.offset) return `Your position is now open.${rests}`;
  const held = name(t.offset.held);
  if (t.offset.kind === "reduce")
    return `Closed ${formatUsdc(t.offset.heldNotional - t.offset.afterNotional, 0)} USDC of your ${held} position; ${formatUsdc(t.offset.afterNotional, 0)} USDC of it remains.${rests}`;
  if (t.offset.kind === "flip")
    return `Your ${held} position is closed, and your new ${name(t.side)} position is ${formatUsdc(t.offset.afterNotional, 0)} USDC.${rests}`;
  const claim =
    t.claim === undefined
      ? "Your result no longer depends on the rate: claim your collateral and the result once the series settles."
      : `Your result no longer depends on the rate: you'll claim ${formatUsdc(t.claim > 0n ? t.claim : 0n)} USDC once the series settles.`;
  return `Your ${held} position is closed. ${claim}${rests}`;
};

/**
 * The confirmation after an order book trade, laid out like the swap markets' SwapSuccessModal. `names`
 * words the sides as the page does; `bookLink`, when set, adds a button to the book's own page (from Predict).
 */
export const TradeSuccess = ({
  trade: liveTrade,
  names,
  bookLink,
  onClose,
}: {
  trade: TradeResult | null;
  names: SideNames;
  bookLink?: string;
  onClose: () => void;
}) => {
  const open = liveTrade !== null;
  // The parent clears `trade` as it closes; keep the last one so the sheet slides out intact.
  const t = useHeldWhileClosing(liveTrade, open);
  if (!t) return null;

  const title = t.filled === 0n ? "Order placed" : TITLE[t.offset?.kind ?? "open"];
  const leverage = t.filled > 0n && t.collateral > 0n ? Math.round(Number(t.filled) / Number(t.collateral)) : undefined;
  // Empty on a local chain (no explorer): no link rather than a dead one.
  const txLink = getBlockExplorerTxLink(t.chainId, t.txHash);
  const fixedLabel = t.side === Side.PAY_FIXED ? "Pay fixed" : "Receive fixed";

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      ariaLabel={title}
      contentClassName="text-center"
      footer={
        <div className="mx-auto flex w-full max-w-md flex-col gap-2 lg:flex-row lg:justify-center">
          {bookLink && (
            <Link
              href={bookLink}
              className="btn btn-primary w-full max-lg:h-[50px] max-lg:text-[17px] lg:w-auto"
              {...marketClickAttrs(t.marketTitle, "predict_trade_success")}
            >
              View on the order book
            </Link>
          )}
          <button
            className={`btn w-full max-lg:h-[50px] max-lg:text-[17px] lg:w-auto ${bookLink ? "btn-ghost" : "btn-primary"}`}
            onClick={onClose}
          >
            {bookLink ? "Close" : "Done"}
          </button>
        </div>
      }
    >
      <div className="mx-auto w-full max-w-md">
        <SuccessCheck className="mb-3 h-16 w-16 sm:mb-4 sm:h-24 sm:w-24" />

        <h3 className="text-2xl font-bold">{title}</h3>
        <p className="mt-1 text-[15px] text-base-content/70 sm:text-base">{summary(t, names)}</p>

        <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
          <span className="break-words font-semibold">{t.marketTitle}</span>
          <span className="badge badge-primary badge-outline">{BADGE[names][t.side]}</span>
        </div>

        <div className="mt-5 flex flex-col gap-2.5 rounded-2xl bg-base-content/5 p-4 text-left text-[15px] lg:gap-2 lg:text-sm">
          {t.filled > 0n && (
            <>
              <Row label={names === "predict" ? "Position size" : "Filled"} value={`${formatUsdc(t.filled, 0)} USDC`} />
              <Row label={fixedLabel} value={formatRate(t.avgRate, 2)} valueClass="font-bold text-primary" />
              <Row label="Break-even" value={formatRate(t.breakEven, 2)} />
            </>
          )}
          {t.rested && (
            <>
              <Row
                label="Resting on the book"
                value={`${formatUsdc(t.rested.notional, 0)} USDC at ${formatRate(t.rested.rate, 3)}`}
                valueClass={t.filled === 0n ? "font-bold text-primary" : undefined}
              />
              <Row
                label="Rests until"
                value={t.rested.goodTill === 0 ? "Filled, cancelled or series end" : formatLocalTime(t.rested.goodTill)}
              />
            </>
          )}
          <Row label="Series ends" value={formatLocal(t.expiry)} />
          {leverage !== undefined && <Row label="Effective leverage" value={`${leverage.toLocaleString("en-US")}x`} />}
          <div className="divider my-0" />
          {t.deposited > 0n && <Row label="Deposited" value={`${formatUsdc(t.deposited)} USDC`} />}
          {t.filled > 0n && <Row label="Taker fee" value={`${formatUsdcFee(t.fee)} USDC`} />}
          <Row
            label={names === "predict" ? "Total required" : "Collateral needed"}
            value={`${formatUsdc(t.collateral)} USDC`}
            valueClass="font-bold"
          />
        </div>

        <p className="mt-4 text-sm text-base-content/60">
          {txLink && (
            <>
              <a href={txLink} target="_blank" rel="noopener noreferrer" className="link link-primary">
                View transaction
              </a>
              .{" "}
            </>
          )}
          {bookLink ? (
            <>
              Once the series ends and settles, claim your collateral and any gain on the{" "}
              <Link
                href={bookLink}
                className="link link-primary"
                {...marketClickAttrs(t.marketTitle, "predict_trade_success")}
              >
                order book
              </Link>{" "}
              page.
            </>
          ) : (
            "Once the series ends and settles, claim your collateral and any gain on this page."
          )}
        </p>
      </div>
    </BottomSheet>
  );
};
