import { SECONDS_PER_DAY } from "./leaderboard";
import {
  type BookFill,
  type BookKind,
  type BookSeries,
  accruedResult,
  bookPositions,
  closedResult,
  settledResult,
  share,
  takerOpened,
} from "./orderBookTrades";
import { formatUnits } from "viem";

/**
 * Trading competition — the Horizon Quest scorer, shared by the live leaderboard tab and the
 * final-calc script (`scripts/competition.ts`), so the board and the payout can never disagree.
 *
 * Rules (docs: kairos-quests/horizon-quest.md). Activity counts only inside [startTs, endTs).
 * Swaps on Ethereum and Predict's order book trades on Base are both positions, held to the same
 * rules below (`bookTradePositions` says how a trade becomes one).
 * - P/L counts EVERY position opened in the window, whatever its size or hold, so a losing position
 *   cannot be hidden by closing it early. Closed: cash out − cash in (collateral released −
 *   collateral − protocol fee − bounty). Open at the scoring time: net payments accrued so far
 *   (`getFreshSwapNetAmount`, buyer-signed) − protocol fee. Rate Up/Down bets add payout − stake.
 * - A qualifying position has ≥ `minSwapNotionalUsd` notional and was held ≥ `minSwapHoldSeconds`,
 *   or until it expired or was liquidated. Only qualifying positions feed Most committed, the
 *   holders pool and the activity minimums.
 * - Most committed: collateral (USD) × days held, × the term multiplier when the opening wallet
 *   still holds the position at the scoring time or held it to expiry (1× after an early exit,
 *   liquidation or transfer).
 * - Long-dated holders pool: qualifying positions with term ≥ `holdersPool.minTermSeconds`, still
 *   open and held by the opening wallet at the scoring time, opened ≥ `holdersPool.minHoldSeconds`
 *   before it. Weight = collateral × multiplier; split pro rata with a per-wallet cap.
 * - Hedged pairs count once: within one (token, term), a wallet holding both BUY_FIXED and
 *   BUY_FLOATING earns the bonus (multiplier extra and pool weight) on the larger side only.
 * - Volume (shown, no prize): each swap's notional when opened, and every order book fill's notional
 *   for its taker, so opening and closing a Predict trade both count.
 * - Makers, like SwapCore's LPs, earn nothing for now: only positions a taker trade opened are scored.
 *
 * Pure and import-light so `competition.test.ts` runs under plain tsx.
 */

export type CategoryId = "pnl" | "committed" | "holders" | "loser";

export interface TermMultiplier {
  /** Applies to swaps with a term of at least this many seconds. */
  minTermSeconds: number;
  multiplier: number;
}

export interface CompetitionConfig {
  id: string;
  name: string;
  /** Chain of the swap markets scored. */
  chainId: number;
  /** Chain of the order books scored (Predict): the real-USDC books the app lists there. */
  orderBookChainId: number;
  /** Unix seconds; null keeps the quest off (tab hidden, no announcement). Set via NEXT_PUBLIC_QUEST_START / _END. */
  startTs: number | null;
  endTs: number | null;
  docsUrl: string;
  minSwapNotionalUsd: number;
  minSwapHoldSeconds: number;
  minBetUsd: number;
  /** Top P/L needs one qualifying swap, or this many Rate Up/Down rounds. */
  pnlMinRounds: number;
  /** Booby prize (biggest loss, category "loser") needs this many qualifying swaps + rounds. */
  loserMinActivity: number;
  /** Any order; a swap takes the highest tier its term reaches. */
  termMultipliers: readonly TermMultiplier[];
  holdersPool: { minTermSeconds: number; minHoldSeconds: number; capUsd: number; potUsd: number };
  /** Fixed prizes by place for the ranked categories. */
  prizes: Readonly<Record<Exclude<CategoryId, "holders">, readonly number[]>>;
  /** Ranked prizes one wallet can win; the holders pool and the raffle are exempt. */
  maxRankedPrizesPerWallet: number;
  raffle: { winners: number; prizeUsd: number; minBalanceUsd: number };
  /**
   * Lowercased swap and order book collateral tokens priced at exactly $1 — the only tokens scored, on the board and
   * in the final calc.
   */
  parTokens: ReadonlySet<string>;
}

const DAY = SECONDS_PER_DAY;

