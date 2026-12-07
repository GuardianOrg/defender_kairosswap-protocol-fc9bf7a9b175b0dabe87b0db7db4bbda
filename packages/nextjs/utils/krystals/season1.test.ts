/**
 * Run: pnpm test:krystals
 */
import { FundingRateOrderBookAbi } from "../../../indexer/abis/FundingRateOrderBookAbi";
import { RateOrderBookAbi } from "../../../indexer/abis/RateOrderBookAbi";
import deployedContracts from "../../contracts/deployedContracts";
import {
  CAP,
  EARLY_TOTAL,
  HOLDER_MIN_WEIGHT,
  type IndexedOrderBooks,
  type IndexedSwapLeg,
  LOSS_MULTIPLIER,
  ORDER_BOOKS,
  PERIODS_PER_WEEK,
  PERIOD_SECONDS,
  SCORED_SOURCES,
  SEASONS,
  type Season1Position,
  WEEK_SECONDS,
  advance,
  bookCatchUp,
  headStartTopUps,
  initialProgress,
  orderBookDepositPositions,
  orderBookKind,
  orderBookPositions,
  payPeriod,
  periodTerms,
  programStatus,
  swapLegPosition,
  weekOfPeriod,
  weekWeights,
  windowWeights,
} from "./season1";
import { INDEXED_CHAIN_IDS } from "~~/utils/orderBookReads";
import { INDEXER_CHAIN_NAMES, chainIdFromIndexerName } from "~~/utils/scaffold-eth/networks";

let failures = 0;
const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = show(got) === show(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${show(got)}, want ${show(want)}`);
};
const near = (name: string, got: number, want: number, eps = 1e-6) => {
  const ok = Math.abs(got - want) <= eps;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${got}, want ${want}`);
};

const K = 10n ** 18n;
const DAY = 86_400;
const T0 = 1_792_540_800; // Wed 21 Oct 2026 00:00 UTC

// ── Cap and seasons ─────────────────────────────────────────────────────────────────────────────
eq("cap is 21B", CAP, 21_000_000_000n * K);
eq("early wallets start with 2% of the cap", EARLY_TOTAL, 420_000_000n * K);
eq("Season 1 pot is 20% (4.2B)", SEASONS[0].pot, 4_200_000_000n * K);
eq("Season 2 pot is 10% (2.1B)", SEASONS[1].pot, 2_100_000_000n * K);
eq("head start + every pot stays under the cap", EARLY_TOTAL + SEASONS.reduce((s, x) => s + x.pot, 0n) <= CAP, true);
eq("a holder is $100 held one day", HOLDER_MIN_WEIGHT, 100);

// ── Head start ──────────────────────────────────────────────────────────────────────────────────
{
  const existing = new Map([
    ["0xa", 3_000n * K],
    ["0xb", 1_000n * K],
  ]);
  const onBase = new Map([["0xa", 3_000n * K]]);
  const topUps = headStartTopUps(existing, onBase);
  eq(
    "top-ups keep relative positions and sum to the head start",
    [topUps.get("0xa"), topUps.get("0xb")],
    [(EARLY_TOTAL * 3n) / 4n - 3_000n * K, EARLY_TOTAL / 4n],
  );
}

