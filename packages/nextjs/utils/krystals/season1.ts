import { KRYSTALS_ORDER_BOOKS } from "../../krystals_config";
import {
  type BookFill,
  type BookKind,
  type BookSeries,
  bookPositions,
  bookSeriesKey,
  closedResult,
  settledResult,
  takerOpened,
} from "../orderBookTrades";
import { KRYSTAL_DECIMALS } from "./season0";

/**
 * Krystals after Season 0: the road to 10,000 and then 25,000 holders (tasks/todo.md, founder spec
 * 2026-10-20). Papertrade-style: the earliest users earn the most per dollar, and the rate drops
 * at holder milestones.
 *
 *   - Early wallets (beta KTK + Season 0 Points) start with EARLY_SHARE of the cap, each in
 *     proportion to what they held at T0. They count as holders from the start.
 *   - Weight = collateral (USD) × days held × tenor multiplier, for swap legs and order book trades
 *     alike: an order book trade is read as a position like a swap leg (see orderBookPositions). A position that
 *     closes at a loss adds (lossMultiplier − 1) × its whole weight in the period it closes. Hedging both sides is
 *     intended.
 *   - Each 6-hour period pays weight × the current rate. The rate comes from the season's ladder,
 *     by how many holders there were when the period began. No activity mints nothing.
 *   - Each season has a pot. A season ends once it has `untilHolders` holders or has spent its pot,
 *     and the next season starts with the following period. Whatever a season doesn't spend is
 *     never minted.
 *   - Whale guard: in any week, a season mints at most WEEKLY_CAP_BPS of its pot. Only when a
 *     period's earnings exceed what is left are they scaled down pro rata.
 *   - A holder is a wallet with at least HOLDER_MIN_WEIGHT of lifetime weight, claimed or not.
 *
 * Pure and import-light so `season1.test.ts` runs under plain tsx.
 */

const UNIT = 10n ** BigInt(KRYSTAL_DECIMALS);
export const SECONDS_PER_DAY = 86_400;
export const WEEK_SECONDS = 7 * SECONDS_PER_DAY;
/** Roots are published per 6-hour period. */
export const PERIOD_SECONDS = 6 * 3_600;
export const PERIODS_PER_WEEK = WEEK_SECONDS / PERIOD_SECONDS;

/**
 * Season 1 starts here (Mon 19 Oct 2026 18:00 UTC): Season 0 Points freeze, the head start is taken,
 * period 1 begins. The krystals lambda refuses to run with a different KRYSTALS_T0.
 */
export const SEASON1_T0 = 1_792_432_800;

/** Total Krystals that can ever exist, 18-decimal units. */
export const CAP = 21_000_000_000n * UNIT;
/** Share of the cap the early wallets start with (beta KTK + Season 0), in basis points. */
export const EARLY_SHARE_BPS = 200n;
export const EARLY_TOTAL = (CAP * EARLY_SHARE_BPS) / 10_000n;

/** How activity turns into weight. */
export interface SeasonRules {
  /** A position that closes at a loss weighs this many times a winner over its life. */
  lossMultiplier: number;
  /** Weight multiplier by term in days. A term missing here earns nothing. */
  tenorMultiplier: Readonly<Record<number, number>>;
}

export interface SeasonPlan {
  season: number;
  /** The most this season can ever mint, 18-decimal units. */
  pot: bigint;
  /** The season ends once there are this many holders. */
  untilHolders: number;
  /** Krystals per weighted $-day, by holders when a period begins: the first rung with holders below `belowHolders`. */
  ladder: readonly { belowHolders: number; rate: number }[];
  rules: SeasonRules;
}

const RULES: SeasonRules = { lossMultiplier: 10, tenorMultiplier: { 1: 1, 30: 2, 60: 3, 90: 4 } };

/**
 * The seasons, in order. To change anything, ADD a season; never edit one that has started. Every
 * closed period records its season, rate, ceiling and rules, and the krystals lambda refuses to
 * publish if replaying this table no longer gives the same values, so a change only ever applies
 * going forward. After the last season ends, nothing more is minted until a season is added.
 */
export const SEASONS: readonly SeasonPlan[] = [
  {
    season: 1,
    pot: (CAP * 2_000n) / 10_000n, // 20% = 4.2B
    untilHolders: 10_000,
    ladder: [
      { belowHolders: 1_000, rate: 42 },
      { belowHolders: 3_000, rate: 21 },
      { belowHolders: 10_000, rate: 10.5 },
    ],
    rules: RULES,
  },
  {
    season: 2,
    pot: (CAP * 1_000n) / 10_000n, // 10% = 2.1B
    untilHolders: 25_000,
    ladder: [{ belowHolders: 25_000, rate: 2.1 }],
    rules: RULES,
  },
];

