"use client";

import React, { useMemo } from "react";
import { formatUnits } from "viem";
import { ConnectGate } from "~~/components/ConnectGate";
import { ReturnOnCapitalCell } from "~~/components/ReturnOnCapitalCell";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { type LpCapitalFlow, useLpCapitalFlows } from "~~/hooks/useIndexer";
import type { LpPosition } from "~~/hooks/useLpPositions";
import { indexerChainName } from "~~/utils/scaffold-eth";
import { formatSwapTerm, useTokenDecimals, useTokenSymbol } from "~~/utils/swapMarkets";

// Share price is always WAD-scaled (1e18 = par with collateral) — a ratio, not
// a currency amount, so it carries no `$`. Independent of the token's decimals.
const formatSharePrice = (value: bigint) => {
  try {
    return Number(formatUnits(value, 18)).toFixed(6);
  } catch {
    return "0.000000";
  }
};

// `shares`/`value` carry the swap token's decimals — never assume 6. Returns "--"
// until the token's decimals have resolved.
const formatTokenAmount = (raw: bigint, decimals: number | undefined) => {
  if (decimals === undefined) return "--";
  try {
    return Number(formatUnits(raw, decimals)).toLocaleString(undefined, { maximumFractionDigits: 2 });
  } catch {
    return "--";
  }
};

/** Single LP position row — resolves the swap token's decimals for display. */
const LpPositionRow: React.FC<{
  position: LpPosition;
  chainId: number;
  flow: LpCapitalFlow | undefined;
  flowsLoading: boolean;
  flowsError: boolean;
}> = ({ position, chainId, flow, flowsLoading, flowsError }) => {
  const {
    marketId,
    shares,
    value,
    sharePrice,
    market,
    swapToken,
    description,
    vestEndTimestamp,
    capActive,
    fairValue,
    vestingClaim,
  } = position;

  // Vest window is "active" (still running) whenever its end is in the future, even if the
  // cap isn't currently binding (sharePrice ≤ entryPrice). `capActive` is the stricter flag.
  const vestActive = vestEndTimestamp > 0n && Number(vestEndTimestamp) * 1000 > Date.now();
  const vestEndLabel = vestActive ? new Date(Number(vestEndTimestamp) * 1000).toLocaleDateString() : null;

  const { data: rawDecimals } = useTokenDecimals(swapToken ?? "", chainId);
  const { symbol } = useTokenSymbol(swapToken);
  const decimals = useMemo<number | undefined>(() => {
    if (rawDecimals === undefined || rawDecimals === null) return undefined;
    const d = Array.isArray(rawDecimals) ? rawDecimals[0] : rawDecimals;
    return Number(d);
  }, [rawDecimals]);

  const poolShare =
    market?.pool?.totalShares && shares
      ? `${((Number(shares) / Number(market.pool.totalShares)) * 100).toFixed(2)}%`
      : "0%";

  // LP direction is opposite the buyer rateType:
  //   BUY_FIXED (0) → LP receives fixed → profits when rates fall (Short ↓)
  //   BUY_FLOATING (1) → LP receives floating → profits when rates rise (Long ↑)
  const isFixedSide = market?.rateType === 0;
  const directionLabel = isFixedSide ? "Short ↓" : "Long ↑";
  const directionTitle = isFixedSide ? "LP profits when rates fall" : "LP profits when rates rise";

  // Market duration = the swap term (uint32 seconds) from the on-chain Market struct.
  const durationDisplay = market?.swapTerm ? formatSwapTerm(Number(market.swapTerm)) : "--";

  return (
    <tr className="hover">
      <td>
        <div>
          <span className="font-medium">{description || "Market"}</span>
        </div>
        <div className="text-xs font-mono text-base-content/50">{marketId.slice(0, 10)}...</div>
        {vestEndLabel && (
          <div className="mt-1 flex flex-wrap items-center gap-1">
            {capActive && (
              <span
                className="badge badge-warning badge-sm"
                title="Withdrawing now is capped at your entry share price. Profit above it is forfeited until the vest ends."
              >
                Profit cap active
              </span>
            )}
            <span className="text-xs text-base-content/50">Vesting until {vestEndLabel}</span>
          </div>
        )}
      </td>
      <td className="text-xs uppercase tracking-wide" title={directionTitle}>
        {market ? directionLabel : "--"}
      </td>
      <td className="whitespace-nowrap">{durationDisplay}</td>
      <td className="text-right">{formatTokenAmount(shares, decimals)}</td>
      <td className="text-right">{formatSharePrice(sharePrice)}</td>
      <td className="text-right font-semibold">
        {formatTokenAmount(value, decimals)}
        {symbol ? ` ${symbol}` : ""}
        {fairValue > 0n && (
          <div
            className="text-xs font-normal text-base-content/50"
            title="Mark-to-market at the fair mid price — informational. The bold number is what you can withdraw right now (burn price, vest-cap aware)."
          >
            MtM {formatTokenAmount(fairValue, decimals)}
          </div>
        )}
        {vestingClaim > 0n && (
          <div
            className="text-xs font-normal text-base-content/50"
            title="Your share of settlement gains still vesting into the pool — flows into your value automatically as it drips."
          >
            +{formatTokenAmount(vestingClaim, decimals)} vesting
          </div>
        )}
      </td>
      <td className="text-right">{poolShare}</td>
      <td className="text-right">
        <ReturnOnCapitalCell
          flow={flow}
          flowsLoading={flowsLoading}
          flowsError={flowsError}
          value={value}
          decimals={decimals}
          symbol={symbol}
        />
      </td>
    </tr>
  );
};

