"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { NextPage } from "next";
import { formatUnits } from "viem";
import { usePublicClient } from "wagmi";
import deployedContracts from "~~/contracts/deployedContracts";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { MarketData, SwapPosition, processMarketData, processSwapMap, useAllMarketIds } from "~~/utils/swapMarkets";

interface SwapWithMarket {
  swapId: string;
  swap: SwapPosition;
  market: MarketData;
  marketId: string;
}

// Helper function to format swap notional amounts
const formatSwapNotional = (val: bigint | undefined, decimals: number = 6) => {
  if (val === undefined) return "-";
  try {
    const amount = Number(formatUnits(val, decimals));
    return new Intl.NumberFormat("en-US", {
      notation: "compact",
      maximumFractionDigits: 1,
    }).format(amount);
  } catch {
    return val.toString();
  }
};

const KeyMetrics: NextPage = () => {
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient();

  // State for all swaps data
  const [allSwaps, setAllSwaps] = useState<SwapWithMarket[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadingProgress, setLoadingProgress] = useState<string>("");

  const isFetchingRef = useRef(false);
  const [shouldFetch, setShouldFetch] = useState(false);

  // Fetch all market IDs
  const { data: marketIds = [], error: marketIdsError, isLoading: isLoadingMarketIds } = useAllMarketIds();

  // Trigger fetch when component mounts or network changes
  useEffect(() => {
    if (targetNetwork && publicClient && marketIds.length > 0 && !isFetchingRef.current) {
      setShouldFetch(true);
    }
  }, [targetNetwork, publicClient, marketIds]);

  // Fetch all swaps and markets
  useEffect(() => {
    if (!shouldFetch || isFetchingRef.current || !targetNetwork || !publicClient || marketIds.length === 0) {
      return;
    }

    const fetchAllData = async () => {
      isFetchingRef.current = true;
      setIsLoading(true);
      setError(null);
      setLoadingProgress("Fetching market data...");

      try {
        const chainId = String(targetNetwork.id);
        const swapCore = (deployedContracts as any)[chainId]?.SwapCore;

        if (!swapCore?.address || !swapCore?.abi) {
          throw new Error("SwapCore contract not found for this network");
        }

        // Batch fetch market data (10 at a time with 100ms delay)
        const markets: Record<string, MarketData> = {};
        const batchSize = 10;
        for (let i = 0; i < marketIds.length; i += batchSize) {
          const batch = marketIds.slice(i, i + batchSize);
          const batchPromises = batch.map(marketId =>
            publicClient
              .readContract({
                address: swapCore.address,
                abi: swapCore.abi,
                functionName: "markets",
                args: [marketId],
              })
              .then(data => ({ marketId, data })),
          );

          const batchResults = await Promise.all(batchPromises);
          batchResults.forEach(({ marketId, data }) => {
            const processed = processMarketData(data);
            if (processed) {
              markets[marketId] = processed;
            }
          });

          setLoadingProgress(`Fetched ${Math.min(i + batchSize, marketIds.length)} / ${marketIds.length} markets...`);

          // Add delay between batches to avoid rate limiting
          if (i + batchSize < marketIds.length) {
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        }

        // Get all swap IDs
        setLoadingProgress("Fetching swap IDs...");
        const allSwapIds = await publicClient.readContract({
          address: swapCore.address,
          abi: swapCore.abi,
          functionName: "getAllSwapIds",
          args: [],
        });

        if (!allSwapIds || !Array.isArray(allSwapIds)) {
          setAllSwaps([]);
          return;
        }

        // Batch fetch swap positions (20 at a time with 50ms delay)
        setLoadingProgress("Fetching swap positions...");
        const swapsWithMarkets: SwapWithMarket[] = [];
        const swapBatchSize = 20;

        for (let i = 0; i < allSwapIds.length; i += swapBatchSize) {
          const batch = allSwapIds.slice(i, i + swapBatchSize);

          const batchPromises = batch.map(async (swapId: string) => {
            try {
              const swapData = await publicClient.readContract({
                address: swapCore.address,
                abi: swapCore.abi,
                functionName: "swapPositions",
                args: [swapId],
              });
              return { swapId, data: swapData };
            } catch (err) {
              console.log(`Failed to fetch swap ${swapId}:`, err);
              return { swapId, data: null };
            }
          });

          const batchResults = await Promise.all(batchPromises);

          batchResults.forEach(({ swapId, data }) => {
            const swapPosition = processSwapMap(data);
            if (swapPosition) {
              swapPosition.swapId = swapId.toString();
              const market = markets[swapPosition.marketId];
              if (market) {
                swapsWithMarkets.push({
                  swapId: swapId.toString(),
                  swap: swapPosition,
                  market,
                  marketId: swapPosition.marketId,
                });
              }
            }
          });

          setLoadingProgress(
            `Fetched ${Math.min(i + swapBatchSize, allSwapIds.length)} / ${allSwapIds.length} swaps...`,
          );

          // Add delay between batches
          if (i + swapBatchSize < allSwapIds.length) {
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        }

        setAllSwaps(swapsWithMarkets);
        setLoadingProgress("");
      } catch (err: any) {
        console.error("Error fetching swap data:", err);
        setError(err.message || "Failed to fetch swap data");
      } finally {
        setIsLoading(false);
        isFetchingRef.current = false;
        setShouldFetch(false);
      }
    };

    fetchAllData();
  }, [shouldFetch, targetNetwork, publicClient, marketIds]);

  // Apply the same filtering criteria as the swap list page
  const excludedAddresses = new Set([
    "0x2a41e78396aa7766f0f04637783e3b90a07f64f6",
    "0x616074f143306b4cefe272e546f73044e85c6d6d",
  ]);

  const cutoffDate = new Date("2025-10-23T00:00:00Z").getTime() / 1000;

  const filteredSwaps = allSwaps.filter(({ swap }) => {
    // Exclude swaps before cutoff date
    if (Number(swap.entryTimestamp) < cutoffDate) {
      return false;
    }

    // Exclude specific addresses
    if (excludedAddresses.has(swap.userAddress.toLowerCase())) {
      return false;
    }

    return true;
  });

  // Calculate key metrics
  const totalSwaps = filteredSwaps.length;
  const totalNotionalVolume = filteredSwaps.reduce((sum, { swap }) => sum + BigInt(swap.notionalAmount || 0n), 0n);
  const uniqueUsers = new Set(filteredSwaps.map(({ swap }) => swap.userAddress.toLowerCase())).size;
  const buyerMargin = filteredSwaps.reduce((sum, { swap }) => sum + BigInt(swap.collateralBalance || 0n), 0n);
  const averageSwapAmount = totalSwaps > 0 ? totalNotionalVolume / BigInt(totalSwaps) : 0n;

  // Calculate average buyer profit (only for swaps where buyer received money, netRecipient = 1)
  const profitableSwaps = filteredSwaps.filter(({ swap }) => swap.netRecipient === 1);
  const totalBuyerProfit = profitableSwaps.reduce((sum, { swap }) => sum + BigInt(swap.totalPaymentsMade || 0n), 0n);
  const averageBuyerProfit = profitableSwaps.length > 0 ? totalBuyerProfit / BigInt(profitableSwaps.length) : 0n;

  // Calculate average buyer loss (only for swaps where buyer owed money, netRecipient = 0)
  const losingSwaps = filteredSwaps.filter(({ swap }) => swap.netRecipient === 0);
  const totalBuyerLoss = losingSwaps.reduce((sum, { swap }) => sum + BigInt(swap.totalPaymentsMade || 0n), 0n);
  const averageBuyerLoss = losingSwaps.length > 0 ? totalBuyerLoss / BigInt(losingSwaps.length) : 0n;

  // Calculate Open Interest (active swaps only)
  const currentTimestamp = Math.floor(Date.now() / 1000);
  const openInterest = filteredSwaps
    .filter(({ swap, market }) => {
      const expirationTimestamp = Number(swap.entryTimestamp) + Number(market.swapTerm);
      return currentTimestamp < expirationTimestamp && !swap.settled;
    })
    .reduce((sum, { swap }) => sum + BigInt(swap.notionalAmount || 0n), 0n);

  // Calculate weekly volumes
  const week1Start = new Date("2025-10-23T00:00:00Z").getTime() / 1000;
  const week1End = new Date("2025-10-30T00:00:00Z").getTime() / 1000;
  const week2End = new Date("2025-11-06T00:00:00Z").getTime() / 1000;
  const week3End = new Date("2025-11-13T00:00:00Z").getTime() / 1000;
  const week4End = new Date("2025-11-20T00:00:00Z").getTime() / 1000;
  const week5End = new Date("2025-11-27T00:00:00Z").getTime() / 1000;
  const week6End = new Date("2025-12-04T00:00:00Z").getTime() / 1000;

  const week1Volume = filteredSwaps
    .filter(({ swap }) => {
      const timestamp = Number(swap.entryTimestamp);
      return timestamp >= week1Start && timestamp < week1End;
    })
    .reduce((sum, { swap }) => sum + BigInt(swap.notionalAmount || 0n), 0n);

  const week2Volume = filteredSwaps
    .filter(({ swap }) => {
      const timestamp = Number(swap.entryTimestamp);
      return timestamp >= week1End && timestamp < week2End;
    })
    .reduce((sum, { swap }) => sum + BigInt(swap.notionalAmount || 0n), 0n);

  const week3Volume = filteredSwaps
    .filter(({ swap }) => {
      const timestamp = Number(swap.entryTimestamp);
      return timestamp >= week2End && timestamp < week3End;
    })
    .reduce((sum, { swap }) => sum + BigInt(swap.notionalAmount || 0n), 0n);

  const week4Volume = filteredSwaps
    .filter(({ swap }) => {
      const timestamp = Number(swap.entryTimestamp);
      return timestamp >= week3End && timestamp < week4End;
    })
    .reduce((sum, { swap }) => sum + BigInt(swap.notionalAmount || 0n), 0n);

  const week5Volume = filteredSwaps
    .filter(({ swap }) => {
      const timestamp = Number(swap.entryTimestamp);
      return timestamp >= week4End && timestamp < week5End;
    })
    .reduce((sum, { swap }) => sum + BigInt(swap.notionalAmount || 0n), 0n);

  const week6Volume = filteredSwaps
    .filter(({ swap }) => {
      const timestamp = Number(swap.entryTimestamp);
      return timestamp >= week5End && timestamp < week6End;
    })
    .reduce((sum, { swap }) => sum + BigInt(swap.notionalAmount || 0n), 0n);

  // Calculate monthly volumes
  const octStart = new Date("2025-10-23T00:00:00Z").getTime() / 1000;
  const novStart = new Date("2025-11-01T00:00:00Z").getTime() / 1000;
  const decStart = new Date("2025-12-01T00:00:00Z").getTime() / 1000;
  const decEnd = new Date("2025-12-31T23:59:59Z").getTime() / 1000;

  const octVolume = filteredSwaps
    .filter(({ swap }) => {
      const timestamp = Number(swap.entryTimestamp);
      return timestamp >= octStart && timestamp < novStart;
    })
    .reduce((sum, { swap }) => sum + BigInt(swap.notionalAmount || 0n), 0n);

  const novVolume = filteredSwaps
    .filter(({ swap }) => {
      const timestamp = Number(swap.entryTimestamp);
      return timestamp >= novStart && timestamp < decStart;
    })
    .reduce((sum, { swap }) => sum + BigInt(swap.notionalAmount || 0n), 0n);

  const decVolume = filteredSwaps
    .filter(({ swap }) => {
      const timestamp = Number(swap.entryTimestamp);
      return timestamp >= decStart && timestamp <= decEnd;
    })
    .reduce((sum, { swap }) => sum + BigInt(swap.notionalAmount || 0n), 0n);

  // Calculate month-over-month growth percentages
  const novGrowth = octVolume > 0n ? ((Number(novVolume - octVolume) / Number(octVolume)) * 100).toFixed(1) : "N/A";
  const decGrowth = novVolume > 0n ? ((Number(decVolume - novVolume) / Number(novVolume)) * 100).toFixed(1) : "N/A";

  // Calculate week-over-week growth percentages
  const week2Growth =
    week1Volume > 0n ? ((Number(week2Volume - week1Volume) / Number(week1Volume)) * 100).toFixed(1) : "N/A";
  const week3Growth =
    week2Volume > 0n ? ((Number(week3Volume - week2Volume) / Number(week2Volume)) * 100).toFixed(1) : "N/A";
  const week4Growth =
    week3Volume > 0n ? ((Number(week4Volume - week3Volume) / Number(week3Volume)) * 100).toFixed(1) : "N/A";
  const week5Growth =
    week4Volume > 0n ? ((Number(week5Volume - week4Volume) / Number(week4Volume)) * 100).toFixed(1) : "N/A";
  const week6Growth =
    week5Volume > 0n ? ((Number(week6Volume - week5Volume) / Number(week5Volume)) * 100).toFixed(1) : "N/A";

  // Calculate weekly average buyer profit
  const week1ProfitableSwaps = filteredSwaps.filter(({ swap }) => {
    const timestamp = Number(swap.entryTimestamp);
    return timestamp >= week1Start && timestamp < week1End && swap.netRecipient === 1;
  });
  const week1AvgProfit =
    week1ProfitableSwaps.length > 0
      ? week1ProfitableSwaps.reduce((sum, { swap }) => sum + BigInt(swap.totalPaymentsMade || 0n), 0n) /
        BigInt(week1ProfitableSwaps.length)
      : 0n;

  const week2ProfitableSwaps = filteredSwaps.filter(({ swap }) => {
    const timestamp = Number(swap.entryTimestamp);
    return timestamp >= week1End && timestamp < week2End && swap.netRecipient === 1;
  });
  const week2AvgProfit =
    week2ProfitableSwaps.length > 0
      ? week2ProfitableSwaps.reduce((sum, { swap }) => sum + BigInt(swap.totalPaymentsMade || 0n), 0n) /
        BigInt(week2ProfitableSwaps.length)
      : 0n;

  const week3ProfitableSwaps = filteredSwaps.filter(({ swap }) => {
    const timestamp = Number(swap.entryTimestamp);
    return timestamp >= week2End && timestamp < week3End && swap.netRecipient === 1;
  });
  const week3AvgProfit =
    week3ProfitableSwaps.length > 0
      ? week3ProfitableSwaps.reduce((sum, { swap }) => sum + BigInt(swap.totalPaymentsMade || 0n), 0n) /
        BigInt(week3ProfitableSwaps.length)
      : 0n;

  const week4ProfitableSwaps = filteredSwaps.filter(({ swap }) => {
    const timestamp = Number(swap.entryTimestamp);
    return timestamp >= week3End && timestamp < week4End && swap.netRecipient === 1;
  });
  const week4AvgProfit =
    week4ProfitableSwaps.length > 0
      ? week4ProfitableSwaps.reduce((sum, { swap }) => sum + BigInt(swap.totalPaymentsMade || 0n), 0n) /
        BigInt(week4ProfitableSwaps.length)
      : 0n;

  // Calculate week-over-week growth for average buyer profit
  const week2ProfitGrowth =
    week1AvgProfit > 0n ? ((Number(week2AvgProfit - week1AvgProfit) / Number(week1AvgProfit)) * 100).toFixed(1) : "N/A";
  const week3ProfitGrowth =
    week2AvgProfit > 0n ? ((Number(week3AvgProfit - week2AvgProfit) / Number(week2AvgProfit)) * 100).toFixed(1) : "N/A";
  const week4ProfitGrowth =
    week3AvgProfit > 0n ? ((Number(week4AvgProfit - week3AvgProfit) / Number(week3AvgProfit)) * 100).toFixed(1) : "N/A";

  const week5ProfitableSwaps = filteredSwaps.filter(({ swap }) => {
    const timestamp = Number(swap.entryTimestamp);
    return timestamp >= week4End && timestamp < week5End && swap.netRecipient === 1;
  });
  const week5AvgProfit =
    week5ProfitableSwaps.length > 0
      ? week5ProfitableSwaps.reduce((sum, { swap }) => sum + BigInt(swap.totalPaymentsMade || 0n), 0n) /
        BigInt(week5ProfitableSwaps.length)
      : 0n;

  const week6ProfitableSwaps = filteredSwaps.filter(({ swap }) => {
    const timestamp = Number(swap.entryTimestamp);
    return timestamp >= week5End && timestamp < week6End && swap.netRecipient === 1;
  });
  const week6AvgProfit =
    week6ProfitableSwaps.length > 0
      ? week6ProfitableSwaps.reduce((sum, { swap }) => sum + BigInt(swap.totalPaymentsMade || 0n), 0n) /
        BigInt(week6ProfitableSwaps.length)
      : 0n;

  const week5ProfitGrowth =
    week4AvgProfit > 0n ? ((Number(week5AvgProfit - week4AvgProfit) / Number(week4AvgProfit)) * 100).toFixed(1) : "N/A";
  const week6ProfitGrowth =
    week5AvgProfit > 0n ? ((Number(week6AvgProfit - week5AvgProfit) / Number(week5AvgProfit)) * 100).toFixed(1) : "N/A";

  // Calculate weekly average buyer loss
  const week1LosingSwaps = filteredSwaps.filter(({ swap }) => {
    const timestamp = Number(swap.entryTimestamp);
    return timestamp >= week1Start && timestamp < week1End && swap.netRecipient === 0;
  });
  const week1AvgLoss =
    week1LosingSwaps.length > 0
      ? week1LosingSwaps.reduce((sum, { swap }) => sum + BigInt(swap.totalPaymentsMade || 0n), 0n) /
        BigInt(week1LosingSwaps.length)
      : 0n;

  const week2LosingSwaps = filteredSwaps.filter(({ swap }) => {
    const timestamp = Number(swap.entryTimestamp);
    return timestamp >= week1End && timestamp < week2End && swap.netRecipient === 0;
  });
  const week2AvgLoss =
    week2LosingSwaps.length > 0
      ? week2LosingSwaps.reduce((sum, { swap }) => sum + BigInt(swap.totalPaymentsMade || 0n), 0n) /
        BigInt(week2LosingSwaps.length)
      : 0n;

  const week3LosingSwaps = filteredSwaps.filter(({ swap }) => {
    const timestamp = Number(swap.entryTimestamp);
    return timestamp >= week2End && timestamp < week3End && swap.netRecipient === 0;
  });
  const week3AvgLoss =
    week3LosingSwaps.length > 0
      ? week3LosingSwaps.reduce((sum, { swap }) => sum + BigInt(swap.totalPaymentsMade || 0n), 0n) /
        BigInt(week3LosingSwaps.length)
      : 0n;

  const week4LosingSwaps = filteredSwaps.filter(({ swap }) => {
    const timestamp = Number(swap.entryTimestamp);
    return timestamp >= week3End && timestamp < week4End && swap.netRecipient === 0;
  });
  const week4AvgLoss =
    week4LosingSwaps.length > 0
      ? week4LosingSwaps.reduce((sum, { swap }) => sum + BigInt(swap.totalPaymentsMade || 0n), 0n) /
        BigInt(week4LosingSwaps.length)
      : 0n;

  // Calculate week-over-week growth for average buyer loss
  const week2LossGrowth =
    week1AvgLoss > 0n ? ((Number(week2AvgLoss - week1AvgLoss) / Number(week1AvgLoss)) * 100).toFixed(1) : "N/A";
  const week3LossGrowth =
    week2AvgLoss > 0n ? ((Number(week3AvgLoss - week2AvgLoss) / Number(week2AvgLoss)) * 100).toFixed(1) : "N/A";
  const week4LossGrowth =
    week3AvgLoss > 0n ? ((Number(week4AvgLoss - week3AvgLoss) / Number(week3AvgLoss)) * 100).toFixed(1) : "N/A";

  const week5LosingSwaps = filteredSwaps.filter(({ swap }) => {
    const timestamp = Number(swap.entryTimestamp);
    return timestamp >= week4End && timestamp < week5End && swap.netRecipient === 0;
  });
  const week5AvgLoss =
    week5LosingSwaps.length > 0
      ? week5LosingSwaps.reduce((sum, { swap }) => sum + BigInt(swap.totalPaymentsMade || 0n), 0n) /
        BigInt(week5LosingSwaps.length)
      : 0n;

  const week6LosingSwaps = filteredSwaps.filter(({ swap }) => {
    const timestamp = Number(swap.entryTimestamp);
    return timestamp >= week5End && timestamp < week6End && swap.netRecipient === 0;
  });
  const week6AvgLoss =
    week6LosingSwaps.length > 0
      ? week6LosingSwaps.reduce((sum, { swap }) => sum + BigInt(swap.totalPaymentsMade || 0n), 0n) /
        BigInt(week6LosingSwaps.length)
      : 0n;

  const week5LossGrowth =
    week4AvgLoss > 0n ? ((Number(week5AvgLoss - week4AvgLoss) / Number(week4AvgLoss)) * 100).toFixed(1) : "N/A";
  const week6LossGrowth =
    week5AvgLoss > 0n ? ((Number(week6AvgLoss - week5AvgLoss) / Number(week5AvgLoss)) * 100).toFixed(1) : "N/A";

  return (
    <div className="flex items-center flex-col flex-grow pt-10">
      <div className="px-5 w-full max-w-4xl">
        <div className="flex justify-between items-center mb-6">
          <h1 className="text-4xl font-bold">Key Metrics</h1>
          <Link href="/tools" className="btn btn-sm btn-primary">
            ← Back to Tools
          </Link>
        </div>

        {/* Loading State */}
        {isLoading && (
          <div className="flex flex-col items-center justify-center py-12">
            <span className="loading loading-spinner loading-lg"></span>
            {loadingProgress && <p className="mt-4 text-sm text-gray-600">{loadingProgress}</p>}
          </div>
        )}

        {/* Error State */}
        {error && (
          <div className="alert alert-error">
            <span>Error: {error}</span>
          </div>
        )}

        {/* Market IDs Error */}
        {marketIdsError && (
          <div className="alert alert-error">
            <span>Error fetching market IDs: {marketIdsError.message}</span>
          </div>
        )}

        {/* Loading Market IDs */}
        {isLoadingMarketIds && (
          <div className="alert alert-info">
            <span>Loading market IDs...</span>
          </div>
        )}

        {/* Metrics Display */}
        {!isLoading && !error && !isLoadingMarketIds && (
          <div className="card bg-base-100 shadow-xl">
            <div className="card-body">
              <h2 className="card-title text-2xl mb-4">Summary Statistics</h2>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
                <div className="stat bg-base-200 rounded-lg p-4">
                  <div className="stat-title">Total Swaps</div>
                  <div className="stat-value text-primary">{totalSwaps.toLocaleString()}</div>
                  <div className="stat-desc whitespace-normal">
                    Excludes swaps before Oct 23, 2025 and excluded addresses
                  </div>
                </div>

                <div className="stat bg-base-200 rounded-lg p-4">
                  <div className="stat-title">Total Notional Volume</div>
                  <div className="stat-value text-primary">${formatSwapNotional(totalNotionalVolume)}</div>
                  <div className="stat-desc whitespace-normal">Sum of all notional amounts (USDC)</div>
                </div>

                <div className="stat bg-base-200 rounded-lg p-4">
                  <div className="stat-title">Open Interest</div>
                  <div className="stat-value text-success">${formatSwapNotional(openInterest)}</div>
                  <div className="stat-desc whitespace-normal">Active swaps (not yet expired or settled)</div>
                </div>

                <div className="stat bg-base-200 rounded-lg p-4">
                  <div className="stat-title">Buyer Margin</div>
                  <div className="stat-value text-primary">${formatSwapNotional(buyerMargin)}</div>
                  <div className="stat-desc whitespace-normal">Sum of all collateral balances (USDC)</div>
                </div>

                <div className="stat bg-base-200 rounded-lg p-4">
                  <div className="stat-title">Unique Users</div>
                  <div className="stat-value text-accent">{uniqueUsers.toLocaleString()}</div>
                  <div className="stat-desc whitespace-normal">Distinct wallet addresses</div>
                </div>

                <div className="stat bg-base-200 rounded-lg p-4">
                  <div className="stat-title">Average Swap Amount</div>
                  <div className="stat-value text-primary">${formatSwapNotional(averageSwapAmount)}</div>
                  <div className="stat-desc whitespace-normal">Mean notional amount per swap (USDC)</div>
                </div>

                <div className="stat bg-base-200 rounded-lg p-4">
                  <div className="stat-title">Average Buyer Profit</div>
                  <div className="stat-value text-success">${formatSwapNotional(averageBuyerProfit)}</div>
                  <div className="stat-desc whitespace-normal">
                    Mean profit for {profitableSwaps.length} profitable swaps (netRecipient = 1)
                  </div>
                </div>

                <div className="stat bg-base-200 rounded-lg p-4">
                  <div className="stat-title">Average Buyer Loss</div>
                  <div className="stat-value text-error">${formatSwapNotional(averageBuyerLoss)}</div>
                  <div className="stat-desc whitespace-normal">
                    Mean loss for {losingSwaps.length} losing swaps (netRecipient = 0)
                  </div>
                </div>

                <div className="stat bg-base-200 rounded-lg p-4">
                  <div className="stat-title">Profitable Buyer Swaps</div>
                  <div className="stat-value text-success">{profitableSwaps.length.toLocaleString()}</div>
                  <div className="stat-desc whitespace-normal">Swaps where buyer received money (netRecipient = 1)</div>
                </div>

                <div className="stat bg-base-200 rounded-lg p-4">
                  <div className="stat-title">Losing Buyer Swaps</div>
                  <div className="stat-value text-error">{losingSwaps.length.toLocaleString()}</div>
                  <div className="stat-desc whitespace-normal">Swaps where buyer owed money (netRecipient = 0)</div>
                </div>
              </div>

              <div className="divider"></div>

              <h2 className="card-title text-2xl mb-4">Weekly Notional Swap Volume</h2>

              {/* Chart Visualization */}
              <div className="bg-base-200 p-6 rounded-lg mb-6">
                <div className="flex justify-center">
                  <svg width="100%" height="300" viewBox="0 0 800 300" className="overflow-visible">
                    {(() => {
                      const volumes = [week1Volume, week2Volume, week3Volume, week4Volume, week5Volume, week6Volume];
                      const maxVolume = volumes.reduce((max, vol) => (Number(vol) > Number(max) ? vol : max), 0n);
                      const chartHeight = 240;
                      const chartWidth = 700;
                      const barWidth = 100;
                      const gap = 16;
                      const startX = 50;

                      return (
                        <>
                          {/* Y-axis labels */}
                          <text x="10" y="30" fontSize="12" fill="currentColor" opacity="0.6">
                            {maxVolume > 0n ? `$${formatSwapNotional(maxVolume)}` : "$0"}
                          </text>
                          <text x="10" y="150" fontSize="12" fill="currentColor" opacity="0.6">
                            {maxVolume > 0n ? `$${formatSwapNotional(maxVolume / 2n)}` : "$0"}
                          </text>
                          <text x="10" y="270" fontSize="12" fill="currentColor" opacity="0.6">
                            $0
                          </text>

                          {/* Grid lines */}
                          <line
                            x1={startX}
                            y1="20"
                            x2={startX + chartWidth}
                            y2="20"
                            stroke="currentColor"
                            strokeOpacity="0.1"
                          />
                          <line
                            x1={startX}
                            y1="140"
                            x2={startX + chartWidth}
                            y2="140"
                            stroke="currentColor"
                            strokeOpacity="0.1"
                          />
                          <line
                            x1={startX}
                            y1="260"
                            x2={startX + chartWidth}
                            y2="260"
                            stroke="currentColor"
                            strokeOpacity="0.2"
                          />

                          {/* Bars */}
                          {volumes.map((volume, index) => {
                            const barHeight = maxVolume > 0n ? (Number(volume) / Number(maxVolume)) * chartHeight : 0;
                            const x = startX + index * (barWidth + gap);
                            const y = 260 - barHeight;

                            // Get WoW growth for this week
                            const growthValues = [
                              null,
                              week2Growth,
                              week3Growth,
                              week4Growth,
                              week5Growth,
                              week6Growth,
                            ];
                            const growth = growthValues[index];

                            return (
                              <g key={index}>
                                {/* Bar */}
                                <rect
                                  x={x}
                                  y={y}
                                  width={barWidth}
                                  height={barHeight}
                                  fill="currentColor"
                                  opacity="0.7"
                                  className="text-primary"
                                />
                                {/* Value label on top of bar */}
                                {volume > 0n && (
                                  <text
                                    x={x + barWidth / 2}
                                    y={y - 5}
                                    fontSize="16"
                                    fill="currentColor"
                                    textAnchor="middle"
                                    fontWeight="700"
                                  >
                                    ${formatSwapNotional(volume)}
                                  </text>
                                )}
                                {/* WoW growth label (below value, above bar) */}
                                {growth && growth !== "N/A" && volume > 0n && (
                                  <text
                                    x={x + barWidth / 2}
                                    y={y - 24}
                                    fontSize="14"
                                    textAnchor="middle"
                                    fontWeight="700"
                                    className={Number(growth) >= 0 ? "fill-success" : "fill-error"}
                                  >
                                    {Number(growth) >= 0 ? "↑" : "↓"} {Math.abs(Number(growth))}%
                                  </text>
                                )}
                                {/* Week label */}
                                <text
                                  x={x + barWidth / 2}
                                  y="285"
                                  fontSize="12"
                                  fill="currentColor"
                                  textAnchor="middle"
                                  opacity="0.7"
                                >
                                  Week {index + 1}
                                </text>
                              </g>
                            );
                          })}
                        </>
                      );
                    })()}
                  </svg>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                <div className="stat bg-base-200 rounded-lg p-4">
                  <div className="stat-title">Week 1 (Oct 23-29)</div>
                  <div className="stat-value text-primary">${formatSwapNotional(week1Volume)}</div>
                  <div className="stat-desc whitespace-normal">Baseline week</div>
                </div>

                <div className="stat bg-base-200 rounded-lg p-4">
                  <div className="stat-title">Week 2 (Oct 30 - Nov 5)</div>
                  <div className="stat-value text-primary">${formatSwapNotional(week2Volume)}</div>
                  <div className="stat-desc whitespace-normal">
                    {week2Growth !== "N/A" && (
                      <span
                        className={`text-lg font-semibold ${Number(week2Growth) >= 0 ? "text-success" : "text-error"}`}
                      >
                        {Number(week2Growth) >= 0 ? "↑" : "↓"} {Math.abs(Number(week2Growth))}% WoW
                      </span>
                    )}
                    {week2Growth === "N/A" && "N/A"}
                  </div>
                </div>

                <div className="stat bg-base-200 rounded-lg p-4">
                  <div className="stat-title">Week 3 (Nov 6-12)</div>
                  <div className="stat-value text-primary">${formatSwapNotional(week3Volume)}</div>
                  <div className="stat-desc whitespace-normal">
                    {week3Growth !== "N/A" && (
                      <span
                        className={`text-lg font-semibold ${Number(week3Growth) >= 0 ? "text-success" : "text-error"}`}
                      >
                        {Number(week3Growth) >= 0 ? "↑" : "↓"} {Math.abs(Number(week3Growth))}% WoW
                      </span>
                    )}
                    {week3Growth === "N/A" && "N/A"}
                  </div>
                </div>

                <div className="stat bg-base-200 rounded-lg p-4">
                  <div className="stat-title">Week 4 (Nov 13-19)</div>
                  <div className="stat-value text-primary">${formatSwapNotional(week4Volume)}</div>
                  <div className="stat-desc whitespace-normal">
                    {week4Growth !== "N/A" && (
                      <span
                        className={`text-lg font-semibold ${Number(week4Growth) >= 0 ? "text-success" : "text-error"}`}
                      >
                        {Number(week4Growth) >= 0 ? "↑" : "↓"} {Math.abs(Number(week4Growth))}% WoW
                      </span>
                    )}
                    {week4Growth === "N/A" && "N/A"}
                  </div>
                </div>

                <div className="stat bg-base-200 rounded-lg p-4">
                  <div className="stat-title">Week 5 (Nov 20-26)</div>
                  <div className="stat-value text-primary">${formatSwapNotional(week5Volume)}</div>
                  <div className="stat-desc whitespace-normal">
                    {week5Growth !== "N/A" && (
                      <span
                        className={`text-lg font-semibold ${Number(week5Growth) >= 0 ? "text-success" : "text-error"}`}
                      >
                        {Number(week5Growth) >= 0 ? "↑" : "↓"} {Math.abs(Number(week5Growth))}% WoW
                      </span>
                    )}
                    {week5Growth === "N/A" && "N/A"}
                  </div>
                </div>

                <div className="stat bg-base-200 rounded-lg p-4">
                  <div className="stat-title">Week 6 (Nov 27 - Dec 3)</div>
                  <div className="stat-value text-primary">${formatSwapNotional(week6Volume)}</div>
                  <div className="stat-desc whitespace-normal">
                    {week6Growth !== "N/A" && (
                      <span
                        className={`text-lg font-semibold ${Number(week6Growth) >= 0 ? "text-success" : "text-error"}`}
                      >
                        {Number(week6Growth) >= 0 ? "↑" : "↓"} {Math.abs(Number(week6Growth))}% WoW
                      </span>
                    )}
                    {week6Growth === "N/A" && "N/A"}
                  </div>
                </div>
              </div>

              <div className="divider"></div>

              <h2 className="card-title text-2xl mb-4">Monthly Notional Swap Volume</h2>

              {/* Monthly Chart Visualization */}
              <div className="bg-base-200 p-6 rounded-lg mb-6">
                <div className="flex justify-center">
                  <svg width="100%" height="300" viewBox="0 0 500 300" className="overflow-visible">
                    {(() => {
                      const volumes = [octVolume, novVolume, decVolume];
                      const maxVolume = volumes.reduce((max, vol) => (Number(vol) > Number(max) ? vol : max), 0n);
                      const chartHeight = 240;
                      const chartWidth = 400;
                      const barWidth = 100;
                      const gap = 32;
                      const startX = 50;

                      return (
                        <>
                          {/* Y-axis labels */}
                          <text x="10" y="30" fontSize="12" fill="currentColor" opacity="0.6">
                            {maxVolume > 0n ? `$${formatSwapNotional(maxVolume)}` : "$0"}
                          </text>
                          <text x="10" y="150" fontSize="12" fill="currentColor" opacity="0.6">
                            {maxVolume > 0n ? `$${formatSwapNotional(maxVolume / 2n)}` : "$0"}
                          </text>
                          <text x="10" y="270" fontSize="12" fill="currentColor" opacity="0.6">
                            $0
                          </text>

                          {/* Grid lines */}
                          <line
                            x1={startX}
                            y1="20"
                            x2={startX + chartWidth}
                            y2="20"
                            stroke="currentColor"
                            strokeOpacity="0.1"
                          />
                          <line
                            x1={startX}
                            y1="140"
                            x2={startX + chartWidth}
                            y2="140"
                            stroke="currentColor"
                            strokeOpacity="0.1"
                          />
                          <line
                            x1={startX}
                            y1="260"
                            x2={startX + chartWidth}
                            y2="260"
                            stroke="currentColor"
                            strokeOpacity="0.2"
                          />

                          {/* Bars */}
                          {volumes.map((volume, index) => {
                            const barHeight = maxVolume > 0n ? (Number(volume) / Number(maxVolume)) * chartHeight : 0;
                            const x = startX + index * (barWidth + gap);
                            const y = 260 - barHeight;

                            // Get MoM growth for this month
                            const growthValues = [null, novGrowth, decGrowth];
                            const growth = growthValues[index];

                            const monthLabels = ["Oct", "Nov", "Dec"];

                            return (
                              <g key={index}>
                                {/* Bar */}
                                <rect
                                  x={x}
                                  y={y}
                                  width={barWidth}
                                  height={barHeight}
                                  fill="currentColor"
                                  opacity="0.7"
                                  className="text-primary"
                                />
                                {/* Value label on top of bar */}
                                {volume > 0n && (
                                  <text
                                    x={x + barWidth / 2}
                                    y={y - 5}
                                    fontSize="16"
                                    fill="currentColor"
                                    textAnchor="middle"
                                    fontWeight="700"
                                  >
                                    ${formatSwapNotional(volume)}
                                  </text>
                                )}
                                {/* MoM growth label (below value, above bar) */}
                                {growth && growth !== "N/A" && volume > 0n && (
                                  <text
                                    x={x + barWidth / 2}
                                    y={y - 24}
                                    fontSize="14"
                                    textAnchor="middle"
                                    fontWeight="700"
                                    className={Number(growth) >= 0 ? "fill-success" : "fill-error"}
                                  >
                                    {Number(growth) >= 0 ? "↑" : "↓"} {Math.abs(Number(growth))}%
                                  </text>
                                )}
                                {/* Month label */}
                                <text
                                  x={x + barWidth / 2}
                                  y="285"
                                  fontSize="12"
                                  fill="currentColor"
                                  textAnchor="middle"
                                  opacity="0.7"
                                >
                                  {monthLabels[index]}
                                </text>
                              </g>
                            );
                          })}
                        </>
                      );
                    })()}
                  </svg>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-6">
                <div className="stat bg-base-200 rounded-lg p-4">
                  <div className="stat-title">October (23-31)</div>
                  <div className="stat-value text-primary">${formatSwapNotional(octVolume)}</div>
                  <div className="stat-desc whitespace-normal">Baseline month</div>
                </div>

                <div className="stat bg-base-200 rounded-lg p-4">
                  <div className="stat-title">November</div>
                  <div className="stat-value text-primary">${formatSwapNotional(novVolume)}</div>
                  <div className="stat-desc whitespace-normal">
                    {novGrowth !== "N/A" && (
                      <span
                        className={`text-lg font-semibold ${Number(novGrowth) >= 0 ? "text-success" : "text-error"}`}
                      >
                        {Number(novGrowth) >= 0 ? "↑" : "↓"} {Math.abs(Number(novGrowth))}% MoM
                      </span>
                    )}
                    {novGrowth === "N/A" && "N/A"}
                  </div>
                </div>

                <div className="stat bg-base-200 rounded-lg p-4">
                  <div className="stat-title">December</div>
                  <div className="stat-value text-primary">${formatSwapNotional(decVolume)}</div>
                  <div className="stat-desc whitespace-normal">
                    {decGrowth !== "N/A" && (
                      <span
                        className={`text-lg font-semibold ${Number(decGrowth) >= 0 ? "text-success" : "text-error"}`}
                      >
                        {Number(decGrowth) >= 0 ? "↑" : "↓"} {Math.abs(Number(decGrowth))}% MoM
                      </span>
                    )}
                    {decGrowth === "N/A" && "N/A"}
                  </div>
                </div>
              </div>

              <div className="divider"></div>

              <h2 className="card-title text-2xl mb-4">Average Buyer Profit by Week</h2>

              {/* Average Buyer Profit Chart */}
              <div className="bg-base-200 p-6 rounded-lg mb-6">
                <div className="flex justify-center">
                  <svg width="100%" height="300" viewBox="0 0 800 300" className="overflow-visible">
                    {(() => {
                      const profits = [
                        week1AvgProfit,
                        week2AvgProfit,
                        week3AvgProfit,
                        week4AvgProfit,
                        week5AvgProfit,
                        week6AvgProfit,
                      ];
                      const maxProfit = profits.reduce((max, prof) => (Number(prof) > Number(max) ? prof : max), 0n);
                      const chartHeight = 240;
                      const chartWidth = 700;
                      const barWidth = 100;
                      const gap = 16;
                      const startX = 50;

                      return (
                        <>
                          {/* Y-axis labels */}
                          <text x="10" y="30" fontSize="12" fill="currentColor" opacity="0.6">
                            {maxProfit > 0n ? `$${formatSwapNotional(maxProfit)}` : "$0"}
                          </text>
                          <text x="10" y="150" fontSize="12" fill="currentColor" opacity="0.6">
                            {maxProfit > 0n ? `$${formatSwapNotional(maxProfit / 2n)}` : "$0"}
                          </text>
                          <text x="10" y="270" fontSize="12" fill="currentColor" opacity="0.6">
                            $0
                          </text>

                          {/* Grid lines */}
                          <line
                            x1={startX}
                            y1="20"
                            x2={startX + chartWidth}
                            y2="20"
                            stroke="currentColor"
                            strokeOpacity="0.1"
                          />
                          <line
                            x1={startX}
                            y1="140"
                            x2={startX + chartWidth}
                            y2="140"
                            stroke="currentColor"
                            strokeOpacity="0.1"
                          />
                          <line
                            x1={startX}
                            y1="260"
                            x2={startX + chartWidth}
                            y2="260"
                            stroke="currentColor"
                            strokeOpacity="0.2"
                          />

                          {/* Bars */}
                          {profits.map((profit, index) => {
                            const barHeight = maxProfit > 0n ? (Number(profit) / Number(maxProfit)) * chartHeight : 0;
                            const x = startX + index * (barWidth + gap);
                            const y = 260 - barHeight;

                            // Get WoW growth for this week
                            const growthValues = [
                              null,
                              week2ProfitGrowth,
                              week3ProfitGrowth,
                              week4ProfitGrowth,
                              week5ProfitGrowth,
                              week6ProfitGrowth,
                            ];
                            const growth = growthValues[index];

                            return (
                              <g key={index}>
                                {/* Bar */}
                                <rect
                                  x={x}
                                  y={y}
                                  width={barWidth}
                                  height={barHeight}
                                  fill="currentColor"
                                  opacity="0.7"
                                  className="text-success"
                                />
                                {/* Value label on top of bar */}
                                {profit > 0n && (
                                  <text
                                    x={x + barWidth / 2}
                                    y={y - 5}
                                    fontSize="16"
                                    fill="currentColor"
                                    textAnchor="middle"
                                    fontWeight="700"
                                  >
                                    ${formatSwapNotional(profit)}
                                  </text>
                                )}
                                {/* WoW growth label (below value, above bar) */}
                                {growth && growth !== "N/A" && profit > 0n && (
                                  <text
                                    x={x + barWidth / 2}
                                    y={y - 24}
                                    fontSize="14"
                                    textAnchor="middle"
                                    fontWeight="700"
                                    className={Number(growth) >= 0 ? "fill-success" : "fill-error"}
                                  >
                                    {Number(growth) >= 0 ? "↑" : "↓"} {Math.abs(Number(growth))}%
                                  </text>
                                )}
                                {/* Week label */}
                                <text
                                  x={x + barWidth / 2}
                                  y="285"
                                  fontSize="12"
                                  fill="currentColor"
                                  textAnchor="middle"
                                  opacity="0.7"
                                >
                                  Week {index + 1}
                                </text>
                              </g>
                            );
                          })}
                        </>
                      );
                    })()}
                  </svg>
                </div>
              </div>

              <div className="alert alert-info mb-6">
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  fill="none"
                  viewBox="0 0 24 24"
                  className="stroke-current shrink-0 w-6 h-6"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="2"
                    d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                  ></path>
                </svg>
                <span>
                  Average buyer profit is calculated only for profitable swaps (netRecipient = 1) in each week. WoW
                  growth shows the percentage change in average profit compared to the previous week.
                </span>
              </div>

              <div className="divider"></div>

              <h2 className="card-title text-2xl mb-4">Average Buyer Loss by Week</h2>

              {/* Average Buyer Loss Chart */}
              <div className="bg-base-200 p-6 rounded-lg mb-6">
                <div className="flex justify-center">
                  <svg width="100%" height="300" viewBox="0 0 800 300" className="overflow-visible">
                    {(() => {
                      const losses = [
                        week1AvgLoss,
                        week2AvgLoss,
                        week3AvgLoss,
                        week4AvgLoss,
                        week5AvgLoss,
                        week6AvgLoss,
                      ];
                      const maxLoss = losses.reduce((max, loss) => (Number(loss) > Number(max) ? loss : max), 0n);
                      const chartHeight = 240;
                      const chartWidth = 700;
                      const barWidth = 100;
                      const gap = 16;
                      const startX = 50;

                      return (
                        <>
                          {/* Y-axis labels */}
                          <text x="10" y="30" fontSize="12" fill="currentColor" opacity="0.6">
                            {maxLoss > 0n ? `$${formatSwapNotional(maxLoss)}` : "$0"}
                          </text>
                          <text x="10" y="150" fontSize="12" fill="currentColor" opacity="0.6">
                            {maxLoss > 0n ? `$${formatSwapNotional(maxLoss / 2n)}` : "$0"}
                          </text>
                          <text x="10" y="270" fontSize="12" fill="currentColor" opacity="0.6">
                            $0
                          </text>

                          {/* Grid lines */}
                          <line
                            x1={startX}
                            y1="20"
                            x2={startX + chartWidth}
                            y2="20"
                            stroke="currentColor"
                            strokeOpacity="0.1"
                          />
                          <line
                            x1={startX}
                            y1="140"
                            x2={startX + chartWidth}
                            y2="140"
                            stroke="currentColor"
                            strokeOpacity="0.1"
                          />
                          <line
                            x1={startX}
                            y1="260"
                            x2={startX + chartWidth}
                            y2="260"
                            stroke="currentColor"
                            strokeOpacity="0.2"
                          />

                          {/* Bars */}
                          {losses.map((loss, index) => {
                            const barHeight = maxLoss > 0n ? (Number(loss) / Number(maxLoss)) * chartHeight : 0;
                            const x = startX + index * (barWidth + gap);
                            const y = 260 - barHeight;

                            // Get WoW growth for this week
                            const growthValues = [
                              null,
                              week2LossGrowth,
                              week3LossGrowth,
                              week4LossGrowth,
                              week5LossGrowth,
                              week6LossGrowth,
                            ];
                            const growth = growthValues[index];

                            return (
                              <g key={index}>
                                {/* Bar */}
                                <rect
                                  x={x}
                                  y={y}
                                  width={barWidth}
                                  height={barHeight}
                                  fill="currentColor"
                                  opacity="0.7"
                                  className="text-error"
                                />
                                {/* Value label on top of bar */}
                                {loss > 0n && (
                                  <text
                                    x={x + barWidth / 2}
                                    y={y - 5}
                                    fontSize="16"
                                    fill="currentColor"
                                    textAnchor="middle"
                                    fontWeight="700"
                                  >
                                    ${formatSwapNotional(loss)}
                                  </text>
                                )}
                                {/* WoW growth label (below value, above bar) */}
                                {growth && growth !== "N/A" && loss > 0n && (
                                  <text
                                    x={x + barWidth / 2}
                                    y={y - 24}
                                    fontSize="14"
                                    textAnchor="middle"
                                    fontWeight="700"
                                    className={Number(growth) >= 0 ? "fill-error" : "fill-success"}
                                  >
                                    {Number(growth) >= 0 ? "↑" : "↓"} {Math.abs(Number(growth))}%
                                  </text>
                                )}
                                {/* Week label */}
                                <text
                                  x={x + barWidth / 2}
                                  y="285"
                                  fontSize="12"
                                  fill="currentColor"
                                  textAnchor="middle"
                                  opacity="0.7"
                                >
                                  Week {index + 1}
                                </text>
                              </g>
                            );
                          })}
                        </>
                      );
                    })()}
                  </svg>
                </div>
              </div>

              <div className="alert alert-warning mb-6">
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className="stroke-current shrink-0 h-6 w-6"
                  fill="none"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="2"
                    d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
                  />
                </svg>
                <span>
                  Average buyer loss is calculated only for losing swaps (netRecipient = 0) in each week. WoW growth
                  shows the percentage change in average loss compared to the previous week. Note: Increasing loss is
                  shown in red (↑), decreasing loss in green (↓).
                </span>
              </div>

              <div className="divider"></div>

              <h2 className="card-title text-2xl mb-4">Buyer Swaps by Outcome (Profit vs Loss)</h2>

              {/* Stacked Bar Chart for Profitable vs Losing Swaps */}
              <div className="bg-base-200 p-6 rounded-lg mb-6">
                <div className="flex justify-center">
                  <svg width="100%" height="300" viewBox="0 0 800 300" className="overflow-visible">
                    {(() => {
                      const profitableCounts = [
                        week1ProfitableSwaps.length,
                        week2ProfitableSwaps.length,
                        week3ProfitableSwaps.length,
                        week4ProfitableSwaps.length,
                        week5ProfitableSwaps.length,
                        week6ProfitableSwaps.length,
                      ];
                      const losingCounts = [
                        week1LosingSwaps.length,
                        week2LosingSwaps.length,
                        week3LosingSwaps.length,
                        week4LosingSwaps.length,
                        week5LosingSwaps.length,
                        week6LosingSwaps.length,
                      ];
                      const totalCounts = profitableCounts.map((p, i) => p + losingCounts[i]);
                      const maxCount = Math.max(...totalCounts);
                      const chartHeight = 240;
                      const chartWidth = 700;
                      const barWidth = 100;
                      const gap = 16;
                      const startX = 50;

                      return (
                        <>
                          {/* Y-axis labels */}
                          <text x="10" y="30" fontSize="12" fill="currentColor" opacity="0.6">
                            {maxCount}
                          </text>
                          <text x="10" y="150" fontSize="12" fill="currentColor" opacity="0.6">
                            {Math.floor(maxCount / 2)}
                          </text>
                          <text x="10" y="270" fontSize="12" fill="currentColor" opacity="0.6">
                            0
                          </text>

                          {/* Grid lines */}
                          <line
                            x1={startX}
                            y1="20"
                            x2={startX + chartWidth}
                            y2="20"
                            stroke="currentColor"
                            strokeOpacity="0.1"
                          />
                          <line
                            x1={startX}
                            y1="140"
                            x2={startX + chartWidth}
                            y2="140"
                            stroke="currentColor"
                            strokeOpacity="0.1"
                          />
                          <line
                            x1={startX}
                            y1="260"
                            x2={startX + chartWidth}
                            y2="260"
                            stroke="currentColor"
                            strokeOpacity="0.2"
                          />

                          {/* Stacked Bars */}
                          {totalCounts.map((totalCount, index) => {
                            const x = startX + index * (barWidth + gap);
                            const totalBarHeight = maxCount > 0 ? (totalCount / maxCount) * chartHeight : 0;
                            const profitableHeight =
                              maxCount > 0 ? (profitableCounts[index] / maxCount) * chartHeight : 0;
                            const losingHeight = maxCount > 0 ? (losingCounts[index] / maxCount) * chartHeight : 0;

                            const profitableY = 260 - totalBarHeight;
                            const losingY = profitableY + profitableHeight;

                            // Calculate percentages
                            const profitablePercent =
                              totalCount > 0 ? ((profitableCounts[index] / totalCount) * 100).toFixed(0) : "0";
                            const losingPercent =
                              totalCount > 0 ? ((losingCounts[index] / totalCount) * 100).toFixed(0) : "0";

                            return (
                              <g key={index}>
                                {/* Profitable portion (bottom) */}
                                <rect
                                  x={x}
                                  y={profitableY}
                                  width={barWidth}
                                  height={profitableHeight}
                                  fill="currentColor"
                                  opacity="0.7"
                                  className="text-success"
                                />
                                {/* Losing portion (top) */}
                                <rect
                                  x={x}
                                  y={losingY}
                                  width={barWidth}
                                  height={losingHeight}
                                  fill="currentColor"
                                  opacity="0.7"
                                  className="text-error"
                                />

                                {/* Total count label on top of bar */}
                                {totalCount > 0 && (
                                  <text
                                    x={x + barWidth / 2}
                                    y={profitableY - 5}
                                    fontSize="16"
                                    fill="currentColor"
                                    textAnchor="middle"
                                    fontWeight="700"
                                  >
                                    {totalCount}
                                  </text>
                                )}

                                {/* Profitable count and percentage label (if significant) */}
                                {profitableCounts[index] > 0 && profitableHeight > 30 && (
                                  <>
                                    <text
                                      x={x + barWidth / 2}
                                      y={profitableY + profitableHeight / 2}
                                      fontSize="14"
                                      fill="white"
                                      textAnchor="middle"
                                      fontWeight="600"
                                    >
                                      {profitableCounts[index]}
                                    </text>
                                    <text
                                      x={x + barWidth / 2}
                                      y={profitableY + profitableHeight / 2 + 16}
                                      fontSize="12"
                                      fill="white"
                                      textAnchor="middle"
                                      fontWeight="500"
                                      opacity="0.9"
                                    >
                                      ({profitablePercent}%)
                                    </text>
                                  </>
                                )}

                                {/* Losing count and percentage label (if significant) */}
                                {losingCounts[index] > 0 && losingHeight > 30 && (
                                  <>
                                    <text
                                      x={x + barWidth / 2}
                                      y={losingY + losingHeight / 2}
                                      fontSize="14"
                                      fill="white"
                                      textAnchor="middle"
                                      fontWeight="600"
                                    >
                                      {losingCounts[index]}
                                    </text>
                                    <text
                                      x={x + barWidth / 2}
                                      y={losingY + losingHeight / 2 + 16}
                                      fontSize="12"
                                      fill="white"
                                      textAnchor="middle"
                                      fontWeight="500"
                                      opacity="0.9"
                                    >
                                      ({losingPercent}%)
                                    </text>
                                  </>
                                )}

                                {/* Week label */}
                                <text
                                  x={x + barWidth / 2}
                                  y="285"
                                  fontSize="12"
                                  fill="currentColor"
                                  textAnchor="middle"
                                  opacity="0.7"
                                >
                                  Week {index + 1}
                                </text>
                              </g>
                            );
                          })}
                        </>
                      );
                    })()}
                  </svg>
                </div>
              </div>

              <div className="alert alert-info mb-6">
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  fill="none"
                  viewBox="0 0 24 24"
                  className="stroke-current shrink-0 w-6 h-6"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="2"
                    d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                  ></path>
                </svg>
                <span>
                  Each bar shows the total number of swaps per week, split by outcome: green (bottom) for profitable
                  swaps (netRecipient = 1) and red (top) for losing swaps (netRecipient = 0). The number on top shows
                  the total count.
                </span>
              </div>

              <div className="divider"></div>

              <div className="text-sm text-gray-600">
                <p className="mb-2">
                  <strong>Filtering Criteria:</strong>
                </p>
                <ul className="list-disc list-inside space-y-1">
                  <li>Excludes swaps entered before October 23, 2025 00:00:00 UTC</li>
                  <li>Excludes swaps from addresses: 0x2a41...64f6, 0x6160...6d6d</li>
                </ul>
              </div>

              <div className="mt-4">
                <Link href="/tools/swap" className="btn btn-primary btn-sm">
                  View Detailed Swap List →
                </Link>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default KeyMetrics;
