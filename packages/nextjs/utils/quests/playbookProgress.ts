import { DAY_SECONDS, type PlaybookQuestConfig, type TaskId, tradePoints } from "./playbookQuest";

/**
 * A wallet's Playbook Quest progress, from its classified trades. Pure, so the live hook (indexer data, trades made
 * anywhere on Kairos) and the final-calc script score with the same code.
 */

/** One trade as the quest reads it, already classified into a quest. */
export interface QuestTrade {
  id: string;
  task: TaskId;
  notionalUsd: number;
  /** Unix seconds. */
  openedAt: number;
  /** Days held inside the quest window so far: to its close, expiry, leaving the wallet, now or the quest's end. */
  daysHeld: number;
  /** Still open, and still with the opening wallet. */
  open: boolean;
  /** Mined but not indexed yet: ticks its quest at once and scores nothing until indexed. */
  pending?: boolean;
}

/** One quest day, as the daily streak sees it. */
export type DayMark = "done" | "missed" | "today" | "upcoming";

export interface TaskProgress {
  /** Trades that tick it. */
  count: number;
  points: number;
  /** The longest any of them has been held so far, in days. */
  daysHeld: number;
  /** One of them is still open. */
  holding: boolean;
}

export interface QuestProgress {
  /** Quest day, 1-based. */
  day: number;
  byTask: Record<TaskId, TaskProgress>;
  /** Before the referral boost. */
  points: number;
  /** Quests with at least one trade. */
  ticked: number;
  /** Every quest day's mark, day 1 first. */
  days: DayMark[];
  /** Consecutive days with a 24h prediction, up to today (today counts once its trade is in). */
  streak: number;
  bestStreak: number;
  doneToday: boolean;
}

const emptyTasks = (config: PlaybookQuestConfig): Record<TaskId, TaskProgress> =>
  Object.fromEntries(config.tasks.map(t => [t.id, { count: 0, points: 0, daysHeld: 0, holding: false }])) as Record<
    TaskId,
    TaskProgress
  >;

/** The quest day (1-based) a unix time falls on, counting UTC days from the start. */
export const questDay = (startTs: number, t: number): number => Math.floor((t - startTs) / DAY_SECONDS) + 1;

/** The quest day shown for `t`: 1 before the start, the last day from the end on. */
export const clampedQuestDay = (config: PlaybookQuestConfig, startTs: number, t: number): number =>
  Math.min(config.durationDays, Math.max(1, questDay(startTs, t)));

/**
 * Scores a wallet's trades. Every trade ticks its quest and earns notional × days held (1 point per $1 per day), daily
 * predictions included (every one of them, not one a day); a UTC day with one keeps the streak going. The total is
 * rounded once, from every trade's exact points. There is no minimum size or hold.
 */
export const summarizeProgress = (
  config: PlaybookQuestConfig,
  trades: readonly QuestTrade[],
  window: { startTs: number; now: number },
): QuestProgress => {
  // Once the quest has ended there is no "today": an empty last day is a missed one, and breaks the streak like any
  // other.
  const ended = questDay(window.startTs, window.now) > config.durationDays;
  const counted = trades.filter(t => t.notionalUsd > 0);

  const day = clampedQuestDay(config, window.startTs, window.now);
  const byTask = emptyTasks(config);

  for (const t of counted) {
    const row = byTask[t.task];
    row.count++;
    row.daysHeld = Math.max(row.daysHeld, t.daysHeld);
    row.holding ||= t.open;
    row.points += t.pending ? 0 : tradePoints(t);
  }

  const dailyDays = new Set(
    counted.filter(t => t.task === config.streak.taskId).map(t => questDay(window.startTs, t.openedAt)),
  );
  const days: DayMark[] = Array.from({ length: config.durationDays }, (_, i) => {
    const d = i + 1;
    if (dailyDays.has(d)) return "done";
    if (d < day || ended) return "missed";
    return d === day ? "today" : "upcoming";
  });
  let run = 0;
  let bestStreak = 0;
  for (let d = 1; d <= day; d++) {
    if (dailyDays.has(d)) {
      run++;
      bestStreak = Math.max(bestStreak, run);
    } else if (d < day || ended) {
      run = 0;
    }
  }

  // The wallet's total is rounded once, from every trade's exact points, so no fraction of a point is lost; each quest's
  // row is rounded only for display (the rows can differ from the total by a point or two).
  const points = Math.round(Object.values(byTask).reduce((sum, t) => sum + t.points, 0));
  for (const row of Object.values(byTask)) row.points = Math.round(row.points);
  const ticked = Object.values(byTask).filter(t => t.count > 0).length;
  return {
    day,
    byTask,
    points,
    ticked,
    days,
    streak: run,
    bestStreak,
    doneToday: !ended && dailyDays.has(day),
  };
};
