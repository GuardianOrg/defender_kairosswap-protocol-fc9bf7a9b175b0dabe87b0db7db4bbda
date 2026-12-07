import { useEffect, useMemo } from "react";
import { useTargetNetwork } from "~~/hooks/scaffold-eth/useTargetNetwork";
import { useIndexedMarketTokens } from "~~/hooks/useIndexer";
import { MARKET_WHITELIST, RETIRED_MARKETS } from "~~/market_whitelist";
import scaffoldConfig from "~~/scaffold.config";
import { IS_PROD_BUILD, useMarketFilterStore } from "~~/services/store/marketFilterStore";
import { indexerChainName } from "~~/utils/scaffold-eth";
import { useAllMarketIds } from "~~/utils/swapMarkets";
import { getWhitelistedTokens } from "~~/utils/tokenWhitelist";

/**
 * Market allowlist — the markets the app is willing to SHOW.
 *
 * `market_whitelist.ts` maps chain id → market ids (bytes32 hex, any case), one commented
 * row per market. It is enforced by default on every build and fails closed: a chain with no
 * entries lists no markets. Prod builds (NEXT_PUBLIC_ENV="prod") enforce it unconditionally;
 * other builds can opt out via the dev-only "Prod Only" toggle (services/store/marketFilterStore).
 * The one surface that deliberately skips it is /portfolio — a user's own positions show in
 * any market.
 *
 * Enforcement is a discovery filter, not a hard block: an off-list market reached by
 * direct link still renders (app/market/[marketId]) behind the Unknown Market modal +
 * banner. Everything that LISTS, RANKS, TICKERS, or AGGREGATES markets (tables, hero
 * rails, protocol stats, sitemap, corresponding-market links) must go through
 * `useMarketWhitelist()` so an off-list market never leaks into a discovery surface.
 *
 * Aggregates are the one case that reads a WIDER set than it shows: protocol-wide totals
 * take `statsIds` / `getStatsMarketIds()`, which adds `RETIRED_MARKETS` so delisting a
 * market that traded does not also erase its lifetime volume. Anything that renders a
 * market — as a row, a link, or a destination — still takes `whitelistedIds`.
 */
const setsByChain = new Map<number, Set<string>>();
const statsSetsByChain = new Map<number, Set<string>>();

/** Lowercased allowlisted ids for a chain. Empty set when the chain has no entries. */
export function getWhitelistedMarketIds(chainId: number): Set<string> {
  let set = setsByChain.get(chainId);
  if (!set) {
    set = new Set((MARKET_WHITELIST[chainId] ?? []).map(id => id.toLowerCase()));
    setsByChain.set(chainId, set);
  }
  return set;
}

/**
 * Lowercased ids whose history counts toward protocol-wide totals on a chain: the
 * allowlist plus `RETIRED_MARKETS`. For AGGREGATES ONLY — a retired market is counted,
 * never shown, so discovery surfaces keep using `getWhitelistedMarketIds`.
 */
export function getStatsMarketIds(chainId: number): Set<string> {
  let set = statsSetsByChain.get(chainId);
  if (!set) {
    set = new Set(getWhitelistedMarketIds(chainId));
    for (const id of RETIRED_MARKETS[chainId] ?? []) set.add(id.toLowerCase());
    statsSetsByChain.set(chainId, set);
  }
  return set;
}

/**
 * `getStatsMarketIds` for every network the app is built with, keyed by indexer chain name ("mainnet", "base", …) —
 * the market half of the protocol-wide volume (`useProtocolVolume`), which counts every chain whatever the wallet's
 * network and whatever the dev "Prod Only" toggle says. Chains with no ids are left out. A build-time constant.
 */
export const STATS_MARKET_IDS_BY_INDEXER_CHAIN: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  scaffoldConfig.targetNetworks
    .map(network => [indexerChainName(network), getStatsMarketIds(network.id)] as const)
    .filter(([, ids]) => ids.size > 0),
);

/**
 * Pure check for non-hook call sites. `enforced` defaults to on (the app-wide default) —
 * hook consumers should use `useMarketWhitelist().isWhitelisted`, which also honours the
 * dev opt-out toggle.
 */
export function isMarketWhitelisted(
  chainId: number,
  marketId: string | undefined | null,
  enforced: boolean = true,
): boolean {
  if (!enforced) return true;
  if (!marketId) return false;
  return getWhitelistedMarketIds(chainId).has(marketId.toLowerCase());
}

