"use client";

import { Suspense, useEffect, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { AccountCard } from "./_components/AccountCard";
import { BetaSticker } from "./_components/BetaSticker";
import { MarketTabs } from "./_components/MarketTabs";
import { MostTradedCard } from "./_components/MostTradedCard";
import { OpenOrdersCard } from "./_components/OpenOrdersCard";
import { OpenSeries } from "./_components/OpenSeries";
import { OrderBookCard } from "./_components/OrderBookCard";
import { PositionCard } from "./_components/PositionCard";
import { RateChartCard } from "./_components/RateChartCard";
import { RetiredBook } from "./_components/RetiredBook";
import { SeriesStats } from "./_components/SeriesStats";
import { SettlementCard } from "./_components/SettlementCard";
import { DEFAULT_SLIPPAGE_BP, type OrderType, TradeTicket, closingOrder } from "./_components/TradeTicket";
import { ValueProps } from "./_components/ValueProps";
import { isScheduled, useOrderBook } from "./_components/useOrderBook";
import type { NextPage } from "next";
import { hardhat } from "viem/chains";
import { EmptyState } from "~~/components/ui/EmptyState";
import { LoadingState } from "~~/components/ui/LoadingState";
import { SectionHeader } from "~~/components/ui/SectionHeader";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useMarketPick, useMarketViewed } from "~~/utils/analytics";
import {
  type BookProfile,
  ORDER_BOOKS,
  ORDER_BOOK_SUBTITLE,
  bookFlag,
  marketQuery,
  orderBookNetwork,
  resolveBook,
} from "~~/utils/orderBooks";
import { Side, marketLimitTick } from "~~/utils/rateOrderBook";
import { type ChainWithAttributes, getAllNetworks, getTargetNetworks } from "~~/utils/scaffold-eth";

const OrderBookPage: NextPage = () => (
  <Suspense fallback={<LoadingState />}>
    <OrderBookContent />
  </Suspense>
);

const OrderBookContent = () => {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const { targetNetwork } = useTargetNetwork();
  // The books' network, not necessarily the wallet's: a wallet elsewhere still sees them, and its
  // first action asks it to switch. Base whether or not this deployment enables it for the rest of the app.
  const network = orderBookNetwork(targetNetwork, getTargetNetworks(), getAllNetworks());
  const chainId = network.id;
  const { profile, address: book, usdc } = resolveBook(chainId, params.get("market"), params.get("book"));
  const pickBook = useMarketPick();
  // Switching markets stays on the open book's collateral (real USDC or kUSD).
  const pickMarket = (id: string) => {
    pickBook(ORDER_BOOKS.find(b => b.id === id)?.title);
    router.replace(`${pathname}${marketQuery(chainId, id, usdc)}`, { scroll: false });
  };
  const isLocalFork = chainId === hardhat.id;

  // The header and markets table sit outside the keyed book view, so switching books keeps the table's figures.
  return (
    <div className={`container mx-auto px-4 py-12 ${book && !profile.retired ? "max-w-[96rem]" : "max-w-6xl"}`}>
      <SectionHeader
        title="Rate Order Book"
        subtitle={ORDER_BOOK_SUBTITLE}
        subtitleClassName="lg:max-w-none! lg:text-[17px]!"
      >
        <div className="mt-3 flex flex-wrap justify-center gap-2">
          <span className="badge badge-outline">{profile.badge}</span>
          {profile.retired && <span className="badge badge-ghost">Retired</span>}
          {isLocalFork && <span className="badge badge-primary badge-outline">Local fork</span>}
        </div>
      </SectionHeader>
      <ValueProps />
      <MarketTabs current={profile} currentAddress={book} usdc={usdc} chainId={chainId} onPick={pickMarket} />
      {/* Keyed so switching books starts the ticket afresh. */}
      <BookView key={`${profile.id}-${book}`} profile={profile} book={book} usdc={usdc} network={network} />
    </div>
  );
};

