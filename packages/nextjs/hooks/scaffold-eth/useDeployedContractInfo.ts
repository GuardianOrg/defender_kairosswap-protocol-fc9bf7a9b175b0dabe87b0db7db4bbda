import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { usePublicClient } from "wagmi";
import { useSelectedNetwork } from "~~/hooks/scaffold-eth";
import {
  Contract,
  ContractCodeStatus,
  ContractName,
  UseDeployedContractConfig,
  contracts,
} from "~~/utils/scaffold-eth/contract";

type DeployedContractData<TContractName extends ContractName> = {
  data: Contract<TContractName> | undefined;
  isLoading: boolean;
};

/**
 * Gets the matching contract info for the provided contract name from the contracts present in deployedContracts.ts
 * and externalContracts.ts corresponding to targetNetworks configured in scaffold.config.ts
 */
export function useDeployedContractInfo<TContractName extends ContractName>(
  config: UseDeployedContractConfig<TContractName>,
): DeployedContractData<TContractName>;
/**
 * @deprecated Use object parameter version instead: useDeployedContractInfo({ contractName: "SwapCore" })
 */
export function useDeployedContractInfo<TContractName extends ContractName>(
  contractName: TContractName,
): DeployedContractData<TContractName>;

export function useDeployedContractInfo<TContractName extends ContractName>(
  configOrName: UseDeployedContractConfig<TContractName> | TContractName,
): DeployedContractData<TContractName> {
  const finalConfig: UseDeployedContractConfig<TContractName> =
    typeof configOrName === "string" ? { contractName: configOrName } : (configOrName as any);

  useEffect(() => {
    if (typeof configOrName === "string") {
      console.warn(
        "Using `useDeployedContractInfo` with a string parameter is deprecated. Please use the object parameter version instead.",
      );
    }
  }, [configOrName]);
  const { contractName, chainId } = finalConfig;
  const selectedNetwork = useSelectedNetwork(chainId);
  const deployedContract = contracts?.[selectedNetwork.id]?.[contractName as ContractName] as Contract<TContractName>;
  const publicClient = usePublicClient({ chainId: selectedNetwork.id });

  // The bytecode-presence check is shared across every hook instance through a
  // react-query entry keyed by (chainId, address). The previous per-instance
  // useState/useEffect fired one eth_getCode round-trip per mounted hook — on
  // hook-heavy pages (markets table) a single client-side navigation produced
  // 100+ of these unbatched calls, tripping the RPC proxy rate limit; a failed
  // check then stuck at NOT_FOUND for the rest of the mount, leaving downstream
  // reads disabled. Now a page mount issues one request per contract, transient
  // failures are retried, and remounts within staleTime reuse the cached result.
  const { data: status, isLoading } = useQuery({
    queryKey: ["contractCodeStatus", selectedNetwork.id, deployedContract?.address],
    queryFn: async () => {
      if (!publicClient || !deployedContract) return ContractCodeStatus.NOT_FOUND;
      const code = await publicClient.getBytecode({ address: deployedContract.address });
      // If contract code is `0x` => no contract deployed on that address
      return code === "0x" ? ContractCodeStatus.NOT_FOUND : ContractCodeStatus.DEPLOYED;
    },
    enabled: !!deployedContract && !!publicClient,
    staleTime: 60_000,
    retry: 2,
    refetchOnWindowFocus: false,
  });

  if (!deployedContract) {
    return { data: undefined, isLoading: false };
  }

  return {
    data: status === ContractCodeStatus.DEPLOYED ? deployedContract : undefined,
    isLoading,
  };
}
