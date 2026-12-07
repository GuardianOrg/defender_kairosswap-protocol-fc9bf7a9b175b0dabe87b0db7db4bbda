/**
 * Run: pnpm test:predict
 *
 * quoteSide against a cumulative book built with the real bookMath: a day's series with 6 hours left, the rate now
 * 3.98%, 50,000 USDC offered at 4.76% and 500,000 bid at 4.74%, with a 2 bp taker fee (Up profits past 4.78% and
 * Down past 4.72%, the card the founder described). Each return is checked against the position settled directly: its payoff at the index
 * the rate now would reach by expiry, less the fee, over what it ties up.
 */
import {
  MAX_TAKES,
  QUOTE_BUDGET,
  bestSpread,
  formatSignedPct,
  previewTakes,
  quoteSide,
  reachableLiquidity,
} from "./predictQuote";
import type { OrderBookData } from "~~/app/orderbook/_components/useOrderBook";
import { MAX_FILLS, type Order, RAY, type Series, Side, WAD, YEAR, bookMath, payoff } from "~~/utils/rateOrderBook";

let failures = 0;
const check = (name: string, ok: boolean, detail: unknown) => {
  if (!ok) failures++;
  console.log(
    `${ok ? "PASS" : "FAIL"} ${name}: ${JSON.stringify(detail, (_, v) => (typeof v === "bigint" ? `${v}` : v))}`,
  );
};
const near = (got: number, want: number, tolerance: number) => Math.abs(got - want) <= tolerance;
// The fee is charged in whole USDC units, so a break-even read back from it lands within a hair of the exact rate.
const nearRate = (got: bigint, want: bigint) => (got > want ? got - want : want - got) < 10n ** 11n; // 0.001 bp

const USDC = 10n ** 6n;
const HOUR = 3600;
const DAY = 24 * HOUR;
const pct = (p: number) => BigInt(Math.round(p * 1e14)) * 100n; // WAD per year

const math = bookMath("cumulative", 10n ** 14n); // 0.01% ticks
const tick = (p: number) => math.pctTick(p);

const EXPIRY = 20_000 * DAY;
const NOW = EXPIRY - 6 * HOUR;
const RATE_NOW = pct(3.98);
const OPEN_INDEX = 11n * 10n ** 26n; // 1.1 RAY
// 18 hours in at 4%, and a band reaching 8% a year over the day.
const INDEX = OPEN_INDEX + (OPEN_INDEX * pct(4) * 18n * 3600n) / (WAD * YEAR);
const SERIES: Series = {
  openedAt: BigInt(EXPIRY - DAY),
  finalized: false,
  fallbackSettled: false,
  takerFeeRate: pct(0.02),
  makerRebateRate: 0n,
  maxOpenInterest: 10n ** 30n,
  bandCentre: pct(4),
  indexOpen: OPEN_INDEX,
  indexLo: OPEN_INDEX,
  indexHi: OPEN_INDEX + (OPEN_INDEX * pct(8) * BigInt(DAY)) / (WAD * YEAR),
  settlementIndex: 0n,
  indexUnitsPos: 0n,
};

const order = (side: Side, p: number, remaining: bigint, id = 1n): Order => ({
  id,
  owner: "0x0000000000000000000000000000000000000001",
  expiry: BigInt(EXPIRY),
  tick: tick(p),
  side,
  goodTill: 0n,
  remaining,
  lossLo: 0n,
  lossHi: 0n,
});

// Only what quoteSide reads; the rest of a live book's data never reaches it.
const book = (over: Partial<OrderBookData> = {}) =>
  ({
    math,
    series: SERIES,
    index: INDEX,
    maxTick: 10_000,
    currentRate: RATE_NOW,
    now: NOW,
    expiry: EXPIRY,
    minOrderNotional: 100n * USDC,
    fillableAsks: [order(Side.RECEIVE_FIXED, 4.76, 50_000n * USDC)],
    fillableBids: [order(Side.PAY_FIXED, 4.74, 500_000n * USDC)],
    ...over,
  }) as unknown as OrderBookData;

/** The same position settled directly: payoff at the index today's rate reaches by expiry, less the fee, over its cost. */
const settled = (data: OrderBookData, side: Side, notional: bigint) => {
  const tau = math.tau(NOW, EXPIRY);
  const orders = side === Side.PAY_FIXED ? data.fillableAsks : data.fillableBids;
  const empty = { collateral: 0n, fixedCash: 0n, indexUnits: 0n, restingLossLo: 0n, restingLossHi: 0n, claimed: false };
  const p = math.previewTake(side, orders, notional, side === Side.PAY_FIXED ? 10_000 : 0, empty, SERIES, tau, INDEX);
  const cost = math.marginUsed(p.fixedCash, p.indexUnits, SERIES, INDEX, 0n, 0n) + p.fee;
  const atExpiry = INDEX + (INDEX * RATE_NOW * tau) / (WAD * YEAR);
  return { cost, ret: Number(payoff(p.fixedCash, p.indexUnits, atExpiry) - p.fee) / Number(cost), filled: p.filled };
};

