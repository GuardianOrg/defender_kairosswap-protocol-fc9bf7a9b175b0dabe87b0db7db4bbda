"use client";

import { useEffect, useMemo, useState } from "react";
import { usePublicClient } from "wagmi";
import { useDeployedContractInfo, useTargetNetwork } from "~~/hooks/scaffold-eth";

export interface LpShareHolding {
  /** Lowercased LP address. */
  address: string;
  /** `SwapCore.getLpShares(marketId, address)` — current on-chain balance (WAD shares). */
  shares: bigint;
}

export interface MarketLpSharesResult {
  /** One row per supplied address, descending by shares. Null while loading or after a failed read. */
  holdings: LpShareHolding[] | null;
  /** Σ holdings.shares — what the LP ledger says the pool has issued. */
  sumShares: bigint | null;
  /** `SwapCore.getPoolMetrics(marketId).totalShares`, read in the same batch as the holdings. */
  poolTotalShares: bigint | null;
  isLoading: boolean;
  error: Error | null;
}

/**
 * Current on-chain share balance for each LP address in `addresses` (the lifetime supplier
 * set from the indexer), plus the pool's `totalShares` read in the same batch so the two
 * can be reconciled: with every supplier listed, Σ getLpShares must equal totalShares.
 * A mismatch means either a supplier the indexer missed or a ledger bug worth chasing.
 *
 * Every read is pinned to one block number fetched up front — the reads span several
 * eth_calls (wagmi caps a multicall batch by calldata size), and a supply or withdrawal
 * landing between them would otherwise show a false mismatch.
 */
export function useMarketLpShares(marketId: string | undefined, addresses: readonly string[]): MarketLpSharesResult {
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const { data: swapCore } = useDeployedContractInfo({ contractName: "SwapCore" });

  const [state, setState] = useState<{
    key: string;
    holdings: LpShareHolding[];
    poolTotalShares: bigint;
  } | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  // Order-insensitive, de-duplicated key so a re-created array of the same ids does not refetch.
  const addressKey = useMemo(() => [...new Set(addresses.map(a => a.toLowerCase()))].sort().join(","), [addresses]);
  const fetchKey = `${targetNetwork.id}:${marketId?.toLowerCase() ?? ""}:${addressKey}`;

  useEffect(() => {
    if (!marketId || !publicClient || !swapCore) return;
    const list = addressKey ? addressKey.split(",") : [];
    let cancelled = false;
    setIsLoading(true);
    setError(null);

    (async () => {
      try {
        const id = marketId as `0x${string}`;
        const blockNumber = await publicClient.getBlockNumber();
        const [metrics, shares] = await Promise.all([
          publicClient.readContract({
            address: swapCore.address,
            abi: swapCore.abi,
            functionName: "getPoolMetrics",
            args: [id],
            blockNumber,
          }) as Promise<readonly [bigint, bigint, bigint]>,
          Promise.all(
            list.map(
              address =>
                publicClient.readContract({
                  address: swapCore.address,
                  abi: swapCore.abi,
                  functionName: "getLpShares",
                  args: [id, address as `0x${string}`],
                  blockNumber,
                }) as Promise<bigint>,
            ),
          ),
        ]);
        if (cancelled) return;
        const holdings = list
          .map((address, i) => ({ address, shares: shares[i] ?? 0n }))
          .sort((a, b) => (a.shares === b.shares ? 0 : a.shares > b.shares ? -1 : 1));
        setState({ key: fetchKey, holdings, poolTotalShares: metrics[0] });
        setIsLoading(false);
      } catch (e) {
        if (cancelled) return;
        setError(e instanceof Error ? e : new Error(String(e)));
        setIsLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
    // fetchKey folds in marketId, chain and the address set.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchKey, publicClient, swapCore]);

  // Drop a stale result the moment the inputs change so a market switch never shows
  // the previous market's ledger.
  const current = state?.key === fetchKey ? state : null;
  const sumShares = useMemo(
    () => (current ? current.holdings.reduce((acc, h) => acc + h.shares, 0n) : null),
    [current],
  );

  return {
    holdings: current?.holdings ?? null,
    sumShares,
    poolTotalShares: current?.poolTotalShares ?? null,
    isLoading: isLoading || (!current && !error && !!marketId && !!swapCore),
    error,
  };
}
