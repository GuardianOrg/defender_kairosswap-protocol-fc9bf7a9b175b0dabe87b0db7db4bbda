import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAccount, usePublicClient } from "wagmi";
import deployedContracts from "~~/contracts/deployedContracts";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { MarketData, SwapPosition, processSwapMap } from "~~/utils/swapMarkets";

export type SwapItem = {
  swapId: string;
  marketId: string;
};

export type Market = {
  marketId: string;
  marketData: MarketData;
};

export type PositionWithMarket = {
  marketId: string;
  swapId: string;
  swap: SwapPosition;
};

export type NetAmountData = {
  netAmount: bigint;
  netRecipient: number;
};

interface UsePositionsDataResult {
  positions: PositionWithMarket[];
  netAmounts: Record<string, NetAmountData>;
  currentBlockTimestamp: number | null;
  isLoading: boolean;
  isLoadingPositions: boolean;
  isLoadingNetAmounts: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
}

export function usePositionsData(
  swapItems: SwapItem[],
  markets: Market[],
  userAddressOverride?: string,
): UsePositionsDataResult {
  const { address: connectedAddress } = useAccount();
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });

  // Use override address if provided, otherwise use connected address
  const effectiveAddress = userAddressOverride || connectedAddress;

  // State
  const [positions, setPositions] = useState<PositionWithMarket[]>([]);
  const [netAmounts, setNetAmounts] = useState<Record<string, NetAmountData>>({});
  const [currentBlockTimestamp, setCurrentBlockTimestamp] = useState<number | null>(null);
  const [isLoadingPositions, setIsLoadingPositions] = useState(false);
  const [isLoadingNetAmounts, setIsLoadingNetAmounts] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  // Refs for deduplication
  const lastPositionsFetchKeyRef = useRef<string>("");
  const lastNetAmountsFetchKeyRef = useRef<string>("");

  // Create stable keys for deduplication
  const swapItemsKey = useMemo(
    () =>
      swapItems
        .map(s => s.swapId)
        .sort()
        .join(","),
    [swapItems],
  );

  // Keep block timestamp fresh: refetch on mount, on swap-set change, and on a
  // timer. Local hardhat dev can warp chain time (deploy-script evm_increaseTime)
  // so it polls tightly; live chains poll slowly to spare the RPC proxy —
  // refetch() still gives an immediate update after a trade.
  useEffect(() => {
    if (!publicClient) return;
    let cancelled = false;
    const fetchBlockTimestamp = async () => {
      try {
        const block = await publicClient.getBlock();
        if (!cancelled) setCurrentBlockTimestamp(Number(block.timestamp));
      } catch (err) {
        console.error("Failed to fetch block timestamp:", err);
      }
    };
    fetchBlockTimestamp();
    const pollMs = targetNetwork?.id === 31337 ? 12_000 : 60_000;
    const interval = setInterval(fetchBlockTimestamp, pollMs);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [publicClient, swapItemsKey, targetNetwork?.id]);

  // Fetch positions from contract
  useEffect(() => {
    const fetchPositions = async () => {
      if (!publicClient || !targetNetwork?.id || !effectiveAddress) {
        setPositions([]);
        return;
      }

      const fetchKey = `${swapItemsKey}-${effectiveAddress}-${targetNetwork.id}`;
      if (fetchKey === lastPositionsFetchKeyRef.current) {
        return;
      }

      if (swapItems.length === 0) {
        lastPositionsFetchKeyRef.current = fetchKey;
        setPositions([]);
        return;
      }

      lastPositionsFetchKeyRef.current = fetchKey;
      setIsLoadingPositions(true);
      setError(null);

      try {
        const chainId = String(targetNetwork.id);
        const swapCore = (deployedContracts as any)[chainId]?.SwapCore;

        if (!swapCore?.address || !swapCore?.abi) {
          throw new Error("SwapCore contract not found");
        }

        // Read every swap position in one Multicall3 request. Local hardhat has
        // no Multicall3 deployed, so it falls back to sequential reads.
        let rawResults: any[];
        if (targetNetwork.id === 31337) {
          rawResults = [];
          for (const { swapId } of swapItems) {
            try {
              rawResults.push(
                await publicClient.readContract({
                  address: swapCore.address,
                  abi: swapCore.abi,
                  functionName: "swapPositions",
                  args: [swapId as `0x${string}`],
                }),
              );
            } catch {
              rawResults.push(undefined);
            }
          }
        } else {
          const results = await publicClient.multicall({
            allowFailure: true,
            contracts: swapItems.map(({ swapId }) => ({
              address: swapCore.address as `0x${string}`,
              abi: swapCore.abi,
              functionName: "swapPositions",
              args: [swapId as `0x${string}`],
            })),
          });
          rawResults = results.map(r => (r.status === "success" ? r.result : undefined));
        }

        const allPositions: PositionWithMarket[] = [];
        swapItems.forEach(({ swapId, marketId }, i) => {
          const raw = rawResults[i];
          if (raw === undefined) return;

          const swapPosition = processSwapMap(raw);
          if (swapPosition) swapPosition.swapId = swapId;

          // Only include if the swap exists and belongs to the user.
          if (
            swapPosition &&
            swapPosition.userAddress &&
            swapPosition.userAddress.toLowerCase() === effectiveAddress.toLowerCase()
          ) {
            allPositions.push({ marketId, swapId, swap: swapPosition });
          }
        });

        setPositions(allPositions);
      } catch (err) {
        console.error("Error fetching positions:", err);
        setError(err as Error);
      } finally {
        setIsLoadingPositions(false);
      }
    };

    fetchPositions();
  }, [
    swapItemsKey,
    effectiveAddress,
    targetNetwork?.id,
    publicClient,
    swapItems,
    connectedAddress,
    userAddressOverride,
  ]);

  // Helper to determine swap status (needed for filtering open positions)
  const getSwapStatus = useCallback(
    (swap: SwapPosition, market?: MarketData) => {
      if (!swap || !currentBlockTimestamp) return "Unknown";

      const entryTimestamp = Number(swap.entryTimestamp);
      const swapTerm = market?.swapTerm ? Number(market.swapTerm) : 0;

      if (!market || swapTerm === 0) return "Unknown";

      const expiryTimestamp = entryTimestamp + swapTerm;
      const isExpired = currentBlockTimestamp > expiryTimestamp;
      const hasEarlyExit = swap.isEarlyExit;

      if (swap.liquidated) return "Liquidated";
      if (hasEarlyExit) return "Exit";
      if (isExpired) {
        return swap.settled ? "Settled" : "Expired";
      }
      if (swap.settled) return "Closed";
      return "Open";
    },
    [currentBlockTimestamp],
  );

  // Create a stable key for positions
  const positionsKey = useMemo(
    () =>
      positions
        .map(p => p.swapId)
        .sort()
        .join(","),
    [positions],
  );

  // Fetch net amounts for open positions
  useEffect(() => {
    const fetchNetAmounts = async () => {
      if (!publicClient || !targetNetwork?.id || !currentBlockTimestamp) {
        return;
      }

      // Filter for open positions
      const openPositions = positions.filter(({ swap, marketId }) => {
        const market = markets.find(m => m.marketId === marketId)?.marketData;
        const status = getSwapStatus(swap, market);
        return status === "Open";
      });

      const fetchKey = openPositions
        .map(p => p.swapId)
        .sort()
        .join(",");
      if (fetchKey === lastNetAmountsFetchKeyRef.current) return;

      lastNetAmountsFetchKeyRef.current = fetchKey;

      if (openPositions.length === 0) {
        setNetAmounts({});
        return;
      }

      setIsLoadingNetAmounts(true);

      try {
        const chainId = String(targetNetwork.id);
        const swapCore = (deployedContracts as any)[chainId]?.SwapCore;

        if (!swapCore?.address || !swapCore?.abi) {
          throw new Error("SwapCore contract not found");
        }

        const newNetAmounts: Record<string, NetAmountData> = {};

        for (const { swapId } of openPositions) {
          try {
            const { result } = await publicClient.simulateContract({
              address: swapCore.address,
              abi: swapCore.abi,
              functionName: "getFreshSwapNetAmount",
              args: [swapId],
            });

            if (result && Array.isArray(result) && result.length >= 2) {
              newNetAmounts[swapId] = {
                netAmount: result[0] as bigint,
                netRecipient: Number(result[1]),
              };
            }
          } catch (err) {
            console.error(`Error fetching net amount for swap ${swapId}:`, err);
          }
        }

        setNetAmounts(newNetAmounts);
      } catch (err) {
        console.error("Error fetching net amounts:", err);
      } finally {
        setIsLoadingNetAmounts(false);
      }
    };

    fetchNetAmounts();
  }, [positionsKey, currentBlockTimestamp, targetNetwork?.id, publicClient, positions, markets, getSwapStatus]);

  // Refetch function
  const refetch = useCallback(async () => {
    lastPositionsFetchKeyRef.current = "";
    lastNetAmountsFetchKeyRef.current = "";

    // Refetch block timestamp
    if (publicClient) {
      try {
        const block = await publicClient.getBlock();
        setCurrentBlockTimestamp(Number(block.timestamp));
      } catch (err) {
        console.error("Failed to fetch block timestamp:", err);
      }
    }
  }, [publicClient]);

  const isLoading = isLoadingPositions || isLoadingNetAmounts;

  return {
    positions,
    netAmounts,
    currentBlockTimestamp,
    isLoading,
    isLoadingPositions,
    isLoadingNetAmounts,
    error,
    refetch,
  };
}
