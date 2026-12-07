/**
 * The Aion Quest (internally "playbook"): a use-case trading quest with a dashboard traders visit every day
 * (`/quest`). Users see `name`; the code, the env var and the prize deployment keep the playbook name.
 *
 * The single source of truth for the quest's checklist, streak, referral boost and prizes, and its one scoring rule
 * (`tradePoints`). The dashboard,
 * the referral route, the final-calc script and the docs copy read the same object, so the page and the payout can
 * never disagree. The rules are in tasks/plan-quest-final.md.
 *
 * One scoring rule: 1 point for every $1 held, for each day it's held during the quest. Points are linear in size and
 * time, so one trade split into ten earns exactly the same. Every wallet is scored on its own, for every prize, and
 * wallets are never combined (Vince, 2026-11-09: "wallets are separate for prize purposes"). A friend's first $100
 * traded doubles points (one boost); P/L is its own prize. Any trade made anywhere on Kairos ticks its quest: there is no minimum size or hold.
 *
 * Pure and import-free (no `~~` paths), like `competition.ts`, so tsx tests, scripts and lambdas can import it.
 */

export const DAY_SECONDS = 86_400;

export type TaskId = "daily" | "swap-30d" | "swap-60d" | "swap-90d" | "loan";

export interface QuestTask {
  id: TaskId;
  title: string;
  /** Repeatable quests count every trade toward their tick; the others tick once (every trade scores). */
  repeatable: boolean;
  /** The swap term the quest asks for; null when any loan term counts. */
  termDays: number | null;
  chain: "Ethereum" | "Base";
}

export interface RankedPrize {
  /** Inclusive places, 1-based: [1, 1] is first place, [4, 10] is fourth to tenth. */
  places: readonly [number, number];
  usdEach: number;
}

export interface PlaybookQuestConfig {
  id: string;
  name: string;
  /** The published rules (kairos-quests/aion-quest.md in kairosswap/docs). */
  docsUrl: string;
  durationDays: number;
  /** Chain of the swap markets and the Borrow Fixed router (Ethereum). */
  chainId: number;
  /** Chain of the Predict order books the daily quest reads (Base). */
  orderBookChainId: number;
  /**
   * The five quests, in page order: the daily prediction, the three swaps and the loan. The carry trade was dropped
   * before launch (Vince, 2026-11-09: "pull the carry trade entirely from the quest").
   */
  tasks: readonly QuestTask[];
  streak: {
    /** The quest the streak counts: one trade per UTC day. */
    taskId: TaskId;
    /** The UTC hour and minute the day's 24h series stops trading (Predict books). */
    closesUtc: { hour: number; minute: number };
  };
  /**
   * USDC prizes, paid through a new QuestPrizes deployment. No element of chance. The clubs pay a fixed amount per
   * wallet: their ceiling only scales payouts down when more wallets qualify than it covers, and club money nobody
   * qualifies for rolls into the next quest.
   */
  prizes: {
    /**
     * What the prizes are paid in, for copy ("$1,000 in USDC prizes"). Quests won't always pay cash, so copy names it
     * only from here, and the generic /quest share card names no prize type at all.
     */
    paidIn: string;
    /** Cash by points rank, points with the referral boost. */
    points: readonly RankedPrize[];
    /** Cash by P/L rank: the profit or loss, after fees, of the trades opened during the quest. */
    pnl: readonly RankedPrize[];
    clubs: {
      /** Every wallet that does all five quests. */
      playbook: { usdEach: number; ceilingUsd: number };
      /** Every wallet whose daily streak is at least this long when the quest ends: a prediction every day. */
      streak: { usdEach: number; ceilingUsd: number; minStreakDays: number };
    };
  };
  /**
   * The referral boost, on points only (never P/L): one boost, once a friend has traded `minFriendVolumeUsd`. More
   * friends or more volume add nothing (Vince, 2026-11-07: "You get one boost, when a friend trades $100, that's
   * fucking it"). A friend is any wallet that ever joined with the referrer's link (users.referred_by), with no cutoff;
   * what they traded is what the Horizon Quest counts as volume. Each friend wallet's $100 is its own, never summed
   * with another wallet's. Referring your own wallet never counts, and one whose friend traded during the quest
   * disqualifies every wallet involved (utils/quests/playbookReferrals.ts).
   */
  referrals: {
    /** The boost: points × this, once a friend has traded `minFriendVolumeUsd`. */
    boost: number;
    /**
     * A friend counts (for the boost and the referral count) once they have traded this much in total during the quest
     * (Vince, 2026-11-06: "the only minimum is $100 aggregate traded by a referral").
     */
    minFriendVolumeUsd: number;
  };
}

