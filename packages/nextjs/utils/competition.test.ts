/**
 * Run: pnpm test:competition
 */
import { FundingRateOrderBookAbi } from "../../indexer/abis/FundingRateOrderBookAbi";
import { RateOrderBookAbi } from "../../indexer/abis/RateOrderBookAbi";
import {
  CompetitionBet,
  CompetitionBookFill,
  CompetitionConfig,
  CompetitionOrderBooks,
  CompetitionPricing,
  CompetitionSwap,
  HORIZON_QUEST,
  NO_ORDER_BOOKS,
  Standing,
  allocatePrizes,
  bookTradePositions,
  competitionPhase,
  firstMoveTimestamp,
  formatCountdown,
  parseQuestTs,
  payoutsByTrader,
  scoreCompetition,
  swapsNeedingValuation,
  termMultiplier,
  totalPotUsd,
  unpricedBooks,
} from "./competition";
import { competitionBooks } from "./competitionBooks";

let failures = 0;
const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = show(got) === show(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${show(got)}, want ${show(want)}`);
};
const near = (name: string, got: number | undefined, want: number, eps = 1e-6) => {
  const ok = got !== undefined && Math.abs(got - want) <= eps;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${got}, want ${want}`);
};

const DAY = 86_400;
const S = 1_800_000_000;
const E = S + 14 * DAY;
const config = { ...HORIZON_QUEST, startTs: S, endTs: E } as CompetitionConfig & { startTs: number; endTs: number };
const USDC = "0xusdc";
const pricing: CompetitionPricing = { decimals: t => (t === USDC ? 6 : undefined), usdPrice: () => 1 };
const usdc = (n: number) => String(BigInt(Math.round(n * 1e6)));

let seq = 0;
const swap = (over: Partial<CompetitionSwap> & { trader: string }): CompetitionSwap => ({
  swapId: `0x${(seq++).toString(16)}`,
  movedAt: null,
  token: USDC,
  marketId: "0xm",
  rateType: 0,
  swapTerm: DAY,
  notionalAmount: usdc(10_000),
  buyerCollateral: usdc(100),
  protocolFee: usdc(1),
  liquidationBounty: usdc(0.5),
  entryTimestamp: S + DAY,
  status: "open",
  closedTimestamp: null,
  buyerCollateralReleased: null,
  netRecipient: null,
  openNet: 0n,
  ...over,
});
const score = (swaps: CompetitionSwap[], bets: CompetitionBet[] = [], nowSec = E, extra = {}) =>
  scoreCompetition(config, swaps, NO_ORDER_BOOKS, bets, pricing, { nowSec, ...extra });
const rowOf = (res: ReturnType<typeof score>, trader: string) => res.rows.find(r => r.trader === trader);

eq("pot totals $1,000", totalPotUsd(HORIZON_QUEST), 1000);

eq("phase: unscheduled", competitionPhase(HORIZON_QUEST, S), "unscheduled");
eq("phase: upcoming", competitionPhase(config, S - 1), "upcoming");
eq("phase: live at start", competitionPhase(config, S), "live");
eq("phase: ended at end", competitionPhase(config, E), "ended");
eq("countdown days", formatCountdown(8 * DAY + 3 * 3600 + 59), "8d 3h");
eq("countdown hours", formatCountdown(5 * 3600 + 12 * 60), "5h 12m");
eq("countdown never negative", formatCountdown(-5), "0h 0m");
eq("env date: unix seconds", parseQuestTs("1800000000"), 1800000000);
eq("env date: unset is off", parseQuestTs(undefined), null);
eq("env date: blank is off", parseQuestTs("  "), null);
eq("env date: garbage is off", parseQuestTs("2026-11-01"), null);
eq("env date: non-positive is off", parseQuestTs("0"), null);

// ── Multipliers ──
eq("1d multiplier", termMultiplier(config, DAY), 1);
eq("30d multiplier", termMultiplier(config, 30 * DAY), 1.5);
eq("60d multiplier", termMultiplier(config, 60 * DAY), 2);
eq("90d multiplier", termMultiplier(config, 90 * DAY), 2.5);