// --- Down: the rate now sits 74 bp below its break-even, so it gains while the rate holds ---
{
  const data = book();
  const q = quoteSide(data, "down")!;
  check("down quotes", q !== undefined, q);
  check("down break-even is the bid less the fee (4.72%)", nearRate(q.breakEven, pct(4.72)), q.breakEven);
  check("down edge is +74 bp", nearRate(q.edge, pct(0.74)), q.edge);
  check("down gains while the rate holds", q.returnToEnd > 0, q.returnToEnd);
  // The size it priced: the largest whole-USDC notional whose cost fits the budget, short of the book's depth.
  const size = (() => {
    let lo = 0n;
    let hi = 500_000n;
    const cost = (n: bigint) => settled(data, Side.RECEIVE_FIXED, n * USDC).cost;
    while (lo < hi) {
      const mid = (lo + hi + 1n) / 2n;
      if (cost(mid) <= QUOTE_BUDGET) lo = mid;
      else hi = mid - 1n;
    }
    return lo * USDC;
  })();
  const ref = settled(data, Side.RECEIVE_FIXED, size);
  check("down prices a 10 USDC position", ref.cost <= QUOTE_BUDGET && ref.cost > QUOTE_BUDGET - USDC / 10n, ref.cost);
  check("down return matches the position settled directly", near(q.returnToEnd, ref.ret, 1e-4), {
    quote: q.returnToEnd,
    settled: ref.ret,
  });
  check("down APR is the return over a year", near(q.apr, (q.returnToEnd * 365 * 24) / 6, 1e-6), q.apr);
}

// --- Up: the rate now sits 80 bp below its break-even, so it loses while the rate holds ---
{
  const q = quoteSide(book(), "up")!;
  check("up break-even is the offer plus the fee (4.78%)", nearRate(q.breakEven, pct(4.78)), q.breakEven);
  check("up edge is -80 bp", nearRate(q.edge, -pct(0.8)), q.edge);
  check("up loses while the rate holds", q.returnToEnd < 0, q.returnToEnd);
  // Up's margin is the fall to the floor, so all 50,000 USDC of offers cost less than 10 USDC: the whole book.
  const ref = settled(book(), Side.PAY_FIXED, 50_000n * USDC);
  check("up takes the whole book when the budget reaches past it", ref.cost < QUOTE_BUDGET, ref.cost);
  check("up return matches the position settled directly", near(q.returnToEnd, ref.ret, 1e-4), {
    quote: q.returnToEnd,
    settled: ref.ret,
  });
}

// --- Sizing edges ---
{
  // A budget below the minimum order's cost still quotes, at the minimum order.
  const q = quoteSide(book({ minOrderNotional: 40_000n * USDC }), "down", USDC / 100n);
  const ref = settled(book(), Side.RECEIVE_FIXED, 40_000n * USDC);
  check("a budget under the minimum quotes the minimum order", !!q && near(q.returnToEnd, ref.ret, 1e-4), q);
  // Deeper levels fill at worse prices, so the break-even moves past the best price.
  const deep = book({
    fillableBids: [order(Side.PAY_FIXED, 4.74, 1_000n * USDC, 1n), order(Side.PAY_FIXED, 4.6, 100_000n * USDC, 2n)],
  });
  const dq = quoteSide(deep, "down")!;
  check("a deeper fill averages past the best bid", dq.breakEven < pct(4.72) && dq.breakEven > pct(4.58), dq.breakEven);
}

// --- The settlement band holds the result ---
{
  // At 30% the index would run past the band's top (8% a year over the day) before expiry: the contract settles at
  // indexHi, so the return is what that pays, short of the unbounded projection.
  const hot = book({ currentRate: pct(30) });
  const q = quoteSide(hot, "up")!;
  const tau = math.tau(NOW, EXPIRY);
  const empty = { collateral: 0n, fixedCash: 0n, indexUnits: 0n, restingLossLo: 0n, restingLossHi: 0n, claimed: false };
  // $10 takes all 50,000 USDC of offers (see Up above).
  const p = math.previewTake(Side.PAY_FIXED, hot.fillableAsks, 50_000n * USDC, 10_000, empty, SERIES, tau, INDEX);
  const cost = math.marginUsed(p.fixedCash, p.indexUnits, SERIES, INDEX, 0n, 0n) + p.fee;
  const unbounded = INDEX + (INDEX * pct(30) * tau) / (WAD * YEAR);
  check("the projection passes the band's top", unbounded > SERIES.indexHi, { unbounded, indexHi: SERIES.indexHi });
  const atTop = Number(payoff(p.fixedCash, p.indexUnits, SERIES.indexHi) - p.fee) / Number(cost);
  const past = Number(payoff(p.fixedCash, p.indexUnits, unbounded) - p.fee) / Number(cost);
  check("so the return is what the band's top pays", near(q.returnToEnd, atTop, 1e-9) && q.returnToEnd < past, {
    quote: q.returnToEnd,
    atTop,
    unbounded: past,
  });
}

