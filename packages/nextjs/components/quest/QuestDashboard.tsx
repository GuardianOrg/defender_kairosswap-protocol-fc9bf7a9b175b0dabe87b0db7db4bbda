"use client";

import { useState } from "react";
import { BestLoanCard, LOAN_SEE_ALL_HREF } from "./BestLoanCard";
import { BestSwapCard, swapSeeAllHref } from "./BestSwapCard";
import { QuestChainGate } from "./QuestChainGate";
import { QuestLoanSheet } from "./QuestLoanSheet";
import { PREDICT_SEE_ALL_HREF, QuestPredictCard } from "./QuestPredictCard";
import { ReferralCard, formatBoost } from "./QuestReferrals";
import { QuestSwapSheet, type SwapPreset } from "./QuestSwapSheet";
import {
  DayBoxes,
  Group,
  QuestItem,
  Row,
  SectionTitle,
  TINT_TEXT,
  plural,
  pointsFormat,
  secondsUntilUtc,
  shortPoints,
  usdFormat,
  useNow,
} from "./questUi";
import { useAccount } from "wagmi";
import { ConnectGate } from "~~/components/ConnectGate";
import { QuestPrizeBanner, QuestPrizeModal } from "~~/components/QuestPrizeModal";
import type { BorrowFixedPreset } from "~~/components/fixedRateLoan/BorrowFixedFlow";
import { type PlaybookStanding, type PrizeNow, usePlaybookStanding } from "~~/hooks/usePlaybookStanding";
import { useQuestPrizePrompt } from "~~/hooks/useQuestPrizes";
import { formatCountdown } from "~~/utils/competition";
import { PLAYBOOK_QUEST_PRIZES } from "~~/utils/questPrizes";
import type { DayMark, TaskProgress } from "~~/utils/quests/playbookProgress";
import {
  PLAYBOOK_QUEST,
  type PlaybookQuestConfig,
  type QuestTask,
  type RankedPrize,
  boostWord,
  clubFullPayouts,
  paidPlaces,
  pnlPotUsd,
  pointsPotUsd,
  questsSentence,
  totalPotUsd,
} from "~~/utils/quests/playbookQuest";

const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
/** "six", for the counts the copy spells out. */
const countWord = (n: number) => WORDS[n] ?? pointsFormat.format(n);

const ordinal = (n: number) =>
  `${n}${n % 10 === 1 && n % 100 !== 11 ? "st" : n % 10 === 2 && n % 100 !== 12 ? "nd" : n % 10 === 3 && n % 100 !== 13 ? "rd" : "th"}`;

/** "Nov 9, 6:00 PM" in the viewer's own time, as the announcement shows it (the quest's days are UTC days). */
const utcDate = (ts: number) =>
  new Date(ts * 1000).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** A ranked table's prizes in order: "$150, $100, $50". */
const amountsLine = (bands: readonly RankedPrize[]) =>
  bands.flatMap(r => Array<string>(r.places[1] - r.places[0] + 1).fill(usdFormat.format(r.usdEach))).join(", ");

// Half a phone's width holds seven mono digits at the summary's size; bigger totals go compact (1.2M).
const compactPoints = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const summaryPoints = (n: number) => (n > 999_999 ? compactPoints.format(n) : pointsFormat.format(n));

const signedUsd = (digits: number) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    signDisplay: "exceptZero",
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
const pnlCents = signedUsd(2);
const pnlDollars = signedUsd(0);
const pnlCompact = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  signDisplay: "exceptZero",
  notation: "compact",
  maximumFractionDigits: 1,
});
/** P/L, signed: "$0", "+$4.20", "-$212", "+$1.2M". */
const formatPnl = (usd: number) => {
  const abs = Math.abs(usd);
  return (abs > 0 && abs < 10 ? pnlCents : abs < 100_000 ? pnlDollars : pnlCompact).format(usd);
};

/** "less than a day", "1 day", "4 days": whole days held so far. */
const heldFor = (days: number) => (days < 1 ? "less than a day" : plural(Math.floor(days), "day"));

