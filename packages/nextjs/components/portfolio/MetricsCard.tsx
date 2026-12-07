"use client";

import { type ReactNode, useMemo } from "react";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useFillMarks, usePositionNotional } from "~~/hooks/useFillMarks";
import { fillSeriesId, useAllOrderBookFills, useSwapsAcrossChains } from "~~/hooks/useIndexer";
import { orderBookNetwork, portfolioBookAddresses } from "~~/utils/orderBooks";
import { Side } from "~~/utils/rateOrderBook";
import { getAllNetworks, getTargetNetworks, indexerChainName } from "~~/utils/scaffold-eth";

const SECONDS_PER_YEAR = 365n * 86400n;

type UsdAggregate = { usd: number; partial: boolean };

/** A (possibly negative) USD total with sign-aware $ placement, tagged "(partial)" when a token couldn't be priced. */
export const formatUsdAggregate = ({ usd, partial }: UsdAggregate) => {
  const sign = usd < 0 ? "-" : "";
  const formatted = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Math.abs(usd));
  return `${sign}${formatted}${partial ? " (partial)" : ""}`;
};

const Metric = ({ label, value, note }: { label: string; value: ReactNode; note?: string }) => (
  <div>
    <div className="text-sm text-base-content/40 mb-1">{label}</div>
    <div className="metric-value text-3xl">{value}</div>
    {note && <div className="text-xs text-base-content/40 mt-1">{note}</div>}
  </div>
);

const Loading = () => <span className="loading loading-dots loading-md" />;

/**
 * Swap market totals across every network the app is built with, so none needs switching to: swaps opened (held
 * directly or as wrapper NFTs), tenor-weighted volume and open interest, each network's tokens priced by its own
 * indexer prices.
 */
const MarketsMetrics = ({ address }: { address?: string }) => {
  const chains = useMemo(() => getTargetNetworks().map(n => indexerChainName(n)), []);
  const { data, isLoading, error } = useSwapsAcrossChains(address, chains);

  const totals = useMemo(() => {
    const volume: UsdAggregate = { usd: 0, partial: false };
    const openInterest: UsdAggregate = { usd: 0, partial: false };
    let opened = 0;
    for (const { swaps, priceByToken, decimalsByToken } of data ?? []) {
      for (const swap of swaps) {
        opened++;
        const token = swap.token?.toLowerCase();
        const price = token ? priceByToken.get(token) : undefined;
        const decimals = token ? decimalsByToken.get(token) : undefined;
        const toUsd = (raw: bigint) => (Number(raw) / 10 ** decimals!) * price!;
        const priced = price !== undefined && decimals !== undefined && decimals > 0;
        const notional = BigInt(swap.notionalAmount || 0);
        if (priced) volume.usd += toUsd((notional * BigInt(swap.swapTerm || 0)) / SECONDS_PER_YEAR);
        else volume.partial = true;
        if (swap.status === "open") {
          if (priced) openInterest.usd += toUsd(notional);
          else openInterest.partial = true;
        }
      }
    }
    return { opened, volume, openInterest };
  }, [data]);

  if (error) return <div className="text-sm text-base-content/60">Metrics couldn&apos;t be loaded.</div>;
  return (
    <div className="space-y-6">
      <Metric label="Total Swaps Opened" value={isLoading ? <Loading /> : totals.opened.toLocaleString()} />
      <Metric
        label="Total Volume (USD)"
        value={isLoading ? <Loading /> : formatUsdAggregate(totals.volume)}
        note="Tenor-weighted notional (notional × term / 365d)"
      />
      <Metric
        label="Total Open Interest (USD)"
        value={isLoading ? <Loading /> : formatUsdAggregate(totals.openInterest)}
        note="Notional of currently-open swaps"
      />
    </div>
  );
};

/**
 * Order book totals on the build's books (on the order book's network, orderBookNetwork, whatever network the app
 * shows): trades as maker or taker, notional traded, open interest as the net position left in each series that
 * hasn't settled, valued at today's index, and P&L as the sum of the trades' own (useFillMarks).
 */
