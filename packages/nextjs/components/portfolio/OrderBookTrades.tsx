"use client";

import React, { useMemo, useState } from "react";
import Link from "next/link";
import ms from "ms";
import { zeroAddress } from "viem";
import { useReadContracts } from "wagmi";
import { ChevronDownIcon } from "@heroicons/react/24/outline";
import { BookCloseModal } from "~~/app/orderbook/_components/CloseModal";
import { SCAN_REFRESH_MS } from "~~/app/orderbook/_components/SettlementCard";
import { useOffPageBookWrite } from "~~/app/orderbook/_components/useBookWrite";
import { useBookSchedules } from "~~/app/orderbook/_components/useOrderBook";
import { InfoTip } from "~~/components/InfoTip";
import { DetailField, statusBadgeClass } from "~~/components/PositionsTableWidget";
import { EmptyState } from "~~/components/ui/EmptyState";
import { LoadingState } from "~~/components/ui/LoadingState";
import { RATE_ORDER_BOOK_ABI } from "~~/contracts/rateOrderBookAbi";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { type FillMark, type FillStatus, useFillMarks } from "~~/hooks/useFillMarks";
import {
  type OrderBookFillEntity,
  type OrderBookSeriesEntity,
  fillSeriesId,
  useOrderBookFills,
} from "~~/hooks/useIndexer";
import { type BookProfile, marketQuery, orderBookNetwork, portfolioBookAddresses } from "~~/utils/orderBooks";
import {
  type Account,
  SCAN_SERIES,
  Side,
  accountHolds,
  clamp,
  formatRate,
  formatUsdc,
  formatUsdcFee,
  payoff,
  seriesExpiry,
} from "~~/utils/rateOrderBook";
import { getAllNetworks, getBlockExplorerTxLink, getTargetNetworks } from "~~/utils/scaffold-eth";

type Row = FillMark & {
  fill: OrderBookFillEntity;
  profile: BookProfile;
  /** Whether the trade's book is the real-USDC deployment, for its link. */
  usdc: boolean;
  maker: boolean;
  /** What the trade added to its position's margin, or freed from it (negative). */
  margin?: bigint;
  /** What can be done with the trade's position now, on the series' newest trade only. */
  action?: "close" | "claim";
};

/** A book's series, as a key for its account read. */
const seriesKey = (book: string, expiry: number) => `${book}:${expiry}`;

const PNL_TIP =
  "This trade's result after its fee or rebate. Final once its series settles; until then, estimated as if the rate stayed at the book's mid until the series ends.";
const TWAR_TIP =
  "The variable rate since this trade filled, time-weighted: to now while its series runs, then the rate it settled at (held to the settlement band).";
const COLLATERAL_TIP =
  "The collateral this trade added to your position in its series when it filled, or freed from it (negative) when it reduced the position: the position's worst case inside the settlement band, after the trade less before it. Fees aside.";

/**
 * What each of `owner`'s fills added to (positive) or freed from (negative) the margin of its position in its series:
 * the position's worst case over the range it could still settle in when the fill landed (from the index it filled
 * at, or the band's bottom on a funding book, up to the band's top), after the fill less before it, as the contract
 * holds a position without resting orders. On a list cut short, a series that opened before its oldest fill may be
 * missing earlier ones, so its fills get none.
 */
