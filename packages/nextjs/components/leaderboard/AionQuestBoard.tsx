"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { InfoTip } from "~~/components/InfoTip";
import { RankCell, rankRowClass } from "~~/components/leaderboard/RankCell";
import { Address } from "~~/components/scaffold-eth";
import { EmptyState } from "~~/components/ui/EmptyState";
import { TableSkeleton } from "~~/components/ui/Skeletons";
import type { PlaybookLeaderboard } from "~~/hooks/usePlaybookLeaderboard";
import { formatCountdown } from "~~/utils/competition";
import { LEADERBOARD_SIZE, pointsFormat } from "~~/utils/leaderboard";
import {
  PLAYBOOK_CATEGORY_LABEL,
  type PlaybookBoardRow,
  type PlaybookBoardSort,
  sortPlaybookBoard,
} from "~~/utils/quests/playbookBoard";
import { totalPotUsd } from "~~/utils/quests/playbookQuest";

const usdWhole = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const usdCents = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2 });
/** "$25" for whole dollars, "$12.50" otherwise. */
const usd = (v: number) => (Number.isInteger(Math.round(v * 100) / 100) ? usdWhole : usdCents).format(v);
const signedUsd = (v: number) => (v < 0 ? `−${usd(-v)}` : v > 0 ? `+${usd(v)}` : usd(0));

const SORTS: Record<PlaybookBoardSort, { header: string; label: string; tip: string }> = {
  points: {
    header: "Points",
    label: "Points",
    tip: "1 point for every $1 held in a quest trade, for each day held during the quest. Doubled once a friend you invited trades $100.",
  },
  pnl: {
    header: "P/L",
    label: "P/L",
    tip: "Profit or loss, after fees, of every swap and Predict trade opened during the quest. Open trades are valued now.",
  },
};
const SORT_KEYS = Object.keys(SORTS) as PlaybookBoardSort[];

/**
 * The Aion Quest tab of the leaderboard: every wallet that traded during the quest, sortable by points or P/L, with
 * quests done, the daily streak and what it would win if the quest ended now. Scoring lives in
 * `utils/quests/playbookBoard.ts`, shared with the /quest dashboard.
 */
