"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import Image from "next/image";
import { useQueryClient } from "@tanstack/react-query";
import type { NextPage } from "next";
import { formatUnits } from "viem";
import { useAccount } from "wagmi";
import { Address } from "~~/components/scaffold-eth";
import { useScaffoldWriteContract, useTargetNetwork } from "~~/hooks/scaffold-eth";
import {
  MarketLifetimeVolume,
  SwapStatusStats,
  useAllMarketLifetimeVolume,
  useAllMarketOpenSwapCounts,
  useMarketSwapStats,
} from "~~/hooks/useIndexer";
import { getWhitelistedMarketIds } from "~~/utils/marketWhitelist";
import { indexerChainName } from "~~/utils/scaffold-eth";
import {
  MarketData,
  formatSwapTerm,
  useAllMarketsView,
  useMarketPoolState,
  useOracleDescription,
  useRiskPremium,
  useTokenDecimals,
  useTokenSymbol,
} from "~~/utils/swapMarkets";
import { calculateUtilization } from "~~/utils/swapMarkets/lpPerformanceCalcs";
import TOKEN_IMAGES from "~~/utils/tokenImgs";

// Notional is in the market's swap token, not USD — dev chains (sepolia) have no USD price.
const formatTokenCompact = (raw: bigint, decimals: number): string =>
  new Intl.NumberFormat("en-US", {
    notation: "compact",
    compactDisplay: "short",
    maximumFractionDigits: 2,
  }).format(Number(formatUnits(raw, decimals)));

// Share prices are unitless WAD ratios (collateral atoms per share), not USD.
const formatWadPrice = (v: bigint | undefined): string =>
  v === undefined ? "-" : Number(formatUnits(v, 18)).toFixed(6);

// Utils.NUM_RATE_BANDS — buckets are keyed by (expiry window, baseRate band), so the
// occupiable sub-bucket space is numBuckets × NUM_RATE_BANDS, not numBuckets.
const NUM_RATE_BANDS = 9;

type SortKey =
  | "marketId"
  | "oracle"
  | "swapTerm"
  | "rateType"
  | "collateral"
  | "totalCollateral"
  | "lockedCollateral"
  | "utilization"
  | "prices"
  | "status"
  | "openSwaps"
  | "volume";

type SortDir = "asc" | "desc";

// Per-row values only the row's own async reads know (oracle description, token metadata,
// pool state) — reported up so the table can sort on them.
type RowSortInfo = {
  oracleDescription?: string;
  symbol?: string;
  decimals?: number;
  burnPrice?: bigint;
  flagged?: boolean;
};

// Terminated wins regardless of the allowlist (a terminated market is terminal either way);
// a live market off the allowlist is "Unknown" — deployed on-chain but not vetted for prod.
type MarketStatus = "active" | "unknown" | "terminated";

const marketStatus = (terminated: boolean, whitelisted: boolean): MarketStatus =>
  terminated ? "terminated" : whitelisted ? "active" : "unknown";

const STATUS_BADGE: Record<MarketStatus, { label: string; className: string; title: string }> = {
  active: { label: "Active", className: "badge-success", title: "Live and on the prod allowlist" },
  unknown: {
    label: "Unknown",
    className: "badge-warning",
    title: "Live but not on the prod allowlist (market_whitelist.ts) for this chain",
  },
  terminated: { label: "Terminated", className: "badge-error", title: "Terminated — no new swaps" },
};

const STATUS_ORDER: Record<MarketStatus, number> = { active: 0, unknown: 1, terminated: 2 };

const COLUMNS: { key: SortKey; label: string; align?: "right" | "center"; title?: string }[] = [
  { key: "marketId", label: "Market ID" },
  { key: "oracle", label: "Oracle Description" },
  { key: "swapTerm", label: "Swap Term" },
  { key: "rateType", label: "Rate Type" },
  { key: "collateral", label: "Collateral" },
  { key: "totalCollateral", label: "Total Collateral", align: "right" },
  { key: "lockedCollateral", label: "Collateral Locked", align: "right", title: "Collateral backing open swaps" },
  {
    key: "utilization",
    label: "Utilization %",
    align: "right",
    title: "Locked / total collateral — warning near the kink, error at or above it",
  },
  { key: "prices", label: "Mint / Burn / Fair", align: "right", title: "Sorts by burn price" },
  {
    key: "status",
    label: "Status",
    title: "Active = live + whitelisted · Unknown = live, not whitelisted · Terminated",
  },
  { key: "openSwaps", label: "Open Swaps", align: "right" },
  { key: "volume", label: "Total Volume", align: "right", title: "Lifetime notional opened, in the collateral token" },
];

const tokenAmount = (raw: bigint | undefined, decimals: number | undefined): number | undefined =>
  raw === undefined || decimals === undefined ? undefined : Number(formatUnits(raw, decimals));

