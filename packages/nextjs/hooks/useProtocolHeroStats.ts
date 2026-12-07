import { useEffect, useMemo, useState } from "react";
import { useTargetNetwork } from "./scaffold-eth";
import { useMarketSetMetrics, useProtocolVolume, useTokenPrices } from "./useIndexer";
import { erc20Abi, formatUnits } from "viem";
import { usePublicClient } from "wagmi";
import deployedContracts from "~~/contracts/deployedContracts";
import { STATS_MARKET_IDS_BY_INDEXER_CHAIN, useStatsMarketSet } from "~~/utils/marketWhitelist";
import { processMarketData } from "~~/utils/swapMarkets";
import { usdPriceOrPar } from "~~/utils/tokenWhitelist";

/**
 * Shape consumed by hero components. Stays compatible with the legacy
 * `PROTOCOL_STATS` constant (id/label/value/unit), so existing JSX maps
 * over the array unchanged.
 */
export interface ProtocolHeroStat {
  id: string;
  label: string;
  value: string;
  unit: string;
}

const formatUsdCompact = (n: number): string => {
  if (!Number.isFinite(n)) return "$0";
  return `$${new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: 2,
    compactDisplay: "short",
  }).format(n)}`;
};

const formatCount = (n: bigint | number): string => new Intl.NumberFormat("en-US").format(Number(n));

const LOADING_VALUE = "—";

/** The Total Volume Swapped stat's `id`, for a surface that shows that figure alone (the homepage hero). */
export const TOTAL_VOLUME_STAT_ID = "SPEC-001";

/**
 * Swap count and collateral posted are still small while the user base grows, so
 * the hero hides them for now. They are still defined below; flip this to bring
 * them back (their queries and RPC reads are skipped while hidden). Unlike the
 * volume, they cover the active network only.
 */
const SHOW_ACTIVITY_STATS = false;

/**
 * USD collateral posted across a set of markets. SwapCore's token balance
 * cannot be attributed to a market from the outside, so this sums per market:
 *
 *   Σ markets(id).pool.totalCollateral        — LP collateral, locked and available
 *                                               (on-chain, active network)
 * + Σ buyerCollateral + liquidationBounty     — buyer side of every swap still open
 *                                               (indexer, `openSwapCollateralByToken`)
 *
 * Not counted: unclaimed settlement escrow (a protocol-wide balance with no
 * per-market breakdown). A still-vesting settlement reserve IS included — it is
 * withheld from NAV reads (`vestingOutstanding`) but the tokens never leave
 * `pool.totalCollateral`. The buyer side is the entry deposit as recorded by the
 * indexer, not the live per-swap balance. Decimals are read on-chain per token;
 * USD via the shared price map and `usdPriceOrPar`.
 *
 * Resolves to $0 without any RPC when `marketIds` is empty (fail closed). A
 * failed indexer fetch (`openSwapCollateralByToken` null once loading ends)
 * leaves the value null, and the hero leaves the stat out — an unknown figure is
 * never shown as $0. Chain reads are isolated per market and per token, as in
 * `useAllMarketsData`: one malformed id or one failing `decimals()` skips that
 * entry (contributes 0) instead of blanking the whole stat; only when every
 * market read fails is the figure treated as unknown (null → left out).
 */
