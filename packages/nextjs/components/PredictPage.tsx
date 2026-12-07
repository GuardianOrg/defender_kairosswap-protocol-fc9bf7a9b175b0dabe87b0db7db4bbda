"use client";

import React, { Suspense, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import MarketNetworkFilter from "~~/components/MarketNetworkFilter";
import NetworkBanner from "~~/components/NetworkBanner";
import { NetworkInfo } from "~~/components/NetworkInfo";
import PredictionCardSkeleton from "~~/components/PredictionCardSkeleton";
import PredictionCards from "~~/components/PredictionCards";
import ProdOnlyToggle from "~~/components/ProdOnlyToggle";
import { EmptyState } from "~~/components/ui/EmptyState";
import { SectionHeader } from "~~/components/ui/SectionHeader";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useChainUrlSync } from "~~/hooks/useChainUrl";
import { useDiscoverableMarkets } from "~~/hooks/useDiscoverableMarkets";
import { useSwapTokenSymbols } from "~~/hooks/useSwapTokenSymbols";
import { termValue, tokenValue, track } from "~~/utils/analytics";
import { formatSwapTerm } from "~~/utils/swapMarkets";

/** Swap term the page opens on when the chain has markets of that length. */
const DEFAULT_TERM_SECONDS = 86400;
const ALL = "all";

/**
 * `embedded` is the main protocol's markets inside the order book's Predict page (its "All markets" view): just the
 * filters and the cards, every term shown until one is picked.
 */
