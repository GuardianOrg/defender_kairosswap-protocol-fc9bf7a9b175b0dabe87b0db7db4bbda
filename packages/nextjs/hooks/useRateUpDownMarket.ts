/**
 * Everything the bet page shows for one RateUpDown market, read straight from the contract on `chainId` (no indexer), on the
 * chain's clock (useChainNow): a browser clock that is off, or a local chain whose time was moved, doesn't matter.
 *
 * Reads are grouped by how often they can change, so nothing that is final is polled:
 *   - settings, every 15s: the open round, limits, fee, pause, token, lastHour (the latest recorded
 *     checkpoint), checkpointDue() and dueRound();
 *   - live, every 15s: the open round's pools, and the wallet's balance and stake in the open round;
 *   - closed, read once: getRound and the wallet's stake for every round whose betting has closed. A closed round
 *     changes only when it settles, so this group is polled only while one of its rounds is waiting for the keeper
 *     (pending and within poke()'s lookback): every 15s in the first hour past its settlement time, then every 5
 *     minutes. A round out of poke()'s reach settles only when claimed, and the wallet's own claims refetch;
 *   - rates: hourlyRates() of the two rounds being measured and of each listed finished round still pending, with
 *     lastHour() in the same call (the rates are judged against it). They change only when a checkpoint is recorded,
 *     so they are read again exactly when the settings' lastHour moves;
 *   - the wallet's BetPlaced logs from the market's deploy block, so "My bets" lists every round it ever bet in (an
 *     unclaimed payout is never left off the list however old it is). What was searched is remembered in this
 *     browser, so a return visit searches only the blocks since (utils/rateUpDown/betLogs.ts);
 *   - for the wallet's rounds that can settle now, a simulated claim(): exactly what claiming would pay. Read once
 *     the round has its closing checkpoint (every reading it uses is then final); before that the simulated claim
 *     records a hypothetical closing reading, so it is read again every 30s and when the real one lands.
 *
 * Components for the same market each call this hook; the queries share keys, so each read happens once.
 * Missing rates are never 0 (lessons.md): hourlyRates' hours past `known` read 0 and are not rates; known 0 means no
 * stretch of the round has closed yet.
 */
import { useCallback, useMemo } from "react";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { Address, ContractFunctionParameters, PublicClient, erc20Abi, getAbiItem, zeroAddress } from "viem";
import { Config, useAccount, useConfig, useReadContracts } from "wagmi";
import { getPublicClient, readContracts, simulateContract } from "wagmi/actions";
import { useChainNow } from "~~/hooks/useChainNow";
import { useAssetSymbols } from "~~/utils/fixRate";
import { RATE_UP_DOWN_ABI } from "~~/utils/rateUpDown/abi";
import { betLogCacheKey, betRoundsOf, browserStore } from "~~/utils/rateUpDown/betLogs";
import { BetMarket, betMarketStartBlock, getBetMarketAddress } from "~~/utils/rateUpDown/markets";
import {
  DAY,
  OUTCOME,
  RoundRates,
  canSettle,
  checkpointRecordableNow,
  inPokeLookback,
  isClosed,
  payoutIfWins,
  recentRounds,
  roundRates,
  settleAt,
  settledPayout,
} from "~~/utils/rateUpDown/math";
import { useTokenDecimals } from "~~/utils/swapMarkets";

/** Finished rounds listed under the two being measured. */
export const RESULT_ROUNDS = 3;
const REFRESH_MS = 15_000;
/** A closed round the keeper hasn't settled within this long of its settlement time is polled less often. */
const KEEPER_WAIT_MS = 60 * 60 * 1000;
const STALLED_REFRESH_MS = 5 * 60 * 1000;

const BET_PLACED = getAbiItem({ abi: RATE_UP_DOWN_ABI, name: "BetPlaced" });