const BookView = ({
  profile,
  book,
  usdc,
  network,
}: {
  profile: BookProfile;
  book: string | undefined;
  /** The open book's collateral: real USDC, or the kUSD test token. */
  usdc: boolean;
  network: ChainWithAttributes;
}) => {
  const chainId = network.id;
  const isLocalFork = chainId === hardhat.id;
  const data = useOrderBook(profile, book, chainId);
  const { math } = data;
  useMarketViewed(book ? profile.title : undefined);

  const [side, setSide] = useState<Side>(Side.PAY_FIXED);
  const [rate, setRate] = useState("");
  const [orderType, setOrderType] = useState<OrderType>("market");
  const [slippage, setSlippage] = useState(String(DEFAULT_SLIPPAGE_BP));
  const tickToPct = (tick: number) => (math ? (Number(math.tickRate(tick)) / 1e16).toFixed(3) : "");
  const bestFor = (s: Side) => (s === Side.PAY_FIXED ? data.asks[0] : data.bids[0]);

  // Start the ticket at the best price on the side being traded, once the book has loaded.
  const best = bestFor(side);
  useEffect(() => {
    if (rate === "" && best && math) setRate(tickToPct(best.tick));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [best?.tick, math]);

  const changeSide = (s: Side) => {
    setSide(s);
    const level = bestFor(s);
    setRate(level ? tickToPct(level.tick) : "");
  };
  // "See my trades" on the position card: each click a new request to the book card.
  const [myTradesRequest, setMyTradesRequest] = useState(0);
  // A notional for the ticket from the position card; `key` makes each request a new one.
  const [ticketPreset, setTicketPreset] = useState<{ key: number; notional: bigint }>();
  // A price clicked in the book becomes a limit order at that rate.
  const pick = (s: Side, tick: number) => {
    setSide(s);
    setRate(tickToPct(tick));
    setOrderType("limit");
  };
  const closePosition = () => {
    const close = closingOrder(data);
    if (!close) return;
    setSide(close.side);
    setOrderType("market");
    setSlippage(close.slippage);
    setTicketPreset(prev => ({ notional: close.notional, key: (prev?.key ?? 0) + 1 }));
  };
  // The rate the chart marks: a market order's limit (best price plus slippage), or the limit rate typed.
  const marketTick =
    data.tickSize && data.maxTick !== undefined
      ? marketLimitTick(
          side,
          side === Side.PAY_FIXED ? data.fillableAsks : data.fillableBids,
          Number(slippage || "0"),
          data.tickSize,
          data.maxTick,
        )
      : undefined;
  const chartRate =
    orderType === "market"
      ? marketTick !== undefined
        ? Number(tickToPct(marketTick))
        : undefined
      : rate !== "" && Number.isFinite(Number(rate))
        ? Number(rate)
        : undefined;

  if (!book) {
    return (
      <EmptyState
        title={`No ${profile.title} order book on ${network.name}`}
        subtitle={
          isLocalFork
            ? `Deploy it (npx hardhat deploy --network localhost --deploy-scripts deploy/rateorderbook), then run the local setup script${profile.cli === "aave" ? "" : ` with ORDER_BOOK=${profile.cli}`} and open the link it prints.`
            : "This order book isn't live on a network this app supports yet."
        }
      />
    );
  }

  // Which series is current comes from the book's schedule, read once.
  if (!isScheduled(data))
    return data.scheduleFailed ? (
      <EmptyState title="This order book couldn't be loaded" subtitle="Try again shortly." />
    ) : (
      <LoadingState />
    );

  if (profile.retired) return <RetiredBook data={data} usdc={usdc} isLocalFork={isLocalFork} />;

  const seriesOpen = !!data.series && data.series.openedAt !== 0n;

  return (
    <>
      {isLocalFork && (
        <div className="alert mb-6 text-sm">
          <span>
            Time only moves on a local fork when you move it:{" "}
            <code className="font-mono">npx hardhat orderbook-warp --hours 6 --network localhost</code>, then{" "}
            <code className="font-mono">orderbook-settle{bookFlag(profile)}</code> when the series ends.
            {profile.kind === "funding" && (
              <>
                {" "}
                The mock feed reports every hour by itself;{" "}
                <code className="font-mono">orderbook-funding-rate --rate 20</code> changes its rate.
              </>
            )}
          </span>
        </div>
      )}

      {!seriesOpen ? (
        <>
          {/* The beta sticker overhangs the market's header card, so it sits on this wrapper, which doesn't clip. */}
          <div className="relative mb-6">
            <BetaSticker />
            <SeriesStats data={data} />
          </div>
          {/* Your position (and its claims) and the ended series stay reachable while the next one waits to open. */}
          <div className="mb-6 grid grid-cols-1 gap-6 empty:hidden lg:grid-cols-2">
            <PositionCard data={data} onClose={closePosition} />
            <SettlementCard data={data} isLocalFork={isLocalFork} rollTo={undefined} />
          </div>
          {/* A testnet book has no keeper, so anyone opens it. A connected wallet otherwise reads it on its
              position card; a fork also needs the setup hint. */}
          {network.testnet && !isLocalFork ? (
            <EmptyState title="This series is not open yet" subtitle="Anyone can open it on this testnet.">
              <OpenSeries data={data} />
            </EmptyState>
          ) : (
            (!data.connected || isLocalFork) && (
              <EmptyState
                title="This series is not open yet"
                subtitle={
                  isLocalFork
                    ? "Run the local setup script, or call openSeries for the next expiry."
                    : "It opens shortly after the previous series ends."
                }
              />
            )
          )}
        </>
      ) : (
        // Laid out like Hyperliquid's trade page: the series header over the chart and book, then chart,
        // book and ticket left to right from xl, with most traded, claims and open orders under the chart and
        // book; your position heads the ticket column, level with the header. At lg the chart sits above the
        // book. Below lg every wrapper dissolves (contents) so phones stack header, position and ticket
        // before the book. Cards with nothing to show render empty and collapse.
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_24rem]">
          <div className="max-lg:contents min-w-0 lg:space-y-6">
            <div className="relative max-lg:order-first">
              <BetaSticker />
              <SeriesStats data={data} />
            </div>
            <div className="max-lg:contents grid gap-6 xl:grid-cols-[minmax(0,1fr)_20rem]">
              <div className="max-lg:order-5 min-w-0">
                <RateChartCard data={data} selectedRate={chartRate} />
              </div>
              <div className="max-lg:order-4">
                <OrderBookCard
                  asks={data.asks}
                  bids={data.bids}
                  askLiquidity={data.askLiquidity}
                  bidLiquidity={data.bidLiquidity}
                  tickRate={math?.tickRate}
                  currentRate={data.currentRate}
                  profile={profile}
                  onPick={pick}
                  fills={data.fills}
                  chainId={chainId}
                  showMyTrades={myTradesRequest}
                />
              </div>
            </div>
            <div className="max-lg:order-6">
              <MostTradedCard
                traded={data.traded}
                tickRate={math?.tickRate}
                onPickRate={tick => setRate(tickToPct(tick))}
              />
            </div>
            {/* Ended series with something to claim. */}
            <div className="max-lg:order-7 empty:hidden">
              <SettlementCard data={data} isLocalFork={isLocalFork} rollTo={data.expiry} />
            </div>
            <div className="max-lg:order-8 empty:hidden">
              <OpenOrdersCard data={data} />
            </div>
          </div>
          <div className="max-lg:contents lg:space-y-6">
            <div className="max-lg:order-1 empty:hidden">
              <PositionCard data={data} onClose={closePosition} onShowTrades={() => setMyTradesRequest(n => n + 1)} />
            </div>
            <div className="max-lg:order-3">
              <TradeTicket
                data={data}
                side={side}
                onSideChange={changeSide}
                rate={rate}
                onRateChange={setRate}
                orderType={orderType}
                onOrderTypeChange={setOrderType}
                slippage={slippage}
                onSlippageChange={setSlippage}
                preset={ticketPreset}
              />
            </div>
            <div className="max-lg:order-9">
              <AccountCard data={data} usdc={usdc} />
            </div>
          </div>
        </div>
      )}
    </>
  );
};

export default OrderBookPage;
