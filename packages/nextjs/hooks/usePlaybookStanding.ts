import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { getPublicClient } from "wagmi/actions";
import type { TradeResult } from "~~/app/orderbook/_components/TradeSuccess";
import { useTokenPricesUsd } from "~~/hooks/useIndexer";
import { useReferralBoard } from "~~/hooks/useReferralBoard";
import { type OptimisticSwap, useGlobalState } from "~~/services/store/store";
import { wagmiConfig } from "~~/services/web3/wagmiConfig";
import { INDEXER_URL } from "~~/utils/apiBase";
import { type CompetitionPhase, type CompetitionPricing, HORIZON_QUEST, unpricedBooks } from "~~/utils/competition";
import { competitionMarketIds } from "~~/utils/competitionData";
import { getFixedRateLoanRouter } from "~~/utils/fixedRateLoan/router";
import {
  type PlaybookScored,
  playbookWalletResults,
  rankPlaybookPoints,
  scorePlaybook,
} from "~~/utils/quests/playbookBoard";
import {
  type PlaybookReadCache,
  type PlaybookSnapshot,
  fetchPlaybookSnapshot,
  playbookWindow,
} from "~~/utils/quests/playbookData";
import { type PlaybookAward, allocatePlaybookPrizes } from "~~/utils/quests/playbookFinal";
import {
  type QuestProgress,
  type QuestTrade,
  clampedQuestDay,
  summarizeProgress,
} from "~~/utils/quests/playbookProgress";
import { DAY_SECONDS, type PlaybookQuestConfig, boostedPoints } from "~~/utils/quests/playbookQuest";
import { playbookPhase } from "~~/utils/quests/playbookSchedule";
import { taskOf } from "~~/utils/quests/playbookTrades";
import { generateReferralId } from "~~/utils/referralId";
import { indexerChainName } from "~~/utils/scaffold-eth";

/** The dashboard is visited daily and a trade should tick within a minute, so standings re-read every minute. */
const REFRESH_MS = 60_000;
/** After a trade from the dashboard, re-read sooner while the indexer catches up. */
const CATCH_UP_MS = [5_000, 15_000, 30_000, 60_000, 120_000];
/** Order book collateral (USDC) has 6 decimals; every order book screen formats fills that way (utils/rateOrderBook). */
const BOOK_DECIMALS = 6;
/** How far a fill's indexed time may sit before the moment the dashboard saw its receipt. */
const FILL_CLOCK_SLACK_SEC = 120;

export interface PlaybookStanding {
  /** Where the quest stands: "unscheduled" on a preview host before launch. */
  phase: CompetitionPhase;
  /** Quest window (unix seconds). */
  startTs: number | null;
  endTs: number | null;
  connected: boolean;
  /** The quest has dates (env). Unscheduled, the live view counts a rolling window ending today. */
  scheduled: boolean;
  /** The quest day, whether or not a wallet is connected or its progress has loaded. */
  day: number;
  /** The viewer's progress (its points before the referral boost); null while loading (or with no wallet). */
  progress: QuestProgress | null;
  /** The viewer's referral boost (1 until a friend has traded $100); null while the boosts load or can't be read. */
  boost: number | null;
  /** The viewer's referrals that have traded $100+ during the quest; null while unknown. */
  referrals: number | null;
  /** The viewer's points with the boost, as the points board ranks them; null until both are known. */
  boostedPoints: number | null;
  /** Rank on boosted points among every wallet, ties sharing a rank; null with no points or while boosts are unknown. */
  rank: number | null;
  /** Wallets with at least one quest done. */
  entrants: number;
  /** The referral boosts can't be read: points show without the boost and the points rank is unknown. */
  boostUnavailable: boolean;
  /** The viewer's P/L (USD, after fees) of every trade opened during the quest, open ones valued now; null while loading. */
  pnlUsd: number | null;
  /** Rank by P/L among the wallets in profit, ties sharing a rank; null when not in profit. */
  pnlRank: number | null;
  /** Wallets that traded during the quest. */
  pnlEntrants: number;
  /** The viewer's trades that can't be valued yet (or aren't indexed yet), counted as $0 in its P/L. */
  pnlPending: number;
  /**
   * If the quest ended now: the viewer's prizes as the final calc allocates them (`allocatePlaybookPrizes`) over every
   * wallet's current standing, so ties split and the clubs share their ceiling; before any review exclusions. Null
   * until the standings and the boosts are known; without the points prize when the boosts can't be read
   * (`boostUnavailable`), since the P/L board and the clubs don't need them.
   */
  prizesNow: PrizeNow[] | null;
  /** A read failed, or a token can't be priced: never a silently short dashboard. */
  unavailable: boolean;
  /** Re-read now and a few times after (a trade was just sent from the dashboard). */
  refresh: () => void;
  /** A daily trade filled from the dashboard: ticks today at once, before the indexer has it. */
  onDailyFilled: (t: TradeResult) => void;
}