export interface MarketSettings {
  /** The round open for betting (a 12:00 UTC timestamp), per the contract's clock. */
  openT: number;
  maxPerSide: bigint;
  minBet: bigint;
  feeBps: bigint;
  paused: boolean;
  token: Address;
  /** lastHour(): the hour of the latest recorded checkpoint. Round t has its closing checkpoint once it is >= t + 48h. */
  lastHour: number;
  /** checkpointDue(): this hour's checkpoint window is open, unrecorded, and the rate source reads cleanly. */
  checkpointDue: boolean;
  /** dueRound(): a round that started, is still pending and can settle now (0 = none). */
  dueRound: number;
}

/** RateUpDown.Round. */
export interface RoundView {
  poolUp: bigint;
  poolDown: bigint;
  maxPerSide: bigint;
  /** Set at settlement. */
  median1: bigint;
  median2: bigint;
  fee: bigint;
  started: boolean;
  outcome: number;
  curveChanged: boolean;
  /** Day 1 / Day 2 hours that took a gap's average (a checkpoint around them was missed), set at settlement. */
  filled1: number;
  filled2: number;
}

/** The connected wallet's stake in one round. */
export interface UserBet {
  t: number;
  up: bigint;
  down: bigint;
  claimed: boolean;
  /** undefined when the round's read failed. */
  round?: RoundView;
  /** What the stake on each side returns if that side wins, at the round's pools (final once betting closed);
   *  undefined while the round is unread. */
  ifUp?: bigint;
  ifDown?: bigint;
  /** Settled and unclaimed: what claim() pays (0 for a losing stake). undefined while pending or once claimed. */
  claimable?: bigint;
  /** Waiting to settle: what claim() would pay, simulated (it settles the round first). undefined while unknown. */
  claimPreview?: bigint;
}

type Entry = { ok: true; value: unknown } | { ok: false };
type Entries = ReadonlyMap<string, Entry>;
type Call = { key: string; contract: ContractFunctionParameters & { chainId: number } };

/** Entries that depend on the wallet; dropped from what stays on screen when the wallet changes. */
const isUserKey = (key: string) => key === "balance" || key.startsWith("stake:");

const readKeyed = async (config: Config, calls: readonly Call[]): Promise<Entries> => {
  const results = (await readContracts(config, {
    // A mixed list (two ABIs, several functions): the per-call typing can't follow it, and each result is narrowed
    // where it is read.
    contracts: calls.map(c => c.contract) as Parameters<typeof readContracts>[1]["contracts"],
    allowFailure: true,
  })) as readonly { status: "success" | "failure"; result?: unknown }[];
  return new Map(
    calls.map((c, i): [string, Entry] => [
      c.key,
      results[i]?.status === "success" ? { ok: true, value: results[i].result } : { ok: false },
    ]),
  );
};

/**
 * One group of reads as a query keyed by what it reads, so the results can be merged by key. While a new set loads
 * (the hour or the round moved on), the previous results stay on screen for the same market; a different wallet's
 * entries are dropped.
 */
const useKeyedReads = ({
  chainId,
  address,
  user,
  group,
  calls,
  poll,
}: {
  chainId: number;
  address: Address | undefined;
  user: Address | null;
  group: string;
  calls: readonly Call[];
  /** Poll every N ms, read once (false; refetch() still rereads), or decide from the latest results. */
  poll: number | false | ((data: Entries | undefined) => number | false);
}) => {
  const config = useConfig();
  return useQuery({
    queryKey: ["rateUpDown", chainId, address ?? null, user, group, calls.map(c => c.key)],
    queryFn: () => readKeyed(config, calls),
    enabled: !!address && calls.length > 0,
    staleTime: typeof poll === "number" ? 0 : Infinity,
    refetchInterval: typeof poll === "function" ? query => poll(query.state.data) : poll,
    placeholderData: (previous, previousQuery) => {
      if (!previous || !previousQuery) return undefined;
      const [, prevChain, prevAddress, prevUser] = previousQuery.queryKey;
      if (prevChain !== chainId || prevAddress !== (address ?? null)) return undefined;
      return prevUser === user ? previous : new Map([...previous].filter(([key]) => !isUserKey(key)));
    },
  });
};

