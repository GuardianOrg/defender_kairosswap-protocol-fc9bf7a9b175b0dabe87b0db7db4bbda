import type { DailyMetricsPoint, SwapOpenInterval } from "../hooks/useIndexer";
import { ORDER_BOOK_MAKER_ACCOUNT } from "../order_book_maker";
import { type BookKind, DAY, Side, YEAR, fillSeriesId, notionalOfUnits } from "./rateOrderBook";
import { BASE_TOKENS, MAINNET_TOKENS } from "./walletPositions/tokens";
import { formatUnits } from "viem";

/** First month of the monthly figures (UTC, "YYYY-MM"): mainnet launch. */
const MONTHLY_START = "2026-09";

/** The start of the UTC day a unix time falls in. */
export const toDayBucket = (timestamp: number) => timestamp - (timestamp % DAY);

/** The indexer snapshots only tokens its swap handlers price, so a collateral with no swap market reads the same asset's. */
const COLLATERAL_PRICE_SOURCES = new Map([
  [
    `base-${BASE_TOKENS.USDC.address.toLowerCase()}`,
    { chain: "mainnet", token: MAINNET_TOKENS.USDC.address.toLowerCase() },
  ],
]);

/** The indexer price snapshot that values a book's collateral. `chain` is an indexer chain name, `token` lowercased. */
export const collateralPriceSource = (chain: string, token: string) =>
  COLLATERAL_PRICE_SOURCES.get(`${chain}-${token}`) ?? { chain, token };

/** An indexed order book fill. Amounts are in the book's collateral units; `indexUnits` is a magnitude. */
export interface BookFill {
  book: string;
  expiry: number;
  maker: string;
  taker: string;
  makerSide: number;
  notional: bigint;
  indexAtFill: bigint;
  indexUnits: bigint;
  fee: bigint;
  rebate: bigint;
  timestamp: number;
}

/** What it takes to value a book's amounts: its kind, and its collateral's decimals and current price. */
export interface BookValuation {
  kind: BookKind;
  decimals: number;
  priceUsd: number;
}

export interface ProductKpis {
  /** What trading earns the protocol: market creation fees, a charge for listing a market, are left out. */
  revenueUsd: number;
  notionalUsd: number;
  weightedUsd: number;
  averageOpenInterestUsd: number;
  traders: number;
  newTraders: number;
  returningTraders: number;
  /** The top five traders' share of notional; null with no volume. */
  topFiveShare: number | null;
}

export interface MonthlyKpis {
  month: string;
  label: string;
  /** The current month, still accumulating. */
  toDate: boolean;
  swaps: ProductKpis;
  books: ProductKpis;
  /** Sums, except that a trader on both products counts once. */
  total: ProductKpis;
  /** The share of book notional the bot made; null with no book volume. */
  botMadeShare: number | null;
}

/** Revenue per dollar of tenor-weighted volume; null with no volume. */
export const takeRate = (kpis: ProductKpis) => (kpis.weightedUsd > 0 ? kpis.revenueUsd / kpis.weightedUsd : null);

/** A figure's change on the month before, as shown. `flat` when it rounds to nothing. */
export interface MonthChange {
  text: string;
  direction: "up" | "down" | "flat";
}

const signedChange = (change: number, digits: number, unit: string): MonthChange => {
  const rounded = Number(change.toFixed(digits));
  if (rounded === 0) return { text: `${(0).toFixed(digits)}${unit}`, direction: "flat" };
  return {
    text: `${rounded > 0 ? "+" : ""}${rounded.toFixed(digits)}${unit}`,
    direction: rounded > 0 ? "up" : "down",
  };
};

/** A dollar or count figure's change in percent; null with no previous month, or nothing in it to compare against. */
export const percentChange = (current: number, previous: number | undefined): MonthChange | null =>
  previous === undefined || previous === 0
    ? null
    : signedChange(((current - previous) / Math.abs(previous)) * 100, 1, "%");

/** A ratio's change in percentage points, to `digits` as the ratio is shown; null when either month has no ratio. */
export const pointsChange = (
  current: number | null,
  previous: number | null | undefined,
  digits: number,
): MonthChange | null =>
  current === null || previous === null || previous === undefined
    ? null
    : signedChange((current - previous) * 100, digits, " pp");

export const bookUsd = ({ decimals, priceUsd }: BookValuation, raw: bigint) =>
  Number(formatUnits(raw, decimals)) * priceUsd;