// ── Weights ─────────────────────────────────────────────────────────────────────────────────────
const pos = (over: Partial<Season1Position>): Season1Position => ({
  account: "0xa",
  source: "swap",
  collateralUsd: 1_000,
  start: T0,
  end: T0 + 30 * DAY,
  termDays: 30,
  outcome: null,
  closedAt: null,
  ...over,
});
{
  const w = weekWeights([pos({})], T0);
  near("collateral × days in week × tenor", w.get("0xa") ?? 0, 1_000 * 7 * 2);
  const later = weekWeights([pos({ start: T0 + 3 * DAY })], T0);
  near("only days inside the week count", later.get("0xa") ?? 0, 1_000 * 4 * 2);
  near(
    "a position before the week earns nothing",
    weekWeights([pos({ end: T0 - 1, start: T0 - DAY })], T0).get("0xa") ?? 0,
    0,
  );
}
{
  // A 1-day order book fill: the winner earns its accrual, the loser 10x its whole life in the close week.
  const win = pos({
    account: "0xw",
    source: "orderbook",
    termDays: 1,
    end: T0 + DAY,
    outcome: "win",
    closedAt: T0 + DAY,
  });
  const loss = pos({
    account: "0xl",
    source: "orderbook",
    termDays: 1,
    end: T0 + DAY,
    outcome: "loss",
    closedAt: T0 + DAY,
  });
  const w = weekWeights([win, loss], T0);
  near("winner weight", w.get("0xw") ?? 0, 1_000);
  near("loser weight is 10x", w.get("0xl") ?? 0, 1_000 * LOSS_MULTIPLIER);
  // A 30-day loss that closes in week 5 books its 9x extra there, on all 30 days.
  const long = pos({ account: "0xl", outcome: "loss", closedAt: T0 + 30 * DAY });
  const week5 = weekWeights([long], T0 + 4 * WEEK_SECONDS);
  near("loss boost lands in the close week", week5.get("0xl") ?? 0, 1_000 * 2 * 2 + 9 * 1_000 * 2 * 30);
}

// ── Pay ─────────────────────────────────────────────────────────────────────────────────────────
{
  const big = 10n ** 30n;
  const lone = payPeriod(new Map([["0xa", 1_000 * 2 * 0.25]]), 42, big);
  eq("a lone trader gets weight × rate, never a whole budget", lone.get("0xa"), 21_000n * K);
  eq("no activity, nothing minted", payPeriod(new Map(), 42, big).size, 0);
  const capped = payPeriod(
    new Map([
      ["0xa", 1],
      ["0xb", 3],
    ]),
    1,
    2n * K,
  );
  eq("above the ceiling: scaled down pro rata", [capped.get("0xa"), capped.get("0xb")], [K / 2n, (3n * K) / 2n]);
  eq("rate 0 mints nothing", payPeriod(new Map([["0xa", 5]]), 0, big).size, 0);
  eq("ceiling 0 mints nothing", payPeriod(new Map([["0xa", 5]]), 42, 0n).size, 0);
  const odd = payPeriod(
    new Map([
      ["0xa", 1],
      ["0xb", 1],
      ["0xc", 1],
    ]),
    1,
    10n,
  );
  eq(
    "a binding ceiling is spent exactly",
    [...odd.values()].reduce((s, v) => s + v, 0n),
    10n,
  );
  eq("the leftover units go to the largest remainders, ties by account", [...odd.values()], [4n, 3n, 3n]);
}