type RawRound = Omit<RoundView, "outcome" | "filled1" | "filled2"> & {
  outcome: number | bigint;
  filled1: number | bigint;
  filled2: number | bigint;
};

/** Whether any claim simulation in `sims` failed (null), so it should be retried. */
const simFailed = (sims: Map<number, bigint | null> | undefined): boolean =>
  sims !== undefined && [...sims.values()].some(v => v === null);

/**
 * The rounds `user` ever bet in on one market, from its BetPlaced logs since the market's deploy block. What was
 * searched is remembered in this browser (utils/rateUpDown/betLogs.ts), and the query is keyed by the open round, so
 * it searches again once a day and only the blocks since. Shared by the bet page and the Portfolio button's count
 * (same query key, so one search serves both).
 */
export const betRoundsQuery = ({
  config,
  market,
  chainId,
  address,
  user,
  openT,
}: {
  config: Config;
  market: BetMarket;
  chainId: number;
  address: Address | undefined;
  user: Address | undefined;
  openT: number | undefined;
}) => {
  const startBlock = betMarketStartBlock(market, chainId);
  return queryOptions({
    // Searched again each day (openT): a bet always lands in the open round, which is read directly anyway.
    queryKey: ["rateUpDownBets", chainId, address ?? null, user ?? null, openT ?? null],
    queryFn: () => {
      const client = getPublicClient(config, { chainId }) as PublicClient | undefined;
      if (!client || !address || !user || startBlock === undefined) throw new Error("Not ready");
      return betRoundsOf({
        source: {
          getBlockNumber: () => client.getBlockNumber(),
          search: async (fromBlock, toBlock) => {
            const logs = await client.getLogs({
              address,
              event: BET_PLACED,
              args: { user },
              fromBlock,
              toBlock,
              strict: true,
            });
            return logs.map(log => Number(log.args.round));
          },
        },
        store: browserStore(),
        key: betLogCacheKey(chainId, address, user),
        fromBlock: startBlock,
      });
    },
    enabled: !!address && !!user && startBlock !== undefined && openT !== undefined,
    staleTime: Infinity,
    // A retry carries on from what the failed search got through (remembered per batch), never from the start.
    retry: 1,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[2] === (address ?? null) && previousQuery?.queryKey[3] === (user ?? null)
        ? previous
        : undefined,
  });
};

/** betRoundsQuery as a hook. */
export const useBetRounds = (args: Omit<Parameters<typeof betRoundsQuery>[0], "config">) => {
  const config = useConfig();
  return useQuery(betRoundsQuery({ config, ...args }));
};