export interface MarketWhitelist {
  /** Chain the allowlist was resolved for (the active browse/wallet network). */
  chainId: number;
  /** Whether the allowlist applies right now (always on prod builds; on by default elsewhere). */
  enforced: boolean;
  /** Lowercased ids allowlisted on `chainId`. Meaningful only when `enforced`. */
  whitelistedIds: Set<string>;
  /**
   * `whitelistedIds` plus retired markets — the set protocol-wide totals sum over.
   * Meaningful only when `enforced`. Aggregates only; never use it to render a market.
   */
  statsIds: Set<string>;
  isWhitelisted: (marketId: string | undefined | null) => boolean;
  /** Keep only allowlisted ids, preserving order. Identity copy when not enforced. */
  filterMarketIds: (ids: readonly string[]) => string[];
}

export function useMarketWhitelist(): MarketWhitelist {
  const { targetNetwork } = useTargetNetwork();
  const chainId = targetNetwork.id;
  const prodOnly = useMarketFilterStore(s => s.prodOnly);
  const hydrate = useMarketFilterStore(s => s.hydrate);

  // The persisted dev choice is read after mount so SSR and the first client render agree.
  useEffect(() => {
    hydrate();
  }, [hydrate]);

  return useMemo(() => {
    const enforced = IS_PROD_BUILD || prodOnly;
    const whitelistedIds = getWhitelistedMarketIds(chainId);
    const statsIds = getStatsMarketIds(chainId);
    const isWhitelisted = (marketId: string | undefined | null) => isMarketWhitelisted(chainId, marketId, enforced);
    return {
      chainId,
      enforced,
      whitelistedIds,
      statsIds,
      isWhitelisted,
      filterMarketIds: ids => (enforced ? ids.filter(id => isWhitelisted(id)) : [...ids]),
    };
  }, [chainId, prodOnly]);
}

export interface WhitelistedMarketIds {
  /** Allowlist-filtered ids (identity copy when not enforced). Empty while loading. */
  data: string[];
  error: unknown;
  isLoading: boolean;
  enforced: boolean;
  /** Ids on the chain that the allowlist dropped — distinguishes "nothing deployed" from "nothing allowlisted". */
  hiddenCount: number;
}

/**
 * `useAllMarketIds()` narrowed to the allowlist — the drop-in for surfaces that
 * enumerate every market on the chain themselves (legacy list/prediction pages,
 * MarketsTableCombined's fallback fetch). Surfaces on `useAllMarketsView` filter
 * by index instead so `markets[i]` ↔ `marketIds[i]` stay aligned (see
 * components/MarketsView.tsx).
 */
export function useWhitelistedMarketIds(): WhitelistedMarketIds {
  const { data: allIds, error, isLoading } = useAllMarketIds();
  const { filterMarketIds, enforced } = useMarketWhitelist();
  return useMemo(() => {
    const raw = allIds ?? [];
    const data = filterMarketIds(raw);
    return { data, error, isLoading, enforced, hiddenCount: raw.length - data.length };
  }, [allIds, error, isLoading, enforced, filterMarketIds]);
}

export interface StatsMarketSet {
  /** Indexer chain name of the active network. */
  chain: string;
  /** Lowercased ids in the set. Empty until discovery resolves (and when nothing qualifies). */
  marketIds: string[];
  /**
   * Discovery resolved, so `marketIds` is final — gate the set's own queries on this. An empty
   * set is only meaningful once discovered; before that it just means "not known yet".
   */
  discovered: boolean;
  isLoading: boolean;
  error: Error | null;
}

/**
 * The market set protocol-wide aggregates sum over on the active network: every indexed
 * market whose swap token is listed in `token_whitelist.json`, narrowed to `statsIds` while
 * the allowlist is enforced. Markets in unlisted tokens (the dev/mock kUSD, kBTC, kETH, or
 * anything a third party creates a market with) never reach an aggregate, and a chain with
 * nothing listed yields an empty set. Both lists apply at read time, so listing a token or
 * market later includes its full history. `enabled=false` skips discovery (never `discovered`).
 */
export function useStatsMarketSet(enabled = true): StatsMarketSet {
  const { targetNetwork } = useTargetNetwork();
  const { enforced, statsIds } = useMarketWhitelist();
  const chain = indexerChainName(targetNetwork);
  const listedTokens = getWhitelistedTokens(targetNetwork.id);
  const indexed = useIndexedMarketTokens(chain, enabled);

  const marketIds = useMemo(() => {
    if (!indexed.data) return [];
    return [...indexed.data]
      .filter(([id, token]) => listedTokens.has(token) && (!enforced || statsIds.has(id)))
      .map(([id]) => id);
  }, [indexed.data, listedTokens, enforced, statsIds]);

  return {
    chain,
    marketIds,
    discovered: !indexed.isLoading && indexed.data !== null,
    isLoading: indexed.isLoading,
    error: indexed.error,
  };
}
