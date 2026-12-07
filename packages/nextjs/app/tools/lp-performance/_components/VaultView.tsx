"use client";

import React, { useState } from "react";
import { formatUnits } from "viem";
import { Address } from "~~/components/scaffold-eth";
import { AdapterPerformance, useVaultPerformance } from "~~/hooks/useVaultPerformance";
import { formatAsPercentage } from "~~/utils/swapMarkets/yieldCalculations";

const formatCurrency = (value: bigint) => {
  const amount = Number(value) / 1e6;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);
};

const formatSharePrice = (value: bigint) => {
  const price = Number(value) / 1e18;
  return `$${price.toFixed(6)}`;
};

const ReturnBadge = ({ value }: { value: number }) => {
  const formatted = formatAsPercentage(value) || "0.00%";
  if (value > 0) return <span className="text-success font-semibold">+{formatted}</span>;
  if (value < 0) return <span className="text-error font-semibold">{formatted}</span>;
  return <span className="text-base-content/60">{formatted}</span>;
};

const PnLDisplay = ({ value }: { value: bigint }) => {
  const formatted = formatCurrency(value < 0n ? -value : value);
  if (value > 0n) return <span className="text-success font-semibold">+{formatted}</span>;
  if (value < 0n) return <span className="text-error font-semibold">-{formatted}</span>;
  return <span className="text-base-content/60">{formatted}</span>;
};

const UtilizationBar = ({ value }: { value: number }) => {
  const pct = isNaN(value) ? 0 : Math.round(value * 100);
  return (
    <div className="flex items-center gap-2">
      <progress className="progress progress-primary w-16 h-2" value={pct} max={100} />
      <span className="text-xs">{pct}%</span>
    </div>
  );
};

const AdapterDetail = ({ adapter }: { adapter: AdapterPerformance }) => {
  const poolOwnership =
    adapter.poolTotalShares > 0n
      ? ((Number(adapter.shares) / Number(adapter.poolTotalShares)) * 100).toFixed(2)
      : "0.00";

  return (
    <tr className="bg-base-200/50">
      <td colSpan={6}>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 py-3 px-4">
          <div>
            <div className="text-xs text-base-content/60">Adapter</div>
            <Address address={adapter.adapterAddress} />
          </div>
          <div>
            <div className="text-xs text-base-content/60">Cost Basis</div>
            <div className="font-semibold">{formatCurrency(adapter.costBasis)}</div>
          </div>
          <div>
            <div className="text-xs text-base-content/60">Pool Ownership</div>
            <div className="font-semibold">{poolOwnership}%</div>
          </div>
          <div>
            <div className="text-xs text-base-content/60">Your Shares</div>
            <div className="font-semibold">{formatUnits(adapter.shares, 6)}</div>
          </div>
          <div>
            <div className="text-xs text-base-content/60">Pool Total Shares</div>
            <div className="font-semibold">{formatUnits(adapter.poolTotalShares, 6)}</div>
          </div>
          <div>
            <div className="text-xs text-base-content/60">Total Pool Collateral</div>
            <div className="font-semibold">{formatCurrency(adapter.poolTotalCollateral)}</div>
          </div>
          <div>
            <div className="text-xs text-base-content/60">Locked Collateral</div>
            <div className="font-semibold">{formatCurrency(adapter.poolLockedCollateral)}</div>
          </div>
          <div>
            <div className="text-xs text-base-content/60">Available Collateral</div>
            <div className="font-semibold">
              {formatCurrency(BigInt(adapter.poolTotalCollateral) - BigInt(adapter.poolLockedCollateral))}
            </div>
          </div>
          <div>
            <div className="text-xs text-base-content/60">Reference Rate Oracle</div>
            <div className="font-mono text-xs break-all">{adapter.referenceRateOracle}</div>
          </div>
          <div className="col-span-2 md:col-span-4">
            <div className="text-xs text-base-content/60">Market ID</div>
            <div className="font-mono text-xs break-all">{adapter.marketId}</div>
          </div>
        </div>
      </td>
    </tr>
  );
};

