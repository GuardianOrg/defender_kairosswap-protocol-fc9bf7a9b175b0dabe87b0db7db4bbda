"use client";

import React, { useEffect, useMemo, useState } from "react";
import { WalletPositions } from "./_components/WalletPositions";
import { useOpenSwapValues } from "./_components/useOpenSwapValues";
import { useTokenAmountFormat } from "./_components/useTokenAmountFormat";
import { isAddress } from "viem";
import { Pnl, SideLabel, Status } from "~~/components/portfolio/OrderBookTrades";
import { Address } from "~~/components/scaffold-eth";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useFillMarks } from "~~/hooks/useFillMarks";
import {
  ACTIVITY_PAGE_SIZE,
  ActivityRow,
  ActivityType,
  useActivityFeed,
  useOrderBookSeries,
} from "~~/hooks/useIndexer";
import { deployedBookAddresses } from "~~/utils/orderBooks";
import { formatRate, formatUsdc } from "~~/utils/rateOrderBook";
import { getBlockExplorerTxLink, indexerChainName } from "~~/utils/scaffold-eth";

const ACTION_FILTERS: { type: ActivityType; label: string; book?: true }[] = [
  { type: "buy", label: "Buys" },
  { type: "close", label: "Closes" },
  { type: "supply", label: "LP supply" },
  { type: "withdraw", label: "LP withdraw" },
  { type: "take", label: "Book takes", book: true },
  { type: "make", label: "Book makes", book: true },
  { type: "bookCollateral", label: "Book deposits & withdrawals", book: true },
];

const CLOSE_LABELS: Record<string, string> = { expired: "Expired", earlyExit: "Early exit", liquidated: "Liquidated" };

const BOOK_COLLATERAL_LABELS = { deposit: "Book deposit", withdraw: "Book withdrawal", claim: "Book claim" } as const;

const actionLabel = (row: ActivityRow) => {
  if (row.type === "buy") return "Buy swap";
  if (row.type === "close") return CLOSE_LABELS[row.swap?.status ?? ""] ?? "Closed";
  if (row.bookCollateral) return BOOK_COLLATERAL_LABELS[row.bookCollateral.kind] ?? "Book collateral";
  return row.type === "supply" ? "Supply collateral" : "Withdraw collateral";
};

const truncateHex = (value: string) => (value.length > 10 ? `${value.slice(0, 6)}...${value.slice(-4)}` : value);

const formatDateTime = (seconds: number) =>
  new Date(seconds * 1000).toLocaleString(undefined, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });

