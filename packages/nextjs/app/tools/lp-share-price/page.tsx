"use client";

import React, { useMemo, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { NextPage } from "next";
import { formatUnits } from "viem";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useOracleDescription } from "~~/hooks/scaffold-eth/useOracleDescription";
import { useAllMarketLpSuppliers } from "~~/hooks/useIndexer";
import { useRealizedAPY } from "~~/hooks/useRealizedAPY";
import { getWhitelistedMarketIds } from "~~/utils/marketWhitelist";
import { indexerChainName } from "~~/utils/scaffold-eth";
import {
  MarketData,
  formatSwapTerm,
  useAllMarketsView,
  useMarketPoolState,
  useTokenSymbol,
} from "~~/utils/swapMarkets";
import TOKEN_IMAGES from "~~/utils/tokenImgs";

// Contract pools always launch at 1:1 = WAD. Use this as the canonical "initial" share price
// rather than fetching the first event — fresh pools that haven't moved don't show a delta.
const INITIAL_SHARE_PRICE_WAD = 10n ** 18n;
const APY_WINDOW_DAYS = 30;

const formatSharePrice = (wad: bigint | undefined | null): string => {
  if (wad === undefined || wad === null) return "—";
  return Number(formatUnits(wad, 18)).toFixed(6);
};

const formatPctChange = (currentWad: bigint | undefined | null): { text: string; sign: 1 | -1 | 0 } => {
  if (currentWad === undefined || currentWad === null) return { text: "—", sign: 0 };
  const ratio = Number(formatUnits(currentWad, 18));
  if (!Number.isFinite(ratio)) return { text: "—", sign: 0 };
  const pct = (ratio - 1) * 100;
  const sign = pct > 0 ? 1 : pct < 0 ? -1 : 0;
  return { text: `${pct >= 0 ? "+" : ""}${pct.toFixed(4)}%`, sign };
};

interface RowProps {
  market: MarketData;
  marketId: string;
  isProd: boolean;
  /** Distinct addresses that ever supplied to the market. Undefined when the indexer query failed. */
  lpCount: number | undefined;
  lpCountLoading: boolean;
  onMetrics: (marketId: string, pctChange: number | null) => void;
}

/**
 * Per-market row. Hooks live inside so we can call them per-row without
 * violating Rules of Hooks. Reports its computed % change up to the parent
 * so the parent can sort.
 */
const Row: React.FC<RowProps> = React.memo(function Row({
  market,
  marketId,
  isProd,
  lpCount,
  lpCountLoading,
  onMetrics,
}) {
  const router = useRouter();
  const { oracleDescription } = useOracleDescription(market.referenceRateOracle);
  const { symbol: tokenSymbol, isLoading: symbolLoading } = useTokenSymbol(market.swapToken);
  // Mapped icon only — same rule as MarketsTable (no monogram fallback on blueprint).
  const tokenIconPath = tokenSymbol ? TOKEN_IMAGES[tokenSymbol.toLowerCase()] : undefined;
  // Mint/burn are the transactable LP prices; fair is the informational midpoint.
  const { poolState } = useMarketPoolState(marketId);
  const burnPrice = poolState?.burnPrice;
  const { apy: realizedApy, apyFormatted, hasInsufficientData } = useRealizedAPY(marketId, APY_WINDOW_DAYS);

  // % change is burn-to-launch: what an LP's shares actually fetch now vs the 1.0
  // launch price — not the non-transactable fair midpoint.
  const change = useMemo(() => formatPctChange(burnPrice), [burnPrice]);
  const changeNumber = useMemo(() => {
    if (burnPrice === undefined) return null;
    return (Number(formatUnits(burnPrice, 18)) - 1) * 100;
  }, [burnPrice]);

  React.useEffect(() => {
    onMetrics(marketId, changeNumber);
  }, [marketId, changeNumber, onMetrics]);

  const side = market.rateType === 0 ? "FIXED" : "FLOATING";
  const apyDisplay = hasInsufficientData ? "—" : (apyFormatted ?? "—");
  const apyClass = realizedApy === null ? "" : realizedApy >= 0 ? "text-success" : "text-error";

  return (
    <tr
      className="hover:bg-base-200/60 cursor-pointer"
      onClick={() => router.push(`/tools/lp-share-price/${marketId}`)}
    >
      <td>
        <div className="flex flex-col">
          <span className="font-medium">
            {oracleDescription || "Loading..."}
            {market.terminated && <span className="badge badge-error badge-sm ml-2">Terminated</span>}
          </span>
          <span className="text-xs text-base-content/60">
            {side} · {formatSwapTerm(Number(market.swapTerm))}
          </span>
        </div>
      </td>
      <td className="text-center" title={isProd ? "Prod whitelisted" : "Not on the prod allowlist"}>
        {isProd ? "✅" : "❌"}
      </td>
      <td>
        {symbolLoading ? (
          <span className="loading loading-spinner loading-xs"></span>
        ) : (
          <div className="flex items-center gap-2">
            {tokenIconPath && (
              <Image
                src={tokenIconPath}
                alt={tokenSymbol || ""}
                width={20}
                height={20}
                className="rounded-full"
                onError={e => {
                  e.currentTarget.style.display = "none";
                }}
              />
            )}
            <span className="text-sm">{tokenSymbol ?? "--"}</span>
          </div>
        )}
      </td>
      <td className="font-mono">{formatSharePrice(INITIAL_SHARE_PRICE_WAD)}</td>
      <td className="font-mono">{formatSharePrice(poolState?.mintPrice)}</td>
      <td className="font-mono font-semibold">{formatSharePrice(burnPrice)}</td>
      <td className="font-mono text-base-content/60" title="Informational netted-fair midpoint — not transactable">
        {formatSharePrice(poolState?.fairPrice)}
      </td>
      <td className={`font-mono ${change.sign > 0 ? "text-success" : change.sign < 0 ? "text-error" : ""}`}>
        {change.text}
      </td>
      <td className={`font-mono ${apyClass}`}>{apyDisplay}</td>
      <td className="font-mono text-right">
        {lpCountLoading ? "..." : lpCount === undefined ? "—" : lpCount.toLocaleString()}
      </td>
    </tr>
  );
});