export interface ProtocolVolume {
  /** Σ `marketMetricsDaily.volumeOpenedUsd`: each swap's notional, valued by the indexer when it opened. */
  swapsUsd: number;
  /** Σ each order book fill's notional, valued at its collateral's current price. */
  booksUsd: number;
}

/**
 * Lifetime volume across chains. Swaps: the daily rows of the markets in `marketIdsByChain` (indexer chain name →
 * lowercased ids) whose swap token `listed` accepts on their own chain, as `markets` records it; a market with no
 * `markets` row does not count. Books: each fill's notional at its book's valuation, for the books in `books`. Throws on
 * a fill whose collateral has no price, since leaving it out would under-report.
 */
export function protocolVolumeUsd({
  marketIdsByChain,
  markets,
  daily,
  fills,
  books,
  listed,
}: {
  marketIdsByChain: ReadonlyMap<string, ReadonlySet<string>>;
  markets: readonly { chain: string; marketId: string; swapToken: string }[];
  daily: readonly { chain: string; marketId: string; volumeOpenedUsd: number }[];
  fills: readonly Pick<BookFill, "book" | "notional">[];
  books: ReadonlyMap<string, BookValuation>;
  listed: (chain: string, token: string) => boolean;
}): ProtocolVolume {
  const marketKey = (chain: string, marketId: string) => `${chain.toLowerCase()}-${marketId.toLowerCase()}`;
  const counted = new Set(
    markets
      .filter(
        ({ chain, marketId, swapToken }) =>
          marketIdsByChain.get(chain.toLowerCase())?.has(marketId.toLowerCase()) && listed(chain, swapToken),
      )
      .map(({ chain, marketId }) => marketKey(chain, marketId)),
  );
  let swapsUsd = 0;
  for (const row of daily) {
    if (counted.has(marketKey(row.chain, row.marketId))) swapsUsd += Number(row.volumeOpenedUsd) || 0;
  }

  let booksUsd = 0;
  for (const fill of fills) {
    const valuation = books.get(fill.book.toLowerCase());
    if (!valuation) continue;
    if (!(valuation.priceUsd > 0)) throw new Error(`No price for the collateral of book ${fill.book}`);
    booksUsd += bookUsd(valuation, fill.notional);
  }
  return { swapsUsd, booksUsd };
}

/**
 * A series' open interest after each moment it traded: the book's `indexUnitsPos`, the sum of positive account
 * positions, rebuilt from its fills. `index` is the last fill's at that moment. Positions are sums, so the order of
 * fills within one timestamp does not change the result.
 */
export function seriesOpenUnits(fills: readonly BookFill[]) {
  const positions = new Map<string, bigint>();
  let openUnits = 0n;
  const move = (account: string, delta: bigint) => {
    const before = positions.get(account) ?? 0n;
    const after = before + delta;
    positions.set(account, after);
    openUnits += (after > 0n ? after : 0n) - (before > 0n ? before : 0n);
  };

  const steps: { timestamp: number; openUnits: bigint; index: bigint }[] = [];
  for (const fill of [...fills].sort((a, b) => a.timestamp - b.timestamp)) {
    const makerDelta = fill.makerSide === Side.RECEIVE_FIXED ? -fill.indexUnits : fill.indexUnits;
    move(fill.maker, makerDelta);
    move(fill.taker, -makerDelta);
    const last = steps.at(-1);
    if (last?.timestamp === fill.timestamp) {
      last.openUnits = openUnits;
      last.index = fill.indexAtFill;
    } else {
      steps.push({ timestamp: fill.timestamp, openUnits, index: fill.indexAtFill });
    }
  }
  return steps;
}

/**
 * The books' open interest as intervals, one per gap between a series' fills, ending at its settlement (null while
 * unsettled). Valued at the index of the fill that starts the interval.
 */