const MarketTools: NextPage = () => {
  const { targetNetwork } = useTargetNetwork();
  const indexerChain = indexerChainName(targetNetwork);
  // Page-local, unlike the shared dev-only ProdOnlyToggle: this is an ops surface, so the
  // allowlist must stay optional on prod builds too (where the shared store is pinned on).
  // Defaults on, like every other market surface. On = Active only (live + whitelisted);
  // off = every market, Unknown and Terminated included.
  const [prodOnly, setProdOnly] = useState(true);
  const [selectedMarket, setSelectedMarket] = useState<{ market: MarketData; marketId: string } | null>(null);
  // One query each covers every row in the table — aggregated client-side.
  const {
    volumes: lifetimeVolumes,
    isLoading: volumesLoading,
    error: volumesError,
  } = useAllMarketLifetimeVolume(indexerChain);
  const {
    counts: openSwapCounts,
    isLoading: openSwapsLoading,
    error: openSwapsError,
  } = useAllMarketOpenSwapCounts(indexerChain);
  const whitelistedIds = getWhitelistedMarketIds(targetNetwork.id);

  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir } | null>(null);
  const [rowInfo, setRowInfo] = useState<Record<string, RowSortInfo>>({});
  const reportRowInfo = useCallback((marketId: string, info: RowSortInfo) => {
    setRowInfo(prev => {
      const cur = prev[marketId];
      if (
        cur &&
        cur.oracleDescription === info.oracleDescription &&
        cur.symbol === info.symbol &&
        cur.decimals === info.decimals &&
        cur.burnPrice === info.burnPrice &&
        cur.flagged === info.flagged
      ) {
        return prev;
      }
      return { ...prev, [marketId]: info };
    });
  }, []);

  // First click sorts ascending, second descending, third clears back to on-chain order.
  const toggleSort = (key: SortKey) =>
    setSort(prev => {
      if (prev?.key !== key) return { key, dir: "asc" };
      if (prev.dir === "asc") return { key, dir: "desc" };
      return null;
    });

  // Fetch all markets
  const {
    marketsData: markets,
    marketIds: allMarketIds,
    totalMarkets,
    isLoading,
    error: marketsError,
  } = useAllMarketsView(0, 100, prodOnly);

  // Filter by index so `markets[i]` ↔ `marketIds[i]` stay aligned. "Prod Only" narrows to
  // Active markets: not terminated and on the chain's allowlist (market_whitelist.ts).
  const { filteredMarkets, filteredMarketIds } = useMemo(() => {
    const outMarkets: MarketData[] = [];
    const outIds: string[] = [];
    if (!markets || !allMarketIds) return { filteredMarkets: outMarkets, filteredMarketIds: outIds };

    markets.forEach((market, index) => {
      const marketId = allMarketIds[index];
      if (!marketId) return;
      if (prodOnly && marketStatus(market.terminated, whitelistedIds.has(marketId.toLowerCase())) !== "active") return;
      outMarkets.push(market);
      outIds.push(marketId);
    });
    return { filteredMarkets: outMarkets, filteredMarketIds: outIds };
  }, [markets, allMarketIds, prodOnly, whitelistedIds]);

  const rows = useMemo(() => {
    const base = filteredMarkets.map((market, index) => ({ market, marketId: filteredMarketIds[index] }));
    if (!sort) return base;

    const valueOf = ({ market, marketId }: { market: MarketData; marketId: string }): string | number | undefined => {
      const id = marketId.toLowerCase();
      const info = rowInfo[marketId] ?? {};
      switch (sort.key) {
        case "marketId":
          return id;
        case "oracle":
          return info.oracleDescription;
        case "swapTerm":
          return Number(market.swapTerm);
        case "rateType":
          return market.rateType;
        case "collateral":
          return info.symbol;
        case "totalCollateral":
          return tokenAmount(market.pool?.totalCollateral, info.decimals);
        case "lockedCollateral":
          return tokenAmount(market.pool?.lockedCollateral, info.decimals);
        case "utilization":
          return market.pool
            ? calculateUtilization(market.pool.lockedCollateral, market.pool.totalCollateral)
            : undefined;
        case "prices":
          return info.burnPrice === undefined ? undefined : Number(formatUnits(info.burnPrice, 18));
        // Status first, then markets carrying a Cap binds / LP ops blocked badge.
        case "status":
          return STATUS_ORDER[marketStatus(market.terminated, whitelistedIds.has(id))] * 2 + (info.flagged ? 1 : 0);
        case "openSwaps":
          return openSwapsError ? undefined : (openSwapCounts.get(id) ?? 0);
        case "volume":
          return volumesError ? undefined : tokenAmount(lifetimeVolumes.get(id)?.notional ?? 0n, info.decimals);
      }
    };

    const dir = sort.dir === "asc" ? 1 : -1;
    return base
      .map(row => ({ row, value: valueOf(row) }))
      .sort((a, b) => {
        // Unknown values (still loading, failed read) always sink to the bottom.
        if (a.value === undefined || b.value === undefined) {
          return a.value === undefined ? (b.value === undefined ? 0 : 1) : -1;
        }
        const cmp =
          typeof a.value === "string" && typeof b.value === "string"
            ? a.value.localeCompare(b.value, undefined, { sensitivity: "base" })
            : Number(a.value) - Number(b.value);
        return cmp * dir;
      })
      .map(({ row }) => row);
  }, [
    filteredMarkets,
    filteredMarketIds,
    sort,
    rowInfo,
    whitelistedIds,
    openSwapCounts,
    openSwapsError,
    lifetimeVolumes,
    volumesError,
  ]);

  return (
    <div className="container mx-auto px-4 py-8">
      <div className="mb-8">
        <h1 className="text-4xl font-bold mb-4">Market Tools</h1>
        <p className="text-gray-600 mb-6">View and manage all markets</p>

        {/* Filter Toggle — markets have no paused state, only terminated (by the owner, or
            automatically by the dead-oracle settlement fallback) */}
        <div className="flex flex-wrap items-center gap-x-8 gap-y-3 mb-6">
          <label
            className="flex items-center gap-3 cursor-pointer"
            title="Only Active markets: live and on the prod allowlist (market_whitelist.ts) for this chain. Off shows Unknown and Terminated too."
          >
            <span className="text-sm font-medium text-gray-700">Prod Only (whitelisted)</span>
            <input
              type="checkbox"
              className="toggle toggle-primary"
              checked={prodOnly}
              onChange={() => setProdOnly(!prodOnly)}
              aria-label="Toggle show only whitelisted markets"
            />
          </label>
        </div>
      </div>

      {/* Loading State */}
      {isLoading && (
        <div className="flex items-center justify-center min-h-[50vh]">
          <div className="text-center">
            <div className="loading loading-spinner loading-lg"></div>
            <p className="mt-4">Loading markets...</p>
          </div>
        </div>
      )}

      {/* Error State */}
      {marketsError && (
        <div className="text-center py-12">
          <div className="text-2xl font-semibold mb-2 text-error">Error Loading Markets</div>
          <p className="text-gray-600 mb-4">{String(marketsError)}</p>
          <button className="btn btn-primary" onClick={() => window.location.reload()}>
            Retry
          </button>
        </div>
      )}

      {/* No Markets State */}
      {!isLoading && !marketsError && (!filteredMarkets || filteredMarkets.length === 0) && (
        <div className="text-center py-12">
          <div className="text-2xl font-semibold mb-2">No Markets Found</div>
          <p className="text-gray-600">
            {prodOnly
              ? "No active whitelisted markets on this chain. Try disabling 'Prod Only'."
              : "No markets available."}
          </p>
        </div>
      )}

      {/* Markets Table */}
      {!isLoading && !marketsError && filteredMarkets && filteredMarkets.length > 0 && (
        <div className="overflow-x-auto">
          <table className="table w-full">
            <thead>
              <tr>
                {COLUMNS.map(col => {
                  const active = sort?.key === col.key;
                  return (
                    <th
                      key={col.key}
                      className={`cursor-pointer select-none hover:text-primary focus:text-primary ${
                        col.align === "right" ? "text-right" : col.align === "center" ? "text-center" : ""
                      } ${active ? "text-primary" : ""}`}
                      title={col.title}
                      tabIndex={0}
                      aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
                      onClick={() => toggleSort(col.key)}
                      onKeyDown={e => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          toggleSort(col.key);
                        }
                      }}
                    >
                      {col.label}
                      <span className="ml-1 inline-block w-3">{active ? (sort.dir === "asc" ? "▲" : "▼") : ""}</span>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ market, marketId }) => (
                <MarketRow
                  key={marketId}
                  marketId={marketId}
                  market={market}
                  chainId={Number(targetNetwork.id)}
                  isProd={whitelistedIds.has(marketId.toLowerCase())}
                  volume={volumesError ? undefined : lifetimeVolumes.get(marketId.toLowerCase())}
                  volumeLoading={volumesLoading}
                  volumeError={volumesError !== null}
                  openSwaps={openSwapsError ? undefined : (openSwapCounts.get(marketId.toLowerCase()) ?? 0)}
                  openSwapsLoading={openSwapsLoading}
                  onReportSortInfo={reportRowInfo}
                  onClick={() => setSelectedMarket({ market, marketId })}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Market Details Modal */}
      {selectedMarket && (
        <MarketModal
          market={selectedMarket.market}
          marketId={selectedMarket.marketId}
          chainId={Number(targetNetwork.id)}
          indexerChain={indexerChain}
          onClose={() => setSelectedMarket(null)}
        />
      )}

      {/* Summary */}
      {!isLoading && !marketsError && filteredMarkets && filteredMarkets.length > 0 && (
        <div className="mt-6 text-sm text-gray-600">
          {/* totalMarkets is the on-chain count matching the filter; the fetched page is capped at 100 */}
          Showing {filteredMarkets.length} of {totalMarkets ?? markets?.length ?? 0} {prodOnly ? "live " : ""}markets
          {prodOnly && " (Active only)"}
          {totalMarkets !== undefined && totalMarkets > (markets?.length ?? 0) && " (page limit 100 — list truncated)"}
        </div>
      )}
    </div>
  );
};

// Separate component for each market row to handle oracle description loading
const MarketRow = ({
  marketId,
  market,
  chainId,
  isProd,
  volume,
  volumeLoading,
  volumeError,
  openSwaps,
  openSwapsLoading,
  onReportSortInfo,
  onClick,
}: {
  marketId: string;
  market: MarketData;
  chainId: number;
  isProd: boolean;
  /** Undefined while loading, after a failed fetch, or when the market has never had a swap. */
  volume: MarketLifetimeVolume | undefined;
  volumeLoading: boolean;
  /** Distinguishes "no swaps yet" (0) from "indexer query failed" (dash). */
  volumeError: boolean;
  /** Undefined when the indexer count query failed — rendered as a dash, never a false 0. */
  openSwaps: number | undefined;
  openSwapsLoading: boolean;
  onReportSortInfo: (marketId: string, info: RowSortInfo) => void;
  onClick: () => void;
}) => {
  const { description: oracleDescription, isLoading: isLoadingOracleDescription } = useOracleDescription(
    market.referenceRateOracle,
    chainId,
  );

  // Get swap token decimals and symbol for proper collateral formatting
  const { data: swapTokenDecimals } = useTokenDecimals(market.swapToken, chainId);
  const decimals = Array.isArray(swapTokenDecimals) ? swapTokenDecimals[0] : swapTokenDecimals;
  const { symbol: swapTokenSymbol, isLoading: symbolLoading } = useTokenSymbol(market.swapToken);
  // Mapped icon only — same rule as MarketsTable (no monogram fallback on blueprint).
  const tokenIconPath = swapTokenSymbol ? TOKEN_IMAGES[swapTokenSymbol.toLowerCase()] : undefined;

  // Transactable mint/burn prices + fair midpoint and the LP-gate flags in one call
  const { poolState, isLoading: isLoadingPoolState } = useMarketPoolState(marketId);

  useEffect(() => {
    onReportSortInfo(marketId, {
      oracleDescription: oracleDescription || undefined,
      symbol: swapTokenSymbol,
      decimals,
      burnPrice: poolState?.burnPrice,
      flagged: !!(poolState?.capBinds || poolState?.lpOpsBlocked),
    });
  }, [onReportSortInfo, marketId, oracleDescription, swapTokenSymbol, decimals, poolState]);

  const [copied, setCopied] = useState(false);

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard.writeText(marketId);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  // Format a pool collateral amount
  const formatCollateral = (raw: bigint | undefined) => {
    if (decimals === undefined) return "Loading...";
    if (raw === undefined) return "-";

    try {
      const formatted = formatUnits(BigInt(raw), decimals);
      const num = Number(formatted);
      return new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: "USD",
        minimumFractionDigits: 0,
        maximumFractionDigits: 0,
      }).format(num);
    } catch {
      return "-";
    }
  };

  // Lifetime notional opened in this market, in the collateral token. A market with no
  // swaps has no indexer rows, so a missing entry after a successful fetch is a real 0.
  const formatVolume = () => {
    if (volumeLoading) return "...";
    if (volumeError || decimals === undefined) return "—";
    const notional = volume?.notional ?? 0n;
    return `${formatTokenCompact(notional, decimals)}${swapTokenSymbol ? ` ${swapTokenSymbol}` : ""}`;
  };
  const volumeTitle =
    volume && decimals !== undefined
      ? `${Number(formatUnits(volume.notional, decimals)).toLocaleString("en-US")} ${swapTokenSymbol ?? ""}`.trim() +
        (volume.usd > 0 ? ` (≈ $${volume.usd.toLocaleString("en-US", { maximumFractionDigits: 0 })})` : "")
      : undefined;

  // Same formula as Views.viewMarketPoolState's utilizationWad (locked / total, 0 on an empty pool),
  // colored against the market's kink so under-collateralized markets stand out.
  const utilization = market.pool
    ? calculateUtilization(market.pool.lockedCollateral, market.pool.totalCollateral)
    : undefined;
  const kink = Number(formatUnits(BigInt(market.kinkUtilization ?? 0), 18));
  const utilizationClass =
    utilization === undefined || kink <= 0
      ? ""
      : utilization >= kink
        ? "text-error font-semibold"
        : utilization >= kink * 0.8
          ? "text-warning font-semibold"
          : "";

  const status = STATUS_BADGE[marketStatus(market.terminated, isProd)];

  return (
    <tr className="hover:bg-base-200 cursor-pointer" onClick={onClick}>
      <td className="font-mono text-xs">
        <div className="flex items-center gap-2">
          <span title={marketId}>
            {marketId.slice(0, 6)}...{marketId.slice(-4)}
          </span>
          <button onClick={handleCopy} className="btn btn-xs btn-ghost" title="Copy market ID">
            {copied ? "✓" : "📋"}
          </button>
        </div>
      </td>
      <td>{isLoadingOracleDescription ? "Loading..." : oracleDescription || "No description"}</td>
      <td>{formatSwapTerm(Number(market.swapTerm))}</td>
      <td>
        <span className={`badge ${market.rateType === 0 ? "badge-success" : "badge-warning"}`}>
          {market.rateType === 0 ? "Fixed" : "Variable"}
        </span>
      </td>
      <td>
        {symbolLoading ? (
          <span className="loading loading-spinner loading-xs"></span>
        ) : (
          <div className="flex items-center gap-2">
            {tokenIconPath && (
              <Image
                src={tokenIconPath}
                alt={swapTokenSymbol || ""}
                width={20}
                height={20}
                className="rounded-full"
                onError={e => {
                  e.currentTarget.style.display = "none";
                }}
              />
            )}
            <span className="text-sm">{swapTokenSymbol ?? "--"}</span>
          </div>
        )}
      </td>
      <td className="text-right">{formatCollateral(market.pool?.totalCollateral)}</td>
      <td className="text-right">{formatCollateral(market.pool?.lockedCollateral)}</td>
      <td
        className={`text-right font-mono ${utilizationClass}`}
        title={kink > 0 ? `Kink at ${(kink * 100).toFixed(2)}%` : undefined}
      >
        {utilization === undefined ? "-" : `${(utilization * 100).toFixed(2)}%`}
      </td>
      <td className="text-right font-mono text-xs">
        {isLoadingPoolState ? (
          "Loading..."
        ) : poolState ? (
          <>
            <div>{formatWadPrice(poolState.mintPrice)}</div>
            <div className="font-semibold">{formatWadPrice(poolState.burnPrice)}</div>
            <div className="text-gray-500" title="Informational netted-fair midpoint — not transactable">
              {formatWadPrice(poolState.fairPrice)}
            </div>
          </>
        ) : (
          "-"
        )}
      </td>
      <td>
        <div className="flex flex-col gap-1">
          <span className={`badge ${status.className}`} title={status.title}>
            {status.label}
          </span>
          {poolState?.capBinds && (
            <span
              className="badge badge-warning badge-sm"
              title="A bucket's buyer-side cap binds — liquidation pending"
            >
              Cap binds
            </span>
          )}
          {poolState?.lpOpsBlocked && (
            <span
              className="badge badge-error badge-sm"
              title="Expired-unsettled swap at queue head — LP ops revert E415"
            >
              LP ops blocked
            </span>
          )}
        </div>
      </td>
      <td className="text-right font-mono">
        {openSwapsLoading ? "..." : openSwaps === undefined ? "—" : openSwaps.toLocaleString()}
      </td>
      <td className="text-right font-mono" title={volumeTitle}>
        {formatVolume()}
      </td>
    </tr>
  );
};

