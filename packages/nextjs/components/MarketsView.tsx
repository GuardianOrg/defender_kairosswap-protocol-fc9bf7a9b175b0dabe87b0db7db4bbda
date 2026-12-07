"use client";

import React, { ReactNode, Suspense, useCallback, useMemo } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { ChevronRightIcon, LockClosedIcon } from "@heroicons/react/24/outline";
import EarnMarketsTable from "~~/components/EarnMarketsTable";
import FixedRateLoansBanner from "~~/components/FixedRateLoansBanner";
import Hero from "~~/components/Hero";
import MarketNetworkFilter from "~~/components/MarketNetworkFilter";
import MarketsTable from "~~/components/MarketsTable";
import NetworkBanner from "~~/components/NetworkBanner";
import { NetworkInfo } from "~~/components/NetworkInfo";
import ProdOnlyToggle from "~~/components/ProdOnlyToggle";
import { EmptyState } from "~~/components/ui/EmptyState";
import { SectionHeader } from "~~/components/ui/SectionHeader";
import { CardListSkeleton, TableSkeleton } from "~~/components/ui/Skeletons";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useChainUrlSync } from "~~/hooks/useChainUrl";
import {
  MARKET_FILTER_QUERY_KEYS,
  type RateDirection,
  termParamValue,
  useMarketListFilters,
} from "~~/hooks/useMarketListFilters";
import { useMarketProtocols } from "~~/hooks/useMarketProtocols";
import { useSwapTokenSymbolsState } from "~~/hooks/useSwapTokenSymbols";
import { termValue, tokenValue, track } from "~~/utils/analytics";
import type { MarketProtocol } from "~~/utils/marketProtocol";
import { getSupplyPausedMarketIds } from "~~/utils/marketSupplyPause";
import { useMarketWhitelist } from "~~/utils/marketWhitelist";
import { type MarketData, formatSwapTerm, useAllMarketsView } from "~~/utils/swapMarkets";

// Rate direction (Buy-view perspective: long = profits when rates rise) comes from useMarketListFilters.

// Time filter options - dynamic based on available swap terms
type TimeFilter = "all" | string; // string will be the swap term in seconds

// Token filter options - dynamic based on tokens used in markets
type TokenFilter = "all" | string; // lowercased token address

type View = "buy" | "earn";

export type MarketsViewProps = {
  /**
   * Pins the protocol filter (e.g. the /morpho landing page): the Market dropdown is hidden and
   * `?market=` is neither read nor written.
   */
  lockedProtocol?: MarketProtocol;
  /** Replaces the hero and fixed-rate-loans splash above the list (desktop and mobile). */
  intro?: ReactNode;
  /** ?chain= token applied when the URL has none (see useChainUrlSync). */
  defaultChain?: string;
};

