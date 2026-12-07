"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import type { NextPage } from "next";
import { useAccount } from "wagmi";
import { InfoTip } from "~~/components/InfoTip";
import { KlaimModal } from "~~/components/KlaimModal";
import Modal from "~~/components/Modal";
import { QuestPrizeBanner, QuestPrizeModal } from "~~/components/QuestPrizeModal";
import { AionQuestBoard } from "~~/components/leaderboard/AionQuestBoard";
import { QuestResults } from "~~/components/leaderboard/QuestResults";
import { RankCell, rankRowClass } from "~~/components/leaderboard/RankCell";
import { Address } from "~~/components/scaffold-eth";
import { EmptyState } from "~~/components/ui/EmptyState";
import { TableSkeleton } from "~~/components/ui/Skeletons";
import { useKlaimPrompt } from "~~/hooks/useKlaimPrompt";
import { useKrystalsData } from "~~/hooks/useKrystalsData";
import { useLeaderboard } from "~~/hooks/useLeaderboard";
import { usePlaybookLeaderboard } from "~~/hooks/usePlaybookLeaderboard";
import { PLAYBOOK_QUEST_PRIZES, useQuestPrizePrompt, useQuestResults } from "~~/hooks/useQuestPrizes";
import { LOSS_MULTIPLIER } from "~~/utils/krystals/season1";
import {
  LEADERBOARD_SIZE,
  LeaderboardEntry,
  UnrankedRow,
  leaderboardCsv,
  pointsFormat,
  positionCount,
  selectDisplayRows,
} from "~~/utils/leaderboard";
import { PREDICT_PATH } from "~~/utils/orderBookFlag";
import { PLAYBOOK_QUEST, totalPotUsd } from "~~/utils/quests/playbookQuest";
import { PLAYBOOK_SCHEDULED, playbookOpenOn, playbookPhase } from "~~/utils/quests/playbookSchedule";
import { isDevFlagSet } from "~~/utils/scaffold-eth";

const usdFormat = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  notation: "compact",
  maximumFractionDigits: 2,
});

const usdWhole = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

const formatHold = (days: number | null): string => {
  if (days === null) return "—";
  if (days < 1) return days * 24 < 1 ? "<1h" : `${Math.round(days * 24)}h`;
  return `${days.toFixed(1)}d`;
};

/** `?board=` value that opens the Aion Quest tab (linked from the quest's docs page). */
const COMPETITION_BOARD_PARAM = "quest";

/** Session key marking the first-swap prompt as seen for a wallet, so it pops once per visit, not per render. */
const firstSwapPromptKey = (wallet: string) => `kairos:leaderboardFirstSwapPrompt:${wallet.toLowerCase()}`;