// ── Milestones, pots and the weekly cap ─────────────────────────────────────────────────────────
eq("28 six-hour periods a week", PERIODS_PER_WEEK, 28);
eq("period 29 is week 2", weekOfPeriod(29), 2);
{
  const weekCap1 = (SEASONS[0].pot * 500n) / 10_000n;
  const start = initialProgress(83);
  const t1 = periodTerms(start, 1);
  eq("83 early holders: Season 1 at 42", [t1.season, t1.rate], [1, 42]);
  eq("ceiling is the week's 5% of the pot (210M)", t1.ceiling, 210_000_000n * K);
  eq("weekly cap is 210M", weekCap1, 210_000_000n * K);

  // Crossing a milestone during a period changes the rate from the next period.
  const at999 = { ...start, holders: 999 };
  eq("999 holders: 42", periodTerms(at999, 2).rate, 42);
  const crossed = advance(at999, 2, 0n, 1_000);
  eq("1,000 holders: 21 from the next period", periodTerms(crossed, 3).rate, 21);
  eq("3,000 holders: 10.5", periodTerms({ ...start, holders: 3_000 }, 1).rate, 10.5);

  // The week's cap shrinks as it is spent, and resets the next week.
  const spent = advance(start, 1, 200_000_000n * K, 83);
  eq("week cap left after 200M", periodTerms(spent, 2).ceiling, 10_000_000n * K);
  eq("a new week resets the cap", periodTerms(spent, 29).ceiling, weekCap1);

  // 10,000 holders ends Season 1: Season 2 at 2.1, its own pot and cap. Unspent Season 1 is never minted.
  const tenK = advance(start, 5, 0n, 10_000);
  const s2 = periodTerms(tenK, 6);
  eq("10,000 holders: Season 2 at 2.1", [s2.season, s2.rate], [2, 2.1]);
  eq("Season 2 week cap is 105M", s2.ceiling, 105_000_000n * K);
  eq("25,000 holders: every season over, nothing minted", periodTerms(advance(tenK, 6, 0n, 25_000), 7), {
    season: 3,
    rate: 0,
    ceiling: 0n,
    rules: null,
  });

  // The Season 1 pot running dry before 10,000 starts Season 2 early.
  const nearlyDry = { ...start, seasonMinted: SEASONS[0].pot - 5n * K };
  eq("the last period is capped at what's left of the pot", periodTerms(nearlyDry, 1).ceiling, 5n * K);
  const dry = advance(nearlyDry, 1, 5n * K, 500);
  eq("an empty pot starts Season 2 early", [periodTerms(dry, 2).season, periodTerms(dry, 2).rate], [2, 2.1]);

  // Many traders against the last of the pot: flooring must not strand dust that keeps Season 1 alive.
  const crowd = new Map([...Array(300)].map((_, i) => [`0x${i.toString(16).padStart(3, "0")}`, 1 + (i % 7) / 3]));
  const last = periodTerms(nearlyDry, 1);
  const paid = payPeriod(crowd, 42, last.ceiling);
  const minted = [...paid.values()].reduce((s, v) => s + v, 0n);
  eq("300 traders spend the last of the pot exactly", minted, 5n * K);
  eq("so Season 2 starts the next period", periodTerms(advance(nearlyDry, 1, minted, 500), 2).season, 2);
}
{
  eq("status before the first cliff", programStatus(initialProgress(83)), {
    season: 1,
    holders: 83,
    rate: 42,
    goal: 10_000,
    nextCliff: { holders: 1_000, rate: 21 },
    pot: SEASONS[0].pot.toString(),
    potMinted: "0",
  });
  eq(
    "the last Season 1 rung points at the Season 2 cliff",
    programStatus({ ...initialProgress(83), holders: 5_000 }).nextCliff,
    {
      holders: 10_000,
      rate: 2.1,
    },
  );
  eq("Season 2 has no further cliff", programStatus(advance(initialProgress(83), 1, 0n, 12_000)).nextCliff, null);
  eq(
    "holders past every rung read the last rung",
    programStatus({ ...initialProgress(83), holders: 20_000 }, [{ ...SEASONS[0], untilHolders: 30_000 }]).rate,
    10.5,
  );
}

// ── Every live source is scored ─────────────────────────────────────────────────────────────────
{
  const deployed = [1, 8453].flatMap(chainId =>
    Object.entries((deployedContracts as Record<number, Record<string, { address: string }>>)[chainId] ?? {})
      .filter(([name]) => /RateOrderBook/i.test(name))
      .map(([name, c]) => ({ name, address: c.address.toLowerCase() })),
  );
  eq(
    "every order book in deployedContracts is in ORDER_BOOKS (decide whether it earns, then index it)",
    deployed.filter(b => !ORDER_BOOKS[b.address]).map(b => b.name),
    [],
  );
  const indexed = new Set(
    [...Object.values(RateOrderBookAbi.addresses), ...Object.values(FundingRateOrderBookAbi.addresses)].flatMap(list =>
      list.map(a => a.toLowerCase()),
    ),
  );
  eq(
    "every earning book is indexed (packages/indexer/abis/RateOrderBookAbi.ts, FundingRateOrderBookAbi.ts)",
    Object.entries(ORDER_BOOKS)
      .filter(([address, b]) => b.earns && !indexed.has(address))
      .map(([, b]) => b.name),
    [],
  );
  eq("order books are scored", deployed.length === 0 || SCORED_SOURCES.includes("orderbook"), true);
  eq(
    "each listed book carries its deployment name, which gives its kind (orderBookKind)",
    deployed.filter(b => ORDER_BOOKS[b.address] && ORDER_BOOKS[b.address].name !== b.name).map(b => b.name),
    [],
  );
  eq("a funding book's name reads as funding", orderBookKind("FundingRateOrderBook_hl_btc_usdc"), "funding");
  eq("a rate book's name reads as cumulative", orderBookKind("RateOrderBook_usdc"), "cumulative");
  eq(
    "only the real-USDC books earn",
    Object.values(ORDER_BOOKS)
      .filter(b => b.earns)
      .map(b => b.name)
      .sort(),
    [
      "FundingRateOrderBook_hl_btc_usdc",
      "FundingRateOrderBook_hl_eth_usdc",
      "RateOrderBook_aave_usdc_borrow_7d_usdc",
      "RateOrderBook_compound_usdc_borrow_7d_usdc",
      "RateOrderBook_compound_usdc_borrow_usdc",
      "RateOrderBook_usdc",
    ],
  );
  eq(
    "every book scores at the 1-day tenor, the 7-day books on the daily books' terms",
    Object.values(ORDER_BOOKS)
      .filter(b => b.termDays !== 1)
      .map(b => b.name),
    [],
  );
}

