/**
 * Run: pnpm test:leaderboard
 */
import { orderBookPositions } from "./krystals/season1";
import {
  type BoardActivity,
  type BoardBook,
  type BoardSwap,
  type KrystalsStanding,
  LEADERBOARD_SIZE,
  LeaderboardPricing,
  LeaderboardSwap,
  POINTS_PER_COLLATERAL_DAY,
  SECONDS_PER_DAY,
  buildLeaderboard,
  heldSeconds,
  leaderboardCsv,
  positionCount,
  predictActivity,
  scorePoints,
  selectDisplayRows,
  swapActivity,
  unpricedTokens,
} from "./leaderboard";

let failures = 0;
const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = show(got) === show(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${show(got)}, want ${show(want)}`);
};
const near = (name: string, got: number | null, want: number, eps = 1e-6) => {
  const ok = got !== null && Math.abs(got - want) <= eps;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${got}, want ${want}`);
};

const DAY = SECONDS_PER_DAY;
const T0 = 1_760_000_000;
const USDC = "0xusdc";
const WETH = "0xweth";
const UNKNOWN = "0xunknown";

const pricing: LeaderboardPricing = {
  decimals: token => ({ [USDC]: 6, [WETH]: 18 })[token],
  usdPrice: token => (token === WETH ? 2_000 : 1),
};

const swap = (over: Partial<LeaderboardSwap>): LeaderboardSwap => ({
  trader: "0xa",
  token: USDC,
  notionalAmount: "100000000000", // 100,000 USDC
  buyerCollateral: "1000000000", // 1,000 USDC
  entryTimestamp: T0,
  swapTerm: 30 * DAY,
  status: "open",
  closedTimestamp: null,
  ...over,
});

// --- heldSeconds ---
eq("open, before maturity: entry → now", heldSeconds(T0, 30 * DAY, null, T0 + 10 * DAY), 10 * DAY);
eq("open, past maturity (unsettled): capped at term", heldSeconds(T0, 30 * DAY, null, T0 + 45 * DAY), 30 * DAY);
eq("early exit: entry → close", heldSeconds(T0, 30 * DAY, T0 + 3 * DAY, T0 + 50 * DAY), 3 * DAY);
eq("settled late: capped at term", heldSeconds(T0, 30 * DAY, T0 + 31 * DAY, T0 + 50 * DAY), 30 * DAY);
eq("entry in the future: never negative", heldSeconds(T0, 30 * DAY, null, T0 - 60), 0);

// --- scorePoints (Season 0) ---
{
  const now = T0 + 10 * DAY;
  const entries = scorePoints(
    [
      // A: $1,000 open 10 days (live) + $500 early-exited after 4 days → 10,000 + 2,000 = 12,000 pts
      swap({ trader: "0xa" }),
      swap({
        trader: "0xa",
        buyerCollateral: "500000000",
        status: "earlyExit",
        closedTimestamp: T0 + 4 * DAY,
      }),
      // B: 0.5 WETH ($1,000) in a 1D market, settled a day late → capped at 1 day = 1,000 pts
      swap({
        trader: "0xb",
        token: WETH,
        notionalAmount: "100000000000000000000", // 100 WETH
        buyerCollateral: "500000000000000000", // 0.5 WETH
        swapTerm: DAY,
        status: "expired",
        closedTimestamp: T0 + 2 * DAY,
      }),
      // C: ties B on Score and collateral → address order decides
      swap({
        trader: "0xc",
        buyerCollateral: "1000000000",
        swapTerm: DAY,
        status: "expired",
        closedTimestamp: T0 + DAY,
      }),
      // D: token with unknown decimals → cannot be valued, left out entirely
      swap({ trader: "0xd", token: UNKNOWN }),
      // E: open past maturity (unsettled) → no longer live, capped at term
      swap({ trader: "0xe", buyerCollateral: "100000000", swapTerm: 5 * DAY }),
    ],
    pricing,
    now,
  );

  eq(
    "order: score desc, then collateral, then address",
    entries.map(e => [e.rank, e.trader]),
    [
      [1, "0xa"],
      [2, "0xb"],
      [3, "0xc"],
      [4, "0xe"],
    ],
  );
  const [a, b, , e] = entries;
  near("A score = (1,000×10d + 500×4d) × points/day", a.score, 12_000 * POINTS_PER_COLLATERAL_DAY);
  near("A collateral", a.collateralUsd, 1_500);
  near("A notional", a.notionalUsd, 200_000);
  near("A avg hold = collateral-days / collateral (8 days)", a.avgHoldDays, 8);
  near(
    "Collateral × Avg Hold × points/day = Score",
    a.collateralUsd * (a.avgHoldDays ?? 0) * POINTS_PER_COLLATERAL_DAY,
    a.score,
  );
  eq("A: two swaps, one live", [a.swapCount, a.liveCount], [2, 1]);
  near("A accrues its open collateral × points/day", a.accrualPerDay, 1_000 * POINTS_PER_COLLATERAL_DAY);
  near("B (18 decimals, $2,000) score capped at the 1D term", b.score, 1_000 * POINTS_PER_COLLATERAL_DAY);
  near("E past maturity: 100 × 5d", e.score, 500 * POINTS_PER_COLLATERAL_DAY);
  eq("E past maturity is not live", [e.liveCount, e.accrualPerDay], [0, 0]);
}

