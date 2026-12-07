import { MARKET_WHITELIST, RETIRED_MARKETS } from "./market_whitelist";
import tokenWhitelist from "./token_whitelist.json";

/**
 * What earns Krystals, by chain then by market. The krystals lambda (packages/lambdas/krystals) takes every
 * source from here: a chain not listed earns nothing, whatever the app lists or deploys on it.
 *
 * - `swaps`: the chain's swap markets earn — every market allowlisted in `market_whitelist.ts`, plus its
 *   `RETIRED_MARKETS` when `retiredEarn` — in a swap token listed in `token_whitelist.json`.
 * - `orderBooks`: the chain's order books by lowercased address; only `earns: true` earns, and its trades earn exactly
 *   as swap legs do (season1.ts `orderBookPositions`). Every book deployed on mainnet or Base must be listed
 *   (season1.test.ts), so a new book is always a decision.
 *
 * A change applies from the next period the lambda closes: closed periods are stored and never recomputed.
 */
export interface KrystalsOrderBook {
  /** Its deployment name in deployedContracts, which tells a funding book from a rate book (season1.test.ts checks). */
  name: string;
  earns: boolean;
  decimals: number;
  /**
   * The tenor its collateral scores at (season1.ts `tenorMultiplier`), not its series length: a 7-day book scores at
   * 1, so a week in it earns what seven days in a daily book do.
   */
  termDays: number;
}

export interface KrystalsChain {
  /** The chain's key in the indexer (its `chain` column and /status entry). */
  indexer: string;
  swaps?: { retiredEarn: boolean };
  orderBooks?: Readonly<Record<string, KrystalsOrderBook>>;
}

export const KRYSTALS_CHAINS: Readonly<Record<number, KrystalsChain>> = {
  // ── Ethereum mainnet: the allowlisted swap markets, and the retired ones (they keep earning) ──────
  1: { indexer: "mainnet", swaps: { retiredEarn: true } },

  // ── Base: the order books. Only real-USDC books earn: the kUSD books run on a free test token ────
  8453: {
    indexer: "base",
    orderBooks: {
      "0xbbd6285829d2a4d1d2aded70824cd006d890d31d": { name: "RateOrderBook", earns: false, decimals: 6, termDays: 1 },
      "0x3e768b3ec67b6da39533734bd3dbf9368a129fc7": {
        name: "RateOrderBook_compound_usdc_borrow",
        earns: false,
        decimals: 6,
        termDays: 1,
      },
      "0x97eafa02badb2af87dd549548b814ff853a52469": {
        name: "RateOrderBook_usdc",
        earns: true,
        decimals: 6,
        termDays: 1,
      },
      "0x38878f0d4992067dd8349b7fe0814273e84a4bef": {
        name: "RateOrderBook_compound_usdc_borrow_usdc",
        earns: true,
        decimals: 6,
        termDays: 1,
      },
      "0x409d7a6473989d14e89f6590e56868cddc06591f": {
        name: "FundingRateOrderBook_hl_btc_usdc",
        earns: true,
        decimals: 6,
        termDays: 1,
      },
      // HL ETH funding earns on the BTC funding book's terms (2026-11-09).
      "0xe46d682d71f60c459543c78aa689c381492ee0a7": {
        name: "FundingRateOrderBook_hl_eth_usdc",
        earns: true,
        decimals: 6,
        termDays: 1,
      },
      // The 7-day books earn on the daily books' terms (2026-11-04): the same 1x per $-day, no new emissions rules.
      "0xc85f2dadde91925763fe3c29630a46d83d782e8e": {
        name: "RateOrderBook_aave_usdc_borrow_7d_usdc",
        earns: true,
        decimals: 6,
        termDays: 1,
      },
      "0x77e3a22ce0e838f3d1acb6eae673183c0dce4025": {
        name: "RateOrderBook_compound_usdc_borrow_7d_usdc",
        earns: true,
        decimals: 6,
        termDays: 1,
      },
    },
  },
};

const entries = Object.entries(KRYSTALS_CHAINS).map(([id, chain]) => ({ chainId: Number(id), ...chain }));

/** Chains whose swaps earn, with the indexer key to read them by. */
export const krystalsSwapChains = () => entries.filter(c => c.swaps);

/** Chains with order books listed, with the indexer key to read them by. */
export const krystalsOrderBookChains = () => entries.filter(c => c.orderBooks);

/** Lowercased ids of the swap markets that earn on `chainId`; empty for a chain whose swaps don't. */
export function krystalsSwapMarkets(chainId: number): Set<string> {
  const swaps = KRYSTALS_CHAINS[chainId]?.swaps;
  if (!swaps) return new Set();
  const ids = [...(MARKET_WHITELIST[chainId] ?? []), ...(swaps.retiredEarn ? (RETIRED_MARKETS[chainId] ?? []) : [])];
  return new Set(ids.map(id => id.toLowerCase()));
}

/** Lowercased swap tokens that earn on `chainId` (token_whitelist.json). */
export const krystalsSwapTokens = (chainId: number): Set<string> =>
  new Set(((tokenWhitelist as Record<string, string[]>)[String(chainId)] ?? []).map(t => t.toLowerCase()));

/** Every listed order book, across chains, by lowercased address. */
export const KRYSTALS_ORDER_BOOKS: Readonly<Record<string, KrystalsOrderBook>> = Object.assign(
  {},
  ...entries.map(c => c.orderBooks ?? {}),
);