export const useRateUpDownMarket = (market: BetMarket, chainId: number) => {
  const address = getBetMarketAddress(chainId, market.deploymentName);
  const { address: user } = useAccount();
  const config = useConfig();
  const now = useChainNow(chainId);

  // The zero address only stands in while `address` is unknown; every query is disabled then.
  const base = useMemo(
    () => ({ address: address ?? zeroAddress, abi: RATE_UP_DOWN_ABI, chainId }) as const,
    [address, chainId],
  );

  // ── Settings ───────────────────────────────────────────────────────
  const settingsQuery = useReadContracts({
    contracts: [
      { ...base, functionName: "openRound" },
      { ...base, functionName: "maxPerSide" },
      { ...base, functionName: "minBet" },
      { ...base, functionName: "FEE_BPS" },
      { ...base, functionName: "paused" },
      { ...base, functionName: "TOKEN" },
      { ...base, functionName: "lastHour" },
      { ...base, functionName: "checkpointDue" },
      { ...base, functionName: "dueRound" },
    ],
    allowFailure: false,
    query: { enabled: !!address, refetchInterval: REFRESH_MS },
  });

  const settings = useMemo<MarketSettings | undefined>(() => {
    const d = settingsQuery.data;
    if (!d) return undefined;
    const [openT, maxPerSide, minBet, feeBps, paused, token, lastHour, checkpointDue, dueRound] = d;
    return {
      openT: Number(openT),
      maxPerSide,
      minBet,
      feeBps,
      paused,
      token,
      lastHour: Number(lastHour),
      checkpointDue,
      dueRound: Number(dueRound),
    };
  }, [settingsQuery.data]);
  const openT = settings?.openT;
  const token = settings?.token;
  const lastHour = settings?.lastHour;
  const checkpointDue = settings?.checkpointDue;

  // ── The wallet's rounds, from its BetPlaced logs ───────────────────
  const logsQuery = useBetRounds({ market, chainId, address, user, openT });
  const betRounds = logsQuery.data;

  // ── What to read ───────────────────────────────────────────────────
  const plan = useMemo(() => {
    if (openT === undefined) return undefined;
    const round = (t: number): Call => ({
      key: `round:${t}`,
      contract: { ...base, functionName: "getRound", args: [BigInt(t)] },
    });
    const stake = (t: number): Call => ({
      key: `stake:${t}`,
      contract: { ...base, functionName: "stakeOf", args: [BigInt(t), user ?? zeroAddress] },
    });

    // The open round, the two being measured, and the finished ones listed under them.
    const shownRounds = recentRounds(openT, 3 + RESULT_ROUNDS);
    // The wallet's rounds, newest first: every one it bet in, plus the open and measuring ones (read directly, so a
    // bet shows at once and a failed log search never hides them).
    const myRounds = user
      ? [...new Set([openT, openT - DAY, openT - 2 * DAY, ...(betRounds ?? [])])]
          .filter(t => t <= openT)
          .sort((a, b) => b - a)
      : [];
    const closedRounds = [...new Set([...shownRounds, ...myRounds])].filter(t => t < openT).sort((a, b) => b - a);

    return {
      myRounds,
      live: [
        round(openT),
        ...(user ? [stake(openT)] : []),
        ...(user && token
          ? [
              {
                key: "balance",
                contract: { address: token, abi: erc20Abi, functionName: "balanceOf", args: [user], chainId },
              } as Call,
            ]
          : []),
      ],
      closed: [...closedRounds.map(round), ...myRounds.filter(t => t < openT).map(stake)],
    };
  }, [base, openT, user, token, betRounds, chainId]);

  const scope = { chainId, address, user: user ?? null };
  const liveQuery = useKeyedReads({ ...scope, group: "live", calls: plan?.live ?? [], poll: REFRESH_MS });
  const closedQuery = useKeyedReads({
    ...scope,
    group: "closed",
    calls: plan?.closed ?? [],
    // Poll only while a round in it waits for the keeper (pending and within poke()'s reach): often in the first
    // hour past its settlement time, rarely after (the keeper has stalled; a visitor's update may still come).
    poll: data => {
      if (!data || now === undefined) return false;
      let interval: number | false = false;
      for (const [key, entry] of data) {
        if (!entry.ok || !key.startsWith("round:")) continue;
        const t = Number(key.slice(6));
        const r = entry.value as RawRound;
        if (!r.started || Number(r.outcome) !== OUTCOME.Pending || !inPokeLookback(t, now)) continue;
        if ((now - settleAt(t)) * 1000 < KEEPER_WAIT_MS) return REFRESH_MS;
        interval = STALLED_REFRESH_MS;
      }
      return interval;
    },
  });
  const groups = [closedQuery, liveQuery];

  // Merged by key; fresh results win over the ones kept on screen while a new set loads.
  const entries = useMemo(
    () => {
      const merged = new Map<string, Entry>();
      for (const g of [...groups].sort((a, b) => Number(b.isPlaceholderData) - Number(a.isPlaceholderData))) {
        g.data?.forEach((entry, key) => merged.set(key, entry));
      }
      return merged;
      // The groups array is rebuilt each render; its data and placeholder flags are what matter.
    },
    groups.flatMap(g => [g.data, g.isPlaceholderData]),
  );

  const roundByT = useMemo(() => {
    const roundByT = new Map<number, RoundView>();
    for (const [key, entry] of entries) {
      if (!entry.ok || !key.startsWith("round:")) continue;
      const r = entry.value as RawRound;
      roundByT.set(Number(key.slice(6)), {
        ...r,
        outcome: Number(r.outcome),
        filled1: Number(r.filled1),
        filled2: Number(r.filled2),
      });
    }
    return roundByT;
  }, [entries]);

  // The rounds being measured, and the listed finished ones that are still pending (what settlement will decide,
  // or that a round awaits its closing reading). A comma list, so the reads move only when the set does.
  const ratesRounds = useMemo(() => {
    if (openT === undefined) return "";
    const finished = Array.from({ length: RESULT_ROUNDS }, (_, i) => openT - (3 + i) * DAY).filter(t => {
      const r = roundByT.get(t);
      return r?.started && r.outcome === OUTCOME.Pending;
    });
    return [openT - DAY, openT - 2 * DAY, ...finished].join(",");
  }, [openT, roundByT]);
  const ratesCalls = useMemo(
    (): Call[] =>
      ratesRounds === ""
        ? []
        : [
            { key: "lastHour", contract: { ...base, functionName: "lastHour" } },
            ...ratesRounds.split(",").map(t => ({
              key: `rates:${t}`,
              contract: { ...base, functionName: "hourlyRates", args: [BigInt(t)] },
            })),
          ],
    [ratesRounds, base],
  );
  // hourlyRates is a function of the recorded checkpoints, so it is read again exactly when a new one lands.
  const ratesQuery = useKeyedReads({
    chainId,
    address,
    user: null,
    group: `rates@${lastHour}`,
    calls: lastHour === undefined ? [] : ratesCalls,
    poll: false,
  });
  const { ratesByT, ratesLastHour } = useMemo(() => {
    const ratesByT = new Map<number, RoundRates>();
    const at = ratesQuery.data?.get("lastHour");
    if (!at?.ok) return { ratesByT, ratesLastHour: undefined };
    ratesQuery.data?.forEach((entry, key) => {
      if (entry.ok && key.startsWith("rates:"))
        ratesByT.set(Number(key.slice(6)), roundRates(entry.value as Parameters<typeof roundRates>[0]));
    });
    return { ratesByT, ratesLastHour: Number(at.value as bigint) };
  }, [ratesQuery.data]);

  // ── The connected wallet ───────────────────────────────────────────
  const feeBps = settings?.feeBps;
  const liveFailed = liveQuery.isError && !liveQuery.isFetching;
  const closedFailed = closedQuery.isError && !closedQuery.isFetching;
  const userBase = useMemo(() => {
    if (!user || !plan) return undefined;
    const bets: UserBet[] = [];
    let incomplete = false;
    let unread = false;
    for (const t of plan.myRounds) {
      const stakeEntry = entries.get(`stake:${t}`);
      if (!stakeEntry) {
        unread = true;
        continue;
      }
      if (!stakeEntry.ok) {
        incomplete = true;
        continue;
      }
      const s = stakeEntry.value as { up: bigint; down: bigint; claimed: boolean };
      if (s.up === 0n && s.down === 0n) continue;
      const round = roundByT.get(t);
      if (entries.get(`round:${t}`)?.ok === false) incomplete = true;
      const settled = round !== undefined && round.outcome !== OUTCOME.Pending;
      bets.push({
        t,
        up: s.up,
        down: s.down,
        claimed: s.claimed,
        round,
        ifUp: round && feeBps !== undefined ? payoutIfWins(s.up, round.poolUp, round.poolDown, feeBps) : undefined,
        ifDown: round && feeBps !== undefined ? payoutIfWins(s.down, round.poolDown, round.poolUp, feeBps) : undefined,
        claimable: settled && !s.claimed ? (settledPayout(s, round) ?? undefined) : undefined,
      });
    }
    const balanceEntry = entries.get("balance");
    // A stake not read yet is still loading, unless its read failed outright (then the list is incomplete, never
    // silently empty).
    const readFailed = liveFailed || closedFailed;
    return {
      balance: balanceEntry?.ok ? (balanceEntry.value as bigint) : undefined,
      bets,
      /** Some of the wallet's rounds couldn't be read: the list may be missing bets. */
      incomplete: incomplete || (unread && readFailed),
      /** Some of the wallet's rounds are still being read. */
      loading: unread && !readFailed,
    };
  }, [user, plan, entries, roundByT, feeBps, liveFailed, closedFailed]);

  // Rounds the wallet can claim that are waiting to settle: claim() settles them first, so simulate it to learn the
  // payout (a losing stake gets nothing, and shouldn't be offered a claim). The chain clock estimate can run a block
  // ahead of the block the simulation executes on, so wait a minute past settlement (else it reverts TooEarly). A
  // claim that records the closing reading itself must be mined inside the window, so that is not counted on in the
  // window's last minute (judged on the real clock), else a late transaction reverts AwaitingReading.
  const CLAIM_SIM_MARGIN_SEC = 60;
  const simRounds = useMemo(
    () =>
      now === undefined || !userBase || lastHour === undefined || checkpointDue === undefined
        ? []
        : userBase.bets
            .filter(
              b =>
                !b.claimed &&
                b.round?.started &&
                b.round.outcome === OUTCOME.Pending &&
                canSettle(b.t, now - CLAIM_SIM_MARGIN_SEC, lastHour, checkpointRecordableNow(now, checkpointDue)),
            )
            .map(b => b.t),
    // Recomputed when the bets change, a checkpoint lands or the minute turns (a round reaches its settlement time, the
    // window's last minute starts), not on every tick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [userBase, now === undefined ? undefined : Math.floor(now / 60), lastHour, checkpointDue],
  );
  // A round simulated before its closing checkpoint (the simulated claim recorded it) is simulated again once it has
  // the real one.
  const simKey = simRounds.map(t => [t, lastHour !== undefined && isClosed(t, lastHour)]);
  // Before its closing checkpoint a round's simulated claim records a hypothetical one, so its payout (even its
  // winner) moves with the index until the real one lands.
  const simAllClosed = simKey.every(([, closed]) => closed);
  const claimSimQuery = useQuery({
    queryKey: ["rateUpDownClaim", chainId, address ?? null, user ?? null, simKey],
    queryFn: async () => {
      if (!address || !user) throw new Error("Not ready");
      const results = await Promise.allSettled(
        simRounds.map(t =>
          simulateContract(config, {
            address,
            abi: RATE_UP_DOWN_ABI,
            functionName: "claim",
            args: [BigInt(t)],
            account: user,
            chainId,
          }),
        ),
      );
      return new Map(
        simRounds.map((t, i): [number, bigint | null] => {
          const r = results[i];
          return [t, r.status === "fulfilled" ? r.value.result : null];
        }),
      );
    },
    enabled: !!address && !!user && simRounds.length > 0,
    // Once every round has its closing checkpoint every reading it uses is final, so a simulated payout can't change
    // (refetch() still rereads). Until then, and after a failed simulation, it is simulated again every 30s.
    staleTime: query => (simFailed(query.state.data) || !simAllClosed ? 30_000 : Infinity),
    refetchInterval: query => (simFailed(query.state.data) || !simAllClosed ? 30_000 : false),
  });

  const userData = useMemo(() => {
    if (!userBase) return undefined;
    const sims = claimSimQuery.data;
    return {
      ...userBase,
      bets: userBase.bets.map(b => {
        const sim = sims?.get(b.t);
        return sim === undefined || sim === null ? b : { ...b, claimPreview: sim };
      }),
      /** Rounds waiting to settle whose claim couldn't be simulated: offer the claim anyway. */
      claimPreviewFailed: (t: number) => sims?.get(t) === null || (claimSimQuery.isError && simRounds.includes(t)),
      /** The search for the wallet's older rounds failed (open and measuring rounds still show). */
      historyError: logsQuery.isError,
      historyLoading: logsQuery.isPending && logsQuery.fetchStatus !== "idle",
    };
  }, [
    userBase,
    claimSimQuery.data,
    claimSimQuery.isError,
    simRounds,
    logsQuery.isError,
    logsQuery.isPending,
    logsQuery.fetchStatus,
  ]);

  // ── Token ──────────────────────────────────────────────────────────
  // Chain-pinned helpers (the target-network ones would read another chain's token).
  const tokenList = useMemo(() => [token], [token]);
  const symbols = useAssetSymbols(tokenList, chainId);
  const { data: decimals } = useTokenDecimals(token ?? "", chainId);
  const symbol = (token && symbols[token.toLowerCase()]) || market.symbol;

  // ── Refresh ────────────────────────────────────────────────────────
  const { refetch: refetchSettings } = settingsQuery;
  const { refetch: refetchLive } = liveQuery;
  const { refetch: refetchClosed } = closedQuery;
  const { refetch: refetchSims } = claimSimQuery;
  /** After a write: everything a bet, claim or market update can change. */
  const refetch = useCallback(() => {
    void refetchSettings();
    void refetchLive();
    void refetchClosed();
    void refetchSims();
  }, [refetchSettings, refetchLive, refetchClosed, refetchSims]);
  const { refetch: refetchLogs } = logsQuery;
  const { refetch: refetchRates } = ratesQuery;
  /** After a failed read: everything. */
  const retry = useCallback(() => {
    refetch();
    void refetchLogs();
    void refetchRates();
  }, [refetch, refetchLogs, refetchRates]);

  const shownRounds = openT !== undefined ? recentRounds(openT, 3 + RESULT_ROUNDS) : [];
  // At 12:00 UTC the open round moves on: until its first read lands, the previous one's results stay on screen
  // without it. That is loading, not a failure.
  const openRoundLoading = openT !== undefined && !entries.has(`round:${openT}`) && liveQuery.isFetching;
  const roundsError =
    [...groups, ratesQuery].some(g => g.isError && !g.data) ||
    shownRounds.some(t => entries.get(`round:${t}`)?.ok === false) ||
    [...(ratesQuery.data?.values() ?? [])].some(e => !e.ok);

  return {
    address,
    chainId,
    market,
    symbol,
    decimals: decimals as number | undefined,
    settings,
    /** The chain's clock (unix seconds); undefined until first read. */
    now,
    roundByT,
    /** hourlyRates() of the rounds being measured and of the listed finished rounds still pending. */
    ratesByT,
    /**
     * lastHour() read in the same call as ratesByT: judge those rates against this, not settings.lastHour, which is
     * read separately and can be newer (while a new rates read loads, the previous one stays on screen) or older.
     */
    ratesLastHour,
    /** Whether round `t` has had a bet and is not settled yet; undefined while unread. */
    roundPending: (t: number) => {
      const r = roundByT.get(t);
      return r === undefined ? undefined : r.started && r.outcome === OUTCOME.Pending;
    },
    user: userData,
    /** Settings, the clock or the open round not in yet (pending, not failed). False once settings failed. */
    isLoading:
      !!address &&
      !settingsQuery.isError &&
      (settingsQuery.isPending || now === undefined || liveQuery.isPending || openRoundLoading),
    error: settingsQuery.error,
    /** A round or rates read failed (show what loaded, plus a retry). */
    roundsError,
    refetch,
    retry,
  };
};

export type RateUpDownMarketData = ReturnType<typeof useRateUpDownMarket>;