export function bookOpenIntervals(
  fills: readonly BookFill[],
  books: ReadonlyMap<string, BookValuation>,
  finalizedAt: ReadonlyMap<string, number | null>,
): Omit<SwapOpenInterval, "buyer">[] {
  const bySeries = new Map<string, BookFill[]>();
  for (const fill of fills) {
    const id = fillSeriesId(fill);
    const seriesFills = bySeries.get(id);
    if (seriesFills) seriesFills.push(fill);
    else bySeries.set(id, [fill]);
  }

  return [...bySeries.entries()].flatMap(([id, seriesFills]) => {
    const valuation = books.get(seriesFills[0].book);
    if (!valuation) return [];
    const steps = seriesOpenUnits(seriesFills);
    return steps.map((step, i) => ({
      createdTimestamp: step.timestamp,
      closedTimestamp: steps[i + 1]?.timestamp ?? finalizedAt.get(id) ?? null,
      notionalUsd: bookUsd(valuation, notionalOfUnits(valuation.kind, step.openUnits, step.index)),
    }));
  });
}

const monthOf = (timestamp: number) => new Date(timestamp * 1000).toISOString().slice(0, 7);

/** What one fill adds to a book's flows. Its term is what remains of its series when it fills. */
const fillFlow = (fill: BookFill, valuation: BookValuation) => {
  const notional = bookUsd(valuation, fill.notional);
  return {
    revenue: bookUsd(valuation, fill.fee - fill.rebate),
    notional,
    weighted: (notional * Math.max(0, fill.expiry - fill.timestamp)) / Number(YEAR),
  };
};

/** The accounts a fill counts as traders: both sides, less the bot. */
const fillTraders = (fill: BookFill) =>
  [fill.maker, fill.taker].filter(account => account !== ORDER_BOOK_MAKER_ACCOUNT);

const NO_TRADERS = { traders: 0, newTraders: 0, returningTraders: 0, topFiveShare: null };

type Trade = { account: string; timestamp: number; notionalUsd: number };

/** Each month's trader counts and concentration. A trader is new in the month of their first trade among `trades`. */
function traderKpisByMonth(trades: readonly Trade[]) {
  const firstMonth = new Map<string, string>();
  const volumeByMonth = new Map<string, Map<string, number>>();
  for (const { account, timestamp, notionalUsd } of trades) {
    const month = monthOf(timestamp);
    const first = firstMonth.get(account);
    if (!first || month < first) firstMonth.set(account, month);
    const volumes = volumeByMonth.get(month) ?? new Map<string, number>();
    volumes.set(account, (volumes.get(account) ?? 0) + notionalUsd);
    volumeByMonth.set(month, volumes);
  }

  const kpis = new Map<string, Pick<ProductKpis, "traders" | "newTraders" | "returningTraders" | "topFiveShare">>();
  for (const [month, volumes] of volumeByMonth) {
    const accounts = [...volumes.keys()];
    const newTraders = accounts.filter(account => firstMonth.get(account) === month).length;
    const sorted = [...volumes.values()].sort((a, b) => b - a);
    const volume = sorted.reduce((sum, v) => sum + v, 0);
    const topFive = sorted.slice(0, 5).reduce((sum, v) => sum + v, 0);
    kpis.set(month, {
      traders: accounts.length,
      newTraders,
      returningTraders: accounts.length - newTraders,
      topFiveShare: volume > 0 ? topFive / volume : null,
    });
  }
  return kpis;
}

/** Time-weighted over the window: each interval contributes notional × the part of the window it was open. */
function averageOpen(
  intervals: readonly Omit<SwapOpenInterval, "buyer">[],
  start: number,
  end: number,
  nowSeconds: number,
) {
  if (end <= start) return 0;
  let weighted = 0;
  for (const { createdTimestamp, closedTimestamp, notionalUsd } of intervals) {
    const openSeconds = Math.min(closedTimestamp ?? nowSeconds, end) - Math.max(createdTimestamp, start);
    if (openSeconds > 0) weighted += notionalUsd * openSeconds;
  }
  return weighted / (end - start);
}

/**
 * Calendar-month (UTC) KPIs for swaps and order books, from MONTHLY_START through the current month (to date). A month
 * with no activity still gets zeros.
 *
 * Swap volume and revenue come from the daily series, which is cumulative, so each day contributes its increase over
 * the day before. The bot is not a trader on either side of a fill, but its fills stay in volume and open interest: its
 * counterparty is a real position.
 */
