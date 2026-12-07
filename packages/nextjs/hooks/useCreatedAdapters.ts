import { useCallback, useEffect, useState } from "react";
import { usePublicClient } from "wagmi";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import {
  KAIROS_BUYER_ADAPTER_FACTORY,
  KAIROS_MARKET_ADAPTER_FACTORY,
  getDeployedAddress,
  isMockNetwork,
} from "~~/utils/vaultContracts";

const FACTORY_ADDRESSES: Record<string, Record<number, `0x${string}`>> = {
  KairosMarketAdapterFactory: KAIROS_MARKET_ADAPTER_FACTORY,
  KairosBuyerAdapterFactory: KAIROS_BUYER_ADAPTER_FACTORY,
};

const ADAPTER_FACTORY_ABI = [
  {
    name: "getAllAdapters",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address[]" }],
  },
] as const;

const ADAPTER_ABI = [
  {
    name: "parentVault",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    name: "realAssets",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "assets", type: "uint256" }],
  },
] as const;

const VAULT_ABI = [
  {
    name: "owner",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    name: "asset",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    name: "totalAssets",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;

export interface KairosAdapter {
  vaultAddress: `0x${string}`;
  adapterAddress: `0x${string}`;
  owner: `0x${string}`;
  asset: `0x${string}`;
  vaultBalance: bigint;
  adapterAssets: bigint;
}

export function useCreatedAdapters(
  factoryName: "KairosMarketAdapterFactory" | "KairosBuyerAdapterFactory" = "KairosMarketAdapterFactory",
) {
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });

  const [adapters, setAdapters] = useState<KairosAdapter[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isMock = isMockNetwork(targetNetwork.id);
  const adapterFactoryAddress = isMock
    ? getDeployedAddress(targetNetwork.id, factoryName)
    : FACTORY_ADDRESSES[factoryName]?.[targetNetwork.id];

  const fetchAdapters = useCallback(async () => {
    if (!publicClient || !adapterFactoryAddress) {
      setAdapters([]);
      return;
    }

    setIsLoading(true);
    setError(null);

    try {
      const adapterAddresses = (await publicClient.readContract({
        address: adapterFactoryAddress,
        abi: ADAPTER_FACTORY_ABI,
        functionName: "getAllAdapters",
      })) as `0x${string}`[];

      const adapterDetails = await Promise.all(
        adapterAddresses.map(async adapterAddress => {
          try {
            const [vaultAddress, adapterAssets] = await Promise.all([
              publicClient.readContract({
                address: adapterAddress,
                abi: ADAPTER_ABI,
                functionName: "parentVault",
              }),
              publicClient.readContract({
                address: adapterAddress,
                abi: ADAPTER_ABI,
                functionName: "realAssets",
              }),
            ]);

            const [owner, asset, vaultBalance] = await Promise.all([
              publicClient.readContract({
                address: vaultAddress as `0x${string}`,
                abi: VAULT_ABI,
                functionName: "owner",
              }),
              publicClient.readContract({
                address: vaultAddress as `0x${string}`,
                abi: VAULT_ABI,
                functionName: "asset",
              }),
              publicClient.readContract({
                address: vaultAddress as `0x${string}`,
                abi: VAULT_ABI,
                functionName: "totalAssets",
              }),
            ]);

            return {
              vaultAddress: vaultAddress as `0x${string}`,
              adapterAddress,
              owner: owner as `0x${string}`,
              asset: asset as `0x${string}`,
              vaultBalance,
              adapterAssets,
            };
          } catch (err) {
            console.error(`Error fetching adapter ${adapterAddress}:`, err);
            return null;
          }
        }),
      );

      setAdapters(adapterDetails.filter((v): v is KairosAdapter => v !== null));
    } catch (err) {
      console.error("Error fetching adapters:", err);
      setError("Failed to fetch adapters");
      setAdapters([]);
    } finally {
      setIsLoading(false);
    }
  }, [publicClient, adapterFactoryAddress]);

  useEffect(() => {
    fetchAdapters();
  }, [fetchAdapters]);

  return {
    adapters,
    isLoading,
    error,
    refetch: fetchAdapters,
    adapterFactoryAddress,
    isSupported: !!adapterFactoryAddress,
  };
}