export function AionQuestBoard({ data, connectedAddress }: { data: PlaybookLeaderboard; connectedAddress?: string }) {
  const [sortBy, setSortBy] = useState<PlaybookBoardSort>("points");
  const { config, phase, rows, isLoading, unavailable, boostUnavailable, day, endTs } = data;
  const me = connectedAddress?.toLowerCase();
  const questCount = config.tasks.length;
  const minStreak = config.prizes.clubs.streak.minStreakDays;

  const sorted = useMemo(() => (rows ? sortPlaybookBoard(rows, sortBy) : []), [rows, sortBy]);
  const rankOf = (r: PlaybookBoardRow) => (sortBy === "points" ? r.pointsRank : r.pnlRank);

  const top = sorted.slice(0, LEADERBOARD_SIZE);
  const firstUnranked = top.findIndex(r => rankOf(r) === null);
  const rankedTop = firstUnranked === -1 ? top : top.slice(0, firstUnranked);
  const unrankedTop = firstUnranked === -1 ? [] : top.slice(firstUnranked);
  const ownIndex = me ? sorted.findIndex(r => r.trader === me) : -1;
  const ownBelow = ownIndex >= LEADERBOARD_SIZE ? sorted[ownIndex] : undefined;
  const ownMissing = me !== undefined && rows !== null && ownIndex === -1;
  const pending = rows?.reduce((n, r) => n + r.pnlPending, 0) ?? 0;

  const now = Math.floor(Date.now() / 1000);
  const status =
    phase === "upcoming"
      ? `Starts in ${formatCountdown((data.startTs ?? now) - now)}`
      : phase === "live"
        ? `Day ${day} of ${config.durationDays} · ends in ${formatCountdown((endTs ?? now) - now)}`
        : phase === "ended"
          ? "Ended · final results after review"
          : `Preview · day ${day} of ${config.durationDays}`;

  // Below md only the sorted column shows (the select picks it); every column shows from md up.
  const sortClass = (key: PlaybookBoardSort) => `cell-num ${key === sortBy ? "" : "hidden md:table-cell"}`;

  const cell = (key: PlaybookBoardSort, r: PlaybookBoardRow) => {
    if (key === "points") {
      return (
        <div className="flex items-center justify-end gap-1.5">
          {r.boost !== null && r.boost > 1 && (
            <span className="badge badge-accent badge-outline badge-xs" title="A friend you invited traded $100">
              {r.boost}×
            </span>
          )}
          <span className={`whitespace-nowrap ${key === sortBy ? "font-bold text-primary" : "text-sm"}`}>
            {r.points === null ? "—" : pointsFormat.format(r.points)}
          </span>
        </div>
      );
    }
    return (
      <div className="flex flex-col items-end gap-0.5">
        <span
          className={`whitespace-nowrap ${key === sortBy ? "font-bold" : "text-sm"} ${r.pnlUsd > 0 ? "text-success" : r.pnlUsd < 0 ? "text-error" : ""}`}
        >
          {signedUsd(r.pnlUsd)}
        </span>
        {r.pnlPending > 0 && (
          <span
            className="badge badge-warning badge-outline badge-xs"
            title="Includes a trade not valued yet; counted as $0 until it is"
          >
            pending
          </span>
        )}
      </div>
    );
  };

  const renderRow = (r: PlaybookBoardRow) => {
    const isMe = r.trader === me;
    const rank = rankOf(r);
    const allQuests = r.ticked === questCount;
    const fullStreak = r.streak >= minStreak;
    return (
      <tr key={r.trader} className={rankRowClass(rank, isMe)}>
        <RankCell rank={rank} isConnectedUser={isMe} unrankedTitle={`Not ranked on ${SORTS[sortBy].label} yet`} />
        <td>
          <Address address={r.trader as `0x${string}`} size="xs" onlyEnsOrAddress />
        </td>
        {SORT_KEYS.map(key => (
          <td key={key} className={sortClass(key)}>
            {cell(key, r)}
            {key === sortBy && r.prizeUsd > 0 && (
              <div className="sm:hidden text-xs text-base-content/60">{usd(r.prizeUsd)} prize</div>
            )}
          </td>
        ))}
        <td className="cell-num text-sm hidden md:table-cell">
          <span className={allQuests ? "text-success font-semibold" : ""}>
            {r.ticked}/{questCount}
          </span>
        </td>
        <td className="cell-num text-sm hidden lg:table-cell">
          <span className={fullStreak ? "text-success font-semibold" : ""}>{r.streak > 0 ? `${r.streak}d` : "—"}</span>
        </td>
        <td
          className="cell-num text-sm hidden sm:table-cell"
          title={r.awards
            .map(a => `${PLAYBOOK_CATEGORY_LABEL[a.category]}${a.rank ? ` #${a.rank}` : ""}: ${usd(a.usd)}`)
            .join("\n")}
        >
          {r.prizeUsd > 0 ? <span className="font-semibold">{usd(r.prizeUsd)}</span> : "—"}
        </td>
      </tr>
    );
  };

  const header = (key: PlaybookBoardSort) => {
    const active = key === sortBy;
    return (
      <th key={key} className={`${sortClass(key)} whitespace-nowrap`} aria-sort={active ? "descending" : "none"}>
        <button
          className={`inline-flex items-center gap-1 uppercase ${active ? "text-primary" : "hover:text-base-content"}`}
          onClick={() => setSortBy(key)}
        >
          {SORTS[key].header}
          <span aria-hidden="true">{active ? "▼" : "↕"}</span>
        </button>
        <InfoTip position="below" align="right">
          {SORTS[key].tip}
        </InfoTip>
      </th>
    );
  };

  const renderTable = () => {
    if (phase === "upcoming") {
      return (
        <EmptyState
          title="The quest hasn't started"
          subtitle="Standings appear here once the quest starts. Read the rules to get ready."
        />
      );
    }
    if (unavailable) {
      return (
        <div className="space-y-3">
          <EmptyState
            title="Standings unavailable"
            subtitle="Quest data could not be loaded right now. Please try again."
          />
          <div className="flex justify-center">
            <button className="btn btn-sm btn-outline" onClick={data.reload}>
              Try again
            </button>
          </div>
        </div>
      );
    }
    if (isLoading || !rows) return <TableSkeleton rows={10} cols={7} />;
    if (sorted.length === 0) {
      return (
        <EmptyState
          title="Nobody on the board yet"
          subtitle="Wallets appear here once they make a swap, a Predict trade or a fixed-rate loan during the quest."
        />
      );
    }
    const colCount = 5 + SORT_KEYS.length;
    return (
      <div className="card">
        <div className="card-body p-0">
          <div className="overflow-x-auto">
            <table className="table table-zebra w-full max-sm:table-sm">
              <thead>
                <tr>
                  <th>Rank</th>
                  <th>Trader</th>
                  {SORT_KEYS.map(header)}
                  <th className="cell-num whitespace-nowrap hidden md:table-cell">
                    Quests
                    <InfoTip position="below" align="right">
                      Quests done out of {questCount}: a 24h prediction, a 30, 60 and 90-day swap and a fixed-rate loan.
                      All {questCount} wins a share of the all-quests prize.
                    </InfoTip>
                  </th>
                  <th className="cell-num whitespace-nowrap hidden lg:table-cell">
                    Streak
                    <InfoTip position="below" align="right">
                      Consecutive UTC days with a 24h prediction. A prediction every day of the quest ({minStreak} days)
                      wins a share of the streak prize.
                    </InfoTip>
                  </th>
                  <th className="cell-num whitespace-nowrap hidden sm:table-cell">
                    Prize
                    <InfoTip position="below" align="right">
                      {phase === "ended"
                        ? "Across every prize, before the fair-play review."
                        : "What the wallet would win across every prize if the quest ended now. Final prizes follow the fair-play review."}
                    </InfoTip>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rankedTop.map(renderRow)}
                {unrankedTop.length > 0 && (
                  <tr>
                    <td colSpan={colCount} className="py-1 text-xs text-base-content/60">
                      Not ranked on {SORTS[sortBy].label}:{" "}
                      {sortBy === "points" ? "no quest points yet" : "not in profit"}
                    </td>
                  </tr>
                )}
                {unrankedTop.map(renderRow)}
                {(ownBelow || ownMissing) && (
                  <tr aria-hidden="true">
                    <td colSpan={colCount} className="py-1 text-center text-base-content/40">
                      ⋯
                    </td>
                  </tr>
                )}
                {ownBelow && renderRow(ownBelow)}
                {ownMissing && (
                  <tr className={rankRowClass(null, true)}>
                    <RankCell rank={null} isConnectedUser unrankedTitle="No quest trades yet" />
                    <td>
                      <Address address={me as `0x${string}`} size="xs" onlyEnsOrAddress />
                    </td>
                    <td colSpan={colCount - 2} className="text-sm text-base-content/60">
                      No quest trades yet.{" "}
                      <Link href="/quest" className="link link-primary">
                        Start the quest
                      </Link>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className={`badge ${phase === "live" ? "badge-success" : "badge-ghost"}`}>{status}</span>
          <span className="badge badge-outline">{usd(totalPotUsd(config))} USDC in prizes · Ethereum &amp; Base</span>
          {phase !== "upcoming" && pending > 0 && (
            <span className="badge badge-warning badge-outline" title="Open trades still being valued">
              {pending} pending
            </span>
          )}
          {boostUnavailable && (
            <span className="badge badge-warning badge-outline" title="Referral boosts couldn't be read">
              Points unavailable
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <select
            className="select select-sm select-bordered md:hidden"
            aria-label="Sort by"
            value={sortBy}
            onChange={e => setSortBy(e.target.value as PlaybookBoardSort)}
          >
            {SORT_KEYS.map(key => (
              <option key={key} value={key}>
                {SORTS[key].label}
              </option>
            ))}
          </select>
          <Link href="/quest" className="btn btn-sm btn-primary">
            Open quest
          </Link>
          <a href={config.docsUrl} target="_blank" rel="noopener noreferrer" className="btn btn-sm btn-outline">
            Rules
          </a>
        </div>
      </div>

      {renderTable()}
    </div>
  );
}