// ── P/L ──
{
  const res = score([
    // Closed at expiry: released 110.5 − 100 − 1 − 0.5 = +9
    swap({ trader: "a", status: "expired", closedTimestamp: S + 2 * DAY, buyerCollateralReleased: usdc(110.5) }),
    // Open: accrued +5 − fee 1 = +4
    swap({ trader: "a", swapTerm: 30 * DAY, openNet: 5_000_000n }),
    // Buyer-liquidated: released 0 → −101.5
    swap({
      trader: "b",
      status: "liquidated",
      closedTimestamp: S + DAY + 3600,
      buyerCollateralReleased: "0",
      netRecipient: 0,
    }),
    // Opened before the window: ignored
    swap({ trader: "c", entryTimestamp: S - DAY, openNet: 99_000_000n }),
  ]);
  near("closed + open P/L", rowOf(res, "a")?.pnlUsd, 13);
  near("liquidation loses collateral, fee and bounty", rowOf(res, "b")?.pnlUsd, -101.5);
  eq("pre-window swap not scored", rowOf(res, "c"), undefined);
  eq("liquidated swap qualifies even if held < 24h", rowOf(res, "b")?.qualifyingSwaps, 1);
}
{
  const res = score([
    swap({ trader: "d", openNet: null }),
    // Early exit inside 24h: P/L still counts, swap does not qualify
    swap({ trader: "e", status: "earlyExit", closedTimestamp: S + DAY + 3600, buyerCollateralReleased: usdc(80) }),
  ]);
  eq("unread open swap is pending", rowOf(res, "d")?.pendingValuations, 1);
  const escrowed = score([
    swap({ trader: "x", status: "expired", closedTimestamp: S + 2 * DAY, buyerCollateralReleased: "0" }),
  ]);
  eq("nothing released on a non-liquidation close is pending", rowOf(escrowed, "x")?.pendingValuations, 1);
  near("…and not scored as a loss", rowOf(escrowed, "x")?.pnlUsd, 0);
  const poolLiquidated = score([
    swap({
      trader: "y",
      status: "liquidated",
      closedTimestamp: S + 2 * DAY,
      buyerCollateralReleased: "0",
      netRecipient: 1,
    }),
  ]);
  eq("pool liquidation with nothing released is pending", rowOf(poolLiquidated, "y")?.pendingValuations, 1);
  near("early exit loss counts", rowOf(res, "e")?.pnlUsd, -21.5);
  eq("early exit < 24h does not qualify", rowOf(res, "e")?.qualifyingSwaps, 0);
  eq("not ranked for P/L without a qualifying swap", res.standings.pnl.map(s => s.trader).includes("e"), false);
}
{
  // Final calc: a swap closed after the end block is open at the scoring time.
  const late = swap({
    trader: "f",
    status: "expired",
    closedTimestamp: E + DAY,
    buyerCollateralReleased: usdc(500),
    openNet: 2_000_000n,
    swapTerm: 30 * DAY,
  });
  eq("closed-after-end swap needs valuation", swapsNeedingValuation([late], S, E).length, 1);
  near("valued at its accrued net, not its later close", rowOf(score([late]), "f")?.pnlUsd, 1);
}

// ── Most committed + holders pool ──
{
  const t = S + 11 * DAY; // swaps opened at S+1d → held 10 days
  const held = swap({ trader: "g", swapTerm: 90 * DAY });
  const moved = swap({ trader: "h", swapTerm: 90 * DAY, movedAt: S + 5 * DAY });
  const movedLater = swap({ trader: "i", swapTerm: 90 * DAY, movedAt: t + DAY });
  const res = score([held, moved, movedLater], [], t);
  near("held 90d: 100 × 10d × 2.5", rowOf(res, "g")?.committed, 2500);
  near("transferred: 1×", rowOf(res, "h")?.committed, 1000);
  near("transferred after the scoring time: still held", rowOf(res, "i")?.committed, 2500);
  near("holders weight = collateral × multiplier", rowOf(res, "g")?.holdersWeight, 250);
  eq("transferred swap leaves the pool", rowOf(res, "h")?.holdersWeight, 0);
}
{
  const t = S + 11 * DAY;
  const exited = swap({
    trader: "j",
    swapTerm: 60 * DAY,
    status: "earlyExit",
    closedTimestamp: S + 6 * DAY,
    buyerCollateralReleased: usdc(100),
  });
  const fresh = swap({ trader: "k", swapTerm: 30 * DAY, entryTimestamp: t - 2 * DAY });
  const res = score([exited, fresh], [], t);
  near("early exit: 100 × 5d × 1", rowOf(res, "j")?.committed, 500);
  eq("opened 2 days before scoring: not in pool yet", rowOf(res, "k")?.holdersWeight, 0);
  near("…but still earns committed with multiplier", rowOf(res, "k")?.committed, 100 * 2 * 1.5);
}
{
  // Hedged pair: same token and term, both directions; bonus only on the larger side.
  const t = S + 11 * DAY;
  const fixed = swap({ trader: "l", swapTerm: 90 * DAY, buyerCollateral: usdc(300), rateType: 0 });
  const floating = swap({ trader: "l", swapTerm: 90 * DAY, buyerCollateral: usdc(100), rateType: 1 });
  const res = score([fixed, floating], [], t);
  // base: (300 + 100) × 10 = 4000; bonus: 300 × 10 × 1.5 = 4500
  near("hedged committed", rowOf(res, "l")?.committed, 8500);
  near("hedged pool weight: larger side only", rowOf(res, "l")?.holdersWeight, 750);
}

