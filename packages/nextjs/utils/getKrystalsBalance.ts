import { formatUnits } from "viem";
import * as chains from "wagmi/chains";
import { useScaffoldReadContract } from "~~/hooks/scaffold-eth/useScaffoldReadContract";
import type { ContractName } from "~~/utils/scaffold-eth/contract";

type UseKrystalsBalanceOptions = {
  walletAddress?: string;
  fixedChainId?: number;
  contractName?: string;
  enabled?: boolean;
};

type KrystalsBalanceResult = {
  balance: bigint | undefined;
  decimals: number | undefined;
  formattedBalance: string;
  isLoading: boolean;
  error: Error | null;
};

const DEFAULT_FIXED_CHAIN_ID = chains.base.id;
const DEFAULT_CONTRACT_NAME = "KairosTimeKrystals";

const formatBalance = (raw: bigint | undefined, decimals: number | undefined): string => {
  if (raw === undefined || decimals === undefined) return "?";
  const asFloat = Number.parseFloat(formatUnits(raw, decimals));
  const intl = new Intl.NumberFormat(undefined, {
    notation: "compact",
    compactDisplay: "short",
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  }).format(asFloat);
  return intl;
};

/**
 * Hook to get Krystals balance for a given wallet address
 */
export const useKrystalsBalance = ({
  walletAddress,
  fixedChainId = DEFAULT_FIXED_CHAIN_ID,
  contractName = DEFAULT_CONTRACT_NAME,
  enabled = true,
}: UseKrystalsBalanceOptions): KrystalsBalanceResult => {
  const deployedName = contractName as unknown as ContractName;
  console.log("krystals", { fixedChainId });
  const {
    data: tokenDecimals,
    isLoading: decimalsLoading,
    error: decimalsError,
  } = useScaffoldReadContract({
    contractName: deployedName,
    functionName: "decimals",
    chainId: fixedChainId as any,
    // decimals() is immutable — read once per session.
    query: { enabled, staleTime: Infinity },
  } as any);

  const {
    data: balance,
    isLoading: balanceLoading,
    error: balanceError,
  } = useScaffoldReadContract({
    contractName: deployedName,
    functionName: "balanceOf",
    args: [walletAddress ?? "0x0000000000000000000000000000000000000000"],
    chainId: fixedChainId as any,
    // User balance with no post-tx refetch path (klaim writes elsewhere) — keep it live.
    watch: true,
    query: { enabled: Boolean(walletAddress) && enabled },
  } as any);

  const isLoading = decimalsLoading || balanceLoading;
  const error = decimalsError || balanceError;
  const formattedBalance = formatBalance(balance as bigint | undefined, Number(tokenDecimals));

  return {
    balance: balance as bigint | undefined,
    decimals: Number(tokenDecimals),
    formattedBalance,
    isLoading,
    error,
  };
};

/**
 * Utility function to get Krystals balance (for use outside of React components)
 * This requires the contract ABI and address to be passed in
 */
export const getKrystalsBalance = async (
  walletAddress: string,
  contractAddress: string,
  contractAbi: any,
  publicClient: any,
  chainId: number = DEFAULT_FIXED_CHAIN_ID,
): Promise<{ balance: bigint; decimals: number; formattedBalance: string }> => {
  console.log("krystals", { chainId, contractAddress });

  try {
    // Get decimals
    const decimals = await publicClient.readContract({
      address: contractAddress as `0x${string}`,
      abi: contractAbi,
      functionName: "decimals",
    });

    // Get balance
    const balance = await publicClient.readContract({
      address: contractAddress as `0x${string}`,
      abi: contractAbi,
      functionName: "balanceOf",
      args: [walletAddress as `0x${string}`],
    });

    const formattedBalance = formatBalance(balance, Number(decimals));

    return {
      balance: balance as bigint,
      decimals: Number(decimals),
      formattedBalance,
    };
  } catch (error) {
    console.error("Error fetching Krystals balance:", error);
    throw error;
  }
};