{
  const par: LeaderboardPricing = { decimals: () => 6, usdPrice: () => 1 };
  const entries = scorePoints([swap({ trader: "0xz", buyerCollateral: "0" })], par, T0 + DAY);
  eq("zero collateral → avg hold null", entries[0].avgHoldDays, null);
  eq("no swaps → no Points", scorePoints([], par, T0), []);
}

// --- unpricedTokens ---
eq(
  "tokens without decimals are reported once each",
  unpricedTokens([swap({}), swap({ token: UNKNOWN }), swap({ token: UNKNOWN }), swap({ token: WETH })], pricing),
  [UNKNOWN],
);
eq("all priced → none", unpricedTokens([swap({}), swap({ token: WETH })], pricing), []);

// --- swapActivity ---
const boardSwap = (over: Partial<BoardSwap>): BoardSwap => ({ swapId: `0x${Math.random()}`, ...swap(over), ...over });
{
  const { positions, volume } = swapActivity(
    [
      boardSwap({ swapId: "0x1", trader: "0xa" }),
      boardSwap({ swapId: "0x2", trader: "0xa", status: "earlyExit", closedTimestamp: T0 + 4 * DAY }),
      // Settled a day late: counts to maturity, not to the settlement.
      boardSwap({ swapId: "0x3", trader: "0xb", swapTerm: DAY, status: "expired", closedTimestamp: T0 + 2 * DAY }),
      boardSwap({ swapId: "0x4", trader: "0xd", token: UNKNOWN }),
    ],
    pricing,
  );
  eq(
    "swaps: open to maturity, closed to the close capped at maturity; unpriced left out",
    positions.map(p => [p.trader, p.trade, p.collateralUsd, (p.start - T0) / DAY, (p.end - T0) / DAY, p.open]),
    [
      ["0xa", "0x1", 1_000, 0, 30, true],
      ["0xa", "0x2", 1_000, 0, 4, false],
      ["0xb", "0x3", 1_000, 0, 1, false],
    ],
  );
  eq("a swap trades its notional once, when opened", volume, [
    ["0xa", 100_000],
    ["0xa", 100_000],
    ["0xb", 100_000],
  ]);
}

// --- predictActivity: Predict trades read as Krystals reads them ---
const H = 3_600;
const USDC_BOOK = "0x97eafa02badb2af87dd549548b814ff853a52469";
const KUSD_BOOK = "0xbbd6285829d2a4d1d2aded70824cd006d890d31d";
const BOOKS: Record<string, BoardBook> = { [USDC_BOOK]: { kind: "cumulative", decimals: 6 } };
const SERIES_OPEN = T0 + 10 * H;
const EXPIRY = SERIES_OPEN + 24 * H;
const MAKER = "0x00000000000000000000000000000000000000aa";
const TAKER = "0x00000000000000000000000000000000000000bb";
const RAY = 10n ** 27n;
const WAD = 10n ** 18n;
const wad = (rate: number) => BigInt(Math.round(rate * 1e18));
const grow = (index: bigint, rate: number, seconds: number) =>
  index + (index * wad(rate) * BigInt(seconds)) / (WAD * 31_536_000n);