eq("never moved", firstMoveTimestamp([]), null);
eq("first transfer is the move (wrapping included)", firstMoveTimestamp([{ timestamp: 50 }, { timestamp: 40 }]), 40);
{
  // Close exactly at the scoring time is outside [start, t): the swap was open at t.
  const t = S + 11 * DAY;
  const atEnd = swap({
    trader: "p",
    swapTerm: 60 * DAY,
    status: "earlyExit",
    closedTimestamp: t,
    buyerCollateralReleased: usdc(90),
    openNet: 3_000_000n,
  });
  eq("close at t needs valuation", swapsNeedingValuation([atEnd], S, t).length, 1);
  const res = score([atEnd], [], t);
  near("valued as open at t", rowOf(res, "p")?.pnlUsd, 2);
  near("keeps its multiplier", rowOf(res, "p")?.committed, 100 * 10 * 2);
}
{
  // Hedge bonus judged per measure: fixed has the bigger committed extra, floating the bigger pool weight.
  const t = S + 14 * DAY;
  const fixed = swap({ trader: "q", swapTerm: 30 * DAY, buyerCollateral: usdc(1000), entryTimestamp: S, rateType: 0 });
  const floating = swap({
    trader: "q",
    swapTerm: 30 * DAY,
    buyerCollateral: usdc(1400),
    entryTimestamp: S + 11 * DAY,
    rateType: 1,
  });
  const res = score([fixed, floating], [], t);
  // base 1000×14 + 1400×3 = 18200; extra max(7000, 2100) = 7000
  near("hedge committed uses the larger extra", rowOf(res, "q")?.committed, 25200);
  near("hedge pool uses the larger weight", rowOf(res, "q")?.holdersWeight, 2100);
}

// ── Rate Up/Down ──
{
  const bets: CompetitionBet[] = [];
  for (let d = 1; d <= 5; d++)
    bets.push({ trader: "n", round: S + d * DAY, placedTimestamp: S + (d - 1) * DAY + 60, stakeUsd: 20, pnlUsd: 3 });
  bets.push({ trader: "n", round: S + 6 * DAY, placedTimestamp: S + 5 * DAY, stakeUsd: 20, pnlUsd: null });
  bets.push({ trader: "o", round: S + DAY, placedTimestamp: S + 60, stakeUsd: 5, pnlUsd: 4 });
  bets.push({ trader: "r", round: S, placedTimestamp: S - 3600, stakeUsd: 20, pnlUsd: 1 });
  bets.push({ trader: "r", round: E, placedTimestamp: E - 3600, stakeUsd: 20, pnlUsd: 1 });
  const res = score([], bets);
  eq("rounds played", rowOf(res, "n")?.roundsPlayed, 6);
  near("bet P/L from settled rounds", rowOf(res, "n")?.betPnlUsd, 15);
  eq("unsettled round pending", rowOf(res, "n")?.pendingValuations, 1);
  eq("5 rounds ranks for P/L", res.standings.pnl[0]?.trader, "n");
  eq("stake under $10 is not a round", rowOf(res, "o")?.roundsPlayed, 0);
  eq("round closing at start counts, at end does not", rowOf(res, "r")?.roundsPlayed, 1);
}