/** One prize the viewer would win if the quest ended now. */
export type PrizeNow = Omit<PlaybookAward, "trader">;

const clientFor = (chainId: number) =>
  getPublicClient(wagmiConfig, { chainId: chainId as (typeof wagmiConfig)["chains"][number]["id"] });

/** A swap the app just opened (the store's optimistic entry) as a pending trade: it ticks its row until indexed. */
const pendingSwap = (s: OptimisticSwap, router: string | undefined, notionalUsd: number): QuestTrade | null => {
  const viaRouter = !!router && s.caller?.toLowerCase() === router.toLowerCase();
  const task = taskOf("swap", s.swapTerm, viaRouter);
  if (!task) return null;
  return {
    id: `pending-${s.id}`,
    task,
    notionalUsd,
    openedAt: s.entryTimestamp,
    daysHeld: 0,
    open: true,
    pending: true,
  };
};

/** The quest's reads and every wallet's scores, shared by the dashboard and the leaderboard. */
export interface PlaybookScores {
  /** The quest window, fixed per UTC day; null until `now` is known. */
  span: { startTs: number; endTs: number; scheduled: boolean } | null;
  /** The window has started (nothing scores before it). */
  started: boolean;
  /** Reading now: enabled, started and in a visible tab. */
  reading: boolean;
  snapshot: PlaybookSnapshot | null;
  /** Every wallet scored at `now`; null while loading. */
  scored: PlaybookScored | null;
  /** Token decimals by lowercased address (the quest prices its $1 tokens at $1). */
  decimalsByToken: ReadonlyMap<string, number>;
  /** A read failed, or a token can't be priced: never a silently short board. */
  unavailable: boolean;
  /** Re-read now. */
  reload: () => void;
}

/**
 * Every swap and Predict trade in the quest window, read from the indexer (open positions valued on-chain, at the
 * quest's last block once it has ended) with the Horizon Quest's own fetchers and position rules, so a trade made
 * anywhere on Kairos counts, and every wallet scored. Reads every minute, only while `enabled` and the tab is visible.
 */
