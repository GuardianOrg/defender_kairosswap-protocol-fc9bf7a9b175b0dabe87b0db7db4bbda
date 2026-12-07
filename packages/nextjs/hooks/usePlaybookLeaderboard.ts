import { useMemo } from "react";
import { useNow } from "~~/components/quest/questUi";
import { usePlaybookScores } from "~~/hooks/usePlaybookStanding";
import { useReferralBoard } from "~~/hooks/useReferralBoard";
import type { CompetitionPhase } from "~~/utils/competition";
import { type PlaybookBoardRow, playbookLeaderboard } from "~~/utils/quests/playbookBoard";
import { clampedQuestDay } from "~~/utils/quests/playbookProgress";
import type { PlaybookQuestConfig } from "~~/utils/quests/playbookQuest";
import { playbookPhase } from "~~/utils/quests/playbookSchedule";
import { generateReferralId } from "~~/utils/referralId";

export interface PlaybookLeaderboard {
  config: PlaybookQuestConfig;
  /** "unscheduled" on a preview host before launch (the board then counts a rolling week). */
  phase: CompetitionPhase;
  startTs: number | null;
  endTs: number | null;
  /** Quest day, 1-based. */
  day: number;
  /** Every wallet that traded during the quest; null while loading. */
  rows: PlaybookBoardRow[] | null;
  /** The referral boosts can't be read: points (and the points prize) are unknown, the rest shows. */
  boostUnavailable: boolean;
  isLoading: boolean;
  unavailable: boolean;
  reload: () => void;
}

/**
 * The Aion (Playbook) Quest's live leaderboard: every wallet's points (with its referral boost), P/L, quests done,
 * streak and prizes if the quest ended now, from the same reads and scoring as the /quest dashboard. Reads only while
 * `enabled` (the leaderboard's quest tab is open) and the tab is visible.
 */
export function usePlaybookLeaderboard(config: PlaybookQuestConfig, enabled: boolean): PlaybookLeaderboard {
  const now = useNow();
  const { span, reading, scored, unavailable, reload } = usePlaybookScores(config, now, enabled);
  const referralBoard = useReferralBoard(reading);
  const boostUnavailable = referralBoard.isError && !referralBoard.data;

  const rows = useMemo(() => {
    if (!scored || unavailable) return null;
    const data = referralBoard.data;
    if (!data && !boostUnavailable) return null;
    const boosts = data ? new Map(data.referrers.map(r => [r.code, r.boost])) : null;
    return playbookLeaderboard(config, scored, boosts ? trader => boosts.get(generateReferralId(trader)) ?? 1 : null);
  }, [config, scored, unavailable, referralBoard.data, boostUnavailable]);

  return {
    config,
    phase: span?.scheduled && now !== null ? playbookPhase(now) : "unscheduled",
    startTs: span?.startTs ?? null,
    endTs: span?.endTs ?? null,
    day: span && now !== null ? clampedQuestDay(config, span.startTs, now) : 1,
    rows,
    boostUnavailable,
    isLoading: !unavailable && rows === null,
    unavailable,
    reload,
  };
}
