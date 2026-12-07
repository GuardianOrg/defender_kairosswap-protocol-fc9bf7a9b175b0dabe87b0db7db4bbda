"use client";

import React, { useMemo } from "react";
import { type OpenValue, signedNet, useOpenSwapValues } from "./useOpenSwapValues";
import { useTokenAmountFormat } from "./useTokenAmountFormat";
import { useReadContracts } from "wagmi";
import { SideLabel, Status } from "~~/components/portfolio/OrderBookTrades";
import { RATE_ORDER_BOOK_ABI } from "~~/contracts/rateOrderBookAbi";
import { type FillStatus, useFillMarks, usePositionNotional } from "~~/hooks/useFillMarks";
import {
  type SwapEntity,
  fillSeriesId,
  useAllOrderBookFills,
  useLpCapitalFlows,
  useSwaps,
  useWrappedSwaps,
} from "~~/hooks/useIndexer";
import { useLpPositions } from "~~/hooks/useLpPositions";
import type { BookProfile } from "~~/utils/orderBooks";
import { type Account, Side, formatUsdc } from "~~/utils/rateOrderBook";
import { formatSwapTerm } from "~~/utils/swapMarkets";

type Books = readonly { profile: BookProfile; book: string }[];

/** A P&L that sums every row it covers, or is `undefined` when one of them couldn't be valued. */
type Pnl = { value?: bigint; estimate: boolean };

const sumPnl = (pnls: Pnl[]): Pnl =>
  pnls.reduce<Pnl>(
    (acc, p) => ({
      value: acc.value === undefined || p.value === undefined ? undefined : acc.value + p.value,
      estimate: acc.estimate || p.estimate,
    }),
    { value: 0n, estimate: false },
  );

const truncateHex = (value: string) => (value.length > 10 ? `${value.slice(0, 6)}...${value.slice(-4)}` : value);

const formatUsdcAmount = (amount: bigint) => `${formatUsdc(amount)} USDC`;

const Signed = ({ pnl, format }: { pnl: Pnl; format: (abs: bigint) => string }) => {
  if (pnl.value === undefined) return <span className="text-base-content/40">--</span>;
  const v = pnl.value;
  return (
    <span className={v > 0n ? "text-success" : ""}>
      {v > 0n ? "+" : v < 0n ? "−" : ""}
      {format(v < 0n ? -v : v)}
      {pnl.estimate && <span className="ml-1 text-xs text-base-content/50">est.</span>}
    </span>
  );
};

type Row = {
  key: string;
  position: React.ReactNode;
  status: React.ReactNode;
  collateral?: string;
  notional?: React.ReactNode;
  pnl: Pnl;
  format: (abs: bigint) => string;
};

type Total = { key: string; label: string; collateral?: string; pnl: Pnl; format: (abs: bigint) => string };

