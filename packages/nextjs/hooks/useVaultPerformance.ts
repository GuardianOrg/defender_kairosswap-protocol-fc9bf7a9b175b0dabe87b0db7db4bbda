import { useCallback, useEffect, useState } from "react";
import { usePublicClient } from "wagmi";
import { useDeployedContractInfo, useTargetNetwork } from "~~/hooks/scaffold-eth";
import { KairosAdapter, useCreatedAdapters } from "~~/hooks/useCreatedAdapters";
import { LP_ADAPTER_ABI, ORACLE_DESCRIPTION_ABI } from "~~/utils/abis";
import { INDEXER_URL } from "~~/utils/apiBase";
import { calculateUtilization } from "~~/utils/swapMarkets/lpPerformanceCalcs";

const WAD = 10n ** 18n;

export interface AdapterPerformance {
  adapterAddress: `0x${string}`;
  marketId: `0x${string}`;
  marketName: string;
  shares: bigint;
  value: bigint;
  costBasis: bigint;
  totalWithdrawn: bigint;
  sharePrice: bigint;
  returnPct: number;
  pnl: bigint;
  utilization: number;
  poolTotalShares: bigint;
  poolTotalCollateral: bigint;
  poolLockedCollateral: bigint;
  referenceRateOracle: string;
}

export interface VaultPerformanceData {
  vaultAddress: `0x${string}`;
  owner: `0x${string}`;
  asset: `0x${string}`;
  vaultBalance: bigint;
  totalAllocated: bigint;
  totalPnL: bigint;
  weightedReturn: number | null;
  adapters: AdapterPerformance[];
}

/**
 * Fetch cost basis and total withdrawn for an adapter from the indexer.
 * costBasis = sum of all allocations (USDC deposited)
 * totalWithdrawn = sum of all deallocations (USDC removed)
 * P&L = (currentValue + totalWithdrawn) - costBasis
 */
async function fetchAdapterFlows(adapterAddress: string): Promise<{ costBasis: bigint; totalWithdrawn: bigint }> {
  const query = `{
    adapterAllocateds(where: { adapter: "${adapterAddress.toLowerCase()}" }) {
      items { assets }
    }
    adapterDeallocateds(where: { adapter: "${adapterAddress.toLowerCase()}" }) {
      items { assets }
    }
  }`;

  try {
    const res = await fetch(INDEXER_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
    });
    const json = await res.json();
    if (json.errors) throw new Error(json.errors[0].message);

    const costBasis = (json.data?.adapterAllocateds?.items || []).reduce(
      (sum: bigint, e: any) => sum + BigInt(e.assets),
      0n,
    );
    const totalWithdrawn = (json.data?.adapterDeallocateds?.items || []).reduce(
      (sum: bigint, e: any) => sum + BigInt(e.assets),
      0n,
    );

    return { costBasis, totalWithdrawn };
  } catch (err) {
    console.warn("Failed to fetch adapter flows from indexer:", err);
    return { costBasis: 0n, totalWithdrawn: 0n };
  }
}

