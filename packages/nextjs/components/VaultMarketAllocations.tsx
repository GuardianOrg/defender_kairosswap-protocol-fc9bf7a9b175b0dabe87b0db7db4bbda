"use client";

import React from "react";
import { formatUnits } from "viem";
import { useOracleDescription } from "~~/hooks/scaffold-eth/useOracleDescription";
import { MarketAllocationWithOracle } from "~~/hooks/useVaultDetail";

interface VaultMarketAllocationsProps {
  allocations: MarketAllocationWithOracle[];
  totalAssets: bigint;
  assetSymbol?: string;
  isLoading?: boolean;
}

/**
 * Row component for market allocation (uses hook for oracle description)
 */
const AllocationRow: React.FC<{
  allocation: MarketAllocationWithOracle;
  totalAssets: bigint;
  assetSymbol?: string;
}> = ({ allocation, totalAssets, assetSymbol }) => {
  const { oracleDescription, isLoadingDescription } = useOracleDescription(allocation.referenceRateOracle);

  // Calculate allocation percentage
  const percentage = totalAssets > 0n ? (Number(allocation.value) / Number(totalAssets)) * 100 : 0;

  // Format value - assume 6 decimals for stablecoins
  const formattedValue = formatUnits(allocation.value, 6);
  const displayValue = Number(formattedValue).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  // Truncate market ID for display
  const truncatedId = `${allocation.marketId.slice(0, 10)}...${allocation.marketId.slice(-6)}`;

  return (
    <tr className="hover:bg-base-200">
      <td className="font-mono text-sm">{truncatedId}</td>
      <td>
        {isLoadingDescription ? (
          <span className="loading loading-spinner loading-xs"></span>
        ) : (
          <span className="font-semibold">{oracleDescription || "Unknown Market"}</span>
        )}
      </td>
      <td className="cell-num">{percentage.toFixed(2)}%</td>
      <td className="cell-num">
        {displayValue} {assetSymbol || ""}
      </td>
    </tr>
  );
};

/**
 * Card component for market allocation (mobile)
 */
const AllocationCard: React.FC<{
  allocation: MarketAllocationWithOracle;
  totalAssets: bigint;
  assetSymbol?: string;
}> = ({ allocation, totalAssets, assetSymbol }) => {
  const { oracleDescription, isLoadingDescription } = useOracleDescription(allocation.referenceRateOracle);

  // Calculate allocation percentage
  const percentage = totalAssets > 0n ? (Number(allocation.value) / Number(totalAssets)) * 100 : 0;

  // Format value
  const formattedValue = formatUnits(allocation.value, 6);
  const displayValue = Number(formattedValue).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  // Truncate market ID for display
  const truncatedId = `${allocation.marketId.slice(0, 10)}...${allocation.marketId.slice(-6)}`;

  return (
    <div className="card">
      <div className="card-body p-4">
        {/* Market Name */}
        <div className="mb-2">
          {isLoadingDescription ? (
            <span className="loading loading-spinner loading-xs"></span>
          ) : (
            <span className="font-semibold">{oracleDescription || "Unknown Market"}</span>
          )}
        </div>

        {/* Market ID */}
        <div className="mb-2">
          <span className="text-base-content/60 text-sm">Market ID: </span>
          <span className="font-mono text-sm">{truncatedId}</span>
        </div>

        {/* Allocation and Value */}
        <div className="flex justify-between items-center">
          <div>
            <span className="text-base-content/60 text-sm">Allocation</span>
            <div className="font-semibold font-mono">{percentage.toFixed(2)}%</div>
          </div>
          <div className="text-right">
            <span className="text-base-content/60 text-sm">Value</span>
            <div className="font-semibold font-mono">
              {displayValue} {assetSymbol || ""}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

/**
 * VaultMarketAllocations component - displays market allocations for a vault
 */
const VaultMarketAllocations: React.FC<VaultMarketAllocationsProps> = ({
  allocations,
  totalAssets,
  assetSymbol,
  isLoading,
}) => {
  if (isLoading) {
    return (
      <div className="flex justify-center items-center py-8">
        <span className="loading loading-spinner loading-lg"></span>
      </div>
    );
  }

  if (allocations.length === 0) {
    return (
      <div className="card">
        <div className="card-body">
          <h2 className="card-title">Market Allocations</h2>
          <p className="text-base-content/60">No market allocations found for this vault.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="card">
      <div className="card-body">
        <h2 className="card-title mb-4">Market Allocations</h2>

        {/* Desktop Table View */}
        <div className="hidden lg:block overflow-x-auto">
          <table className="table w-full">
            <thead>
              <tr>
                <th>Market ID</th>
                <th>Market Name</th>
                <th className="cell-num">Allocation</th>
                <th className="cell-num">Value</th>
              </tr>
            </thead>
            <tbody>
              {allocations.map(allocation => (
                <AllocationRow
                  key={allocation.marketId}
                  allocation={allocation}
                  totalAssets={totalAssets}
                  assetSymbol={assetSymbol}
                />
              ))}
            </tbody>
          </table>
        </div>

        {/* Mobile Card View */}
        <div className="lg:hidden space-y-3">
          {allocations.map(allocation => (
            <AllocationCard
              key={allocation.marketId}
              allocation={allocation}
              totalAssets={totalAssets}
              assetSymbol={assetSymbol}
            />
          ))}
        </div>
      </div>
    </div>
  );
};

export default VaultMarketAllocations;
