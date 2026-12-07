"use client";

import { useMemo, useState } from "react";
import { type Hex, encodeFunctionData, zeroAddress } from "viem";
import { useReadContracts } from "wagmi";
import { BookRollModal, type Roll } from "~~/app/orderbook/_components/RollModal";
import { SCAN_REFRESH_MS } from "~~/app/orderbook/_components/SettlementCard";
import { bookBlocker } from "~~/app/orderbook/_components/TradeTicket";
import { useOffPageBookWrite } from "~~/app/orderbook/_components/useBookWrite";
import { useBookSchedules, useOrderBook } from "~~/app/orderbook/_components/useOrderBook";
import { FUNDING_RATE_ORDER_BOOK_ABI } from "~~/contracts/fundingRateOrderBookAbi";
import { RATE_ORDER_BOOK_ABI } from "~~/contracts/rateOrderBookAbi";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { orderBookNetwork, portfolioBookAddresses } from "~~/utils/orderBooks";
import {
  type Account,
  type Series,
  Side,
  claimablePayouts,
  endedExpiries,
  formatUsdc,
  seriesExpiry,
} from "~~/utils/rateOrderBook";
import { getAllNetworks, getTargetNetworks } from "~~/utils/scaffold-eth";

type BookEntry = ReturnType<typeof portfolioBookAddresses>[number];

type BookClaims = {
  entry: BookEntry;
  claimable: { expiry: number; payout: bigint; indexUnits: bigint }[];
  total: bigint;
  /** The book's open series, when a claim can roll into it (opened, not finalized). */
  rollTo?: number;
};

/** A book's series to read: its current one (the roll target) first, then the ended ones a claim scan covers. */
type Scan = { entry: BookEntry; expiries: number[] };

/** Lays `results`, read in `scans` order, back out by book. */
const byBook = <T,>(scans: Scan[], results: readonly unknown[] | undefined, count: (s: Scan) => number) => {
  const out = new Map<string, T[]>();
  if (!results) return out;
  let k = 0;
  for (const s of scans) {
    out.set(s.entry.book, results.slice(k, k + count(s)) as T[]);
    k += count(s);
  }
  return out;
};

/**
 * Every book's ended series that pay `address` something to claim, and the series a claim can roll into. The
 * two book kinds return different series structs, so each kind's series are read with its own ABI.
 */
const useClaimableFunds = (chainId: number, books: BookEntry[], address: string | undefined) => {
  const now = Math.floor(Date.now() / 1000);
  const enabled = !!address && books.length > 0;
  const addresses = useMemo(() => (enabled ? books.map(b => b.book) : []), [enabled, books]);
  const { schedules } = useBookSchedules(chainId, addresses);
  const scans = books.flatMap((entry): Scan[] => {
    const schedule = schedules?.get(entry.book);
    if (!schedule) return [];
    const current = seriesExpiry(now, schedule);
    return [{ entry, expiries: [current, ...endedExpiries(current, schedule.spacing)] }];
  });
  const cumulative = scans.filter(s => s.entry.profile.kind !== "funding");
  const funding = scans.filter(s => s.entry.profile.kind === "funding");
  const query = { enabled: enabled && scans.length > 0, refetchInterval: SCAN_REFRESH_MS };
  const { data: cumulativeSeries, refetch: refetchCumulative } = useReadContracts({
    allowFailure: false,
    contracts: cumulative.flatMap(s =>
      s.expiries.map(
        e =>
          ({
            address: s.entry.book,
            abi: RATE_ORDER_BOOK_ABI,
            functionName: "getSeries",
            args: [BigInt(e)],
            chainId,
          }) as const,
      ),
    ),
    query: { ...query, enabled: query.enabled && cumulative.length > 0 },
  });
  const { data: fundingSeries, refetch: refetchFunding } = useReadContracts({
    allowFailure: false,
    contracts: funding.flatMap(s =>
      s.expiries.map(
        e =>
          ({
            address: s.entry.book,
            abi: FUNDING_RATE_ORDER_BOOK_ABI,
            functionName: "getSeries",
            args: [BigInt(e)],
            chainId,
          }) as const,
      ),
    ),
    query: { ...query, enabled: query.enabled && funding.length > 0 },
  });
  // Both books read an account through the same selector and struct.
  const { data: accounts, refetch: refetchAccounts } = useReadContracts({
    allowFailure: false,
    contracts: scans.flatMap(s =>
      s.expiries.slice(1).map(
        e =>
          ({
            address: s.entry.book,
            abi: RATE_ORDER_BOOK_ABI,
            functionName: "getAccount",
            args: [BigInt(e), address ?? zeroAddress],
            chainId,
          }) as const,
      ),
    ),
    query,
  });

  const seriesOf = new Map([
    ...byBook<Series>(cumulative, cumulativeSeries, s => s.expiries.length),
    ...byBook<Series>(funding, fundingSeries, s => s.expiries.length),
  ]);
  const accountsOf = byBook<Account>(scans, accounts, s => s.expiries.length - 1);
  const claims = scans.flatMap((s): BookClaims[] => {
    const series = seriesOf.get(s.entry.book);
    const claimable = claimablePayouts(s.expiries.slice(1), accountsOf.get(s.entry.book), series?.slice(1));
    if (claimable.length === 0) return [];
    const open = series?.[0];
    return [
      {
        entry: s.entry,
        claimable,
        total: claimable.reduce((sum, c) => sum + c.payout, 0n),
        rollTo: open && open.openedAt !== 0n && !open.finalized ? s.expiries[0] : undefined,
      },
    ];
  });
  const loaded =
    accounts !== undefined &&
    (cumulative.length === 0 || cumulativeSeries !== undefined) &&
    (funding.length === 0 || fundingSeries !== undefined);
  const refetch = () => {
    void refetchCumulative();
    void refetchFunding();
    void refetchAccounts();
  };
  return { claims, loaded, refetch };
};