/** A season mints at most this share of its pot in any one week, in basis points. */
export const WEEKLY_CAP_BPS = 500n;
/** Lifetime weight that makes a wallet a holder: $100 of collateral held one day at a 1x tenor. */
export const HOLDER_MIN_WEIGHT = 100;

/** Today's rules, for callers that only need the multipliers. */
export const LOSS_MULTIPLIER = RULES.lossMultiplier;
export const TENOR_MULTIPLIER = RULES.tenorMultiplier;

/** 1-based week of a 1-based period (period 1 starts at T0). */
export const weekOfPeriod = (period: number) => Math.floor((period - 1) / PERIODS_PER_WEEK) + 1;

/** Where the program stands at the start of a period. */
export interface Progress {
  /** Season in force; past the last entry in the table, nothing is minted. */
  season: number;
  holders: number;
  /** Krystals `season` has minted so far. */
  seasonMinted: bigint;
  /** The week `weekMinted` is for. */
  week: number;
  /** Krystals `season` has minted in `week`. */
  weekMinted: bigint;
}

export const initialProgress = (earlyHolders: number, table: readonly SeasonPlan[] = SEASONS): Progress =>
  rollover({ season: 1, holders: earlyHolders, seasonMinted: 0n, week: 1, weekMinted: 0n }, table);

/** Move past every season that has met its holder goal or spent its pot. */
function rollover(progress: Progress, table: readonly SeasonPlan[]): Progress {
  let p = progress;
  for (let plan = table[p.season - 1]; plan; plan = table[p.season - 1]) {
    if (p.holders < plan.untilHolders && p.seasonMinted < plan.pot) break;
    p = { ...p, season: p.season + 1, seasonMinted: 0n, weekMinted: 0n };
  }
  return p;
}

export interface PeriodTerms {
  season: number;
  /** Krystals per weighted $-day; 0 once every season has ended. */
  rate: number;
  /** The most this period may mint: what is left of the pot and of the week's cap. */
  ceiling: bigint;
  rules: SeasonRules | null;
}

/** The terms for `period`, from the progress at its start. */
export function periodTerms(progress: Progress, period: number, table: readonly SeasonPlan[] = SEASONS): PeriodTerms {
  const plan = table[progress.season - 1];
  if (!plan) return { season: progress.season, rate: 0, ceiling: 0n, rules: null };
  const rung = plan.ladder.find(r => progress.holders < r.belowHolders) ?? plan.ladder[plan.ladder.length - 1];
  const weekMinted = weekOfPeriod(period) === progress.week ? progress.weekMinted : 0n;
  const weekLeft = (plan.pot * WEEKLY_CAP_BPS) / 10_000n - weekMinted;
  const potLeft = plan.pot - progress.seasonMinted;
  const ceiling = weekLeft < potLeft ? weekLeft : potLeft;
  return { season: plan.season, rate: rung.rate, ceiling: ceiling > 0n ? ceiling : 0n, rules: plan.rules };
}

/** Progress at the start of the period after `period`, given what it minted and the holders at its end. */
export function advance(
  progress: Progress,
  period: number,
  minted: bigint,
  holders: number,
  table: readonly SeasonPlan[] = SEASONS,
): Progress {
  const week = weekOfPeriod(period);
  const weekMinted = (week === progress.week ? progress.weekMinted : 0n) + minted;
  return rollover({ ...progress, holders, seasonMinted: progress.seasonMinted + minted, week, weekMinted }, table);
}

/** What the app shows: the season, the holder count, the current rate and the next cliff. */
export interface ProgramStatus {
  season: number;
  holders: number;
  rate: number;
  /** The holder count the season ends at; null once every season has ended. */
  goal: number | null;
  /** The next rate change: at `holders`, the rate becomes `rate`. Null after the last season. */
  nextCliff: { holders: number; rate: number } | null;
  pot: string;
  potMinted: string;
}

