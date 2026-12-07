/**
 * Client-side mirror of the rate order books' math (packages/hardhat/contracts/rateorderbook) for
 * previews. The contracts are the source of truth; these only estimate what a trade will do before it
 * is sent. What differs between the books lives in `bookMath`.
 */
import { formatUnits, parseUnits } from "viem";

export const WAD = 10n ** 18n;
export const RAY = 10n ** 27n;
export const UNIT_SCALE = 10n ** 45n; // WAD * RAY
export const YEAR = 365n * 24n * 3600n;
export const DAY = 24 * 3600;
export const HOUR = 3600;
export const MAX_FILLS = 32;
/** The funding book's index moves this much per WAD of cumulative funding (FundingRateOrderBook). */
export const FUNDING_SCALE = 10n ** 9n;

export const Side = { PAY_FIXED: 0, RECEIVE_FIXED: 1 } as const;
export type Side = (typeof Side)[keyof typeof Side];

export type Level = { tick: number; total: bigint };

/**
 * Both books' series, as the app reads them. Only the cumulative book records settlement observations;
 * `bandCentre` is signed on the funding book.
 */
export type Series = {
  openedAt: bigint;
  preTimestamp?: bigint;
  postTimestamp?: bigint;
  finalized: boolean;
  fallbackSettled: boolean;
  takerFeeRate: bigint;
  makerRebateRate: bigint;
  maxOpenInterest: bigint;
  bandCentre: bigint;
  indexOpen: bigint;
  indexLo: bigint;
  indexHi: bigint;
  preIndex?: bigint;
  postIndex?: bigint;
  settlementIndex: bigint;
  indexUnitsPos: bigint;
};

/** `restingLossLo`/`restingLossHi`: what the account's resting orders would lose at each end of the range if filled. */
export type Account = {
  collateral: bigint;
  fixedCash: bigint;
  indexUnits: bigint;
  restingLossLo: bigint;
  restingLossHi: bigint;
  claimed: boolean;
};

/**
 * Whether an account still has something in its series: collateral, a position, or a closed position's
 * locked-in result (fixedCash with no index units), which pays at settlement even once every unit of
 * collateral has been withdrawn.
 */
export const accountHolds = (a: Account) => a.collateral > 0n || a.indexUnits !== 0n || a.fixedCash !== 0n;

export type Order = {
  id: bigint;
  owner: string;
  expiry: bigint;
  tick: number;
  side: Side;
  goodTill: bigint;
  remaining: bigint;
  /** What the order's fill would lose at the low and high ends of the range, valued when placed. */
  lossLo: bigint;
  lossHi: bigint;
};

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const abs = (x: bigint) => (x < 0n ? -x : x);

export const unitValue = (units: bigint, index: bigint) =>
  units >= 0n ? (units * index) / UNIT_SCALE : -ceilDiv(-units * index, UNIT_SCALE);

export const payoff = (fixedCash: bigint, units: bigint, index: bigint) => fixedCash + unitValue(units, index);

export const clamp = (x: bigint, lo: bigint, hi: bigint) => (x < lo ? lo : x > hi ? hi : x);

/**
 * A cumulative index read at `from` carried to `to` (unix seconds, either way) at `rate` (WAD per year), as the index
 * sources project their stored index to the block's time. A quote's time to expiry and its index then come from the
 * same moment, whichever was read last.
 */
export const carryIndex = (index: bigint, from: number, to: number, rate: bigint) =>
  index + (index * rate * BigInt(to - from)) / (WAD * YEAR);

/**
 * The index a book's `index` reaches if the rate holds at `rate` (WAD a year) for the `tau` seconds left, before
 * settlement holds it to the series' band. A cumulative index compounds on itself; a funding index adds the funding
 * (a RAY per WAD of it).
 */
export const projectIndex = (math: BookMath, index: bigint, rate: bigint, tau: bigint) =>
  index + ((math.kind === "funding" ? RAY : index) * rate * tau) / (WAD * YEAR);

/**
 * The rate a position earns over the `tau` seconds left if the rate holds at `rate`: `rate` itself while the index it
 * reaches stays inside the series' band, else the rate that takes the index to the band's edge. A spread to break-even
 * measured off it agrees in sign with what settlement pays.
 */