export default function ActivityPage() {
  const { targetNetwork } = useTargetNetwork();
  const chainId = targetNetwork.id;
  const indexerChain = indexerChainName(targetNetwork);

  const [types, setTypes] = useState<ActivityType[]>(ACTION_FILTERS.map(f => f.type));
  const [walletInput, setWalletInput] = useState("");
  const trimmedWallet = walletInput.trim();
  const wallet = isAddress(trimmedWallet, { strict: false }) ? trimmedWallet.toLowerCase() : undefined;
  const walletInvalid = trimmedWallet !== "" && !wallet;

  // Deep link ?address=0x… read once on mount (not via useSearchParams, which would need a Suspense boundary).
  useEffect(() => {
    const address = new URLSearchParams(window.location.search).get("address");
    if (address) setWalletInput(address);
  }, []);

  // Mirror the applied wallet into the URL so a filtered view can be shared.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (wallet) url.searchParams.set("address", wallet);
    else url.searchParams.delete("address");
    window.history.replaceState(null, "", url);
  }, [wallet]);

  // The real-USDC order books on this network (Base); elsewhere their filters are hidden and their streams empty.
  // Always USDC: this tools page only runs on dev builds, whose default is the kUSD test books.
  const books = useMemo(() => deployedBookAddresses(chainId, true), [chainId]);
  const bookAddresses = useMemo(() => books.map(b => b.book), [books]);

  const feed = useActivityFeed(indexerChain, types, wallet, bookAddresses);
  const pageSwaps = useMemo(() => feed.rows.flatMap(r => (r.swap ? [r.swap] : [])), [feed.rows]);
  const openValues = useOpenSwapValues(pageSwaps, chainId);

  const fills = useMemo(() => feed.rows.flatMap(r => (r.fill ? [r.fill] : [])), [feed.rows]);
  const series = useOrderBookSeries(fills);
  const markFill = useFillMarks(chainId, books, fills, series);

  const tokens = useMemo(() => feed.rows.flatMap(r => (r.token ? [r.token] : [])), [feed.rows]);
  const formatAmount = useTokenAmountFormat(indexerChain, tokens);

  const bookTitle = (book: string) => books.find(b => b.book === book)?.profile.title ?? truncateHex(book);

  const formatRowAmount = (row: ActivityRow) =>
    row.fill || row.bookCollateral
      ? `${formatUsdc(BigInt(row.collateral))} USDC`
      : formatAmount(row.collateral, row.token);

  const toggleType = (type: ActivityType) =>
    setTypes(current => {
      const next = current.includes(type) ? current.filter(t => t !== type) : [...current, type];
      // Keep canonical order so the feed's filter key doesn't change on re-selection order.
      return next.length === 0 ? current : ACTION_FILTERS.map(f => f.type).filter(t => next.includes(t));
    });

  const renderAction = (row: ActivityRow) => {
    if (row.fill) {
      const { side, rate } = markFill(row.fill, row.type === "make");
      return (
        <div className="flex flex-col">
          <span className="font-medium">
            {row.type === "take" ? "Take" : "Make"} <SideLabel side={side} />
          </span>
          <span className="text-xs text-base-content/50">
            {bookTitle(row.fill.book)}
            {rate !== undefined && <span className="font-mono"> · {formatRate(rate, 2)}</span>}
          </span>
        </div>
      );
    }
    return (
      <div className="flex flex-col">
        <span className="font-medium">{actionLabel(row)}</span>
        {row.swap && <span className="text-xs font-mono text-base-content/50">{truncateHex(row.swap.swapId)}</span>}
        {row.bookCollateral && (
          <span className="text-xs text-base-content/50">{bookTitle(row.bookCollateral.book)}</span>
        )}
      </div>
    );
  };

  const renderStatus = (row: ActivityRow) => {
    if (row.fill) return <Status status={markFill(row.fill, row.type === "make").status} />;
    if (!row.swap) return <span className="text-base-content/40">--</span>;
    return row.swap.status === "open" ? (
      <span className="badge badge-primary">Open</span>
    ) : (
      <span className="badge badge-ghost">Closed</span>
    );
  };

  const renderOutcome = (row: ActivityRow) => {
    if (row.fill) return <Pnl row={markFill(row.fill, row.type === "make")} />;
    const swap = row.swap;
    if (!swap) return <span className="text-base-content/40">--</span>;

    if (swap.status === "open") {
      const value = openValues[swap.swapId];
      if (value === undefined) return <span className="loading loading-dots loading-xs" />;
      if (value === "matured") return <span className="text-base-content/60">Matured, awaiting settlement</span>;
      if (value === "error") return <span className="text-base-content/40">Unavailable</span>;
      const amount = formatAmount(value.netAmount, row.token);
      return value.buyerReceives ? (
        <span className="text-success">+{amount}</span>
      ) : (
        <span>
          {value.netAmount > 0n ? "-" : ""}
          {amount}
        </span>
      );
    }

    const paid = BigInt(swap.totalPaymentsMade ?? "0");
    const winner = paid === 0n ? "Even" : swap.netRecipient === 1 ? "Buyer won" : "LP won";
    return (
      <div className="flex flex-col">
        <span className="font-semibold">{winner}</span>
        {paid > 0n && <span className="text-xs text-base-content/60">Paid {formatAmount(paid, row.token)}</span>}
      </div>
    );
  };

  const rangeStart = feed.pageIndex * ACTIVITY_PAGE_SIZE + 1;

  return (
    <main className="p-4 sm:p-6 max-w-7xl mx-auto">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
        <h1 className="text-2xl font-bold font-mono uppercase tracking-wider">Protocol Activity</h1>
        <button className="btn btn-sm btn-outline font-mono uppercase" onClick={feed.refresh} disabled={feed.isLoading}>
          Refresh
        </button>
      </div>

      <div className="flex flex-wrap gap-2 mb-4">
        {ACTION_FILTERS.filter(f => !f.book || books.length > 0).map(({ type, label }) => (
          <button
            key={type}
            className={`btn btn-xs sm:btn-sm ${types.includes(type) ? "btn-primary" : "btn-outline"}`}
            onClick={() => toggleType(type)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2 mb-4">
        <input
          type="text"
          placeholder="Filter by wallet 0x…"
          spellCheck={false}
          className={`input input-bordered input-sm font-mono w-full sm:w-[28rem] ${walletInvalid ? "input-error" : ""}`}
          value={walletInput}
          onChange={e => setWalletInput(e.target.value)}
        />
        {walletInput && (
          <button className="btn btn-sm btn-ghost" onClick={() => setWalletInput("")}>
            Clear
          </button>
        )}
        {walletInvalid && <span className="text-xs text-error">Not a valid address</span>}
      </div>

      {wallet && indexerChain && (
        <WalletPositions wallet={wallet} chainId={chainId} indexerChain={indexerChain} books={books} />
      )}

      {feed.error && (
        <div className="alert alert-error mb-4">
          <span>Failed to load activity: {feed.error.message}</span>
        </div>
      )}

      <div className="overflow-x-auto bg-base-200">
        <table className="table table-zebra w-full">
          <thead>
            <tr>
              <th>Time</th>
              <th>Action</th>
              <th>User</th>
              <th className="text-right">Amount</th>
              <th>Status</th>
              <th>Value / outcome</th>
              <th>Tx</th>
            </tr>
          </thead>
          <tbody>
            {feed.rows.map(row => (
              <tr key={row.id} className="hover">
                <td className="whitespace-nowrap">{formatDateTime(row.timestamp)}</td>
                <td className="whitespace-nowrap">{renderAction(row)}</td>
                <td>
                  <Address address={row.user} size="sm" />
                </td>
                <td className="text-right whitespace-nowrap tabular-nums">{formatRowAmount(row)}</td>
                <td>{renderStatus(row)}</td>
                <td className="whitespace-nowrap tabular-nums">{renderOutcome(row)}</td>
                <td className="whitespace-nowrap">
                  {row.txHash && getBlockExplorerTxLink(chainId, row.txHash) ? (
                    <a
                      href={getBlockExplorerTxLink(chainId, row.txHash)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="link link-hover text-primary font-mono"
                    >
                      {truncateHex(row.txHash)}
                    </a>
                  ) : (
                    <span className="font-mono text-base-content/40">
                      {row.txHash ? truncateHex(row.txHash) : "--"}
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        {feed.isLoading && feed.rows.length === 0 && (
          <div className="flex justify-center py-12">
            <span className="loading loading-spinner loading-md" />
          </div>
        )}
        {!feed.isLoading && !feed.error && feed.rows.length === 0 && (
          <div className="text-center py-12 text-base-content/60">
            {wallet ? `No activity for this wallet on ${indexerChain}.` : `No activity on ${indexerChain} yet.`}
          </div>
        )}
      </div>

      <div className="flex items-center justify-between mt-4">
        <span className="text-sm text-base-content/60">
          {feed.rows.length > 0 ? `${rangeStart}–${rangeStart + feed.rows.length - 1}` : ""}
        </span>
        <div className="join">
          <button className="join-item btn btn-sm" onClick={feed.prev} disabled={!feed.hasPrev || feed.isLoading}>
            Prev
          </button>
          <button className="join-item btn btn-sm" onClick={feed.next} disabled={!feed.hasNext || feed.isLoading}>
            {feed.isLoading && feed.rows.length > 0 ? <span className="loading loading-spinner loading-xs" /> : "Next"}
          </button>
        </div>
      </div>
    </main>
  );
}
