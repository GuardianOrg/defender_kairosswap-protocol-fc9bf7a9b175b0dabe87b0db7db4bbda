import { type CompetitionPricing, type Standing, rankStandings } from "../competition";
import type { PlaybookSnapshot } from "./playbookData";
import {
  type PlaybookAward,
  type PlaybookCategory,
  type PlaybookWalletResult,
  allocatePlaybookPrizes,
} from "./playbookFinal";
import { type QuestProgress, type QuestTrade, summarizeProgress } from "./playbookProgress";
import { type PlaybookQuestConfig, boostedPoints } from "./playbookQuest";
import { type WalletPnl, playbookPositions, playbookTrades, walletPnl } from "./playbookTrades";

/**
 * Every wallet's live Playbook (Aion) Quest standing, from one snapshot. Pure, so the dashboard (the viewer's own
 * rank and prizes) and the leaderboard (every wallet) score alike, with the final calc's own prize allocation.
 */

/** A wallet that has done at least one quest, with its trades and progress. */
export interface PlaybookBoardWallet {
  trader: string;
  trades: QuestTrade[];
  progress: QuestProgress;
}

export interface PlaybookScored {
  /** Wallets with at least one quest done. */
  board: PlaybookBoardWallet[];
  /** Every wallet that traded during the quest (lowercased) → its P/L. */
  pnl: Map<string, WalletPnl>;
  /** Every wallet's P/L, ranked (ties share a rank). */
  pnlBoard: Standing[];
  /** The time scored to, clamped into the window. */
  t: number;
}

/** Scores every wallet in `snapshot` at `now` (clamped into the quest window). */
export const scorePlaybook = (
  config: PlaybookQuestConfig,
  snapshot: PlaybookSnapshot,
  pricing: CompetitionPricing,
  span: { startTs: number; endTs: number },
  now: number,
): PlaybookScored => {
  const t = Math.max(span.startTs, Math.min(now, span.endTs));
  const { positions } = playbookPositions(snapshot, pricing, span.startTs, t);
  const board = [...playbookTrades(config.chainId, snapshot, positions)]
    .map(([trader, trades]) => ({
      trader,
      trades: trades as QuestTrade[],
      progress: summarizeProgress(config, trades, { startTs: span.startTs, now: t }),
    }))
    .filter(r => r.progress.ticked > 0);
  const pnl = walletPnl(positions);
  const pnlBoard = rankStandings([...pnl].map(([trader, w]) => ({ trader, value: w.pnlUsd })));
  return { board, pnl, pnlBoard, t };
};

/** The points board: every wallet's points with its own referral boost, ranked; only wallets with points. */
export const rankPlaybookPoints = (scored: PlaybookScored, boostOf: (trader: string) => number): Standing[] =>
  rankStandings(
    scored.board.map(r => ({ trader: r.trader, value: boostedPoints(r.progress.points, boostOf(r.trader)) })),
  ).filter(s => s.value > 0);

/**
 * Every wallet as the final calc reads it (boosted points from `pointsBoard`; without it, every wallet's points are 0:
 * no points prize, the rest as is).
 */
export const playbookWalletResults = (
  scored: PlaybookScored,
  pointsBoard: readonly Standing[] | null,
): Map<string, PlaybookWalletResult> => {
  const points = new Map(pointsBoard?.map(s => [s.trader, s.value]));
  const wallets = new Map<string, PlaybookWalletResult>();
  for (const [trader, w] of scored.pnl) wallets.set(trader, { points: 0, pnlUsd: w.pnlUsd, ticked: 0, streak: 0 });
  for (const r of scored.board)
    wallets.set(r.trader, {
      points: points.get(r.trader) ?? 0,
      pnlUsd: scored.pnl.get(r.trader)?.pnlUsd ?? 0,
      ticked: r.progress.ticked,
      streak: r.progress.streak,
    });
  return wallets;
};

