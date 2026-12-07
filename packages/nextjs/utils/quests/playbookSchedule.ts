import { type CompetitionPhase, parseQuestTs } from "../competition";
import { ORDER_BOOK_PREVIEW_HOSTS } from "../orderBookFlag";
import { DAY_SECONDS, PLAYBOOK_QUEST } from "./playbookQuest";

/**
 * When the Playbook Quest runs, and where /quest opens. No React or chain imports, so layouts, the nav and the sitemap
 * read it as cheaply as the order book flag.
 */

/** The range a start must fall in to be unix seconds, not milliseconds or a typo: 2024-01-01 to 2100-01-01 UTC. */
const MIN_START_TS = 1_704_067_200;
const MAX_START_TS = 4_102_444_800;

/**
 * The quest's dates: it starts on the UTC day of NEXT_PUBLIC_PLAYBOOK_QUEST_START (unix seconds, read literally so Next
 * inlines it) and runs for PLAYBOOK_QUEST_DAYS (7 or 14, set in code). Quest days are UTC days, as the 24h Predict series
 * are, so the start is that day's 00:00 UTC: a start set to a launch hour still lines its days up with the series (and
 * the trades of that morning count). Never the Horizon Quest's NEXT_PUBLIC_QUEST_* (its claims are still open). Null
 * until the start is set.
 */
export const playbookSchedule = (): { startTs: number; endTs: number } | null => {
  const set = parseQuestTs(process.env.NEXT_PUBLIC_PLAYBOOK_QUEST_START);
  // Unix seconds from 2024 to 2100 only: milliseconds (Date.now()) or a typo would announce a quest that never starts.
  if (set === null || set < MIN_START_TS || set > MAX_START_TS) return null;
  const startTs = Math.floor(set / DAY_SECONDS) * DAY_SECONDS;
  return { startTs, endTs: startTs + PLAYBOOK_QUEST.durationDays * DAY_SECONDS };
};

/** The build has quest dates: /quest is public, indexed and in the nav. Inlined at build time. */
export const PLAYBOOK_SCHEDULED = playbookSchedule() !== null;

/** Where the quest stands at `now` (unix seconds). */
export const playbookPhase = (now: number): CompetitionPhase => {
  const schedule = playbookSchedule();
  if (!schedule) return "unscheduled";
  if (now < schedule.startTs) return "upcoming";
  return now < schedule.endTs ? "live" : "ended";
};

/**
 * Whether /quest opens on `hostname`: everywhere once the quest has dates, else only on a preview host (local
 * development, dev.kairosswap.com), where it counts a rolling week so testers see their trades tick.
 */
export const playbookOpenOn = (hostname: string) =>
  PLAYBOOK_SCHEDULED || ORDER_BOOK_PREVIEW_HOSTS.includes(hostname.toLowerCase());