/**
 * How long the quest runs: 7 or 14 days. Set it here; the start is NEXT_PUBLIC_PLAYBOOK_QUEST_START and the end follows
 * (utils/quests/playbookSchedule.ts). The streak club asks for a prediction every day of the quest.
 */
export const PLAYBOOK_QUEST_DAYS: 7 | 14 = 7;

export const PLAYBOOK_QUEST: PlaybookQuestConfig = {
  id: "playbook",
  // Vince, 2026-11-09, picked from the options: Aion, Greek for endless time, beside Kairos and Chronos.
  name: "Aion Quest",
  docsUrl: "https://docs.kairosswap.com/kairos-quests/aion-quest",
  durationDays: PLAYBOOK_QUEST_DAYS,
  chainId: 1,
  orderBookChainId: 8453,
  tasks: [
    {
      id: "daily",
      title: "24h prediction",
      repeatable: true,
      termDays: 1,
      chain: "Base",
    },
    {
      id: "swap-30d",
      title: "30-day swap",
      repeatable: true,
      termDays: 30,
      chain: "Ethereum",
    },
    {
      id: "swap-60d",
      title: "60-day swap",
      repeatable: true,
      termDays: 60,
      chain: "Ethereum",
    },
    {
      id: "swap-90d",
      title: "90-day swap",
      repeatable: true,
      termDays: 90,
      chain: "Ethereum",
    },
    {
      id: "loan",
      title: "Fixed-rate loan",
      repeatable: false,
      termDays: null,
      chain: "Ethereum",
    },
  ],
  streak: {
    taskId: "daily",
    closesUtc: { hour: 23, minute: 45 },
  },
  // $1,000 in all: $400 on points, $300 on P/L, $150 for each club.
  prizes: {
    paidIn: "USDC",
    points: [
      { places: [1, 1], usdEach: 150 },
      { places: [2, 2], usdEach: 100 },
      { places: [3, 3], usdEach: 75 },
      { places: [4, 4], usdEach: 50 },
      { places: [5, 5], usdEach: 25 },
    ],
    pnl: [
      { places: [1, 1], usdEach: 150 },
      { places: [2, 2], usdEach: 100 },
      { places: [3, 3], usdEach: 50 },
    ],
    clubs: {
      playbook: { usdEach: 25, ceilingUsd: 150 },
      streak: { usdEach: 25, ceilingUsd: 150, minStreakDays: PLAYBOOK_QUEST_DAYS },
    },
  },
  // Points × 2 once a friend has traded $100 during the quest. One boost, however many friends.
  referrals: { boost: 2, minFriendVolumeUsd: 100 },
};

/**
 * The series length, in seconds, of the order books the daily quest counts: its task's term (1 day). Predict also
 * lists longer series (7-day books); a trade on one isn't a 24h prediction, so it neither shows on the daily card nor
 * counts, as a 7-day swap doesn't. Compared with each book's on-chain `seriesSpacing`.
 */
export const dailySeriesSeconds = (config: PlaybookQuestConfig): number =>
  (config.tasks.find(t => t.id === config.streak.taskId)?.termDays ?? 1) * DAY_SECONDS;

/**
 * One trade's points: its notional in USD × days held during the quest, unrounded (`summarizeProgress` rounds the
 * wallet's total once, so a small trade's fraction isn't lost). Any trade on Kairos scores, with no minimum size or
 * hold, and nothing multiplies it but the referral boost (Vince, 2026-11-06: "Remove the $1000 requirement"; 2026-11-07: "Don't
 * divide by 100, we've had a lot of low volume traders").
 */
export const tradePoints = (trade: { notionalUsd: number; daysHeld: number }): number =>
  trade.notionalUsd * Math.max(0, trade.daysHeld);

/** The referral boost for a referrer with `friends` friends who have traded `minFriendVolumeUsd`: one boost, or none. */
export const boostFor = (config: PlaybookQuestConfig, friends: number): number =>
  friends > 0 ? config.referrals.boost : 1;