export function programStatus(progress: Progress, table: readonly SeasonPlan[] = SEASONS): ProgramStatus {
  const plan = table[progress.season - 1];
  if (!plan) {
    return {
      season: progress.season,
      holders: progress.holders,
      rate: 0,
      goal: null,
      nextCliff: null,
      pot: "0",
      potMinted: "0",
    };
  }
  const found = plan.ladder.findIndex(r => progress.holders < r.belowHolders);
  const index = found === -1 ? plan.ladder.length - 1 : found;
  const rung = plan.ladder[index];
  const next = plan.ladder[index + 1] ?? table[plan.season]?.ladder[0];
  return {
    season: plan.season,
    holders: progress.holders,
    rate: rung.rate,
    goal: plan.untilHolders,
    nextCliff: next ? { holders: rung.belowHolders, rate: next.rate } : null,
    pot: plan.pot.toString(),
    potMinted: progress.seasonMinted.toString(),
  };
}

/**
 * Head start: scale each early wallet's existing balance (beta KTK + Season 0, 18-decimal units)
 * so the cohort adds up to EARLY_TOTAL. Returns the extra to mint on top of what each wallet
 * already holds on Base; floored, so the total never exceeds EARLY_TOTAL.
 */
export function headStartTopUps(
  existing: ReadonlyMap<string, bigint>,
  alreadyOnBase: ReadonlyMap<string, bigint>,
): Map<string, bigint> {
  const total = [...existing.values()].reduce((sum, v) => sum + v, 0n);
  if (total === 0n) throw new Error("No early balances");
  const out = new Map<string, bigint>();
  for (const [account, amount] of existing) {
    const target = (amount * EARLY_TOTAL) / total;
    const held = alreadyOnBase.get(account) ?? 0n;
    out.set(account, target > held ? target - held : 0n);
  }
  return out;
}

export type PositionSource = "swap" | "orderbook" | "lp";

/** The sources the krystals lambda reads: swap market legs and order book series (chains: krystals_config.ts). */
export const SCORED_SOURCES: readonly PositionSource[] = ["swap", "orderbook"];

export interface Season1Position {
  account: string;
  source: PositionSource;
  /** The position's collateral in USD; what Season 0 Points measured too. */
  collateralUsd: number;
  /** Seconds. A position counts from `start` to `end` (close, or expiry if still open). */
  start: number;
  end: number;
  /** Term in days; picks the tenor multiplier (LP uses its pool's term). */
  termDays: number;
  /** Known once the position closes: rate P&L excluding fees < 0 is a loss. Null while open. */
  outcome: "win" | "loss" | null;
  /** When the outcome became known (settlement, exit, liquidation, series finalize). */
  closedAt: number | null;
}

/** A term the season's rules don't list earns nothing. */
const tenor = (rules: SeasonRules, termDays: number) => rules.tenorMultiplier[termDays] ?? 0;

const overlapDays = (start: number, end: number, from: number, to: number) =>
  Math.max(0, Math.min(end, to) - Math.max(start, from)) / SECONDS_PER_DAY;

/**
 * Each account's weight for the window [from, to): accrual inside the window, plus the loss boost
 * for positions whose loss became known inside the window.
 */
export function windowWeights(
  positions: readonly Season1Position[],
  from: number,
  to: number,
  rules: SeasonRules = RULES,
): Map<string, number> {
  const weights = new Map<string, number>();
  const add = (account: string, w: number) => {
    if (w > 0) weights.set(account, (weights.get(account) ?? 0) + w);
  };
  for (const p of positions) {
    if (!(p.collateralUsd > 0) || p.end <= p.start) continue;
    const perDay = p.collateralUsd * tenor(rules, p.termDays);
    add(p.account, perDay * overlapDays(p.start, p.end, from, to));
    if (p.outcome === "loss" && p.closedAt !== null && p.closedAt >= from && p.closedAt < to) {
      add(p.account, (rules.lossMultiplier - 1) * perDay * ((p.end - p.start) / SECONDS_PER_DAY));
    }
  }
  return weights;
}

/** Each account's weight for the week [weekStart, weekStart + 7d). */
export const weekWeights = (positions: readonly Season1Position[], weekStart: number) =>
  windowWeights(positions, weekStart, weekStart + WEEK_SECONDS);

/** A swap market leg as the indexer's `swapss` rows describe it. Amounts are raw token units. */
export interface IndexedSwapLeg {
  originalBuyer: string;
  token: string;
  notionalAmount: string;
  /** The buyer's collateral, in token units; the position's weight basis. */
  buyerCollateral: string;
  entryTimestamp: number;
  swapTerm: number;
  status: string;
  closedTimestamp: number | null;
  /** 0 = BUY_FIXED (buyer pays the fixed base rate, receives floating), 1 = BUY_FLOATING (the reverse). */
  rateType: number;
  /** The swap's fixed base rate, signed WAD; fees (util fee, risk premium) are separate fields. */
  baseRate: string;
  /** Realized annualized floating rate over the held period, signed WAD (SwapClosed). Null while open. */
  floatingRate: string | null;
  /** 0 = the LP received the net settlement, 1 = the buyer did. Null while open. */
  netRecipient: number | null;
  amountSettled: string | null;
}