export function monthlyKpis({
  daily,
  swaps,
  fills: allFills,
  books,
  finalizedAt,
  nowSeconds,
}: {
  daily: readonly DailyMetricsPoint[];
  swaps: readonly SwapOpenInterval[];
  fills: readonly BookFill[];
  books: ReadonlyMap<string, BookValuation>;
  finalizedAt: ReadonlyMap<string, number | null>;
  nowSeconds: number;
}): MonthlyKpis[] {
  const fills = allFills.filter(fill => books.has(fill.book));
  const NO_FLOW = { revenue: 0, notional: 0, weighted: 0 };
  const flows = new Map<string, { swaps: typeof NO_FLOW; books: typeof NO_FLOW; botMade: number }>();
  const flowsOf = (month: string) => {
    let flow = flows.get(month);
    if (!flow) {
      flow = { swaps: { ...NO_FLOW }, books: { ...NO_FLOW }, botMade: 0 };
      flows.set(month, flow);
    }
    return flow;
  };

  let prev = NO_FLOW;
  for (const point of daily) {
    const now = {
      revenue: point.totalProtocolFeesUsd,
      notional: point.totalVolumeUsd,
      weighted: point.weightedVolumeUsd,
    };
    const { swaps: flow } = flowsOf(point.date.slice(0, 7));
    flow.revenue += now.revenue - prev.revenue;
    flow.notional += now.notional - prev.notional;
    flow.weighted += now.weighted - prev.weighted;
    prev = now;
  }

  const bookTrades: Trade[] = [];
  for (const fill of fills) {
    const { revenue, notional: notionalUsd, weighted } = fillFlow(fill, books.get(fill.book)!);
    const flow = flowsOf(monthOf(fill.timestamp));
    flow.books.revenue += revenue;
    flow.books.notional += notionalUsd;
    flow.books.weighted += weighted;
    if (fill.maker === ORDER_BOOK_MAKER_ACCOUNT) flow.botMade += notionalUsd;
    for (const account of fillTraders(fill)) bookTrades.push({ account, timestamp: fill.timestamp, notionalUsd });
  }
  const swapTrades = swaps.map(swap => ({
    account: swap.buyer.toLowerCase(),
    timestamp: swap.createdTimestamp,
    notionalUsd: swap.notionalUsd,
  }));

  const swapTraders = traderKpisByMonth(swapTrades);
  const bookTraders = traderKpisByMonth(bookTrades);
  const totalTraders = traderKpisByMonth([...swapTrades, ...bookTrades]);
  const bookIntervals = bookOpenIntervals(fills, books, finalizedAt);

  const months: MonthlyKpis[] = [];
  const currentMonth = monthOf(nowSeconds);
  for (
    let d = new Date(`${MONTHLY_START}-01T00:00:00Z`);
    d.toISOString().slice(0, 7) <= currentMonth;
    d.setUTCMonth(d.getUTCMonth() + 1)
  ) {
    const month = d.toISOString().slice(0, 7);
    const start = d.getTime() / 1000;
    const end = Math.min(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 1000, nowSeconds);
    const flow = flowsOf(month);
    const swapsKpis: ProductKpis = {
      revenueUsd: flow.swaps.revenue,
      notionalUsd: flow.swaps.notional,
      weightedUsd: flow.swaps.weighted,
      averageOpenInterestUsd: averageOpen(swaps, start, end, nowSeconds),
      ...(swapTraders.get(month) ?? NO_TRADERS),
    };
    const booksKpis: ProductKpis = {
      revenueUsd: flow.books.revenue,
      notionalUsd: flow.books.notional,
      weightedUsd: flow.books.weighted,
      averageOpenInterestUsd: averageOpen(bookIntervals, start, end, nowSeconds),
      ...(bookTraders.get(month) ?? NO_TRADERS),
    };
    months.push({
      month,
      label: d.toLocaleString(undefined, { month: "short", year: "numeric", timeZone: "UTC" }),
      toDate: month === currentMonth,
      swaps: swapsKpis,
      books: booksKpis,
      total: {
        revenueUsd: swapsKpis.revenueUsd + booksKpis.revenueUsd,
        notionalUsd: swapsKpis.notionalUsd + booksKpis.notionalUsd,
        weightedUsd: swapsKpis.weightedUsd + booksKpis.weightedUsd,
        averageOpenInterestUsd: swapsKpis.averageOpenInterestUsd + booksKpis.averageOpenInterestUsd,
        ...(totalTraders.get(month) ?? NO_TRADERS),
      },
      botMadeShare: flow.books.notional > 0 ? flow.botMade / flow.books.notional : null,
    });
  }
  return months;
}