/**
 * A quest date from its env var: unix seconds, or null when unset or not a positive integer (which
 * keeps the quest off). `NEXT_PUBLIC_*` values are inlined at build time, so a change needs a redeploy.
 */
export function parseQuestTs(value: string | undefined): number | null {
  if (!value?.trim()) return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export const HORIZON_QUEST: CompetitionConfig = {
  id: "horizon",
  name: "Horizon Quest",
  chainId: 1,
  orderBookChainId: 8453,
  // The feature flag: both set (and end after start) schedules the quest; anything else keeps it off.
  // Read literally so Next inlines them; the final-calc script reads the same vars from its env.
  startTs: parseQuestTs(process.env.NEXT_PUBLIC_QUEST_START),
  endTs: parseQuestTs(process.env.NEXT_PUBLIC_QUEST_END),
  docsUrl: "https://docs.kairosswap.com/kairos-quests/horizon-quest",
  minSwapNotionalUsd: 100,
  minSwapHoldSeconds: DAY,
  minBetUsd: 10,
  pnlMinRounds: 5,
  loserMinActivity: 5,
  termMultipliers: [
    { minTermSeconds: 0, multiplier: 1 },
    { minTermSeconds: 30 * DAY, multiplier: 1.5 },
    { minTermSeconds: 60 * DAY, multiplier: 2 },
    { minTermSeconds: 90 * DAY, multiplier: 2.5 },
  ],
  holdersPool: { minTermSeconds: 30 * DAY, minHoldSeconds: 3 * DAY, capUsd: 25, potUsd: 150 },
  prizes: {
    pnl: [300, 150, 50],
    committed: [250],
    loser: [50],
  },
  maxRankedPrizesPerWallet: 2,
  raffle: { winners: 2, prizeUsd: 25, minBalanceUsd: 50 },
  // USDC and USDT on Ethereum, the competition markets' tokens, and USDC on Base, the order books' collateral.
  parTokens: new Set([
    "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    "0xdac17f958d2ee523a2206206994597c13d831ec7",
    "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  ]),
};

/** Every prize in the config: ranked prizes, the holders pool and the raffle. */
export const totalPotUsd = (config: CompetitionConfig): number =>
  Object.values(config.prizes).reduce((sum, places) => sum + places.reduce((a, b) => a + b, 0), 0) +
  config.holdersPool.potUsd +
  config.raffle.winners * config.raffle.prizeUsd;

/** Category order for display and for prize allocation (largest pot first). */
export const CATEGORY_ORDER: readonly CategoryId[] = ["pnl", "committed", "holders", "loser"];

/** One indexed swap as the competition reads it. Amounts are raw swap-token units. */
export interface CompetitionSwap {
  swapId: string;
  /** `originalBuyer`, lowercased — the wallet credited. */
  trader: string;
  /**
   * When the position first left the opening wallet — any `SwapTransferred`, wrapping included (see
   * `firstMoveTimestamp`). Null if it never moved.
   */
  movedAt: number | null;
  token: string;
  marketId: string;
  /** 0 = BUY_FIXED, 1 = BUY_FLOATING. */
  rateType: number;
  swapTerm: number;
  notionalAmount: string;
  buyerCollateral: string;
  protocolFee: string;
  liquidationBounty: string;
  entryTimestamp: number;
  /** "open" | "expired" | "earlyExit" | "liquidated" */
  status: string;
  closedTimestamp: number | null;
  buyerCollateralReleased: string | null;
  /** Closed swaps: 0 = the pool received the net (a liquidation on this side is the buyer's), 1 = the buyer did. */
  netRecipient: number | null;
  /** Buyer-signed net payments accrued at the scoring time, for a swap open then; null = not read. */
  openNet: bigint | null;
}

/** A wallet's stake in one Rate Up/Down round (USDC market, so already USD). */
export interface CompetitionBet {
  trader: string;
  /** Round id: the 12:00 UTC timestamp betting closes at. */
  round: number;
  placedTimestamp: number;
  stakeUsd: number;
  /** Payout − stake once settled (0 for a refund); null while unsettled. */
  pnlUsd: number | null;
}

/** One order book fill and its series, as the shared order book reading (`orderBookTrades.ts`) takes them. */
export type CompetitionBookFill = BookFill;
export type CompetitionBookSeries = BookSeries;

/** An order book as the scorer reads it. */
export interface CompetitionBook {
  kind: BookKind;
  /** Collateral token, lowercased, and its decimals. */
  token: string;
  decimals: number;
  /**
   * The book's index as last read at or before the scoring time, and the unix time it stands for (a funding book's
   * is the start of its latest reported hour): open trades are valued to then. Null when it couldn't be read.
   */
  index: { value: bigint; at: number } | null;
}

/** Predict's order book activity: books by lowercased address, series by `${book}-${expiry}`, and fills. */
export interface CompetitionOrderBooks {
  books: ReadonlyMap<string, CompetitionBook>;
  series: ReadonlyMap<string, CompetitionBookSeries>;
  fills: readonly CompetitionBookFill[];
}

export const NO_ORDER_BOOKS: CompetitionOrderBooks = { books: new Map(), series: new Map(), fills: [] };

/** Books whose collateral isn't a par token: their trades can't be priced, so callers refuse to score. */
export const unpricedBooks = (config: CompetitionConfig, books: CompetitionOrderBooks["books"]): string[] =>
  [...books].filter(([, b]) => !config.parTokens.has(b.token)).map(([address]) => address);

export interface CompetitionPricing {
  decimals: (token: string) => number | undefined;
  usdPrice: (token: string) => number;
}

export interface CompetitionOptions {
  /** Scoring time; clamped into the window. */
  nowSec: number;
  /** Lowercased linked wallet → canonical wallet (fair-play merges). */
  aliases?: ReadonlyMap<string, string>;
  /** Wallets that cannot win (canonical, lowercased). */
  exclusions?: Exclusions;
}

export interface Exclusions {
  /** Out of every prize: team, market owner, sanctioned, disqualified. */
  all?: ReadonlySet<string>;
  /** Out of one category only, e.g. a market's top LPs from the booby prize. */
  byCategory?: Partial<Record<CategoryId, ReadonlySet<string>>>;
}

export interface CompetitionRow {
  trader: string;
  pnlUsd: number;
  swapPnlUsd: number;
  /** Predict: order book trades. */
  bookPnlUsd: number;
  betPnlUsd: number;
  /** Notional traded (shown, no prize): swaps when opened, order book fills on either side. */
  volumeUsd: number;
  /** Collateral-days × multiplier (USD-days). */
  committed: number;
  holdersWeight: number;
  qualifyingSwaps: number;
  roundsPlayed: number;
  /** Positions or rounds whose P/L is not known yet (open swap unread, series unsettled, round unsettled). */
  pendingValuations: number;
}

export interface Standing {
  trader: string;
  value: number;
  /** Competition ranking: ties share a rank (1, 1, 3). */
  rank: number;
}

export interface Award {
  category: CategoryId | "raffle";
  trader: string;
  rank: number | null;
  usd: number;
}

export interface CompetitionResult {
  rows: CompetitionRow[];
  standings: Record<CategoryId, Standing[]>;
  awards: Award[];
  /** Holders-pool money left when every holder is capped and Most committed has no winner. */
  unallocatedUsd: number;
  /** The window actually scored: [start, scoredTo). */
  scoredTo: number;
}

/** The multiplier of the highest tier whose threshold the term reaches (1 when none). */
export function termMultiplier(config: CompetitionConfig, swapTerm: number): number {
  let best: TermMultiplier = { minTermSeconds: -1, multiplier: 1 };
  for (const tier of config.termMultipliers) {
    if (swapTerm >= tier.minTermSeconds && tier.minTermSeconds > best.minTermSeconds) best = tier;
  }
  return best.multiplier;
}

const toUsd = (raw: bigint, decimals: number, price: number): number => Number(formatUnits(raw, decimals)) * price;
const big = (v: string | null | undefined): bigint => BigInt(v || 0);

/** True while the competition window has a start and an end. */
export const isScheduled = (
  config: CompetitionConfig,
): config is CompetitionConfig & { startTs: number; endTs: number } =>
  config.startTs !== null && config.endTs !== null && config.endTs > config.startTs;

export type CompetitionPhase = "unscheduled" | "upcoming" | "live" | "ended";

/** Where the quest stands at `now` (unix seconds). */
export function competitionPhase(config: CompetitionConfig, now: number): CompetitionPhase {
  if (!isScheduled(config)) return "unscheduled";
  if (now < config.startTs) return "upcoming";
  return now < config.endTs ? "live" : "ended";
}

/** Compact countdown: "8d 3h", or "5h 12m" under a day. */
export function formatCountdown(seconds: number): string {
  const s = Math.max(0, seconds);
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3_600);
  return d > 0 ? `${d}d ${h}h` : `${h}h ${Math.floor((s % 3_600) / 60)}m`;
}

/**
 * Swaps opened in the window that are still open at `t` — the ones whose P/L needs a contract read
 * (at the last block before `t` once the quest has ended). A swap closed at or after `t` was open then.
 */
export function swapsNeedingValuation(
  swaps: readonly CompetitionSwap[],
  startTs: number,
  t: number,
): CompetitionSwap[] {
  return swaps.filter(
    s =>
      s.entryTimestamp >= startTs &&
      s.entryTimestamp < t &&
      (s.closedTimestamp === null || s.status === "open" || s.closedTimestamp >= t),
  );
}

/**
 * One position as the rules see it at the scoring time: a swap, or a Predict trade on an order book. Every category
 * reads only these, so both are held to the same rules.
 */
export interface Position {
  /** The trade that opened it: a trade split by partial closes still counts once toward the qualifying total. */
  id: string;
  trader: string;
  source: "swap" | "book";
  /** Positions on opposite sides of one group hedge each other (one token and term, or one order book series). */
  group: string;
  /** 0 = BUY_FIXED / PAY_FIXED, 1 = BUY_FLOATING / RECEIVE_FIXED. */
  side: number;
  /** Seconds from entry to maturity: picks the term multiplier and the holders pool. */
  term: number;
  entry: number;
  /** Its notional, which the minimum applies to: for part of a trade, that part's. */
  notionalUsd: number;
  collateralUsd: number;
  heldSec: number;
  /** Expired or liquidated by the scoring time: qualifies whatever the hold. */
  endedByProtocol: boolean;
  /** Open, and still with the opening wallet, at the scoring time. */
  stillHeld: boolean;
  /** Still held, or held by the opening wallet to expiry: earns the term multiplier. */
  heldThrough: boolean;
  /** After fees; null while it can't be valued (counted as $0, pending). */
  pnlUsd: number | null;
  /**
   * Book positions: each opening fill's counterparty (the maker) and USD notional. Read by the Playbook Quest's referral
   * rules (a fill against yourself doesn't count); the Horizon scorer ignores it.
   */
  openingFills?: readonly { maker: string; notionalUsd: number }[];
}

/** Positions plus each wallet's traded notional (wallet, USD), from one source. */
export interface ScoredActivity {
  positions: Position[];
  volume: [string, number][];
}

/** Swaps opened in [start, t) as positions; a swap trades its notional once, when opened. */
export function swapPositions(
  swaps: readonly CompetitionSwap[],
  pricing: CompetitionPricing,
  start: number,
  t: number,
): ScoredActivity {
  const positions: Position[] = [];
  const volume: [string, number][] = [];
  for (const swap of swaps) {
    if (swap.entryTimestamp < start || swap.entryTimestamp >= t) continue;
    const decimals = pricing.decimals(swap.token);
    if (decimals === undefined) continue;
    const price = pricing.usdPrice(swap.token);

    const closedBy = swap.status !== "open" && swap.closedTimestamp !== null && swap.closedTimestamp < t;
    const maturity = swap.entryTimestamp + swap.swapTerm;
    const heldEnd = Math.min(closedBy ? swap.closedTimestamp! : t, maturity, t);
    const feeRaw = big(swap.protocolFee);

    // P/L — every swap in the window. Nothing released on a close that wasn't a buyer-side liquidation means the
    // payout was escrowed after a failed transfer (or, rarely, a zero entitlement): the indexed
    // `buyerCollateralReleased` never reflects a later claim, so it stays pending for review rather
    // than scoring as a total loss.
    const buyerLiquidated = swap.status === "liquidated" && swap.netRecipient === 0;
    const unreconciled =
      closedBy && !buyerLiquidated && swap.buyerCollateralReleased !== null && big(swap.buyerCollateralReleased) === 0n;
    let pnlUsd: number | null = null;
    if (closedBy && swap.buyerCollateralReleased !== null && !unreconciled) {
      const pnlRaw =
        big(swap.buyerCollateralReleased) - big(swap.buyerCollateral) - feeRaw - big(swap.liquidationBounty);
      pnlUsd = toUsd(pnlRaw, decimals, price);
    } else if (!closedBy && swap.openNet !== null) {
      pnlUsd = toUsd(swap.openNet - feeRaw, decimals, price);
    }

    const stillHeld = !closedBy && (swap.movedAt === null || swap.movedAt >= t);
    const heldToExpiry =
      closedBy && swap.status === "expired" && (swap.movedAt === null || swap.movedAt >= swap.closedTimestamp!);
    const notionalUsd = toUsd(big(swap.notionalAmount), decimals, price);
    positions.push({
      id: swap.swapId,
      trader: swap.trader,
      source: "swap",
      group: `${swap.token}:${swap.swapTerm}`,
      side: swap.rateType === 1 ? 1 : 0,
      term: swap.swapTerm,
      entry: swap.entryTimestamp,
      notionalUsd,
      collateralUsd: toUsd(big(swap.buyerCollateral), decimals, price),
      heldSec: Math.max(0, heldEnd - swap.entryTimestamp),
      endedByProtocol: closedBy && (swap.status === "expired" || swap.status === "liquidated"),
      stillHeld,
      heldThrough: stillHeld || heldToExpiry,
      pnlUsd,
    });
    volume.push([swap.trader, notionalUsd]);
  }
  return { positions, volume };
}

/**
 * Predict's order book trades as positions, read as `orderBookTrades.ts` reads them (each opening trade, or each part of
 * it a later opposite trade closed, matched first in, first out), then held to the swap rules:
 * - Only positions opened in [start, t) are scored, from fills before `t`.
 * - Notional (for the minimum) is the position's own: the dust a "close all" leaves (closes are sized from an earlier
 *   index read, and units round down) is far below it. Collateral is the margin the book holds for it.
 * - Closed by a later trade: an early exit at that trade's time, at the result it locked in.
 * - Not closed by expiry: held to expiry, which qualifies whatever the hold, valued at the settlement index (pending
 *   until the series is finalized).
 * - Still open: valued at what has accrued so far, like an open swap, to when the book's index was read. Pending
 *   without it.
 * - Only positions a taker trade opened are scored: makers earn nothing for now, as SwapCore's LPs don't
 *   (`takerOpened`). A resting order still closes the wallet's own position.
 * Volume is every fill in [start, t) for its taker: opening and closing a trade both count.
 */
export function bookTradePositions(
  config: CompetitionConfig,
  orderBooks: CompetitionOrderBooks,
  pricing: CompetitionPricing,
  start: number,
  t: number,
): ScoredActivity {
  const priced = (book: string) => {
    const b = orderBooks.books.get(book);
    return b && config.parTokens.has(b.token) ? b : undefined;
  };
  const usdOf = (book: CompetitionBook) => (raw: bigint) => toUsd(raw, book.decimals, pricing.usdPrice(book.token));
  const fills = orderBooks.fills.filter(f => f.timestamp < t);

  const volume: [string, number][] = [];
  for (const f of fills) {
    const book = priced(f.book);
    if (!book || f.timestamp < start) continue;
    const usd = usdOf(book)(BigInt(f.notional));
    volume.push([f.taker, usd]);
  }

  const positions: Position[] = [];
  for (const p of bookPositions(fills, b => priced(b)?.kind, orderBooks.series)) {
    if (p.open.timestamp < start || !takerOpened(p)) continue;
    const book = priced(p.book)!;
    const usd = usdOf(book);
    const ended = p.close === null && p.expiry <= t;
    const settlement = p.series.settlementIndex === null ? null : BigInt(p.series.settlementIndex);
    let result: bigint | null = null;
    if (p.close) result = closedResult({ ...p, close: p.close });
    else if (ended) result = settlement === null ? null : settledResult(p, settlement);
    else if (book.index !== null) result = accruedResult(p, book.index.value, Math.min(book.index.at, t));

    positions.push({
      id: `${p.open.id}:${p.account}`,
      trader: p.account,
      source: "book",
      group: `${p.book}:${p.expiry}`,
      side: p.open.side,
      term: p.expiry - p.open.timestamp,
      entry: p.open.timestamp,
      notionalUsd: usd(p.notional),
      collateralUsd: usd(p.margin),
      heldSec: Math.max(0, (p.close ? p.close.timestamp : Math.min(p.expiry, t)) - p.open.timestamp),
      endedByProtocol: ended,
      stillHeld: p.close === null && !ended,
      heldThrough: p.close === null,
      pnlUsd: result === null ? null : usd(result + p.fees),
      // A trade closed in parts is several positions on one opening trade: each carries its share of every fill, so
      // the parts add up to the trade once (the payout review sums these per maker).
      openingFills: p.open.fills.map(f => ({
        maker: f.maker.toLowerCase(),
        notionalUsd: usd(share(BigInt(f.notional), p.units, p.open.units)),
      })),
    });
  }
  return { positions, volume };
}

interface BonusSide {
  extra: number;
  pool: number;
}

/**
 * Score every wallet and rank each category at `nowSec` (clamped to the window). Allocation applies
 * the fixed prizes, ties split equally, the per-wallet limit on ranked prizes and the holders pool.
 */
export function scoreCompetition(
  config: CompetitionConfig & { startTs: number; endTs: number },
  swaps: readonly CompetitionSwap[],
  orderBooks: CompetitionOrderBooks,
  bets: readonly CompetitionBet[],
  pricing: CompetitionPricing,
  options: CompetitionOptions,
): CompetitionResult {
  const start = config.startTs;
  const t = Math.max(start, Math.min(options.nowSec, config.endTs));
  const canon = (addr: string) => options.aliases?.get(addr) ?? addr;

  const rows = new Map<string, CompetitionRow>();
  const bonus = new Map<string, Map<string, BonusSide[]>>(); // trader → group → [fixed, floating]
  const qualifying = new Map<string, Set<string>>(); // trader → ids of its qualifying trades
  const row = (trader: string): CompetitionRow => {
    let r = rows.get(trader);
    if (!r) {
      r = {
        trader,
        pnlUsd: 0,
        swapPnlUsd: 0,
        bookPnlUsd: 0,
        betPnlUsd: 0,
        volumeUsd: 0,
        committed: 0,
        holdersWeight: 0,
        qualifyingSwaps: 0,
        roundsPlayed: 0,
        pendingValuations: 0,
      };
      rows.set(trader, r);
    }
    return r;
  };

  const activity = [swapPositions(swaps, pricing, start, t), bookTradePositions(config, orderBooks, pricing, start, t)];
  for (const { volume } of activity) for (const [trader, usd] of volume) row(canon(trader)).volumeUsd += usd;

  for (const p of activity.flatMap(a => a.positions)) {
    const r = row(canon(p.trader));
    if (p.pnlUsd === null) r.pendingValuations += 1;
    else if (p.source === "swap") r.swapPnlUsd += p.pnlUsd;
    else r.bookPnlUsd += p.pnlUsd;

    const qualifies =
      p.notionalUsd >= config.minSwapNotionalUsd && (p.heldSec >= config.minSwapHoldSeconds || p.endedByProtocol);
    if (!qualifies) continue;

    let ids = qualifying.get(r.trader);
    if (!ids) qualifying.set(r.trader, (ids = new Set()));
    ids.add(p.id);

    const base = (p.collateralUsd * p.heldSec) / DAY;
    const mult = p.heldThrough ? termMultiplier(config, p.term) : 1;
    r.committed += base;

    const poolEligible =
      p.stillHeld && p.term >= config.holdersPool.minTermSeconds && p.entry <= t - config.holdersPool.minHoldSeconds;
    if (mult > 1 || poolEligible) {
      let groups = bonus.get(r.trader);
      if (!groups) bonus.set(r.trader, (groups = new Map()));
      let sides = groups.get(p.group);
      if (!sides)
        groups.set(
          p.group,
          (sides = [
            { extra: 0, pool: 0 },
            { extra: 0, pool: 0 },
          ]),
        );
      const side = sides[p.side === 1 ? 1 : 0];
      side.extra += base * (mult - 1);
      if (poolEligible) side.pool += p.collateralUsd * termMultiplier(config, p.term);
    }
  }
  for (const [trader, ids] of qualifying) rows.get(trader)!.qualifyingSwaps = ids.size;

  // Hedged pairs: in each group only the larger side earns the bonus, judged separately for
  // the committed extra (USD-days) and the pool weight (USD × multiplier).
  for (const [trader, groups] of bonus) {
    const r = rows.get(trader)!;
    for (const [fixed, floating] of groups.values()) {
      r.committed += Math.max(fixed.extra, floating.extra);
      r.holdersWeight += Math.max(fixed.pool, floating.pool);
    }
  }

  // Rate Up/Down: stake per round, then P/L once settled.
  const rounds = new Map<string, { stake: number; pnl: number | null; trader: string }>();
  for (const bet of bets) {
    if (bet.round < start || bet.round >= config.endTs || bet.placedTimestamp >= t) continue;
    const trader = canon(bet.trader);
    const key = `${trader}:${bet.round}`;
    const cur = rounds.get(key) ?? { stake: 0, pnl: 0, trader };
    cur.stake += bet.stakeUsd;
    cur.pnl = cur.pnl === null || bet.pnlUsd === null ? null : cur.pnl + bet.pnlUsd;
    rounds.set(key, cur);
  }
  for (const round of rounds.values()) {
    const r = row(round.trader);
    if (round.pnl === null) r.pendingValuations += 1;
    else r.betPnlUsd += round.pnl;
    if (round.stake >= config.minBetUsd) r.roundsPlayed += 1;
  }

  for (const r of rows.values()) {
    r.pnlUsd = r.swapPnlUsd + r.bookPnlUsd + r.betPnlUsd;
  }

  const all = [...rows.values()];
  const standings = {
    pnl: rank(
      all.filter(r => r.qualifyingSwaps > 0 || r.roundsPlayed >= config.pnlMinRounds),
      r => r.pnlUsd,
    ),
    committed: rank(
      all.filter(r => r.committed > 0),
      r => r.committed,
    ),
    holders: rank(
      all.filter(r => r.holdersWeight > 0),
      r => r.holdersWeight,
    ),
    loser: rank(
      all.filter(r => r.pnlUsd < 0 && r.qualifyingSwaps + r.roundsPlayed >= config.loserMinActivity),
      r => -r.pnlUsd,
    ),
  };

  const { awards, unallocatedUsd } = allocatePrizes(config, standings, options.exclusions);
  return { rows: all, standings, awards, unallocatedUsd, scoredTo: t };
}

/**
 * Descending by value, address as the stable tiebreak for display; equal values share a rank. Values
 * are rounded to the cent first, so float noise can't split a tie or flip a close rank between runs.
 */
function rank(rows: CompetitionRow[], value: (r: CompetitionRow) => number): Standing[] {
  return rankStandings(rows.map(r => ({ trader: r.trader, value: value(r) })));
}

/** `rank` for any scored wallets: shared with the Playbook Quest's final calc (utils/quests/playbookFinal.ts). */
export function rankStandings(entries: readonly { trader: string; value: number }[]): Standing[] {
  const sorted = entries
    .map(r => ({ trader: r.trader, value: Math.round(r.value * 100) / 100, rank: 0 }))
    .sort((a, b) => b.value - a.value || (a.trader < b.trader ? -1 : a.trader > b.trader ? 1 : 0));
  sorted.forEach((s, i) => {
    s.rank = i > 0 && s.value === sorted[i - 1].value ? sorted[i - 1].rank : i + 1;
  });
  return sorted;
}

/**
 * One ranked category's places: `eligible` (best first, already filtered) takes `prizes` (USD by place, first place
 * first) in order, and a tie shares the prizes of the places it covers equally. `rank` is the first place a wallet's
 * group covers among the eligible. Places nobody fills stay unpaid.
 */
export function splitPlaces(
  eligible: readonly Standing[],
  prizes: readonly number[],
): { trader: string; rank: number; usd: number }[] {
  const out: { trader: string; rank: number; usd: number }[] = [];
  let place = 0;
  for (let i = 0; i < eligible.length && place < prizes.length; ) {
    let j = i;
    while (j < eligible.length && eligible[j].value === eligible[i].value) j++;
    const group = eligible.slice(i, j);
    const share = prizes.slice(place, place + group.length).reduce((a, b) => a + b, 0) / group.length;
    for (const s of group) out.push({ trader: s.trader, rank: place + 1, usd: share });
    place += group.length;
    i = j;
  }
  return out;
}

/**
 * Turn standings into payouts. Ranked categories, largest pot first: excluded wallets and wallets
 * already at the ranked-prize limit are skipped (the prize passes down); a tie shares the prizes of
 * the places it covers equally. The holders pool is pro rata with a per-wallet cap, the excess
 * re-split among uncapped wallets; anything left when everyone is capped is not paid out (reported as
 * unallocated, kept by the team).
 */
export function allocatePrizes(
  config: CompetitionConfig,
  standings: Record<CategoryId, Standing[]>,
  exclusions: Exclusions = {},
): { awards: Award[]; unallocatedUsd: number } {
  const awards: Award[] = [];
  const wins = new Map<string, number>();
  const excludedFrom = (category: CategoryId, trader: string) =>
    exclusions.all?.has(trader) === true || exclusions.byCategory?.[category]?.has(trader) === true;

  for (const category of CATEGORY_ORDER) {
    if (category === "holders") continue;
    const prizes = config.prizes[category];
    const eligible = standings[category].filter(
      s => !excludedFrom(category, s.trader) && (wins.get(s.trader) ?? 0) < config.maxRankedPrizesPerWallet,
    );
    for (const won of splitPlaces(eligible, prizes)) {
      awards.push({ category, ...won });
      wins.set(won.trader, (wins.get(won.trader) ?? 0) + 1);
    }
  }

  const pool = standings.holders.filter(s => !excludedFrom("holders", s.trader));
  const shares = new Map<string, number>();
  let remaining = config.holdersPool.potUsd;
  let open = pool;
  while (remaining > 1e-9 && open.length > 0) {
    const weight = open.reduce((a, s) => a + s.value, 0);
    let spill = 0;
    for (const s of open) {
      const want = (remaining * s.value) / weight;
      const room = config.holdersPool.capUsd - (shares.get(s.trader) ?? 0);
      shares.set(s.trader, (shares.get(s.trader) ?? 0) + Math.min(want, room));
      spill += Math.max(0, want - room);
    }
    remaining = spill;
    open = open.filter(s => (shares.get(s.trader) ?? 0) < config.holdersPool.capUsd - 1e-9);
  }
  for (const s of pool) {
    const usd = shares.get(s.trader) ?? 0;
    if (usd > 0) awards.push({ category: "holders", trader: s.trader, rank: s.rank, usd });
  }
  return { awards, unallocatedUsd: remaining > 1e-9 ? remaining : 0 };
}

/**
 * When a swap first left its opening wallet: its earliest `SwapTransferred`. Wrapping counts too —
 * the wrapper's NFT transfers are not indexed on Ethereum, so who holds a wrapped position cannot be
 * verified, and it loses the ownership-based bonuses rather than letting a sold position keep them.
 */
export function firstMoveTimestamp(transfers: readonly { timestamp: number }[]): number | null {
  return transfers.length === 0 ? null : Math.min(...transfers.map(tr => tr.timestamp));
}

/** Total USD per wallet across awards (any quest's). */
export function payoutsByTrader(awards: readonly Pick<Award, "trader" | "usd">[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const a of awards) out.set(a.trader, (out.get(a.trader) ?? 0) + a.usd);
  return out;
}

/** Awards as CSV, one row per prize, for the payout review. Any quest's categories (the Playbook Quest's too). */
export function awardsCsv(awards: readonly (Omit<Award, "category"> & { category: string })[]): string {
  const rows = awards.map(a => [a.category, a.rank ?? "", a.trader, a.usd.toFixed(2)].join(","));
  return ["Category,Rank,Trader,USD", ...rows].join("\n");
}

/** Every scored wallet as CSV. */
export function rowsCsv(rows: readonly CompetitionRow[]): string {
  const header =
    "Trader,PnL_USD,Swap_PnL_USD,Predict_PnL_USD,Bet_PnL_USD,Volume_USD,Committed,Holders_Weight,Qualifying_Swaps,Rounds,Pending";
  const body = [...rows]
    .sort((a, b) => b.pnlUsd - a.pnlUsd)
    .map(r =>
      [
        r.trader,
        r.pnlUsd.toFixed(2),
        r.swapPnlUsd.toFixed(2),
        r.bookPnlUsd.toFixed(2),
        r.betPnlUsd.toFixed(2),
        r.volumeUsd.toFixed(2),
        r.committed.toFixed(2),
        r.holdersWeight.toFixed(2),
        r.qualifyingSwaps,
        r.roundsPlayed,
        r.pendingValuations,
      ].join(","),
    );
  return [header, ...body].join("\n");
}
