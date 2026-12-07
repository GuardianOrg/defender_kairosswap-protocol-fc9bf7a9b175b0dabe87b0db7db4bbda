import { useMemo } from "react";
import { useRouter } from "next/navigation";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useMarketHref } from "~~/hooks/useChainUrl";
import { useWhitelistedMarketIds } from "~~/utils/marketWhitelist";
import {
  MarketData,
  formatValue,
  useAllMarketsData,
  useCurrentReferenceRate,
  useLeverageCalculation,
  useMaxReturn,
  useOracleDescription,
  useSwapRate,
  useTokenSymbol,
} from "~~/utils/swapMarkets";

// Type for grouped market data
type MarketGroup = {
  oracleName: string;
  long: MarketData | null;
  short: MarketData | null;
  longId: string | null;
  shortId: string | null;
};

// Custom hook for grouping markets
const useGroupedMarkets = (markets?: MarketData[], marketIds?: string[]) => {
  // Fetch market IDs if not provided — allowlist-filtered, so this fallback can't
  // surface an off-list market when the allowlist is enforced.
  const { data: fetchedMarketIds, isLoading: isLoadingMarketIds } = useWhitelistedMarketIds();

  // Use provided marketIds or fall back to fetched ones
  const finalMarketIds = marketIds || fetchedMarketIds;

  // Fetch all market data if not provided
  const { marketsData: fetchedMarkets, isLoading: isLoadingMarkets } = useAllMarketsData(finalMarketIds);

  // Use provided markets or fall back to fetched ones
  const finalMarkets = markets || fetchedMarkets;

  return useMemo(() => {
    // Guard against undefined or empty markets
    if (!finalMarkets || !Array.isArray(finalMarkets) || finalMarkets.length === 0) {
      return {
        groupedMarkets: new Map<string, MarketGroup>(),
        longMarketGroups: [],
        hasMarkets: false,
        getGroupByMarketId: () => null,
        isLoading: isLoadingMarketIds || isLoadingMarkets,
      };
    }

    const groupedMarkets = new Map<string, MarketGroup>();

    finalMarkets.forEach((market, index) => {
      const marketId = finalMarketIds[index];
      const groupKey = `${market.baseSwapRateOracle}-${market.referenceRateOracle}-${market.swapToken}-${market.swapTerm}`;

      if (!groupedMarkets.has(groupKey)) {
        groupedMarkets.set(groupKey, {
          oracleName: market.baseSwapRateOracle, // We'll use this as a placeholder, will be updated with actual oracle description
          long: null,
          short: null,
          longId: null,
          shortId: null,
        });
      }

      const group = groupedMarkets.get(groupKey)!;
      if (market.rateType === 0) {
        // Long market
        group.long = market;
        group.longId = marketId;
      } else {
        // Short market
        group.short = market;
        group.shortId = marketId;
      }
    });

    // Filter to only show groups that have a long market
    const longMarketGroups = Array.from(groupedMarkets.values()).filter(group => group.long !== null);

    // Function to find group by market ID
    const getGroupByMarketId = (marketId: string): MarketGroup | null => {
      for (const group of groupedMarkets.values()) {
        if (group.longId === marketId || group.shortId === marketId) {
          return group;
        }
      }
      return null;
    };

    return {
      groupedMarkets,
      longMarketGroups,
      hasMarkets: longMarketGroups.length > 0,
      getGroupByMarketId,
      isLoading: isLoadingMarketIds || isLoadingMarkets,
    };
  }, [finalMarkets, finalMarketIds, isLoadingMarketIds, isLoadingMarkets]);
};

