/** Medal shown beside each podium rank. */
const PODIUM_MEDALS: Partial<Record<number, { emoji: string; label: string }>> = {
  1: { emoji: "🏆", label: "1st place" },
  2: { emoji: "🥈", label: "2nd place" },
  3: { emoji: "🥉", label: "3rd place" },
};

/** Row class for a board row: the connected wallet's highlight wins over the podium tint. */
export const rankRowClass = (rank: number | null, isConnectedUser: boolean): string =>
  isConnectedUser ? "leaderboard-connected-user" : rank !== null && rank <= 3 ? "leaderboard-top3" : "";

/** Rank cell shared by the leaderboard boards: podium badge + medal, plain #N below it, "—" when unranked. */
export function RankCell({
  rank,
  isConnectedUser,
  unrankedTitle,
}: {
  rank: number | null;
  isConnectedUser: boolean;
  unrankedTitle: string;
}) {
  const medal = rank === null ? undefined : PODIUM_MEDALS[rank];
  return (
    <td className="font-mono font-bold">
      <div className="flex items-center gap-2">
        {rank === null ? (
          <span title={unrankedTitle}>—</span>
        ) : medal ? (
          <>
            <span className="badge badge-primary badge-sm">#{rank}</span>
            <span role="img" aria-label={medal.label} title={medal.label} className="text-base leading-none">
              {medal.emoji}
            </span>
          </>
        ) : (
          <>#{rank}</>
        )}
        {isConnectedUser && <span className="badge badge-primary badge-sm">You</span>}
      </div>
    </td>
  );
}