const SERIES = [
  {
    book: USDC_BOOK,
    expiry: EXPIRY,
    indexLo: String(grow(RAY, 0.035, DAY)),
    indexHi: String(grow(RAY, 0.065, DAY)),
    settlementIndex: null,
    finalizedAt: null,
  },
];
let seq = 0;
/** A fill as the contract records it ($10k unless sized), the index running at 6% since the open. */
const fill = (o: { makerSide: number; rate: number; at: number; notional?: bigint; book?: string; taker?: string }) => {
  const notional = o.notional ?? 10_000n * 10n ** 6n;
  const index = grow(RAY, 0.06, o.at - SERIES_OPEN);
  return {
    id: `${o.at}-${seq++}`,
    book: o.book ?? USDC_BOOK,
    expiry: EXPIRY,
    maker: MAKER,
    taker: o.taker ?? TAKER,
    makerSide: o.makerSide,
    notional: String(notional),
    indexAtFill: String(index),
    fixedLeg: String(notional + (notional * wad(o.rate) * BigInt(EXPIRY - o.at)) / (WAD * 31_536_000n)),
    indexUnits: String((notional * 10n ** 45n) / index),
    fee: "0",
    rebate: "0",
    timestamp: o.at,
    txHash: `0x${seq}`,
  };
};
// The taker goes Up an hour after the open, against a resting order; "close all" 3h later leaves a few units of dust.
const up = fill({ makerSide: 1, rate: 0.05, at: SERIES_OPEN + H });
const units = (10_000n * 10n ** 6n * 10n ** 45n) / grow(RAY, 0.06, H);
const closeAll = fill({
  makerSide: 0,
  rate: 0.06,
  at: SERIES_OPEN + 4 * H,
  notional: (units * grow(RAY, 0.06, 4 * H)) / 10n ** 45n,
});
{
  const held = predictActivity([up], SERIES, BOOKS);
  eq(
    "held to expiry: the taker's position, margin as collateral, from the trade to expiry; makers earn nothing",
    held.positions.map(p => [p.trader, p.source, Math.round(p.collateralUsd * 1e6) / 1e6, p.start, p.end, p.open]),
    [[TAKER, "predict", 0.422381, SERIES_OPEN + H, EXPIRY, true]],
  );
  eq("volume: the fill's notional, for its taker only", held.volume, [[TAKER, 10_000]]);

  const krystalsRows = { fills: [up, closeAll], series: SERIES, collateral: [] };
  const closed = predictActivity([up, closeAll], SERIES, BOOKS);
  eq(
    "closed by a later trade: counts to the close; the dust a close-all leaves is the same trade, and not live",
    closed.positions.map(p => [p.trade, p.end - SERIES_OPEN, p.open]),
    [
      [up.id, 4 * H, false],
      [up.id, 24 * H, false],
    ],
  );
  const half = fill({ makerSide: 0, rate: 0.06, at: SERIES_OPEN + 4 * H, notional: 5_000n * 10n ** 6n });
  eq(
    "closed by half: the half still held stays open to expiry",
    predictActivity([up, half], SERIES, BOOKS).positions.map(p => [p.end - SERIES_OPEN, p.open]),
    [
      [4 * H, false],
      [24 * H, true],
    ],
  );
  eq(
    "the same collateral and hold Krystals scores (krystals/season1.ts orderBookPositions)",
    closed.positions.map(p => [p.collateralUsd, p.start, p.end]),
    orderBookPositions(krystalsRows).map(p => [p.collateralUsd, p.start, p.end]),
  );
  near(
    "volume: opening and closing a trade both count",
    closed.volume.reduce((sum, [, usd]) => sum + usd, 0),
    10_000 + Number(closeAll.notional) / 1e6,
  );
  eq(
    "books the board doesn't read (kUSD) count for nothing",
    predictActivity([fill({ makerSide: 1, rate: 0.05, at: SERIES_OPEN + H, book: KUSD_BOOK })], SERIES, BOOKS),
    { positions: [], volume: [] },
  );
}

