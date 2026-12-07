/**
 * Run: pnpm test:quests
 */
import {
  type CompetitionBookFill,
  type CompetitionOrderBooks,
  HORIZON_QUEST,
  type Position,
  bookTradePositions,
} from "../competition";
import type { PlaybookSnapshot } from "./playbookData";
import { type QuestTrade, summarizeProgress } from "./playbookProgress";
import {
  DAY_SECONDS,
  PLAYBOOK_QUEST,
  andList,
  boostFor,
  boostWord,
  boostedPoints,
  pnlPotUsd,
  pointsPotUsd,
  questDescription,
  questsSentence,
  totalPotUsd,
  tradePoints,
} from "./playbookQuest";
import { playbookPhase, playbookSchedule } from "./playbookSchedule";
import { classifyPosition, playbookPositions, playbookTrades, taskOf, walletPnl, walletVolume } from "./playbookTrades";

let failures = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
};
const near = (name: string, got: number, want: number, tol = 1e-9) => {
  const ok = Math.abs(got - want) <= tol;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${got}, want ${want}`);
};

const config = PLAYBOOK_QUEST;
const S = 1_800_000_000 - (1_800_000_000 % DAY_SECONDS); // a UTC midnight
const at = (day: number, hour = 12) => S + (day - 1) * DAY_SECONDS + hour * 3600;
const trade = (over: Partial<QuestTrade>): QuestTrade => ({
  id: Math.random().toString(36),
  task: "swap-30d",
  notionalUsd: 10_000,
  openedAt: at(1),
  daysHeld: 2,
  open: true,
  ...over,
});
const daily = (day: number, over: Partial<QuestTrade> = {}) =>
  trade({ task: "daily", openedAt: at(day), daysHeld: 0.5, open: false, ...over });

// ── The pot and the prizes ──
eq("pot is $1,000", totalPotUsd(config), 1000);
eq(
  "points: top 5, $400",
  [config.prizes.points.map(p => [p.places, p.usdEach]), pointsPotUsd(config)],
  [
    [
      [[1, 1], 150],
      [[2, 2], 100],
      [[3, 3], 75],
      [[4, 4], 50],
      [[5, 5], 25],
    ],
    400,
  ],
);
eq(
  "P/L: top 3, $300",
  [config.prizes.pnl.map(p => [p.places, p.usdEach]), pnlPotUsd(config)],
  [
    [
      [[1, 1], 150],
      [[2, 2], 100],
      [[3, 3], 50],
    ],
    300,
  ],
);
eq(
  "clubs: $25 each, sharing $150",
  [config.prizes.clubs.playbook, config.prizes.clubs.streak],
  [
    { usdEach: 25, ceilingUsd: 150 },
    { usdEach: 25, ceilingUsd: 150, minStreakDays: config.durationDays },
  ],
);
eq("the streak club asks for every day of the quest", config.prizes.clubs.streak.minStreakDays, config.durationDays);
eq(
  "five quests: no carry trade",
  config.tasks.map(t => t.id),
  ["daily", "swap-30d", "swap-60d", "swap-90d", "loan"],
);

// ── tradePoints: 1 point per $1 per day held (notional × days held), nothing else ──
eq("$10,000 held 3 days is 30,000", tradePoints({ notionalUsd: 10_000, daysHeld: 3 }), 30_000);
eq("a $10,000 prediction from noon to settlement is 5,000", tradePoints({ notionalUsd: 10_000, daysHeld: 0.5 }), 5_000);
// No minimum size or hold, and nothing divides it: a small trade, or one held hours, scores its share.
eq("$500 held 2 days is 1,000", tradePoints({ notionalUsd: 500, daysHeld: 2 }), 1_000);
eq("$48 held 12 hours is 24", tradePoints({ notionalUsd: 48, daysHeld: 0.5 }), 24);
eq("$1 held 6 hours is a quarter point, unrounded", tradePoints({ notionalUsd: 1, daysHeld: 0.25 }), 0.25);
// Splitting a trade within one wallet earns exactly the same (points are linear in size).
eq(
  "linear in size",
  10 * tradePoints({ notionalUsd: 2_000, daysHeld: 3 }),
  tradePoints({ notionalUsd: 20_000, daysHeld: 3 }),
);

// ── The referral boost: one boost (2×) once a friend has traded $100, however many friends ──
eq(
  "one boost, however many friends",
  [0, 1, 2, 9].map(n => boostFor(config, n)),
  [1, 2, 2, 2],
);
eq("the boost doubles points", boostedPoints(1_234, boostFor(config, 1)), 2_468);
eq("the boost in words", [boostWord(2), boostWord(1.5)], ["doubled", "multiplied by 1.5"]);
eq("boosted points round to whole points", [boostedPoints(1_000, 1.3), boostedPoints(333, 1.15)], [1300, 383]);
eq("no boost leaves points alone", boostedPoints(1_234, 1), 1_234);

// ── summarizeProgress ──
const win = (day: number, hour = 12) => ({ startTs: S, now: at(day, hour) });

{
  const p = summarizeProgress(config, [], win(1));
  eq("empty: day 1, nothing ticked", [p.day, p.ticked, p.points, p.streak, p.doneToday], [1, 0, 0, 0, false]);
  eq("empty: today marked", p.days.slice(0, 2), ["today", "upcoming"]);
}

{
  // Days 1-3 done, day 4 missed, days 5-6 done, today (7) open.
  const trades = [1, 2, 3, 5, 6].map(d => daily(d));
  const p = summarizeProgress(config, trades, win(7));
  eq("streak resets on a missed day", [p.streak, p.bestStreak, p.doneToday], [2, 3, false]);
  eq("day marks", p.days.slice(0, 7), ["done", "done", "done", "missed", "done", "done", "today"]);
  // $10,000 × 0.5 days each, no streak bonus.
  eq("daily points: no streak multiplier", p.byTask.daily.points, 5 * 5_000);
}

{
  // Two predictions on one day: both count.
  const p = summarizeProgress(config, [daily(1, { notionalUsd: 5_000 }), daily(1, { notionalUsd: 20_000 })], win(2));
  eq("every prediction counts, not one a day", [p.byTask.daily.count, p.byTask.daily.points], [2, 2_500 + 10_000]);
  eq("one day done", [p.days[0], p.streak], ["done", 1]);
}

{
  // The term doesn't multiply: a 90-day and a 30-day swap of the same size and hold earn the same.
  const p = summarizeProgress(
    config,
    [trade({ task: "swap-30d", daysHeld: 4 }), trade({ task: "swap-90d", daysHeld: 4 })],
    win(5),
  );
  eq("no term multiplier", [p.byTask["swap-30d"].points, p.byTask["swap-90d"].points], [40_000, 40_000]);
}

{
  // No hold minimum: a prediction settled after a few hours and a swap closed after half a day both tick and score.
  const settled = daily(1, { daysHeld: 0.2 });
  const closedEarly = trade({ daysHeld: 0.5, open: false });
  const p = summarizeProgress(config, [settled, closedEarly], win(2));
  eq(
    "short holds tick and score their time",
    [p.byTask.daily.count, p.byTask["swap-30d"].count, p.byTask["swap-30d"].points],
    [1, 1, 5_000],
  );
}

{
  // A loan ticks the loan quest only.
  const loan = trade({ task: "loan", daysHeld: 2 });
  const p = summarizeProgress(config, [loan], win(3));
  eq("loan ticks one quest", [p.byTask.loan.count, p.ticked], [1, 1]);
  eq("loan points", p.points, 20_000);
  eq("the loan's hold", [p.byTask.loan.daysHeld, p.byTask.loan.holding], [2, true]);
}

{
  // Each quest's hold: the longest so far, and whether one is still open.
  const p = summarizeProgress(
    config,
    [
      trade({ task: "swap-60d", daysHeld: 5, open: false }),
      trade({ task: "swap-60d", daysHeld: 3, open: true }),
      trade({ task: "swap-90d", daysHeld: 4, open: false }),
    ],
    win(6),
  );
  eq(
    "longest hold, still holding",
    [p.byTask["swap-60d"].daysHeld, p.byTask["swap-60d"].holding, p.byTask["swap-90d"].holding],
    [5, true, false],
  );
  eq("every trade scores", p.byTask["swap-60d"].points, 50_000 + 30_000);
}

{
  // A pending trade (mined, not indexed yet) ticks at once and scores nothing, whatever its size.
  const pending = (notionalUsd: number) => daily(3, { pending: true, notionalUsd, open: true });
  const p = summarizeProgress(config, [pending(10_000)], win(3));
  eq("pending ticks today, no points", [p.doneToday, p.byTask.daily.count, p.points], [true, 1, 0]);
  eq("a small pending trade ticks too", summarizeProgress(config, [pending(200)], win(3)).doneToday, true);
}

{
  // The dashboard's pending ticks: a swap this browser just mined (its SwapCreated log, the router as `caller` for a
  // Borrow Fixed loan) maps to its quest by the indexer's rule.
  eq(
    "a just-mined 30/60/90-day swap, 1-day swap, Borrow Fixed loan, 7-day swap",
    [
      taskOf("swap", 30 * DAY_SECONDS, false),
      taskOf("swap", 60 * DAY_SECONDS, false),
      taskOf("swap", 90 * DAY_SECONDS, false),
      taskOf("swap", DAY_SECONDS, false),
      taskOf("swap", 30 * DAY_SECONDS, true),
      taskOf("swap", 7 * DAY_SECONDS, false) ?? null,
    ],
    ["swap-30d", "swap-60d", "swap-90d", "daily", "loan", null],
  );
  const loan = trade({ task: "loan", pending: true, daysHeld: 0 });
  const p = summarizeProgress(config, [loan], win(3));
  eq("a pending loan ticks the loan, no points", [p.byTask.loan.count, p.ticked, p.points], [1, 1, 0]);
}

{
  const small = summarizeProgress(config, [trade({ notionalUsd: 50, daysHeld: 2 / 24, open: false })], win(2));
  eq("a $50 trade held two hours ticks its quest and scores 4", [small.ticked, small.points], [1, 4]);
  // Rounded once, as the wallet's total: four $1 predictions held 6 hours make a point, not four zeros…
  const quarters = [1, 2, 3, 4].map(d => daily(d, { notionalUsd: 1, daysHeld: 0.25 }));
  eq("small trades' fractions add up", summarizeProgress(config, quarters, win(5)).points, 1);
  // …across quests too: $1 held 0.4 days in each of five quests is 2 points, though each row shows 0.
  const spread = (["daily", "swap-30d", "swap-60d", "swap-90d", "loan"] as const).map(task =>
    trade({ task, notionalUsd: 1, daysHeld: 0.4 }),
  );
  const s = summarizeProgress(config, spread, win(5));
  eq("fractions add up across quests", [s.points, s.byTask["swap-30d"].points], [2, 0]);
  eq("an empty trade ticks nothing", summarizeProgress(config, [trade({ notionalUsd: 0 })], win(2)).ticked, 0);
}

{
  // Scored at the quest's end: an empty last day is missed and breaks the streak (no "today" any more).
  const end = S + config.durationDays * DAY_SECONDS;
  const trades = Array.from({ length: config.durationDays - 1 }, (_, i) => daily(i + 1));
  const p = summarizeProgress(config, trades, { startTs: S, now: end });
  eq(
    "after the end, a missed last day resets the streak",
    [p.streak, p.doneToday, p.days[config.durationDays - 1]],
    [0, false, "missed"],
  );
  const full = summarizeProgress(config, [...trades, daily(config.durationDays)], { startTs: S, now: end });
  eq("after the end, a full run keeps its streak", full.streak, config.durationDays);
}

{
  // Scored at the quest's end (the final calc): there is no hold minimum, so a trade opened ten minutes before the end
  // ticks its quest and scores its ten minutes.
  const end = S + config.durationDays * DAY_SECONDS;
  const late = (task: QuestTrade["task"], over: Partial<QuestTrade> = {}) =>
    trade({ task, openedAt: end - 600, daysHeld: 600 / DAY_SECONDS, open: true, ...over });
  const trades = [daily(1, { daysHeld: 0.9 }), late("swap-30d"), late("swap-60d"), late("swap-90d"), late("loan")];
  eq(
    "after the end, trades opened minutes before still tick",
    summarizeProgress(config, trades, { startTs: S, now: end }).ticked,
    config.tasks.length,
  );
  const lastMinutes = summarizeProgress(config, [late("swap-30d", { notionalUsd: 1_440 })], { startTs: S, now: end });
  eq("…and score the time they were held ($1,440 for ten minutes: 10)", lastMinutes.points, 10);
  // A 24h prediction made on the last day can't settle before the end (a 1-day swap): it keeps the streak.
  const lastDay = Array.from({ length: config.durationDays }, (_, i) =>
    i + 1 === config.durationDays ? daily(i + 1, { open: true, daysHeld: 0.4 }) : daily(i + 1),
  );
  eq(
    "after the end, a last-day prediction still open keeps the streak",
    summarizeProgress(config, lastDay, { startTs: S, now: end }).streak,
    config.durationDays,
  );
}

// ── Positions: the quest a trade ticks, and each wallet's P/L ──
const position = (over: Partial<Position>): Position => ({
  id: "0x1",
  trader: "0xAbC",
  source: "swap",
  group: "g",
  side: 0,
  term: 30 * DAY_SECONDS,
  entry: at(1),
  notionalUsd: 10_000,
  collateralUsd: 500,
  heldSec: 2 * DAY_SECONDS,
  endedByProtocol: false,
  stillHeld: true,
  heldThrough: true,
  pnlUsd: 12.5,
  ...over,
});
{
  const loans = new Set(["0xloan"]);
  const of = (p: Position, movedAt: number | null = null, bookSeconds?: number) =>
    classifyPosition(p, loans, movedAt, "g", bookSeconds)?.task ?? null;
  eq(
    "30/60/90-day swaps, a 7-day swap, a 1-day swap, a Predict trade, a loan",
    [
      of(position({ term: 30 * DAY_SECONDS })),
      of(position({ term: 60 * DAY_SECONDS })),
      of(position({ term: 90 * DAY_SECONDS })),
      of(position({ term: 7 * DAY_SECONDS })),
      of(position({ term: DAY_SECONDS })),
      of(position({ source: "book", term: 12 * 3600 }), null, DAY_SECONDS),
      of(position({ id: "0xLOAN", term: 90 * DAY_SECONDS })),
    ],
    ["swap-30d", "swap-60d", "swap-90d", null, "daily", "daily", "loan"],
  );
  eq(
    "a 7-day book's trade is no 24h prediction, even with a day left; an unknown book's neither",
    [
      of(position({ source: "book", term: DAY_SECONDS }), null, 7 * DAY_SECONDS),
      of(position({ source: "book", term: 12 * 3600 })),
    ],
    [null, null],
  );
  eq(
    "a swap's hold stops when it leaves the wallet",
    classifyPosition(position({ heldSec: 5 * DAY_SECONDS }), loans, at(1) + DAY_SECONDS, "g")?.daysHeld,
    1,
  );
}
{
  const pnl = walletPnl([
    position({ trader: "0xAbC", pnlUsd: 120 }),
    position({ trader: "0xabc", pnlUsd: -20.5, source: "book" }),
    // No quest counts a 7-day swap or a $500 trade, but their P/L does.
    position({ trader: "0xabc", pnlUsd: 3, term: 7 * DAY_SECONDS, notionalUsd: 500 }),
    position({ trader: "0xabc", pnlUsd: null }),
    position({ trader: "0xdef", pnlUsd: -40 }),
  ]);
  near("P/L sums every trade the wallet opened, after fees", pnl.get("0xabc")!.pnlUsd, 102.5);
  eq(
    "a trade that can't be valued counts $0, pending",
    [pnl.get("0xabc")!.pending, pnl.get("0xdef")],
    [1, { pnlUsd: -40, pending: 0 }],
  );
  eq(
    "volume sums by wallet, lowercased",
    [
      ...walletVolume([
        ["0xAbC", 1_000],
        ["0xabc", 500],
        ["0xdef", 20],
      ]),
    ],
    [
      ["0xabc", 1_500],
      ["0xdef", 20],
    ],
  );
}

// ── Every Predict book counts toward P/L and friends' volume; only a 1-day book's trades are 24h predictions ──
{
  const RAY = 10n ** 27n;
  const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
  const [DAILY, WEEKLY] = ["0xdaily", "0xweekly"];
  const [FRIEND, MM] = ["0xfriend", "0xmm"];
  const open = at(2);
  const expiry = { [DAILY]: S + 2 * DAY_SECONDS, [WEEKLY]: S + 7 * DAY_SECONDS };
  let seq = 0;
  // A $1,000 Up take at 5% against the market maker's resting order, at index RAY.
  const fill = (book: string): CompetitionBookFill => {
    const notional = 1_000n * 10n ** 6n;
    const interest = (notional * 5n * BigInt(expiry[book] - open)) / (100n * 31_536_000n);
    return {
      id: `${open}-${seq++}`,
      book,
      expiry: expiry[book],
      maker: MM,
      taker: FRIEND,
      makerSide: 1,
      notional: String(notional),
      indexAtFill: String(RAY),
      fixedLeg: String(notional + interest),
      indexUnits: String((notional * 10n ** 45n) / RAY),
      fee: String(10_000n),
      rebate: "0",
      timestamp: open,
      txHash: `0xtx${seq}`,
    };
  };
  const series = {
    indexLo: String(RAY),
    indexHi: String((RAY * 101n) / 100n),
    settlementIndex: null,
    finalizedAt: null,
  };
  const orderBooks: CompetitionOrderBooks = {
    books: new Map(
      [DAILY, WEEKLY].map(b => [
        b,
        { kind: "cumulative" as const, token: USDC, decimals: 6, index: { value: RAY, at: at(2, 18) } },
      ]),
    ),
    series: new Map([DAILY, WEEKLY].map(b => [`${b}-${expiry[b]}`, series])),
    fills: [fill(DAILY), fill(WEEKLY)],
  };
  const snapshot: PlaybookSnapshot = {
    swaps: [],
    routerLoans: new Set(),
    orderBooks,
    bookSpacing: new Map([
      [DAILY, DAY_SECONDS],
      [WEEKLY, 7 * DAY_SECONDS],
    ]),
  };
  const pricing = { decimals: () => 6, usdPrice: () => 1 };
  const t = at(2, 18);
  const { positions, volume } = playbookPositions(snapshot, pricing, S, t);
  const weekly = positions.find(p => p.group.startsWith(`${WEEKLY}:`));
  eq("a 7-day book's trade is a position, valued", [positions.length, weekly?.pnlUsd !== null], [2, true]);
  eq("…its fill counts toward the friend's volume", walletVolume(volume).get(FRIEND), 2_000);
  near(
    "…and its P/L toward the wallet's",
    walletPnl(positions).get(FRIEND)!.pnlUsd,
    positions.reduce((sum, p) => sum + (p.pnlUsd ?? 0), 0),
  );
  eq(
    "…but only the 1-day book's trade ticks the 24h prediction",
    playbookTrades(config.chainId, snapshot, positions)
      .get(FRIEND)
      ?.map(tr => [tr.task, tr.group.startsWith(`book:${DAILY}:`)]),
    [["daily", true]],
  );
  // The positions match Horizon's reading of the same books.
  eq(
    "positions as Horizon reads them",
    positions.map(p => p.id),
    bookTradePositions(HORIZON_QUEST, orderBooks, pricing, S, t).positions.map(p => p.id),
  );
}

// ── The schedule: quest days are UTC days, whatever time the start names ──
{
  const env = process.env.NEXT_PUBLIC_PLAYBOOK_QUEST_START;
  const midnight = 1_794_268_800; // 2026-11-10 00:00 UTC
  process.env.NEXT_PUBLIC_PLAYBOOK_QUEST_START = String(midnight + 14 * 3600); // a 14:00 UTC launch
  const s = playbookSchedule();
  eq(
    "a launch hour starts the quest at that day's 00:00 UTC",
    [s?.startTs, s?.endTs],
    [midnight, midnight + config.durationDays * DAY_SECONDS],
  );
  eq(
    "phases around it",
    [playbookPhase(midnight - 1), playbookPhase(midnight), playbookPhase(s!.endTs)],
    ["upcoming", "live", "ended"],
  );
  process.env.NEXT_PUBLIC_PLAYBOOK_QUEST_START = "2026-11-10";
  eq("a date string isn't a start: unscheduled, not a wrong date", playbookSchedule(), null);
  process.env.NEXT_PUBLIC_PLAYBOOK_QUEST_START = String(midnight * 1000);
  eq("milliseconds aren't a start either", playbookSchedule(), null);
  if (env === undefined) delete process.env.NEXT_PUBLIC_PLAYBOOK_QUEST_START;
  else process.env.NEXT_PUBLIC_PLAYBOOK_QUEST_START = env;
}

// ── Copy from the config: what the next quest that reuses /quest says about itself ──
{
  eq(
    "copy: the quests in one sentence, in task order",
    questsSentence(PLAYBOOK_QUEST),
    "Make a 24h prediction every day, hold a 30, 60 and 90-day swap as long as you can and open one fixed-rate loan.",
  );
  eq(
    "copy: the description",
    questDescription(PLAYBOOK_QUEST),
    "7 days, $1,000 in USDC prizes. Make a 24h prediction every day, hold a 30, 60 and 90-day swap as long as you can " +
      "and open one fixed-rate loan. 1 point for every $1 you hold, each day; your points are doubled when a friend " +
      "you invite trades $100.",
  );
  const other = {
    ...PLAYBOOK_QUEST,
    durationDays: 14,
    tasks: PLAYBOOK_QUEST.tasks.filter(t => t.id === "swap-90d" || t.id === "daily" || t.id === "swap-30d"),
    prizes: { ...PLAYBOOK_QUEST.prizes, paidIn: "KRY" },
    referrals: { boost: 1.5, minFriendVolumeUsd: 250 },
  };
  eq(
    "copy: another quest's config describes that quest",
    questDescription(other),
    "14 days, $1,000 in KRY prizes. Make a 24h prediction every day and hold a 30 and 90-day swap as long as you can. " +
      "1 point for every $1 you hold, each day; your points are multiplied by 1.5 when a friend you invite trades $250.",
  );
  eq(
    "copy: andList",
    [andList([]), andList(["a"]), andList(["a", "b"]), andList(["a", "b", "c"])],
    ["", "a", "a and b", "a, b and c"],
  );
}

if (failures > 0) {
  console.error(`\n${failures} test(s) failed`);
  process.exit(1);
}
console.log("\nAll quest tests passed");