/** One UTC day of the charts: running totals, except open interest, which stands as of the end of the day. */
export interface DailyChartPoint {
  date: string;
  dayTimestamp: number;
  swapOpenInterestUsd: number;
  bookOpenInterestUsd: number;
  swapWeightedUsd: number;
  bookWeightedUsd: number;
  swapFeesUsd: number;
  creationFeesUsd: number;
  bookRevenueUsd: number;
  protocolRevenueUsd: number;
  /** Distinct wallets so far that traded swaps or order books, or provided liquidity. The bot is not one. */
  uniqueUsers: number;
}

/**
 * The swaps' daily series with the order books added, from the first day either has activity through today. A book's
 * open interest is built like a swap's: an interval's notional enters the day it starts and leaves the day it ends.
 */
export function dailyChartPoints({
  daily,
  swapUserFirstDay,
  fills: allFills,
  books,
  finalizedAt,
  nowSeconds,
}: {
  daily: readonly DailyMetricsPoint[];
  /** Each swap buyer's and LP's first active day, by lowercased address. */
  swapUserFirstDay: ReadonlyMap<string, number>;
  fills: readonly BookFill[];
  books: ReadonlyMap<string, BookValuation>;
  finalizedAt: ReadonlyMap<string, number | null>;
  nowSeconds: number;
}): DailyChartPoint[] {
  const add = (map: Map<number, number>, day: number, value: number) => map.set(day, (map.get(day) ?? 0) + value);

  const fills = allFills.filter(fill => books.has(fill.book));
  const revenueByDay = new Map<number, number>();
  const weightedByDay = new Map<number, number>();
  const userFirstDay = new Map(swapUserFirstDay);
  for (const fill of fills) {
    const day = toDayBucket(fill.timestamp);
    const { revenue, weighted } = fillFlow(fill, books.get(fill.book)!);
    add(revenueByDay, day, revenue);
    add(weightedByDay, day, weighted);
    for (const account of fillTraders(fill)) {
      userFirstDay.set(account, Math.min(userFirstDay.get(account) ?? day, day));
    }
  }
  const openInterestDelta = new Map<number, number>();
  for (const { createdTimestamp, closedTimestamp, notionalUsd } of bookOpenIntervals(fills, books, finalizedAt)) {
    add(openInterestDelta, toDayBucket(createdTimestamp), notionalUsd);
    if (closedTimestamp !== null) add(openInterestDelta, toDayBucket(closedTimestamp), -notionalUsd);
  }
  const newUsersByDay = new Map<number, number>();
  for (const day of userFirstDay.values()) add(newUsersByDay, day, 1);

  const firstDays = [...daily.map(point => point.dayTimestamp), ...newUsersByDay.keys()];
  if (firstDays.length === 0) return [];

  const swapsByDay = new Map(daily.map(point => [point.dayTimestamp, point]));
  const points: DailyChartPoint[] = [];
  let swap: DailyMetricsPoint | undefined;
  let bookOpenInterestUsd = 0;
  let bookRevenueUsd = 0;
  let bookWeightedUsd = 0;
  let uniqueUsers = 0;
  for (let day = Math.min(...firstDays); day <= toDayBucket(nowSeconds); day += DAY) {
    swap = swapsByDay.get(day) ?? swap;
    bookOpenInterestUsd += openInterestDelta.get(day) ?? 0;
    bookRevenueUsd += revenueByDay.get(day) ?? 0;
    bookWeightedUsd += weightedByDay.get(day) ?? 0;
    uniqueUsers += newUsersByDay.get(day) ?? 0;
    const swapFeesUsd = swap?.totalProtocolFeesUsd ?? 0;
    const creationFeesUsd = swap?.totalCreationFeesUsd ?? 0;
    points.push({
      date: new Date(day * 1000).toISOString().slice(0, 10),
      dayTimestamp: day,
      swapOpenInterestUsd: swap?.openInterestUsd ?? 0,
      // Adding and removing the same notionals can leave rounding dust below zero.
      bookOpenInterestUsd: Math.max(0, bookOpenInterestUsd),
      swapWeightedUsd: swap?.weightedVolumeUsd ?? 0,
      bookWeightedUsd,
      swapFeesUsd,
      creationFeesUsd,
      bookRevenueUsd,
      protocolRevenueUsd: swapFeesUsd + creationFeesUsd + bookRevenueUsd,
      uniqueUsers,
    });
  }
  return points;
}