// ── The app's indexer reads of the books (orderBookReads.ts INDEXED_CHAIN_IDS) see every book ────────
{
  eq(
    "the app reads the books from the indexer on the chains it indexes them on",
    Object.keys(RateOrderBookAbi.addresses).map(chainIdFromIndexerName).sort(),
    [...INDEXED_CHAIN_IDS].sort(),
  );
  const unindexed = INDEXED_CHAIN_IDS.flatMap(chainId => {
    const name = INDEXER_CHAIN_NAMES[chainId];
    const list: readonly string[] = [
      ...(RateOrderBookAbi.addresses[name as keyof typeof RateOrderBookAbi.addresses] ?? []),
      ...(FundingRateOrderBookAbi.addresses[name as keyof typeof FundingRateOrderBookAbi.addresses] ?? []),
    ];
    const indexed = new Set(list.map(a => a.toLowerCase()));
    return Object.entries((deployedContracts as Record<number, Record<string, { address: string }>>)[chainId] ?? {})
      .filter(([name, c]) => /RateOrderBook/i.test(name) && !indexed.has(c.address.toLowerCase()))
      .map(([name]) => `${name} on ${chainId}`);
  });
  eq(
    "every book deployed on those chains is indexed (packages/indexer/abis/RateOrderBookAbi.ts, FundingRateOrderBookAbi.ts)",
    unindexed,
    [],
  );
}

