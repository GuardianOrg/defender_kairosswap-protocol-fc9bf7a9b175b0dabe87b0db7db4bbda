import { useQueries, useQuery } from "@tanstack/react-query";
import { Address } from "viem";
import { useAccount, useConfig, useReadContracts } from "wagmi";
import { readContracts } from "wagmi/actions";
import { betRoundsQuery } from "~~/hooks/useRateUpDownMarket";
import { RATE_UP_DOWN_ABI } from "~~/utils/rateUpDown/abi";
import { BET_ENABLED } from "~~/utils/rateUpDown/betEnabled";
import { BET_CHAIN, betMarketsOn, getBetMarketAddress } from "~~/utils/rateUpDown/markets";
import { DAY, isOpenStake } from "~~/utils/rateUpDown/math";

/** Query key prefix of the count; every bet page write invalidates it (utils/rateUpDown/write.ts). */
export const OPEN_BET_COUNT_KEY = "openBetCount";
const REFRESH_MS = 60_000;

// Static (env + deployedContracts), so the server and the client agree.
const CHAIN_ID = BET_ENABLED ? BET_CHAIN?.id : undefined;
const MARKETS = CHAIN_ID !== undefined ? betMarketsOn(CHAIN_ID) : [];
const ADDRESSES = MARKETS.map(m => getBetMarketAddress(CHAIN_ID as number, m.deploymentName) as Address);

/**
 * How many open bets the connected wallet has across the rate up/down markets (utils/rateUpDown/math.ts isOpenStake:
 * still undecided on-chain, or settled with a payout to claim), for the Portfolio button and the Portfolio Bets tab.
 *
 * Kept light enough for the header: the open round once a minute, the wallet's rounds from the same BetPlaced log
 * search the bet page uses (one cached query, searched once a day), then one multicall of getRound + stakeOf over
 * them. The open and two measuring rounds are always read, so a fresh bet counts even if the log search failed.
 * `count` is undefined while loading, on error, with no wallet, or when bets are off.
 */
export const useOpenBetCount = (): { count: number | undefined; enabled: boolean } => {
  const { address: user } = useAccount();
  const config = useConfig();
  const enabled = CHAIN_ID !== undefined && MARKETS.length > 0;

  const openQuery = useReadContracts({
    contracts: ADDRESSES.map(address => ({
      address,
      abi: RATE_UP_DOWN_ABI,
      functionName: "openRound" as const,
      chainId: CHAIN_ID,
    })),
    allowFailure: false,
    query: { enabled: enabled && !!user, refetchInterval: REFRESH_MS },
  });
  const openTs = openQuery.data?.map(Number);

  const logs = useQueries({
    queries: MARKETS.map((market, i) =>
      betRoundsQuery({
        config,
        market,
        chainId: CHAIN_ID as number,
        address: ADDRESSES[i],
        user,
        openT: openTs?.[i],
      }),
    ),
  });

  // Per market, the rounds to read: the open and measuring ones plus every round the logs found, newest first.
  const rounds = MARKETS.map((_, i) => {
    const openT = openTs?.[i];
    if (openT === undefined) return [];
    return [...new Set([openT, openT - DAY, openT - 2 * DAY, ...(logs[i]?.data ?? [])])]
      .filter(t => t <= openT)
      .sort((a, b) => b - a);
  });

  const stakesQuery = useQuery({
    queryKey: [OPEN_BET_COUNT_KEY, CHAIN_ID ?? null, user ?? null, rounds],
    queryFn: async () => {
      if (!user) throw new Error("Not ready");
      const calls = ADDRESSES.flatMap((address, i) =>
        rounds[i].flatMap(t => [
          { address, abi: RATE_UP_DOWN_ABI, functionName: "getRound", args: [BigInt(t)], chainId: CHAIN_ID },
          { address, abi: RATE_UP_DOWN_ABI, functionName: "stakeOf", args: [BigInt(t), user], chainId: CHAIN_ID },
        ]),
      );
      // A mixed list of functions: each pair is narrowed where it is read.
      const results = (await readContracts(config, {
        contracts: calls as Parameters<typeof readContracts>[1]["contracts"],
        allowFailure: false,
      })) as readonly unknown[];
      let count = 0;
      for (let k = 0; k < results.length; k += 2) {
        const round = results[k] as { outcome: number | bigint; poolUp: bigint; poolDown: bigint; fee: bigint };
        const stake = results[k + 1] as { up: bigint; down: bigint; claimed: boolean };
        if (isOpenStake(stake, { ...round, outcome: Number(round.outcome) })) count++;
      }
      return count;
    },
    enabled: enabled && !!user && rounds.every(r => r.length > 0),
    staleTime: 30_000,
    refetchInterval: REFRESH_MS,
    // While a new set of rounds loads (the log search landed, the day rolled over), keep the same wallet's count.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[2] === (user ?? null) ? previous : undefined,
  });

  return { count: stakesQuery.data, enabled };
};