export const settlingRate = (math: BookMath, series: Series, index: bigint, rate: bigint, tau: bigint) => {
  const projected = projectIndex(math, index, rate, tau);
  const held = clamp(projected, series.indexLo, series.indexHi);
  if (held === projected || tau === 0n) return rate;
  return ((held - index) * WAD * YEAR) / ((math.kind === "funding" ? RAY : index) * tau);
};

/** The least an order book's USDC approval asks for, so a small first deposit doesn't need another approval right after. */
const MIN_BOOK_APPROVAL = 100n * 10n ** 6n;

/**
 * What to approve a book for, never unlimited: the amount needed with 1% (at least 1 USDC) of slack, or
 * MIN_BOOK_APPROVAL if more. A top-up is resized every render from the moving index, and one that grows past an
 * exact approval while it mines would ask for a second.
 */
export const bookApproval = (needed: bigint) => {
  const slack = needed / 100n > 1_000_000n ? needed / 100n : 1_000_000n;
  return needed + slack > MIN_BOOK_APPROVAL ? needed + slack : MIN_BOOK_APPROVAL;
};

/** A cent of the books' 6-decimal collateral. */
export const CENT = 10_000n;

/** `amount` rounded up to the cent. */
export const toCent = (amount: bigint) => ((amount + CENT - 1n) / CENT) * CENT;

/** Whether a resting order at `tick` is within a `side` taker's `limit`. */
export const crosses = (side: Side, tick: number, limit: number) =>
  side === Side.PAY_FIXED ? tick <= limit : tick >= limit;

/** Expired orders a trade clears from its path in the same transaction, at most. */
export const MAX_STALE_CLEAN = 128;

/**
 * An input handler that clamps a typed 6-decimal amount to `cap`, as the swap markets' order widget does. A cap of
 * zero (nothing to measure against yet) leaves the input alone.
 */
export const clampTo = (cap: bigint, onChange: (value: string) => void) => (value: string) => {
  let typed = 0n;
  try {
    typed = parseUnits(value || "0", 6);
  } catch {
    // Not a number yet: pass it through.
  }
  onChange(cap > 0n && typed > cap ? formatUnits(cap, 6) : value);
};
/**
 * A top-up's headroom for the margin drifting with the index and the clock between the quote and the block it lands
 * in: what the position accrues over DRIFT_SECONDS at the gap between its fixed rate and the floating rate, plus
 * DRIFT_CUSHION for the floating rate moving meanwhile (WAD per year). A funding book, whose index steps on the
 * hourly report, takes the flat DRIFT_RATE_FUNDING instead.
 */
const DRIFT_SECONDS = 120n;
const DRIFT_CUSHION = 5n * 10n ** 16n;
const DRIFT_RATE_FUNDING = WAD;

/**
 * What an order deposits from the wallet when its account is `shortfall` short: the shortfall to the cent plus the
 * drift headroom (at least a cent), or the deposit cap's `room` when that covers the shortfall but not the headroom.
 * `positionNotional` is the whole position after the order (one already held drifts too); with no floating rate to
 * measure against, the flat funding rate stands in.
 */
export const topUpFor = ({
  shortfall,
  positionNotional,
  fixedRate,
  floatingRate,
  funding,
  room,
}: {
  shortfall: bigint;
  positionNotional: bigint;
  fixedRate?: bigint;
  floatingRate?: bigint;
  funding: boolean;
  room?: bigint;
}) => {
  if (shortfall <= 0n) return 0n;
  const gap = toCent(shortfall);
  const driftRate =
    funding || fixedRate === undefined || floatingRate === undefined
      ? DRIFT_RATE_FUNDING
      : abs(fixedRate - floatingRate) + DRIFT_CUSHION;
  const drift = (positionNotional * driftRate * DRIFT_SECONDS) / (WAD * YEAR);
  const buffer = drift <= CENT ? CENT : toCent(drift);
  return room !== undefined && room >= gap && room < gap + buffer ? room : gap + buffer;
};

/** How far against a resting order the headroom assumes the floating rate runs, as a share of the band's half-width. */
const HEADROOM_BAND_DIVISOR = 4n;