// ── Allocation ──
const st = (rows: [string, number][]): Standing[] => {
  const out: Standing[] = [];
  rows.forEach(([trader, value], i) =>
    out.push({ trader, value, rank: i > 0 && value === rows[i - 1][1] ? out[i - 1].rank : i + 1 }),
  );
  return out;
};
const empty = { pnl: [], committed: [], holders: [], loser: [] } as Record<string, Standing[]>;
{
  const { awards } = allocatePrizes(config, {
    ...empty,
    pnl: st([
      ["a", 50],
      ["b", 50],
      ["c", 10],
    ]),
  } as never);
  eq(
    "tie splits 1st+2nd",
    awards.filter(a => a.category === "pnl").map(a => [a.trader, a.usd]),
    [
      ["a", 225],
      ["b", 225],
      ["c", 50],
    ],
  );
}
{
  const { awards } = allocatePrizes(
    config,
    {
      ...empty,
      pnl: st([
        ["w", 9],
        ["x", 1],
      ]),
      committed: st([
        ["w", 9],
        ["y", 1],
      ]),
      loser: st([
        ["w", 9],
        ["z", 1],
      ]),
    } as never,
    { all: new Set(["x"]) },
  );
  const pnl = awards.filter(a => a.category === "pnl").map(a => a.trader);
  const loser = awards.filter(a => a.category === "loser").map(a => a.trader);
  eq("excluded wallet skipped", pnl, ["w"]);
  eq("3rd ranked prize passes down", loser, ["z"]);
}
{
  // Pool $150, cap $25: one whale capped, the rest re-split; nobody else → the leftover is kept.
  const { awards } = allocatePrizes(config, {
    ...empty,
    holders: st([
      ["big", 1000],
      ["s1", 10],
      ["s2", 10],
    ]),
  } as never);
  const pay = payoutsByTrader(awards);
  near("whale capped", pay.get("big"), 25);
  near("small holder capped after re-split", pay.get("s1"), 25);
  const { awards: lone, unallocatedUsd: kept } = allocatePrizes(config, {
    ...empty,
    holders: st([["solo", 5]]),
    committed: st([
      ["c1", 9],
      ["c2", 1],
    ]),
  } as never);
  const p2 = payoutsByTrader(lone);
  near("solo holder capped", p2.get("solo"), 25);
  near("the rest of the pool is kept", kept, 125);
  near("the committed winner (c1) gets only its prize", p2.get("c1"), 250);
  eq("…a single committed prize: c2 gets nothing", p2.get("c2"), undefined);
  const orphan = allocatePrizes(config, { ...empty, holders: st([["solo", 5]]) } as never);
  near("leftover reported unallocated", orphan.unallocatedUsd, 125);
}
{
  // Per-category exclusion: out of the booby prize only.
  const { awards } = allocatePrizes(
    config,
    {
      ...empty,
      loser: st([
        ["lp", 90],
        ["t", 10],
      ]),
      pnl: st([["lp", 5]]),
    } as never,
    { byCategory: { loser: new Set(["lp"]) } },
  );
  eq(
    "excluded from loser only",
    awards.map(a => [a.category, a.trader]),
    [
      ["pnl", "lp"],
      ["loser", "t"],
    ],
  );
}
{
  // Pool and raffle don't count toward the ranked limit.
  const { awards } = allocatePrizes(config, {
    ...empty,
    holders: st([["w", 1]]),
    pnl: st([["w", 2]]),
    committed: st([["w", 2]]),
  } as never);
  eq("pool exempt from the 2-prize limit", awards.filter(a => a.trader === "w").length, 3);
}

// ── Predict: order book trades, held to the same rules as swaps ──
// A series as the book opens one: band centre 5% ± 1.5%, so its band is the opening index grown at 3.5% and 6.5% over
// the day, above anything the index reaches before late in the day.
const RAY = 10n ** 27n;
const WAD = 10n ** 18n;
const YEAR = 31_536_000n;
const BOOK = "0xbook";
const FUNDING = "0xfunding";
const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const X = S + 2 * DAY; // the series' expiry
const A = S + DAY; // the series opens 24h before it, at index RAY
const wad = (rate: number) => BigInt(Math.round(rate * 1e18));
/** `index` grown at `rate` simple interest for `seconds` (RateOrderBookMath.grow). */
const grow = (index: bigint, rate: number, seconds: number) =>
  index + (index * wad(rate) * BigInt(seconds)) / (WAD * YEAR);