const MarketsInner = ({ lockedProtocol, intro, defaultChain }: MarketsViewProps) => {
  const searchParams = useSearchParams();
  const pathname = usePathname();
  // Path-based view switching: /markets → buy, /earn → earn. Same component
  // mounts at both routes (see app/earn/page.tsx). The legacy `?view=earn`
  // query param is still respected as a fallback so any old shared links
  // continue to resolve to the Earn tab.
  const view: View = pathname === "/earn" || searchParams.get("view") === "earn" ? "earn" : "buy";

  // Both routes get a hero: Buy shows the trading pitch + Hot Markets rail,
  // Earn shows the LP pitch + Top Yields rail (see Hero's `variant` prop).

  // Every filter lives in the URL (see useMarketListFilters), so any filtered view is a deep link,
  // e.g. /markets?chain=ethereum&market=morpho.
  const filters = useMarketListFilters();
  const rateDirection = filters.side;
  const timeFilter: TimeFilter = filters.termSeconds !== null ? String(filters.termSeconds) : "all";
  const protocolFilter = lockedProtocol?.key ?? filters.protocol ?? "all";
  const { targetNetwork } = useTargetNetwork();
  // Bind ?chain= to the active network: a deep link loads that chain's markets,
  // and picks made in MarketNetworkFilter are written back into the URL.
  useChainUrlSync({ defaultChain });

  // Fetch markets and ids in one call via Views
  const {
    marketsData: rawMarkets,
    marketIds: rawMarketIds,
    isLoading,
    error: marketsError,
  } = useAllMarketsView(0, 100, true);

  // Restrict the list and Earn pages to markets in the allowlist. Off-list
  // markets remain reachable by direct deep link (see /market/[marketId]);
  // they're hidden from discovery surfaces only. Enforced on prod builds and
  // whenever the dev "Prod Only" toggle is on (see utils/marketWhitelist).
  // The Earn view additionally drops supply-paused markets (utils/marketSupplyPause)
  // here, upstream of the hero rails and term filter, so they never appear as
  // an option to supply into. They still list on Buy.
  const { isWhitelisted, enforced: whitelistActive } = useMarketWhitelist();
  const supplyPausedIds = getSupplyPausedMarketIds(targetNetwork.id);
  const hideSupplyPaused = view === "earn" && supplyPausedIds.size > 0;
  const { markets, allMarketIds } = useMemo(() => {
    if (!rawMarkets || !rawMarketIds) return { markets: rawMarkets, allMarketIds: rawMarketIds };
    if (!whitelistActive && !hideSupplyPaused) return { markets: rawMarkets, allMarketIds: rawMarketIds };
    const keptMarkets: typeof rawMarkets = [];
    const keptIds: typeof rawMarketIds = [];
    // Iterate IDs as the source of truth so a partial markets array (e.g.
    // during initial hydration) does not mask whitelisted entries from the
    // empty-state check below.
    rawMarketIds.forEach((id, i) => {
      if (!id || !isWhitelisted(id)) return;
      if (hideSupplyPaused && supplyPausedIds.has(id.toLowerCase())) return;
      const m = rawMarkets[i];
      if (!m) return;
      keptIds.push(id);
      keptMarkets.push(m);
    });
    return { markets: keptMarkets, allMarketIds: keptIds };
  }, [rawMarkets, rawMarketIds, isWhitelisted, whitelistActive, hideSupplyPaused, supplyPausedIds]);

  // Analyze unique swap terms from markets
  const uniqueSwapTerms = useMemo(() => {
    if (!markets) return [];

    const terms = new Set<number>();
    markets.forEach(market => {
      const swapTermSeconds = Number(market.swapTerm);
      if (swapTermSeconds > 0) {
        terms.add(swapTermSeconds);
      }
    });

    // Sort terms from shortest to longest
    return Array.from(terms).sort((a, b) => a - b);
  }, [markets]);

  // Group markets by swap term and count them
  const marketsByTerm = useMemo(() => {
    if (!markets) return {};

    const grouped: Record<number, number> = {};
    markets.forEach(market => {
      const swapTermSeconds = Number(market.swapTerm);
      if (swapTermSeconds > 0) {
        grouped[swapTermSeconds] = (grouped[swapTermSeconds] || 0) + 1;
      }
    });

    return grouped;
  }, [markets]);

  // Unique swap-token addresses across markets (lowercased)
  const uniqueSwapTokens = useMemo(() => {
    if (!markets) return [];
    const set = new Set<string>();
    markets.forEach(m => {
      if (m.swapToken && m.swapToken !== "0x0000000000000000000000000000000000000000") {
        set.add(m.swapToken.toLowerCase());
      }
    });
    return Array.from(set);
  }, [markets]);

  const { symbols: swapTokenSymbols, settled: symbolsSettled } = useSwapTokenSymbolsState(uniqueSwapTokens);

  // ?token= holds a lowercased symbol (or an address). Resolve it to the address the filter compares
  // on. An unmatched symbol stays as the filter value, so it matches nothing and the "No Markets
  // Match" state offers to clear it; while symbol reads are still in flight the list shows its
  // loading state instead of an unfiltered or empty list (tokenPending).
  const { tokenFilter, tokenPending } = useMemo((): { tokenFilter: TokenFilter; tokenPending: boolean } => {
    const raw = filters.token;
    if (!raw) return { tokenFilter: "all", tokenPending: false };
    if (raw.startsWith("0x")) return { tokenFilter: raw, tokenPending: false };
    const hit = uniqueSwapTokens.find(addr => swapTokenSymbols[addr]?.toLowerCase() === raw);
    return { tokenFilter: hit ?? raw, tokenPending: !hit && !symbolsSettled };
  }, [filters.token, uniqueSwapTokens, swapTokenSymbols, symbolsSettled]);

  // Protocol of each market — first word of its reference oracle's description (Aave, Morpho, …).
  const { protocolOf, protocols, isLoading: protocolsLoading } = useMarketProtocols(markets, targetNetwork.id);
  const marketsByProtocol = useMemo(() => {
    const counts: Record<string, number> = {};
    markets?.forEach(m => {
      const key = protocolOf(m)?.key;
      if (key) counts[key] = (counts[key] || 0) + 1;
    });
    return counts;
  }, [markets, protocolOf]);
  // A protocol-filtered list waits for the descriptions instead of flashing "no match".
  const protocolPending = protocolFilter !== "all" && protocolsLoading;
  const passesProtocol = useCallback(
    (market: MarketData) => protocolFilter === "all" || protocolOf(market)?.key === protocolFilter,
    [protocolFilter, protocolOf],
  );

  // `Filter Used` is sent from the user's own picks below, never for defaults; the product_line context
  // (markets or earn) says which list it was. Values are short labels: the token filter's option value
  // is the token address, so it sends the ticker instead.
  const changeTimeFilter = (value: TimeFilter) => {
    filters.setParam(MARKET_FILTER_QUERY_KEYS.term, value === "all" ? null : termParamValue(Number(value)));
    track("Filter Used", { filter: "term", value: value === "all" ? "all" : termValue(value) });
  };
  const changeTokenFilter = (value: TokenFilter) => {
    // Prefer the ticker in the URL (?token=usdc); fall back to the address when the symbol is
    // unknown or shared by two tokens on this chain.
    const symbol = value === "all" ? undefined : swapTokenSymbols[value]?.toLowerCase();
    const symbolIsUnique =
      !!symbol && uniqueSwapTokens.filter(a => swapTokenSymbols[a]?.toLowerCase() === symbol).length === 1;
    filters.setParam(MARKET_FILTER_QUERY_KEYS.token, value === "all" ? null : symbolIsUnique ? symbol! : value);
    track("Filter Used", { filter: "token", value: value === "all" ? "all" : tokenValue(swapTokenSymbols[value]) });
  };
  const changeRateDirection = (value: RateDirection) => {
    filters.setParam(MARKET_FILTER_QUERY_KEYS.side, value === "all" ? null : value);
    track("Filter Used", { filter: "direction", value });
  };
  const changeProtocolFilter = (value: string) => {
    filters.setParam(MARKET_FILTER_QUERY_KEYS.protocol, value === "all" ? null : value);
    track("Filter Used", { filter: "market", value });
  };

  // Map (rateDirection, view) → which side of each pair to render.
  // Buy: buyer in BUY_FIXED (rateType 0) is long; buyer in BUY_FLOATING (rateType 1) is short.
  // Earn: LP is the counterparty, so it inverts — Variable pool LP is long, Fixed pool LP is short.
  type ShowSide = "all" | "fixed" | "variable";
  const showSide: ShowSide = useMemo(() => {
    if (rateDirection === "all") return "all";
    if (view === "buy") return rateDirection === "long" ? "fixed" : "variable";
    // Earn view: invert
    return rateDirection === "long" ? "variable" : "fixed";
  }, [rateDirection, view]);

  // Filter markets by protocol, term and token in one pass, keeping ids aligned with markets.
  // Rate direction is NOT filtered here — it's applied at the row level inside the table components,
  // so pairs (which need both sides) still build correctly. Protocol never splits a pair: both sides
  // share the reference oracle.
  const { filteredMarkets, filteredMarketIds } = useMemo(() => {
    if (!markets || !allMarketIds) return { filteredMarkets: markets, filteredMarketIds: allMarketIds };
    const keptMarkets: MarketData[] = [];
    const keptIds: string[] = [];
    allMarketIds.forEach((marketId, index) => {
      const market = markets[index];
      if (!marketId || !market) return;

      // Filter out markets where buying swaps is paused
      if (market.terminated) return;

      // Time filtering based on swapTerm (in seconds)
      if (timeFilter !== "all") {
        const swapTermSeconds = Number(market.swapTerm);
        const selectedTermSeconds = Number(timeFilter);
        // Allow some tolerance (±5% of the term length)
        const tolerance = Math.max(60, selectedTermSeconds * 0.05); // At least 1 minute tolerance
        if (swapTermSeconds < selectedTermSeconds - tolerance || swapTermSeconds > selectedTermSeconds + tolerance)
          return;
      }

      // Token filter — match by lowercased address
      if (tokenFilter !== "all" && market.swapToken?.toLowerCase() !== tokenFilter) return;

      if (!passesProtocol(market)) return;

      keptMarkets.push(market);
      keptIds.push(marketId);
    });
    return { filteredMarkets: keptMarkets, filteredMarketIds: keptIds };
  }, [markets, allMarketIds, timeFilter, tokenFilter, passesProtocol]);

  // The hero's Hot Markets rail and ticker follow the protocol filter only (not term/token/side).
  const { heroMarkets, heroMarketIds } = useMemo(() => {
    if (protocolFilter === "all" || !markets || !allMarketIds)
      return { heroMarkets: markets, heroMarketIds: allMarketIds };
    const keptMarkets: MarketData[] = [];
    const keptIds: string[] = [];
    allMarketIds.forEach((id, i) => {
      const m = markets[i];
      if (id && m && passesProtocol(m)) {
        keptMarkets.push(m);
        keptIds.push(id);
      }
    });
    return { heroMarkets: keptMarkets, heroMarketIds: keptIds };
  }, [markets, allMarketIds, protocolFilter, passesProtocol]);

  // Loading / error / empty states replace only the market list below the filter bar.
  // The bar (and the network switcher in it) must stay mounted in every state —
  // otherwise a chain whose markets fail to load leaves the user with no way to
  // switch back to a working network.
  const filteredOutByAllowlist = whitelistActive && !!rawMarketIds && rawMarketIds.length > 0;
  const listState: "loading" | "error" | "empty" | "ready" =
    isLoading || protocolPending || tokenPending
      ? "loading"
      : marketsError
        ? "error"
        : !allMarketIds || allMarketIds.length === 0
          ? "empty"
          : "ready";

  return (
    <>
      {/* `ready` lets the hero tell "still loading" from "nothing to show" (e.g. the
          allowlist leaves zero markets on this chain) instead of spinning forever. */}
      {/* Below lg these tab roots are list-first (large title → filters → list), so the marketing
          blocks — hero, network strip, fixed-rate splash — are desktop-only. The splash's one action
          (fixed-rate loans, out of the tab bar) keeps a one-line link there. */}
      {intro ?? (
        <div className="max-lg:hidden">
          <Hero markets={heroMarkets} marketIds={heroMarketIds} variant={view} ready={listState !== "loading"} />
        </div>
      )}
      <NetworkBanner />
      <div className="container mx-auto px-4 py-8 max-lg:pt-3">
        {view !== "earn" && !intro && (
          <>
            <div className="max-lg:hidden">
              <FixedRateLoansBanner />
            </div>
            <Link
              href="/borrow"
              className="mb-4 flex items-center gap-3 rounded-xl border border-primary/30 bg-base-200 px-4 py-3 text-sm transition-colors hover:border-primary/60 lg:hidden"
            >
              <LockClosedIcon className="size-5 shrink-0 text-primary" aria-hidden="true" />
              <span className="min-w-0 flex-1">
                <span className="font-semibold">Fixed Rate DeFi Loans.</span>{" "}
                <span className="text-base-content/70">Lock in a fixed rate on your variable-rate loan.</span>
              </span>
              <ChevronRightIcon className="size-4 shrink-0 text-base-content/50" aria-hidden="true" />
            </Link>
          </>
        )}
        {/* scroll-mt offsets the sticky filter bar (top-16 lg:top-0) for #markets anchor jumps */}
        <div className="mb-8 max-lg:mb-0 scroll-mt-32 lg:scroll-mt-16" id="markets">
          <SectionHeader
            title={lockedProtocol ? `${lockedProtocol.label} Markets` : "Markets"}
            mobileTitle={lockedProtocol ? `${lockedProtocol.label} Markets` : view === "earn" ? "Earn" : "Hedge"}
            subtitle={
              view === "earn"
                ? "Supply liquidity to markets to earn yield"
                : "Buy swaps to lock in fixed yield or a fixed-borrow rate"
            }
          >
            <NetworkBanner variant="pill" />
          </SectionHeader>
          <p className="max-lg:hidden text-center text-base-content/60 max-w-2xl mx-auto mb-6">
            {view === "earn"
              ? "Choose a market below to supply liquidity. You can withdraw at any time as long as the market has available liquidity."
              : "Choose a market below to buy a swap."}
          </p>
        </div>
        <div className="filter-bar lg:sticky lg:top-0 z-20 w-full flex max-md:flex-wrap items-center justify-between gap-3 mb-6 bg-base-200">
          {/* Dropdown filters on the left. Network leads — it defines which chain's markets the
              rest of the filters operate on (shown only when >1 network is enabled). */}
          <div className="grid w-full grid-cols-2 gap-2 max-md:[&>label>*]:flex-1 max-md:[&_.dropdown>.btn]:w-full max-md:[&_.dropdown>.btn]:justify-between max-md:[&_select]:w-full md:flex md:w-auto md:items-center md:gap-3 md:flex-wrap">
            <MarketNetworkFilter />
            {!lockedProtocol && (
              <label className="flex items-center gap-2">
                <span className="filter-bar__label hidden md:inline text-sm font-medium text-base-content/70">
                  Market
                </span>
                <select
                  className="select select-bordered select-sm"
                  value={protocolFilter}
                  onChange={e => changeProtocolFilter(e.target.value)}
                  aria-label="Market"
                >
                  <option value="all">All Markets</option>
                  {protocols.map(p => (
                    <option key={p.key} value={p.key}>
                      {p.label} ({marketsByProtocol[p.key] || 0})
                    </option>
                  ))}
                  {/* A deep-linked protocol not (yet) on this chain still shows as the selection. */}
                  {protocolFilter !== "all" && !protocols.some(p => p.key === protocolFilter) && (
                    <option value={protocolFilter}>
                      {protocolFilter.charAt(0).toUpperCase() + protocolFilter.slice(1)}
                      {protocolsLoading ? "" : " (0)"}
                    </option>
                  )}
                </select>
              </label>
            )}
            <label className="flex items-center gap-2">
              <span className="filter-bar__label hidden md:inline text-sm font-medium text-base-content/70">
                Swap Term
              </span>
              <select
                className="select select-bordered select-sm"
                value={timeFilter}
                onChange={e => changeTimeFilter(e.target.value)}
                aria-label="Swap Term"
              >
                <option value="all">All Terms</option>
                {uniqueSwapTerms.map(termSeconds => (
                  <option key={termSeconds} value={String(termSeconds)}>
                    {formatSwapTerm(termSeconds)} ({marketsByTerm[termSeconds] || 0})
                  </option>
                ))}
                {timeFilter !== "all" && !uniqueSwapTerms.includes(Number(timeFilter)) && (
                  <option value={timeFilter}>{formatSwapTerm(Number(timeFilter))} (0)</option>
                )}
              </select>
            </label>
            <label className="flex items-center gap-2">
              <span className="filter-bar__label hidden md:inline text-sm font-medium text-base-content/70">
                Collateral Token
              </span>
              <select
                className="select select-bordered select-sm"
                value={tokenFilter}
                onChange={e => changeTokenFilter(e.target.value)}
                aria-label="Collateral Token"
              >
                <option value="all">All Tokens</option>
                {uniqueSwapTokens.map(addr => (
                  <option key={addr} value={addr}>
                    {swapTokenSymbols[addr] || `${addr.slice(0, 6)}…${addr.slice(-4)}`}
                  </option>
                ))}
                {tokenFilter !== "all" && !uniqueSwapTokens.includes(tokenFilter) && (
                  <option value={tokenFilter}>
                    {tokenFilter.startsWith("0x")
                      ? `${tokenFilter.slice(0, 6)}…${tokenFilter.slice(-4)}`
                      : tokenFilter.toUpperCase()}
                  </option>
                )}
              </select>
            </label>
            <label className="flex items-center gap-2">
              <span className="filter-bar__label hidden md:inline text-sm font-medium text-base-content/70">
                Rate Direction
              </span>
              <select
                className="select select-bordered select-sm"
                value={rateDirection}
                onChange={e => changeRateDirection(e.target.value as RateDirection)}
                aria-label="Rate Direction"
              >
                <option value="all">All Sides</option>
                <option value="long">Long ↑</option>
                <option value="short">Short ↓</option>
              </select>
            </label>
          </div>
          {/* Dev-only: preview the prod allowlist. Renders nothing on prod builds. */}
          <ProdOnlyToggle />
        </div>
        {listState === "loading" ? (
          <>
            <TableSkeleton rows={8} cols={7} className="max-lg:hidden" />
            <CardListSkeleton className="lg:hidden" />
          </>
        ) : listState === "error" ? (
          <EmptyState
            title="Error Loading Markets"
            subtitle={`Could not load markets on ${targetNetwork.name}. Retry, or pick another network above. (${String(marketsError)})`}
          >
            <button className="btn btn-primary" onClick={() => window.location.reload()}>
              Retry
            </button>
          </EmptyState>
        ) : listState === "empty" ? (
          <EmptyState
            title="No Markets Available"
            subtitle={
              filteredOutByAllowlist
                ? "No markets in this app's allowlist are currently available on this network."
                : "No markets have been deployed yet. Deploy contracts first to see markets."
            }
          />
        ) : view === "buy" && filteredMarkets && filteredMarkets.length > 0 ? (
          <MarketsTable markets={filteredMarkets} marketIds={filteredMarketIds || []} showSide={showSide} />
        ) : view === "earn" && filteredMarkets && filteredMarkets.length > 0 ? (
          <EarnMarketsTable markets={filteredMarkets} marketIds={filteredMarketIds || []} showSide={showSide} />
        ) : markets && markets.length > 0 ? (
          <div className="text-center py-12">
            <div className="text-2xl font-semibold mb-2">No Markets Match Filter</div>
            <p className="text-base-content/60">No markets match the current filters.</p>
            <div className="flex gap-2 justify-center mt-4 flex-wrap">
              {view === "buy" && rateDirection !== "all" && (
                <button className="btn btn-primary btn-sm" onClick={() => changeRateDirection("all")}>
                  Clear Rate Filter
                </button>
              )}
              {timeFilter !== "all" && (
                <button className="btn btn-primary btn-sm" onClick={() => changeTimeFilter("all")}>
                  Clear Term Filter
                </button>
              )}
              {tokenFilter !== "all" && (
                <button className="btn btn-primary btn-sm" onClick={() => changeTokenFilter("all")}>
                  Clear Token Filter
                </button>
              )}
              {!lockedProtocol && protocolFilter !== "all" && (
                <button className="btn btn-primary btn-sm" onClick={() => changeProtocolFilter("all")}>
                  Clear Market Filter
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="text-center py-12">
            <div className="text-2xl font-semibold mb-2">Markets Found!</div>
            <p className="text-base-content/60">Found {allMarketIds?.length || 0} market(s), loading market data...</p>
          </div>
        )}
      </div>
      {/* The same strip repeated as a closing note under the table — coming-soon line
          only, since the network is already stated up top. Rendered outside the
          container so it spans the viewport like the first one. */}
      <NetworkBanner showNetworkStatus={false} />
      <div className="container mx-auto px-4 pb-8">
        <NetworkInfo />
      </div>
    </>
  );
};

/** The markets list (filters + table) — /markets, /earn and protocol landing pages like /morpho. */
export const MarketsView = (props: MarketsViewProps) => (
  <Suspense fallback={null}>
    <MarketsInner {...props} />
  </Suspense>
);