/**
 * Headroom a resting order of `notional` at `rate` should hold over its margin. The book re-checks the
 * maker when the order fills, at the index and time to expiry then, and cancels it if short. Its margin
 * rises by `notional × (floating - rate)` a year while it waits for a bid (paying fixed), and by
 * `notional × (rate - floating)` for an offer, so this covers the floating rate averaging a quarter of the
 * band's half-width past the centre on the side that hurts, until expiry (`tau` seconds away). A move
 * beyond that only costs the fill: the book cancels the order rather than filling it short.
 */
export const restingHeadroom = (
  side: Side,
  notional: bigint,
  rate: bigint,
  centre: bigint,
  halfWidth: bigint,
  tau: bigint,
) => {
  const reach = halfWidth / HEADROOM_BAND_DIVISOR;
  const drift = side === Side.PAY_FIXED ? centre + reach - rate : rate - (centre - reach);
  return drift <= 0n ? 0n : ceilDiv(notional * drift * tau, WAD * YEAR);
};

/** Live (unexpired) resting notional on `side` among `orders`, everyone's included. */
export const liveNotional = (orders: Order[], side: Side, now: number) =>
  orders
    .filter(o => o.side === side && (o.goodTill === 0n || BigInt(now) <= o.goodTill))
    .reduce((sum, o) => sum + o.remaining, 0n);

/**
 * What a view shows of `orders` at `now` to `address` (the connected account, if any): the levels each side rests at,
 * the account's own orders, the expired ones, each side's live notional, and what a take would fill against.
 */
export const deriveBook = (orders: Order[], address: string | undefined, now: number) => {
  const group = (side: Side) => {
    const byTick = new Map<number, bigint>();
    for (const o of orders) if (o.side === side) byTick.set(o.tick, (byTick.get(o.tick) ?? 0n) + o.remaining);
    return [...byTick.entries()].map(([tick, total]) => ({ tick, total }));
  };
  // Asks are resting RECEIVE_FIXED orders (lowest first); bids are resting PAY_FIXED (highest first).
  const asks: Level[] = group(Side.RECEIVE_FIXED).sort((a, b) => a.tick - b.tick);
  const bids: Level[] = group(Side.PAY_FIXED).sort((a, b) => b.tick - a.tick);
  const isMine = (o: Order) => !!address && o.owner.toLowerCase() === address.toLowerCase();
  const myOrders = orders.filter(isMine);
  // Expired orders still rest until something removes them: a take walking them spends visits, and
  // they block post-only orders that would cross them. Anyone can clean them (`cleanExpired`).
  const expiredOrders = orders.filter(o => o.goodTill !== 0n && BigInt(now) > o.goodTill);
  // What a take would actually fill against, in the contract's walk order (price, then time): a
  // take cancels the caller's own orders and expired ones instead of filling them.
  const fillable = (side: Side, ascending: boolean) =>
    orders
      .filter(o => o.side === side && !isMine(o) && (o.goodTill === 0n || BigInt(now) <= o.goodTill))
      .sort((a, b) => (a.tick !== b.tick ? (ascending ? a.tick - b.tick : b.tick - a.tick) : Number(a.id - b.id)));
  return {
    asks,
    bids,
    myOrders,
    expiredOrders,
    askLiquidity: liveNotional(orders, Side.RECEIVE_FIXED, now),
    bidLiquidity: liveNotional(orders, Side.PAY_FIXED, now),
    fillableAsks: fillable(Side.RECEIVE_FIXED, true),
    fillableBids: fillable(Side.PAY_FIXED, false),
  };
};

/**
 * `cumulative`: a borrow index that only rises (Aave, Compound); the floating leg is its growth.
 * `funding`: the running total of a perp's hourly funding; the floating leg is its difference, and it
 * can fall.
 */
export type BookKind = "cumulative" | "funding";

/** Notional of a position's index units at `index`. */
export const notionalOfUnits = (kind: BookKind, units: bigint, index: bigint) =>
  kind === "funding" ? abs(units) / WAD : (abs(units) * index) / UNIT_SCALE;

/** A fill's `orderBookSeries` id. */
export const fillSeriesId = (fill: { book: string; expiry: number }) => `${fill.book}-${fill.expiry}`;