const fillMargins = (
  fills: readonly OrderBookFillEntity[],
  owner: string,
  series: Map<string, OrderBookSeriesEntity> | undefined,
  funding: (book: string) => boolean,
  cut: boolean,
) => {
  const out = new Map<string, bigint>();
  const oldest = Math.min(...fills.map(f => f.timestamp));
  const positions = new Map<string, { cash: bigint; units: bigint }>();
  // In execution order: the indexer's event id is its checkpoint (block time, chain, block, transaction and log
  // index, each fixed width), so it sorts fills in one block as they ran.
  for (const fill of [...fills].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const id = fillSeriesId(fill);
    const s = series?.get(id);
    if (!s || (cut && s.openedAt <= oldest)) continue;
    const lo = BigInt(s.indexLo);
    const hi = BigInt(s.indexHi);
    const floor = funding(fill.book) ? lo : clamp(BigInt(fill.indexAtFill), lo, hi);
    const required = (p: { cash: bigint; units: bigint }) => {
      const atLo = payoff(p.cash, p.units, floor);
      const atHi = payoff(p.cash, p.units, hi);
      const worst = atLo < atHi ? atLo : atHi;
      return worst < 0n ? -worst : 0n;
    };
    // Paying fixed owes the fixed leg and holds the index units, receiving the reverse.
    const side = fill.maker === owner ? fill.makerSide : 1 - fill.makerSide;
    const sign = side === Side.PAY_FIXED ? 1n : -1n;
    const before = positions.get(id) ?? { cash: 0n, units: 0n };
    const after = {
      cash: before.cash - sign * BigInt(fill.fixedLeg),
      units: before.units + sign * BigInt(fill.indexUnits),
    };
    positions.set(id, after);
    out.set(fill.id, required(after) - required(before));
  }
  return out;
};

const formatTime = (unix: number) =>
  new Date(unix * 1000).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** Time to a series' end, as Swap Positions shows a swap's expiry. */
const formatTimeLeft = (expiry: number) => {
  const left = expiry - Math.floor(Date.now() / 1000);
  return left <= 0 ? "Expired" : ms(left * 1000, { long: true });
};

export const SideLabel = ({ side }: { side: Side }) =>
  side === Side.PAY_FIXED ? (
    <span title="Pays fixed">
      Long <span aria-hidden="true">↑</span>
    </span>
  ) : (
    <span title="Receives fixed">
      Short <span aria-hidden="true">↓</span>
    </span>
  );

/** A trade's collateral: what it added, or what it freed with a minus sign. */
const Margin = ({ margin }: { margin?: bigint }) =>
  margin === undefined ? <span>--</span> : <span>{margin < 0n ? `−${formatUsdc(-margin)}` : formatUsdc(margin)}</span>;

export const Pnl = ({ row }: { row: Pick<FillMark, "pnl" | "estimate"> }) => {
  if (row.pnl === undefined) return <span>--</span>;
  const pnl = row.pnl;
  return (
    <span className={pnl > 0n ? "text-success" : ""}>
      {pnl > 0n ? "+" : pnl < 0n ? "−" : ""}
      {formatUsdc(pnl < 0n ? -pnl : pnl)}
      {row.estimate && <span className="ml-1 text-xs text-base-content/50">est.</span>}
    </span>
  );
};

/** A trade's status as the swap status it corresponds to, for Swap Positions' badge colours. */
const SWAP_STATUS: Record<FillStatus, string> = { Live: "Open", Ended: "Expired", Settled: "Settled" };

export const Status = ({ status }: { status: FillStatus }) => (
  <span className={`badge whitespace-nowrap ${statusBadgeClass(SWAP_STATUS[status])}`}>{status}</span>
);

/** The side as Swap Positions badges its Paying column. */
const SideBadge = ({ side }: { side: Side }) => (
  <span className={`badge ${side === Side.PAY_FIXED ? "badge-primary" : "badge-secondary"}`}>
    <SideLabel side={side} />
  </span>
);

/** What a trade's row leaves out, shown when the row is opened, as Swap Positions' details panel. */
const TradeDetails = ({ row, txLink }: { row: Row; txLink: string }) => {
  const hash = `${row.fill.txHash.slice(0, 6)}…${row.fill.txHash.slice(-4)}`;
  return (
    <div className="bg-base-300 p-4">
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-2">
        <DetailField
          label={row.maker ? "Maker rebate" : "Taker fee"}
          value={`${row.maker ? "+" : ""}${formatUsdcFee(row.feeOrRebate)} USDC`}
          highlight={row.maker ? "success" : undefined}
        />
        <DetailField
          label="Time-Weighted Average Rate"
          value={row.twar !== undefined ? formatRate(row.twar, 2) : "--"}
          hint={TWAR_TIP}
        />
        <DetailField label="Role" value={row.maker ? "Maker" : "Taker"} />
        <DetailField label="Series end" value={formatTime(row.fill.expiry)} />
        <DetailField
          label="Transaction"
          value={
            txLink ? (
              <a
                href={txLink}
                target="_blank"
                rel="noopener noreferrer"
                className="link link-hover"
                onClick={e => e.stopPropagation()}
              >
                {hash}
              </a>
            ) : (
              hash
            )
          }
        />
      </div>
    </div>
  );
};

