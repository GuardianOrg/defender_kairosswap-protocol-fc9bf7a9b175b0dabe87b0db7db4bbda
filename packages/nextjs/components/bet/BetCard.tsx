"use client";

import { useEffect, useMemo, useState } from "react";
import Image from "next/image";
import { parseUnits } from "viem";
import { useAccount } from "wagmi";
import { ConnectGate } from "~~/components/ConnectGate";
import { InfoTip } from "~~/components/InfoTip";
import PredictionCardSkeleton from "~~/components/PredictionCardSkeleton";
import { DOWN_PATTERN, SidePill, Swatch } from "~~/components/bet/sides";
import { LocaleNumberInput } from "~~/components/ui/LocaleNumberInput";
import { useRateUpDownMarket } from "~~/hooks/useRateUpDownMarket";
import { fx } from "~~/services/fx/fx";
import { formatAmount, formatCountdown, formatMultiple, formatUtcDay, formatUtcTime } from "~~/utils/rateUpDown/format";
import { BetMarket } from "~~/utils/rateUpDown/markets";
import {
  BetPreview,
  multipleWad,
  openRoundPools,
  previewBet,
  remainingCap,
  roundSchedule,
  upShareBps,
} from "~~/utils/rateUpDown/math";
import { useRateUpDownWrite } from "~~/utils/rateUpDown/write";
import { isSafeConnector } from "~~/utils/safeWallet";
import { getBlockExplorerAddressLink, getTargetNetworks } from "~~/utils/scaffold-eth";
import { useAllowanceGate } from "~~/utils/swapMarkets";
import TOKEN_IMAGES from "~~/utils/tokenImgs";

/** Instrument Serif, the theme's display face, for the question. */
const SERIF = "font-[family-name:var(--font-instrument-serif)]";
/**
 * Bets are refused in the last two minutes before 12:00 UTC (chain time): bet() names the round, so a transaction
 * that mines after the lock reverts (RoundNotOpen) and only wastes gas.
 */
const CLOSE_GUARD_SECONDS = 120;

/** Shown after a bet that a Safe has queued but not executed. */
type BetNotice = { kind: "safe-queued" };

const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** "Bet Up: if Up wins you get X (Y×)", priced with the bet's own effect on the pools. */
const PreviewRow = ({
  side,
  preview,
  before,
  existingStake,
  symbol,
  decimals,
}: {
  side: "Up" | "Down";
  preview: BetPreview;
  /** The side's multiple before this bet. */
  before: bigint | null;
  existingStake: bigint;
  symbol: string;
  decimals: number;
}) => (
  <div className="py-2 border-b border-base-content/8 last:border-0">
    <div className="flex flex-wrap items-baseline justify-between gap-x-3">
      <span className="text-base-content/70">
        <span className="font-semibold text-base-content">Bet {side}:</span> if {side} wins you get
      </span>
      <span className="font-mono font-semibold tabular-nums">
        {formatAmount(preview.payout, decimals)} {symbol}{" "}
        <span className={side === "Up" ? "text-success" : "text-secondary"}>
          ({formatMultiple(preview.multipleWad)})
        </span>
      </span>
    </div>
    <p className="text-[11px] text-base-content/55 mt-0.5">
      Your bet moves {side} from {formatMultiple(before)} to {formatMultiple(preview.multipleWad)}.
      {existingStake > 0n && (
        <>
          {" "}
          With your earlier {formatAmount(existingStake, decimals)} {symbol} on {side}:{" "}
          {formatAmount(preview.totalPayout, decimals)} {symbol} in all.
        </>
      )}
    </p>
  </div>
);