export type FillPreview = {
  fills: { tick: number; notional: bigint }[];
  filled: bigint;
  avgRate: bigint; // WAD per year
  fee: bigint;
  fixedCash: bigint; // the account after the fills
  indexUnits: bigint;
};

export type BookMath = ReturnType<typeof bookMath>;

/**
 * The parts of a book's math that depend on its kind, for a book quoting `tickSize` per tick from
 * `minRate` (zero on a cumulative book).
 */
export const bookMath = (kind: BookKind, tickSize: bigint, minRate = 0n) => {
  const funding = kind === "funding";

  /** Fixed rate at a tick, WAD per year. */
  const tickRate = (tick: number) => minRate + BigInt(tick) * tickSize;

  /** The tick nearest a rate in %, which may lie outside the book's range. */
  const pctTick = (pct: number) => Math.round((pct * 1e16 - Number(minRate)) / Number(tickSize));

  /** Where a fill at `t` starts accruing: funding fills enter at the start of their hour. */
  const clock = (t: number) => (funding ? Math.floor(t / HOUR) * HOUR : t);

  /** Seconds a fill at `now` runs for, which its fixed leg and fee are charged over. */
  const tau = (now: number, expiry: number) => BigInt(Math.max(0, expiry - clock(now)));

  /** A fill's legs (FundingRateOrderBook._legs and RateOrderBookMath.legs). */
  const legs = (notional: bigint, rate: bigint, tau: bigint, index: bigint) => {
    if (!funding) {
      return { fixedLeg: notional + (notional * rate * tau) / (WAD * YEAR), units: (notional * UNIT_SCALE) / index };
    }
    const accrued = (notional * abs(rate) * tau) / (WAD * YEAR);
    const entry = (notional * index) / RAY;
    return { fixedLeg: rate >= 0n ? entry + accrued : entry - accrued, units: notional * WAD };
  };

  /** Notional of a position's index units at `index`. */
  const notionalOf = (units: bigint, index: bigint) => notionalOfUnits(kind, units, index);

  /**
   * The lowest index the series can still settle at. A cumulative index only rises, so it is the latest
   * one observed (the live one, or the series' last recorded observation if higher); funding can fall
   * to the band's bottom.
   */
  const floor = (series: Series, index: bigint) => {
    if (funding) return series.indexLo;
    const pre = series.preIndex ?? 0n;
    return clamp(index > pre ? index : pre, series.indexLo, series.indexHi);
  };

  /** Worst and best payout over the reachable settlement range, from the floor up to indexHi. */
  const payoutRange = (fixedCash: bigint, units: bigint, series: Series, index: bigint) => {
    const a = payoff(fixedCash, units, floor(series, index));
    const b = payoff(fixedCash, units, series.indexHi);
    return { worst: a < b ? a : b, best: a < b ? b : a };
  };

  const requiredCollateral = (fixedCash: bigint, units: bigint, series: Series, index: bigint) => {
    const { worst } = payoutRange(fixedCash, units, series, index);
    return worst >= 0n ? 0n : -worst;
  };

  /**
   * What an account must hold (RateOrderBookCore._required): its position's payoff at each end of the
   * range less its resting orders' losses there, so any combination of the orders can fill.
   */
  const marginUsed = (
    fixedCash: bigint,
    units: bigint,
    series: Series,
    index: bigint,
    lossLo: bigint,
    lossHi: bigint,
  ) => {
    const atLo = payoff(fixedCash, units, floor(series, index)) - lossLo;
    const atHi = payoff(fixedCash, units, series.indexHi) - lossHi;
    const worst = atLo < atHi ? atLo : atHi;
    return worst >= 0n ? 0n : -worst;
  };

  /** What a resting order's fill, now at `rate`, would lose at each end of the range (0 where it gains). */
  const orderLosses = (side: Side, notional: bigint, rate: bigint, tau: bigint, index: bigint, series: Series) => {
    const { fixedLeg, units } = legs(notional, rate, tau, index);
    const cash = side === Side.RECEIVE_FIXED ? fixedLeg : -fixedLeg;
    const u = side === Side.RECEIVE_FIXED ? -units : units;
    const loss = (at: bigint) => {
      const p = payoff(cash, u, at);
      return p >= 0n ? 0n : -p;
    };
    return { lo: loss(floor(series, index)), hi: loss(series.indexHi) };
  };

  /** Annualized rate implied by the index moving `from` -> `to` over `seconds` (signed for funding). */
  const annualRate = (from: bigint, to: bigint, seconds: bigint) => {
    if (seconds <= 0n) return 0n;
    if (funding) return ((to - from) * YEAR) / (FUNDING_SCALE * seconds);
    return to < from ? 0n : ((to - from) * WAD * YEAR) / (from * seconds);
  };

  /**
   * Walks `orders` (the resting side in walk order, without the caller's own or expired orders) the
   * way `take` does, up to MAX_FILLS fills, and returns the taker's resulting position. Underfunded
   * makers, which `take` cancels, cannot be seen from here.
   */
  const previewTake = (
    takerSide: Side,
    orders: { tick: number; remaining: bigint }[],
    notional: bigint,
    limitTick: number,
    account: Account,
    series: Series,
    tau: bigint,
    index: bigint,
  ): FillPreview => {
    const fills: FillPreview["fills"] = [];
    let filled = 0n;
    let fixedCash = account.fixedCash;
    let indexUnits = account.indexUnits;
    let weighted = 0n;
    for (const order of orders) {
      if (filled >= notional || fills.length >= MAX_FILLS) break;
      const crosses = takerSide === Side.PAY_FIXED ? order.tick <= limitTick : order.tick >= limitTick;
      if (!crosses) break;
      const n = order.remaining < notional - filled ? order.remaining : notional - filled;
      const rate = tickRate(order.tick);
      const { fixedLeg, units } = legs(n, rate, tau, index);
      // Paying fixed: the taker owes the fixed leg and holds the index units; receiving is the reverse.
      if (takerSide === Side.PAY_FIXED) {
        fixedCash -= fixedLeg;
        indexUnits += units;
      } else {
        fixedCash += fixedLeg;
        indexUnits -= units;
      }
      fills.push({ tick: order.tick, notional: n });
      weighted += n * rate;
      filled += n;
    }
    const fee = ceilDiv(filled * series.takerFeeRate * tau, WAD * YEAR);
    const avgRate = filled === 0n ? 0n : weighted / filled;
    return { fills, filled, avgRate, fee, fixedCash, indexUnits };
  };

  /**
   * The take that closes a position of `units`: the opposite side for its notional at `index`, limited
   * at the worst level the close needs (or the last level within MAX_FILLS, for a partial close).
   */
  const closingTrade = (
    units: bigint,
    index: bigint,
    fillableAsks: { tick: number; remaining: bigint }[],
    fillableBids: { tick: number; remaining: bigint }[],
  ) => {
    const side = units > 0n ? Side.RECEIVE_FIXED : Side.PAY_FIXED;
    const notional = notionalOf(units, index);
    let covered = 0n;
    let limitTick: number | undefined;
    for (const o of (side === Side.PAY_FIXED ? fillableAsks : fillableBids).slice(0, MAX_FILLS)) {
      limitTick = o.tick;
      covered += o.remaining;
      if (covered >= notional) break;
    }
    return { side, notional, limitTick };
  };

  /**
   * A finalized series' TWAR: the annualized rate its settlement index implies over its life, and
   * whether settlement was held at a band edge (the series then settled on the edge, not the actual
   * rate). Undefined until the series is finalized.
   */
  const settledTwar = (series: Series | undefined, expiry: number | undefined) => {
    if (!series || expiry === undefined || !series.finalized) return undefined;
    return {
      rate: annualRate(series.indexOpen, series.settlementIndex, BigInt(expiry - clock(Number(series.openedAt)))),
      atBandLimit: series.settlementIndex === series.indexLo || series.settlementIndex === series.indexHi,
    };
  };

  /** The settlement band as annual rates over the series' life (from its snapshotted index range). */
  const bandRates = (series: Series, expiry: number) => {
    const life = BigInt(expiry - clock(Number(series.openedAt)));
    return {
      lo: annualRate(series.indexOpen, series.indexLo, life),
      hi: annualRate(series.indexOpen, series.indexHi, life),
    };
  };

  return {
    kind,
    tickSize,
    minRate,
    tickRate,
    pctTick,
    clock,
    tau,
    legs,
    notionalOf,
    payoutRange,
    requiredCollateral,
    marginUsed,
    orderLosses,
    annualRate,
    previewTake,
    closingTrade,
    settledTwar,
    bandRates,
  };
};