const PredictInner = ({ embedded = false }: { embedded?: boolean }) => {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { targetNetwork } = useTargetNetwork();
  // Bind ?chain= to the active network, same as /markets.
  useChainUrlSync();

  const { markets, marketIds, isLoading, error, hiddenByAllowlist } = useDiscoverableMarkets();

  // Swap terms present on this chain, shortest first, with a count per term for the select labels.
  const { terms, countByTerm } = useMemo(() => {
    const countByTerm = new Map<number, number>();
    markets.forEach(m => {
      const seconds = Number(m.swapTerm);
      if (seconds > 0) countByTerm.set(seconds, (countByTerm.get(seconds) ?? 0) + 1);
    });
    return { terms: Array.from(countByTerm.keys()).sort((a, b) => a - b), countByTerm };
  }, [markets]);

  // Term filter. `?term=` (seconds, or "all") wins; otherwise 1-day markets when the chain has
  // them (every term when embedded), else everything. Only an explicit pick is written back to the URL so
  // the default stays implicit — a chain switch re-evaluates it against the new chain's terms.
  const termParam = searchParams.get("term");
  const termFilter =
    termParam !== null
      ? termParam
      : !embedded && terms.includes(DEFAULT_TERM_SECONDS)
        ? String(DEFAULT_TERM_SECONDS)
        : ALL;
  // Called only from the user's own picks, so it also sends `Filter Used`.
  const setTermFilter = (value: string) => {
    track("Filter Used", { filter: "term", value: value === ALL ? "all" : termValue(value) });
    const params = new URLSearchParams(searchParams.toString());
    params.set("term", value);
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  };

  // Collateral-token filter (lowercased address).
  const [tokenFilter, setTokenFilter] = useState(ALL);
  const uniqueSwapTokens = useMemo(() => {
    const set = new Set<string>();
    markets.forEach(m => {
      if (m.swapToken && m.swapToken !== "0x0000000000000000000000000000000000000000") {
        set.add(m.swapToken.toLowerCase());
      }
    });
    return Array.from(set);
  }, [markets]);
  const swapTokenSymbols = useSwapTokenSymbols(uniqueSwapTokens);
  // The option value is the token address, so `Filter Used` sends the ticker instead.
  const changeTokenFilter = (value: string) => {
    setTokenFilter(value);
    track("Filter Used", { filter: "token", value: value === ALL ? "all" : tokenValue(swapTokenSymbols[value]) });
  };

  // Both sides of a pair share term and token, so filtering the flat list keeps pairs intact.
  const { filteredMarkets, filteredMarketIds } = useMemo(() => {
    const filteredMarkets: typeof markets = [];
    const filteredMarketIds: string[] = [];
    markets.forEach((market, i) => {
      if (termFilter !== ALL && Number(market.swapTerm) !== Number(termFilter)) return;
      if (tokenFilter !== ALL && market.swapToken?.toLowerCase() !== tokenFilter) return;
      filteredMarkets.push(market);
      filteredMarketIds.push(marketIds[i]);
    });
    return { filteredMarkets, filteredMarketIds };
  }, [markets, marketIds, termFilter, tokenFilter]);

  // The filter bar stays mounted in every state so the network switcher is always reachable.
  const listState: "loading" | "error" | "empty" | "filtered-out" | "ready" = isLoading
    ? "loading"
    : error
      ? "error"
      : markets.length === 0
        ? "empty"
        : filteredMarkets.length === 0
          ? "filtered-out"
          : "ready";

  // The filters and the cards, which the embedded view shows on their own.
  const marketsList = (
    <>
      <div className="filter-bar lg:sticky lg:top-0 z-20 w-full flex max-md:flex-wrap items-center justify-between gap-3 mb-6 bg-base-200">
        <div className="grid w-full grid-cols-2 gap-2 max-md:[&>label>*]:flex-1 max-md:[&_.dropdown>.btn]:w-full max-md:[&_.dropdown>.btn]:justify-between max-md:[&_select]:w-full md:flex md:w-auto md:items-center md:gap-3 md:flex-wrap">
          <MarketNetworkFilter />
          <label className="flex items-center gap-2">
            <span className="filter-bar__label hidden md:inline text-sm font-medium text-base-content/70">Term</span>
            <select
              className="select select-bordered select-sm"
              value={termFilter}
              onChange={e => setTermFilter(e.target.value)}
              aria-label="Term"
            >
              <option value={ALL}>All Terms</option>
              {terms.map(seconds => (
                <option key={seconds} value={String(seconds)}>
                  {formatSwapTerm(seconds)} ({countByTerm.get(seconds) ?? 0})
                </option>
              ))}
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
              <option value={ALL}>All Tokens</option>
              {uniqueSwapTokens.map(addr => (
                <option key={addr} value={addr}>
                  {swapTokenSymbols[addr] || `${addr.slice(0, 6)}…${addr.slice(-4)}`}
                </option>
              ))}
            </select>
          </label>
        </div>
        {/* Dev-only: preview the prod allowlist. Renders nothing on prod builds. */}
        <ProdOnlyToggle />
      </div>

      {listState === "loading" ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {Array.from({ length: 6 }, (_, i) => (
            <PredictionCardSkeleton key={i} />
          ))}
        </div>
      ) : listState === "error" ? (
        <EmptyState
          title="Error Loading Markets"
          subtitle={`Could not load markets on ${targetNetwork.name}. Retry, or pick another network above. (${String(error)})`}
        >
          <button className="btn btn-primary" onClick={() => window.location.reload()}>
            Retry
          </button>
        </EmptyState>
      ) : listState === "empty" ? (
        <EmptyState
          title="No Markets Available"
          subtitle={
            hiddenByAllowlist
              ? "No markets in this app's allowlist are currently available on this network."
              : "No markets have been deployed yet. Deploy contracts first to see markets."
          }
        />
      ) : listState === "filtered-out" ? (
        <EmptyState title="No Markets Match Filter" subtitle="No markets match the current filters.">
          <div className="flex gap-2 justify-center flex-wrap">
            {termFilter !== ALL && (
              <button className="btn btn-primary btn-sm" onClick={() => setTermFilter(ALL)}>
                Clear Term Filter
              </button>
            )}
            {tokenFilter !== ALL && (
              <button className="btn btn-primary btn-sm" onClick={() => changeTokenFilter(ALL)}>
                Clear Token Filter
              </button>
            )}
          </div>
        </EmptyState>
      ) : (
        <PredictionCards markets={filteredMarkets} marketIds={filteredMarketIds} />
      )}
    </>
  );
  if (embedded) return marketsList;

  return (
    <>
      <NetworkBanner />
      <div className="container mx-auto px-4 py-8 max-lg:pt-3">
        <div className="mb-8 max-lg:mb-0 scroll-mt-32 lg:scroll-mt-16" id="markets">
          <SectionHeader title="Predict" subtitle="Which direction will DeFi rates go?">
            <NetworkBanner variant="pill" />
          </SectionHeader>
          {/* Phones go straight from the large title to the filters and cards; the Up/Down buttons
              on each card carry this explanation there. */}
          <p className="max-lg:hidden text-center text-base-content/60 max-w-2xl mx-auto mb-6">
            Pick a market and call the direction. Up profits if the rate averages above Up&apos;s break-even over the
            term; Down profits if it averages below Down&apos;s. It&apos;s the average over the whole term that counts,
            not where the rate ends.
          </p>
        </div>
        {marketsList}
      </div>
      <NetworkBanner showNetworkStatus={false} />
      <div className="container mx-auto px-4 pb-8">
        <NetworkInfo />
      </div>
    </>
  );
};

/**
 * The swap markets' Predict page (/predict/swaps; /predict itself before the order book), or with `embedded` just its
 * filters and cards. useSearchParams needs a Suspense boundary for the static shell.
 */
export const PredictPage = ({ embedded = false }: { embedded?: boolean }) => (
  <Suspense fallback={null}>
    <PredictInner embedded={embedded} />
  </Suspense>
);