// --- A funding book: its index adds the funding, a RAY per WAD of it ---
{
  const fmath = bookMath("funding", 10n ** 14n, -pct(50));
  const fIndex = 5n * RAY;
  const day = (RAY * pct(20) * BigInt(DAY)) / (WAD * YEAR);
  const fSeries: Series = { ...SERIES, indexOpen: fIndex, indexLo: fIndex - day, indexHi: fIndex + day };
  const asks = [{ ...order(Side.RECEIVE_FIXED, 0, 1_000n * USDC), tick: fmath.pctTick(10) }];
  const data = book({ math: fmath, series: fSeries, index: fIndex, currentRate: pct(12), fillableAsks: asks });
  const q = quoteSide(data, "up")!;
  const tau = fmath.tau(NOW, EXPIRY);
  const empty = { collateral: 0n, fixedCash: 0n, indexUnits: 0n, restingLossLo: 0n, restingLossHi: 0n, claimed: false };
  const p = fmath.previewTake(Side.PAY_FIXED, asks, 1_000n * USDC, 10_000, empty, fSeries, tau, fIndex);
  const cost = fmath.marginUsed(p.fixedCash, p.indexUnits, fSeries, fIndex, 0n, 0n) + p.fee;
  check("the funding side's 1,000 USDC costs under $10, so the card takes all of it", cost < QUOTE_BUDGET, cost);
  // Paying 10% while 12% holds: 2% a year on 1,000 USDC for 6 hours, less the fee.
  const want = Number((2n * 10n ** 16n * p.filled * tau) / (WAD * YEAR) - p.fee) / Number(cost);
  check("a funding book's return is the funding past its quote", near(q.returnToEnd, want, 1e-6), {
    quote: q.returnToEnd,
    want,
  });
}

// --- A bigger amount walks deeper into the book, so its return follows ---
{
  // 20,000 USDC bids a step apart from 4.74% down: each level past the first fills at a worse price for Down. $10
  // fills a few levels; $1,000 all 80, in three takes.
  const ladder = Array.from({ length: 80 }, (_, i) =>
    order(Side.PAY_FIXED, 4.74 - i * 0.01, 20_000n * USDC, BigInt(i + 1)),
  );
  const data = book({ fillableBids: ladder });
  const small = quoteSide(data, "down", QUOTE_BUDGET)!;
  const large = quoteSide(data, "down", 1_000n * USDC)!;
  check("a larger amount fills deeper, at a worse break-even", large.breakEven < small.breakEven, {
    small: small.breakEven,
    large: large.breakEven,
  });
  check("so its return and APR come down", large.returnToEnd < small.returnToEnd && large.apr < small.apr, {
    small: small.returnToEnd,
    large: large.returnToEnd,
  });
}