// ── Order book trades: positions that earn exactly as swap legs do ──────────────────────────────
{
  const USDC_BOOK = "0x97eafa02badb2af87dd549548b814ff853a52469";
  const KUSD_BOOK = "0xbbd6285829d2a4d1d2aded70824cd006d890d31d";
  const H = 3_600;
  const t = T0 + 10 * H; // the series opens, at index RAY, and expires a day later
  const expiry = t + 24 * H;
  const maker = "0x00000000000000000000000000000000000000aa";
  const taker = "0x00000000000000000000000000000000000000bb";
  const RAY = 10n ** 27n;
  const WAD = 10n ** 18n;
  const wad = (rate: number) => BigInt(Math.round(rate * 1e18));
  /** `index` grown at `rate` for `seconds` (RateOrderBookMath.grow). */
  const grow = (index: bigint, rate: number, seconds: number) =>
    index + (index * wad(rate) * BigInt(seconds)) / (WAD * 31_536_000n);
  // The band the book opens with (centre 5% ± 1.5%); the rate then runs at 6%.
  const SETTLE = grow(RAY, 0.06, DAY);
  const series = (settle: bigint | null) => ({
    book: USDC_BOOK,
    expiry,
    indexLo: String(grow(RAY, 0.035, DAY)),
    indexHi: String(grow(RAY, 0.065, DAY)),
    settlementIndex: settle === null ? null : String(settle),
    finalizedAt: settle === null ? null : expiry + 600,
  });
  let seq = 0;
  /** A fill as the contract records it (RateOrderBookMath.legs): $10k unless sized, 23h before expiry unless timed. */
  const fill = (o: {
    makerSide: number;
    rate: number;
    at: number;
    notional?: bigint;
    book?: string;
    maker?: string;
    taker?: string;
  }) => {
    const notional = o.notional ?? 10_000n * 10n ** 6n;
    const index = grow(RAY, 0.06, o.at - t);
    return {
      id: `${o.at}-${seq++}`,
      book: o.book ?? USDC_BOOK,
      expiry,
      maker: o.maker ?? maker,
      taker: o.taker ?? taker,
      makerSide: o.makerSide,
      notional: String(notional),
      indexAtFill: String(index),
      fixedLeg: String(notional + (notional * wad(o.rate) * BigInt(expiry - o.at)) / (WAD * 31_536_000n)),
      indexUnits: String((notional * 10n ** 45n) / index),
      fee: "0",
      rebate: "0",
      timestamp: o.at,
      txHash: `0x${seq}`,
    };
  };
  // The taker goes Up (pays 5% fixed) or Down (receives it) an hour after the open, against a resting order. The rate
  // runs at 6%: Up wins, Down loses. Makers earn nothing for now, as SwapCore's LPs don't.
  const up = fill({ makerSide: 1, rate: 0.05, at: t + H });
  const down = fill({ makerSide: 0, rate: 0.05, at: t + H });
  const rows = (fills: ReturnType<typeof fill>[], settle: bigint | null = SETTLE): IndexedOrderBooks => ({
    fills,
    series: [series(settle)],
    collateral: [],
  });
  const brief = (ps: Season1Position[]) =>
    ps.map(p => [
      p.account.slice(-2),
      Math.round(p.collateralUsd * 1e6) / 1e6,
      (p.start - t) / H,
      (p.end - t) / H,
      p.termDays,
      p.outcome,
      p.closedAt === null ? null : p.closedAt - t,
    ]);

  // Held to expiry: margin (the book's worst case for the trade) from the trade to expiry; the outcome on the result
  // before fees, known when the series settles.
  const won = orderBookPositions(rows([up]));
  const lost = orderBookPositions(rows([down]));
  eq("held to expiry: margin, from the trade to expiry, outcome at settlement", brief([...won, ...lost]), [
    ["bb", 0.422381, 1, 24, 1, "win", 24 * H + 600],
    ["bb", 0.399533, 1, 24, 1, "loss", 24 * H + 600],
  ]);
  eq(
    "makers earn nothing for now, like SwapCore LPs",
    [...won, ...lost].some(p => p.account === maker),
    false,
  );
  near("a winner earns its margin-days", windowWeights(won, t, expiry + DAY).get(taker) ?? 0, (0.422381 * 23) / 24);
  const lostWeight = windowWeights(lost, t, expiry + DAY).get(taker) ?? 0;
  near("a loser earns 10x, the loss boost", lostWeight, (10 * 0.399533 * 23) / 24);
  // The same position as a swap leg: BUY_FLOATING (receives 5% fixed) for 23h, settled after 6% floated, a loss.
  const asSwap = swapLegPosition(
    {
      originalBuyer: taker,
      token: "0xusdc",
      notionalAmount: "10000000000",
      buyerCollateral: "399533",
      entryTimestamp: t + H,
      swapTerm: 23 * H,
      status: "expired",
      closedTimestamp: expiry + 600,
      rateType: 1,
      baseRate: String(5n * 10n ** 16n),
      floatingRate: String(6n * 10n ** 16n),
      netRecipient: 0,
      amountSettled: "0",
    },
    6,
    1,
  );
  near(
    "an order book loss earns exactly what the same swap loss earns",
    windowWeights([asSwap], t, expiry + DAY).get(taker) ?? 0,
    lostWeight,
  );
  eq(
    "before settlement the outcome is unknown",
    brief(orderBookPositions(rows([up], null))).map(r => r.slice(5)),
    [[null, null]],
  );

  // Closed 3h later with "close all" (sized from the index then, so a few units of dust stay open): an early exit.
  const units = (10_000n * 10n ** 6n * 10n ** 45n) / grow(RAY, 0.06, H);
  const closeAll = (makerSide: number, roles: { maker?: string; taker?: string } = {}) =>
    fill({ makerSide, rate: 0.06, at: t + 4 * H, notional: (units * grow(RAY, 0.06, 4 * H)) / 10n ** 45n, ...roles });
  const material = (ps: Season1Position[]) => ps.filter(p => p.collateralUsd > 0.001);
  const closedWin = orderBookPositions(rows([up, closeAll(0)]));
  eq(
    "closed by a later trade: counts to the close, outcome known then (6% received beats 5% paid)",
    brief(material(closedWin)),
    [["bb", 0.42238, 1, 4, 1, "win", 4 * H]],
  );
  near(
    "accrual stops at the close, like a swap's early exit",
    windowWeights(closedWin, t, expiry + DAY).get(taker) ?? 0,
    (0.42238 * 3) / 24,
    1e-5,
  );
  const closedLoss = orderBookPositions(rows([down, closeAll(1)]));
  eq(
    "Down closed by paying 6%: a loss",
    material(closedLoss).map(p => p.outcome),
    ["loss"],
  );
  near(
    "a close at a loss gets the loss boost when it closes",
    windowWeights(closedLoss, t + 4 * H, t + 5 * H).get(taker) ?? 0,
    (9 * 0.399533 * 3) / 24,
    1e-5,
  );
  // Closed with its own resting order: it is the maker on the close, which still ends its position.
  const other = "0x00000000000000000000000000000000000000cc";
  const closedByOrder = orderBookPositions(rows([up, closeAll(1, { maker: taker, taker: other })]));
  eq(
    "a position closed by the wallet's resting order ends at that close",
    brief(material(closedByOrder).filter(p => p.account === taker)),
    [["bb", 0.42238, 1, 4, 1, "win", 4 * H]],
  );
  eq(
    "…and whoever took that order holds a position of its own",
    closedByOrder.some(p => p.account === other && p.start === t + 4 * H),
    true,
  );

  eq(
    "kUSD books earn nothing",
    orderBookPositions(rows([fill({ makerSide: 1, rate: 0.05, at: t + H, book: KUSD_BOOK })])),
    [],
  );
  eq(
    "collateral deposited beyond the margin earns nothing, as on a swap",
    orderBookPositions({
      ...rows([up]),
      collateral: [
        { book: USDC_BOOK, expiry, account: taker, kind: "deposit", amount: String(50_000n * 10n ** 6n), timestamp: t },
      ],
    }),
    won,
  );

  // ── The catch-up: every order book trade before the checkpoint, once ──
  const P = (n: number) => T0 + (n - 1) * PERIOD_SECONDS;
  const period = (n: number, scorer: string) => ({ scorer, from: P(n), to: P(n + 1), rules: SEASONS[0].rules });
  // season1-v3 credited the collateral each account deposited, maker or taker, from its first fill to expiry.
  const deposits = orderBookDepositPositions({
    collateral: [
      { book: USDC_BOOK, expiry, account: taker, kind: "deposit", amount: String(100_000n), timestamp: t },
      { book: USDC_BOOK, expiry, account: maker, kind: "deposit", amount: String(50n * 10n ** 6n), timestamp: t },
    ],
    fills: [down],
  });
  const closedPeriods = [
    period(1, "season1-v2"),
    period(2, "season1-v3"),
    period(3, "season1-v3"),
    period(4, "season1-v3"),
  ];
  const catchUp = bookCatchUp(lost, deposits, closedPeriods, SEASONS[0].rules);
  const sum = (ps: Season1Position[], from: number, to: number, account: string) =>
    windowWeights(ps, from, to).get(account) ?? 0;
  near(
    "catch-up: the new rule over every closed period, less what season1-v3 periods credited",
    catchUp.get(taker) ?? 0,
    sum(lost, P(1), P(5), taker) - sum(deposits, P(2), P(5), taker),
  );
  near(
    "…here positive: $0.10 deposited against $0.40 of margin",
    catchUp.get(taker) ?? 0,
    ((0.399533 - 0.1) * 13) / 24,
    1e-5,
  );
  eq(
    "catch-up never claws back: a maker credited under season1-v3 keeps it, and gets nothing more",
    catchUp.has(maker),
    false,
  );
  eq(
    "catch-up with no earlier order book credit is the whole new-rule weight",
    bookCatchUp(lost, deposits, [period(1, "season1-v2"), period(2, "season1-v2")], SEASONS[0].rules).get(taker),
    windowWeights(lost, P(1), P(3)).get(taker),
  );
  // No double counting: the catch-up covers the closed periods, the checkpoint and later periods accrue as normal, and
  // together they are each trade's whole weight exactly once, the loss boost included, wherever the checkpoint falls
  // (before the trade, during it, or after its loss became known in period 6).
  const lifetime = sum(lost, P(1), P(20), taker);
  for (const checkpoint of [1, 3, 5, 6, 7, 12]) {
    const before = Array.from({ length: checkpoint - 1 }, (_, i) => period(i + 1, "season1-v2"));
    const after = Array.from({ length: 20 - checkpoint }, (_, i) =>
      sum(lost, P(checkpoint + i), P(checkpoint + i + 1), taker),
    );
    near(
      `checkpoint at period ${checkpoint}: catch-up + later periods = the whole weight, once`,
      (bookCatchUp(lost, [], before, SEASONS[0].rules).get(taker) ?? 0) + after.reduce((x, y) => x + y, 0),
      lifetime,
    );
  }
  eq("an empty history owes nothing", bookCatchUp(lost, deposits, [], SEASONS[0].rules).size, 0);
}

