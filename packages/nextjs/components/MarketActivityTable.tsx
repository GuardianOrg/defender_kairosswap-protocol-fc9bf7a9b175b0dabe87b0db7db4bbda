"use client";

import React, { useMemo, useState } from "react";
import { formatUnits } from "viem";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useLpEvents, useSwaps } from "~~/hooks/useIndexer";
import { getBlockExplorerTxLink, indexerChainName } from "~~/utils/scaffold-eth";
import { useTokenDecimals, useTokenSymbol } from "~~/utils/swapMarkets";

/**
 * Rows shown before the first "Show more". The indexer returns the most recent
 * page of events, so this bounds the table's height without hiding a full feed.
 */
const PAGE_SIZE = 10;

/** `0x123456…7890` — the first 6 and last 4 characters of an address or tx hash. */
const truncateHex = (value: string | undefined) =>
  value && value.length > 10 ? `${value.slice(0, 6)}...${value.slice(-4)}` : (value ?? "--");

const formatDateTime = (seconds: number | undefined) => {
  if (seconds === undefined || !Number.isFinite(seconds)) return "--";
  return new Date(seconds * 1000).toLocaleString(undefined, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
};

/** Amounts carry the market token's decimals — never assume 6. */
const formatAmount = (raw: string | undefined, decimals: number | undefined, symbol: string | undefined) => {
  if (!raw || decimals === undefined) return "--";
  try {
    const formatted = Number(formatUnits(BigInt(raw), decimals)).toLocaleString(undefined, {
      maximumFractionDigits: 2,
    });
    return symbol ? `${formatted} ${symbol}` : formatted;
  } catch {
    return "--";
  }
};

/**
 * Every event in a single market settles in the same collateral token, so
 * resolve decimals/symbol once per table rather than once per row.
 */
const useMarketTokenDisplay = (token: string, chainId: number) => {
  const { data: rawDecimals } = useTokenDecimals(token, chainId);
  const { symbol } = useTokenSymbol(token);
  const decimals = useMemo<number | undefined>(() => {
    if (rawDecimals === undefined || rawDecimals === null) return undefined;
    const d = Array.isArray(rawDecimals) ? rawDecimals[0] : rawDecimals;
    return Number(d);
  }, [rawDecimals]);
  return { decimals, symbol };
};

/** Truncated tx hash linking to the chain's explorer. Unlinked on local chains. */
const TransactionLink: React.FC<{ hash: string | undefined; chainId: number }> = ({ hash, chainId }) => {
  if (!hash) return <span className="text-base-content/40">--</span>;
  const url = getBlockExplorerTxLink(chainId, hash);
  if (!url) return <span>{truncateHex(hash)}</span>;
  return (
    // Below lg the ::after grows the 18px-tall link to a 44px tap target without moving layout.
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="link link-hover text-primary max-lg:relative max-lg:after:absolute max-lg:after:-inset-x-2 max-lg:after:-inset-y-[13px] max-lg:after:content-['']"
    >
      {truncateHex(hash)}
    </a>
  );
};

/**
 * Phone layout of one activity event: a grouped list row with the amount leading, the date (and
 * any type badge) under it, and the transaction link on the trailing edge — nothing to scroll
 * sideways. From sm up the tables below take over.
 */
const ActivityListRow: React.FC<{
  amount: string;
  seconds: number | undefined;
  badge?: React.ReactNode;
  hash: string | undefined;
  chainId: number;
}> = ({ amount, seconds, badge, hash, chainId }) => (
  <li className="flex items-center justify-between gap-3 px-4 py-3">
    <div className="min-w-0">
      <div className="font-semibold tabular-nums">{amount}</div>
      <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-base-content/60">
        {badge}
        <span>
          {seconds === undefined || !Number.isFinite(seconds)
            ? "--"
            : new Date(seconds * 1000).toLocaleString(undefined, {
                month: "short",
                day: "numeric",
                hour: "numeric",
                minute: "2-digit",
              })}
        </span>
      </div>
    </div>
    <div className="shrink-0 text-sm">
      <TransactionLink hash={hash} chainId={chainId} />
    </div>
  </li>
);

const LiquidityTypeBadge: React.FC<{ type: string }> = ({ type }) => (
  <span className={`badge whitespace-nowrap ${type === "supply" ? "badge-success" : "badge-warning"}`}>
    {type === "supply" ? "Supply" : "Withdraw"}
  </span>
);

const activityListClass = "sm:hidden divide-y divide-base-content/10 rounded-2xl bg-base-content/[0.04]";

/** Card shell + the loading / error / empty states shared by both activity tables. */
const ActivityCard: React.FC<{
  title: string;
  isLoading: boolean;
  error: Error | null;
  isEmpty: boolean;
  emptyMessage: string;
  children: React.ReactNode;
}> = ({ title, isLoading, error, isEmpty, emptyMessage, children }) => (
  <div className="card">
    <div className="card-body">
      <h3 className="widget-title">{title}</h3>
      {isLoading ? (
        <div className="text-center py-8">
          <div className="loading loading-spinner loading-md"></div>
          <p className="mt-2">Loading activity...</p>
        </div>
      ) : error ? (
        <div className="text-center py-8">
          <p className="text-error">Failed to load activity</p>
          <p className="text-sm mt-2 text-base-content/60">{error.message}</p>
        </div>
      ) : isEmpty ? (
        <div className="text-center py-8 text-base-content/60">{emptyMessage}</div>
      ) : (
        children
      )}
    </div>
  </div>
);

const ShowMoreButton: React.FC<{ hidden: boolean; onClick: () => void }> = ({ hidden, onClick }) =>
  hidden ? null : (
    <div className="flex justify-center mt-4">
      <button className="btn btn-ghost btn-sm max-lg:min-h-11! max-lg:w-full" onClick={onClick}>
        Show more
      </button>
    </div>
  );

/**
 * Market-wide feed of swap purchases. Unlike PositionsTableWidget this is not
 * scoped to the connected wallet — every buyer in the market appears.
 */
export const SwapActivityTable: React.FC<{ marketId: string; token: string }> = ({ marketId, token }) => {
  const { targetNetwork } = useTargetNetwork();
  const chainId = Number(targetNetwork.id);
  const { data, isLoading, error } = useSwaps({ chain: indexerChainName(targetNetwork), marketId });
  const [visible, setVisible] = useState(PAGE_SIZE);

  const items = data?.items ?? [];
  const { decimals, symbol } = useMarketTokenDisplay(token, chainId);

  return (
    <ActivityCard
      title="Market Activity"
      isLoading={isLoading}
      error={error}
      isEmpty={items.length === 0}
      emptyMessage="No swaps purchased in this market yet."
    >
      {/* Every row is a purchase, so the phone rows drop the constant "Swap Purchased" badge. */}
      <ul className={activityListClass}>
        {items.slice(0, visible).map(swap => (
          <ActivityListRow
            key={swap.id}
            amount={formatAmount(swap.notionalAmount, decimals, symbol)}
            seconds={swap.createdTimestamp}
            hash={swap.createdTxHash}
            chainId={chainId}
          />
        ))}
      </ul>
      <div className="hidden sm:block overflow-x-auto">
        <table className="table table-zebra table-readable w-full">
          <thead>
            <tr>
              <th>Date</th>
              <th>Type</th>
              <th className="cell-num">Amount</th>
              <th>User</th>
              <th>Transaction</th>
            </tr>
          </thead>
          <tbody>
            {items.slice(0, visible).map(swap => (
              <tr key={swap.id} className="hover">
                <td className="whitespace-nowrap">{formatDateTime(swap.createdTimestamp)}</td>
                <td>
                  <span className="badge badge-primary whitespace-nowrap">Swap Purchased</span>
                </td>
                <td className="cell-num whitespace-nowrap">{formatAmount(swap.notionalAmount, decimals, symbol)}</td>
                {/* The row describes the purchase, so it names the opening buyer — `buyer`
                    tracks current ownership and becomes the wrapper contract once wrapped. */}
                <td className="whitespace-nowrap">{truncateHex(swap.originalBuyer ?? swap.buyer)}</td>
                <td className="whitespace-nowrap">
                  <TransactionLink hash={swap.createdTxHash} chainId={chainId} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ShowMoreButton hidden={items.length <= visible} onClick={() => setVisible(v => v + PAGE_SIZE)} />
    </ActivityCard>
  );
};

/**
 * Market-wide feed of LP supplies and withdrawals. The sibling
 * LpTransactionsTable covers the connected wallet's own history; this one is
 * every LP in the market.
 */
export const LiquidityActivityTable: React.FC<{ marketId: string; token: string }> = ({ marketId, token }) => {
  const { targetNetwork } = useTargetNetwork();
  const chainId = Number(targetNetwork.id);
  const { data, isLoading, error } = useLpEvents({ chain: indexerChainName(targetNetwork), marketId });
  const [visible, setVisible] = useState(PAGE_SIZE);

  const items = data?.items ?? [];
  const { decimals, symbol } = useMarketTokenDisplay(token, chainId);

  return (
    <ActivityCard
      title="Liquidity Activity"
      isLoading={isLoading}
      error={error}
      isEmpty={items.length === 0}
      emptyMessage="No liquidity supplied to this market yet."
    >
      <ul className={activityListClass}>
        {items.slice(0, visible).map(event => (
          <ActivityListRow
            key={event.id}
            amount={formatAmount(event.amount, decimals, symbol)}
            seconds={event.timestamp}
            badge={<LiquidityTypeBadge type={event.type} />}
            hash={event.txHash}
            chainId={chainId}
          />
        ))}
      </ul>
      <div className="hidden sm:block overflow-x-auto">
        <table className="table table-zebra table-readable w-full">
          <thead>
            <tr>
              <th>Date</th>
              <th>Type</th>
              <th className="cell-num">Amount</th>
              <th>User</th>
              <th>Transaction</th>
            </tr>
          </thead>
          <tbody>
            {items.slice(0, visible).map(event => (
              <tr key={event.id} className="hover">
                <td className="whitespace-nowrap">{formatDateTime(event.timestamp)}</td>
                <td>
                  <LiquidityTypeBadge type={event.type} />
                </td>
                <td className="cell-num whitespace-nowrap">{formatAmount(event.amount, decimals, symbol)}</td>
                <td className="whitespace-nowrap">{truncateHex(event.onBehalfOf)}</td>
                <td className="whitespace-nowrap">
                  <TransactionLink hash={event.txHash} chainId={chainId} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ShowMoreButton hidden={items.length <= visible} onClick={() => setVisible(v => v + PAGE_SIZE)} />
    </ActivityCard>
  );
};
