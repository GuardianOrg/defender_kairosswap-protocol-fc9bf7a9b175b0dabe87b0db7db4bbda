"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import type { NextPage } from "next";
import { formatUnits } from "viem";
import { usePublicClient } from "wagmi";
import { useOracleDescriptionsContext } from "~~/contexts/OracleDescriptionsContext";
import deployedContracts from "~~/contracts/deployedContracts";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { MarketData, SwapPosition, processMarketData, processSwapMap, useAllMarketIds } from "~~/utils/swapMarkets";

// Types for filtering
type SwapStatus = "All" | "Open" | "Closed" | "Expired" | "Early Exit";
type SortField = "entryTimestamp" | "notionalAmount" | "swapRate" | "userAddress" | "marketId" | "swapId" | "pl";
type SortDirection = "asc" | "desc";

interface SwapWithMarket {
  swapId: string;
  swap: SwapPosition;
  market: MarketData;
  marketId: string;
}

// Helper function to format swap term duration
const formatSwapTerm = (swapTerm: bigint | number) => {
  const seconds = Number(swapTerm);
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);

  if (days > 0) {
    return `${days}d ${hours}h`;
  } else if (hours > 0) {
    return `${hours}h`;
  } else {
    const minutes = Math.floor(seconds / 60);
    return `${minutes}m`;
  }
};

// Custom hook to fetch oracle descriptions using context
const useOracleDescriptions = (oracleAddresses: string[], publicClient: any) => {
  const { descriptions, fetchDescription } = useOracleDescriptionsContext();

  useEffect(() => {
    if (!oracleAddresses.length || !publicClient) return;

    // Fetch descriptions for each oracle address
    oracleAddresses.forEach(address => {
      fetchDescription(address, publicClient);
    });
  }, [oracleAddresses, publicClient, fetchDescription]);

  return { descriptions };
};

// Component for market option that uses oracle descriptions
const MarketOption = ({
  marketId,
  market,
  oracleDescriptions,
}: {
  marketId: string;
  market: MarketData;
  oracleDescriptions: Record<string, { description: string | null; isLoading: boolean }>;
}) => {
  const oracleData = oracleDescriptions[market.referenceRateOracle] || { description: null, isLoading: false };
  const marketDescription = getMarketDescriptionText(market, marketId, oracleData.description, oracleData.isLoading);

  return <option value={marketId}>{marketDescription}</option>;
};

// Component for oracle option that uses oracle descriptions
const OracleOption = ({
  oracle,
  oracleDescriptions,
}: {
  oracle: string;
  oracleDescriptions: Record<string, { description: string | null; isLoading: boolean }>;
}) => {
  const oracleData = oracleDescriptions[oracle] || { description: null, isLoading: false };
  const oracleDescription = getOracleDescriptionText(oracle, oracleData.description, oracleData.isLoading);

  return <option value={oracle}>{oracleDescription}</option>;
};

// Helper function to get oracle description text
const getOracleDescriptionText = (oracleAddress: string, description: string | null, isLoading: boolean) => {
  if (isLoading) return "Loading...";
  if (description && typeof description === "string") return description;
  return `Oracle ${oracleAddress.slice(0, 6)}...${oracleAddress.slice(-4)}`;
};

// Helper function to get market description text
const getMarketDescriptionText = (
  market: MarketData,
  marketId: string,
  oracleDescription: string | null,
  isLoading: boolean,
) => {
  const swapTerm = formatSwapTerm(market.swapTerm);
  const oracleName = getOracleDescriptionText(market.referenceRateOracle, oracleDescription, isLoading);
  return `${oracleName} (${swapTerm}) - ${marketId.slice(0, 5)}...`;
};

// Helper function to format swap notional amounts with compact notation (k/m/b)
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