/** Where each quest's "See all" goes: the full page its card is the first of (each card exports its own). */
const seeAllHref = (task: QuestTask): string =>
  task.id === "daily"
    ? PREDICT_SEE_ALL_HREF
    : task.id === "loan"
      ? LOAN_SEE_ALL_HREF
      : swapSeeAllHref(task.termDays ?? 0);

/**
 * Each quest's one line on what to do and its button, and once done, that more earns more (every trade scores its
 * dollars × days held, so another trade, or a bigger one, adds points) and the button for another.
 */
const questCopy = (task: QuestTask): { what: string; action: string; more: string; again: string } => {
  switch (task.id) {
    case "daily":
      return {
        what: "Bet Up or Down on today's rate. Make one every day.",
        action: "Make today's prediction",
        more: "More predictions, or bigger ones, earn more points.",
        again: "Make another prediction",
      };
    case "loan":
      return {
        what: "Borrow USDC or USDT on Aave at one fixed rate, within a protected range.",
        action: "Get a fixed-rate loan",
        more: "Done. Another loan, or a bigger one, earns more points.",
        again: "Get another loan",
      };
    default:
      return {
        what: `Bet Up or Down on a lending rate for ${task.termDays} days, and hold it as long as you can.`,
        action: `Open a ${task.termDays}-day swap`,
        more: `Done. Every extra ${task.termDays}-day swap earns more points, and bigger ones earn more.`,
        again: `Add a ${task.termDays}-day swap`,
      };
  }
};

/** The line under the title: where the quest stands, and the pot. */
const headline = (config: PlaybookQuestConfig, standing: PlaybookStanding, now: number): string => {
  const pot = `${usdFormat.format(totalPotUsd(config))} in prizes`;
  if (standing.phase === "upcoming" && standing.startTs !== null)
    return `Starts ${utcDate(standing.startTs)} · in ${formatCountdown(standing.startTs - now)} · ${pot}`;
  if (standing.phase === "ended" && standing.endTs !== null)
    return `Ended ${utcDate(standing.endTs)} · ${pot} · results after review`;
  if (standing.phase === "unscheduled") return `Not scheduled yet · ${pot}`;
  const daysLeft = config.durationDays - standing.day;
  return [
    `Day ${standing.day} of ${config.durationDays}`,
    pot,
    daysLeft > 0 ? `${plural(daysLeft, "day")} left` : "Last day",
  ].join(" · ");
};

/** Three lines: what to do, how points work, how to win. */
const HowItWorks = ({ config }: { config: PlaybookQuestConfig }) => {
  const quests = countWord(config.tasks.length);
  const lines: React.ReactNode[] = [
    <>
      <b>Do the {quests} quests.</b> {questsSentence(config)} Trades anywhere on Kairos count.
    </>,
    <>
      <b>Earn 1 point for every $1 you hold in these trades, each day.</b> When a friend you invite trades{" "}
      {usdFormat.format(config.referrals.minFriendVolumeUsd)}, your points are {boostWord(config.referrals.boost)}.
    </>,
    <>
      <b>Win</b> with the most points, the best P/L, all {quests} quests, or a prediction every day.
    </>,
  ];
  return (
    <section aria-labelledby="quest-how">
      <SectionTitle id="quest-how">How it works</SectionTitle>
      <ol className="card m-0 flex list-none flex-col gap-5 p-5 sm:p-6">
        {lines.map((line, i) => (
          <li key={i} className="flex gap-3.5 text-[15px] leading-relaxed text-base-content/70">
            <span
              className={`mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[12px] font-semibold ${TINT_TEXT}`}
              aria-hidden="true"
            >
              {i + 1}
            </span>
            <span className="[&_b]:font-semibold [&_b]:text-base-content">{line}</span>
          </li>
        ))}
      </ol>
    </section>
  );
};

/** A headline figure: a small label, a big mono number, and its rank under it. */
const BigMetric = ({ label, value, foot }: { label: string; value: React.ReactNode; foot: React.ReactNode }) => (
  <div className="min-w-0 px-4 py-5 sm:px-6">
    <p className="m-0 text-[13px] text-base-content/60">{label}</p>
    <p className="metric-value m-0 mt-2 truncate text-[30px] leading-none sm:text-[36px]">{value}</p>
    <div className="m-0 mt-2 text-[13px] leading-snug text-base-content/60">{foot}</div>
  </div>
);