const LO = grow(RAY, 0.035, DAY);
const HI = grow(RAY, 0.065, DAY);
const SETTLE = grow(RAY, 0.06, DAY); // the rate ran at 6%
let fillSeq = 0;
/** A fill as the contract records it (RateOrderBookMath.legs, or FundingRateOrderBook._legs on `FUNDING`). */
const fill = (o: {
  maker: string;
  taker: string;
  /** The maker's side: 1 = RECEIVE_FIXED, so the taker goes Up (pays fixed). */
  makerSide: number;
  usd?: number;
  /** Exact raw notional, as a "close all" sizes it. */
  notional?: bigint;
  rate: number;
  at: number;
  index?: bigint;
  book?: string;
  tx?: string;
  fee?: number;
  rebate?: number;
}): CompetitionBookFill => {
  const notional = o.notional ?? BigInt(Math.round((o.usd ?? 0) * 1e6));
  const index = o.index ?? RAY;
  const book = o.book ?? BOOK;
  const funding = book === FUNDING;
  const tau = BigInt(X - (funding ? o.at - (o.at % 3600) : o.at));
  const interest = (notional * wad(o.rate) * tau) / (WAD * YEAR);
  return {
    id: `${String(o.at).padStart(12, "0")}-${String(fillSeq++).padStart(6, "0")}`,
    book,
    expiry: X,
    maker: o.maker,
    taker: o.taker,
    makerSide: o.makerSide,
    notional: String(notional),
    indexAtFill: String(index),
    fixedLeg: String((funding ? (notional * index) / RAY : notional) + interest),
    indexUnits: String(funding ? notional * WAD : (notional * 10n ** 45n) / index),
    fee: usdc(o.fee ?? 0.01),
    rebate: usdc(o.rebate ?? 0),
    timestamp: o.at,
    txHash: o.tx ?? `0xtx${fillSeq}`,
  };
};
const FUNDING_OPEN = 100n * RAY;
const books = (
  fills: CompetitionBookFill[],
  {
    settle = null as bigint | null,
    index = null as { value: bigint; at: number } | null,
    fundingIndex = null as { value: bigint; at: number } | null,
    token = BASE_USDC,
  } = {},
): CompetitionOrderBooks => ({
  books: new Map([
    [BOOK, { kind: "cumulative", token, decimals: 6, index }],
    [FUNDING, { kind: "funding", token, decimals: 6, index: fundingIndex }],
  ]),
  series: new Map([
    [
      `${BOOK}-${X}`,
      {
        indexLo: String(LO),
        indexHi: String(HI),
        settlementIndex: settle === null ? null : String(settle),
        finalizedAt: settle === null ? null : X + 600,
      },
    ],
    [
      `${FUNDING}-${X}`,
      {
        indexLo: String(FUNDING_OPEN - RAY / 1000n),
        indexHi: String(FUNDING_OPEN + RAY / 1000n),
        settlementIndex: null,
        finalizedAt: null,
      },
    ],
  ]),
  fills,
});
const scoreBooks = (orderBooks: CompetitionOrderBooks, nowSec = E, swaps: CompetitionSwap[] = []) =>
  scoreCompetition(config, swaps, orderBooks, [], pricing, { nowSec });