/**
 * Whether a closed leg lost, on rate P&L excluding fees:
 *   - liquidated: a loss only for a buyer-side liquidation (net to the LP). A pool-side liquidation
 *     pays the buyer (netRecipient 1), so it is a win.
 *   - expired or exited early: the buyer's rate P&L sign, from the base rate and the realized
 *     floating rate (BUY_FIXED earns floating − base, BUY_FLOATING base − floating), the same
 *     decomposition the indexer uses for market P&L. Fees never make a winning rate call a loss.
 *     Zero is not a loss.
 */
export function legLost(row: IndexedSwapLeg): boolean {
  if (row.status === "liquidated") return row.netRecipient === 0;
  if (row.floatingRate === null) throw new Error(`closed leg without a floating rate (${row.originalBuyer})`);
  const base = BigInt(row.baseRate);
  const floating = BigInt(row.floatingRate);
  const buyerRatePnl = row.rateType === 0 ? floating - base : base - floating;
  return buyerRatePnl < 0n;
}

/**
 * A swap leg as a Season 1 position. It counts from entry to its close (or maturity); the outcome
 * comes from `legLost`.
 */
export function swapLegPosition(row: IndexedSwapLeg, decimals: number, usdPrice: number): Season1Position {
  const maturity = row.entryTimestamp + row.swapTerm;
  const closed = row.status !== "open" && row.closedTimestamp !== null;
  return {
    account: row.originalBuyer.toLowerCase(),
    source: "swap",
    collateralUsd: (Number(BigInt(row.buyerCollateral)) / 10 ** decimals) * usdPrice,
    start: row.entryTimestamp,
    end: closed ? Math.min(row.closedTimestamp as number, maturity) : maturity,
    termDays: Math.round(row.swapTerm / SECONDS_PER_DAY),
    outcome: closed ? (legLost(row) ? "loss" : "win") : null,
    closedAt: closed ? row.closedTimestamp : null,
  };
}

/** Weight carries 6 decimals into integer arithmetic; finer than any notional the books accept. */
const WEIGHT_PRECISION = 1_000_000;

/**
 * A period's credits: each account's weight × `rate` Krystals. Only when they add up to more than
 * `ceiling` are they scaled down pro rata to fit it, exactly: the units lost to flooring go to the
 * largest remainders (ties by account), so a binding ceiling is always spent to the last unit and a
 * pot that runs dry reaches zero. Nothing unearned is minted.
 */
export function payPeriod(weights: ReadonlyMap<string, number>, rate: number, ceiling: bigint): Map<string, bigint> {
  const unitsPerPrecision = UNIT / BigInt(WEIGHT_PRECISION);
  const earned = [...weights]
    .map(([account, w]) => [account, BigInt(Math.floor(w * rate * WEIGHT_PRECISION)) * unitsPerPrecision] as const)
    .filter(([, amount]) => amount > 0n);
  const total = earned.reduce((sum, [, amount]) => sum + amount, 0n);
  if (total <= ceiling) return new Map(earned);
  const shares = earned.map(([account, amount]) => ({
    account,
    paid: (amount * ceiling) / total,
    remainder: (amount * ceiling) % total,
  }));
  let left = ceiling - shares.reduce((sum, s) => sum + s.paid, 0n);
  shares.sort((a, b) =>
    a.remainder === b.remainder ? (a.account < b.account ? -1 : 1) : a.remainder > b.remainder ? -1 : 1,
  );
  for (const s of shares) {
    if (left === 0n) break;
    s.paid += 1n;
    left -= 1n;
  }
  return new Map(shares.filter(s => s.paid > 0n).map(s => [s.account, s.paid]));
}

// ── Order books ─────────────────────────────────────────────────────────────────────────────────

/**
 * Every listed RateOrderBook by lowercased address, and whether it earns: set per chain in
 * `krystals_config.ts`. season1.test.ts fails CI when a book in deployedContracts on mainnet or Base is
 * missing, so a new book is always a decision.
 */
export const ORDER_BOOKS = KRYSTALS_ORDER_BOOKS;