/** A secondary figure: a mono number over a small label. */
const SmallMetric = ({ value, label }: { value: React.ReactNode; label: string }) => (
  <div className="min-w-0 px-2 py-4 text-center">
    <p className="metric-value m-0 truncate text-[19px] leading-none">{value}</p>
    <p className="m-0 mt-1.5 text-[12px] text-base-content/60">{label}</p>
  </div>
);

/**
 * What the wallet would win now, as the headline (not final: everyone's trading moves it until the quest ends), then
 * points and P/L with their ranks, then the streak, quests done and the boost.
 */
const Progress = ({
  config,
  standing,
  boost,
}: {
  config: PlaybookQuestConfig;
  standing: PlaybookStanding;
  boost: number | null;
}) => {
  const p = standing.progress;
  if (standing.phase === "upcoming" && standing.startTs !== null)
    return (
      <div className="card gap-1 p-6 text-center">
        <p className="m-0 text-[17px] font-medium">Trades opened from {utcDate(standing.startTs)} count</p>
        <p className="m-0 text-[15px] text-base-content/60">Share your invite link now, so your friends join first.</p>
      </div>
    );
  if (!standing.connected)
    return (
      <div className="card items-center gap-4 p-6 text-center">
        <p className="m-0 text-[17px] text-base-content/70">Connect a wallet to see your points, P/L and quests.</p>
        <ConnectGate className="btn btn-primary h-[50px] min-h-[50px] w-full max-w-xs rounded-full! text-[17px]">
          {() => null}
        </ConnectGate>
      </div>
    );
  if (standing.unavailable)
    return (
      <div className="card items-center gap-4 p-6 text-center">
        <p className="m-0 text-[17px] text-base-content/70">Couldn&apos;t load your progress right now.</p>
        <button
          type="button"
          className="btn btn-primary h-[50px] min-h-[50px] w-full max-w-xs rounded-full! text-[17px]"
          onClick={standing.refresh}
        >
          Try again
        </button>
      </div>
    );

  const points = standing.boostedPoints ?? p?.points ?? null;
  const pointsFoot = !p
    ? "–"
    : standing.rank !== null
      ? `#${pointsFormat.format(standing.rank)} of ${pointsFormat.format(standing.entrants)}`
      : p.points === 0
        ? "No points yet"
        : standing.boostUnavailable
          ? "Rank unavailable right now"
          : "Rank updating";
  const pnlFoot =
    standing.pnlUsd === null
      ? "–"
      : standing.pnlRank !== null
        ? `#${pointsFormat.format(standing.pnlRank)} of ${pointsFormat.format(standing.pnlEntrants)}`
        : "Ranked once in profit";
  const prizesNow = standing.prizesNow;
  const prizesNowUsd = prizesNow?.reduce((sum, w) => sum + w.usd, 0) ?? null;
  // What each prize is for, then that it isn't final. Without the boosts the points board can't be ranked: say so
  // rather than leave the points prize out silently.
  const prizesNowFoot = [
    ...(prizesNow?.map(w => `${prizeName(config, w)} ${usdFormat.format(w.usd)}`) ?? []),
    ...(standing.boostUnavailable ? ["Points rank unavailable right now"] : []),
    standing.phase === "ended" ? "Final after review" : "Not final: it changes until the quest ends",
  ].join(" · ");
  return (
    <div className="card p-0" aria-busy={!p}>
      <div className="border-b border-base-content/10 px-4 py-6 text-center sm:px-6">
        <p className="m-0 text-[13px] text-base-content/60">
          {standing.phase === "ended" ? "Your prize, before review" : "You'd win if it ended now"}
        </p>
        <p className={`metric-value m-0 mt-2 text-[44px] leading-none sm:text-[52px] ${TINT_TEXT}`}>
          {prizesNowUsd === null ? "–" : usdFormat.format(prizesNowUsd)}
        </p>
        <p className="m-0 mt-2 text-[13px] leading-snug text-base-content/60">{prizesNowFoot}</p>
      </div>
      <div className="grid grid-cols-2 divide-x divide-base-content/10">
        <BigMetric
          // The rows show points before the boost; say so when the headline includes it.
          label={standing.boostedPoints !== null && (boost ?? 1) > 1 ? "Points, with boost" : "Points"}
          value={points === null ? "–" : summaryPoints(points)}
          foot={pointsFoot}
        />
        <BigMetric
          label="P/L"
          value={standing.pnlUsd === null ? "–" : formatPnl(standing.pnlUsd)}
          foot={
            <>
              {pnlFoot}
              {standing.pnlPending > 0 && (
                <span className="block">{plural(standing.pnlPending, "trade")} not valued yet</span>
              )}
            </>
          }
        />
      </div>
      <div className="grid grid-cols-3 divide-x divide-base-content/10 border-t border-base-content/10">
        <SmallMetric value={p ? pointsFormat.format(p.streak) : "–"} label="Day streak" />
        <SmallMetric value={p ? `${p.ticked} of ${config.tasks.length}` : "–"} label="Quests done" />
        <SmallMetric value={boost === null ? "–" : formatBoost(boost)} label="Friends boost" />
      </div>
    </div>
  );
};

