/**
 * Run: pnpm test:protocol-kpis
 */
import type { DailyMetricsPoint, SwapOpenInterval } from "../hooks/useIndexer";
import { ORDER_BOOK_MAKER_ACCOUNT as BOT } from "../order_book_maker";
import {
  type BookFill,
  type BookValuation,
  bookOpenIntervals,
  collateralPriceSource,
  dailyChartPoints,
  monthlyKpis,
  percentChange,
  pointsChange,
  protocolVolumeUsd,
  seriesOpenUnits,
  takeRate,
} from "./protocolKpis";
import { RAY, Side, WAD, fillSeriesId } from "./rateOrderBook";

let failures = 0;
const close = (name: string, got: number | null, want: number, tol = 1e-6) => {
  const ok = got !== null && Math.abs(got - want) <= tol;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${got}, want ${want}`);
};
const show = (value: unknown) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = show(got) === show(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${show(got)}, want ${show(want)}`);
};

const DAY = 86_400;
const at = (month: number, day: number) => Date.UTC(2026, month - 1, day) / 1000;
const USDC = 10n ** 6n;
const NOW = at(10, 16);
const BOOK = "0xbook";
const FUNDING_BOOK = "0xfunding";
const books = new Map<string, BookValuation>([
  [BOOK, { kind: "cumulative", decimals: 6, priceUsd: 1 }],
  [FUNDING_BOOK, { kind: "funding", decimals: 6, priceUsd: 1 }],
]);

/** A fill of `dollars` at index 1.0, whose units then value back to exactly that notional. */
const fill = (over: Partial<BookFill> & { dollars: number }): BookFill => {
  const { dollars, ...rest } = over;
  return {
    book: BOOK,
    expiry: at(12, 1),
    maker: "0xmaker",
    taker: "0xtaker",
    makerSide: Side.PAY_FIXED,
    notional: BigInt(dollars) * USDC,
    indexAtFill: RAY,
    indexUnits: BigInt(dollars) * USDC * WAD,
    fee: 0n,
    rebate: 0n,
    timestamp: at(9, 16),
    ...rest,
  };
};
const unitsOf = (dollars: number) => BigInt(dollars) * USDC * WAD;
const kpis = (
  fills: BookFill[],
  swaps: SwapOpenInterval[] = [],
  daily: DailyMetricsPoint[] = [],
  settled = new Map(),
) => monthlyKpis({ daily, swaps, fills, books, finalizedAt: settled, nowSeconds: NOW });
const swap = (buyer: string, createdTimestamp: number, closedTimestamp: number | null, notionalUsd: number) => ({
  buyer,
  createdTimestamp,
  closedTimestamp,
  notionalUsd,
});

// ── Open interest replay: the contract's indexUnitsPos ──────────────────────
{
  const steps = seriesOpenUnits([
    fill({ dollars: 100, maker: "a", taker: "b", timestamp: 100 }), // a +100, b -100
    fill({ dollars: 40, maker: "c", taker: "a", timestamp: 200 }), // a passes 40 of its position to c
    fill({ dollars: 40, maker: "a", taker: "b", makerSide: Side.RECEIVE_FIXED, timestamp: 300 }), // a 20, c 40, b -60
    fill({ dollars: 20, maker: "b", taker: "a", timestamp: 400 }), // a closes: b -40, c 40
    fill({ dollars: 40, maker: "b", taker: "c", timestamp: 500 }), // both close to flat
  ]);
  eq(
    "a transfer keeps open interest, a partial close reduces it, a full close clears it",
    steps.map(s => s.openUnits),
    [unitsOf(100), unitsOf(100), unitsOf(60), unitsOf(40), 0n],
  );

  const shuffled = seriesOpenUnits([
    fill({ dollars: 40, maker: "c", taker: "a", timestamp: 100 }),
    fill({ dollars: 100, maker: "a", taker: "b", timestamp: 100, indexAtFill: 2n * RAY }),
  ]);
  eq("fills in one timestamp make one step", shuffled.length, 1);
  eq("its open interest does not depend on their order", shuffled[0].openUnits, unitsOf(100));
  eq("it keeps the last fill's index", shuffled[0].index, 2n * RAY);
}