const LpSharePricePage: NextPage = () => {
  const { targetNetwork } = useTargetNetwork();
  const indexerChain = indexerChainName(targetNetwork);
  // Page-local like the market tools page: an ops surface, so the allowlist stays optional on
  // prod builds too (the shared ProdOnlyToggle store is pinned on there). Defaults on.
  const [prodOnly, setProdOnly] = useState(true);
  const whitelistedIds = getWhitelistedMarketIds(targetNetwork.id);
  // Include terminated markets — their frozen prices are still useful on a debug page
  // (and onlyActive=true costs a double _fetchMarket pass over all markets on-chain).
  const { marketsData: markets, marketIds, isLoading, error } = useAllMarketsView(0, 100, false);
  // One indexer query covers every row — distinct supplier addresses per market.
  const { suppliers, isLoading: lpLoading, error: lpError } = useAllMarketLpSuppliers(indexerChain);

  // Per-row callback collects the % change so we can sort top-level.
  const [pctByMarket, setPctByMarket] = React.useState<Record<string, number | null>>({});
  const handleMetrics = React.useCallback((marketId: string, pct: number | null) => {
    setPctByMarket(prev => {
      if (prev[marketId] === pct) return prev;
      return { ...prev, [marketId]: pct };
    });
  }, []);

  const sortedRows = useMemo(() => {
    if (!markets || !marketIds) return [];
    const pairs = markets
      .map((market, i) => ({ market, marketId: marketIds[i] }))
      .filter(({ marketId }) => !prodOnly || whitelistedIds.has(marketId.toLowerCase()));
    return pairs.sort((a, b) => {
      const aPct = pctByMarket[a.marketId] ?? -Infinity;
      const bPct = pctByMarket[b.marketId] ?? -Infinity;
      return bPct - aPct;
    });
  }, [markets, marketIds, pctByMarket, prodOnly, whitelistedIds]);

  return (
    <div className="container mx-auto px-4 py-8">
      <div className="mb-6 flex items-baseline justify-between">
        <h1 className="text-3xl font-bold">LP Share Price</h1>
        <Link
          href="/tools"
          className="text-sm underline underline-offset-2 text-base-content/70 hover:text-base-content"
        >
          ← All Tools
        </Link>
      </div>
      <p className="text-base-content/70 mb-6">
        Transactable LP prices across all markets, starting from 1.0 at pool launch. Mint is what supplyCollateral pays,
        burn is what withdrawCollateral receives (before the per-LP profit-vest cap), and fair is the informational
        netted midpoint — vesting-deducted, and not a price anyone transacts at. % change is burn vs launch. Click a row
        for the daily history chart.
      </p>

      <label
        className="flex items-center gap-3 cursor-pointer mb-6 w-fit"
        title="Only markets on the prod allowlist (market_whitelist.ts) for this chain"
      >
        <span className="text-sm font-medium text-base-content/70">Prod Only (whitelisted)</span>
        <input
          type="checkbox"
          className="toggle toggle-primary"
          checked={prodOnly}
          onChange={() => setProdOnly(!prodOnly)}
          aria-label="Toggle show only whitelisted markets"
        />
      </label>

      {isLoading && (
        <div className="flex items-center justify-center min-h-[40vh]">
          <div className="loading loading-spinner loading-lg" />
        </div>
      )}

      {error && <div className="text-error">Error loading markets: {String(error)}</div>}

      {!isLoading && !error && (
        <div className="overflow-x-auto">
          <table className="table table-zebra w-full">
            <thead>
              <tr>
                <th>Market</th>
                <th title="On the prod allowlist (market_whitelist.ts) for this chain">Prod</th>
                <th>Collateral</th>
                <th>Initial</th>
                <th>Mint</th>
                <th>Burn</th>
                <th>Fair</th>
                <th>% Change</th>
                <th>{APY_WINDOW_DAYS}-Day APY</th>
                <th className="text-right" title="Distinct addresses that have ever supplied collateral">
                  Unique LPs
                </th>
              </tr>
            </thead>
            <tbody>
              {sortedRows.map(({ market, marketId }) => (
                <Row
                  key={marketId}
                  market={market}
                  marketId={marketId}
                  isProd={whitelistedIds.has(marketId.toLowerCase())}
                  lpCount={lpError ? undefined : (suppliers.get(marketId.toLowerCase())?.size ?? 0)}
                  lpCountLoading={lpLoading}
                  onMetrics={handleMetrics}
                />
              ))}
            </tbody>
          </table>
          {sortedRows.length === 0 && (
            <p className="text-center py-8 text-base-content/60">
              {prodOnly ? "No whitelisted markets on this chain. Try disabling 'Prod Only'." : "No markets found."}
            </p>
          )}
        </div>
      )}
    </div>
  );
};

export default LpSharePricePage;