/**
 * Presentational LP positions table. Shared between the lp-performance
 * WalletView (all of an address's markets) and the market page's earn view
 * (scoped to a single market via the `marketIds` arg of `useLpPositions`).
 */
const LpPositionsTable: React.FC<{
  positions: LpPosition[];
  isLoading: boolean;
  /** LP address the positions belong to — used to scope the capital-flows query. */
  account?: string;
  title?: string;
  emptyMessage?: string;
}> = ({ positions, isLoading, account, title, emptyMessage = "No LP positions found for this address." }) => {
  const { targetNetwork } = useTargetNetwork();
  const chainId = Number(targetNetwork.id);
  const heading = title ? <h3 className="positions-widget__title mb-4">{title}</h3> : null;

  // One query for the account's cumulative supply/withdraw across every market.
  const {
    flows,
    isLoading: flowsLoading,
    error: flowsError,
  } = useLpCapitalFlows(account, indexerChainName(targetNetwork));

  if (isLoading) {
    return (
      <div className="card">
        <div className="card-body">
          {heading}
          <div className="text-center py-8">
            <div className="loading loading-spinner loading-md"></div>
            <p className="mt-2">Loading LP positions...</p>
          </div>
        </div>
      </div>
    );
  }

  if (positions.length === 0) {
    return (
      <div className="card">
        <div className="card-body">
          {heading}
          <div className="text-center py-8 text-base-content/60">
            {emptyMessage}
            {/* Phones/tablets: a real Connect button rather than a text-only prompt. ConnectGate renders
                nothing further once connected, and keeps the geofence + Terms gates in front of it. */}
            {!account && (
              <div className="mx-auto mt-5 w-full max-w-sm lg:hidden">
                <ConnectGate className="w-full h-[3.25rem] text-base">{() => null}</ConnectGate>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="card">
      <div className="card-body">
        {heading}
        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Market</th>
                <th>Direction</th>
                <th>Duration</th>
                <th className="text-right">Shares</th>
                <th className="text-right">Share Price</th>
                <th className="text-right">
                  <span title="What you can withdraw right now (burn-priced, vest-cap aware).">Value</span>
                </th>
                <th className="text-right">Pool %</th>
                <th className="text-right">
                  <span title="Money-weighted return on capital: current value + total withdrawn − total supplied.">
                    Return on Capital
                  </span>
                </th>
              </tr>
            </thead>
            <tbody>
              {positions.map(position => (
                <LpPositionRow
                  key={position.marketId}
                  position={position}
                  chainId={chainId}
                  flow={flows[position.marketId.toLowerCase()]}
                  flowsLoading={flowsLoading}
                  flowsError={flowsError}
                />
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

export default LpPositionsTable;