const useMarketSetCollateralUsd = (
  marketIds: readonly string[],
  openSwapCollateralByToken: Map<string, bigint> | null,
  indexerLoading: boolean,
  prices: Map<string, number>,
  pricesLoading: boolean,
  enabled: boolean,
): { totalUsd: number | null; isLoading: boolean } => {
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const [totalUsd, setTotalUsd] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState(enabled);

  const chainId = String(targetNetwork.id);
  const swapCore = useMemo(
    // deployedContracts is a per-chain literal map; indexing by a runtime chain id needs the cast.
    () => (deployedContracts as any)[chainId]?.SwapCore as { address: `0x${string}`; abi: any } | undefined,
    [chainId],
  );
  const idsKey = useMemo(() => [...marketIds].sort().join(","), [marketIds]);

  useEffect(() => {
    if (!enabled) {
      setTotalUsd(null);
      setIsLoading(false);
      return;
    }
    const ids = idsKey ? (idsKey.split(",") as `0x${string}`[]) : [];
    if (ids.length === 0) {
      setTotalUsd(0);
      setIsLoading(false);
      return;
    }
    // Wait for both upstream fetches so the value never flashes a partial sum.
    if (indexerLoading || pricesLoading) {
      setTotalUsd(null);
      setIsLoading(true);
      return;
    }
    if (!openSwapCollateralByToken || !publicClient || !swapCore?.address) {
      setTotalUsd(null);
      setIsLoading(false);
      return;
    }

    let cancelled = false;
    setTotalUsd(null);
    setIsLoading(true);

    (async () => {
      try {
        // Raw amounts per token: the buyer side from the indexer plus each
        // market's pool collateral from chain.
        const rawByToken = new Map<string, bigint>(openSwapCollateralByToken);
        const pools = await Promise.all(
          ids.map(async id => {
            try {
              return await publicClient.readContract({
                address: swapCore.address,
                abi: swapCore.abi,
                functionName: "markets",
                args: [id],
              });
            } catch {
              // Malformed id or failed read — skip this market (see doc comment).
              return null;
            }
          }),
        );
        // Every read failed (RPC down, wrong chain) → the figure is unknown, not $0.
        if (pools.every(raw => raw === null)) {
          if (cancelled) return;
          setTotalUsd(null);
          setIsLoading(false);
          return;
        }
        for (const raw of pools) {
          const market = raw === null ? null : processMarketData(raw);
          if (!market?.exists) continue;
          const token = market.swapToken.toLowerCase();
          rawByToken.set(token, (rawByToken.get(token) ?? 0n) + market.pool.totalCollateral);
        }

        const tokens = [...rawByToken.keys()] as `0x${string}`[];
        const decimals = await Promise.all(
          tokens.map(async address => {
            try {
              return await publicClient.readContract({ address, abi: erc20Abi, functionName: "decimals" });
            } catch {
              return null;
            }
          }),
        );
        if (cancelled) return;

        let sum = 0;
        tokens.forEach((token, i) => {
          const tokenDecimals = decimals[i];
          if (tokenDecimals === null) return;
          const amount = Number(formatUnits(rawByToken.get(token) ?? 0n, Number(tokenDecimals)));
          sum += amount * usdPriceOrPar(prices, token);
        });
        setTotalUsd(sum);
        setIsLoading(false);
      } catch {
        if (cancelled) return;
        setTotalUsd(null);
        setIsLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [enabled, idsKey, indexerLoading, pricesLoading, openSwapCollateralByToken, publicClient, swapCore, prices]);

  return { totalUsd, isLoading };
};

/**
 * Live stats for hero sections. Until every figure has resolved the value is "—"; a
 * pending figure is never rendered as $0. Once they have, a stat whose fetch failed is
 * left out of `stats` rather than guessed or shown as "—", so a hero hides its stats
 * row when `stats` is empty. The returned `isLoading` is the pending signal, for a
 * consumer that wants a skeleton; the stat values already carry it.
 *
 * Total Volume Swapped is protocol-wide and the same on every network and build
 * (`useProtocolVolume`): swap volume (Σ `marketMetricsDaily.volumeOpenedUsd`) over
 * `STATS_MARKET_IDS_BY_INDEXER_CHAIN` on every chain, kept where the market's swap
 * token is listed in `token_whitelist.json` for its chain, plus the notional of every
 * fill on an order book whose collateral is listed. With today's lists that is the
 * mainnet SwapCore markets and the Base USDC books; the kUSD test books and markets
 * reach no figure.
 *
 * `statsIds` is DELIBERATELY wider than what the app shows: it adds
 * `RETIRED_MARKETS` (see `market_whitelist.ts`), and retired books count as well, so
 * a market or book that traded and was then delisted keeps contributing its lifetime
 * volume. Totals describe what the protocol did, not what is currently tradeable —
 * dropping a replaced market from them would make cumulative figures fall over time.
 *
 * The hidden activity figures (`SHOW_ACTIVITY_STATS`) cover the active network only:
 * swap count is Σ `marketMetricsDaily` over its `useStatsMarketSet` markets
 * (`useMarketSetMetrics`), collateral is pool + open-swap buyer collateral for the
 * same set (`useMarketSetCollateralUsd`).
 */
export function useProtocolHeroStats(): { stats: ProtocolHeroStat[]; isLoading: boolean } {
  const volume = useProtocolVolume(STATS_MARKET_IDS_BY_INDEXER_CHAIN);

  // Discovery failed → `discovered` stays false and every activity figure is unknown (left out), never $0.
  // While the activity figures are hidden, discovery never runs, so neither does anything gated on it.
  const { chain, marketIds, discovered, isLoading: discoveryLoading } = useStatsMarketSet(SHOW_ACTIVITY_STATS);
  const { prices, isLoading: pricesLoading } = useTokenPrices(chain);

  const marketSet = useMarketSetMetrics(chain, marketIds, discovered);
  const collateral = useMarketSetCollateralUsd(
    marketIds,
    marketSet.data?.openSwapCollateralByToken ?? null,
    marketSet.isLoading,
    prices,
    pricesLoading,
    discovered && SHOW_ACTIVITY_STATS,
  );

  return useMemo(() => {
    const volumeUsd = volume.data ? volume.data.swapsUsd + volume.data.booksUsd : null;
    const swaps = marketSet.data?.swapsOpened ?? null;
    const collateralUsd = collateral.totalUsd;
    // The set's queries start in an effect, one render after discovery resolves;
    // "no data, no error" while discovered covers both that gap and the fetch.
    const metricsPending = discovered && marketSet.data === null && marketSet.error === null;
    const isLoading = volume.isPending || discoveryLoading || metricsPending || collateral.isLoading;

    // Every figure is withheld while ANY of them is still resolving, because a settled-
    // looking zero is indistinguishable from a real one. The activity set is re-derived
    // from discovery, and an empty set resolves to 0 with no round trip — so on a network
    // switch the previous chain's ids briefly filter down to nothing and the figures would
    // read "0 / $0" for a frame if they were driven by null-ness alone. Once nothing is
    // resolving, a figure still null failed to load, and its stat is dropped.
    const stat = <T>(
      { id, label, unit }: Omit<ProtocolHeroStat, "value">,
      value: T | null,
      format: (v: T) => string,
    ): ProtocolHeroStat[] => {
      if (isLoading) return [{ id, label, value: LOADING_VALUE, unit }];
      return value === null ? [] : [{ id, label, value: format(value), unit }];
    };

    const stats: ProtocolHeroStat[] = [
      ...stat({ id: TOTAL_VOLUME_STAT_ID, label: "Total Volume Swapped", unit: "USD" }, volumeUsd, formatUsdCompact),
      ...(SHOW_ACTIVITY_STATS
        ? [
            ...stat({ id: "SPEC-003", label: "Swaps Initiated", unit: "SWAPS" }, swaps, formatCount),
            ...stat({ id: "SPEC-004", label: "Collateral Posted", unit: "USD" }, collateralUsd, formatUsdCompact),
          ]
        : []),
    ];

    return { stats, isLoading };
  }, [
    volume.data,
    volume.isPending,
    discoveryLoading,
    discovered,
    marketSet.data,
    marketSet.error,
    collateral.totalUsd,
    collateral.isLoading,
  ]);
}
