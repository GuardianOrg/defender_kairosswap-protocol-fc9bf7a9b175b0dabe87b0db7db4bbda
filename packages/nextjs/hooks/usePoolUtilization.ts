import { useScaffoldReadContract } from "~~/hooks/scaffold-eth";
import { calculateUtilization } from "~~/utils/swapMarkets/lpPerformanceCalcs";

const ZERO_ID = "0x0000000000000000000000000000000000000000000000000000000000000000" as `0x${string}`;

export const usePoolUtilization = (marketId: string | undefined) => {
  const { data, isLoading, error } = useScaffoldReadContract({
    contractName: "SwapCore",
    functionName: "getPoolMetrics",
    args: [(marketId as `0x${string}`) || ZERO_ID],
    query: { enabled: !!marketId, staleTime: 30_000 },
  });

  // Be robust to ABI drift: the contract may return 3 values [totalShares, totalCollateral,
  // lockedCollateral] or 4 [totalShares, totalCollateral, totalValue, lockedCollateral].
  // In both shapes, totalCollateral is at index 1 and lockedCollateral is the last element.
  const tuple = data as readonly bigint[] | undefined;
  const totalCollateral = (tuple?.[1] as bigint | undefined) ?? 0n;
  const lockedCollateral = tuple && tuple.length > 0 ? tuple[tuple.length - 1] : 0n;
  const utilization = calculateUtilization(lockedCollateral, totalCollateral);
  const utilizationFormatted =
    !marketId || isLoading ? null : totalCollateral === 0n ? "0.0%" : `${(utilization * 100).toFixed(1)}%`;

  // totalCollateral is returned as well as consumed: it is the denominator of the
  // spot supply APY (useAllMarketSupplyApy supplies only the numerator), and every
  // surface that shows that APY already reads it here — so exposing it keeps the
  // denominator live and on-chain without a second getPoolMetrics call.
  return { utilization, utilizationFormatted, totalCollateral, isLoading, error };
};
