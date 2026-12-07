import scaffoldConfig from "~~/scaffold.config";
import whitelistData from "~~/token_whitelist.json";
import { indexerChainName } from "~~/utils/scaffold-eth";

/**
 * Token allowlist — the swap tokens whose markets count toward aggregate metrics
 * (hero stats, the protocol-metrics tools page).
 *
 * `token_whitelist.json` maps chain id (string) → ERC20 addresses (any case). Unlike
 * `market_whitelist.ts` it applies on every build: a market whose swap token is not
 * listed for its chain is left out of every count and USD total, so the dev/mock tokens
 * (kUSD, kBTC, kETH) never inflate a figure. A chain with no entries aggregates nothing.
 */
type TokenWhitelistFile = Record<string, string[]>;
const whitelist = whitelistData as TokenWhitelistFile;

const setsByChain = new Map<number, Set<string>>();

/** Lowercased allowlisted token addresses for a chain. Empty set when the chain has no entries. */
export function getWhitelistedTokens(chainId: number): Set<string> {
  let set = setsByChain.get(chainId);
  if (!set) {
    set = new Set((whitelist[String(chainId)] ?? []).map(address => address.toLowerCase()));
    setsByChain.set(chainId, set);
  }
  return set;
}

/**
 * The same allowlist keyed by the indexer's chain name ("mainnet", "base", …) rather than
 * chain id — the form every indexer query needs. Only chains with at least one listed
 * token appear, so callers can use the keys as the set of chains worth querying at all.
 *
 * Resolved once from `scaffold.config`; the file is a build-time constant.
 */
export const WHITELISTED_TOKENS_BY_INDEXER_CHAIN: ReadonlyMap<string, ReadonlySet<string>> = (() => {
  const out = new Map<string, ReadonlySet<string>>();
  for (const network of scaffoldConfig.targetNetworks) {
    const tokens = getWhitelistedTokens(network.id);
    if (tokens.size > 0) out.set(indexerChainName(network), tokens);
  }
  return out;
})();

/** True when `token` is allowlisted on `chain` (both matched lowercased). */
export function isTokenWhitelistedOnIndexerChain(chain: string, token: string): boolean {
  return WHITELISTED_TOKENS_BY_INDEXER_CHAIN.get(chain.toLowerCase())?.has(token.toLowerCase()) ?? false;
}

/**
 * Indexer-cached DeFiLlama price, or 1:1 when the token is missing from the
 * snapshot table or priced at 0 — accurate while `token_whitelist.json` lists
 * only stables, and avoids zeroing a figure on fresh deployments where no swap
 * events have populated prices yet.
 */
export const usdPriceOrPar = (prices: ReadonlyMap<string, number>, token: string): number => {
  const priceFromIndexer = prices.get(token.toLowerCase()) ?? 0;
  return priceFromIndexer > 0 ? priceFromIndexer : 1;
};