/** A quest's points on the right once it has some; "Done" for one that ticks before it scores (a trade not indexed yet). */
const questScore = (progress: TaskProgress | undefined): string | undefined => {
  if (!progress || progress.count === 0) return undefined;
  return progress.points > 0 ? `${shortPoints(progress.points)} pts` : "Done";
};

/** Where a quest stands, in a few words: the daily countdown and streak, or how long its trade has been held. */
const questStatus = (
  config: PlaybookQuestConfig,
  task: QuestTask,
  standing: PlaybookStanding,
  now: number | null,
): string | undefined => {
  const p = standing.progress;
  // Only trades opened during the quest count: one opened before the start never will.
  if (standing.phase === "upcoming" && standing.startTs !== null)
    return `Trades opened from ${utcDate(standing.startTs)} count`;
  if (standing.phase === "ended") return "The quest has ended";
  if (task.id === config.streak.taskId) {
    const streak = p && p.streak > 0 ? `${plural(p.streak, "day")} in a row` : undefined;
    if (p?.doneToday) return ["Done today", streak].filter(Boolean).join(" · ");
    if (now === null) return streak;
    const untilClose = secondsUntilUtc(now, config.streak.closesUtc.hour, config.streak.closesUtc.minute);
    if (untilClose <= 0)
      // The last day's series closing is the quest's last chance: there is no "again".
      return standing.day >= config.durationDays
        ? "Closed for today, the quest's last day"
        : `Closed for today · opens again in ${formatCountdown(secondsUntilUtc(now, 24, 0))}`;
    // The countdown first: it's the part to act on, and the line may wrap on a phone.
    return [`Closes in ${formatCountdown(untilClose)}`, streak].filter(Boolean).join(" · ");
  }
  const progress = p?.byTask[task.id];
  // Nothing to say before the first trade: the empty ring already says it.
  if (!progress || progress.count === 0) return undefined;
  return progress.holding ? `Open for ${heldFor(progress.daysHeld)}` : `Held ${heldFor(progress.daysHeld)}`;
};

/** A prize pool, in the quiet mono of a value column. */
const PrizeValue = ({ usd }: { usd: number }) => (
  <span className="shrink-0 font-mono text-[15px] text-base-content/70">{usdFormat.format(usd)}</span>
);

/** "3rd on points $75 · All five quests $25": what each prize the wallet would win now is for. */
const prizeName = (config: PlaybookQuestConfig, w: PrizeNow): string =>
  w.category === "points"
    ? `${ordinal(w.rank ?? 0)} on points`
    : w.category === "pnl"
      ? `${ordinal(w.rank ?? 0)} on P/L`
      : w.category === "playbook-club"
        ? `All ${countWord(config.tasks.length)} quests`
        : "A prediction every day";

/**
 * The Playbook Quest dashboard: the title line, how it works in three lines, your progress, the invite (Boost your
 * points), the five quests and the prizes. Each quest opens its best trade right now on the page (today's best-spread Predict book, the
 * best-APR swap at its term, the lowest fixed rate), whose own button sends the transaction, with
 * "See all" to the full page. Progress is read from the indexer for the connected wallet, so trades made anywhere on
 * Kairos count. There is no mock data: the page shows only what the indexer and the referral route return.
 */
