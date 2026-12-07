"use client";

import Image from "next/image";
import { BetPositionCard } from "~~/components/bet/BetPositionCard";
import { BetRow, betRows, bothSides, isActiveRow } from "~~/components/bet/betRows";
import { useRateUpDownMarket } from "~~/hooks/useRateUpDownMarket";
import {
  STATUS_BADGE,
  STATUS_LABEL,
  formatAmount,
  formatSignedAmount,
  formatUtcTime,
} from "~~/utils/rateUpDown/format";
import { BetMarket } from "~~/utils/rateUpDown/markets";
import { settledPayout } from "~~/utils/rateUpDown/math";
import { useRateUpDownWrite } from "~~/utils/rateUpDown/write";
import TOKEN_IMAGES from "~~/utils/tokenImgs";

/** Finished bets (claimed, or lost) listed under the open ones. */
const FINISHED_SHOWN = 10;

/**
 * The connected wallet's bets in one market: every round it bet in (from its BetPlaced logs, so an unclaimed payout is
 * never left off however old it is). Each bet still in play or with something to claim gets its own card
 * (BetPositionCard: its side, standing, what each result pays and how to claim), with Claim all above them; finished
 * bets follow as a short history. Used on the bet page and the Portfolio's Bets tab.
 */
export const MyBets = ({ market, chainId }: { market: BetMarket; chainId: number }) => {
  const data = useRateUpDownMarket(market, chainId);
  const { settings, user, symbol, decimals, now } = data;
  const write = useRateUpDownWrite({
    address: data.address,
    chainId,
    analyticsMarket: `${market.symbol} Up/Down`,
    onDone: data.refetch,
  });

  const icon = TOKEN_IMAGES[market.symbol.toLowerCase()];
  const loaded = !!settings && !!user && now !== undefined;
  const allRows = loaded ? betRows(data) : [];
  const active = allRows.filter(isActiveRow);
  const finished = allRows.filter(r => !isActiveRow(r));
  const hidden = Math.max(0, finished.length - FINISHED_SHOWN);

  const claimable = allRows.filter(r => r.canClaim);
  const claimableKnown = claimable.every(r => r.toClaim !== undefined);
  const claimableTotal = claimable.reduce((sum, r) => sum + (r.toClaim ?? 0n), 0n);
  const busy = write.pending !== null;
  const fmt = (v: bigint) => `${formatAmount(v, decimals)} ${symbol}`;

  const header = (
    <div className="flex flex-wrap items-center gap-2 min-h-8">
      {icon && <Image src={icon} alt="" width={22} height={22} className="shrink-0" />}
      <h3 className="text-lg font-semibold">{symbol}</h3>
      {loaded && active.length > 0 && (
        <span className="badge badge-primary badge-outline badge-sm">{active.length} open</span>
      )}
      {claimable.length > 1 && (
        <button
          className="btn btn-primary btn-sm ml-auto"
          disabled={busy}
          onClick={() => void write.claimAll(claimable.map(r => r.bet.t))}
        >
          {write.pending?.kind === "claimAll" && <span className="loading loading-spinner loading-xs" />}
          Claim all{claimableKnown ? ` (${fmt(claimableTotal)})` : ""}
        </button>
      )}
    </div>
  );

  if (!loaded) {
    return (
      <div className="flex flex-col gap-4">
        {header}
        {data.isLoading || !data.error ? (
          <div className="h-64 rounded-2xl bg-base-200 animate-pulse" />
        ) : (
          <div className="card bg-base-100 border border-base-300">
            <div className="card-body p-5 flex-row flex-wrap items-center gap-3 text-sm text-base-content/60">
              Couldn&apos;t load your bets.
              <button className="btn btn-xs btn-outline" onClick={data.retry}>
                Retry
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  const searching = user.loading || user.historyLoading;

  /** One finished bet as a history line: what was staked and what it paid. */
  const historyLine = ({ bet, status, toClaim }: BetRow) => {
    const net = (paid: bigint) => `net ${formatSignedAmount(paid - bet.up - bet.down, decimals)} ${symbol}`;
    const paid = bet.claimed && bet.round ? settledPayout(bet, bet.round) : (toClaim ?? 0n);
    const result =
      status === "claimed"
        ? paid === null
          ? "Claimed"
          : `Received ${fmt(paid)}${bothSides(bet) ? ` (${net(paid)})` : ""}`
        : bothSides(bet) && paid
          ? `${fmt(paid)} back (${net(paid)})`
          : `Lost ${fmt(bet.up + bet.down)}`;
    return (
      <li key={bet.t} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2.5 text-xs">
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-sm">Closed {formatUtcTime(bet.t)}</span>
          <span className={`badge badge-sm ${STATUS_BADGE[status]}`}>{STATUS_LABEL[status]}</span>
        </span>
        <span className="flex flex-wrap gap-x-3 text-base-content/60 tabular-nums">
          <span>
            {[bet.up > 0n && `Up ${fmt(bet.up)}`, bet.down > 0n && `Down ${fmt(bet.down)}`].filter(Boolean).join(" · ")}
          </span>
          <span className="text-base-content/80">{result}</span>
        </span>
      </li>
    );
  };

  return (
    <div className="flex flex-col gap-4">
      {header}

      {(user.historyError || user.incomplete) && (
        <div className="flex flex-wrap items-center gap-3 text-xs text-base-content/70">
          {user.historyError
            ? "Couldn't search your older bets, so some may be missing here."
            : "Some of your bets couldn't load."}
          <button className="btn btn-xs btn-outline" onClick={data.retry}>
            Retry
          </button>
        </div>
      )}

      {active.length > 0 ? (
        active.map(row => <BetPositionCard key={row.bet.t} data={data} row={row} write={write} />)
      ) : (
        <div className="card bg-base-100 border border-dashed border-base-300">
          <div className="card-body p-5 text-sm text-base-content/60">
            {searching
              ? "Looking for your bets…"
              : finished.length > 0
                ? `No open ${symbol} bets right now.`
                : `No ${symbol} bets yet.`}
          </div>
        </div>
      )}

      {finished.length > 0 && (
        <div className="card bg-base-100 border border-base-300">
          <div className="card-body p-5 sm:p-6 gap-1">
            <h4 className="prediction-card__label">Finished</h4>
            <ul className="divide-y divide-base-content/8">{finished.slice(0, FINISHED_SHOWN).map(historyLine)}</ul>
            {hidden > 0 && (
              <p className="text-[11px] text-base-content/50">Showing your last {FINISHED_SHOWN} finished bets.</p>
            )}
          </div>
        </div>
      )}

      {allRows.length > 0 && searching && <p className="text-xs text-base-content/55">Looking for your older bets…</p>}
    </div>
  );
};