export function usePlaybookScores(config: PlaybookQuestConfig, now: number | null, enabled: boolean): PlaybookScores {
  const chain = indexerChainName({ id: config.chainId, name: "" });
  const prices = useTokenPricesUsd(chain);
  // The token prices are read once: a failed read is retried with the standings (every refresh, "Try again", or after
  // a trade).
  const pricesRetry = useRef<(() => void) | null>(null);
  pricesRetry.current = prices.error !== null ? prices.refetch : null;
  // Read only while someone can see it: a hidden tab stops polling, and resumes (with a fresh read) when shown.
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState === "visible");
    onChange();
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);
  const [snapshot, setSnapshot] = useState<PlaybookSnapshot | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  // The window, fixed per UTC day (a rolling window would otherwise move under the reads every tick).
  const dayKey = now === null ? null : Math.floor(now / DAY_SECONDS);
  const span = useMemo(() => (dayKey === null ? null : playbookWindow(config, dayKey * DAY_SECONDS)), [config, dayKey]);

  // Nothing scores before the start: read nothing until then.
  const started = span !== null && now !== null && now >= span.startTs;
  const reading = started && enabled && visible;
  useEffect(() => {
    if (!span || !reading) return;
    const cache: PlaybookReadCache = {};
    let cancelled = false;
    let inFlight = false;
    const load = async () => {
      if (inFlight) return;
      inFlight = true;
      pricesRetry.current?.();
      try {
        const next = await fetchPlaybookSnapshot({
          config,
          indexerUrl: INDEXER_URL,
          chain,
          client: clientFor(config.chainId),
          bookClient: clientFor(config.orderBookChainId),
          window: span,
          t: Math.floor(Date.now() / 1000),
          cache,
        });
        if (cancelled) return;
        setSnapshot(next);
        setError(null);
      } catch (e) {
        // A failed refresh keeps the last standings; only a first load fails.
        if (!cancelled) setError(prev => prev ?? (e instanceof Error ? e : new Error(String(e))));
      } finally {
        inFlight = false;
      }
    };
    load();
    const id = setInterval(load, REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [span, reading, chain, config, reloadKey]);

  const reload = useCallback(() => {
    pricesRetry.current?.();
    setReloadKey(r => r + 1);
  }, []);

  // Competition tokens are priced at exactly $1 (the Horizon Quest's `parTokens`, as its final calc does); any other
  // token is unpriced and marks the board unavailable rather than scoring it at a guess.
  const pricing: CompetitionPricing = useMemo(
    () => ({
      decimals: token => (HORIZON_QUEST.parTokens.has(token) ? prices.decimalsByToken.get(token) : undefined),
      usdPrice: () => 1,
    }),
    [prices.decimalsByToken],
  );

  const scored = useMemo(
    () =>
      !span || !snapshot || prices.isLoading || now === null
        ? null
        : scorePlaybook(config, snapshot, pricing, span, now),
    [span, snapshot, prices.isLoading, pricing, now, config],
  );

  const unpriced =
    (snapshot?.swaps.some(
      s => !HORIZON_QUEST.parTokens.has(s.token) || prices.decimalsByToken.get(s.token) === undefined,
    ) ??
      false) ||
    (snapshot !== null && unpricedBooks(HORIZON_QUEST, snapshot.orderBooks.books).length > 0);
  const unavailable = (error !== null && snapshot === null) || prices.error !== null || (!prices.isLoading && unpriced);
  return {
    span,
    started,
    reading,
    snapshot,
    scored,
    decimalsByToken: prices.decimalsByToken,
    unavailable,
    reload,
  };
}

/**
 * The viewer's Playbook Quest standing: `usePlaybookScores` for a connected wallet, ranked on points with each
 * wallet's referral boost (the server's boosts, matched by referral code) and on P/L.
 */
export function usePlaybookStanding(config: PlaybookQuestConfig, now: number | null): PlaybookStanding {
  const { address, isConnected } = useAccount();
  const chain = indexerChainName({ id: config.chainId, name: "" });
  // Every wallet's trades are read to rank the viewer: only for a connected wallet (a visitor with no wallet sees
  // "Connect a wallet", which needs none of it).
  const { span, started, reading, snapshot, scored, decimalsByToken, unavailable, reload } = usePlaybookScores(
    config,
    now,
    !!address,
  );
  const dayKey = now === null ? null : Math.floor(now / DAY_SECONDS);
  // Today's fill from the dashboard, for the wallet that made it, until the indexer has it.
  const [pendingFill, setPendingFill] = useState<{ wallet: string; at: number; notionalUsd: number } | null>(null);
  const optimisticSwaps = useGlobalState(s => s.optimisticSwaps);
  const referralBoard = useReferralBoard(reading);

  // Re-read now and a few times after a trade from the dashboard, until the indexer has it.
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  const refresh = useCallback(() => {
    timers.current.forEach(clearTimeout);
    reload();
    timers.current = CATCH_UP_MS.map(ms => setTimeout(reload, ms));
  }, [reload]);
  const onDailyFilled = useCallback(
    (t: TradeResult) => {
      // Only an opening fill on the quest's books ticks the day; a close (an offset) or a resting order doesn't.
      if (address && t.chainId === config.orderBookChainId && !t.offset && t.filled > 0n)
        setPendingFill({
          wallet: address.toLowerCase(),
          at: Math.floor(Date.now() / 1000),
          notionalUsd: Number(t.filled) / 10 ** BOOK_DECIMALS,
        });
      refresh();
    },
    [address, config.orderBookChainId, refresh],
  );

  // Each referrer's boost by code; null until the boosts are read.
  const boosts = useMemo(
    () => (referralBoard.data ? new Map(referralBoard.data.referrers.map(r => [r.code, r])) : null),
    [referralBoard.data],
  );
  // The points board ranks every wallet's points with its own boost, as the final calc does.
  const pointsBoard = useMemo(
    () =>
      scored && boosts
        ? rankPlaybookPoints(scored, trader => boosts.get(generateReferralId(trader))?.boost ?? 1)
        : null,
    [scored, boosts],
  );

  const me = address?.toLowerCase();
  const mine = scored && me ? scored.board.find(r => r.trader === me) : undefined;
  let progress: QuestProgress | null = null;
  let unindexed = 0;
  if (scored && span && me) {
    const indexed = mine?.trades ?? [];
    // Trades mined from this browser that the indexer hasn't returned yet tick their rows at once, scoring nothing:
    // swaps from the store's optimistic entries (every swap path adds one), and today's Predict fill.
    const quest = new Set(competitionMarketIds(config.chainId).map(id => id.toLowerCase()));
    const indexedIds = new Set(snapshot?.swaps.map(s => s.swapId.toLowerCase()) ?? []);
    const marketDecimals = new Map(snapshot?.swaps.map(s => [s.marketId, decimalsByToken.get(s.token)]) ?? []);
    const parDecimals = [
      ...new Set([...HORIZON_QUEST.parTokens].map(t => decimalsByToken.get(t)).filter(d => d !== undefined)),
    ];
    const router = getFixedRateLoanRouter(config.chainId);
    const pending = optimisticSwaps
      .filter(
        s =>
          s.chain === chain &&
          s.buyer?.toLowerCase() === me &&
          quest.has(s.marketId.toLowerCase()) &&
          s.entryTimestamp >= span.startTs &&
          s.entryTimestamp < span.endTs &&
          !indexedIds.has(s.swapId.toLowerCase()),
      )
      .flatMap(s => {
        // The quest's markets settle in $1 stablecoins; read the decimals from the market's swaps, else the one
        // value the $1 tokens share. Unknown: leave it to the indexer rather than tick on a guess.
        const decimals =
          marketDecimals.get(s.marketId.toLowerCase()) ?? (parDecimals.length === 1 ? parDecimals[0] : undefined);
        if (decimals === undefined) return [];
        const trade = pendingSwap(s, router, Number(s.notionalAmount) / 10 ** decimals);
        return trade ? [trade] : [];
      });
    // Once the indexer has a daily trade for this wallet from around the fill, its verdict (size, close) wins.
    const fillIndexed =
      !!pendingFill &&
      indexed.some(t => t.task === config.streak.taskId && t.openedAt >= pendingFill.at - FILL_CLOCK_SLACK_SEC);
    // Inside the quest window only, as the optimistic swaps above: a fill after the end ticks nothing.
    if (
      pendingFill &&
      pendingFill.wallet === me &&
      !fillIndexed &&
      Math.floor(pendingFill.at / DAY_SECONDS) === dayKey &&
      pendingFill.at >= span.startTs &&
      pendingFill.at < span.endTs
    )
      pending.push({
        id: "pending-daily",
        task: config.streak.taskId,
        notionalUsd: pendingFill.notionalUsd,
        openedAt: pendingFill.at,
        daysHeld: 0,
        open: true,
        pending: true,
      });
    unindexed = pending.length;
    progress =
      pending.length > 0
        ? summarizeProgress(config, [...indexed, ...pending], { startTs: span.startTs, now: scored.t })
        : (mine?.progress ?? summarizeProgress(config, [], { startTs: span.startTs, now: scored.t }));
  }
  const myBoost = boosts && me ? (boosts.get(generateReferralId(me)) ?? null) : null;
  const boost = boosts && me ? (myBoost?.boost ?? 1) : null;
  const myPnl = scored && me ? scored.pnl.get(me) : undefined;
  const myPnlStanding = scored && me ? scored.pnlBoard.find(s => s.trader === me) : undefined;
  const boostUnavailable = started && referralBoard.isError && !referralBoard.data;
  // Every wallet as the final calc reads it at the end (boosted points from the points board), the viewer with this
  // browser's not-yet-indexed ticks. Without the boosts, every wallet's points are 0: no points prize, the rest as is.
  let prizesNow: PrizeNow[] | null = null;
  if (scored && me && progress && ((pointsBoard && boost !== null) || boostUnavailable)) {
    const wallets = playbookWalletResults(scored, pointsBoard);
    wallets.set(me, {
      points: boost === null ? 0 : boostedPoints(progress.points, boost),
      pnlUsd: myPnl?.pnlUsd ?? 0,
      ticked: progress.ticked,
      streak: progress.streak,
    });
    prizesNow = allocatePlaybookPrizes(config, { wallets })
      .awards.filter(a => a.trader === me)
      .map(({ category, rank, usd }) => ({ category, rank, usd }));
  }
  // Scored without some trades (a token that couldn't be priced is left out), so show no progress, ranks or prizes
  // rather than wrong ones: the page says it couldn't load and offers Try again.
  if (unavailable) {
    progress = null;
    prizesNow = null;
  }
  return {
    phase: span?.scheduled && now !== null ? playbookPhase(now) : "unscheduled",
    startTs: span?.startTs ?? null,
    endTs: span?.endTs ?? null,
    connected: isConnected,
    scheduled: span?.scheduled ?? false,
    day: span && now !== null ? clampedQuestDay(config, span.startTs, now) : 1,
    progress,
    boost,
    referrals: boosts && me ? (myBoost?.friends ?? 0) : null,
    boostedPoints: progress && boost !== null ? boostedPoints(progress.points, boost) : null,
    rank: me && !unavailable ? (pointsBoard?.find(s => s.trader === me)?.rank ?? null) : null,
    entrants: scored?.board.length ?? 0,
    boostUnavailable,
    pnlUsd: scored && me && !unavailable ? (myPnl?.pnlUsd ?? 0) : null,
    pnlRank: !unavailable && myPnlStanding && myPnlStanding.value > 0 ? myPnlStanding.rank : null,
    pnlEntrants: scored?.pnl.size ?? 0,
    pnlPending: (myPnl?.pending ?? 0) + unindexed,
    prizesNow,
    unavailable,
    refresh,
    onDailyFilled,
  };
}