// --- previewTakes: one transaction's takes ---
{
  const tau = math.tau(NOW, EXPIRY);
  const empty = { collateral: 0n, fixedCash: 0n, indexUnits: 0n, restingLossLo: 0n, restingLossHi: 0n, claimed: false };
  // Offers a step apart from 4.76% up, 1,000 USDC each; minimum order 100 USDC.
  const ladder = (n: number) =>
    Array.from({ length: n }, (_, i) => order(Side.RECEIVE_FIXED, 4.76 + i * 0.01, 1_000n * USDC, BigInt(i + 1)));
  const takes = (orders: Order[], notional: bigint) =>
    previewTakes(math, Side.PAY_FIXED, orders, notional, 10_000, empty, SERIES, tau, INDEX, 100n * USDC);

  // One take's worth matches previewTake exactly.
  {
    const orders = ladder(10);
    const one = math.previewTake(Side.PAY_FIXED, orders, 5_500n * USDC, 10_000, empty, SERIES, tau, INDEX);
    const t = takes(orders, 5_500n * USDC);
    check(
      "within one take, the same as previewTake",
      t.takes.length === 1 &&
        t.filled === one.filled &&
        t.fee === one.fee &&
        t.avgRate === one.avgRate &&
        t.fixedCash === one.fixedCash &&
        t.indexUnits === one.indexUnits,
      { takes: t.takes.length, filled: t.filled },
    );
  }

  // The whole of a 70-order book: three takes, each from where the last stopped, the same as chaining previewTake.
  {
    const orders = ladder(70);
    const t = takes(orders, 70_000n * USDC);
    check(
      "70 orders: all filled in three takes of 32, 32 and 6",
      t.filled === 70_000n * USDC &&
        t.fills.length === 70 &&
        t.takes.map(x => x.filled / USDC).join() === "32000,32000,6000",
      t.takes,
    );
    let acct = empty;
    let fee = 0n;
    for (let i = 0; i < 3; i++) {
      const p = math.previewTake(
        Side.PAY_FIXED,
        orders.slice(i * 32),
        [32_000n, 32_000n, 6_000n][i] * USDC,
        10_000,
        acct,
        SERIES,
        tau,
        INDEX,
      );
      acct = { ...acct, fixedCash: p.fixedCash, indexUnits: p.indexUnits };
      fee += p.fee;
    }
    check(
      "its position and fee are the three takes'",
      t.fixedCash === acct.fixedCash && t.indexUnits === acct.indexUnits && t.fee === fee,
      {
        fixedCash: [t.fixedCash, acct.fixedCash],
        fee: [t.fee, fee],
      },
    );
    const weighted = orders.reduce((sum, o) => sum + o.remaining * math.tickRate(o.tick), 0n);
    check("its average rate is over every fill", t.avgRate === weighted / t.filled, t.avgRate);
    check("reachableLiquidity: all of a book under 128 orders", reachableLiquidity(orders) === 70_000n * USDC, null);
  }

  // A last take under the book's minimum borrows the last whole order of the one before: both then ask for at least
  // the minimum, and no order is left with a remainder under it (the contract would cancel that).
  {
    const t = takes(ladder(40), 32_050n * USDC);
    check(
      "a 50 USDC remainder takes the 32nd order with it: takes of 31,000 and 1,050",
      t.filled === 32_050n * USDC &&
        t.takes.map(x => x.notional / USDC).join() === "31000,1050" &&
        t.takes.every(x => x.filled === x.notional && x.notional >= 100n * USDC),
      t.takes,
    );
    check("the first take ends on an order's edge: 31 fills, then 2", t.fills.length === 33, t.fills.length);
  }

  // Past one transaction's reach: MAX_TAKES takes of MAX_FILLS fills, and no more.
  {
    const orders = ladder(150);
    const reach = MAX_TAKES * MAX_FILLS;
    const t = takes(orders, 150_000n * USDC);
    check(
      `150 orders: the best ${reach} fill, in ${MAX_TAKES} takes`,
      t.fills.length === reach && t.takes.length === MAX_TAKES,
      {
        fills: t.fills.length,
        takes: t.takes.length,
      },
    );
    check(
      "reachableLiquidity: the best 128 orders",
      reachableLiquidity(orders) === BigInt(reach) * 1_000n * USDC,
      null,
    );
  }
}

// --- Nothing to quote ---
check("no offers: no Up quote", quoteSide(book({ fillableAsks: [] }), "up") === undefined, null);
check("series ended: no quote", quoteSide(book({ now: EXPIRY }), "down") === undefined, null);
check("still loading: no quote", quoteSide(book({ index: undefined }), "down") === undefined, null);

// --- bestSpread ---
{
  const q = (edge: bigint) => ({ breakEven: 0n, edge, returnToEnd: 0, apr: 0 });
  check(
    "best of two sides",
    bestSpread(q(-pct(0.8)), q(pct(0.74))) === pct(0.74),
    bestSpread(q(-pct(0.8)), q(pct(0.74))),
  );
  check("one side quoting", bestSpread(undefined, q(-pct(0.1))) === -pct(0.1), bestSpread(undefined, q(-pct(0.1))));
  check("neither side quoting", bestSpread(undefined, undefined) === null, null);
}

// --- formatSignedPct ---
for (const [share, want] of [
  [0.312, "+31.2%"],
  [-0.04, "−4.0%"],
  [0.0003, "+0.03%"],
  [-0.0003, "−0.03%"],
  [0.00004, "0.00%"],
  [-0.00004, "0.00%"],
  [128.5, "+12,850%"],
  [-1.5, "−150%"],
  [13_000, "+1.3M%"],
] as const)
  check(`formatSignedPct(${share})`, formatSignedPct(share) === want, formatSignedPct(share));

if (failures > 0) {
  console.error(`\n${failures} failed`);
  process.exit(1);
}
console.log("\nAll passed");
