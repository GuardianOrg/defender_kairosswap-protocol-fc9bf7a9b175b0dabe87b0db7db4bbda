"use client";

import React, { useMemo } from "react";
import { formatUnits } from "viem";
import { CopyableHash } from "~~/components/ui/CopyableHash";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { LpEvent, useLpEvents } from "~~/hooks/useIndexer";
import { indexerChainName } from "~~/utils/scaffold-eth";
import { useTokenDecimals, useTokenSymbol } from "~~/utils/swapMarkets";

// Share price is always WAD-scaled (1e18 = par with collateral) — a ratio, not
// a currency amount. Same convention as LpPositionsTable.
const formatSharePrice = (raw: string | undefined) => {
  if (!raw) return "--";
  try {
    return Number(formatUnits(BigInt(raw), 18)).toFixed(6);
  } catch {
    return "--";
  }
};

// `amount`/shares carry the swap token's decimals — never assume 6. Returns "--"
// until the token's decimals have resolved.
const formatTokenAmount = (raw: string | undefined, decimals: number | undefined) => {
  if (!raw || decimals === undefined) return "--";
  try {
    return Number(formatUnits(BigInt(raw), decimals)).toLocaleString(undefined, { maximumFractionDigits: 2 });
  } catch {
    return "--";
  }
};

/**
 * Single LP transaction — resolves the event token's decimals/symbol for display.
 * `card` renders the phone layout (a grouped list row) from the same values as the table row.
 */
const LpTransactionRow: React.FC<{
  event: LpEvent;
  chainId: number;
  marketDescriptions?: Record<string, string>;
  variant?: "row" | "card";
}> = ({ event, chainId, marketDescriptions, variant = "row" }) => {
  const { data: rawDecimals } = useTokenDecimals(event.token ?? "", chainId);
  const { symbol } = useTokenSymbol(event.token);
  const decimals = useMemo<number | undefined>(() => {
    if (rawDecimals === undefined || rawDecimals === null) return undefined;
    const d = Array.isArray(rawDecimals) ? rawDecimals[0] : rawDecimals;
    return Number(d);
  }, [rawDecimals]);

  const isSupply = event.type === "supply";
  const shares = isSupply ? event.sharesMinted : event.sharesRedeemed;
  const description = marketDescriptions?.[event.marketId];

  // Executed price per share for this row. Supplies must NOT render the event's
  // `sharePrice`: on CollateralSupplied that field is the vesting-deducted
  // burn/anchor mark, while the shares were minted at the (undeducted) mint leg —
  // amount/sharesMinted, per SwapEvents.sol. The indexer doesn't carry the
  // emitted mintPrice, so derive it from the row. Withdrawals' emitted
  // sharePrice IS the executed burn price and renders as-is.
  const executedPrice = (() => {
    if (!isSupply) return formatSharePrice(event.sharePrice);
    try {
      const minted = BigInt(event.sharesMinted ?? "0");
      if (minted === 0n) return "--";
      return formatSharePrice(((BigInt(event.amount) * 10n ** 18n) / minted).toString());
    } catch {
      return "--";
    }
  })();

  const badge = (
    <span className={`badge whitespace-nowrap ${isSupply ? "badge-success" : "badge-warning"}`}>
      {isSupply ? "Supply" : "Withdraw"}
    </span>
  );
  // Accounting convention: withdrawals (debits) render in parentheses.
  const amountDisplay = isSupply
    ? `${formatTokenAmount(event.amount, decimals)}${symbol ? ` ${symbol}` : ""}`
    : `(${formatTokenAmount(event.amount, decimals)}${symbol ? ` ${symbol}` : ""})`;
  const dateDisplay = new Date(Number(event.timestamp) * 1000).toLocaleString();

  if (variant === "card") {
    return (
      <li className="rounded-2xl bg-base-content/[0.04] px-4 py-3">
        <div className="flex items-center justify-between gap-3">
          {badge}
          <span className="font-semibold tabular-nums text-right">{amountDisplay}</span>
        </div>
        {description && <p className="mt-2 text-sm font-medium break-words">{description}</p>}
        <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-sm tabular-nums">
          <div>
            <dt className="text-xs text-base-content/60">Shares</dt>
            <dd>{formatTokenAmount(shares, decimals)}</dd>
          </div>
          <div>
            <dt className="text-xs text-base-content/60">Share price</dt>
            <dd>{executedPrice}</dd>
          </div>
        </dl>
        <p className="mt-2 text-xs text-base-content/60">{dateDisplay}</p>
      </li>
    );
  }

  return (
    <tr className="hover">
      <td>{badge}</td>
      <td className="text-sm">
        {description && <span className="font-medium block">{description}</span>}
        <CopyableHash value={event.marketId} className="text-xs text-base-content/50" />
      </td>
      <td className="text-right">{amountDisplay}</td>
      <td className="text-right">{formatTokenAmount(shares, decimals)}</td>
      <td className="text-right">{executedPrice}</td>
      <td className="whitespace-nowrap">{dateDisplay}</td>
    </tr>
  );
};

