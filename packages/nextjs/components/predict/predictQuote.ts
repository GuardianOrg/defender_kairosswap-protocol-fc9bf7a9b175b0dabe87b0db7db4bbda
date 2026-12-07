import type { OrderBookData } from "~~/app/orderbook/_components/useOrderBook";
import {
  type Account,
  type BookMath,
  type FillPreview,
  MAX_FILLS,
  type Series,
  Side,
  WAD,
  YEAR,
  clamp,
  largestNotionalWithin,
  payoff,
  projectIndex,
  settlingRate,
} from "~~/utils/rateOrderBook";

/** Up pays fixed and gains when the rate averages above its break-even; Down receives fixed. */
export type Direction = "up" | "down";
export const SIDE_OF: Record<Direction, Side> = { up: Side.PAY_FIXED, down: Side.RECEIVE_FIXED };

/** The Total Required the cards quote and the trade modal opens on: 10 USDC. */
export const QUOTE_BUDGET = 10n * 10n ** 6n;

/** An account with nothing in the series: the cards quote a new position, whatever the visitor already holds. */
const NEW_ACCOUNT: Account = {
  collateral: 0n,
  fixedCash: 0n,
  indexUnits: 0n,
  restingLossLo: 0n,
  restingLossHi: 0n,
  claimed: false,
};

export type SideQuote = {
  /** The rate the side profits past, its taker fee included (WAD per year). */
  breakEven: bigint;
  /** How far the rate now sits past the break-even on the side that gains (WAD per year): positive gains while it holds. */
  edge: bigint;
  /** The return on the Total Required if the rate holds where it is until the series ends (0.31 = 31%). Signed. */
  returnToEnd: number;
  /** `returnToEnd` annualised, simple. Signed. */
  apr: number;
};

/**
 * A new position on `direction` costing `budget` (the Total Required: its collateral plus the taker fee), priced like
 * the trade modal prices it: as deep into the book as the budget reaches (at least the book's minimum order, at most
 * what one take can fill). Its result if the rate averages today's rate to the series' end is the edge on what fills,
 * for the time left, so the return is that over the Total Required. Undefined until the book has loaded, and when the
 * side has no orders or the series has ended.
 */
export const quoteSide = (
  data: OrderBookData,
  direction: Direction,
  budget: bigint = QUOTE_BUDGET,
): SideQuote | undefined => {
  const { series, math, index, maxTick, currentRate } = data;
  if (
    !series ||
    !math ||
    index === undefined ||
    maxTick === undefined ||
    currentRate === undefined ||
    data.expiry === undefined
  )
    return undefined;
  const up = direction === "up";
  const side = SIDE_OF[direction];
  const orders = up ? data.fillableAsks : data.fillableBids;
  const tau = math.tau(data.now, data.expiry);
  if (orders.length === 0 || tau === 0n) return undefined;

  const walkTick = up ? maxTick : 0;
  const minOrder = data.minOrderNotional ?? 0n;
  const preview = (notional: bigint) => {
    const p = previewTakes(math, side, orders, notional, walkTick, NEW_ACCOUNT, series, tau, index, minOrder);
    return { ...p, cost: math.marginUsed(p.fixedCash, p.indexUnits, series, index, 0n, 0n) + p.fee };
  };
  const size = largestNotionalWithin(n => preview(n).cost, budget, reachableLiquidity(orders));
  const p = preview(size > minOrder ? size : minOrder);
  if (p.filled === 0n || p.cost <= 0n) return undefined;

  // The fee as a rate on what fills, as the modal's Break-even row takes it.
  const feeRate = (p.fee * WAD * YEAR) / (p.filled * tau);
  const breakEven = up ? p.avgRate + feeRate : p.avgRate - feeRate;
  // Against the rate settlement can pay: past the band, the current rate overstates it.
  const settling = settlingRate(math, series, index, currentRate, tau);
  const edge = up ? settling - breakEven : breakEven - settling;
  const { returnToEnd, apr } = resultIfHolds(math, series, index, currentRate, tau, NEW_ACCOUNT, p, p.fee, p.cost);
  return { breakEven, edge, returnToEnd, apr };
};

/**
 * The takes one transaction runs, batched in a multicall: a take fills at most MAX_FILLS (32) orders, so an order
 * deeper than that runs as several. Measured at about 76k gas a fill when every fill is a different maker at a
 * different price (2.5M for 32 fills, 9.7M for 128), so four keep a transaction inside the 16.77M per-transaction gas
 * cap (EIP-7825), with room for the deposit and the expired-order clean-up that ride along.
 */
export const MAX_TAKES = 4;

/** What the resting `orders` (best price first) hold within one transaction's reach: MAX_TAKES takes of MAX_FILLS. */
export const reachableLiquidity = (orders: { remaining: bigint }[]) =>
  orders.slice(0, MAX_TAKES * MAX_FILLS).reduce((sum, o) => sum + o.remaining, 0n);

export type TakesPreview = FillPreview & {
  /** Each take in turn: the size it asks for, and what fills of it against the book as it is now. */
  takes: { notional: bigint; filled: bigint }[];
};