// --- buildLeaderboard: ranked by Krystals, claimed + claimable ---
const standing = (
  claimed: Record<string, number>,
  earning: Record<string, number> | null = {},
  claimable: Record<string, number> = {},
): KrystalsStanding => ({
  claimed: new Map(Object.entries(claimed)),
  claimable: new Map(Object.entries(claimable)),
  earningPerDay: earning === null ? null : new Map(Object.entries(earning)),
});
const activityOf = (
  positions: Partial<BoardActivity["positions"][number]>[],
  volume: [string, number][],
): BoardActivity => ({
  positions: positions.map((p, i) => ({
    trader: "0xa",
    source: "swap",
    trade: `t${i}`,
    collateralUsd: 1_000,
    start: T0,
    end: T0 + 30 * DAY,
    open: true,
    ...p,
  })),
  volume,
});
{
  const now = T0 + 10 * DAY;
  const swaps = activityOf(
    [
      // A: $1,000 open 10 days (live) + $500 closed after 4 days → 12,000 collateral-days... ÷ 1,500 = 8 days avg
      { trader: "0xa" },
      { trader: "0xa", collateralUsd: 500, end: T0 + 4 * DAY, open: false },
      // B: no Krystals, more collateral-days than C
      { trader: "0xb", collateralUsd: 2_000, end: T0 + DAY, open: false },
      // C: open past maturity, so no longer live
      { trader: "0xc", collateralUsd: 100, end: T0 + 5 * DAY },
    ],
    [
      ["0xa", 100_000],
      ["0xa", 50_000],
      ["0xb", 10],
      ["0xc", 10],
    ],
  );
  const predict = activityOf(
    [
      // A: one Predict trade closed in two parts counts once.
      { trader: "0xa", source: "predict", trade: "p1", collateralUsd: 10, end: T0 + DAY, open: false },
      { trader: "0xa", source: "predict", trade: "p1", collateralUsd: 1, end: T0 + 2 * DAY, open: false },
    ],
    [
      ["0xa", 25],
      // E: only took fills that closed positions it made: on the board, with no positions.
      ["0xe", 5],
    ],
  );
  const entries = buildLeaderboard(
    [swaps, predict],
    standing({ "0xa": 50, "0xc": 900, "0xd": 1_000_000, "0xe": 50 }, { "0xa": 12 }),
    now,
  );
  eq(
    "Krystals first; then collateral-days, volume, address; holders who never traded are left out",
    entries.map(e => [e.rank, e.trader, e.krystals]),
    [
      [1, "0xc", 900],
      [2, "0xa", 50],
      [3, "0xe", 50],
      [4, "0xb", 0],
    ],
  );
  const [c, a, e, b] = entries;
  eq(
    "claimable counts with claimed: B, owed 1,000 and holding none, ranks first",
    buildLeaderboard([swaps, predict], standing({ "0xa": 50, "0xc": 900 }, {}, { "0xb": 1_000, "0xa": 5 }), now).map(
      x => [x.trader, x.krystals, x.krystalsClaimed, x.krystalsClaimable],
    ),
    [
      ["0xb", 1_000, 0, 1_000],
      ["0xc", 900, 900, 0],
      ["0xa", 55, 50, 5],
      ["0xe", 0, 0, 0],
    ],
  );
  eq(
    "A: two swaps and one Predict trade, one live",
    [a.swapCount, a.predictCount, positionCount(a), a.liveCount],
    [2, 1, 3, 1],
  );
  near("A: volume across venues", a.volumeUsd, 150_025);
  near("A: collateral across venues", a.collateralUsd, 1_511);
  near("A: collateral-days", a.collateralDays, 10_000 + 2_000 + 10 + 2);
  near("A: avg hold = collateral-days / collateral", a.avgHoldDays, 12_012 / 1_511);
  eq("earning rate where published, 0 for a wallet with none", [a.earningPerDay, b.earningPerDay], [12, 0]);
  eq("C past maturity: not live, held to maturity", [c.liveCount, c.collateralDays], [0, 500]);
  eq("E: volume only, no positions", [positionCount(e), e.avgHoldDays], [0, null]);
  eq(
    "no published rate → null for everyone",
    buildLeaderboard([swaps], standing({}, null), now).map(x => x.earningPerDay),
    [null, null, null],
  );
  eq("nothing traded → empty board", buildLeaderboard([], standing({ "0xa": 1 }), now), []);
}

// --- selectDisplayRows ---
{
  const entries = buildLeaderboard(
    [
      activityOf(
        [],
        ["0x1", "0x2", "0x3", "0x4"].map(trader => [trader, 1]),
      ),
    ],
    standing({ "0x1": 4, "0x2": 3, "0x3": 2, "0x4": 1 }),
    T0,
  );
  const view = (rows: ReturnType<typeof selectDisplayRows>) => ({
    top: rows.top.map(r => r.rank),
    own: rows.own && [rows.own.trader, rows.own.rank],
  });
  eq("top N only without a wallet", view(selectDisplayRows(entries, undefined, 2)), { top: [1, 2], own: null });
  eq("own row inside the top N is not repeated", view(selectDisplayRows(entries, "0x2", 2)), {
    top: [1, 2],
    own: null,
  });
  eq("own row below the top N keeps its real rank (any case)", view(selectDisplayRows(entries, "0X4", 2)), {
    top: [1, 2],
    own: ["0x4", 4],
  });
  eq("wallet that hasn't traded appears unranked", view(selectDisplayRows(entries, "0x9", 2)), {
    top: [1, 2],
    own: ["0x9", null],
  });
  eq("board smaller than the limit shows everyone", view(selectDisplayRows(entries, "0x4", 10)), {
    top: [1, 2, 3, 4],
    own: null,
  });
  eq("default board size is 10", LEADERBOARD_SIZE, 10);
}

// --- leaderboardCsv ---
{
  const csv = leaderboardCsv(
    buildLeaderboard(
      [activityOf([{ trader: "0xa" }], [["0xa", 100_000]])],
      standing({ "0xa": 1234.5 }, { "0xa": 6 }, { "0xa": 100 }),
      T0 + 2 * DAY,
    ),
  );
  eq("csv", csv.split("\n"), [
    "Rank,Trader,Krystals,Claimed,Claimable,Earning_Per_Day,Positions,Swaps,Predict_Trades,Live_Positions,Volume_USD,Collateral_USD,Avg_Hold_Days",
    "1,0xa,1334.50,1234.50,100.00,6.00,1,1,0,1,100000.00,1000.00,2.00",
  ]);
}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall passed");
