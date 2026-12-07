import { marketPairKey } from "../../market_whitelist";
import {
  type CompetitionPricing,
  HORIZON_QUEST,
  type Position,
  type ScoredActivity,
  bookTradePositions,
  swapPositions,
} from "../competition";
import type { PlaybookSnapshot } from "./playbookData";
import { DAY_SECONDS, type TaskId } from "./playbookQuest";
import type { ReferralTrade } from "./playbookReferrals";

/**
 * Turns the quest's reads into each wallet's quest trades, P/L and volume, with the Horizon Quest's position rules
 * (takers only, hold time to close or expiry). Pure, so the dashboard, the referral route and the final calc read
 * trades alike.
 */

const TERM_TASK: Record<number, TaskId> = { 30: "swap-30d", 60: "swap-60d", 90: "swap-90d" };

/**
 * A trade's quest: a Borrow Fixed loan (router `caller`) is the loan quest, a Predict trade on a 1-day book or a 1-day
 * swap the 24h prediction, and a 30/60/90-day swap its term's quest. Anything else (a 7-day swap or book) ticks no quest, though its P/L and volume still count.
 * `termSeconds` is a swap's term, or a Predict trade's book's series length (a trade opened mid-series has less left).
 */
export const taskOf = (source: "swap" | "book", termSeconds: number, viaRouter: boolean): TaskId | undefined => {
  if (viaRouter) return "loan";
  const termDays = Math.round(termSeconds / DAY_SECONDS);
  if (source === "book") return termDays === 1 ? "daily" : undefined;
  return termDays <= 1 ? "daily" : TERM_TASK[termDays];
};

/** A Predict position's book (lowercased), from its group (`${book}:${expiry}`, as `bookTradePositions` keys it). */
const bookOf = (p: Position) => p.group.split(":")[0].toLowerCase();

/**
 * Every position the quest reads, scored to `t`: quest-market swaps and Predict trades (every book, 1-day and 7-day)
 * opened in [startTs, t), and each wallet's traded volume (a swap's notional once, when opened; every Predict fill it
 * took).
 */
export const playbookPositions = (
  snapshot: PlaybookSnapshot,
  pricing: CompetitionPricing,
  startTs: number,
  t: number,
): ScoredActivity => {
  const swaps = swapPositions(snapshot.swaps, pricing, startTs, t);
  const books = bookTradePositions(HORIZON_QUEST, snapshot.orderBooks, pricing, startTs, t);
  return { positions: [...swaps.positions, ...books.positions], volume: [...swaps.volume, ...books.volume] };
};

/**
 * A position as a quest trade, or null when no quest counts it. Hold time stops when a swap leaves the opening wallet.
 * `group` keys a swap market's pair (its two sides share it; other rates and terms don't), or a book series.
 * `bookSeconds` is a Predict trade's book's series length (unknown: no quest).
 */
export const classifyPosition = (
  p: Position,
  routerLoans: ReadonlySet<string>,
  movedAt: number | null,
  group: string,
  bookSeconds?: number,
): ReferralTrade | null => {
  const loan = p.source === "swap" && routerLoans.has(p.id.toLowerCase());
  const task = taskOf(p.source, p.source === "book" ? (bookSeconds ?? 0) : p.term, loan);
  if (!task) return null;
  const heldSec = movedAt === null ? p.heldSec : Math.min(p.heldSec, Math.max(0, movedAt - p.entry));
  return {
    id: `${p.source}-${p.id}`,
    task,
    notionalUsd: p.notionalUsd,
    openedAt: p.entry,
    daysHeld: heldSec / DAY_SECONDS,
    open: p.stillHeld,
    group,
    side: p.side,
    openingFills: p.openingFills,
  };
};

/** Every wallet's quest trades (lowercased wallet → trades), from `playbookPositions`. */
export const playbookTrades = (
  chainId: number,
  snapshot: PlaybookSnapshot,
  positions: readonly Position[],
): Map<string, ReferralTrade[]> => {
  const swapById = new Map(snapshot.swaps.map(s => [s.swapId.toLowerCase(), s]));
  const byTrader = new Map<string, ReferralTrade[]>();
  for (const p of positions) {
    const swap = p.source === "swap" ? swapById.get(p.id.toLowerCase()) : undefined;
    const group = swap
      ? `swap:${marketPairKey(chainId, swap.marketId) ?? swap.marketId.toLowerCase()}`
      : `book:${p.group}`;
    const bookSeconds = p.source === "book" ? snapshot.bookSpacing.get(bookOf(p)) : undefined;
    const trade = classifyPosition(p, snapshot.routerLoans, swap?.movedAt ?? null, group, bookSeconds);
    if (!trade) continue;
    const key = p.trader.toLowerCase();
    byTrader.set(key, [...(byTrader.get(key) ?? []), trade]);
  }
  return byTrader;
};

/** A wallet's P/L: every trade it opened during the quest, after fees. */
export interface WalletPnl {
  /** USD; a trade that can't be valued yet counts as $0. */
  pnlUsd: number;
  /** Trades that can't be valued yet. */
  pending: number;
}

/**
 * Each wallet's P/L (lowercased wallet): the sum of `Position.pnlUsd` over every position it opened in the window,
 * swaps and Predict, whether or not a quest counts it. Open ones are valued as of the read (at the quest's last block
 * once it has ended).
 */
export const walletPnl = (positions: readonly Position[]): Map<string, WalletPnl> => {
  const out = new Map<string, WalletPnl>();
  for (const p of positions) {
    const key = p.trader.toLowerCase();
    const w = out.get(key) ?? { pnlUsd: 0, pending: 0 };
    if (p.pnlUsd === null) w.pending++;
    else w.pnlUsd += p.pnlUsd;
    out.set(key, w);
  }
  return out;
};

/** Each wallet's volume (lowercased wallet → USD), summed from `playbookPositions`' volume. */
export const walletVolume = (volume: readonly (readonly [string, number])[]): Map<string, number> => {
  const out = new Map<string, number>();
  for (const [wallet, usd] of volume) out.set(wallet.toLowerCase(), (out.get(wallet.toLowerCase()) ?? 0) + usd);
  return out;
};