const SwapList: NextPage = () => {
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient();

  // State for all swaps data
  const [allSwaps, setAllSwaps] = useState<SwapWithMarket[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadingProgress, setLoadingProgress] = useState<string>("");

  const isFetchingRef = useRef(false);
  const [shouldFetch, setShouldFetch] = useState(false);

  // Filter states
  const [statusFilter, setStatusFilter] = useState<SwapStatus>("All");
  const [marketFilter, setMarketFilter] = useState<string>("All");
  const [oracleFilter, setOracleFilter] = useState<string>("All");
  const [swapTermFilter, setSwapTermFilter] = useState<string>("All");

  // Sort states
  const [sortField, setSortField] = useState<SortField>("entryTimestamp");
  const [sortDirection, setSortDirection] = useState<SortDirection>("desc");

  // Pagination states
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 20;

  // Modal state
  const [selectedSwap, setSelectedSwap] = useState<SwapWithMarket | null>(null);
  const [isModalOpen, setIsModalOpen] = useState(false);

  // Fetch all market IDs
  const { data: allMarketIds } = useAllMarketIds();

  // Set shouldFetch when market IDs are available
  useEffect(() => {
    if (allMarketIds?.length) {
      setShouldFetch(true);
    }
  }, [allMarketIds?.length]);

  // Fetch all swaps data
  useEffect(() => {
    const fetchAllSwaps = async () => {
      if (!shouldFetch || !allMarketIds?.length || !publicClient || !targetNetwork || isFetchingRef.current) {
        if (!allMarketIds?.length || !publicClient || !targetNetwork) {
          setAllSwaps([]);
        }
        return;
      }

      isFetchingRef.current = true;
      setIsLoading(true);
      setError(null);
      setLoadingProgress("Fetching market data...");

      try {
        const chainId = String(targetNetwork.id);
        const swapCore = (deployedContracts as any)[chainId]?.SwapCore;

        if (!swapCore?.address || !swapCore?.abi) {
          throw new Error("SwapCore contract not found");
        }

        // Get all swap IDs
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

        // Fetch market data for all markets (with batching to avoid overwhelming the RPC)
        const marketsData: Record<string, MarketData> = {};
        const batchSize = 10; // Process markets in batches

        for (let i = 0; i < allMarketIds.length; i += batchSize) {
          const batch = allMarketIds.slice(i, i + batchSize);
          const batchPromises = batch.map(async marketId => {
            try {
              const marketData = await publicClient.readContract({
                address: swapCore.address,
                abi: swapCore.abi,
                functionName: "markets",
                args: [marketId],
              });
              const processedMarket = processMarketData(marketData);
              return { marketId, market: processedMarket };
            } catch (err) {
              console.log(`Failed to fetch market ${marketId}:`, err);
              return { marketId, market: null };
            }
          });

          const batchResults = await Promise.all(batchPromises);
          batchResults.forEach(({ marketId, market }) => {
            if (market) {
              marketsData[marketId] = market;
            }
          });

          // Small delay between batches to avoid rate limiting
          if (i + batchSize < allMarketIds.length) {
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        }

        setLoadingProgress("Fetching swap positions...");

        // Fetch all swap positions in batches
        const swapsWithMarkets: SwapWithMarket[] = [];
        const swapBatchSize = 20;

        for (let i = 0; i < allSwapIds.length; i += swapBatchSize) {
          const batch = allSwapIds.slice(i, i + swapBatchSize);
          const batchPromises = batch.map(async (swapId: string) => {
            try {
              const rawSwapPosition = await publicClient.readContract({
                address: swapCore.address,
                abi: swapCore.abi,
                functionName: "swapPositions",
                args: [swapId],
              });

              const swapPosition = processSwapMap(rawSwapPosition);
              if (swapPosition && swapPosition.marketId && marketsData[swapPosition.marketId]) {
                swapPosition.swapId = swapId;
                return {
                  swapId,
                  swap: swapPosition,
                  market: marketsData[swapPosition.marketId],
                  marketId: swapPosition.marketId,
                };
              }
              return null;
            } catch (err) {
              console.log(`Failed to fetch swap position ${swapId}:`, err);
              return null;
            }
          });

          const batchResults = await Promise.all(batchPromises);
          const validResults = batchResults.filter((result): result is SwapWithMarket => result !== null);
          swapsWithMarkets.push(...validResults);

          setLoadingProgress(
            `Fetching swap positions... ${Math.min(100, ((i + swapBatchSize) / allSwapIds.length) * 100).toFixed(0)}%`,
          );
          await new Promise(resolve => setTimeout(resolve, 50)); // Small delay to prevent rate limiting
        }

        setAllSwaps(swapsWithMarkets);
        setLoadingProgress("Data loaded successfully!");
      } catch (err) {
        console.error("Error fetching all swaps:", err);
        setError(err instanceof Error ? err.message : "Failed to fetch swaps");
        setAllSwaps([]);
      } finally {
        setIsLoading(false);
        isFetchingRef.current = false;
        setShouldFetch(false);
      }
    };

    fetchAllSwaps();
  }, [shouldFetch, publicClient, targetNetwork?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Helper functions
  const getSwapStatus = (swap: SwapPosition, market: MarketData, currentBlockTimestamp: number | null) => {
    if (!currentBlockTimestamp || !swap.entryTimestamp || !market?.swapTerm) return "Unknown";

    const entryTimestamp = Number(swap.entryTimestamp);
    const swapTerm = Number(market.swapTerm);
    const expiryTimestamp = entryTimestamp + swapTerm;
    const isExpired = currentBlockTimestamp > expiryTimestamp;
    const isEarlyExit = swap.isEarlyExit;

    if (isEarlyExit) return "Early Exit";
    if (isExpired) {
      if (swap.settled) return "Settled";
      return "Expired";
    }
    if (swap.settled) return "Closed";
    return "Open";
  };

  const getTimeToExpiry = (swap: SwapPosition, market: MarketData, currentBlockTimestamp: number | null) => {
    if (!currentBlockTimestamp || !swap.entryTimestamp || !market?.swapTerm) return "-";

    const entryTimestamp = Number(swap.entryTimestamp);
    const swapTerm = Number(market.swapTerm);
    const expiryTimestamp = entryTimestamp + swapTerm;
    const timeRemaining = expiryTimestamp - currentBlockTimestamp;

    if (timeRemaining <= 0) return "Expired";

    const days = Math.floor(timeRemaining / 86400);
    const hours = Math.floor((timeRemaining % 86400) / 3600);
    const minutes = Math.floor((timeRemaining % 3600) / 60);

    if (days > 0) {
      return `${days}d ${hours}h`;
    } else if (hours > 0) {
      return `${hours}h ${minutes}m`;
    } else {
      return `${minutes}m`;
    }
  };

  const formatSwapRate = (val: any) => {
    if (val === undefined) return "-";
    try {
      // Convert from WAD format where 1e18 = 100% (1.0)
      const rateInWad = Number(val);
      const rateAsDecimal = rateInWad / 10 ** 18;
      // Format with Intl - rateAsDecimal is already in percentage terms
      return new Intl.NumberFormat("en-US", {
        style: "percent",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(rateAsDecimal);
    } catch {
      return val.toString();
    }
  };

  // Get current block timestamp
  const [currentBlockTimestamp, setCurrentBlockTimestamp] = useState<number | null>(null);
  useEffect(() => {
    const fetchBlockTimestamp = async () => {
      if (!publicClient) return;
      try {
        const block = await publicClient.getBlock();
        setCurrentBlockTimestamp(Number(block.timestamp));
      } catch (error) {
        console.error("Failed to fetch block timestamp:", error);
      }
    };
    fetchBlockTimestamp();
  }, [publicClient, targetNetwork?.id]);

  // Filter and sort data
  const filteredAndSortedSwaps = useMemo(() => {
    const filtered = allSwaps.filter(({ swap, market }) => {
      const status = getSwapStatus(swap, market, currentBlockTimestamp);

      // Status filter
      if (statusFilter !== "All" && status !== statusFilter) return false;

      // Market filter
      if (marketFilter !== "All" && swap.marketId !== marketFilter) return false;

      // Oracle filter
      if (oracleFilter !== "All" && market.referenceRateOracle !== oracleFilter) return false;

      // SwapTerm filter
      if (swapTermFilter !== "All") {
        const marketSwapTerm = formatSwapTerm(market.swapTerm);
        if (marketSwapTerm !== swapTermFilter) return false;
      }

      return true;
    });

    // Sort data
    filtered.sort((a, b) => {
      let aValue: any, bValue: any;

      switch (sortField) {
        case "entryTimestamp":
          aValue = Number(a.swap.entryTimestamp);
          bValue = Number(b.swap.entryTimestamp);
          break;
        case "notionalAmount":
          aValue = Number(a.swap.notionalAmount);
          bValue = Number(b.swap.notionalAmount);
          break;
        case "swapRate":
          aValue = Number(a.swap.swapRate);
          bValue = Number(b.swap.swapRate);
          break;
        case "userAddress":
          aValue = a.swap.userAddress.toLowerCase();
          bValue = b.swap.userAddress.toLowerCase();
          break;
        case "marketId":
          aValue = a.marketId.toLowerCase();
          bValue = b.marketId.toLowerCase();
          break;
        case "pl":
          // For P/L sorting, use totalPaymentsMade with netRecipient
          aValue = a.swap.netRecipient === 0 ? -Number(a.swap.totalPaymentsMade) : Number(a.swap.totalPaymentsMade);
          bValue = b.swap.netRecipient === 0 ? -Number(b.swap.totalPaymentsMade) : Number(b.swap.totalPaymentsMade);
          break;
        default:
          return 0;
      }

      if (aValue < bValue) return sortDirection === "asc" ? -1 : 1;
      if (aValue > bValue) return sortDirection === "asc" ? 1 : -1;
      return 0;
    });

    return filtered;
  }, [
    allSwaps,
    statusFilter,
    marketFilter,
    oracleFilter,
    swapTermFilter,
    sortField,
    sortDirection,
    currentBlockTimestamp,
  ]);

  // Pagination
  const totalPages = Math.ceil(filteredAndSortedSwaps.length / itemsPerPage);
  const startIndex = (currentPage - 1) * itemsPerPage;
  const endIndex = startIndex + itemsPerPage;
  const paginatedSwaps = filteredAndSortedSwaps.slice(startIndex, endIndex);

  // Get unique values for filter dropdowns
  const uniqueMarkets = useMemo(() => {
    const markets = Array.from(new Set(allSwaps.map(s => s.marketId)));
    return markets.sort();
  }, [allSwaps]);

  const uniqueOracles = useMemo(() => {
    const oracles = Array.from(new Set(allSwaps.map(s => s.market.referenceRateOracle)));
    return oracles.sort();
  }, [allSwaps]);

  const uniqueSwapTerms = useMemo(() => {
    const swapTerms = Array.from(new Set(allSwaps.map(s => formatSwapTerm(s.market.swapTerm))));
    return swapTerms.sort();
  }, [allSwaps]);

  // Fetch oracle descriptions for all unique oracles
  const { descriptions: oracleDescriptions } = useOracleDescriptions(uniqueOracles, publicClient);

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDirection(sortDirection === "asc" ? "desc" : "asc");
    } else {
      setSortField(field);
      setSortDirection("asc");
    }
  };

  const getSortIcon = (field: SortField) => {
    if (sortField !== field) return "↕️";
    return sortDirection === "asc" ? "↑" : "↓";
  };

  // Calculate summary statistics
  const summaryStats = useMemo(() => {
    // Exclude these wallet addresses from stats
    const excludedAddresses = new Set([
      "0x2a41e78396aa7766f0f04637783e3b90a07f64f6",
      "0x616074f143306b4cefe272e546f73044e85c6d6d",
    ]);

    // Exclude swaps before October 23, 2025 (UTC timestamp)
    const cutoffDate = new Date("2025-10-23T00:00:00Z").getTime() / 1000; // Convert to Unix timestamp

    const filteredSwaps = allSwaps.filter(({ swap }) => {
      // Exclude if wallet address is in excluded list
      if (excludedAddresses.has(swap.userAddress.toLowerCase())) {
        return false;
      }
      // Exclude if swap entry timestamp is before cutoff date
      if (Number(swap.entryTimestamp) < cutoffDate) {
        return false;
      }
      return true;
    });

    const totalSwaps = filteredSwaps.length;
    const totalNotionalVolume = filteredSwaps.reduce((sum, { swap }) => sum + BigInt(swap.notionalAmount || 0n), 0n);
    const uniqueUsers = new Set(filteredSwaps.map(({ swap }) => swap.userAddress.toLowerCase())).size;

    return {
      totalSwaps,
      totalNotionalVolume,
      uniqueUsers,
    };
  }, [allSwaps]);

  if (isLoading) {
    return (
      <div className="flex justify-center items-center min-h-screen">
        <div className="text-center">
          <div className="loading loading-spinner loading-lg"></div>
          <p className="mt-4">{loadingProgress || "Loading all swaps..."}</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex justify-center items-center min-h-screen">
        <div className="text-center text-error">
          <p>Error loading swaps: {error}</p>
        </div>
      </div>
    );
  }

  // Open swap details modal
  const openSwapModal = (swapWithMarket: SwapWithMarket) => {
    setSelectedSwap(swapWithMarket);
    setIsModalOpen(true);
  };

  // Close modal
  const closeModal = () => {
    setIsModalOpen(false);
    setSelectedSwap(null);
  };

  // Modal component
  const SwapDetailModal = () => {
    if (!selectedSwap) return null;

    const { swapId, swap, market, marketId } = selectedSwap;
    const status = getSwapStatus(swap, market, currentBlockTimestamp);
    const timeToExpiry = getTimeToExpiry(swap, market, currentBlockTimestamp);
    const swapTokenDecimals = 6;
    const oracleData = oracleDescriptions[market.referenceRateOracle] || {
      description: null,
      isLoading: false,
    };

    return (
      <div className={`modal ${isModalOpen ? "modal-open" : ""}`} onClick={closeModal}>
        <div className="modal-box max-w-4xl max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
          <h3 className="font-bold text-2xl mb-4">Swap Position Details</h3>

          {/* Swap ID and Status Section */}
          <div className="mb-6 p-4 bg-base-200 rounded-lg">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="overflow-hidden">
                <p className="text-sm text-base-content/60">Swap ID</p>
                <div className="flex items-start gap-2">
                  <p className="font-mono text-xs break-all overflow-wrap-anywhere flex-1">{swapId}</p>
                  <button
                    className="btn btn-xs btn-ghost flex-shrink-0"
                    onClick={() => navigator.clipboard.writeText(swapId)}
                    title="Copy Swap ID"
                  >
                    📋
                  </button>
                </div>
              </div>
              <div>
                <p className="text-sm text-base-content/60">Status</p>
                <span
                  className={`badge ${
                    status === "Open"
                      ? "badge-success"
                      : status === "Expired"
                        ? "badge-error"
                        : status === "Early Exit"
                          ? "badge-warning"
                          : "badge-neutral"
                  }`}
                >
                  {status}
                </span>
              </div>
            </div>
          </div>

          {/* Basic Information */}
          <div className="mb-6">
            <h4 className="font-semibold text-lg mb-3">Basic Information</h4>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="overflow-hidden">
                <p className="text-sm text-base-content/60">Market ID</p>
                <p className="font-mono text-xs break-all overflow-wrap-anywhere">{marketId}</p>
              </div>
              <div className="overflow-hidden">
                <p className="text-sm text-base-content/60">User Address</p>
                <p className="font-mono text-xs break-all overflow-wrap-anywhere">{swap.userAddress}</p>
              </div>
              <div>
                <p className="text-sm text-base-content/60">Oracle</p>
                <p className="text-sm">
                  {oracleData.isLoading
                    ? "Loading..."
                    : oracleData.description || `${market.referenceRateOracle.slice(0, 6)}...`}
                </p>
              </div>
              <div>
                <p className="text-sm text-base-content/60">Swap Term</p>
                <p className="text-sm">{formatSwapTerm(market.swapTerm)}</p>
              </div>
            </div>
          </div>

          {/* Financial Details */}
          <div className="mb-6">
            <h4 className="font-semibold text-lg mb-3">Financial Details</h4>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <p className="text-sm text-base-content/60">Notional Amount</p>
                <p className="text-lg font-semibold">{formatSwapNotional(swap.notionalAmount, swapTokenDecimals)}</p>
                <p className="text-xs text-base-content/50 font-mono">{swap.notionalAmount?.toString() || "0"}</p>
              </div>
              <div>
                <p className="text-sm text-base-content/60">Collateral Balance</p>
                <p className="text-lg font-semibold">{formatSwapNotional(swap.collateralBalance, swapTokenDecimals)}</p>
                <p className="text-xs text-base-content/50 font-mono">{swap.collateralBalance?.toString() || "0"}</p>
              </div>
              <div>
                <p className="text-sm text-base-content/60">Swap Rate</p>
                <p className="text-lg font-semibold">{formatSwapRate(swap.swapRate)}</p>
                <p className="text-xs text-base-content/50 font-mono">{swap.swapRate?.toString() || "0"}</p>
              </div>
              <div>
                <p className="text-sm text-base-content/60">Base Rate</p>
                <p className="text-lg font-semibold">{formatSwapRate(swap.baseRate)}</p>
                <p className="text-xs text-base-content/50 font-mono">{swap.baseRate?.toString() || "0"}</p>
              </div>
              <div>
                <p className="text-sm text-base-content/60">Buyer Pays</p>
                <span className={`badge ${market.rateType === 0 ? "badge-info" : "badge-warning"}`}>
                  {market.rateType === 0 ? "Fixed" : "Floating"}
                </span>
              </div>
              <div>
                <p className="text-sm text-base-content/60">Pool Collateral Backing</p>
                <p className="text-sm">{formatSwapNotional(swap.poolCollateralBacking, swapTokenDecimals)}</p>
                <p className="text-xs text-base-content/50 font-mono">
                  {swap.poolCollateralBacking?.toString() || "0"}
                </p>
              </div>
            </div>
          </div>

          {/* Payment Information */}
          <div className="mb-6">
            <h4 className="font-semibold text-lg mb-3">Payment Information</h4>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <p className="text-sm text-base-content/60">Total Payments Made</p>
                <p className="text-sm">{formatSwapNotional(swap.totalPaymentsMade, swapTokenDecimals)}</p>
                <p className="text-xs text-base-content/50 font-mono">{swap.totalPaymentsMade?.toString() || "0"}</p>
              </div>
              <div>
                <p className="text-sm text-base-content/60">Util Fee</p>
                <p className="text-sm">{formatSwapNotional(swap.utilFee, swapTokenDecimals)}</p>
                <p className="text-xs text-base-content/50 font-mono">{swap.utilFee?.toString() || "0"}</p>
              </div>
              <div>
                <p className="text-sm text-base-content/60">Net Recipient</p>
                <p className="text-sm">
                  {swap.netRecipient === 0 ? "Buyer owes LP" : swap.netRecipient === 1 ? "LP owes Buyer" : "None"}
                </p>
                <p className="text-xs text-base-content/50 font-mono">{swap.netRecipient}</p>
              </div>
              <div>
                <p className="text-sm text-base-content/60">P/L</p>
                <span
                  className={`font-mono text-sm ${
                    swap.netRecipient === 0
                      ? "text-error"
                      : swap.netRecipient === 1
                        ? "text-success"
                        : "text-base-content/60"
                  }`}
                >
                  {swap.totalPaymentsMade
                    ? swap.netRecipient === 0
                      ? `(${formatSwapNotional(swap.totalPaymentsMade, 6)})`
                      : formatSwapNotional(swap.totalPaymentsMade, 6)
                    : "-"}
                </span>
              </div>
            </div>
          </div>

          {/* Timestamp Information */}
          <div className="mb-6">
            <h4 className="font-semibold text-lg mb-3">Timestamps</h4>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <p className="text-sm text-base-content/60">Entry Timestamp</p>
                <p className="text-sm">
                  {swap.entryTimestamp ? new Date(Number(swap.entryTimestamp) * 1000).toLocaleString() : "-"}
                </p>
                <p className="text-xs text-base-content/50 font-mono">{swap.entryTimestamp?.toString() || "0"}</p>
              </div>
              <div>
                <p className="text-sm text-base-content/60">Early Exit</p>
                <p className="text-sm">{swap.isEarlyExit ? "Yes" : "No"}</p>
              </div>
              <div>
                <p className="text-sm text-base-content/60">Time to Expiry</p>
                <p
                  className={`text-sm font-semibold ${
                    timeToExpiry === "Expired"
                      ? "text-red-600"
                      : timeToExpiry.includes("d")
                        ? "text-blue-600"
                        : timeToExpiry.includes("h")
                          ? "text-yellow-600"
                          : "text-orange-600"
                  }`}
                >
                  {timeToExpiry}
                </p>
              </div>
            </div>
          </div>

          {/* Index Information */}
          <div className="mb-6">
            <h4 className="font-semibold text-lg mb-3">Index Information</h4>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <p className="text-sm text-base-content/60">Entry Floating Index</p>
                <p className="text-sm font-mono">{Number(swap.entryFloatingIndex) / 1e27}</p>
                <p className="text-xs text-base-content/50 font-mono">{swap.entryFloatingIndex?.toString() || "0"}</p>
              </div>
            </div>
          </div>

          {/* Status Flags */}
          <div className="mb-6">
            <h4 className="font-semibold text-lg mb-3">Status Flags</h4>
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
              <div>
                <p className="text-sm text-base-content/60">Settled</p>
                <span className={`badge ${swap.settled ? "badge-success" : "badge-ghost"}`}>
                  {swap.settled ? "Yes" : "No"}
                </span>
              </div>
              <div>
                <p className="text-sm text-base-content/60">Liquidated</p>
                <span className={`badge ${swap.liquidated ? "badge-error" : "badge-ghost"}`}>
                  {swap.liquidated ? "Yes" : "No"}
                </span>
              </div>
            </div>
          </div>

          <div className="modal-action">
            <button className="btn" onClick={closeModal}>
              Close
            </button>
          </div>
        </div>
      </div>
    );
  };

  // CSV Export function
  const exportToCSV = () => {
    console.log("[CSV Export] Starting export, allSwaps count:", allSwaps.length);

    if (!allSwaps || allSwaps.length === 0) {
      alert("No swaps to export");
      return;
    }

    // Helper to escape CSV values
    const escapeCSV = (value: any, isNumeric: boolean = false): string => {
      if (value === null || value === undefined) return "";

      // For numeric values, don't quote them
      if (isNumeric) {
        return String(value);
      }

      const str = String(value);
      // If contains comma, quote, or newline, wrap in quotes and escape internal quotes
      if (str.includes(",") || str.includes('"') || str.includes("\n")) {
        return `"${str.replace(/"/g, '""')}"`;
      }
      return str;
    };

    // Define CSV headers
    const headers = [
      "Swap ID",
      "Market ID",
      "Oracle Description",
      "User Address",
      "Notional Amount",
      "Swap Rate",
      "Base Rate",
      "Entry Timestamp",
      "Swap Term",
      "Status",
      "Settled",
      "Liquidated",
      "Early Exit",
      "Buyer Pays",
      "Collateral Balance",
      "P&L",
    ];

    // Convert swaps to CSV rows
    const rows = allSwaps.map(({ swapId, swap, market, marketId }, index) => {
      const oracleDesc = oracleDescriptions[market.referenceRateOracle] || "Unknown";
      const swapTerm = formatSwapTerm(market.swapTerm);
      const status = getSwapStatus(swap, market, currentBlockTimestamp);
      const buyerPays = market.rateType === 0 ? "Fixed" : "Floating";

      // Calculate P&L using totalPaymentsMade and netRecipient
      const totalPayments = Number(swap.totalPaymentsMade || 0n) / 1e6;
      const pl = swap.netRecipient === 0 ? -totalPayments : totalPayments;

      // Debug first few rows
      if (index < 3) {
        console.log(`[CSV Export] Row ${index} raw notionalAmount:`, swap.notionalAmount?.toString());
        console.log(`[CSV Export] Row ${index} with 6 decimals:`, Number(swap.notionalAmount || 0n) / 1e6);
        console.log(`[CSV Export] Row ${index} with 18 decimals (WAD):`, Number(swap.notionalAmount || 0n) / 1e18);
        console.log(`[CSV Export] Row ${index} formatUnits:`, formatUnits(swap.notionalAmount || 0n, 6));
      }

      return {
        swapId,
        marketId,
        oracleDesc,
        userAddress: swap.userAddress,
        notionalAmount: Number(formatUnits(swap.notionalAmount || 0n, 6)),
        swapRate: Number(swap.swapRate || 0n) / 1e18,
        baseRate: Number(swap.baseRate || 0n) / 1e18,
        entryTimestamp: new Date(Number(swap.entryTimestamp || 0n) * 1000).toISOString(),
        swapTerm,
        status,
        settled: swap.settled ? "Yes" : "No",
        liquidated: swap.liquidated ? "Yes" : "No",
        earlyExit: swap.isEarlyExit ? "Yes" : "No",
        buyerPays,
        collateralBalance: Number(swap.collateralBalance || 0n) / 1e6,
        pl,
      };
    });

    console.log("[CSV Export] Rows generated:", rows.length);
    console.log("[CSV Export] First row:", rows[0]);
    console.log("[CSV Export] Sample numeric value type:", typeof rows[0]?.notionalAmount);

    // Create CSV content
    const csvHeaders = headers.map(h => escapeCSV(h, false)).join(",");
    const csvRows = rows.map(row => {
      return [
        escapeCSV(row.swapId, false),
        escapeCSV(row.marketId, false),
        escapeCSV(row.oracleDesc, false),
        escapeCSV(row.userAddress, false),
        escapeCSV(row.notionalAmount, true), // numeric
        escapeCSV(row.swapRate, true), // numeric
        escapeCSV(row.baseRate, true), // numeric
        escapeCSV(row.entryTimestamp, false),
        escapeCSV(row.swapTerm, false),
        escapeCSV(row.status, false),
        escapeCSV(row.settled, false),
        escapeCSV(row.liquidated, false),
        escapeCSV(row.earlyExit, false),
        escapeCSV(row.buyerPays, false),
        escapeCSV(row.collateralBalance, true), // numeric
        escapeCSV(row.pl, true), // numeric
      ].join(",");
    });

    const csvContent = [csvHeaders, ...csvRows].join("\n");

    console.log("[CSV Export] CSV length:", csvContent.length);
    console.log("[CSV Export] First 200 chars:", csvContent.substring(0, 200));

    // Create blob and download
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const link = document.createElement("a");
    const url = URL.createObjectURL(blob);
    link.setAttribute("href", url);
    link.setAttribute("download", `swaps_export_${new Date().toISOString().split("T")[0]}.csv`);
    link.style.visibility = "hidden";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    console.log("[CSV Export] Download triggered");
  };

  return (
    <div className="container mx-auto px-4 py-8">
      <div className="flex justify-between items-center mb-6">
        <h1 className="text-3xl font-bold">All Swap Positions</h1>
        <div className="flex gap-2">
          <button className="btn btn-success" onClick={exportToCSV} disabled={isLoading || allSwaps.length === 0}>
            📥 Export All to CSV
          </button>
        </div>
      </div>

      {/* Summary Statistics Card */}
      <div className="card bg-base-200 shadow-xl mb-6">
        <div className="card-body">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <div>
              <div className="text-sm text-base-content/60 mb-1">Total Swaps</div>
              <div className="text-3xl font-bold">{summaryStats.totalSwaps.toLocaleString()}</div>
            </div>
            <div>
              <div className="text-sm text-base-content/60 mb-1">Total Notional Volume</div>
              <div className="text-3xl font-bold">{formatSwapNotional(summaryStats.totalNotionalVolume, 6)}</div>
            </div>
            <div>
              <div className="text-sm text-base-content/60 mb-1">Unique Users</div>
              <div className="text-3xl font-bold">{summaryStats.uniqueUsers.toLocaleString()}</div>
            </div>
          </div>
        </div>
      </div>

      {/* Filters */}
      <div className="bg-base-200 p-4 rounded-lg mb-6">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          <div>
            <label className="label">
              <span className="label-text">Status</span>
            </label>
            <select
              className="select select-bordered w-full"
              value={statusFilter}
              onChange={e => setStatusFilter(e.target.value as SwapStatus)}
            >
              <option value="All">All Statuses</option>
              <option value="Open">Open</option>
              <option value="Closed">Closed</option>
              <option value="Expired">Expired</option>
              <option value="Early Exit">Early Exit</option>
            </select>
          </div>

          <div>
            <label className="label">
              <span className="label-text">Market</span>
            </label>
            <select
              className="select select-bordered w-full"
              value={marketFilter}
              onChange={e => setMarketFilter(e.target.value)}
            >
              <option value="All">All Markets</option>
              {uniqueMarkets.map(marketId => {
                const market = allSwaps.find(s => s.marketId === marketId)?.market;
                if (!market) {
                  return (
                    <option key={marketId} value={marketId}>
                      {marketId.slice(0, 5)}...
                    </option>
                  );
                }
                return (
                  <MarketOption
                    key={marketId}
                    marketId={marketId}
                    market={market}
                    oracleDescriptions={oracleDescriptions}
                  />
                );
              })}
            </select>
          </div>

          <div>
            <label className="label">
              <span className="label-text">Reference Rate Oracle</span>
            </label>
            <select
              className="select select-bordered w-full"
              value={oracleFilter}
              onChange={e => setOracleFilter(e.target.value)}
            >
              <option value="All">All Oracles</option>
              {uniqueOracles.map(oracle => (
                <OracleOption key={oracle} oracle={oracle} oracleDescriptions={oracleDescriptions} />
              ))}
            </select>
          </div>

          <div>
            <label className="label">
              <span className="label-text">Swap Term</span>
            </label>
            <select
              className="select select-bordered w-full"
              value={swapTermFilter}
              onChange={e => setSwapTermFilter(e.target.value)}
            >
              <option value="All">All Swap Terms</option>
              {uniqueSwapTerms.map(swapTerm => (
                <option key={swapTerm} value={swapTerm}>
                  {swapTerm}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="mt-4 text-sm text-base-content/60">
          Showing {filteredAndSortedSwaps.length} of {allSwaps.length} swaps
        </div>
      </div>

      {/* Table */}
      <div className="overflow-x-auto">
        <table className="table table-zebra w-full">
          <thead>
            <tr>
              <th className="cursor-pointer hover:bg-base-300" onClick={() => handleSort("swapId")}>
                Swap ID {getSortIcon("swapId")}
              </th>
              <th className="cursor-pointer hover:bg-base-300" onClick={() => handleSort("userAddress")}>
                User {getSortIcon("userAddress")}
              </th>
              <th className="cursor-pointer hover:bg-base-300" onClick={() => handleSort("marketId")}>
                Market {getSortIcon("marketId")}
              </th>
              <th>Swap Term</th>
              <th className="cursor-pointer hover:bg-base-300" onClick={() => handleSort("notionalAmount")}>
                Notional {getSortIcon("notionalAmount")}
              </th>
              <th className="cursor-pointer hover:bg-base-300" onClick={() => handleSort("swapRate")}>
                Rate {getSortIcon("swapRate")}
              </th>
              <th>Buyer Pays</th>
              <th>Buyer Collateral</th>
              <th>Status</th>
              <th>Time to Expiry</th>
              <th className="cursor-pointer hover:bg-base-300" onClick={() => handleSort("entryTimestamp")}>
                Entry Date {getSortIcon("entryTimestamp")}
              </th>
              <th className="cursor-pointer hover:bg-base-300" onClick={() => handleSort("pl")}>
                P/L {getSortIcon("pl")}
              </th>
            </tr>
          </thead>
          <tbody>
            {paginatedSwaps.map(({ swapId, swap, market, marketId }) => {
              const status = getSwapStatus(swap, market, currentBlockTimestamp);
              const timeToExpiry = getTimeToExpiry(swap, market, currentBlockTimestamp);
              const swapTokenDecimals = 6; // USDC/kUSD has 6 decimals

              return (
                <tr
                  key={swapId}
                  className="cursor-pointer hover:bg-base-300"
                  onClick={() => openSwapModal({ swapId, swap, market, marketId })}
                >
                  <td>
                    <button
                      className="btn btn-xs btn-ghost"
                      onClick={e => {
                        e.stopPropagation();
                        navigator.clipboard.writeText(swapId);
                      }}
                      title={`Copy Swap ID: ${swapId}`}
                    >
                      📋
                    </button>
                  </td>
                  <td>
                    <div className="font-mono text-xs">{swap.userAddress.slice(0, 5)}...</div>
                  </td>
                  <td>
                    <div className="text-sm">
                      <div className="font-semibold">
                        {(() => {
                          const oracleData = oracleDescriptions[market.referenceRateOracle] || {
                            description: null,
                            isLoading: false,
                          };
                          if (oracleData.isLoading) return "Loading...";
                          if (oracleData.description) return oracleData.description;
                          return `Oracle ${market.referenceRateOracle.slice(0, 6)}...${market.referenceRateOracle.slice(-4)}`;
                        })()}
                      </div>
                      <div className="font-mono text-xs text-base-content/60">{swap.marketId.slice(0, 5)}...</div>
                    </div>
                  </td>
                  <td>
                    <span className="font-mono text-sm">{formatSwapTerm(market.swapTerm)}</span>
                  </td>
                  <td>{formatSwapNotional(swap.notionalAmount, swapTokenDecimals)}</td>
                  <td>{formatSwapRate(swap.swapRate)}</td>
                  <td>
                    <span className={`badge ${market.rateType === 0 ? "badge-info" : "badge-warning"}`}>
                      {market.rateType === 0 ? "Fixed" : "Floating"}
                    </span>
                  </td>
                  <td>{formatSwapNotional(swap.collateralBalance, swapTokenDecimals)}</td>
                  <td>
                    <span
                      className={`badge ${
                        status === "Open"
                          ? "badge-success"
                          : status === "Expired"
                            ? "badge-error"
                            : status === "Early Exit"
                              ? "badge-warning"
                              : "badge-neutral"
                      }`}
                    >
                      {status}
                    </span>
                  </td>
                  <td>
                    <span
                      className={`font-semibold ${
                        timeToExpiry === "Expired"
                          ? "text-red-600"
                          : timeToExpiry.includes("d")
                            ? "text-blue-600"
                            : timeToExpiry.includes("h")
                              ? "text-yellow-600"
                              : "text-orange-600"
                      }`}
                    >
                      {timeToExpiry}
                    </span>
                  </td>
                  <td>
                    {swap.entryTimestamp ? new Date(Number(swap.entryTimestamp) * 1000).toLocaleDateString() : "-"}
                  </td>
                  <td>
                    <span
                      className={`font-mono text-sm ${
                        swap.netRecipient === 0
                          ? "text-error"
                          : swap.netRecipient === 1
                            ? "text-success"
                            : "text-base-content/60"
                      }`}
                    >
                      {swap.totalPaymentsMade
                        ? swap.netRecipient === 0
                          ? `(${formatSwapNotional(swap.totalPaymentsMade, 6)})`
                          : formatSwapNotional(swap.totalPaymentsMade, 6)
                        : "-"}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex justify-center mt-6">
          <div className="join">
            <button
              className="join-item btn"
              disabled={currentPage === 1}
              onClick={() => setCurrentPage(currentPage - 1)}
            >
              «
            </button>
            {Array.from({ length: Math.min(5, totalPages) }, (_, i) => {
              const page = i + 1;
              return (
                <button
                  key={page}
                  className={`join-item btn ${currentPage === page ? "btn-active" : ""}`}
                  onClick={() => setCurrentPage(page)}
                >
                  {page}
                </button>
              );
            })}
            <button
              className="join-item btn"
              disabled={currentPage === totalPages}
              onClick={() => setCurrentPage(currentPage + 1)}
            >
              »
            </button>
          </div>
        </div>
      )}

      {/* Swap Details Modal */}
      <SwapDetailModal />
    </div>
  );
};

export default SwapList;