/** One leaderboard row. */
export interface PlaybookBoardRow {
  trader: string;
  /** Points with the referral boost; null when the boosts can't be read. */
  points: number | null;
  /** The wallet's referral boost (1 or `config.referrals.boost`); null when unknown. */
  boost: number | null;
  /** Rank on boosted points, ties sharing a rank; null with no points or unknown boosts. */
  pointsRank: number | null;
  pnlUsd: number;
  /** Rank by P/L among wallets in profit; null when not in profit. */
  pnlRank: number | null;
  /** Trades that can't be valued yet, counted as $0. */
  pnlPending: number;
  /** Quests done, out of `config.tasks.length`. */
  ticked: number;
  /** Current daily streak. */
  streak: number;
  /** What the wallet would win if the quest ended now, before the fair-play review. */
  awards: Omit<PlaybookAward, "trader">[];
  prizeUsd: number;
}

/** The order the leaderboard sorts by. */
export type PlaybookBoardSort = "points" | "pnl";

/**
 * Every wallet that traded during the quest as a leaderboard row, with its prizes if the quest ended now. `boostOf`
 * null: the boosts can't be read, so points (and the points prize) are unknown.
 */
export const playbookLeaderboard = (
  config: PlaybookQuestConfig,
  scored: PlaybookScored,
  boostOf: ((trader: string) => number) | null,
): PlaybookBoardRow[] => {
  const pointsBoard = boostOf ? rankPlaybookPoints(scored, boostOf) : null;
  const pointsRank = new Map(pointsBoard?.map(s => [s.trader, s.rank]));
  const pnlRank = new Map(scored.pnlBoard.filter(s => s.value > 0).map(s => [s.trader, s.rank]));
  const progress = new Map(scored.board.map(r => [r.trader, r.progress]));
  const awards = new Map<string, Omit<PlaybookAward, "trader">[]>();
  for (const { trader, ...a } of allocatePlaybookPrizes(config, {
    wallets: playbookWalletResults(scored, pointsBoard),
  }).awards)
    awards.set(trader, [...(awards.get(trader) ?? []), a]);
  return [...scored.pnl].map(([trader, w]) => {
    const p = progress.get(trader);
    const boost = boostOf ? boostOf(trader) : null;
    const mine = awards.get(trader) ?? [];
    return {
      trader,
      points: boost === null ? null : boostedPoints(p?.points ?? 0, boost),
      boost,
      pointsRank: pointsRank.get(trader) ?? null,
      pnlUsd: w.pnlUsd,
      pnlRank: pnlRank.get(trader) ?? null,
      pnlPending: w.pending,
      ticked: p?.ticked ?? 0,
      streak: p?.streak ?? 0,
      awards: mine,
      prizeUsd: Math.round(mine.reduce((sum, a) => sum + a.usd, 0) * 100) / 100,
    };
  });
};

/**
 * Rows sorted for display: wallets ranked on `by` first, in rank order, then the rest by prize and P/L (address
 * breaks ties), so the order never jumps between reads.
 */
export const sortPlaybookBoard = (rows: readonly PlaybookBoardRow[], by: PlaybookBoardSort): PlaybookBoardRow[] => {
  const rank = (r: PlaybookBoardRow) => (by === "points" ? r.pointsRank : r.pnlRank) ?? Infinity;
  return [...rows].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      b.prizeUsd - a.prizeUsd ||
      (by === "points" ? b.pnlUsd - a.pnlUsd : (b.points ?? 0) - (a.points ?? 0)) ||
      (a.trader < b.trader ? -1 : a.trader > b.trader ? 1 : 0),
  );
};

/** Short label of a prize category, for tooltips. */
export const PLAYBOOK_CATEGORY_LABEL: Record<PlaybookCategory, string> = {
  points: "Points",
  pnl: "P/L",
  "playbook-club": "All quests",
  "streak-club": "Daily streak",
};
