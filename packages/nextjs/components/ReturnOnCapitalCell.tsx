"use client";

import React from "react";
import { formatUnits } from "viem";
import type { LpCapitalFlow } from "~~/hooks/useIndexer";

/**
 * Renders the money-weighted return on an LP position:
 *
 *   netReturn = currentValue + Σwithdrawn − Σsupplied
 *   return %  = netReturn / Σsupplied
 *
 * Output: `+412 USDC (+8.30%)` / `−180 USDC (−4.10%)`, color-coded by sign.
 *
 * State handling (precedence top→bottom):
 *   1. `flowsLoading` → spinner.
 *   2. `flowsError`   → distinct "Error" surface (don't masquerade as no-history).
 *   3. `decimals` not ready → spinner.
 *   4. `supplied === 0n` → "--" (no indexed cost basis to measure against).
 *   5. Otherwise → signed amount + percent.
 *
 * The hook plumbing (calling `useLpCapitalFlows` at the table level and
 * passing each market's `flow` down) stays with each table — this component
 * only owns the per-row math and presentation, which is what's actually
 * duplicated across LP-position surfaces.
 */
export const ReturnOnCapitalCell: React.FC<{
  flow: LpCapitalFlow | undefined;
  flowsLoading: boolean;
  flowsError: boolean;
  /** Current mark-to-market value of the position, in the swap token's base units. */
  value: bigint;
  /** Swap token decimals — undefined / NaN while the token info is resolving. */
  decimals: number | undefined;
  /** Swap token symbol — appended after the amount if present. */
  symbol: string | undefined;
}> = ({ flow, flowsLoading, flowsError, value, decimals, symbol }) => {
  if (flowsLoading) {
    return <span className="loading loading-spinner loading-xs" />;
  }
  if (flowsError) {
    return (
      <span className="text-error/80" title="Failed to load capital history; return unavailable">
        Error
      </span>
    );
  }
  const decimalsReady = decimals !== undefined && Number.isFinite(decimals);
  if (!decimalsReady) {
    return <span className="loading loading-spinner loading-xs" />;
  }

  const supplied = flow?.supplied ?? 0n;
  const withdrawn = flow?.withdrawn ?? 0n;
  if (supplied === 0n) {
    return (
      <span className="text-base-content/40" title="No supply history indexed for this position">
        --
      </span>
    );
  }

  const netReturn = value + withdrawn - supplied;
  const returnPct = (Number(formatUnits(netReturn, decimals)) / Number(formatUnits(supplied, decimals))) * 100;
  const positive = netReturn >= 0n;
  const abs = Math.abs(Number(formatUnits(netReturn, decimals))).toLocaleString(undefined, {
    maximumFractionDigits: 2,
  });

  return (
    <span className={positive ? "text-success" : "text-error"}>
      {`${positive ? "+" : "−"}${abs}`}
      {symbol ? ` ${symbol}` : ""}
      <span className="ml-1 text-base-content/60">
        ({returnPct >= 0 ? "+" : "−"}
        {Math.abs(returnPct).toFixed(2)}%)
      </span>
    </span>
  );
};

export default ReturnOnCapitalCell;