/**
 * A market order's limit tick: the best fillable price moved `slippageBp` (bp of rate) against the
 * taker, inside [0, maxTick]. Undefined when that side of the book is empty.
 */
export const marketLimitTick = (
  side: Side,
  orders: { tick: number }[],
  slippageBp: number,
  tickSize: bigint,
  maxTick: number,
) => {
  if (orders[0] === undefined) return undefined;
  const ticks = Math.max(0, Math.round((slippageBp * 1e14) / Number(tickSize)));
  const tick = side === Side.PAY_FIXED ? orders[0].tick + ticks : orders[0].tick - ticks;
  return Math.min(maxTick, Math.max(0, tick));
};

const ONE_USDC = 10n ** 6n;

/**
 * The largest whole-USDC notional up to `max` whose `cost` fits in `budget`. A trade's cost (the
 * margin it adds plus its fee, or a resting order's lock) is convex in its notional and zero at zero,
 * so the notionals that fit run from zero to one end, which a binary search finds.
 */
export const largestNotionalWithin = (cost: (notional: bigint) => bigint, budget: bigint, max: bigint) => {
  let lo = 0n;
  let hi = max / ONE_USDC;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    if (cost(mid * ONE_USDC) <= budget) lo = mid;
    else hi = mid - 1n;
  }
  return lo * ONE_USDC;
};