const PositionsTable = ({ rows, totals }: { rows: Row[]; totals: Total[] }) => (
  <div className="overflow-x-auto">
    <table className="table table-sm w-full">
      <thead>
        <tr>
          <th>Position</th>
          <th>Status</th>
          <th className="text-right">Collateral</th>
          <th className="text-right">Notional</th>
          <th className="text-right">P&amp;L</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(row => (
          <tr key={row.key}>
            <td className="whitespace-nowrap">{row.position}</td>
            <td>{row.status}</td>
            <td className="text-right whitespace-nowrap tabular-nums">{row.collateral ?? "--"}</td>
            <td className="text-right whitespace-nowrap tabular-nums">{row.notional ?? "--"}</td>
            <td className="text-right whitespace-nowrap tabular-nums">
              <Signed pnl={row.pnl} format={row.format} />
            </td>
          </tr>
        ))}
        {totals.map(total => (
          <tr key={total.key} className="font-semibold border-t border-base-300">
            <td colSpan={2}>{total.label}</td>
            <td className="text-right whitespace-nowrap tabular-nums">{total.collateral ?? ""}</td>
            <td />
            <td className="text-right whitespace-nowrap tabular-nums">
              <Signed pnl={total.pnl} format={total.format} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

const Section = ({
  title,
  isLoading,
  error,
  empty,
  children,
}: {
  title: string;
  isLoading: boolean;
  error: boolean;
  empty: boolean;
  children: React.ReactNode;
}) => (
  <section>
    <h3 className="font-mono uppercase tracking-wider text-sm mb-2">{title}</h3>
    {isLoading ? (
      <span className="loading loading-dots loading-sm" />
    ) : error ? (
      <span className="text-sm text-base-content/60">Couldn&apos;t load positions.</span>
    ) : empty ? (
      <span className="text-sm text-base-content/60">No positions.</span>
    ) : (
      children
    )}
  </section>
);

/**
 * The wallet's order book positions: one row per series it traded in that hasn't settled, with the account's
 * collateral on the book, its net position (Up pays fixed) at today's index and the summed P&L of its fills;
 * settled series add up to one realized line.
 */
const OrderBookPositions = ({ wallet, chainId, books }: { wallet: string; chainId: number; books: Books }) => {
  const bookAddresses = useMemo(() => books.map(b => b.book), [books]);
  // Every fill, not the latest few: the net position and P&L sum the whole history of each series.
  const { fills, series, isLoading, error } = useAllOrderBookFills(wallet, bookAddresses);
  const markFill = useFillMarks(chainId, books, fills, series);

  const positions = useMemo(() => {
    const bySeries = new Map<
      string,
      { book: string; expiry: number; status: FillStatus; units: bigint; pnls: Pnl[]; count: number }
    >();
    for (const fill of fills ?? []) {
      const maker = fill.maker === wallet;
      const mark = markFill(fill, maker);
      const id = fillSeriesId(fill);
      const p = bySeries.get(id) ?? {
        book: fill.book,
        expiry: fill.expiry,
        status: mark.status,
        units: 0n,
        pnls: [],
        count: 0,
      };
      // Net index units, not notionals: fills at different indices hold different units for the same notional.
      p.units += mark.side === Side.PAY_FIXED ? BigInt(fill.indexUnits) : -BigInt(fill.indexUnits);
      p.pnls.push({ value: mark.pnl, estimate: mark.estimate });
      p.count++;
      bySeries.set(id, p);
    }
    return [...bySeries.entries()]
      .map(([id, p]) => ({ id, ...p, pnl: sumPnl(p.pnls) }))
      .sort((a, b) => b.expiry - a.expiry);
  }, [fills, markFill, wallet]);

  const open = useMemo(() => positions.filter(p => p.status !== "Settled"), [positions]);
  const settled = useMemo(() => positions.filter(p => p.status === "Settled"), [positions]);
  const notionalOf = usePositionNotional(chainId, books, open.length > 0);

  const { data: accounts } = useReadContracts({
    allowFailure: true,
    contracts: open.map(
      p =>
        ({
          address: p.book,
          abi: RATE_ORDER_BOOK_ABI,
          functionName: "getAccount",
          args: [BigInt(p.expiry), wallet],
          chainId,
        }) as const,
    ),
    query: { enabled: open.length > 0 },
  });
  const collateralOf = (i: number) => (accounts?.[i]?.result as Account | undefined)?.collateral;

  const rows: Row[] = open.map((p, i) => {
    const collateral = collateralOf(i);
    const notional = notionalOf(p.book, p.units);
    const title = books.find(b => b.book === p.book)?.profile.title ?? truncateHex(p.book);
    return {
      key: p.id,
      position: (
        <div className="flex flex-col">
          <span className="font-medium">{title}</span>
          <span className="text-xs text-base-content/50">
            Series ends {new Date(p.expiry * 1000).toLocaleString()} · {p.count} fill{p.count === 1 ? "" : "s"}
          </span>
        </div>
      ),
      status: <Status status={p.status} />,
      collateral: collateral === undefined ? undefined : formatUsdcAmount(collateral),
      notional:
        notional === undefined ? undefined : notional === 0n ? (
          "Flat"
        ) : (
          <span>
            <SideLabel side={p.units > 0n ? Side.PAY_FIXED : Side.RECEIVE_FIXED} /> {formatUsdcAmount(notional)}
          </span>
        ),
      pnl: p.pnl,
      format: formatUsdcAmount,
    };
  });

  const openCollateral = open.every((_, i) => collateralOf(i) !== undefined)
    ? open.reduce((acc, _, i) => acc + collateralOf(i)!, 0n)
    : undefined;
  const totals: Total[] = [
    ...(open.length > 0
      ? [
          {
            key: "open",
            label: "Open total",
            collateral: openCollateral === undefined ? undefined : formatUsdcAmount(openCollateral),
            pnl: sumPnl(open.map(p => p.pnl)),
            format: formatUsdcAmount,
          },
        ]
      : []),
    ...(settled.length > 0
      ? [
          {
            key: "realized",
            label: `Realized (${settled.length} settled series)`,
            pnl: sumPnl(settled.map(p => p.pnl)),
            format: formatUsdcAmount,
          },
        ]
      : []),
  ];

  return (
    <Section title="Order book" isLoading={isLoading} error={!!error} empty={positions.length === 0}>
      <PositionsTable rows={rows} totals={totals} />
    </Section>
  );
};

/** Buyer P&L once closed: what came back less everything paid in. `undefined` while it can't be told. */
const realizedSwapPnl = (swap: SwapEntity): bigint | undefined => {
  if (swap.buyerCollateralReleased === null) return undefined;
  const released = BigInt(swap.buyerCollateralReleased);
  // Nothing back on a close the buyer didn't lose to liquidation means the payout went to escrow after a
  // failed transfer; the indexed release never reflects the later claim.
  const buyerLiquidated = swap.status === "liquidated" && swap.netRecipient === 0;
  if (released === 0n && !buyerLiquidated) return undefined;
  return released - BigInt(swap.buyerCollateral) - BigInt(swap.protocolFee) - BigInt(swap.liquidationBounty);
};

/** The open swap's P&L if it closed at the current mark: the net it would settle less the protocol fee paid in. */
const openSwapPnl = (swap: SwapEntity, value: OpenValue | undefined): Pnl => {
  const net = signedNet(value);
  return { value: net === undefined ? undefined : net - BigInt(swap.protocolFee), estimate: true };
};

/**
 * The wallet's SwapCore positions on this chain: its open swaps (held directly or as wrapper NFTs) and LP positions, then the
 * realized result of its closed swaps and fully exited pools. Totals are per token.
 */
const SwapCorePositions = ({
  wallet,
  chainId,
  indexerChain,
}: {
  wallet: string;
  chainId: number;
  indexerChain: string;
}) => {
  const {
    data,
    isLoading: swapsLoading,
    error: swapsError,
  } = useSwaps({ chain: indexerChain, buyer: wallet, allPages: true });
  // While wrapped, a swap's `buyer` is the wrapper contract; the NFT holder is found through the wrapped positions.
  const {
    data: wrapped,
    isLoading: wrappedLoading,
    error: wrappedError,
  } = useWrappedSwaps({ chain: indexerChain, owner: wallet, includeRedeemed: true });
  const swaps = useMemo(() => {
    const direct = data?.items ?? [];
    const directIds = new Set(direct.map(s => s.swapId.toLowerCase()));
    return [...direct, ...(wrapped ?? []).filter(s => !directIds.has(s.swapId.toLowerCase()))];
  }, [data, wrapped]);
  const openValues = useOpenSwapValues(swaps, chainId);
  const { positions: lpPositions, isLoading: lpLoading, error: lpError } = useLpPositions(wallet);
  const { flows, isLoading: flowsLoading, error: flowsError } = useLpCapitalFlows(wallet, indexerChain);

  const tokens = useMemo(
    () => [
      ...new Set(
        [
          ...swaps.map(s => s.token),
          ...lpPositions.map(p => p.swapToken),
          ...Object.values(flows).map(f => f.token),
        ].flatMap(t => (t ? [t.toLowerCase()] : [])),
      ),
    ],
    [swaps, lpPositions, flows],
  );
  const formatAmount = useTokenAmountFormat(indexerChain, tokens);

  const openSwaps = swaps.filter(s => s.status === "open");
  const closedSwaps = swaps.filter(s => s.status !== "open");
  const heldLp = lpPositions.filter(p => p.shares > 0n);
  const heldIds = new Set(heldLp.map(p => p.marketId.toLowerCase()));
  const exitedLp = Object.entries(flows).filter(([id, f]) => !heldIds.has(id) && f.withdrawn > 0n);

  const swapRows = openSwaps.map(swap => {
    const token = swap.token;
    const value = openValues[swap.swapId];
    return {
      token,
      collateral: BigInt(swap.buyerCollateral),
      row: {
        key: swap.id,
        position: (
          <div className="flex flex-col">
            <span className="font-medium">
              {swap.rateType === 0 ? "Pay fixed" : "Receive fixed"} · {formatSwapTerm(swap.swapTerm)}
            </span>
            <span className="text-xs font-mono text-base-content/50">{truncateHex(swap.swapId)}</span>
          </div>
        ),
        status:
          value === "matured" ? (
            <span className="badge badge-ghost">Matured</span>
          ) : (
            <span className="badge badge-primary">Open</span>
          ),
        collateral: formatAmount(swap.buyerCollateral, token),
        notional: formatAmount(swap.notionalAmount, token),
        pnl: openSwapPnl(swap, value),
        format: (abs: bigint) => formatAmount(abs, token),
      } satisfies Row,
    };
  });

  const lpRows = heldLp.map(p => {
    const token = p.swapToken;
    const flow = flows[p.marketId.toLowerCase()];
    return {
      token,
      collateral: p.value,
      row: {
        key: `lp-${p.marketId}`,
        position: (
          <div className="flex flex-col">
            <span className="font-medium">LP · {p.description || truncateHex(p.marketId)}</span>
            <span className="text-xs text-base-content/50">Collateral is the withdrawable value</span>
          </div>
        ),
        status: <span className="badge badge-primary">Supplying</span>,
        collateral: formatAmount(p.value, token),
        pnl: { value: flow && !flowsError ? p.value + flow.withdrawn - flow.supplied : undefined, estimate: true },
        format: (abs: bigint) => formatAmount(abs, token),
      } satisfies Row,
    };
  });

  const open = [...swapRows, ...lpRows];
  const realized = [
    ...closedSwaps.map(s => ({ token: s.token, pnl: { value: realizedSwapPnl(s), estimate: false } })),
    ...exitedLp.map(([, f]) => ({ token: f.token, pnl: { value: f.withdrawn - f.supplied, estimate: false } })),
  ];

  const totals: Total[] = tokens.flatMap(token => {
    const format = (abs: bigint) => formatAmount(abs, token);
    const tokenOpen = open.filter(o => o.token?.toLowerCase() === token);
    const tokenRealized = realized.filter(r => r.token?.toLowerCase() === token);
    const out: Total[] = [];
    if (tokenOpen.length > 0)
      out.push({
        key: `open-${token}`,
        label: "Open total",
        collateral: formatAmount(
          tokenOpen.reduce((acc, o) => acc + o.collateral, 0n),
          token,
        ),
        pnl: sumPnl(tokenOpen.map(o => o.row.pnl)),
        format,
      });
    if (tokenRealized.length > 0) {
      const known = tokenRealized.filter(r => r.pnl.value !== undefined);
      const pending = tokenRealized.length - known.length;
      out.push({
        key: `realized-${token}`,
        label: `Realized (${known.length} closed${pending > 0 ? `, ${pending} pending` : ""})`,
        pnl: sumPnl(known.map(r => r.pnl)),
        format,
      });
    }
    return out;
  });

  return (
    <Section
      title="SwapCore"
      isLoading={swapsLoading || wrappedLoading || lpLoading || flowsLoading}
      error={!!swapsError || !!wrappedError || !!lpError}
      empty={open.length === 0 && realized.length === 0}
    >
      <PositionsTable rows={open.map(o => o.row)} totals={totals} />
    </Section>
  );
};

/** The filtered wallet's net positions, order book and SwapCore shown apart. */
export const WalletPositions = ({
  wallet,
  chainId,
  indexerChain,
  books,
}: {
  wallet: string;
  chainId: number;
  indexerChain: string;
  books: Books;
}) => (
  <div className="card bg-base-200 mb-4">
    <div className="card-body p-4 gap-6">
      <h2 className="card-title text-base font-mono uppercase tracking-wider">Wallet positions</h2>
      {books.length > 0 && <OrderBookPositions wallet={wallet} chainId={chainId} books={books} />}
      <SwapCorePositions wallet={wallet} chainId={chainId} indexerChain={indexerChain} />
    </div>
  </div>
);
