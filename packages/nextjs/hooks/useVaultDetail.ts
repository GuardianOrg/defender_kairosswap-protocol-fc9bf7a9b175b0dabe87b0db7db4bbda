import { useCallback, useEffect, useState } from "react";
import { usePublicClient } from "wagmi";
import { useDeployedContractInfo, useTargetNetwork } from "~~/hooks/scaffold-eth";
import { AdapterInfo, VaultInfo, useVaultAllocation } from "~~/hooks/useVaultAllocation";

/**
 * Market allocation with reference rate oracle for name lookup
 */
export interface MarketAllocationWithOracle {
  marketId: `0x${string}`;
  shares: bigint;
  value: bigint;
  referenceRateOracle: string;
}

interface VaultDetailResult {
  vaultInfo: VaultInfo | null;
  adapterInfo: AdapterInfo | null;
  marketAllocations: MarketAllocationWithOracle[];
  isLoading: boolean;
  error: string | null;
  refetch: () => Promise<void>;
}

/**
 * Hook to fetch detailed vault information including market allocations
 * Uses existing scaffold-eth hooks for contract interactions
 */
export function useVaultDetail(
  vaultAddress: `0x${string}` | undefined,
  adapterAddress: `0x${string}` | undefined,
): VaultDetailResult {
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const { getVaultInfo, getLpAdapterInfo } = useVaultAllocation(targetNetwork.id);
  const { data: swapCoreContract } = useDeployedContractInfo({ contractName: "SwapCore" });

  const [vaultInfo, setVaultInfo] = useState<VaultInfo | null>(null);
  const [adapterInfo, setAdapterInfo] = useState<AdapterInfo | null>(null);
  const [marketAllocations, setMarketAllocations] = useState<MarketAllocationWithOracle[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchVaultDetail = useCallback(async () => {
    if (!vaultAddress || !adapterAddress || !publicClient || !swapCoreContract) {
      return;
    }

    setIsLoading(true);
    setError(null);

    try {
      // Fetch vault info and adapter info in parallel
      const [vaultInfoResult, adapterInfoResult] = await Promise.all([
        getVaultInfo(vaultAddress, adapterAddress),
        getLpAdapterInfo(adapterAddress),
      ]);

      setVaultInfo(vaultInfoResult);
      setAdapterInfo(adapterInfoResult);

      if (!adapterInfoResult || adapterInfoResult.marketIds.length === 0) {
        setMarketAllocations([]);
        setIsLoading(false);
        return;
      }

      // Fetch referenceRateOracle for each market using SwapCore ABI
      const allocationsWithOracle: MarketAllocationWithOracle[] = await Promise.all(
        adapterInfoResult.marketAllocations.map(async allocation => {
          try {
            const marketData = await publicClient.readContract({
              address: swapCoreContract.address,
              abi: swapCoreContract.abi,
              functionName: "markets",
              args: [allocation.marketId],
            });

            // referenceRateOracle is at index 2 in the Market struct
            const referenceRateOracle = (marketData as any)[2] as string;

            return {
              ...allocation,
              referenceRateOracle,
            };
          } catch (err) {
            console.error(`Error fetching market ${allocation.marketId}:`, err);
            return {
              ...allocation,
              referenceRateOracle: "",
            };
          }
        }),
      );

      setMarketAllocations(allocationsWithOracle);
    } catch (err) {
      console.error("Error fetching vault detail:", err);
      setError((err as Error).message || "Failed to fetch vault details");
    } finally {
      setIsLoading(false);
    }
  }, [vaultAddress, adapterAddress, publicClient, swapCoreContract, getVaultInfo, getLpAdapterInfo]);

  // Fetch on mount and when dependencies change
  useEffect(() => {
    fetchVaultDetail();
  }, [fetchVaultDetail]);

  return {
    vaultInfo,
    adapterInfo,
    marketAllocations,
    isLoading,
    error,
    refetch: fetchVaultDetail,
  };
}
