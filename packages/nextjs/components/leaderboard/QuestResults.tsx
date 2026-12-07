"use client";

import { useMemo } from "react";
import { rankRowClass } from "~~/components/leaderboard/RankCell";
import { Address } from "~~/components/scaffold-eth";
import type { CompetitionConfig } from "~~/utils/competition";
import { PRIZE_LABELS, PRIZE_ORDER, type QuestPrizesFile, isPlacedPrize } from "~~/utils/questPrizes";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });
const deadlineFormat = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});
const ordinal = (n: number) =>
  `${n}${n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th"}`;

/**
 * The quest tab once the final results are published: every prize and its winner, from the same prizes file the
 * claim contract was set from, so the board can't move and always matches what winners can claim.
 */
export function QuestResults({
  config,
  results,
  connectedAddress,
}: {
  /** The quest's config (any quest's: only its rules link is read). */
  config: Pick<CompetitionConfig, "docsUrl">;
  results: QuestPrizesFile;
  connectedAddress?: string;
}) {
  const me = connectedAddress?.toLowerCase();
  const rows = useMemo(
    () =>
      Object.entries(results.prizes)
        .flatMap(([trader, prizes]) => prizes.map(prize => ({ trader, prize })))
        .sort(
          (a, b) =>
            PRIZE_ORDER.indexOf(a.prize.category) - PRIZE_ORDER.indexOf(b.prize.category) ||
            (a.prize.rank ?? Infinity) - (b.prize.rank ?? Infinity) ||
            b.prize.usd - a.prize.usd ||
            (a.trader < b.trader ? -1 : 1),
        ),
    [results],
  );
  const winners = Object.keys(results.prizes).length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="badge badge-ghost">Ended · final results</span>
          <span className="badge badge-outline">
            {winners} Lucky Winners • claim by {deadlineFormat.format(new Date(results.claimDeadline * 1000))}
          </span>
        </div>
        <a href={config.docsUrl} target="_blank" rel="noopener noreferrer" className="btn btn-sm btn-outline">
          Rules &amp; prizes
        </a>
      </div>

      <div className="card">
        <div className="card-body p-0">
          <div className="overflow-x-auto">
            <table className="table table-zebra w-full max-sm:table-sm">
              <thead>
                <tr>
                  <th>Prize</th>
                  <th>Winner</th>
                  <th className="cell-num">USDC</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ trader, prize }) => {
                  const isMe = trader === me;
                  const place = isPlacedPrize(prize.category) && prize.rank !== null ? prize.rank : null;
                  return (
                    <tr key={`${prize.category}-${trader}`} className={rankRowClass(place, isMe)}>
                      <td className="whitespace-nowrap">
                        <span className="font-semibold">{PRIZE_LABELS[prize.category]}</span>
                        {place !== null && <span className="text-base-content/60"> · {ordinal(place)}</span>}
                        {isMe && <span className="badge badge-primary badge-sm ml-2">You</span>}
                      </td>
                      <td>
                        <Address address={trader as `0x${string}`} size="xs" onlyEnsOrAddress />
                      </td>
                      <td className="cell-num font-bold tabular-nums">{usd.format(prize.usd)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