export const QuestDashboard = () => {
  const config = PLAYBOOK_QUEST;
  const now = useNow();
  const standing = usePlaybookStanding(config, now);
  const p = standing.progress;

  const { address } = useAccount();

  // After the payout: the wallet's prizes from this quest's QuestPrizes deployment (quiet until it is published).
  const questPrize = useQuestPrizePrompt(address, PLAYBOOK_QUEST_PRIZES);

  // One sheet open at a time; each keeps its last preset while it slides out.
  const [sheet, setSheet] = useState<"loan" | "swap" | null>(null);
  const [loanPreset, setLoanPreset] = useState<BorrowFixedPreset>();
  const [swap, setSwap] = useState<{ termDays: number; preset?: SwapPreset }>();
  const closeSheet = () => setSheet(null);
  const openLoan = (initial?: BorrowFixedPreset) => {
    setLoanPreset(initial);
    setSheet("loan");
  };
  const openSwap = (termDays: number, preset: SwapPreset) => {
    setSwap({ termDays, preset });
    setSheet("swap");
  };

  // Before the start nobody's friends have traded yet: no boost, rather than a dash.
  const upcoming = standing.phase === "upcoming";
  const boost = upcoming ? 1 : standing.boost;

  const { referrals } = config;
  const { clubs } = config.prizes;
  const quests = countWord(config.tasks.length);
  // Trades before the start or after the end don't count: no quest's button leads then.
  const questsOpen = standing.phase !== "upcoming" && standing.phase !== "ended";
  // The daily quest's boxes: the wallet's own days once its progress is read; before that (no wallet, loading, not
  // started) every box is empty, with today outlined while the quest runs.
  const dayMarks: DayMark[] =
    p?.days ??
    Array.from({ length: config.durationDays }, (_, i) =>
      questsOpen && i + 1 === standing.day ? "today" : "upcoming",
    );

  /** A quest's trade: the best one right now. Every Ethereum card asks to put the app on Ethereum first. */
  const trade = (task: QuestTask) => {
    if (task.id === "daily")
      // Room for the card's "New" sticker, which sits above its corner.
      return (
        <div className="pt-3">
          <QuestPredictCard onFilled={standing.onDailyFilled} />
        </div>
      );
    return (
      <QuestChainGate chainId={config.chainId} compact>
        {task.id === "loan" ? (
          <BestLoanCard onBorrow={openLoan} />
        ) : (
          <BestSwapCard termDays={task.termDays!} onTrade={preset => openSwap(task.termDays!, preset)} />
        )}
      </QuestChainGate>
    );
  };

  return (
    // Clipped sideways: the Predict card's "New" sticker sits past its corner, which would widen a phone's page.
    <div className="mx-auto w-full max-w-2xl overflow-x-clip px-4 pb-24 pt-4 lg:pt-12">
      <header>
        <h1 className="m-0 text-[40px] leading-[1.05] lg:text-[56px]">{config.name}</h1>
        <p className="m-0 mt-2 min-h-[1.5em] text-[17px] text-base-content/60">
          {now !== null && headline(config, standing, now)}
        </p>
      </header>

      {questPrize.claimable && questPrize.prize && (
        <div className="mt-6">
          <QuestPrizeBanner prize={questPrize.prize} onClaim={() => questPrize.setOpen(true)} />
        </div>
      )}

      <HowItWorks config={config} />

      <section aria-labelledby="quest-progress">
        <SectionTitle id="quest-progress">Your progress</SectionTitle>
        <Progress config={config} standing={standing} boost={boost} />
      </section>

      <section aria-labelledby="quest-invite">
        <SectionTitle
          id="quest-invite"
          subtitle={`When a friend who joins with your link trades ${usdFormat.format(referrals.minFriendVolumeUsd)} this quest, your points are ${boostWord(referrals.boost)}. One boost, however many friends.`}
        >
          Boost your points
        </SectionTitle>
        <ReferralCard
          referrals={upcoming ? 0 : standing.referrals}
          boost={boost}
          minFriendVolumeUsd={referrals.minFriendVolumeUsd}
          error={standing.boostUnavailable}
        />
      </section>

      <section aria-labelledby="quest-list">
        <SectionTitle id="quest-list" subtitle="Any trade on Kairos counts, wherever you make it.">
          The {quests} quests
        </SectionTitle>
        <div className="flex flex-col gap-3">
          {config.tasks.map((task, i) => {
            const { what, action, more, again } = questCopy(task);
            // Checked once any trade counts, as "Quests done" does; the daily button leads until today's is in.
            const done = (p?.byTask[task.id].count ?? 0) > 0;
            const daily = task.id === config.streak.taskId;
            // Today's series stops trading at closesUtc (23:45 UTC): until the next opens, the daily button doesn't lead.
            const dailyClosed =
              daily &&
              now !== null &&
              secondsUntilUtc(now, config.streak.closesUtc.hour, config.streak.closesUtc.minute) <= 0;
            const active = questsOpen && (daily ? !p?.doneToday && !dailyClosed : !done);
            // Done (the daily: done today) and still running: say that more earns more, and offer another.
            const moreToGain = questsOpen && (daily ? !!p?.doneToday : done);
            return (
              <QuestItem
                key={task.id}
                id={`quest-${task.id}`}
                step={i + 1}
                title={task.title}
                done={done}
                active={active}
                score={questScore(p?.byTask[task.id])}
                what={what}
                status={questStatus(config, task, standing, now)}
                more={moreToGain ? more : undefined}
                closed={!questsOpen}
                action={moreToGain ? again : action}
                seeAllHref={seeAllHref(task)}
                footer={daily ? <DayBoxes days={dayMarks} /> : undefined}
              >
                {trade(task)}
              </QuestItem>
            );
          })}
        </div>
      </section>

      <section aria-labelledby="quest-prizes">
        <SectionTitle id="quest-prizes" subtitle={`Paid in ${config.prizes.paidIn}. People who tie share equally.`}>
          Prizes
        </SectionTitle>
        {/* Each row's value is its pool, so the column adds up to the whole pot. */}
        <Group labelledBy="quest-prizes">
          <Row
            title={`Top ${paidPlaces(config.prizes.points)} on points`}
            subtitle={`${amountsLine(config.prizes.points)}. Boost included`}
            trailing={<PrizeValue usd={pointsPotUsd(config)} />}
          />
          <Row
            title={`Top ${paidPlaces(config.prizes.pnl)} by P/L`}
            subtitle={`${amountsLine(config.prizes.pnl)}. Profit after fees, on trades you open during the quest`}
            trailing={<PrizeValue usd={pnlPotUsd(config)} />}
          />
          <Row
            title={`All ${quests} quests done`}
            subtitle={`${usdFormat.format(clubs.playbook.usdEach)} each. More than ${clubFullPayouts(clubs.playbook)} people share ${usdFormat.format(clubs.playbook.ceilingUsd)}`}
            trailing={<PrizeValue usd={clubs.playbook.ceilingUsd} />}
          />
          <Row
            title="A 24h prediction every day"
            subtitle={`All ${clubs.streak.minStreakDays} days, ${usdFormat.format(clubs.streak.usdEach)} each. More than ${clubFullPayouts(clubs.streak)} people share ${usdFormat.format(clubs.streak.ceilingUsd)}`}
            trailing={<PrizeValue usd={clubs.streak.ceilingUsd} />}
          />
        </Group>
      </section>

      {address && questPrize.prize && (
        <QuestPrizeModal
          key={address}
          isOpen={questPrize.open}
          onClose={questPrize.close}
          account={address}
          prize={questPrize.prize}
        />
      )}
      <QuestLoanSheet open={sheet === "loan"} initial={loanPreset} onClose={closeSheet} onOpened={standing.refresh} />
      {swap && (
        <QuestSwapSheet
          open={sheet === "swap"}
          onClose={closeSheet}
          termDays={swap.termDays}
          preset={swap.preset}
          onBought={standing.refresh}
        />
      )}
    </div>
  );
};