/** A book's kind from its deployment name: FundingRateOrderBook… or RateOrderBook… (season1.test.ts checks the names). */
export const orderBookKind = (name: string): BookKind =>
  name.startsWith("FundingRateOrderBook") ? "funding" : "cumulative";

/** The indexer's order book rows (packages/indexer/src/rateOrderBook.ts). Amounts are raw token units. */
export interface IndexedOrderBookCollateral {
  book: string;
  expiry: number;
  account: string;
  kind: "deposit" | "withdraw" | "claim";
  amount: string;
  timestamp: number;
}
export type IndexedOrderBookSeries = BookSeries & { book: string; expiry: number };
export interface IndexedOrderBooks {
  fills: BookFill[];
  series: IndexedOrderBookSeries[];
  /** Collateral flows: only season1-v3's rule read them, and `bookCatchUp` still does through it. */
  collateral: IndexedOrderBookCollateral[];
}

/**
 * Order book trades as Season 1 positions, earning exactly as swap legs do. `orderBookTrades.ts` reads each wallet's
 * trades in a series as positions (an opening trade, or the part of it a later opposite trade closed). Only positions
 * a taker trade opened earn: makers earn nothing for now, as SwapCore's LPs don't (`takerOpened`).
 *   - Collateral is the margin the book holds for the position (what Predict shows as the trade's collateral), the
 *     counterpart of a swap's buyer collateral; collateral deposited beyond it earns nothing, as on a swap.
 *   - It counts from the trade to its close, or to the series' expiry, like a swap leg to its exit or maturity.
 *   - Term: the book's tenor (krystals_config.ts).
 *   - Outcome: its result before fees and rebates, as a swap leg's is its rate P&L excluding fees. A position closed by
 *     a later trade is known then (its result is locked in); one held to expiry once the series settles, at
 *     `finalizedAt`. Below zero is a loss and gets the loss boost; zero is not a loss.
 */
export function orderBookPositions(
  rows: IndexedOrderBooks,
  books: Readonly<Record<string, { name: string; earns: boolean; decimals: number; termDays: number }>> = ORDER_BOOKS,
): Season1Position[] {
  const lc = (a: string) => a.toLowerCase();
  const series = new Map(rows.series.map(s => [bookSeriesKey(lc(s.book), Number(s.expiry)), s]));
  const fills = rows.fills.map(f => ({ ...f, book: lc(f.book), maker: lc(f.maker), taker: lc(f.taker) }));
  const kindOf = (book: string) => (books[book]?.earns ? orderBookKind(books[book].name) : undefined);
  return bookPositions(fills, kindOf, series)
    .filter(takerOpened)
    .map(p => {
      const { decimals, termDays } = books[p.book];
      const { settlementIndex, finalizedAt } = p.series;
      const settled = p.close === null && settlementIndex !== null && finalizedAt !== null;
      const result = p.close
        ? closedResult({ ...p, close: p.close })
        : settled
          ? settledResult(p, BigInt(settlementIndex))
          : null;
      return {
        account: p.account,
        source: "orderbook",
        collateralUsd: Number(p.margin) / 10 ** decimals,
        start: p.open.timestamp,
        end: p.close ? p.close.timestamp : p.expiry,
        termDays,
        outcome: result === null ? null : result < 0n ? "loss" : "win",
        closedAt: p.close ? p.close.timestamp : settled ? finalizedAt : null,
      };
    });
}

/**
 * season1-v3's order book rule, superseded by `orderBookPositions` from season1-v4: never score a period with it. It
 * stays only so `bookCatchUp` knows exactly what season1-v3 periods credited for order books.
 *
 * It scored the collateral an account kept in a series: from the account's first fill there (maker or taker) until
 * the series expired, at whatever it held at each moment (deposits, withdrawals, fees, rebates and claims rolled in).
 *
 * No loss boost on order books. Two wallets can trade a guaranteed one-tick loss into each other
 * (same block, same index, adjacent ticks) for about a cent on the minimum order, and the boost
 * would multiply the whole deposit by 10. So order book positions carry no outcome.
 */