/**
 * Opens a book's roll, greyed out while the book can't take an order on either side (a roll trades). Reads the
 * book, so it mounts only where a roll is offered.
 */
const RollButton = ({
  entry,
  chainId,
  busy,
  onRoll,
}: {
  entry: BookEntry;
  chainId: number;
  busy: boolean;
  onRoll: () => void;
}) => {
  const data = useOrderBook(entry.profile, entry.book, chainId, { trades: false, refetchInterval: SCAN_REFRESH_MS });
  const blocked = bookBlocker(data, [Side.PAY_FIXED, Side.RECEIVE_FIXED]);
  return (
    <button
      type="button"
      className="btn btn-outline btn-sm flex-1 max-lg:min-h-11!"
      disabled={busy || blocked !== undefined}
      title={blocked}
      onClick={onRoll}
    >
      Roll into current series
    </button>
  );
};

/**
 * One book's claims: what its ended series pay, withdrawn to the wallet in one transaction, or rolled into its open
 * series (`onRoll` opens the roll).
 */
const BookClaimRow = ({
  claims,
  chainId,
  address,
  canTransact,
  onWrite,
  onRoll,
}: {
  claims: BookClaims;
  chainId: number;
  address: string;
  canTransact: boolean;
  onWrite: () => void;
  onRoll: () => void;
}) => {
  const { entry, claimable, total, rollTo } = claims;
  const { send, pending } = useOffPageBookWrite(entry.book, chainId, onWrite, {
    product: "orderbook",
    market: entry.profile.title,
  });
  const batch = (call: (expiry: bigint) => Hex) => [claimable.map(c => call(BigInt(c.expiry)))];
  const withdraw = () =>
    send(
      "withdraw",
      "multicall",
      batch(e => encodeFunctionData({ abi: RATE_ORDER_BOOK_ABI, functionName: "claim", args: [e, address] })),
      { action: "claim" },
    );

  return (
    <div className="flex flex-col gap-3 rounded-2xl bg-base-content/[0.04] p-4">
      <div className="flex items-baseline justify-between gap-3">
        <div>
          <div className="text-sm">{entry.profile.title}</div>
          <div className="text-xs text-base-content/40">{claimable.length} ended series</div>
        </div>
        <div className="metric-value text-xl tabular-nums">{formatUsdc(total)} USDC</div>
      </div>
      {canTransact && (
        <div className="flex flex-col gap-2 sm:flex-row">
          <button
            type="button"
            className="btn btn-success btn-sm flex-1 max-lg:min-h-11!"
            disabled={!!pending}
            onClick={withdraw}
          >
            {pending === "withdraw" ? <span className="loading loading-spinner loading-xs" /> : "Withdraw"}
          </button>
          {rollTo !== undefined && <RollButton entry={entry} chainId={chainId} busy={!!pending} onRoll={onRoll} />}
        </div>
      )}
    </div>
  );
};

/**
 * The portfolio's Predict claims: what `address` can claim from ended order book series, by book, on the order
 * book's network. Only finalized series paying more than nothing count. `canTransact` (the connected wallet is
 * `address`) shows each book's Withdraw and Roll.
 */
export const ClaimFundsCard = ({ address, canTransact }: { address?: string; canTransact: boolean }) => {
  const { targetNetwork } = useTargetNetwork();
  const chainId = orderBookNetwork(targetNetwork, getTargetNetworks(), getAllNetworks()).id;
  const books = useMemo(() => portfolioBookAddresses(chainId), [chainId]);
  const { claims, loaded, refetch } = useClaimableFunds(chainId, books, address);
  const total = claims.reduce((sum, c) => sum + c.total, 0n);
  // Taken when a roll starts and held while it runs: the book's row goes once its claims read as moved.
  const [rolling, setRolling] = useState<{ entry: BookEntry; roll: Roll } | null>(null);
  const startRoll = (c: BookClaims) =>
    setRolling({
      entry: c.entry,
      roll: {
        expiries: c.claimable.map(x => x.expiry),
        amount: c.total,
        units: c.claimable.find(x => x.indexUnits !== 0n)?.indexUnits ?? 0n,
      },
    });

  return (
    <div className="card">
      <div className="card-body">
        <h2 className="widget-title mb-4">Claim Funds</h2>
        <div className="space-y-6">
          <div>
            <div className="text-sm text-base-content/40 mb-1">Available</div>
            {!loaded || claims.length === 0 ? (
              <div className="metric-value text-3xl text-base-content/40">{loaded ? "0.00 USDC" : "--"}</div>
            ) : (
              <div className="metric-value text-3xl text-primary">{formatUsdc(total)} USDC</div>
            )}
            <div className="text-xs text-base-content/40 mt-1">From ended series, settled and not yet claimed</div>
          </div>
          {address && claims.length > 0 && (
            <div className="space-y-3">
              {claims.map(c => (
                <BookClaimRow
                  key={c.entry.book}
                  claims={c}
                  chainId={chainId}
                  address={address}
                  canTransact={canTransact}
                  onWrite={refetch}
                  onRoll={() => startRoll(c)}
                />
              ))}
            </div>
          )}
        </div>
      </div>
      {rolling && (
        <BookRollModal
          profile={rolling.entry.profile}
          book={rolling.entry.book}
          chainId={chainId}
          roll={rolling.roll}
          onClose={() => setRolling(null)}
          onDone={refetch}
        />
      )}
    </div>
  );
};
