import { type MarketPair, buildMarketPairs } from "~~/utils/buildMarketPairs";
import type { MarketData } from "~~/utils/swapMarkets";

/**
 * The /get-started catalogue (tasks/plan-guided-trade.md §2 step 1, §7 "Other utils"): one group per rate a user can
 * trade (a reference-rate oracle settled in one token, e.g. Aave V3's USDC borrow rate), and in it one Up/Down
 * pair per term.
 */

export const SECONDS_PER_DAY = 86_400;
/** `defaultTerm`'s second choice: the shortest term of at least this length. */
export const MIN_DEFAULT_TERM_SECONDS = 7 * SECONDS_PER_DAY;

export type RateTerm = {
  /** `swapTerm` in seconds (a uint32 on-chain, so it fits a number). */
  termSec: number;
  /** `longRateMarket` is Up (rateType 0, BUY_FIXED); `shortRateMarket` is Down (rateType 1). */
  pair: MarketPair;
};

export type RateGroup = {
  /** Lowercased `${referenceRateOracle}:${swapToken}`, the same key the homepage rates board uses. */
  key: string;
  /**
   * The `?rate=` value: the token symbol in lowercase ("usdc"). When rates share a symbol, the oldest keeps the bare
   * one and each newer rate takes "usdc-<first 6 hex of its oracle>" (then "-<first 6 hex of its token>" if that is
   * taken too), so a shared link keeps meaning the same rate when another one is listed. Without a symbol the stem
   * is the token's first 6 hex. Key state by `key`, which never changes; `slug` is for the URL.
   */
  slug: string;
  referenceRateOracle: string;
  swapToken: string;
  /** Swap token symbol, e.g. "USDC"; undefined when the lookup has none. */
  symbol: string | undefined;
  /** At most one term per length, shortest first. */
  terms: RateTerm[];
};

/** Looks a swap token's symbol up by address (any case). */
export type SymbolLookup = (token: string) => string | undefined;

const hex6 = (address: string) => address.toLowerCase().replace(/^0x/, "").slice(0, 6);

/** The URL-safe stem of a symbol: lowercase letters and digits, other runs folded to one "-". */
const symbolStem = (symbol: string | undefined) =>
  (symbol ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 16)
    .replace(/-+$/, "");

/**
 * Gives each group a unique slug, oldest first (see `RateGroup.slug`). Keys are unique, so the full oracle and token
 * hex always end the search; the hex-6 forms are what a real collision produces.
 */
const assignSlugs = (groups: Omit<RateGroup, "slug">[]): string[] => {
  const used = new Set<string>();
  return groups.map(g => {
    const stem = symbolStem(g.symbol) || hex6(g.swapToken);
    const oracle = g.referenceRateOracle.toLowerCase().replace(/^0x/, "");
    const token = g.swapToken.toLowerCase().replace(/^0x/, "");
    const candidates = [
      stem,
      `${stem}-${oracle.slice(0, 6)}`,
      `${stem}-${oracle.slice(0, 6)}-${token.slice(0, 6)}`,
      `${stem}-${oracle}-${token}`,
    ];
    const slug = candidates.find(c => !used.has(c)) ?? candidates[candidates.length - 1];
    used.add(slug);
    return slug;
  });
};

/**
 * Groups the market list into tradeable rates.
 *
 * Pairs come from `buildMarketPairs`, over the whole list: it needs both sides, so never filter by `rateType`
 * first. Each pair is keyed by its fixed side's `referenceRateOracle:swapToken` (both sides share them). When two
 * live pairs share a rate and a term, the newer one is kept: "newer" is later in `marketIds`, which is
 * `viewAllMarkets`' creation order (useDiscoverableMarkets only drops entries, it never reorders), the same rule the
 * homepage rates board applies. A recreated market always replaces an older one, and the older pair can still be
 * listed when the allowlist is off (dev builds).
 *
 * Groups keep the creation order of their oldest pair, so tiles do not reshuffle when a term is added. Terms sort
 * ascending; every live pair is a term, the 1-day term included (founder, 2026-10-14).
 */
export const groupPairsByRate = (
  markets: MarketData[],
  marketIds: string[],
  symbolOf: SymbolLookup = () => undefined,
): RateGroup[] => {
  const position = new Map(marketIds.map((id, i) => [id.toLowerCase(), i]));
  const positionOf = (id: string) => position.get(id.toLowerCase()) ?? -1;

  type Draft = Omit<RateGroup, "slug" | "terms"> & { firstIndex: number; byTerm: Map<number, MarketPair> };
  const drafts = new Map<string, Draft>();
  for (const pair of buildMarketPairs(markets, marketIds)) {
    const m = pair.longRateMarket;
    const key = `${m.referenceRateOracle.toLowerCase()}:${m.swapToken.toLowerCase()}`;
    const index = positionOf(pair.longRateMarketId);
    let draft = drafts.get(key);
    if (!draft) {
      draft = {
        key,
        referenceRateOracle: m.referenceRateOracle,
        swapToken: m.swapToken,
        symbol: symbolOf(m.swapToken) || undefined,
        firstIndex: index,
        byTerm: new Map(),
      };
      drafts.set(key, draft);
    }
    draft.firstIndex = Math.min(draft.firstIndex, index);
    const termSec = Number(m.swapTerm);
    const existing = draft.byTerm.get(termSec);
    if (!existing || index > positionOf(existing.longRateMarketId)) draft.byTerm.set(termSec, pair);
  }

  const ordered = [...drafts.values()].sort((a, b) => a.firstIndex - b.firstIndex);
  const groups = ordered.map(({ key, referenceRateOracle, swapToken, symbol, byTerm }) => {
    const termSecs = [...byTerm.keys()].sort((a, b) => a - b);
    const terms = termSecs.map(termSec => ({ termSec, pair: byTerm.get(termSec) as MarketPair }));
    return { key, referenceRateOracle, swapToken, symbol, terms };
  });
  const slugs = assignSlugs(groups);
  return groups.map((g, i) => ({ ...g, slug: slugs[i] }));
};

/** The group a `?rate=` slug names (case-insensitive), if any. */
export const findRateGroup = (groups: RateGroup[], slug: string | undefined): RateGroup | undefined => {
  if (!slug) return undefined;
  const wanted = slug.toLowerCase();
  return groups.find(g => g.slug === wanted);
};

/** The term of exactly `days` days, if the rate offers one. */
export const findTerm = (group: RateGroup, days: number | undefined): RateTerm | undefined => {
  if (days === undefined || !Number.isFinite(days)) return undefined;
  return group.terms.find(t => t.termSec === days * SECONDS_PER_DAY);
};

/** A term's length in whole days for `?term=`, or undefined when it is not a whole number of days. */
export const termDays = (term: RateTerm): number | undefined =>
  term.termSec % SECONDS_PER_DAY === 0 ? term.termSec / SECONDS_PER_DAY : undefined;

/** The default rate (§2 step 1): the first USDC rate, else the first rate. */
export const defaultRateGroup = (groups: RateGroup[]): RateGroup | undefined =>
  groups.find(g => g.symbol?.toUpperCase() === "USDC") ?? groups[0];

/** 30 days, else the shortest term of 7 days or more, else the shortest term. */
export const defaultTerm = (group: RateGroup): RateTerm | undefined =>
  group.terms.find(t => t.termSec === 30 * SECONDS_PER_DAY) ??
  group.terms.find(t => t.termSec >= MIN_DEFAULT_TERM_SECONDS) ??
  group.terms[0];
