/**
 * Run: pnpm test:quests
 */
import { rankStandings } from "../competition";
import {
  type PlaybookScored,
  playbookLeaderboard,
  playbookWalletResults,
  rankPlaybookPoints,
  sortPlaybookBoard,
} from "./playbookBoard";
import { type QuestTrade, summarizeProgress } from "./playbookProgress";
import { DAY_SECONDS, PLAYBOOK_QUEST, type TaskId } from "./playbookQuest";
import type { WalletPnl } from "./playbookTrades";

let failures = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
};

const config = PLAYBOOK_QUEST;
const startTs = 1_794_268_800;
const now = startTs + 3 * DAY_SECONDS;
const w = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const trade = (task: TaskId, notionalUsd: number, daysHeld: number, day = 1): QuestTrade => ({
  id: `${task}-${notionalUsd}-${day}`,
  task,
  notionalUsd,
  openedAt: startTs + (day - 1) * DAY_SECONDS + 60,
  daysHeld,
  open: true,
});

/** Builds a scored board as `scorePlaybook` would: quest wallets with trades, every trader's P/L. */
const scoredOf = (wallets: { trader: string; trades: QuestTrade[]; pnl: WalletPnl }[]): PlaybookScored => {
  const board = wallets
    .map(x => ({ trader: x.trader, trades: x.trades, progress: summarizeProgress(config, x.trades, { startTs, now }) }))
    .filter(r => r.progress.ticked > 0);
  const pnl = new Map(wallets.map(x => [x.trader, x.pnl]));
  return { board, pnl, pnlBoard: rankStandings([...pnl].map(([trader, p]) => ({ trader, value: p.pnlUsd }))), t: now };
};

const A = w(1);
const B = w(2);
const C = w(3);
const D = w(4);
const scored = scoredOf([
  // 1,000 points, P/L +$40.
  { trader: A, trades: [trade("swap-30d", 500, 2)], pnl: { pnlUsd: 40, pending: 0 } },
  // 600 points, doubled by a friend: 1,200. P/L −$10, one pending.
  { trader: B, trades: [trade("swap-90d", 300, 2)], pnl: { pnlUsd: -10, pending: 1 } },
  // All five quests and a prediction on each of days 1 to 3: (10 + 5 + 5) + 20 + 30 + 40 + 50 = 160 points. P/L +$5.
  {
    trader: C,
    trades: [
      trade("daily", 10, 1, 1),
      trade("daily", 10, 0.5, 2),
      trade("daily", 10, 0.5, 3),
      trade("swap-30d", 10, 2),
      trade("swap-60d", 10, 3),
      trade("swap-90d", 10, 4),
      trade("loan", 10, 5),
    ],
    pnl: { pnlUsd: 5, pending: 0 },
  },
  // Traded a 7-day book only: no quest, no points, P/L +$100.
  { trader: D, trades: [], pnl: { pnlUsd: 100, pending: 0 } },
]);
const boostOf = (t: string) => (t === B ? config.referrals.boost : 1);

// Points board
const points = rankPlaybookPoints(scored, boostOf);
eq(
  "points board: boosted, ranked, wallets with points only",
  points.map(s => [s.trader, s.value, s.rank]),
  [
    [B, 1200, 1],
    [A, 1000, 2],
    [C, 160, 3],
  ],
);

// Wallet results feed the final calc
const results = playbookWalletResults(scored, points);
eq("results: a P/L-only trader has no points or quests", results.get(D), {
  points: 0,
  pnlUsd: 100,
  ticked: 0,
  streak: 0,
});
eq("results: boosted points", results.get(B)?.points, 1200);
eq("results: without boosts every wallet's points are 0", playbookWalletResults(scored, null).get(A)?.points, 0);

// Leaderboard rows
const rows = new Map(playbookLeaderboard(config, scored, boostOf).map(r => [r.trader, r]));
eq("rows: every trader, quest or not", rows.size, 4);
eq("rows: B's boost and points rank", [rows.get(B)?.boost, rows.get(B)?.points, rows.get(B)?.pointsRank], [2, 1200, 1]);
eq("rows: B not in profit has no P/L rank", rows.get(B)?.pnlRank, null);
eq("rows: B's pending trade", rows.get(B)?.pnlPending, 1);
eq("rows: D tops P/L with no points rank", [rows.get(D)?.pnlRank, rows.get(D)?.pointsRank], [1, null]);
eq("rows: C did every quest and has a 3-day streak", [rows.get(C)?.ticked, rows.get(C)?.streak], [5, 3]);
// Prizes as the final calc allocates them: B 1st on points ($150); A 2nd on points ($100) and 2nd on P/L ($100);
// D 1st on P/L ($150); C 3rd on points ($75), 3rd on P/L ($50) and the all-quests club ($25). The streak club
// needs every day of the quest.
eq(
  "rows: prizes if the quest ended now",
  [A, B, C, D].map(t => rows.get(t)?.prizeUsd),
  [200, 150, 150, 150],
);
eq(
  "rows: C's awards",
  rows.get(C)?.awards.map(a => a.category),
  ["points", "pnl", "playbook-club"],
);

// Unknown boosts: no points, no points prize, the rest as is
const noBoost = new Map(playbookLeaderboard(config, scored, null).map(r => [r.trader, r]));
eq("no boosts: points unknown", [noBoost.get(A)?.points, noBoost.get(A)?.pointsRank], [null, null]);
eq("no boosts: P/L prize still shows", noBoost.get(D)?.prizeUsd, 150);

// Sorting
const all = [...rows.values()];
eq(
  "sort by points: ranked first, then by prize",
  sortPlaybookBoard(all, "points").map(r => r.trader),
  [B, A, C, D],
);
eq(
  "sort by P/L: in-profit wallets by rank, then the rest",
  sortPlaybookBoard(all, "pnl").map(r => r.trader),
  [D, A, C, B],
);

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nAll leaderboard tests passed");