/** Claims a settled series to the wallet. */
const ClaimButton = ({
  row,
  chainId,
  address,
  onDone,
  mobile,
}: {
  row: Row;
  chainId: number;
  address: string;
  onDone: () => void;
  mobile?: boolean;
}) => {
  const { send, pending } = useOffPageBookWrite(row.fill.book, chainId, onDone, {
    product: "orderbook",
    market: row.profile.title,
  });
  const claim = () => send("claim", "claim", [BigInt(row.fill.expiry), address], { action: "claim" });
  return (
    <button
      type="button"
      className={`btn btn-sm btn-success ${mobile ? "min-h-11! min-w-20" : ""}`}
      disabled={!!pending}
      onClick={e => {
        e.stopPropagation();
        void claim();
      }}
      title="Claim collateral and profits from this series"
    >
      {pending ? <span className="loading loading-spinner loading-xs" /> : "Claim"}
    </button>
  );
};

/**
 * The portfolio's order book trades: every fill `address` took part in on the build's books (on the order book's
 * network, orderBookNetwork, whatever network the app shows), as maker or taker, newest first, from the indexer.
 * `canTransact` (the connected wallet is `address`) adds the Actions: Close on the open series' position, Claim
 * on a settled series not yet claimed, each on the series' newest trade, since a series holds one position.
 */