{
  // Held to expiry: Up $1,000 at 5% with 18h left, against a resting order that receives fixed.
  const at = A + 6 * 3600;
  const trade = fill({
    maker: "mm",
    taker: "u",
    makerSide: 1,
    usd: 1000,
    rate: 0.05,
    at,
    index: grow(RAY, 0.06, 6 * 3600),
    rebate: 0.005,
  });
  // The same trade taken the other way: Down, receiving the fixed leg.
  const down = fill({
    maker: "mm",
    taker: "d",
    makerSide: 0,
    usd: 1000,
    rate: 0.05,
    at,
    index: grow(RAY, 0.06, 6 * 3600),
  });
  const res = scoreBooks(books([trade, down], { settle: SETTLE }));
  // Settlement pays +0.020543 on the fixed leg's 1,000.102739; less the 0.01 fee
  near("predict: held to expiry pays at settlement, after the fee", rowOf(res, "u")?.bookPnlUsd, 0.010543);
  // Down's own payoff, rounded toward −∞ as the contract does, less its fee
  near("predict: the Down side pays at settlement too", rowOf(res, "d")?.bookPnlUsd, -0.030544);
  eq("predict: makers earn nothing for now, like SwapCore LPs", rowOf(res, "mm"), undefined);
  near("predict: book P/L is in the total", rowOf(res, "u")?.pnlUsd, 0.010543);
  eq("predict: held to expiry qualifies under 24h, like an expired swap", rowOf(res, "u")?.qualifyingSwaps, 1);
  // Margin: the loss at the band's floor (the book's own floor for the trade), × 18h
  near("predict: committed = margin × days held", rowOf(res, "u")?.committed, 0.047947 * 0.75);
  near(
    "predict: the receive-fixed side's margin is its loss at the band's top",
    rowOf(res, "d")?.committed,
    0.034242 * 0.75,
  );
  eq("predict: qualifying trade ranks for P/L", res.standings.pnl.map(s => s.trader).includes("u"), true);
  near("predict: taker volume", rowOf(res, "u")?.volumeUsd, 1000);
  near("predict: the Down taker's volume", rowOf(res, "d")?.volumeUsd, 1000);
  const unsettled = scoreBooks(books([trade]));
  eq("predict: expired, series not finalized → pending", rowOf(unsettled, "u")?.pendingValuations, 1);
  eq("predict: …and still qualifies", rowOf(unsettled, "u")?.qualifyingSwaps, 1);
}
{
  // "Close all" 3h later at 6%: sized from the index then, so it leaves dust (units round down).
  const i2 = grow(RAY, 0.06, 3 * 3600);
  const units = (10n ** 9n * 10n ** 45n) / RAY;
  const trades = [
    fill({ maker: "mm", taker: "c", makerSide: 1, usd: 1000, rate: 0.05, at: A }),
    fill({
      maker: "mm",
      taker: "c",
      makerSide: 0,
      notional: (units * i2) / 10n ** 45n,
      rate: 0.06,
      at: A + 3 * 3600,
      index: i2,
    }),
  ];
  const live = scoreBooks(
    books(trades, { index: { value: grow(RAY, 0.06, 4 * 3600), at: A + 4 * 3600 } }),
    A + 4 * 3600,
  );
  // Locked in: both fixed legs and fees on the closed units; the dust left open is worth nothing
  near("predict: a closed trade's P/L is locked in before settlement", rowOf(live, "c")?.bookPnlUsd, 0.007401);
  eq("predict: closed inside 24h does not qualify, like an early exit", rowOf(live, "c")?.qualifyingSwaps, 0);
  near("predict: opening and closing both count as volume", rowOf(live, "c")?.volumeUsd, 2000.020547);
  eq("predict: the resting orders it traded against earn nothing", rowOf(live, "mm"), undefined);
  const ended = scoreBooks(books(trades, { settle: SETTLE }));
  eq("predict: the dust a close leaves doesn't qualify once the series ends", rowOf(ended, "c")?.qualifyingSwaps, 0);
  eq("predict: …so no P/L rank", ended.standings.pnl.map(s => s.trader).includes("c"), false);
  near("predict: locked-in result unchanged by settlement", rowOf(ended, "c")?.bookPnlUsd, 0.007401);
}
{
  // Opened with a take, closed 3h later by the wallet's own resting order (it is the maker on the close): the close
  // still ends its position, though maker fills earn nothing themselves.
  const i2 = grow(RAY, 0.06, 3 * 3600);
  const units = (10n ** 9n * 10n ** 45n) / RAY;
  const res = scoreBooks(
    books(
      [
        fill({ maker: "mm", taker: "r", makerSide: 1, usd: 1000, rate: 0.05, at: A }),
        fill({
          maker: "r",
          taker: "x",
          makerSide: 1,
          notional: (units * i2) / 10n ** 45n,
          rate: 0.06,
          at: A + 3 * 3600,
          index: i2,
          fee: 0,
        }),
      ],
      { settle: SETTLE },
    ),
  );
  // Both fixed legs on the closed units, less the opening fee; the resting order paid none
  near(
    "predict: a position closed by a resting order is locked in at that close",
    rowOf(res, "r")?.bookPnlUsd,
    0.017401,
  );
  eq("predict: …an early exit, so it doesn't qualify", rowOf(res, "r")?.qualifyingSwaps, 0);
  eq("predict: …and the dust left open isn't pending once settled", rowOf(res, "r")?.pendingValuations, 0);
  near("predict: only the take counts as its volume", rowOf(res, "r")?.volumeUsd, 1000);
  eq("predict: whoever took the resting order is scored", rowOf(res, "x")?.volumeUsd !== undefined, true);
}
{
  // One take that walks two resting orders is one trade: $60 + $60 = $120 clears the $100 minimum.
  const res = scoreBooks(
    books(
      [
        fill({ maker: "mm1", taker: "m", makerSide: 1, usd: 60, rate: 0.05, at: A, tx: "0xbig", fee: 0 }),
        fill({ maker: "mm2", taker: "m", makerSide: 1, usd: 60, rate: 0.051, at: A, tx: "0xbig", fee: 0 }),
      ],
      { settle: SETTLE },
    ),
  );
  eq("predict: fills in one transaction are one trade", rowOf(res, "m")?.qualifyingSwaps, 1);
  eq("predict: makers aren't scored", [rowOf(res, "mm1"), rowOf(res, "mm2")], [undefined, undefined]);
}
{
  // Up $1,000, then $400 of it closed 2h later at 6%; the rest held to expiry.
  const res = scoreBooks(
    books(
      [
        fill({ maker: "mm", taker: "p", makerSide: 1, usd: 1000, rate: 0.05, at: A }),
        fill({
          maker: "mm",
          taker: "p",
          makerSide: 0,
          usd: 400,
          rate: 0.06,
          at: A + 2 * 3600,
          index: grow(RAY, 0.06, 7200),
        }),
      ],
      { settle: SETTLE },
    ),
  );
  near("predict: partial close splits P/L by units", rowOf(res, "p")?.bookPnlUsd, 0.007399);
  eq("predict: the $600 held to expiry qualifies, counted once per trade", rowOf(res, "p")?.qualifyingSwaps, 1);
  near("predict: only the held part's margin is committed", rowOf(res, "p")?.committed, 0.024657);
  near("predict: partial close volume", rowOf(res, "p")?.volumeUsd, 1400);
}
{
  // The same trade closed in part: its two positions carry $400 and $600 of the opening fill, $1,000 once in all.
  const orderBooks = books(
    [
      fill({ maker: "mm", taker: "p", makerSide: 1, usd: 1000, rate: 0.05, at: A }),
      fill({
        maker: "mm",
        taker: "p",
        makerSide: 0,
        usd: 400,
        rate: 0.06,
        at: A + 2 * 3600,
        index: grow(RAY, 0.06, 7200),
      }),
    ],
    { settle: SETTLE },
  );
  const parts = bookTradePositions(config, orderBooks, pricing, S, E).positions.filter(p => p.trader === "p");
  const opening = parts.map(p => (p.openingFills ?? []).reduce((s, f) => s + f.notionalUsd, 0)).sort((a, b) => a - b);
  // Split by index units, as each part's notional is: about $400 and $600 (the close's units are at another rate).
  near("predict: a partial close splits the opening fills, not repeats them (part 1)", opening[0], 400, 0.01);
  near("predict: … (part 2)", opening[1], 600, 0.01);
  near("predict: … adding up to the trade once", opening[0] + opening[1], 1000, 1e-5);
}
{
  // Still open 12h in, the index grown at 6% — still below the band's floor, as it is for most of the day.
  const trades = [fill({ maker: "mm", taker: "o", makerSide: 1, usd: 1000, rate: 0.05, at: A })];
  const t = A + 12 * 3600;
  const res = scoreBooks(books(trades, { index: { value: grow(RAY, 0.06, 12 * 3600), at: t } }), t);
  // index growth on the units: +0.082191; half the fixed leg's interest: −0.068493; fee: −0.01
  near("predict: open trade at its accrued net, index not lifted to the band", rowOf(res, "o")?.bookPnlUsd, 0.003698);
  eq("predict: open under 24h does not qualify yet", rowOf(res, "o")?.qualifyingSwaps, 0);
  const stale = scoreBooks(books(trades, { index: { value: grow(RAY, 0.06, 11 * 3600), at: A + 11 * 3600 } }), t);
  near("predict: both legs accrue to when the index was read", rowOf(stale, "o")?.bookPnlUsd, 0.002557);
  const unread = scoreBooks(books(trades), t);
  eq("predict: open trade without the book's index is pending", rowOf(unread, "o")?.pendingValuations, 1);
  const withSwap = scoreBooks(books(trades, { index: { value: grow(RAY, 0.06, 12 * 3600), at: t } }), t, [
    swap({
      trader: "o",
      entryTimestamp: A + 3600,
      status: "earlyExit",
      closedTimestamp: A + 7200,
      buyerCollateralReleased: usdc(110),
    }),
  ]);
  near("predict: swaps and Predict trades add up in P/L", rowOf(withSwap, "o")?.pnlUsd, 0.003698 + 8.5);
}
{
  // Funding book: entry at the fill hour's index, fixed leg from that hour's start; valued at the last reported hour.
  const trades = [
    fill({
      maker: "mm",
      taker: "h",
      makerSide: 1,
      usd: 1000,
      rate: 0.05,
      at: A + 1800,
      index: FUNDING_OPEN,
      book: FUNDING,
    }),
  ];
  const t = A + 12 * 3600 + 1800;
  const res = scoreBooks(
    books(trades, { fundingIndex: { value: FUNDING_OPEN + RAY / 10_000n, at: A + 12 * 3600 } }),
    t,
  );
  // 0.01% funding on 1,000: +0.1; 12h of 24h of the fixed leg's 0.136986: −0.068493; fee: −0.01
  near("predict: open funding trade at its accrued net", rowOf(res, "h")?.bookPnlUsd, 0.021507);
  eq("predict: …not pending", rowOf(res, "h")?.pendingValuations, 0);
}
{
  // Flip: Up $1,000, then Down $1,500 an hour later closes it and opens $500 Down, held to expiry.
  const res = scoreBooks(
    books(
      [
        fill({ maker: "mm", taker: "f", makerSide: 1, usd: 1000, rate: 0.05, at: A }),
        fill({ maker: "mm", taker: "f", makerSide: 0, usd: 1500, rate: 0.05, at: A + 3600 }),
      ],
      { settle: SETTLE },
    ),
  );
  eq("predict: a trade past flat opens the other side, which qualifies", rowOf(res, "f")?.qualifyingSwaps, 1);
  eq("predict: …and both parts are valued", rowOf(res, "f")?.pendingValuations, 0);
}
{
  // Opened before the quest and closed in it: not scored (like a swap), but the closing fill is volume.
  const res = scoreBooks(
    books([
      fill({ maker: "mm", taker: "early", makerSide: 1, usd: 1000, rate: 0.05, at: S - 3600 }),
      fill({ maker: "mm", taker: "early", makerSide: 0, usd: 1000, rate: 0.05, at: S + 3600 }),
    ]),
  );
  near("predict: pre-quest trade not scored", rowOf(res, "early")?.bookPnlUsd, 0);
  near("predict: …its in-quest close still counts as volume", rowOf(res, "early")?.volumeUsd, 1000);
  const late = scoreBooks(books([fill({ maker: "mm", taker: "z", makerSide: 1, usd: 1000, rate: 0.05, at: E })]));
  eq("predict: a fill at the end is outside the window", rowOf(late, "z"), undefined);
}
{
  // A book whose collateral isn't a par token is never priced.
  const kusd = books([fill({ maker: "mm", taker: "k", makerSide: 1, usd: 1000, rate: 0.05, at: A })], {
    token: "0xkusd",
  });
  eq("predict: unpriced books are reported", unpricedBooks(config, kusd.books), [BOOK, FUNDING]);
  eq("predict: …and their trades are not scored", rowOf(scoreBooks(kusd), "k"), undefined);
  eq("predict: Base USDC is a par token", unpricedBooks(config, books([]).books), []);
}
{
  // A book the quest scores but the indexer doesn't watch would drop its trades silently: CI fails instead.
  const indexed = new Set(
    [...Object.values(RateOrderBookAbi.addresses), ...Object.values(FundingRateOrderBookAbi.addresses)].flatMap(list =>
      list.map(a => a.toLowerCase()),
    ),
  );
  eq(
    "predict: every order book the quest scores is indexed (packages/indexer/abis/RateOrderBookAbi.ts, FundingRateOrderBookAbi.ts)",
    competitionBooks(HORIZON_QUEST.orderBookChainId)
      .map(b => b.book)
      .filter(book => !indexed.has(book)),
    [],
  );
  eq(
    "predict: the quest scores at least one order book",
    competitionBooks(HORIZON_QUEST.orderBookChainId).length > 0,
    true,
  );
}

if (failures > 0) {
  console.error(`\n${failures} test(s) failed`);
  process.exit(1);
}
console.log("\nAll competition tests passed");