// ── Intervals ───────────────────────────────────────────────────────────────
{
  const first = fill({ dollars: 100, maker: "a", taker: "b", timestamp: 100, expiry: 1000 });
  const second = fill({ dollars: 50, maker: "c", taker: "d", timestamp: 200, expiry: 1000, indexAtFill: 2n * RAY });
  const other = fill({ dollars: 10, maker: "a", taker: "b", timestamp: 150, expiry: 2000 });
  const intervals = bookOpenIntervals([first, second, other], books, new Map([[fillSeriesId(first), 900]]));
  eq("an interval runs to the next fill, the last to settlement", intervals.slice(0, 2), [
    { createdTimestamp: 100, closedTimestamp: 200, notionalUsd: 100 },
    { createdTimestamp: 200, closedTimestamp: 900, notionalUsd: 300 }, // 150 of units at index 2.0
  ]);
  eq("an unsettled series' last interval stays open", intervals[2].closedTimestamp, null);

  const funding = fill({ dollars: 25, book: FUNDING_BOOK, indexAtFill: 7n * RAY });
  close(
    "a funding position's notional ignores the index",
    bookOpenIntervals([funding], books, new Map())[0].notionalUsd,
    25,
  );
  eq(
    "a fill on an unscoped book is left out",
    bookOpenIntervals([fill({ dollars: 1, book: "0xother" })], books, new Map()),
    [],
  );
}

// ── Monthly KPIs ────────────────────────────────────────────────────────────
{
  const makerFill = fill({
    dollars: 100,
    maker: BOT,
    taker: "alice",
    timestamp: at(9, 16),
    expiry: at(9, 16) + 73 * DAY, // a fifth of a year
    fee: USDC,
    rebate: USDC / 4n,
  });
  const peerFill = fill({
    dollars: 50,
    maker: "bob",
    taker: "alice",
    makerSide: Side.RECEIVE_FIXED,
    timestamp: at(10, 1),
    expiry: makerFill.expiry,
  });
  const swaps = [swap("Alice", at(9, 1), at(9, 16), 40), swap("carol", at(10, 2), null, 10)];
  const point = (date: string, notional: number, weighted: number, fees: number, creation: number) =>
    ({
      date,
      totalVolumeUsd: notional,
      weightedVolumeUsd: weighted,
      totalProtocolFeesUsd: fees,
      totalCreationFeesUsd: creation,
    }) as DailyMetricsPoint;
  const daily = [point("2026-09-01", 40, 4, 1, 2), point("2026-10-02", 50, 5, 1.5, 2)];

  const months = kpis([makerFill, peerFill], swaps, daily);
  eq(
    "months run from launch through the current one",
    months.map(m => [m.month, m.toDate]),
    [
      ["2026-09", false],
      ["2026-10", true],
    ],
  );
  const [sep, oct] = months;

  close("book revenue is the fee net of the rebate", sep.books.revenueUsd, 0.75);
  close("book notional", sep.books.notionalUsd, 100);
  close("a fill's weight uses its remaining term", sep.books.weightedUsd, 20);
  close("book take rate", takeRate(sep.books), 0.0375);
  close("swap revenue is protocol fees, without creation fees", sep.swaps.revenueUsd, 1);
  close("swap revenue is the month's increase", oct.swaps.revenueUsd, 0.5);
  close("swap notional is the month's increase", oct.swaps.notionalUsd, 10);
  close("swap take rate", takeRate(sep.swaps), 0.25);
  close("a later month's take rate", takeRate(oct.swaps), 0.5);
  close("total take rate", takeRate(sep.total), 1.75 / 24);
  close("total revenue", sep.total.revenueUsd, 1.75);

  close("book open interest is time-weighted over the month", sep.books.averageOpenInterestUsd, 50);
  close("the current month averages over its elapsed part", oct.books.averageOpenInterestUsd, 100);
  close("swap open interest closes with the swap", sep.swaps.averageOpenInterestUsd, 20);
  close("open swap counted to date", oct.swaps.averageOpenInterestUsd, (10 * 14) / 15);
  close("total open interest", sep.total.averageOpenInterestUsd, 70);

  eq("the bot is not a trader", sep.books.traders, 1);
  eq("an outside maker and a taker are both traders", oct.books.traders, 2);
  eq("a first-time book trader is new", oct.books.newTraders, 1);
  eq("an earlier book trader returns", oct.books.returningTraders, 1);
  eq("a swap buyer in two products counts once, whatever the case", sep.total.traders, 1);
  eq("the total counts each trader once", oct.total.traders, 3);
  eq("the total's new traders", oct.total.newTraders, 2);
  eq("the total's returning traders", oct.total.returningTraders, 1);
  close("the bot's share of book volume", sep.botMadeShare, 1);
  close("no bot share of a peer fill", oct.botMadeShare, 0);

  const settled = kpis([makerFill], [], [], new Map([[fillSeriesId(makerFill), at(9, 21)]]))[0];
  close("settlement ends open interest", settled.books.averageOpenInterestUsd, (100 * 5) / 30);

  const empty = kpis([], [], [])[0];
  eq(
    "an empty month has no share",
    [empty.total.topFiveShare, empty.botMadeShare, takeRate(empty.total)],
    [null, null, null],
  );
}