export const VaultView = () => {
  const { uniqueVaults, selectedVault, setSelectedVault, data, isLoading, error, isSupported, refetch } =
    useVaultPerformance();

  const [expandedAdapter, setExpandedAdapter] = useState<string | null>(null);

  if (!isSupported) {
    return (
      <div className="alert alert-warning">
        <span>Adapter factory not available on this network.</span>
      </div>
    );
  }

  return (
    <>
      {/* Vault Selector */}
      <div className="card bg-base-100 shadow-xl mb-8">
        <div className="card-body py-4">
          <div className="flex gap-2 items-end">
            <div className="form-control flex-1">
              <label className="label">
                <span className="label-text">Select Vault</span>
              </label>
              <select
                className="select select-bordered w-full font-mono"
                value={selectedVault || ""}
                onChange={e => setSelectedVault(e.target.value ? (e.target.value as `0x${string}`) : undefined)}
              >
                <option value="">Choose a vault...</option>
                {uniqueVaults.map(v => (
                  <option key={v.vaultAddress} value={v.vaultAddress}>
                    {v.vaultAddress.slice(0, 10)}... — {formatUnits(v.vaultBalance, 6)} USDC — {v.adapterCount} adapter
                    {v.adapterCount !== 1 ? "s" : ""}
                  </option>
                ))}
              </select>
            </div>
            {selectedVault && (
              <button className="btn btn-ghost btn-sm" onClick={refetch} disabled={isLoading}>
                {isLoading ? <span className="loading loading-spinner loading-xs" /> : "Refresh"}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Loading */}
      {isLoading && selectedVault && (
        <div className="flex justify-center py-12">
          <span className="loading loading-spinner loading-lg" />
        </div>
      )}

      {/* Error */}
      {error && (
        <div className="alert alert-error mb-8">
          <span>{error}</span>
        </div>
      )}

      {/* Results */}
      {data && !isLoading && (
        <div className="card bg-base-100 shadow-xl">
          <div className="card-body">
            {/* Vault Header */}
            <div className="flex justify-between items-start mb-2">
              <div>
                <div className="text-sm text-base-content/60">Vault</div>
                <Address address={data.vaultAddress} />
              </div>
              <div className="text-right">
                <div className="text-sm text-base-content/60">Total Allocated</div>
                <div className="text-2xl font-bold">{formatCurrency(data.totalAllocated)}</div>
              </div>
            </div>

            {/* Summary Stats */}
            {data.adapters.length > 1 && (
              <>
                <div className="divider my-2" />
                <div className="grid grid-cols-2 md:grid-cols-3 gap-4 mb-2">
                  <div>
                    <div className="text-xs text-base-content/60">Total P&L</div>
                    <div className="text-lg font-semibold">
                      <PnLDisplay value={data.totalPnL} />
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-base-content/60">Weighted Return</div>
                    <div className="text-lg font-semibold">
                      {data.weightedReturn !== null ? <ReturnBadge value={data.weightedReturn} /> : "N/A"}
                    </div>
                    <div className="text-xs text-base-content/50">Since inception</div>
                  </div>
                  <div>
                    <div className="text-xs text-base-content/60">Adapters</div>
                    <div className="text-lg font-semibold">{data.adapters.length}</div>
                  </div>
                </div>
              </>
            )}

            {/* Adapters Table */}
            <div className="divider my-2">LP Adapters</div>
            {data.adapters.length === 0 ? (
              <div className="text-center py-6 text-base-content/60">No LP adapters found for this vault.</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Market</th>
                      <th className="text-right">Allocation</th>
                      <th className="text-right">Share Price</th>
                      <th className="text-right">Return</th>
                      <th className="text-right">P&L</th>
                      <th>Utilization</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.adapters
                      .sort((a, b) => Number(b.value) - Number(a.value))
                      .map(adapter => {
                        const isExpanded = expandedAdapter === adapter.adapterAddress;
                        return (
                          <React.Fragment key={adapter.adapterAddress}>
                            <tr
                              className="hover cursor-pointer"
                              onClick={() => setExpandedAdapter(isExpanded ? null : adapter.adapterAddress)}
                            >
                              <td>
                                <div className="font-medium">{adapter.marketName}</div>
                              </td>
                              <td className="text-right font-semibold">{formatCurrency(adapter.value)}</td>
                              <td className="text-right">{formatSharePrice(adapter.sharePrice)}</td>
                              <td className="text-right">
                                <ReturnBadge value={adapter.returnPct} />
                              </td>
                              <td className="text-right">
                                <PnLDisplay value={adapter.pnl} />
                              </td>
                              <td>
                                <UtilizationBar value={adapter.utilization} />
                              </td>
                            </tr>
                            {isExpanded && <AdapterDetail adapter={adapter} />}
                          </React.Fragment>
                        );
                      })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Empty State */}
      {!selectedVault && !isLoading && (
        <div className="card bg-base-100 shadow-xl">
          <div className="card-body text-center py-12 text-base-content/60">
            <p className="text-xl mb-2">Select a vault to view performance</p>
            <p className="text-sm">
              {uniqueVaults.length === 0
                ? "No vaults found. Create a vault and LP adapter first."
                : `${uniqueVaults.length} vault${uniqueVaults.length !== 1 ? "s" : ""} available.`}
            </p>
          </div>
        </div>
      )}
    </>
  );
};
