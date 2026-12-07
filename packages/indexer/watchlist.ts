import { WATCHLIST } from "./watchlist.generated";

/**
 * What the indexer watches beyond SwapCore, Admin and the governor. scripts/watchlist.ts derives it into
 * watchlist.generated.ts from the lists the app already keeps:
 * - markets: MARKET_WHITELIST + RETIRED_MARKETS (packages/nextjs/market_whitelist.ts). Market alerts fire for these only.
 * - oracles: those of the markets above and of every market row in packages/hardhat/tasks/prodMarkets.config.ts (so a
 *   new oracle is watched before its market is created or listed), down to each wrapper's downstream.
 * - the order books (abis/RateOrderBookAbi.ts, abis/FundingRateOrderBookAbi.ts) and their index sources.
 */

export type WatchChain = keyof typeof WATCHLIST;

export type WatchKind =
  | "RiskRateOracle"
  | "UpgradableRateOracle"
  | "UpgradableTenorRateOracle"
  | "UpgradableSidedPremiumOracle"
  | "BaseRateOracle"
  | "CreFundingFeed"
  | "OrderBook";

/** A wrapper kind (oracle.ts, the stress monitor) as the watchlist names it. */
export const wrapperWatchKind = (kind: "Rate" | "Tenor" | "SidedPremium"): WatchKind =>
  kind === "Tenor" ? "UpgradableTenorRateOracle" : `Upgradable${kind}Oracle`;

export interface WatchSource {
  name: string;
  kind: WatchKind;
  chain: WatchChain;
  addresses: `0x${string}`[];
  startBlock: number;
}

/**
 * Kinds only the stress monitor reads. An alert pages only within 24 hours of its event, so their history before
 * these blocks would only fill the audit table, and fetching it would re-read months of logs.
 */
const ALERT_ONLY: ReadonlySet<WatchKind> = new Set(["BaseRateOracle", "CreFundingFeed", "OrderBook"]);
const ALERT_ONLY_START_BLOCK: Record<WatchChain, number> = { mainnet: 26350000, base: 53590000, sepolia: 12070000 };

const BLOCKS_PER_DAY: Record<WatchChain, number> = { mainnet: 7200, base: 43200, sepolia: 7200 };

/**
 * The Ponder sources for one kind: its contracts grouped by chain and start day, each starting at its earliest block.
 *
 * Ponder fetches a source's logs with its whole address list from its startBlock, so adding an address to a long-lived
 * source re-fetches that source's entire history (2026-09-17: 167K mainnet blocks, rate-limiting the shared RPC for two
 * hours). Logs are cached per address and event, not per source, so the contracts already indexed stay cached however
 * they are regrouped, and a contract added later fetches from the start of its deploy day (its group's), not from the
 * oldest contract's deploy. Adding one deployed long ago still fetches its history from then: the tables need it.
 */
export function watchSources(kind: WatchKind): WatchSource[] {
  const sources: WatchSource[] = [];
  for (const chain of Object.keys(WATCHLIST) as WatchChain[]) {
    const days = new Map<number, WatchSource>();
    for (const c of WATCHLIST[chain].contracts) {
      if (c.kind !== kind) continue;
      const start = ALERT_ONLY.has(kind) ? Math.max(c.deployBlock, ALERT_ONLY_START_BLOCK[chain]) : c.deployBlock;
      const day = Math.floor(start / BLOCKS_PER_DAY[chain]);
      const source = days.get(day) ?? {
        name: `${kind}${chain[0]!.toUpperCase()}${chain.slice(1)}_${day * BLOCKS_PER_DAY[chain]}`,
        kind,
        chain,
        addresses: [],
        startBlock: start,
      };
      source.addresses.push(c.address as `0x${string}`);
      source.startBlock = Math.min(source.startBlock, start);
      days.set(day, source);
    }
    sources.push(...[...days.entries()].sort(([a], [b]) => a - b).map(([, s]) => s));
  }
  return sources;
}

const LISTED_MARKETS = new Map<string, ReadonlySet<string>>(
  (Object.keys(WATCHLIST) as WatchChain[]).map(chain => [chain, new Set(WATCHLIST[chain].markets)]),
);

/** Whether a market is listed or retired on `chain`. Every market counts on hardhat, as non-prod app builds show them all. */
export function isWatchedMarket(chain: string, marketId: string): boolean {
  if (chain === "hardhat") return true;
  return LISTED_MARKETS.get(chain)?.has(marketId.toLowerCase()) ?? false;
}