// ── Swap legs from indexer rows ─────────────────────────────────────────────────────────────────
{
  const PCT = 10n ** 16n; // 1% in WAD
  const row: IndexedSwapLeg = {
    originalBuyer: "0xABC",
    token: "0xusdc",
    notionalAmount: "100000000000", // $100k at 6 decimals
    buyerCollateral: "1000000000", // $1,000
    entryTimestamp: T0,
    swapTerm: 30 * DAY,
    status: "open",
    closedTimestamp: null,
    rateType: 0, // BUY_FIXED
    baseRate: (5n * PCT).toString(),
    floatingRate: null,
    netRecipient: null,
    amountSettled: null,
  };
  eq("open leg: counts to maturity, no outcome yet", swapLegPosition(row, 6, 1), {
    account: "0xabc",
    source: "swap",
    collateralUsd: 1000,
    start: T0,
    end: T0 + 30 * DAY,
    termDays: 30,
    outcome: null,
    closedAt: null,
  });
  const closed = (over: Partial<IndexedSwapLeg>) =>
    swapLegPosition({ ...row, status: "expired", closedTimestamp: T0 + 30 * DAY, ...over }, 6, 1).outcome;
  eq(
    "BUY_FIXED, floating above fixed: win",
    closed({ floatingRate: (6n * PCT).toString(), netRecipient: 1, amountSettled: "1" }),
    "win",
  );
  eq(
    "BUY_FIXED, floating below fixed: loss",
    closed({ floatingRate: (4n * PCT).toString(), netRecipient: 0, amountSettled: "1" }),
    "loss",
  );
  eq("BUY_FLOATING, floating above fixed: loss", closed({ rateType: 1, floatingRate: (6n * PCT).toString() }), "loss");
  eq("BUY_FLOATING, floating below fixed: win", closed({ rateType: 1, floatingRate: (4n * PCT).toString() }), "win");
  eq("flat rate P&L is not a loss", closed({ floatingRate: (5n * PCT).toString() }), "win");
  eq(
    "a winning rate call that nets out to the LP after fees is still a win",
    closed({ floatingRate: (5n * PCT + 1n).toString(), netRecipient: 0, amountSettled: "500" }),
    "win",
  );
  eq(
    "buyer-side liquidation is a loss",
    closed({ status: "liquidated", netRecipient: 0, floatingRate: (9n * PCT).toString() }),
    "loss",
  );
  eq(
    "pool-side liquidation pays the buyer: a win",
    closed({ status: "liquidated", netRecipient: 1, floatingRate: (1n * PCT).toString() }),
    "win",
  );
  const exited = swapLegPosition(
    {
      ...row,
      status: "earlyExit",
      closedTimestamp: T0 + 5 * DAY,
      floatingRate: (3n * PCT).toString(),
      netRecipient: 0,
      amountSettled: "1",
    },
    6,
    1,
  );
  eq(
    "early exit: counts to the exit, rate P&L decides",
    [exited.end, exited.outcome, exited.closedAt],
    [T0 + 5 * DAY, "loss", T0 + 5 * DAY],
  );
}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall season 1 tests passed");