// Shared hook to fetch all market data
const useMarketData = (market: MarketData, marketId: string) => {
  const { targetNetwork } = useTargetNetwork();
  const correspondingMarketId = market.correspondingMarketId;

  // Only fetch token symbol if we have a valid swap token address
  const shouldFetchSymbol = market.swapToken && market.swapToken !== "0x0000000000000000000000000000000000000000";
  const { symbol: tokenSymbol, isLoading: symbolLoading } = useTokenSymbol(
    shouldFetchSymbol ? market.swapToken : undefined,
  );

  // Get oracle description
  const { description: oracleDescription, isLoading: descriptionLoading } = useOracleDescription(
    market.referenceRateOracle,
    targetNetwork?.id || 31337,
  );

  // Convention-agnostic current rate via Views (15min window for cumulative oracles).
  const { referenceRateWad, isLoading: rateLoading } = useCurrentReferenceRate(marketId);

  // Only calculate current swap rate after reference rate is loaded. Terminated markets can't be
  // quoted (Views.calculateSwapRate reverts once their oracles go stale) — skip the reads.
  const shouldCalculateSwapRate = !market.terminated && !rateLoading && referenceRateWad && correspondingMarketId;

  const {
    formattedRate: currentSwapRate,
    swapRate: currentSwapRateRaw,
    isLoading: swapRateLoading,
  } = useSwapRate(
    shouldCalculateSwapRate ? marketId : undefined,
    shouldCalculateSwapRate ? BigInt("1000000000000") : undefined, // 1,000,000.000,000 as notional amount
  );

  const tradeSize = BigInt("1000000000000");
  // Calculate leverage independently (only needs marketId)
  const {
    leverage,
    isLoading: leverageLoading,
    error: leverageError,
  } = useLeverageCalculation(
    market.terminated ? undefined : marketId,
    tradeSize,
    targetNetwork?.id || 31337,
    correspondingMarketId,
  );

  // Only calculate max return after current swap rate is loaded
  const shouldCalculateMaxReturn = !swapRateLoading && currentSwapRateRaw;
  const {
    maxReturnValue,
    isLoading: maxReturnLoading,
    error: maxReturnError,
  } = useMaxReturn(shouldCalculateMaxReturn ? marketId : undefined, market, currentSwapRateRaw as bigint | undefined);

  // Calculate spread (Reference Rate - Swap Rate) for yield calculation
  let spreadValue = null;
  const spreadLoading = rateLoading || swapRateLoading;

  if (!spreadLoading && referenceRateWad && currentSwapRateRaw) {
    try {
      const referenceRateDecimal = Number(referenceRateWad) / 10 ** 18;
      const swapRateDecimal = Number(currentSwapRateRaw) / 10 ** 18;
      spreadValue = referenceRateDecimal - swapRateDecimal;
    } catch (error) {
      console.error("Error calculating spread:", error);
    }
  }

  // Calculate yield (ROI for swap term duration)
  // Formula: leverage * spread * (swapTerm / seconds in year)
  // This gives the actual ROI over the swap term, not annualized
  const SECONDS_IN_YEAR = 365 * 24 * 60 * 60; // 31,536,000 seconds
  const yieldValue =
    leverage !== null && spreadValue !== null && market.swapTerm
      ? leverage * spreadValue * (Number(market.swapTerm) / SECONDS_IN_YEAR)
      : null;
  const yieldFormatted =
    yieldValue !== null
      ? new Intl.NumberFormat("en-US", {
          style: "percent",
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(yieldValue)
      : null;
  const yieldLoading = leverageLoading || spreadLoading;

  return {
    // Token data
    tokenSymbol,
    symbolLoading,

    // Oracle data
    oracleDescription,
    descriptionLoading,

    // Rate data
    referenceRateWad,
    rateLoading,
    currentSwapRate,
    swapRateLoading,

    // Calculated data
    leverage,
    leverageLoading,
    leverageError,
    yieldValue,
    yieldFormatted,
    yieldLoading,
    maxReturnValue,
    maxReturnLoading,
    maxReturnError,

    // Control flags
    shouldCalculateSwapRate,
    shouldCalculateMaxReturn,
  };
};

// Markets Table Component
const MarketsTableCombined: React.FC<{ markets: MarketData[]; marketIds: string[] }> = ({ markets, marketIds }) => {
  const { longMarketGroups, hasMarkets } = useGroupedMarkets(markets, marketIds);

  // Guard against empty markets
  if (!hasMarkets) {
    return (
      <div className="text-center py-12">
        <div className="text-xl font-semibold mb-2">No Long Markets Available</div>
        <p className="text-gray-600">No long market data is currently available.</p>
      </div>
    );
  }

  return (
    <>
      {/* Desktop Table View */}
      <div className="hidden lg:block overflow-x-auto">
        <table className="table w-full">
          <thead>
            <tr>
              <th>Market</th>
              <th>Collateral</th>
              <th>Variable Rate</th>
              <th>Fixed Rate</th>
              <th>Term</th>
              <th>Leverage</th>
              <th>Yield</th>
              <th>Swap</th>
            </tr>
          </thead>
          <tbody>
            {longMarketGroups.length && longMarketGroups.map((group, index) => <MarketRow key={index} group={group} />)}
          </tbody>
        </table>
      </div>

      {/* Mobile Card View */}
      <div className="lg:hidden flex flex-col gap-3">
        {longMarketGroups.map((group, index) => (
          <MarketCard key={index} group={group} />
        ))}
      </div>
    </>
  );
};

// Market Row Component
const MarketRow: React.FC<{ group: MarketGroup }> = ({ group }) => {
  const router = useRouter();
  const marketUrl = useMarketHref();
  // Use the long market for display (since we only show groups with long markets)
  const market = group.long!;
  const marketId = group.longId!;
  const marketData = useMarketData(market, marketId);
  const {
    tokenSymbol,
    symbolLoading,
    oracleDescription,
    descriptionLoading,
    referenceRateWad,
    rateLoading,
    currentSwapRate,
    swapRateLoading,
    leverage,
    leverageLoading,
    leverageError,
    // yieldValue,
    yieldFormatted,
    yieldLoading,
    // maxReturnValue,
    // maxReturnLoading,
    shouldCalculateSwapRate,
    // shouldCalculateMaxReturn,
  } = marketData;

  return (
    <tr className="hover:bg-base-200">
      <td>
        {descriptionLoading ? (
          <span className="loading loading-spinner loading-xs"></span>
        ) : oracleDescription ? (
          <span className="text-sm font-bold">{oracleDescription}</span>
        ) : (
          <span className="text-sm font-bold">--</span>
        )}
      </td>
      <td>
        {symbolLoading ? (
          <span className="loading loading-spinner loading-xs"></span>
        ) : tokenSymbol ? (
          <span className="font-semibold">{tokenSymbol}</span>
        ) : (
          <span className="font-mono text-sm">{market.swapToken.slice(0, 8)}...</span>
        )}
      </td>
      <td>
        {rateLoading ? (
          <span className="loading loading-spinner loading-xs"></span>
        ) : referenceRateWad ? (
          new Intl.NumberFormat("en-US", {
            style: "percent",
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          }).format(Number(referenceRateWad) / 10 ** 18)
        ) : (
          "--"
        )}
      </td>
      <td>
        {!shouldCalculateSwapRate ? (
          <span className="text-gray-400 text-xs">Waiting for ref rate...</span>
        ) : swapRateLoading ? (
          <span className="loading loading-spinner loading-xs"></span>
        ) : currentSwapRate ? (
          currentSwapRate
        ) : (
          "--"
        )}
      </td>
      <td>{formatValue("swapTerm", market.swapTerm)}</td>
      <td>
        {leverageLoading ? (
          <span className="loading loading-spinner loading-xs"></span>
        ) : leverage !== null ? (
          <span className="font-semibold">{new Intl.NumberFormat("en-US").format(Math.round(leverage))}x</span>
        ) : leverageError ? (
          <span className="tooltip tooltip-left cursor-help" data-tip={leverageError}>
            --
          </span>
        ) : (
          "--"
        )}
      </td>
      <td>
        {yieldLoading ? (
          <span className="loading loading-spinner loading-xs"></span>
        ) : yieldFormatted ? (
          <span className="font-semibold">{yieldFormatted}</span>
        ) : (
          "--"
        )}
      </td>
      <td>
        <div className="flex gap-2">
          <button
            className="btn btn-success btn-sm"
            onClick={e => {
              e.stopPropagation();
              router.push(marketUrl(group.longId!));
            }}
            disabled={!group.long}
          >
            LONG
          </button>
          <button
            className="btn btn-error btn-sm"
            onClick={e => {
              e.stopPropagation();
              router.push(marketUrl(group.shortId!));
            }}
            disabled={!group.short}
          >
            SHORT
          </button>
        </div>
      </td>
    </tr>
  );
};

// Market Card Component (Mobile View)
const MarketCard: React.FC<{ group: MarketGroup }> = ({ group }) => {
  const router = useRouter();
  const marketUrl = useMarketHref();
  // Use the long market for display (since we only show groups with long markets)
  const market = group.long!;
  const marketId = group.longId!;
  const marketData = useMarketData(market, marketId);
  const {
    tokenSymbol,
    symbolLoading,
    oracleDescription,
    descriptionLoading,
    referenceRateWad,
    rateLoading,
    currentSwapRate,
    swapRateLoading,
    leverage,
    leverageLoading,
    leverageError,
    // maxReturnValue,
    // maxReturnLoading,
    shouldCalculateSwapRate,
    // shouldCalculateMaxReturn,
  } = marketData;

  return (
    <div className="card">
      <div className="card-body p-4">
        {/* Oracle Description */}
        <div className="mb-3">
          {descriptionLoading ? (
            <span className="loading loading-spinner loading-xs"></span>
          ) : oracleDescription ? (
            <div className="text-lg font-bold">{oracleDescription}</div>
          ) : (
            <div className="text-lg font-bold">Oracle Description</div>
          )}
        </div>
        {/* Header Row */}
        <div className="flex items-center gap-2 mb-3">
          {symbolLoading ? (
            <span className="loading loading-spinner loading-xs"></span>
          ) : tokenSymbol ? (
            <span className="font-semibold text-lg">{tokenSymbol}</span>
          ) : (
            <span className="font-mono text-sm">{market.swapToken.slice(0, 8)}...</span>
          )}
        </div>

        {/* Key Metrics Grid */}
        <div className="grid grid-cols-2 gap-4 text-sm tabular-nums">
          <div>
            <div className="text-base-content/60 text-xs uppercase tracking-wide">Current Rate</div>
            <div className="font-semibold">
              {!shouldCalculateSwapRate ? (
                <span className="text-gray-400 text-xs">Waiting for ref rate...</span>
              ) : swapRateLoading ? (
                <span className="loading loading-spinner loading-xs"></span>
              ) : currentSwapRate ? (
                currentSwapRate
              ) : (
                "--"
              )}
            </div>
          </div>
          <div>
            <div className="text-base-content/60 text-xs uppercase tracking-wide">Reference Rate</div>
            <div className="font-semibold">
              {rateLoading ? (
                <span className="loading loading-spinner loading-xs"></span>
              ) : referenceRateWad ? (
                new Intl.NumberFormat("en-US", {
                  style: "percent",
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                }).format(Number(referenceRateWad) / 10 ** 18)
              ) : (
                "--"
              )}
            </div>
          </div>
          <div>
            <div className="text-base-content/60 text-xs uppercase tracking-wide">Term</div>
            <div className="font-semibold">{formatValue("swapTerm", market.swapTerm)}</div>
          </div>
          <div>
            <div className="text-base-content/60 text-xs uppercase tracking-wide">Leverage</div>
            <div className="font-semibold">
              {leverageLoading ? (
                <span className="loading loading-spinner loading-xs"></span>
              ) : leverage !== null ? (
                <span className="font-semibold">{new Intl.NumberFormat("en-US").format(Math.round(leverage))}x</span>
              ) : leverageError ? (
                <span className="tooltip tooltip-left cursor-help" data-tip={leverageError}>
                  --
                </span>
              ) : (
                "--"
              )}
            </div>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2 mt-4">
          <button
            className="btn btn-success min-h-11"
            onClick={e => {
              e.stopPropagation();
              router.push(marketUrl(group.longId!));
            }}
            disabled={!group.long}
          >
            LONG
          </button>
          <button
            className="btn btn-error min-h-11"
            onClick={e => {
              e.stopPropagation();
              router.push(marketUrl(group.shortId!));
            }}
            disabled={!group.short}
          >
            SHORT
          </button>
        </div>
      </div>
    </div>
  );
};

export default MarketsTableCombined;
export { useGroupedMarkets, type MarketGroup };