const Leaderboard: NextPage = () => {
  const { address: connectedAddress } = useAccount();

  const { entries, isLoading, unavailable } = useLeaderboard();

  // A connected wallet with a big claim waiting gets the claim sheet, once per session (see useKlaimPrompt).
  const krystalsData = useKrystalsData({ address: connectedAddress as `0x${string}` | undefined });
  const klaimPrompt = useKlaimPrompt(connectedAddress, krystalsData.klaimableNumeric, krystalsData.hasKlaimable);
  // An Aion Quest winner's sheet comes first; the other prompts wait for it.
  const questPrize = useQuestPrizePrompt(connectedAddress, PLAYBOOK_QUEST_PRIZES);

  // Export CSV is an internal tool, shown only with `localStorage.isDev = "true"`. Read after
  // mount so the server render and the first client render agree.
  const [isDev, setIsDev] = useState(false);
  useEffect(() => setIsDev(isDevFlagSet()), []);

  // The Aion Quest tab shows wherever /quest opens (everywhere once the quest has dates; on a preview host before
  // that, counting a rolling week) and to devs; its data loads only while the tab is open. Until the viewer picks a
  // tab (or `?board=` does), the quest board opens while the quest is live and All-time otherwise.
  const [board, setBoard] = useState<"all" | "quest" | null>(null);
  const [questOpen, setQuestOpen] = useState(PLAYBOOK_SCHEDULED);
  useEffect(() => {
    setQuestOpen(playbookOpenOn(window.location.hostname));
    const param = new URLSearchParams(window.location.search).get("board");
    if (param === COMPETITION_BOARD_PARAM) setBoard("quest");
    else if (param === "all") setBoard("all");
  }, []);
  const questPhase = playbookPhase(Math.floor(Date.now() / 1000));
  const showQuestTab = questOpen || isDev;
  const activeBoard = showQuestTab ? (board ?? (questPhase === "live" ? "quest" : "all")) : "all";
  // Once the final results are published (and match the live claim contract), the quest tab shows them and nothing
  // else: the standings stop loading, so the board can't move.
  const questResults = useQuestResults(PLAYBOOK_QUEST_PRIZES);
  const questBoard = usePlaybookLeaderboard(
    PLAYBOOK_QUEST,
    activeBoard === "quest" && !questResults.isLoading && !questResults.file,
  );

  const rows = useMemo(
    () => selectDisplayRows(entries, connectedAddress, LEADERBOARD_SIZE),
    [entries, connectedAddress],
  );

  // A connected wallet that hasn't traded where Krystals are earned is nudged toward its first trade — only
  // once the board has loaded, so a wallet is never mis-flagged while its data is still arriving.
  const isNewTrader = !isLoading && !unavailable && rows.own !== null && rows.own.rank === null;
  const [firstSwapPromptOpen, setFirstSwapPromptOpen] = useState(false);
  useEffect(() => {
    if (!isNewTrader || !connectedAddress) {
      setFirstSwapPromptOpen(false);
      return;
    }
    let seen = false;
    try {
      seen = sessionStorage.getItem(firstSwapPromptKey(connectedAddress)) === "1";
    } catch {}
    setFirstSwapPromptOpen(!seen);
  }, [isNewTrader, connectedAddress]);
  const closeFirstSwapPrompt = () => {
    if (connectedAddress) {
      try {
        sessionStorage.setItem(firstSwapPromptKey(connectedAddress), "1");
      } catch {}
    }
    setFirstSwapPromptOpen(false);
  };

  const exportCsv = () => {
    const blob = new Blob([leaderboardCsv(entries)], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `kairos-leaderboard-${new Date().toISOString().split("T")[0]}.csv`;
    link.style.visibility = "hidden";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    // Deferred: Safari can cancel a download whose object URL is revoked in the same tick.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  const renderRow = (entry: LeaderboardEntry | UnrankedRow) => {
    const isConnectedUser = connectedAddress !== undefined && entry.trader === connectedAddress.toLowerCase();
    const ranked = entry.rank === null ? null : entry;
    return (
      <tr key={entry.trader} className={rankRowClass(entry.rank, isConnectedUser)}>
        <RankCell rank={entry.rank} isConnectedUser={isConnectedUser} unrankedTitle="Not traded yet" />
        <td>
          <div className="flex items-center gap-2">
            <Address address={entry.trader as `0x${string}`} size="xs" onlyEnsOrAddress />
            {ranked !== null && ranked.liveCount > 0 && (
              <span
                className="badge badge-success badge-outline badge-sm"
                title={`${ranked.liveCount} open ${ranked.liveCount === 1 ? "position" : "positions"}`}
              >
                Live
              </span>
            )}
          </div>
        </td>
        <td
          className="cell-num hidden sm:table-cell"
          title={ranked ? `${ranked.swapCount} swaps, ${ranked.predictCount} Predict trades` : undefined}
        >
          {ranked ? positionCount(ranked) : 0}
        </td>
        <td className="cell-num text-sm hidden md:table-cell">{ranked ? usdFormat.format(ranked.volumeUsd) : "—"}</td>
        <td className="cell-num text-sm hidden lg:table-cell">
          {ranked ? usdFormat.format(ranked.collateralUsd) : "—"}
        </td>
        <td className="cell-num text-sm hidden lg:table-cell">{ranked ? formatHold(ranked.avgHoldDays) : "—"}</td>
        <td className="cell-num text-sm hidden sm:table-cell">
          {ranked?.earningPerDay ? (
            <span className="text-success">+{pointsFormat.format(ranked.earningPerDay)}/day</span>
          ) : (
            "—"
          )}
        </td>
        <td
          className="cell-num font-bold text-primary"
          title={
            ranked
              ? `${pointsFormat.format(ranked.krystalsClaimed)} claimed, ${pointsFormat.format(ranked.krystalsClaimable)} to claim`
              : undefined
          }
        >
          {ranked ? pointsFormat.format(ranked.krystals) : "—"}
        </td>
      </tr>
    );
  };

  const renderBoard = () => {
    if (isLoading) return <TableSkeleton rows={10} cols={8} />;
    if (unavailable) {
      return (
        <EmptyState
          title="Leaderboard unavailable"
          subtitle="Trading data could not be loaded right now. Please try again in a moment."
        />
      );
    }
    if (entries.length === 0) {
      return (
        <EmptyState
          title="No traders on the board yet"
          subtitle="Traders appear here once they open a swap or a Predict trade."
        />
      );
    }

    return (
      <div className="card">
        <div className="card-body p-0">
          <div className="overflow-x-auto">
            <table className="table table-zebra w-full">
              <thead>
                <tr>
                  <th>Rank</th>
                  <th>Trader</th>
                  <th className="cell-num hidden sm:table-cell whitespace-nowrap">
                    Positions
                    <InfoTip position="below" align="right">
                      Swaps on Ethereum plus Predict trades on Base. Hover a count for the split.
                    </InfoTip>
                  </th>
                  <th className="cell-num hidden md:table-cell whitespace-nowrap">
                    Volume
                    <InfoTip position="below" align="right">
                      Notional traded: each swap when opened, and each Predict trade every time it takes from the book,
                      opening and closing.
                    </InfoTip>
                  </th>
                  <th className="cell-num hidden lg:table-cell whitespace-nowrap">
                    Collateral
                    <InfoTip position="below" align="right">
                      Collateral behind every position: a swap&apos;s buyer collateral at entry (excludes fees and the
                      liquidation bounty), a Predict trade&apos;s margin.
                    </InfoTip>
                  </th>
                  <th className="cell-num hidden lg:table-cell whitespace-nowrap">
                    Avg Hold
                    <InfoTip position="below" align="right">
                      How long collateral stayed in a position, weighted by size.
                    </InfoTip>
                  </th>
                  <th className="cell-num hidden sm:table-cell whitespace-nowrap">
                    Earning
                    <InfoTip position="below" align="right">
                      Krystals a day at the rate this wallet earned over the last 6-hour period.
                    </InfoTip>
                  </th>
                  <th className="cell-num whitespace-nowrap">
                    Krystals
                    <InfoTip position="below" align="right">
                      Every Krystal this wallet has earned: claimed (its KTK on Base) plus credited and waiting to be
                      claimed. Hover a total for the split.
                    </InfoTip>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.top.map(renderRow)}
                {rows.own && (
                  <>
                    {/* A gap between #N and the wallet's own rank reads as a jump, not a neighbour. */}
                    {(rows.own.rank === null || rows.own.rank > rows.top.length + 1) && (
                      <tr aria-hidden="true">
                        <td colSpan={8} className="py-1 text-center text-base-content/40">
                          ⋯
                        </td>
                      </tr>
                    )}
                    {renderRow(rows.own)}
                  </>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="container mx-auto px-4 py-8 max-lg:pt-3">
      <div className="flex items-center justify-between mb-8 gap-4 flex-wrap max-lg:mb-2">
        {/* Below lg: the iOS large title used on the other tab roots (left, upright, no accent bar). */}
        <div className="page-section-header page-section-header--inline max-lg:mx-0! max-lg:px-0! max-lg:pt-2! max-lg:pb-0! max-lg:text-left!">
          <h1 className="max-lg:text-[34px]! max-lg:leading-[1.15]! max-lg:not-italic! max-lg:after:hidden!">
            <span className="lg:hidden">Leaderboard</span>
            <span className="max-lg:hidden">Trading Leaderboard</span>
          </h1>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {showQuestTab && (
            <div role="tablist" className="tabs tabs-boxed w-fit">
              <button
                role="tab"
                aria-selected={activeBoard === "all"}
                className={`tab ${activeBoard === "all" ? "tab-active" : ""}`}
                onClick={() => setBoard("all")}
              >
                All-time
              </button>
              <button
                role="tab"
                aria-selected={activeBoard === "quest"}
                className={`tab ${activeBoard === "quest" ? "tab-active" : ""}`}
                onClick={() => setBoard("quest")}
              >
                {PLAYBOOK_QUEST.name}
              </button>
            </div>
          )}
          {isDev && activeBoard === "all" && (
            <button className="btn btn-sm btn-primary" onClick={exportCsv} disabled={isLoading || entries.length === 0}>
              Export CSV
            </button>
          )}
        </div>
      </div>
      <p className="text-base-content/60 mb-8 max-lg:mb-5 max-lg:text-[15px] max-lg:leading-snug">
        {activeBoard === "quest" && questResults.file
          ? `The ${PLAYBOOK_QUEST.name} is over. These are the final results after the fair-play review: every prize and its winner. Winners claim their USDC on Ethereum from the prize sheet when they connect.`
          : activeBoard === "quest"
            ? `A ${PLAYBOOK_QUEST.durationDays}-day trading quest with ${usdWhole.format(totalPotUsd(PLAYBOOK_QUEST))} in USDC prizes: hold a 30, 60 and 90-day swap, make a 24h prediction every day and open a fixed-rate loan. Sort by points or P/L; Prize shows what each wallet would win if the quest ended now.`
            : `Traders ranked by Krystals earned, claimed or not. Swaps on Ethereum and Predict trades on Base earn Krystals every 6 hours for the collateral you hold and how long you hold it, more on longer terms, and positions that close at a loss earn ${LOSS_MULTIPLIER}x. Claim yours from your portfolio.`}
      </p>

      {questPrize.claimable && questPrize.prize && (
        <QuestPrizeBanner prize={questPrize.prize} onClaim={() => questPrize.setOpen(true)} />
      )}

      {activeBoard === "quest" && questResults.file ? (
        <QuestResults config={PLAYBOOK_QUEST} results={questResults.file} connectedAddress={connectedAddress} />
      ) : activeBoard === "quest" ? (
        <AionQuestBoard data={questBoard} connectedAddress={connectedAddress} />
      ) : (
        renderBoard()
      )}

      {connectedAddress && questPrize.prize && (
        <QuestPrizeModal
          key={connectedAddress}
          isOpen={questPrize.open}
          onClose={questPrize.close}
          account={connectedAddress}
          prize={questPrize.prize}
        />
      )}

      {connectedAddress && (
        <KlaimModal
          isOpen={klaimPrompt.open && !questPrize.open}
          onClose={klaimPrompt.close}
          klaimableNumeric={krystalsData.klaimableNumeric}
          currentDisplay={krystalsData.formattedCurrent}
          totalDisplay={krystalsData.formattedTotal}
          account={connectedAddress}
          claim={krystalsData.claim}
          onClaimed={krystalsData.refetchClaim}
        />
      )}

      {/* The claim sheet goes first when both are due. */}
      <Modal
        isOpen={firstSwapPromptOpen && !klaimPrompt.open && !questPrize.open}
        onClose={closeFirstSwapPrompt}
        title="Get on the board"
        size="sm"
      >
        <div className="space-y-4">
          <p className="text-base-content/80">
            Your wallet hasn&apos;t traded yet. Open your first swap or Predict trade to start stacking Krystals.
            Positions that close at a loss earn {LOSS_MULTIPLIER}x.
          </p>
          <div className="flex justify-end gap-2">
            <button className="btn btn-ghost" onClick={closeFirstSwapPrompt}>
              Maybe later
            </button>
            <Link href={PREDICT_PATH} className="btn btn-primary" onClick={closeFirstSwapPrompt}>
              Make your first trade
            </Link>
          </div>
        </div>
      </Modal>
    </div>
  );
};

export default Leaderboard;