/** The boost in words, for copy: "doubled" for 2×, "multiplied by 1.5" otherwise. */
export const boostWord = (boost: number): string => (boost === 2 ? "doubled" : `multiplied by ${boost}`);

/** "30, 60 and 90": a list joined with commas and a final "and". */
export const andList = (items: readonly string[]): string =>
  items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

/**
 * The quests in one sentence, in the config's task order: "Make a 24h prediction every day, hold a 30, 60 and 90-day
 * swap as long as you can and open one fixed-rate loan." The streak's task is the daily one, a task with no term is the
 * loan, and the swaps share one clause.
 */
export const questsSentence = (config: PlaybookQuestConfig): string => {
  const swapTerms = config.tasks
    .filter(t => t.id !== config.streak.taskId && t.termDays !== null)
    .map(t => String(t.termDays));
  const clauses: string[] = [];
  let swaps = false;
  for (const task of config.tasks) {
    if (task.id === config.streak.taskId) clauses.push(`make a ${task.title} every day`);
    else if (task.termDays === null) clauses.push(`open one ${task.title.toLowerCase()}`);
    else if (!swaps) {
      swaps = true;
      clauses.push(`hold a ${andList(swapTerms)}-day swap as long as you can`);
    }
  }
  const sentence = andList(clauses);
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`;
};

const usdWhole = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

/**
 * The quest's description for search and link previews (/quest's metadata), all from the config: "7 days, $1,000 in
 * USDC prizes. Make a 24h prediction every day, … 1 point for every $1 you hold, each day; your points are doubled when
 * a friend you invite trades $100."
 */
export const questDescription = (config: PlaybookQuestConfig): string =>
  `${config.durationDays} days, ${usdWhole.format(totalPotUsd(config))} in ${config.prizes.paidIn} prizes. ` +
  `${questsSentence(config)} 1 point for every $1 you hold, each day; your points are ` +
  `${boostWord(config.referrals.boost)} when a friend you invite trades ${usdWhole.format(config.referrals.minFriendVolumeUsd)}.`;

/** Points with the referral boost, as the points board ranks them. */
export const boostedPoints = (points: number, boost: number): number => Math.round(points * boost);

/** A ranked table's total: each band's per-place amount × its number of places. */
export const bandsUsd = (ranked: readonly RankedPrize[]): number =>
  ranked.reduce((sum, r) => sum + r.usdEach * (r.places[1] - r.places[0] + 1), 0);

/** The places a ranked table pays (5 for the points board, 3 for P/L). */
export const paidPlaces = (ranked: readonly RankedPrize[]): number => Math.max(0, ...ranked.map(r => r.places[1]));

/** The points board's total. */
export const pointsPotUsd = (config: PlaybookQuestConfig): number => bandsUsd(config.prizes.points);

/** The P/L board's total. */
export const pnlPotUsd = (config: PlaybookQuestConfig): number => bandsUsd(config.prizes.pnl);

/** The whole pot: both boards and both clubs' ceilings. */
export const totalPotUsd = (config: PlaybookQuestConfig): number =>
  pointsPotUsd(config) +
  pnlPotUsd(config) +
  config.prizes.clubs.playbook.ceilingUsd +
  config.prizes.clubs.streak.ceilingUsd;

/** Cash for a place in a ranked table, or 0 outside its places. */
export const bandPrizeUsd = (ranked: readonly RankedPrize[], rank: number): number =>
  ranked.find(r => rank >= r.places[0] && rank <= r.places[1])?.usdEach ?? 0;

/** Cash for a points rank, or 0 outside the paid places. */
export const pointsPrizeUsd = (config: PlaybookQuestConfig, rank: number): number =>
  bandPrizeUsd(config.prizes.points, rank);

/** Cash for a P/L rank, or 0 outside the paid places. */
export const pnlPrizeUsd = (config: PlaybookQuestConfig, rank: number): number => bandPrizeUsd(config.prizes.pnl, rank);

/** How many wallets a club pays in full before its ceiling scales each payout down. */
export const clubFullPayouts = (club: { usdEach: number; ceilingUsd: number }): number =>
  Math.floor(club.ceilingUsd / club.usdEach);