export const BetCard = ({ market, chainId }: { market: BetMarket; chainId: number }) => {
  const data = useRateUpDownMarket(market, chainId);
  const { settings, symbol, decimals, roundByT, user, refetch, now } = data;
  const { address: account, connector } = useAccount();
  const [input, setInput] = useState("");
  const [notice, setNotice] = useState<BetNotice | null>(null);
  const chain = getTargetNetworks().find(n => n.id === chainId);
  const isSafe = isSafeConnector(connector);

  const write = useRateUpDownWrite({
    address: data.address,
    chainId,
    analyticsMarket: `${market.symbol} Up/Down`,
    onDone: refetch,
  });

  const amount = useMemo(() => {
    if (!input || decimals === undefined) return 0n;
    try {
      return parseUnits(input, decimals);
    } catch {
      return 0n;
    }
  }, [input, decimals]);

  const allowance = useAllowanceGate(
    settings?.token,
    account,
    data.address,
    chainId,
    amount > 0n ? amount : undefined,
    {
      product: "bet",
      market: `${market.symbol} Up/Down`,
    },
  );

  // At 12:00 UTC (chain time) the open round rolls over: fetch the new one right away instead of waiting for the poll.
  const openT = settings?.openT;
  const lockPassed = openT !== undefined && now !== undefined && now >= openT;
  useEffect(() => {
    if (lockPassed) refetch();
  }, [lockPassed, refetch]);

  const round = openT !== undefined ? roundByT.get(openT) : undefined;
  if (!settings || openT === undefined || !round || now === undefined) {
    if (data.isLoading) return <PredictionCardSkeleton />;
    return (
      <div className="prediction-card card bg-base-100 shadow-lg border border-base-300">
        <div className="card-body p-5 sm:p-6 items-center text-center gap-3">
          <p className="text-base-content/70">Couldn&apos;t load the {market.symbol} market.</p>
          <button className="btn btn-sm btn-outline" onClick={data.retry}>
            Retry
          </button>
        </div>
      </div>
    );
  }

  const schedule = roundSchedule(openT);
  const feeBps = settings.feeBps;
  const pools = openRoundPools(round, settings);
  const pot = pools.poolUp + pools.poolDown;
  const upMultiple = multipleWad(pools.poolUp, pools.poolDown, feeBps);
  const downMultiple = multipleWad(pools.poolDown, pools.poolUp, feeBps);
  const share = upShareBps(pools.poolUp, pools.poolDown);
  const upPct = share === null ? null : Math.round(share / 100);
  const lighter =
    pools.poolUp === pools.poolDown || share === null ? undefined : pools.poolUp < pools.poolDown ? "Up" : "Down";
  const roomUp = remainingCap(pools.cap, pools.poolUp);
  const roomDown = remainingCap(pools.cap, pools.poolDown);
  const mine = user?.bets.find(b => b.t === openT);
  const fmt = (v: bigint | undefined) => formatAmount(v, decimals);
  const feePct = `${Number(feeBps) / 100}%`;

  const upPreview =
    amount > 0n ? previewBet({ amount, up: true, ...pools, feeBps, existingStake: mine?.up ?? 0n }) : undefined;
  const downPreview =
    amount > 0n ? previewBet({ amount, up: false, ...pools, feeBps, existingStake: mine?.down ?? 0n }) : undefined;

  // ── Blockers (first one wins) ──────────────────────────────────────
  const secondsLeft = openT - now;
  const closing = secondsLeft <= CLOSE_GUARD_SECONDS;
  const blocker = (() => {
    if (settings.paused) return "Betting is paused on this market";
    if (closing) {
      return `Bets stop ${CLOSE_GUARD_SECONDS / 60} minutes before 12:00 UTC, so none is mined after betting closes; the next round opens at 12:00 UTC`;
    }
    if (decimals === undefined) return "Loading…";
    if (amount === 0n) return "Enter an amount";
    if (amount < settings.minBet) return `The minimum bet is ${fmt(settings.minBet)} ${symbol}`;
    if (user?.balance !== undefined && user.balance < amount) return `Not enough ${symbol} in your wallet`;
    return undefined;
  })();
  const sideBlocker = (room: bigint | null, side: string) => {
    if (room === null || amount === 0n || room >= amount) return undefined;
    return room === 0n ? `${side} is full this round` : `${side} has room for ${fmt(room)} more`;
  };
  const upBlocker = sideBlocker(roomUp, "Up");
  const downBlocker = sideBlocker(roomDown, "Down");
  const busy = write.pending !== null || allowance.isApproving;

  const placeBet = async (up: boolean) => {
    setNotice(null);
    const result = await write.bet(openT, up, amount);
    if (result.status === "none") return;
    setInput("");
    if (result.status === "queued") setNotice({ kind: "safe-queued" });
    else fx.celebrate("swapOpened", { intensity: 0.6, title: "Bet placed" });
  };

  const icon = TOKEN_IMAGES[market.symbol.toLowerCase()];
  const explorer = chain && data.address ? getBlockExplorerAddressLink(chain, data.address) : undefined;

  return (
    <div className="prediction-card card bg-base-100 shadow-lg border border-base-300">
      <div className="card-body p-5 sm:p-6 gap-0">
        {/* Market */}
        <div className="flex items-center gap-2 mb-3">
          {icon && <Image src={icon} alt="" width={24} height={24} className="shrink-0" />}
          <span className="prediction-card__label">
            {symbol} · Aave V3{chain ? ` · ${chain.name}` : ""}
          </span>
          {settings.paused && <span className="badge badge-warning badge-sm ml-auto">Paused</span>}
        </div>

        {/* The question, with its real dates */}
        <h3 className={`${SERIF} text-2xl md:text-[1.75rem] leading-tight tracking-tight`}>
          Will the {market.rateName} be higher on {formatUtcDay(schedule.day2.start)} than on{" "}
          {formatUtcDay(schedule.day1.start)}?
        </h3>
        <p className="text-xs text-base-content/60 mt-2 mb-4 leading-relaxed">
          Each day runs 12:00 to 12:00 UTC and counts as the median of its 24 hourly Aave rates. Up wins if{" "}
          {formatUtcDay(schedule.day2.start)} is at least 0.01 percentage points (1 bp) higher, Down if at least that
          much lower; anything closer is a tie and refunds everyone.
        </p>

        {/* Close and result times */}
        <div className="prediction-card__meta flex justify-between items-center gap-3 text-sm">
          <div>
            <div className="prediction-card__label mb-1">Betting closes in</div>
            <div className="font-semibold tabular-nums" aria-live="off">
              {formatCountdown(secondsLeft)}
            </div>
          </div>
          <div className="text-right">
            <div className="prediction-card__label mb-1">Result</div>
            <div className="font-semibold">{formatUtcTime(schedule.settleAt)}</div>
          </div>
        </div>

        {/* Weight on each side */}
        <div className="mb-3">
          <div className="flex items-baseline justify-between mb-1.5">
            <span className="prediction-card__label">
              Pot {fmt(pot)} {symbol}
            </span>
            <span className="text-[11px] text-base-content/55">
              Lighter side pays more
              <InfoTip width="w-72" align="right">
                Winners share the whole pot in proportion to their stakes, after a {feePct} fee on the losing side. The
                fewer {symbol} on a side, the more each one wins, so every bet moves both multiples. They are final only
                when betting closes at 12:00 UTC.
              </InfoTip>
            </span>
          </div>
          <div
            className="flex gap-0.5 h-3 w-full overflow-hidden rounded-full bg-base-300"
            role="img"
            aria-label={upPct === null ? "No stakes yet" : `Up ${upPct}% of the pot, Down ${100 - upPct}%`}
          >
            {share !== null && (
              <>
                <div className="h-full bg-success" style={{ width: `${share / 100}%` }} />
                <div className="h-full bg-secondary" style={{ width: `${100 - share / 100}%`, ...DOWN_PATTERN }} />
              </>
            )}
          </div>
          <div className="flex justify-between gap-2 mt-1.5 text-xs tabular-nums">
            <span>
              <Swatch up />
              <span className="font-semibold text-success">Up {upPct === null ? "–" : `${upPct}%`}</span>{" "}
              <span className="text-base-content/60">
                {fmt(pools.poolUp)} {symbol}
              </span>
            </span>
            <span className="text-right">
              <span className="text-base-content/60">
                {fmt(pools.poolDown)} {symbol}
              </span>{" "}
              <Swatch up={false} />
              <span className="font-semibold text-secondary">Down {upPct === null ? "–" : `${100 - upPct}%`}</span>
            </span>
          </div>
          <p className="text-[11px] text-base-content/50 mt-1">
            {pools.started
              ? "If one side stays empty, everyone is refunded."
              : "No bets yet. If one side stays empty, everyone is refunded."}
          </p>
        </div>

        {/* Each side's multiple at the current pools */}
        <div className="prediction-card__yield mb-3">
          <div className="grid grid-cols-2 gap-2 text-center">
            <div>
              <div className="prediction-card__label">Up ↑ pays</div>
              <div className="text-2xl font-mono font-bold text-success tabular-nums">{formatMultiple(upMultiple)}</div>
            </div>
            <div>
              <div className="prediction-card__label">Down ↓ pays</div>
              <div className="text-2xl font-mono font-bold text-secondary tabular-nums">
                {formatMultiple(downMultiple)}
              </div>
            </div>
          </div>
          <p className="text-center text-[11px] text-base-content/60 mt-1">
            Per 1 {symbol} staked, at current pools. Final at 12:00 UTC.
          </p>
          {lighter && (
            <p className="text-center text-[11px] text-base-content/60">
              {lighter} is the lighter side right now, so it pays more.
            </p>
          )}
        </div>

        {mine && (
          <div className="mb-3 rounded-xl border border-primary/25 bg-primary/5 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="prediction-card__label">You&apos;re in this round</span>
              <a href="#my-bets" className="text-xs">
                Details ↓
              </a>
            </div>
            <div className="flex flex-wrap items-center gap-2 mt-2">
              {mine.up > 0n && <SidePill up amount={`${fmt(mine.up)} ${symbol}`} />}
              {mine.down > 0n && <SidePill up={false} amount={`${fmt(mine.down)} ${symbol}`} />}
            </div>
            {mine.ifUp !== undefined && mine.ifDown !== undefined && (
              <p className="text-[11px] text-base-content/60 mt-2 tabular-nums">
                At current pools: if Up wins you get {fmt(mine.ifUp)} {symbol}, if Down wins {fmt(mine.ifDown)} {symbol}
                .
              </p>
            )}
          </div>
        )}

        {/* Amount */}
        <div className="relative">
          <LocaleNumberInput
            placeholder="0"
            className="input input-bordered w-full pr-16 tabular-nums"
            value={input}
            onValueChange={setInput}
            maxDecimals={decimals}
            aria-label={`Bet amount in ${symbol}`}
          />
          <span className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-sm text-base-content/50">
            {symbol}
          </span>
        </div>
        <div className="mt-1.5 flex flex-wrap justify-between gap-x-3 gap-y-0.5 text-[11px] text-base-content/60 tabular-nums">
          <span>
            Min {fmt(settings.minBet)} · Room left: Up {roomUp === null ? "no limit" : fmt(roomUp)}, Down{" "}
            {roomDown === null ? "no limit" : fmt(roomDown)}
          </span>
          {user?.balance !== undefined && (
            <span>
              Wallet {fmt(user.balance)} {symbol}
            </span>
          )}
        </div>

        {/* What the bet pays, including its own effect on the pools */}
        {upPreview && downPreview && decimals !== undefined && (
          <div className="mt-3 text-sm" aria-live="polite">
            <PreviewRow
              side="Up"
              preview={upPreview}
              before={upMultiple}
              existingStake={mine?.up ?? 0n}
              symbol={symbol}
              decimals={decimals}
            />
            <PreviewRow
              side="Down"
              preview={downPreview}
              before={downMultiple}
              existingStake={mine?.down ?? 0n}
              symbol={symbol}
              decimals={decimals}
            />
            <p className="text-[11px] text-base-content/55 mt-1">
              Bets placed after yours until 12:00 UTC still move these. A tie or an Aave rate-curve change refunds your
              stake; a missed hourly reading never does.
            </p>
          </div>
        )}

        {/* Approve, then Bet Up / Bet Down */}
        <div className="prediction-card__actions">
          <ConnectGate className="w-full">
            {() =>
              !allowance.isAllowanceLoaded ? (
                <button className="btn w-full" disabled>
                  <span className="loading loading-spinner loading-sm" />
                  Checking allowance…
                </button>
              ) : allowance.requiresApproval ? (
                <button
                  className="btn btn-primary w-full"
                  disabled={busy || settings.paused}
                  onClick={() => allowance.approveMax().catch(() => undefined)}
                >
                  {allowance.isApproving && <span className="loading loading-spinner loading-sm" />}
                  Approve {symbol} to bet
                </button>
              ) : (
                <div className="flex gap-2">
                  <button
                    className="btn btn-success flex-1 flex-col h-auto py-3 gap-0.5"
                    disabled={!!blocker || !!upBlocker || busy}
                    onClick={() => placeBet(true)}
                  >
                    <span className="flex items-center gap-1.5 text-sm font-semibold">
                      {write.pending?.kind === "bet" && write.pending.up && (
                        <span className="loading loading-spinner loading-xs" />
                      )}
                      Bet Up <span aria-hidden="true">↑</span>
                    </span>
                    {upBlocker && <span className="text-[11px] font-normal">{upBlocker}</span>}
                  </button>
                  <button
                    className="btn btn-secondary flex-1 flex-col h-auto py-3 gap-0.5"
                    disabled={!!blocker || !!downBlocker || busy}
                    onClick={() => placeBet(false)}
                  >
                    <span className="flex items-center gap-1.5 text-sm font-semibold">
                      {write.pending?.kind === "bet" && !write.pending.up && (
                        <span className="loading loading-spinner loading-xs" />
                      )}
                      Bet Down <span aria-hidden="true">↓</span>
                    </span>
                    {downBlocker && <span className="text-[11px] font-normal">{downBlocker}</span>}
                  </button>
                </div>
              )
            }
          </ConnectGate>
          {blocker && account && <p className="mt-2 text-center text-xs text-base-content/60">{blocker}</p>}
          {!blocker && isSafe && (
            <p className="mt-2 text-center text-xs text-base-content/60">
              Execute it in your Safe before 12:00 UTC: after that the bet fails and nothing moves.
            </p>
          )}
          {notice && (
            <div role="status" className="alert alert-info mt-3 flex items-start justify-between gap-2 text-xs">
              <span>
                Your Safe hasn&apos;t executed this bet yet. If it executes after 12:00 UTC, the bet fails and nothing
                moves.
              </span>
              <button className="btn btn-ghost btn-xs" onClick={() => setNotice(null)}>
                Dismiss
              </button>
            </div>
          )}
        </div>

        <p className="mt-3 text-[11px] text-base-content/50 text-center">
          Fee {feePct} of the losing pool, only when a side wins.
          {explorer && data.address && (
            <>
              {" "}
              <a href={`${explorer}#code`} target="_blank" rel="noopener noreferrer" className="link">
                Contract {shortAddress(data.address)}
              </a>
            </>
          )}
        </p>
      </div>
    </div>
  );
};