// Inner body — only mounted when an account is available, so useLpEvents never
// fires an unfiltered query for a disconnected viewer.
const LpTransactionsBody: React.FC<{
  account: string;
  marketId?: string;
  emptyMessage: string;
  marketDescriptions?: Record<string, string>;
}> = ({ account, marketId, emptyMessage, marketDescriptions }) => {
  const { targetNetwork } = useTargetNetwork();
  const chainId = Number(targetNetwork.id);
  const { data, isLoading, error } = useLpEvents({
    chain: indexerChainName(targetNetwork),
    onBehalfOf: account,
    marketId,
  });

  if (isLoading) {
    return (
      <div className="text-center py-8">
        <div className="loading loading-spinner loading-md"></div>
        <p className="mt-2">Loading LP transactions...</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="text-center py-8">
        <p className="text-error">Failed to load LP transactions</p>
        <p className="text-sm mt-2 text-base-content/60">{error.message}</p>
      </div>
    );
  }

  const items = data?.items ?? [];
  if (items.length === 0) {
    return <div className="text-center py-8 text-base-content/60">{emptyMessage}</div>;
  }

  return (
    <>
      {/* Phones: grouped list rows instead of a six-column table scrolled sideways. */}
      <ul className="md:hidden flex flex-col gap-2">
        {items.map(event => (
          <LpTransactionRow
            key={event.id}
            event={event}
            chainId={chainId}
            marketDescriptions={marketDescriptions}
            variant="card"
          />
        ))}
      </ul>
      <div className="hidden md:block overflow-x-auto">
        <table className="table table-zebra table-readable w-full">
          <thead>
            <tr>
              <th>Type</th>
              <th>Market</th>
              <th className="text-right">Amount</th>
              <th className="text-right">Shares</th>
              <th className="text-right">Share Price</th>
              <th>Date</th>
            </tr>
          </thead>
          <tbody>
            {items.map(event => (
              <LpTransactionRow
                key={event.id}
                event={event}
                chainId={chainId}
                marketDescriptions={marketDescriptions}
              />
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
};

/**
 * Shared LP transaction history table (collateral supplies + withdrawals) fed
 * by the Ponder indexer. Shows only the viewing account's own transactions.
 * Used on the market page's earn view (scoped via `marketId`) and the
 * portfolio LP tab (all markets, with a Market column).
 */
const LpTransactionsTable: React.FC<{
  /** Address whose LP transactions to show. Renders a connect prompt when omitted. */
  account?: string;
  /** Scope to a single market. Omit to show transactions across all markets. */
  marketId?: string;
  title?: string;
  emptyMessage?: string;
  /** Optional marketId → human description labels for the Market column. */
  marketDescriptions?: Record<string, string>;
}> = ({
  account,
  marketId,
  title = "LP Transaction History",
  emptyMessage = "No LP transactions yet.",
  marketDescriptions,
}) => {
  return (
    <div className="card">
      <div className="card-body">
        <h3 className="widget-title">{title}</h3>
        {!account ? (
          <div className="text-center py-8 text-base-content/60">Connect your wallet to view your LP transactions.</div>
        ) : (
          <LpTransactionsBody
            account={account}
            marketId={marketId}
            emptyMessage={emptyMessage}
            marketDescriptions={marketDescriptions}
          />
        )}
      </div>
    </div>
  );
};

export default LpTransactionsTable;