/**
 * A market order of `notional` against `orders` (best price first) as the takes one transaction runs: up to MAX_TAKES,
 * each filling up to MAX_FILLS orders from where the one before stopped, so one order can buy all of a deep book. The
 * book refuses a take that asks for less than `minOrder`, so a last take that would ask for less borrows the last whole
 * order of the take before it (which then ends on an order's edge: a remainder under the minimum would be cancelled,
 * not left for the next take). The fills, the fee and the account after them are those of every take together.
 */
export const previewTakes = (
  math: BookMath,
  side: Side,
  orders: { tick: number; remaining: bigint }[],
  notional: bigint,
  walkTick: number,
  account: Account,
  series: Series,
  tau: bigint,
  index: bigint,
  minOrder: bigint,
): TakesPreview => {
  // Each take's size: what the next MAX_FILLS orders hold, until the order is covered.
  const sizes: bigint[] = [];
  let want = notional;
  for (let i = 0; i < MAX_TAKES && want > 0n; i++) {
    const depth = orders.slice(i * MAX_FILLS, (i + 1) * MAX_FILLS).reduce((sum, o) => sum + o.remaining, 0n);
    if (depth === 0n) break;
    const size = want < depth ? want : depth;
    sizes.push(size);
    want -= size;
  }
  // Every take but the last filled its MAX_FILLS orders whole, so the one before the last ends on its last order.
  const last = sizes.length - 1;
  if (last > 0 && sizes[last] < minOrder) {
    const borrowed = orders[last * MAX_FILLS - 1].remaining;
    if (sizes[last - 1] - borrowed >= minOrder) {
      sizes[last - 1] -= borrowed;
      sizes[last] += borrowed;
    } else sizes.pop();
  }

  let acct = account;
  let rest = orders;
  const fills: FillPreview["fills"] = [];
  const takes: TakesPreview["takes"] = [];
  let filled = 0n;
  let weighted = 0n;
  let fee = 0n;
  for (const size of sizes) {
    const p = math.previewTake(side, rest, size, walkTick, acct, series, tau, index);
    if (p.filled === 0n) break;
    takes.push({ notional: size, filled: p.filled });
    for (const f of p.fills) weighted += f.notional * math.tickRate(f.tick);
    fills.push(...p.fills);
    filled += p.filled;
    fee += p.fee;
    acct = { ...acct, fixedCash: p.fixedCash, indexUnits: p.indexUnits };
    // The next take starts where this one stopped: the orders it filled gone, one it filled in part left with the rest
    // (unless that is under the minimum, which the contract cancels).
    const end = p.fills.length - 1;
    const left = rest[end].remaining - p.fills[end].notional;
    rest =
      left > 0n && left >= minOrder ? [{ ...rest[end], remaining: left }, ...rest.slice(end + 1)] : rest.slice(end + 1);
  }
  const avgRate = filled === 0n ? 0n : weighted / filled;
  return { fills, filled, avgRate, fee, fixedCash: acct.fixedCash, indexUnits: acct.indexUnits, takes };
};

/** A position as the book keeps it: its payoff at settlement index I is `fixedCash` plus its index units' value at I. */
type Position = { fixedCash: bigint; indexUnits: bigint };

/**
 * What going from `before` to `after` makes if the rate averages `rate` (WAD a year) for the `tau` seconds left: the
 * change in payoff at the index that rate reaches by expiry, held to the series' band as the contract settles it (a
 * rate running past the band earns no more than its edge pays), less the `fee`. Then that as a share of the `cost` it
 * ties up, and annualised, simple. The cards quote it for a new 10 USDC position, the trade modal for the order typed.
 */
export const resultIfHolds = (
  math: BookMath,
  series: Series,
  index: bigint,
  rate: bigint,
  tau: bigint,
  before: Position,
  after: Position,
  fee: bigint,
  cost: bigint,
) => {
  const atExpiry = clamp(projectIndex(math, index, rate, tau), series.indexLo, series.indexHi);
  const result =
    payoff(after.fixedCash, after.indexUnits, atExpiry) - payoff(before.fixedCash, before.indexUnits, atExpiry) - fee;
  const returnToEnd = Number(result) / Number(cost);
  return { result, returnToEnd, apr: (returnToEnd * Number(YEAR)) / Number(tau) };
};

/** The better of a book's two sides by spread (its `edge`, WAD a year), or null when neither side quotes. */
export const bestSpread = (up?: SideQuote, down?: SideQuote): bigint | null => {
  const spreads = [up?.edge, down?.edge].filter((e): e is bigint => e !== undefined);
  return spreads.length === 0 ? null : spreads.reduce((best, e) => (e > best ? e : best));
};

/** A signed share as a percentage: "+31.2%", "+0.03%", "−4.0%", "+12,850%", "+1.3M%" (0.01% steps under 0.1%, 0.1% under 100%). */
export const formatSignedPct = (share: number) => {
  const pct = share * 100;
  const abs = Math.abs(pct);
  const digits = abs < 0.1 ? 2 : abs < 100 ? 1 : 0;
  const shown = Number(abs.toFixed(digits));
  const sign = shown === 0 ? "" : pct > 0 ? "+" : "−";
  const body =
    abs >= 100_000
      ? abs.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 })
      : shown.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return `${sign}${body}%`;
};