export function orderBookDepositPositions(
  rows: Pick<IndexedOrderBooks, "collateral" | "fills">,
  books: Readonly<Record<string, { earns: boolean; decimals: number; termDays: number }>> = ORDER_BOOKS,
): Season1Position[] {
  type Account = { deltas: { at: number; amount: bigint }[]; firstFill: number };
  const accounts = new Map<string, Account>();
  const earning = (book: string) => books[book.toLowerCase()]?.earns === true;
  const key = (book: string, expiry: number, account: string) =>
    `${book.toLowerCase()}|${expiry}|${account.toLowerCase()}`;
  const entry = (k: string) => {
    let a = accounts.get(k);
    if (!a) accounts.set(k, (a = { deltas: [], firstFill: Infinity }));
    return a;
  };

  for (const f of rows.fills) {
    if (!earning(f.book)) continue;
    const maker = entry(key(f.book, f.expiry, f.maker));
    maker.firstFill = Math.min(maker.firstFill, f.timestamp);
    if (BigInt(f.rebate) > 0n) maker.deltas.push({ at: f.timestamp, amount: BigInt(f.rebate) });
    const taker = entry(key(f.book, f.expiry, f.taker));
    taker.firstFill = Math.min(taker.firstFill, f.timestamp);
    if (BigInt(f.fee) > 0n) taker.deltas.push({ at: f.timestamp, amount: -BigInt(f.fee) });
  }
  for (const c of rows.collateral) {
    if (!earning(c.book)) continue;
    const a = accounts.get(key(c.book, c.expiry, c.account));
    if (!a) continue; // never filled in this series
    // A claim empties the account; it comes after expiry, where nothing counts any more.
    if (c.kind === "claim") continue;
    a.deltas.push({ at: c.timestamp, amount: c.kind === "deposit" ? BigInt(c.amount) : -BigInt(c.amount) });
  }
  const out: Season1Position[] = [];
  for (const [k, a] of accounts) {
    const [book, expiryText, account] = k.split("|");
    const expiry = Number(expiryText);
    const { decimals, termDays } = books[book];
    // Collateral held over [firstFill, expiry): one position per stretch at a constant balance.
    const deltas = a.deltas.sort((x, y) => x.at - y.at);
    let balance = 0n;
    let i = 0;
    for (; i < deltas.length && deltas[i].at <= a.firstFill; i++) balance += deltas[i].amount;
    let from = a.firstFill;
    const stretch = (to: number) => {
      if (balance < 0n) throw new Error(`order book account ${k} has negative collateral at ${from}`);
      if (to > from && balance > 0n) {
        out.push({
          account,
          source: "orderbook",
          collateralUsd: Number(balance) / 10 ** decimals,
          start: from,
          end: to,
          termDays,
          outcome: null,
          closedAt: null,
        });
      }
      from = to;
    };
    while (i < deltas.length && deltas[i].at < expiry) {
      const at = deltas[i].at;
      stretch(at);
      for (; i < deltas.length && deltas[i].at === at; i++) balance += deltas[i].amount;
    }
    stretch(expiry);
  }
  return out;
}

/** What the catch-up reads from a closed period's file. */
export interface ClosedPeriod {
  scorer: string;
  from: number;
  to: number;
  rules: SeasonRules | null;
}

/** The scorer that credited order books by collateral deposited (`orderBookDepositPositions`); earlier ones credited none. */
export const DEPOSIT_RULE_SCORER = "season1-v3";

/**
 * Order book trades owed when Krystals start scoring them like swaps (season1-v4). The checkpoint, the first period
 * that rule closes, pays every earlier order book trade once: each account's order book weight under `orderBookPositions`
 * over every closed period (loss boosts included, in the period each became known), less what those periods already
 * credited for order books (season1-v3 credited collateral deposited; earlier scorers nothing). Never negative, as a
 * published leaf can't fall, and nothing under a millionth of a weighted $-day (what a period's pay can resolve).
 * From the checkpoint on, order book trades accrue period by period like swaps: every closed period is covered once.
 */
export function bookCatchUp(
  positions: readonly Season1Position[],
  deposits: readonly Season1Position[],
  closed: readonly ClosedPeriod[],
  fallbackRules: SeasonRules,
): Map<string, number> {
  const owed = new Map<string, number>();
  const add = (weights: ReadonlyMap<string, number>, sign: number) => {
    for (const [account, w] of weights) owed.set(account, (owed.get(account) ?? 0) + sign * w);
  };
  for (const period of closed) {
    const rules = period.rules ?? fallbackRules;
    add(windowWeights(positions, period.from, period.to, rules), 1);
    if (period.scorer === DEPOSIT_RULE_SCORER) add(windowWeights(deposits, period.from, period.to, rules), -1);
  }
  return new Map([...owed].filter(([, w]) => w * WEIGHT_PRECISION >= 1));
}