// ── Concentration ───────────────────────────────────────────────────────────
{
  const six = ["t1", "t2", "t3", "t4", "t5", "t6"].map(taker => fill({ dollars: 10, maker: BOT, taker }));
  close("top five of six equal traders", kpis(six)[0].books.topFiveShare, 5 / 6);
  const whale = [fill({ dollars: 500, maker: BOT, taker: "whale" }), ...six];
  close("a whale dominates", kpis(whale)[0].books.topFiveShare, 540 / 560);
  close(
    "each side of a peer fill is credited",
    kpis([fill({ dollars: 10, maker: "a", taker: "b" })])[0].books.topFiveShare,
    1,
  );
}

// ── Scope ───────────────────────────────────────────────────────────────────
{
  const months = kpis([fill({ dollars: 10, book: "0xkusd", maker: "a", taker: "b" })]);
  eq("a book out of scope reaches no figure", [months[0].books.notionalUsd, months[0].books.traders], [0, 0]);
}

// ── Daily charts ────────────────────────────────────────────────────────────
{
  const day = (d: number) => at(10, d);
  const swapPoint = (timestamp: number, openInterestUsd: number, weightedVolumeUsd: number, fees: number) =>
    ({
      dayTimestamp: timestamp,
      openInterestUsd,
      weightedVolumeUsd,
      totalProtocolFeesUsd: fees,
      totalCreationFeesUsd: 100,
    }) as DailyMetricsPoint;
  const NOW_DAY = day(5) + 3_600;
  const early = fill({
    dollars: 100,
    maker: BOT,
    taker: "alice",
    timestamp: day(2) + 10,
    expiry: day(2) + 10 + 73 * DAY,
    fee: USDC,
    rebate: USDC / 4n,
  });
  const later = fill({ dollars: 50, maker: "bob", taker: "alice", timestamp: day(3) + 10, expiry: early.expiry });
  const points = (over: Partial<Parameters<typeof dailyChartPoints>[0]> = {}) =>
    dailyChartPoints({
      daily: [swapPoint(day(1), 500, 5, 2), swapPoint(day(2), 600, 6, 3)],
      swapUserFirstDay: new Map([
        ["alice", day(1)],
        ["carol", day(4)],
      ]),
      fills: [early, later],
      books,
      finalizedAt: new Map([[fillSeriesId(early), day(4) + 100]]),
      nowSeconds: NOW_DAY,
      ...over,
    });
  const series = points();

  eq(
    "days run from the first activity through today",
    series.map(p => p.date),
    ["2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05"],
  );
  eq("the swap series carries past its last day", series.at(-1)!.swapOpenInterestUsd, 600);
  eq("books are zero before their first fill", series[0].bookWeightedUsd, 0);
  close("book revenue is a running total", series.at(-1)!.bookRevenueUsd, 0.75);
  close("book weighted volume is a running total", series.at(-1)!.bookWeightedUsd, 20 + (50 * 72) / 365);
  close("revenue sums swap fees, creation fees and book fees", series.at(-1)!.protocolRevenueUsd, 103.75);
  close("swap fees and creation fees stay separate", series.at(-1)!.swapFeesUsd, 3);
  eq(
    "book open interest opens, then closes at settlement, never below zero",
    series.map(p => p.bookOpenInterestUsd),
    [0, 100, 150, 0, 0],
  );
  eq(
    "users: a swap user who trades books counts once, on their first day, and the bot never",
    series.map(p => p.uniqueUsers),
    [1, 1, 2, 3, 3],
  );

  const octoberKpis = monthlyKpis({
    daily: [],
    swaps: [],
    fills: [early, later],
    books,
    finalizedAt: new Map(),
    nowSeconds: NOW_DAY,
  }).at(-1)!;
  close(
    "the charts' book revenue agrees with the KPI table",
    series.at(-1)!.bookRevenueUsd,
    octoberKpis.books.revenueUsd,
  );
  close(
    "the charts' book volume agrees with the KPI table",
    series.at(-1)!.bookWeightedUsd,
    octoberKpis.books.weightedUsd,
  );

  const booksOnly = points({ daily: [], swapUserFirstDay: new Map() });
  eq("a chain with only books still gets a series", booksOnly[0].date, "2026-10-02");
  eq("its swap figures are zero", [booksOnly[0].swapOpenInterestUsd, booksOnly[0].swapFeesUsd], [0, 0]);
  const userFirst = points({ daily: [], fills: [], swapUserFirstDay: new Map([["lp", day(1)]]) });
  eq("a user active before any other series still counts", userFirst.at(-1)!.uniqueUsers, 1);
  eq("nothing anywhere makes no points", points({ daily: [], fills: [], swapUserFirstDay: new Map() }), []);
  eq(
    "a book out of scope adds nothing",
    points({ fills: [fill({ dollars: 10, book: "0xkusd", maker: "dave", taker: "erin", timestamp: day(2) })] }).at(-1)!
      .uniqueUsers,
    2,
  );
}