export const OrderBookTrades = ({ address, canTransact = false }: { address?: string; canTransact?: boolean }) => {
  const { targetNetwork } = useTargetNetwork();
  const network = orderBookNetwork(targetNetwork, getTargetNetworks(), getAllNetworks());
  const chainId = network.id;
  const books = useMemo(() => portfolioBookAddresses(chainId), [chainId]);
  const addresses = useMemo(() => books.map(b => b.book), [books]);
  const { fills, series, total, isLoading, error } = useOrderBookFills(address, addresses);
  const markFill = useFillMarks(chainId, books, fills, series);
  const { schedules } = useBookSchedules(chainId, canTransact ? addresses : []);

  // The account in each series the trades are in that can still want an action: the open series, or one ended
  // within the claim cards' scan (endedExpiries). Whether its position is still open, or its claim still due.
  const tracked = useMemo(() => {
    const now = Math.floor(Date.now() / 1000);
    const seen = new Map<string, { book: string; expiry: number }>();
    for (const f of fills ?? []) {
      const schedule = schedules?.get(f.book);
      if (schedule && f.expiry >= now - SCAN_SERIES * schedule.spacing)
        seen.set(seriesKey(f.book, f.expiry), { book: f.book, expiry: f.expiry });
    }
    return [...seen.values()];
  }, [fills, schedules]);
  const { data: accountReads, refetch: refetchAccounts } = useReadContracts({
    allowFailure: false,
    contracts: tracked.map(
      ({ book, expiry }) =>
        ({
          address: book,
          abi: RATE_ORDER_BOOK_ABI,
          functionName: "getAccount",
          args: [BigInt(expiry), address ?? zeroAddress],
          chainId,
        }) as const,
    ),
    query: { enabled: canTransact && !!address && tracked.length > 0, refetchInterval: SCAN_REFRESH_MS },
  });
  const accounts = useMemo(
    () =>
      new Map(
        tracked.map(({ book, expiry }, i) => [seriesKey(book, expiry), accountReads?.[i] as Account | undefined]),
      ),
    [tracked, accountReads],
  );
  const [closing, setClosing] = useState<Row | null>(null);

  const rows = useMemo(() => {
    if (!fills || !address) return [];
    const owner = address.toLowerCase();
    const funding = (book: string) => books.find(b => b.book === book)?.profile.kind === "funding";
    const margins = fillMargins(fills, owner, series, funding, total > fills.length);
    const now = Math.floor(Date.now() / 1000);
    // Newest first, so a series' first row is its newest trade.
    const acted = new Set<string>();
    return fills.flatMap((fill): Row[] => {
      const entry = books.find(b => b.book === fill.book);
      if (!entry) return [];
      const maker = fill.maker === owner;
      const mark = markFill(fill, maker);
      const key = seriesKey(fill.book, fill.expiry);
      const account = accounts.get(key);
      let action: Row["action"];
      const schedule = schedules?.get(fill.book);
      if (account && schedule && !acted.has(key)) {
        acted.add(key);
        const open = fill.expiry === seriesExpiry(now, schedule);
        if (mark.status === "Live" && open && account.indexUnits !== 0n) action = "close";
        else if (mark.status === "Settled" && !account.claimed && accountHolds(account)) action = "claim";
      }
      return [{ fill, profile: entry.profile, usdc: entry.usdc, maker, margin: margins.get(fill.id), action, ...mark }];
    });
  }, [fills, series, total, books, markFill, address, accounts, schedules]);

  const marketLink = (row: Row) => `/orderbook${marketQuery(chainId, row.profile.id, row.usdc)}`;
  const txLink = (hash: string) => getBlockExplorerTxLink(chainId, hash);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const toggle = (id: string) =>
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const columnCount = canTransact ? 10 : 9;
  const actionButton = (row: Row, mobile = false) =>
    !canTransact || !address ? null : row.action === "close" ? (
      <button
        type="button"
        className={`btn btn-sm btn-outline btn-error ${mobile ? "min-h-11! min-w-20" : ""}`}
        onClick={e => {
          e.stopPropagation();
          setClosing(row);
        }}
        title="Close your position in this series"
      >
        Close
      </button>
    ) : row.action === "claim" ? (
      <ClaimButton
        row={row}
        chainId={chainId}
        address={address}
        onDone={() => void refetchAccounts()}
        mobile={mobile}
      />
    ) : null;

  return (
    <div className="card">
      <div className="card-body">
        <div className="mb-4 flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between">
          <h3 className="positions-widget__title">Order Book Trades</h3>
          {total > rows.length && rows.length > 0 && (
            <span className="text-xs text-base-content/60">
              Showing the latest {rows.length} of {total}
            </span>
          )}
        </div>

        {isLoading ? (
          <LoadingState size="compact" text="Loading trades..." />
        ) : error ? (
          <EmptyState
            title="Trades aren't available"
            subtitle="The order book history couldn't be loaded. Try again shortly."
          />
        ) : rows.length === 0 ? (
          <EmptyState title="No order book trades yet" subtitle="Trades on Predict and the order book appear here." />
        ) : (
          <>
            {/* Phones: one card per trade, as Swap Positions; tapping it opens the same details as a table row. */}
            <ul className="m-0 flex list-none flex-col gap-3 p-0 md:hidden">
              {rows.map(row => {
                const open = expanded.has(row.fill.id);
                return (
                  <li key={row.fill.id} className="rounded-2xl bg-base-content/[0.04] overflow-hidden">
                    <button
                      type="button"
                      className="list-row-press w-full text-left px-4 pt-3 pb-2"
                      onClick={() => toggle(row.fill.id)}
                      aria-expanded={open}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <SideBadge side={row.side} />
                        <Status status={row.status} />
                      </div>
                      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-sm tabular-nums">
                        <div>
                          <dt className="text-xs text-base-content/60">Notional</dt>
                          <dd>{formatUsdc(BigInt(row.fill.notional), 0)} USDC</dd>
                        </div>
                        <div>
                          <dt className="text-xs text-base-content/60">Fixed rate</dt>
                          <dd className="font-mono">{row.rate !== undefined ? formatRate(row.rate, 2) : "--"}</dd>
                        </div>
                        <div>
                          <dt className="text-xs text-base-content/60">P&amp;L</dt>
                          <dd>
                            <Pnl row={row} />
                          </dd>
                        </div>
                        <div>
                          <dt className="text-xs text-base-content/60">Collateral</dt>
                          <dd>
                            <Margin margin={row.margin} />
                          </dd>
                        </div>
                        <div>
                          <dt className="text-xs text-base-content/60">Entry</dt>
                          <dd>{formatTime(row.fill.timestamp)}</dd>
                        </div>
                        <div>
                          <dt className="text-xs text-base-content/60">Expiry</dt>
                          <dd>{formatTimeLeft(row.fill.expiry)}</dd>
                        </div>
                      </dl>
                      <span className="mt-2 flex items-center justify-center text-base-content/40" aria-hidden="true">
                        <ChevronDownIcon className={`h-4 w-4 transition-transform ${open ? "rotate-180" : ""}`} />
                      </span>
                      <span className="sr-only">{open ? "Hide trade details" : "Show trade details"}</span>
                    </button>
                    <div className="flex items-center justify-between gap-3 border-t border-base-content/10 px-4 py-2">
                      <span className="text-xs text-base-content/60">{row.profile.title}</span>
                      <div className="flex items-center gap-2">
                        {actionButton(row, true)}
                        <Link href={marketLink(row)} className="btn btn-sm btn-primary min-h-11! min-w-20">
                          View
                        </Link>
                      </div>
                    </div>
                    {open && <TradeDetails row={row} txLink={txLink(row.fill.txHash)} />}
                  </li>
                );
              })}
            </ul>

            <div className="hidden md:block overflow-x-auto @container">
              <table className="table table-zebra table-readable w-full">
                <thead>
                  <tr>
                    <th>Side</th>
                    <th>
                      Collateral
                      <InfoTip width="w-64">{COLLATERAL_TIP}</InfoTip>
                    </th>
                    <th>Notional</th>
                    <th>Fixed Rate</th>
                    <th>
                      P&amp;L
                      <InfoTip width="w-64">{PNL_TIP}</InfoTip>
                    </th>
                    <th>Entry</th>
                    <th>Expiry</th>
                    <th>Status</th>
                    {canTransact && <th>Actions</th>}
                    <th>Market</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(row => {
                    const open = expanded.has(row.fill.id);
                    return (
                      <React.Fragment key={row.fill.id}>
                        <tr
                          className={`cursor-pointer hover:bg-base-200 ${open ? "bg-base-200" : ""}`}
                          onClick={() => toggle(row.fill.id)}
                          title="Click to toggle trade details"
                        >
                          <td>
                            <SideBadge side={row.side} />
                          </td>
                          <td className="whitespace-nowrap tabular-nums">
                            <Margin margin={row.margin} />
                          </td>
                          <td className="whitespace-nowrap tabular-nums">
                            {formatUsdc(BigInt(row.fill.notional), 0)} USDC
                          </td>
                          <td>{row.rate !== undefined ? formatRate(row.rate, 2) : "--"}</td>
                          <td className="whitespace-nowrap tabular-nums">
                            <Pnl row={row} />
                          </td>
                          <td className="whitespace-nowrap">{formatTime(row.fill.timestamp)}</td>
                          <td className="whitespace-nowrap">{formatTimeLeft(row.fill.expiry)}</td>
                          <td>
                            <Status status={row.status} />
                          </td>
                          {canTransact && <td>{actionButton(row)}</td>}
                          <td className="whitespace-nowrap">
                            <Link href={marketLink(row)} className="link link-hover" onClick={e => e.stopPropagation()}>
                              {row.profile.title}
                            </Link>
                          </td>
                        </tr>
                        {open && (
                          <tr>
                            <td colSpan={columnCount} className="p-0!">
                              <div className="sticky left-0 w-[100cqw]">
                                <TradeDetails row={row} txLink={txLink(row.fill.txHash)} />
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
      {closing && (
        <BookCloseModal
          profile={closing.profile}
          book={closing.fill.book}
          chainId={chainId}
          onClose={() => setClosing(null)}
          onDone={() => void refetchAccounts()}
        />
      )}
    </div>
  );
};

export default OrderBookTrades;