// Market Details Modal Component
const MarketModal = ({
  market,
  marketId,
  chainId,
  indexerChain,
  onClose,
}: {
  market: MarketData;
  marketId: string;
  chainId: number;
  indexerChain: string;
  onClose: () => void;
}) => {
  const { description: referenceRateOracleDesc, isLoading: isLoadingReferenceOracle } = useOracleDescription(
    market.referenceRateOracle,
    chainId,
  );
  const { description: baseSwapRateOracleDesc, isLoading: isLoadingBaseOracle } = useOracleDescription(
    market.baseSwapRateOracle,
    chainId,
  );
  const { description: riskPremiumOracleDesc, isLoading: isLoadingRiskPremiumOracle } = useOracleDescription(
    market.riskPremiumOracle,
    chainId,
  );
  const {
    riskPremiumWad,
    oracleInvalid,
    isLoading: isLoadingRiskPremium,
  } = useRiskPremium(market.riskPremiumOracle, chainId);
  const { poolState } = useMarketPoolState(marketId);
  const {
    data: swapStats,
    isLoading: isLoadingSwapStats,
    error: swapStatsError,
  } = useMarketSwapStats(indexerChain, marketId);

  // ── Terminate market (owner-only, irreversible) ──
  const { address: connectedAddress } = useAccount();
  const queryClient = useQueryClient();
  const { writeContractAsync: writeSwapCoreAsync, isMining: isTerminating } = useScaffoldWriteContract({
    contractName: "SwapCore",
  });
  const [confirmTerminate, setConfirmTerminate] = useState(false);
  const [terminateError, setTerminateError] = useState<string | null>(null);
  // `market` is a snapshot from the 60s-polled viewAllMarkets read; reflect a confirmed
  // termination immediately rather than waiting for the next poll.
  const [terminatedLocally, setTerminatedLocally] = useState(false);
  const isTerminated = market.terminated || terminatedLocally;
  const isOwner = !!connectedAddress && connectedAddress.toLowerCase() === market.marketOwner?.toLowerCase();

  const handleTerminate = async () => {
    setTerminateError(null);
    try {
      // Resolves `undefined` (after its own toast) when the contract is unavailable or the
      // wallet declines the network switch — only a returned hash means the tx mined.
      const txHash = await writeSwapCoreAsync({ functionName: "terminateMarket", args: [marketId as `0x${string}`] });
      if (!txHash) return;
      setTerminatedLocally(true);
      setConfirmTerminate(false);
      // Refresh the polled viewAllMarkets read behind the table so the row flips to Terminated.
      queryClient.invalidateQueries();
    } catch (e) {
      setTerminateError((e as Error).message);
    }
  };

  const [copied, setCopied] = useState(false);

  const handleCopyMarketId = () => {
    navigator.clipboard.writeText(marketId);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  // Get swap token decimals and symbol for proper formatting
  const { data: swapTokenDecimals } = useTokenDecimals(market.swapToken, chainId);
  const decimals = Array.isArray(swapTokenDecimals) ? swapTokenDecimals[0] : swapTokenDecimals;
  const { symbol: swapTokenSymbol } = useTokenSymbol(market.swapToken);

  // Helper to format pool/token values with proper decimals
  const formatTokenValue = (value: any): string => {
    if (value === null || value === undefined) return "-";
    if (decimals === undefined) return `${Number(value).toLocaleString()} (loading decimals...)`;

    try {
      const formatted = formatUnits(BigInt(value), decimals);
      const num = Number(formatted);
      return `${num.toLocaleString(undefined, { maximumFractionDigits: 6 })} (${Number(value).toLocaleString()} raw)`;
    } catch {
      return String(value);
    }
  };

  return (
    <div className="modal modal-open">
      <div className="modal-box max-w-4xl max-h-[90vh] overflow-y-auto">
        <div className="flex items-start justify-between mb-4">
          <h3 className="font-bold text-lg">Market Details</h3>
          <button onClick={onClose} className="btn btn-sm btn-circle btn-ghost" aria-label="Close">
            ✕
          </button>
        </div>

        {/* Header with Oracle Description */}
        <div className="bg-base-200 p-4 rounded-lg mb-4">
          <h4 className="font-semibold text-xl mb-2">
            {isLoadingReferenceOracle ? "Loading..." : referenceRateOracleDesc || "Market"}
          </h4>
          <div className="flex items-center gap-2">
            <p className="text-sm text-gray-600 font-mono break-all flex-1">{marketId}</p>
            <button onClick={handleCopyMarketId} className="btn btn-sm btn-ghost" title="Copy market ID">
              {copied ? "✓ Copied" : "📋 Copy"}
            </button>
          </div>
        </div>

        {/* Market Metadata Grid */}
        <div className="grid grid-cols-1 gap-4">
          {/* Core Market Info */}
          <div className="collapse collapse-arrow bg-base-200">
            <input type="checkbox" defaultChecked />
            <div className="collapse-title font-semibold">Core Information</div>
            <div className="collapse-content">
              <table className="table table-sm w-full">
                <tbody>
                  <tr>
                    <td className="font-semibold">Rate Type</td>
                    <td>
                      <span className={`badge ${market.rateType === 0 ? "badge-success" : "badge-warning"}`}>
                        {market.rateType === 0
                          ? "BUY_FIXED — buyer pays fixed, receives floating"
                          : "BUY_FLOATING — buyer pays floating, receives fixed"}
                      </span>
                    </td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Swap Term</td>
                    <td>{formatSwapTerm(Number(market.swapTerm))}</td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Status</td>
                    <td>
                      <span className={`badge ${isTerminated ? "badge-error" : "badge-success"}`}>
                        {isTerminated ? "Terminated" : "Active"}
                      </span>
                    </td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Exists</td>
                    <td>{market.exists ? "Yes" : "No"}</td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Corresponding Market ID</td>
                    <td className="font-mono text-xs break-all">{market.correspondingMarketId || "-"}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          {/* Addresses */}
          <div className="collapse collapse-arrow bg-base-200">
            <input type="checkbox" defaultChecked />
            <div className="collapse-title font-semibold">Addresses</div>
            <div className="collapse-content">
              <table className="table table-sm w-full">
                <tbody>
                  <tr>
                    <td className="font-semibold">Swap Token</td>
                    <td>
                      <Address address={market.swapToken} />
                    </td>
                    <td className="text-sm text-gray-600">{swapTokenSymbol || "-"}</td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Reference Rate Oracle</td>
                    <td>
                      <Address address={market.referenceRateOracle} />
                    </td>
                    <td className="text-sm text-gray-600">
                      {isLoadingReferenceOracle ? "Loading..." : referenceRateOracleDesc || "-"}
                    </td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Base Swap Rate Oracle</td>
                    <td>
                      <Address address={market.baseSwapRateOracle} />
                    </td>
                    <td className="text-sm text-gray-600">
                      {isLoadingBaseOracle ? "Loading..." : baseSwapRateOracleDesc || "-"}
                    </td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Risk Premium Oracle</td>
                    <td>
                      <Address address={market.riskPremiumOracle} />
                    </td>
                    <td className="text-sm text-gray-600">
                      {isLoadingRiskPremiumOracle ? "Loading..." : riskPremiumOracleDesc || "-"}
                    </td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Market Owner</td>
                    <td>
                      <Address address={market.marketOwner} />
                    </td>
                    <td></td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          {/* Market Metrics */}
          <div className="collapse collapse-arrow bg-base-200">
            <input type="checkbox" />
            <div className="collapse-title font-semibold">Market Metrics</div>
            <div className="collapse-content">
              <table className="table table-sm w-full">
                <tbody>
                  <tr>
                    <td className="font-semibold">Bucket Geometry</td>
                    <td>
                      {market.numBuckets?.toString() || "0"} time buckets × {NUM_RATE_BANDS} rate bands ={" "}
                      {(Number(market.numBuckets || 0) * NUM_RATE_BANDS).toLocaleString()} sub-buckets
                    </td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Bucket Interval</td>
                    <td>
                      {market.bucketInterval ? formatSwapTerm(Number(market.bucketInterval)) : "-"} (
                      {market.bucketInterval?.toString() || "0"}s)
                    </td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Min Collateral</td>
                    <td>{formatTokenValue(market.minCollateral)}</td>
                  </tr>
                  <tr>
                    <td className="font-semibold">LP Whitelist</td>
                    <td>{market.lpWhitelistEnabled ? "Enabled" : "Disabled"}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          {/* Pool Information */}
          <div className="collapse collapse-arrow bg-base-200">
            <input type="checkbox" defaultChecked />
            <div className="collapse-title font-semibold">Pool Information</div>
            <div className="collapse-content">
              <table className="table table-sm w-full">
                <tbody>
                  <tr>
                    <td className="font-semibold">Total Shares</td>
                    <td>{formatTokenValue(market.pool.totalShares)}</td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Total Collateral</td>
                    <td>{formatTokenValue(market.pool.totalCollateral)}</td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Locked Collateral</td>
                    <td>{formatTokenValue(market.pool.lockedCollateral)}</td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Available Collateral</td>
                    <td>{poolState ? formatTokenValue(poolState.availableCollateral) : "-"}</td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Vesting Outstanding</td>
                    <td>{poolState ? formatTokenValue(poolState.vestingOutstanding) : "-"}</td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Mint Price</td>
                    <td className="font-mono">
                      {formatWadPrice(poolState?.mintPrice)} (what supplyCollateral mints at)
                    </td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Burn Price</td>
                    <td className="font-mono">
                      {formatWadPrice(poolState?.burnPrice)} (what withdrawCollateral burns at, pre vest-cap)
                    </td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Fair Price</td>
                    <td className="font-mono">
                      {formatWadPrice(poolState?.fairPrice)} (informational midpoint — not transactable)
                    </td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Utilization</td>
                    <td>
                      {poolState ? `${(Number(formatUnits(poolState.utilizationWad, 18)) * 100).toFixed(2)}%` : "-"}
                    </td>
                  </tr>
                  <tr>
                    <td className="font-semibold">LP Gates</td>
                    <td className="flex gap-2">
                      {poolState?.capBinds && (
                        <span
                          className="badge badge-warning"
                          title="A bucket's buyer-side cap binds — liquidation pending"
                        >
                          Cap binds
                        </span>
                      )}
                      {poolState?.lpOpsBlocked && (
                        <span
                          className="badge badge-error"
                          title="Expired-unsettled swap at queue head — supply/withdraw revert E415 until settled"
                        >
                          LP ops blocked (E415)
                        </span>
                      )}
                      {poolState && !poolState.capBinds && !poolState.lpOpsBlocked && (
                        <span className="badge badge-success">Clear</span>
                      )}
                      {!poolState && "-"}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          {/* Open Interest — swaps with status "open" (indexer) */}
          <div className="collapse collapse-arrow bg-base-200">
            <input type="checkbox" defaultChecked />
            <div className="collapse-title font-semibold">Open Interest</div>
            <div className="collapse-content">
              <SwapStatsTable
                stats={swapStats?.open}
                isLoading={isLoadingSwapStats}
                error={swapStatsError}
                formatTokenValue={formatTokenValue}
                addressesLabel="Unique Addresses (open swaps)"
              />
            </div>
          </div>

          {/* Expired Swaps — swaps that ran to term (status "expired"; early exits and liquidations excluded) */}
          <div className="collapse collapse-arrow bg-base-200">
            <input type="checkbox" defaultChecked />
            <div className="collapse-title font-semibold">Expired Swaps</div>
            <div className="collapse-content">
              <SwapStatsTable
                stats={swapStats?.expired}
                isLoading={isLoadingSwapStats}
                error={swapStatsError}
                formatTokenValue={formatTokenValue}
                addressesLabel="Unique Addresses (had open swaps)"
              />
            </div>
          </div>

          {/* Fees & Parameters */}
          <div className="collapse collapse-arrow bg-base-200">
            <input type="checkbox" />
            <div className="collapse-title font-semibold">Fees & Parameters</div>
            <div className="collapse-content">
              <table className="table table-sm w-full">
                <tbody>
                  <tr>
                    <td className="font-semibold">Util Fee Slope</td>
                    <td>
                      {(() => {
                        const formatted = formatUnits(BigInt(market.utilFeeSlopeWad), 18);
                        const percentage = (Number(formatted) * 100).toFixed(4);
                        return `${percentage}% per unit util (${Number(formatted).toFixed(6)} WAD)`;
                      })()}
                    </td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Kink Utilization</td>
                    <td>
                      {(() => {
                        const formatted = formatUnits(BigInt(market.kinkUtilization), 18);
                        const percentage = (Number(formatted) * 100).toFixed(2);
                        return `${percentage}%`;
                      })()}
                    </td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Max Kink Fee</td>
                    <td>
                      {(() => {
                        const formatted = formatUnits(BigInt(market.maxKinkFeeWad), 18);
                        const percentage = (Number(formatted) * 100).toFixed(4);
                        return `${percentage}% (${Number(formatted).toFixed(6)} WAD)`;
                      })()}
                    </td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Risk Premium</td>
                    <td>
                      {isLoadingRiskPremium ? (
                        "Loading..."
                      ) : oracleInvalid ? (
                        <span
                          className="badge badge-error"
                          title="getRate() reports isValid=false — every buy reverts E605"
                        >
                          Oracle invalid — buys revert (E605)
                        </span>
                      ) : (
                        (() => {
                          if (!riskPremiumWad || riskPremiumWad === BigInt(0)) return "0% (no risk premium)";
                          const formatted = formatUnits(riskPremiumWad, 18);
                          const percentage = (Number(formatted) * 100).toFixed(4);
                          return `${percentage}% (${Number(formatted).toFixed(6)} WAD)`;
                        })()
                      )}
                    </td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Leverage Multiplier</td>
                    <td>
                      {(() => {
                        const formatted = Number(formatUnits(BigInt(market.leverageMultiplier), 18));
                        return `${formatted.toFixed(2)}× (${formatted.toFixed(6)} WAD)`;
                      })()}
                    </td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Liquidation Incentive</td>
                    <td>
                      {(() => {
                        const formatted = formatUnits(BigInt(market.liquidationIncentive), 18);
                        const percentage = (Number(formatted) * 100).toFixed(2);
                        return `${percentage}% (${Number(formatted).toFixed(6)} WAD)`;
                      })()}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          {/* Early Exit Settings */}
          <div className="collapse collapse-arrow bg-base-200">
            <input type="checkbox" />
            <div className="collapse-title font-semibold">Early Exit Settings</div>
            <div className="collapse-content">
              <table className="table table-sm w-full">
                <tbody>
                  <tr>
                    <td className="font-semibold">Early Exit Allowed</td>
                    <td>{market.earlyExitAllowed ? "Yes" : "No"}</td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Early Exit Fee</td>
                    <td>
                      {(() => {
                        const formatted = formatUnits(BigInt(market.earlyExitFee), 18);
                        const percentage = (Number(formatted) * 100).toFixed(2);
                        return `${percentage}% (${Number(formatted).toFixed(6)} WAD)`;
                      })()}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          {/* Admin Controls */}
          <div className="collapse collapse-arrow bg-base-200">
            <input type="checkbox" />
            <div className="collapse-title font-semibold">Admin Controls</div>
            <div className="collapse-content">
              <table className="table table-sm w-full">
                <tbody>
                  <tr>
                    <td className="font-semibold">Terminated</td>
                    <td>
                      <span className={`badge ${isTerminated ? "badge-error" : "badge-success"}`}>
                        {isTerminated ? "Terminated" : "Active"}
                      </span>
                    </td>
                  </tr>
                  <tr>
                    <td className="font-semibold align-top">Terminate Market</td>
                    <td>
                      {isTerminated ? (
                        <span className="text-sm text-gray-600">Market is already terminated.</span>
                      ) : (
                        <div className="flex flex-col gap-2">
                          <p className="text-sm text-gray-600">
                            Irreversible. Blocks new swaps; existing swaps still settle. Callable only by the market
                            owner.
                          </p>
                          {!confirmTerminate ? (
                            <button
                              className="btn btn-error btn-sm w-fit"
                              onClick={() => setConfirmTerminate(true)}
                              disabled={!isOwner || isTerminating}
                              title={isOwner ? "Terminate this market" : "Connect the market owner wallet"}
                            >
                              Terminate Market
                            </button>
                          ) : (
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                className="btn btn-error btn-sm"
                                onClick={handleTerminate}
                                disabled={isTerminating}
                              >
                                {isTerminating ? (
                                  <>
                                    <span className="loading loading-spinner loading-xs"></span>
                                    Terminating...
                                  </>
                                ) : (
                                  "Confirm — terminate permanently"
                                )}
                              </button>
                              <button
                                className="btn btn-ghost btn-sm"
                                onClick={() => setConfirmTerminate(false)}
                                disabled={isTerminating}
                              >
                                Cancel
                              </button>
                            </div>
                          )}
                          {!isOwner && (
                            <span className="text-xs text-warning">
                              {connectedAddress
                                ? "Connected wallet is not the market owner."
                                : "Connect the market owner wallet to enable."}
                            </span>
                          )}
                          {terminateError && <span className="text-xs text-error break-all">{terminateError}</span>}
                        </div>
                      )}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>

        <div className="modal-action">
          <button className="btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
      <div className="modal-backdrop" onClick={onClose}></div>
    </div>
  );
};

// Shared body for the Open Interest / Expired Swaps sections
const SwapStatsTable = ({
  stats,
  isLoading,
  error,
  formatTokenValue,
  addressesLabel,
}: {
  stats: SwapStatusStats | undefined;
  isLoading: boolean;
  error: Error | null;
  formatTokenValue: (value: bigint) => string;
  addressesLabel: string;
}) => {
  if (isLoading) {
    return (
      <div className="flex items-center gap-2 text-sm text-gray-600">
        <span className="loading loading-spinner loading-xs"></span>
        Loading from indexer...
      </div>
    );
  }
  if (error || !stats) {
    return <div className="text-sm text-error">Failed to load swap data: {error?.message ?? "no data"}</div>;
  }
  return (
    <table className="table table-sm w-full">
      <tbody>
        <tr>
          <td className="font-semibold">Notional</td>
          <td>{formatTokenValue(stats.notional)}</td>
        </tr>
        <tr>
          <td className="font-semibold">Collateral</td>
          <td>{formatTokenValue(stats.collateral)}</td>
          <td className="text-sm text-gray-600">buyer collateral incl. liquidation bounty</td>
        </tr>
        <tr>
          <td className="font-semibold">Number of Swaps</td>
          <td>{stats.swapCount.toLocaleString()}</td>
        </tr>
        <tr>
          <td className="font-semibold">{addressesLabel}</td>
          <td>{stats.uniqueAddresses.toLocaleString()}</td>
        </tr>
      </tbody>
    </table>
  );
};

export default MarketTools;