export function useVaultPerformance() {
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const { data: swapCoreContract } = useDeployedContractInfo({ contractName: "SwapCore" });
  const { adapters: rawVaults, isLoading: vaultsLoading, isSupported } = useCreatedAdapters();

  const [selectedVault, setSelectedVault] = useState<`0x${string}` | undefined>();
  const [data, setData] = useState<VaultPerformanceData | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Group adapters by vault address
  const vaultMap = new Map<string, KairosAdapter[]>();
  for (const v of rawVaults) {
    const key = v.vaultAddress.toLowerCase();
    if (!vaultMap.has(key)) vaultMap.set(key, []);
    vaultMap.get(key)!.push(v);
  }
  const uniqueVaults = Array.from(vaultMap.entries()).map(([, entries]) => ({
    vaultAddress: entries[0].vaultAddress,
    owner: entries[0].owner,
    asset: entries[0].asset,
    vaultBalance: entries[0].vaultBalance,
    adapterCount: entries.length,
    adapters: entries,
  }));

  const fetchPerformance = useCallback(async () => {
    if (!selectedVault || !publicClient || !swapCoreContract) return;

    const vaultAdapters = vaultMap.get(selectedVault.toLowerCase());
    if (!vaultAdapters || vaultAdapters.length === 0) return;

    setIsLoading(true);
    setError(null);

    try {
      const adapters: AdapterPerformance[] = await Promise.all(
        vaultAdapters.map(async v => {
          const adapterMarketId = await publicClient.readContract({
            address: v.adapterAddress,
            abi: LP_ADAPTER_ABI,
            functionName: "marketId",
          });

          const [shares, sharePrice, poolMetrics, marketData, flows] = await Promise.all([
            publicClient.readContract({
              address: v.adapterAddress,
              abi: LP_ADAPTER_ABI,
              functionName: "sharesInMarket",
              args: [adapterMarketId],
            }),
            publicClient.readContract({
              address: swapCoreContract.address,
              abi: swapCoreContract.abi,
              functionName: "getPoolSharePrice",
              args: [adapterMarketId],
            }) as Promise<bigint>,
            publicClient.readContract({
              address: swapCoreContract.address,
              abi: swapCoreContract.abi,
              functionName: "getPoolMetrics",
              args: [adapterMarketId],
            }) as Promise<any>,
            publicClient.readContract({
              address: swapCoreContract.address,
              abi: swapCoreContract.abi,
              functionName: "markets",
              args: [adapterMarketId],
            }) as Promise<any>,
            fetchAdapterFlows(v.adapterAddress),
          ]);

          const poolResult = poolMetrics as any;
          const poolTotalShares = BigInt(poolResult[0] ?? poolResult.totalShares ?? 0);
          const poolTotalCollateral = BigInt(poolResult[1] ?? poolResult.totalCollateral ?? 0);
          const poolLockedCollateral = BigInt(poolResult[2] ?? poolResult.lockedCollateral ?? 0);

          const md = marketData as any;
          const referenceRateOracle = (md.referenceRateOracle ?? md[1] ?? "") as string;

          let marketName = "Market";
          try {
            marketName = await publicClient.readContract({
              address: referenceRateOracle as `0x${string}`,
              abi: ORACLE_DESCRIPTION_ABI,
              functionName: "description",
            });
          } catch {
            // Oracle may not have description()
          }

          const { costBasis: totalDeposited, totalWithdrawn } = flows;

          // True mark-to-market value = shares × pool share price. We deliberately do NOT use
          // valueInMarket()/getLpValue here: it applies the profit-vest cap (entry-price-capped
          // withdrawable value), which understates returns while a vest window is active. A
          // performance/returns view wants the uncapped economic value.
          const value = sharePrice > 0n ? ((shares as bigint) * sharePrice) / WAD : 0n;

          // Cost basis = net capital in the position
          const costBasis = totalDeposited - totalWithdrawn;

          // P&L = MtM value - cost basis (equivalent to (value + withdrawn) - deposited)
          const pnl = value - costBasis;

          // Return % = P&L / cost basis
          const returnPct = costBasis > 0n ? Number(pnl) / Number(costBasis) : 0;

          return {
            adapterAddress: v.adapterAddress,
            marketId: adapterMarketId as `0x${string}`,
            marketName,
            shares,
            value,
            costBasis,
            totalWithdrawn,
            sharePrice,
            returnPct,
            pnl,
            utilization: calculateUtilization(poolLockedCollateral, poolTotalCollateral),
            poolTotalShares,
            poolTotalCollateral,
            poolLockedCollateral,
            referenceRateOracle,
          };
        }),
      );

      const totalAllocated = adapters.reduce((sum, a) => sum + a.value, 0n);
      const totalPnL = adapters.reduce((sum, a) => sum + a.pnl, 0n);
      const totalCostBasis = adapters.reduce((sum, a) => sum + a.costBasis, 0n);
      const weightedReturn = totalCostBasis > 0n ? Number(totalPnL) / Number(totalCostBasis) : null;

      setData({
        vaultAddress: selectedVault,
        owner: vaultAdapters[0].owner,
        asset: vaultAdapters[0].asset,
        vaultBalance: vaultAdapters[0].vaultBalance,
        totalAllocated,
        totalPnL,
        weightedReturn,
        adapters,
      });
    } catch (err) {
      console.error("Error fetching vault performance:", err);
      setError((err as Error).message || "Failed to fetch performance data");
    } finally {
      setIsLoading(false);
    }
  }, [selectedVault, publicClient, swapCoreContract, rawVaults]);

  useEffect(() => {
    fetchPerformance();
  }, [fetchPerformance]);

  return {
    uniqueVaults,
    selectedVault,
    setSelectedVault,
    data,
    isLoading: isLoading || vaultsLoading,
    error,
    isSupported,
    refetch: fetchPerformance,
  };
}