/**
 * The caller's own resting orders a take (or the crossing part of a limit order) of `notional` would
 * cancel. The contract's walk, in price then time order, cancels every order of the caller's it meets
 * instead of filling it, until the order has filled or used its `maxFills` fills (MAX_FILLS for one
 * take; more for takes batched in one transaction). `fillable` is the resting side without the
 * caller's orders, `mine` the caller's orders in the series.
 */
export const selfTradeCancels = (
  takerSide: Side,
  fillable: Order[],
  mine: Order[],
  notional: bigint,
  limitTick: number,
  maxFills: number = MAX_FILLS,
): Order[] => {
  const makerSide = takerSide === Side.PAY_FIXED ? Side.RECEIVE_FIXED : Side.PAY_FIXED;
  const ascending = makerSide === Side.RECEIVE_FIXED;
  const own = new Set(mine.map(o => o.id));
  const walk = [...fillable, ...mine.filter(o => o.side === makerSide)]
    .filter(o => (takerSide === Side.PAY_FIXED ? o.tick <= limitTick : o.tick >= limitTick))
    .sort((a, b) => (a.tick !== b.tick ? (ascending ? a.tick - b.tick : b.tick - a.tick) : Number(a.id - b.id)));
  const cancelled: Order[] = [];
  let filled = 0n;
  let fills = 0;
  for (const o of walk) {
    if (filled >= notional || fills >= maxFills) break;
    if (own.has(o.id)) {
      cancelled.push(o);
    } else {
      filled += o.remaining < notional - filled ? o.remaining : notional - filled;
      fills++;
    }
  }
  return cancelled;
};

/**
 * The API's historical_swap_rates market_id whose recorded rate is the book's variable rate: a SwapCore
 * market whose reference rate is the same index adapter as the book, or the index source itself where
 * the swap market data lambda records it directly (INDEX_SOURCES). Keyed by the lowercase index-source
 * address. A funding book's feed is always recorded under its own address, so it needs no entry.
 */
export const RATE_HISTORY_MARKET: Record<string, string> = {
  // CumulativeIndexBorrowAave_aave_v3_usdc_borrow (Base) → the live Base USDC 1D buy-fixed market.
  "0xdf0812f3a05f9e43688e8bc31add2e7b672ce19b": "0xc213fc67d1f857df047e4d42a7ed629897ff8d43313d0bc01a54fcd3d8318f7a",
  // OrderBookIndexBorrowCompound_compound_v3_usdc_borrow (Base), recorded under its own address.
  "0xfed87a9228c00fedc118eedf916f66d3d9d48dca": "0xfed87a9228c00fedc118eedf916f66d3d9d48dca",
};