// ── Month-on-month change ───────────────────────────────────────────────────
{
  eq("a rise", percentChange(150, 100), { text: "+50.0%", direction: "up" });
  eq("a fall", percentChange(25, 100), { text: "-75.0%", direction: "down" });
  eq("a fall to nothing", percentChange(0, 100), { text: "-100.0%", direction: "down" });
  eq("a change that rounds to nothing is flat, unsigned", percentChange(100.01, 100), {
    text: "0.0%",
    direction: "flat",
  });
  eq("a small fall that rounds to nothing is flat too", percentChange(99.99, 100), { text: "0.0%", direction: "flat" });
  eq("no previous month, no change", percentChange(100, undefined), null);
  eq("nothing last month to compare against, no change", percentChange(100, 0), null);
  eq("a ratio moves in points", pointsChange(0.5, 0.25, 1), { text: "+25.0 pp", direction: "up" });
  eq("to the digits it shows", pointsChange(0.00025, 0.0005, 3), { text: "-0.025 pp", direction: "down" });
  eq("an unchanged ratio is flat", pointsChange(0, 0, 3), { text: "0.000 pp", direction: "flat" });
  eq("no ratio this month, no change", pointsChange(null, 0.5, 1), null);
  eq("no ratio last month, no change", pointsChange(0.5, null, 1), null);
  eq("no previous month, no ratio change", pointsChange(0.5, undefined, 1), null);
}

// ── Collateral price ────────────────────────────────────────────────────────
{
  eq(
    "Base USDC, which has no swap market, reads Ethereum USDC's snapshot",
    collateralPriceSource("base", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"),
    { chain: "mainnet", token: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" },
  );
  eq("any other collateral reads its own", collateralPriceSource("base", "0xother"), {
    chain: "base",
    token: "0xother",
  });
}

// ── Protocol-wide volume ────────────────────────────────────────────────────
{
  const LISTED = "0xusdc";
  const listed = (chain: string, token: string) => chain === "mainnet" && token.toLowerCase() === LISTED;
  const marketIdsByChain = new Map([
    ["mainnet", new Set(["0xlive", "0xretired"])],
    ["sepolia", new Set(["0xtest"])],
  ]);
  const markets = [
    { chain: "mainnet", marketId: "0xLIVE", swapToken: "0xUSDC" },
    { chain: "mainnet", marketId: "0xretired", swapToken: LISTED },
    { chain: "mainnet", marketId: "0xunlisted", swapToken: LISTED },
    { chain: "mainnet", marketId: "0xkusd", swapToken: "0xkusd" },
    { chain: "sepolia", marketId: "0xtest", swapToken: LISTED },
  ];
  const daily = [
    { chain: "mainnet", marketId: "0xlive", volumeOpenedUsd: 100 },
    { chain: "mainnet", marketId: "0xlive", volumeOpenedUsd: 50 },
    { chain: "mainnet", marketId: "0xretired", volumeOpenedUsd: 25 },
    { chain: "mainnet", marketId: "0xunlisted", volumeOpenedUsd: 1000 },
    { chain: "mainnet", marketId: "0xkusd", volumeOpenedUsd: 1000 },
    { chain: "sepolia", marketId: "0xtest", volumeOpenedUsd: 1000 },
    { chain: "base", marketId: "0xlive", volumeOpenedUsd: 1000 },
  ];
  const fills = [
    { book: BOOK, notional: 10n * USDC },
    { book: "0xBOOK", notional: 5n * USDC },
    { book: FUNDING_BOOK, notional: 2n * USDC },
    { book: "0xkusdbook", notional: 1000n * USDC },
  ];
  const volume = protocolVolumeUsd({ marketIdsByChain, markets, daily, fills, books, listed });
  close("swaps: allowlisted and retired markets on a listed token, any id case", volume.swapsUsd, 175);
  close("books: every listed book's fills, any address case; an unlisted book's are left out", volume.booksUsd, 17);
  eq(
    "no markets row, no swap volume",
    protocolVolumeUsd({ marketIdsByChain, markets: [], daily, fills: [], books, listed }),
    { swapsUsd: 0, booksUsd: 0 },
  );

  let threw = false;
  try {
    protocolVolumeUsd({
      marketIdsByChain,
      markets,
      daily,
      fills,
      books: new Map([[BOOK, { kind: "cumulative", decimals: 6, priceUsd: 0 }]]),
      listed,
    });
  } catch {
    threw = true;
  }
  eq("a listed book with fills and no price withholds the figure", threw, true);
}

if (failures > 0) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
console.log("All protocol KPI tests passed");
