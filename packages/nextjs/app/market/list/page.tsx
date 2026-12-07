"use client";

import React, { useMemo, useState } from "react";
import type { NextPage } from "next";
import Hero from "~~/components/Hero";
import MarketsTable from "~~/components/MarketsTable";
import NetworkBanner from "~~/components/NetworkBanner";
import { NetworkInfo } from "~~/components/NetworkInfo";
// import MarketsTableCombined from "~~/components/MarketsTableCombined";
import { useWhitelistedMarketIds } from "~~/utils/marketWhitelist";
import { useAllMarketsData } from "~~/utils/swapMarkets";

// Rate direction filter options
type RateDirection = "all" | "up" | "down";

const Markets: NextPage = () => {
  const [rateDirection, setRateDirection] = useState<RateDirection>("all");

  // Market IDs, restricted to the allowlist when enforced (prod builds / dev
  // "Prod Only" toggle) so this legacy surface never lists an off-list market.
  const { data: allMarketIds, isLoading: isLoadingIds, hiddenCount: hiddenByAllowlist } = useWhitelistedMarketIds();

  // Get market data only if we have IDs
  const { marketsData: markets, isLoading: isLoadingMarkets } = useAllMarketsData(allMarketIds || []);

  // Filter markets based on rate direction
  const filteredMarkets = useMemo(() => {
    if (!markets || rateDirection === "all") return markets;

    return markets.filter((market, index) => {
      const marketId = allMarketIds?.[index];
      if (!marketId) return false;

      // rateType 0 = Fixed (rates will go up), rateType 1 = Variable (rates will go down)
      if (rateDirection === "up") {
        return market.rateType === 0; // Fixed markets predict rates going up
      } else if (rateDirection === "down") {
        return market.rateType === 1; // Variable markets predict rates going down
      }
      return true;
    });
  }, [markets, rateDirection, allMarketIds]);

  // Filter market IDs to match filtered markets
  const filteredMarketIds = useMemo(() => {
    if (!allMarketIds || rateDirection === "all") return allMarketIds;

    return allMarketIds.filter((marketId, index) => {
      const market = markets?.[index];
      if (!market) return false;

      if (rateDirection === "up") {
        return market.rateType === 0;
      } else if (rateDirection === "down") {
        return market.rateType === 1;
      }
      return true;
    });
  }, [allMarketIds, markets, rateDirection]);

  const isLoading = isLoadingIds || isLoadingMarkets;

  // Show loading state
  if (isLoading) {
    return (
      <>
        <Hero />
        <NetworkBanner />
        <div className="flex items-center justify-center min-h-[50vh]">
          <div className="text-center">
            <div className="loading loading-spinner loading-lg"></div>
            <p className="mt-4">Loading markets...</p>
          </div>
        </div>
      </>
    );
  }

  // Show no markets message
  if (!allMarketIds || allMarketIds.length === 0) {
    return (
      <>
        <div className="container mx-auto px-4 py-8">
          <div className="mb-8">
            <h1 className="text-4xl font-bold text-center mb-4">Markets</h1>
            <p className="text-center text-gray-600 max-w-2xl mx-auto">
              {hiddenByAllowlist > 0
                ? "No markets in this app's allowlist are currently available on this network."
                : "No markets have been deployed yet. Deploy contracts first to see markets."}
            </p>
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="container mx-auto px-4 py-8">
        <div className="mb-8" id="markets">
          <h1 className="text-4xl font-bold text-center mb-4">Markets</h1>
          <p className="text-center text-gray-600 max-w-2xl mx-auto mb-6">
            Make predictions across DeFi that interest rates will rise or fall
          </p>

          {/* Rate Direction Filter */}
          <div className="text-center mb-6">
            <h2 className="text-lg font-semibold mb-4">Which direction will DeFi rates go?</h2>
            {/* Phones: an iOS segmented control (equal thirds, short labels); sm+ keeps the buttons. */}
            <div
              role="radiogroup"
              aria-label="Rate direction"
              className="flex flex-wrap justify-center gap-2 sm:gap-4 max-sm:grid max-sm:grid-cols-3 max-sm:gap-1 max-sm:rounded-xl max-sm:bg-base-content/5 max-sm:p-1"
            >
              {(
                [
                  { value: "all", short: "Not sure", label: "Not Sure" },
                  { value: "up", short: "Up ↑", label: "Rates Going Up ↑" },
                  { value: "down", short: "Down ↓", label: "Rates Going Down ↓" },
                ] as const
              ).map(option => {
                const selected = rateDirection === option.value;
                return (
                  <button
                    key={option.value}
                    role="radio"
                    aria-checked={selected}
                    className={`btn max-sm:h-9 max-sm:min-h-9 max-sm:px-2 max-sm:text-sm ${
                      selected
                        ? "btn-primary"
                        : "btn-outline max-sm:border-transparent! max-sm:bg-transparent! max-sm:shadow-none!"
                    }`}
                    onClick={() => setRateDirection(option.value)}
                  >
                    <span className="sm:hidden">{option.short}</span>
                    <span className="max-sm:hidden">{option.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* {markets && markets.length > 0 ? (
          <MarketsTableCombined markets={markets} marketIds={allMarketIds} />
        ) : (
          <div className="text-center py-12">
            <div className="text-2xl font-semibold mb-2">Markets Found!</div>
            <p className="text-gray-600">Found {allMarketIds.length} market(s), loading market data...</p>
          </div>
        )} */}

        {filteredMarkets && filteredMarkets.length > 0 ? (
          <MarketsTable markets={filteredMarkets} marketIds={filteredMarketIds || []} />
        ) : markets && markets.length > 0 ? (
          <div className="text-center py-12">
            <div className="text-2xl font-semibold mb-2">No Markets Match Filter</div>
            <p className="text-gray-600">
              No markets found for &quot;
              {rateDirection === "up"
                ? "DeFi rates will go up"
                : rateDirection === "down"
                  ? "DeFi rates will go down"
                  : "Not Sure"}
              &quot;.
            </p>
            <button className="btn btn-primary mt-4" onClick={() => setRateDirection("all")}>
              Show All Markets
            </button>
          </div>
        ) : (
          <div className="text-center py-12">
            <div className="text-2xl font-semibold mb-2">Markets Found!</div>
            <p className="text-gray-600">Found {allMarketIds?.length || 0} market(s), loading market data...</p>
          </div>
        )}

        <NetworkInfo />
      </div>
    </>
  );
};

export default Markets;