/** A book's series schedule: an expiry every `spacing` seconds, `offset` past a multiple of it. */
export type SeriesSchedule = { spacing: number; offset: number };

/** The first expiry after `now` on `schedule`: the series trading now, or the next to open. */
export const seriesExpiry = (now: number, { spacing, offset }: SeriesSchedule) =>
  offset + (Math.floor((now - offset) / spacing) + 1) * spacing;

/**
 * How many ended series back to look for something to claim: two weeks of a daily book, past its 7-day
 * oracle-failure fallback (14 weeks of a weekly one). The contract keeps no per-account index, so the
 * window is bounded.
 */
export const SCAN_SERIES = 14;

/** The series a claim scan covers: the SCAN_SERIES that ended before the one at `expiry`, newest first. */
export const endedExpiries = (expiry: number, spacing: number) =>
  Array.from({ length: SCAN_SERIES }, (_, i) => expiry - (i + 1) * spacing);

/**
 * The series at `expiries` with a payout to claim, its amount (collateral plus the position's result at
 * settlement) and the position (index units): finalized, not yet claimed, and paying more than nothing.
 * `accounts` and `series` line up with `expiries`.
 */
export const claimablePayouts = (
  expiries: number[],
  accounts: readonly (Account | undefined)[] | undefined,
  series: readonly (Series | undefined)[] | undefined,
) =>
  expiries.flatMap((expiry, i) => {
    const a = accounts?.[i];
    const s = series?.[i];
    if (!a || !s || a.claimed || !s.finalized) return [];
    const payout = a.collateral + payoff(a.fixedCash, a.indexUnits, s.settlementIndex);
    return payout > 0n ? [{ expiry, payout, indexUnits: a.indexUnits }] : [];
  });

export const formatRate = (wad: bigint, digits = 3) => `${(Number(wad) / 1e16).toFixed(digits)}%`;

/** A WAD rate difference in basis points to one decimal, signed ("+1.5 bp", "−0.5 bp", "0.0 bp"). */
export const formatSignedBp = (wad: bigint) => {
  const bp = Math.round(Number(wad) / 1e13) / 10 || 0;
  return `${bp > 0 ? "+" : bp < 0 ? "−" : ""}${Math.abs(bp).toFixed(1)} bp`;
};

/** A WAD rate in basis points to one decimal ("2.0 bp"). */
export const formatBp = (wad: bigint) => `${(Math.round(Number(wad) / 1e13) / 10).toFixed(1)} bp`;

export const formatUsdc = (amount: bigint, digits = 2) =>
  (Number(amount) / 1e6).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });

/** A fee or rebate: under a cent but not zero reads "<0.01", so a real charge never shows as 0.00. */
export const formatUsdcFee = (amount: bigint) => (amount > 0n && amount < CENT ? "<0.01" : formatUsdc(amount));

/** "10.0M" for a USDC amount (6 decimals). */
export const formatCompactUsdc = (amount: bigint) =>
  new Intl.NumberFormat("en-US", { notation: "compact", minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(
    Number(amount) / 1e6,
  );

export const formatSignedUsdc = (amount: bigint) =>
  `${amount < 0n ? "−" : "+"}${formatUsdc(amount < 0n ? -amount : amount)}`;

/** "8:00 PM GMT+8" for a unix time, in the viewer's own time zone. */
export const formatLocalTime = (unix: number) =>
  new Date(unix * 1000).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZoneName: "short" });

/** "Tue, Oct 6, 8:00 PM GMT+8" for a unix time, in the viewer's own time zone. */
export const formatLocal = (unix: number) =>
  new Date(unix * 1000).toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });

export const formatDuration = (seconds: number) => {
  if (seconds <= 0) return "expired";
  const d = Math.floor(seconds / DAY);
  const h = Math.floor((seconds % DAY) / HOUR);
  const m = Math.floor((seconds % HOUR) / 60);
  if (d > 0) return `${d}d ${h}h`;
  return h > 0 ? `${h}h ${m.toString().padStart(2, "0")}m` : `${m}m`;
};