const OrderBookMetrics = ({ address }: { address?: string }) => {
  const { targetNetwork } = useTargetNetwork();
  const chainId = orderBookNetwork(targetNetwork, getTargetNetworks(), getAllNetworks()).id;
  const books = useMemo(() => portfolioBookAddresses(chainId), [chainId]);
  const bookAddresses = useMemo(() => books.map(b => b.book), [books]);
  const { fills, series, isLoading, error } = useAllOrderBookFills(address, bookAddresses);
  const unsettled = !!fills?.some(f => !series?.get(fillSeriesId(f))?.finalizedAt);
  const notionalOf = usePositionNotional(chainId, books, unsettled);
  const markFill = useFillMarks(chainId, books, fills, series);

  const totals = useMemo(() => {
    const owner = address?.toLowerCase();
    let volume = 0n;
    // A trade with no P&L yet (a live funding series, or an index still loading) leaves the total partial.
    let pnl = 0n;
    let pnlPartial = false;
    let pnlEstimate = false;
    // Net index units per unsettled series: fills at different indices can't be netted by their notionals.
    const netBySeries = new Map<string, { book: string; units: bigint }>();
    for (const fill of fills ?? []) {
      volume += BigInt(fill.notional);
      const mark = markFill(fill, fill.maker === owner);
      if (mark.pnl === undefined) pnlPartial = true;
      else pnl += mark.pnl;
      if (mark.estimate) pnlEstimate = true;
      const id = fillSeriesId(fill);
      if (series?.get(id)?.finalizedAt) continue;
      const side = fill.maker === owner ? fill.makerSide : 1 - fill.makerSide;
      const units = BigInt(fill.indexUnits);
      const net = netBySeries.get(id) ?? { book: fill.book, units: 0n };
      net.units += side === Side.PAY_FIXED ? units : -units;
      netBySeries.set(id, net);
    }
    let openInterest = 0n;
    let partial = false;
    for (const { book, units } of netBySeries.values()) {
      if (units === 0n) continue;
      const notional = notionalOf(book, units);
      if (notional === undefined) partial = true;
      else openInterest += notional;
    }
    // Book amounts are USDC (6 decimals), counted at $1.
    const usd = (amount: bigint, partial = false): UsdAggregate => ({ usd: Number(amount) / 1e6, partial });
    return {
      trades: fills?.length ?? 0,
      volume: usd(volume),
      openInterest: usd(openInterest, partial),
      pnl: usd(pnl, pnlPartial),
      pnlEstimate,
    };
  }, [fills, series, address, notionalOf, markFill]);

  if (error) return <div className="text-sm text-base-content/60">Metrics couldn&apos;t be loaded.</div>;
  return (
    <div className="space-y-6">
      <Metric label="Total Trades" value={isLoading ? <Loading /> : totals.trades.toLocaleString()} />
      <Metric
        label="Total Volume (USD)"
        value={isLoading ? <Loading /> : formatUsdAggregate(totals.volume)}
        note="Notional traded, as maker or taker"
      />
      <Metric
        label="Total Open Interest (USD)"
        value={isLoading ? <Loading /> : formatUsdAggregate(totals.openInterest)}
        note="Net position in series that haven't settled, at today's index"
      />
      <Metric
        label="Total P&L (USD)"
        value={
          isLoading ? (
            <Loading />
          ) : (
            <span className={totals.pnl.usd > 0 ? "text-success" : ""}>
              {totals.pnl.usd > 0 ? "+" : ""}
              {formatUsdAggregate(totals.pnl)}
            </span>
          )
        }
        note={
          totals.pnlEstimate
            ? "After fees and rebates; series that haven't settled are estimated at the book's mid"
            : "After fees and rebates"
        }
      />
    </div>
  );
};

/** The portfolio's Metrics card: the swap markets' on the Trade tab, the order book's on the Predict tab. */
export const MetricsCard = ({ address, orderBook = false }: { address?: string; orderBook?: boolean }) => (
  <div className="card">
    <div className="card-body">
      <h2 className="widget-title mb-4">Metrics</h2>
      {orderBook ? <OrderBookMetrics address={address} /> : <MarketsMetrics address={address} />}
    </div>
  </div>
);
