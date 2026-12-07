import { ChainWithAttributes, getTargetNetworks, indexerChainName } from "./networks";

/** Query-string key that pins a page to a chain (?chain=base | ?chain=8453). */
export const CHAIN_QUERY_KEY = "chain";

/**
 * Canonical URL value for a network: the lowercase chain name ("base",
 * "sepolia", "ethereum"). URL convention only — it is NOT the indexer's `chain`
 * key (mainnet is "mainnet" there); use `indexerChainName` for indexer queries.
 */
export const chainQueryValue = (network: { name: string }): string => network.name.toLowerCase();

/**
 * Resolve a ?chain= value against the networks enabled for this environment
 * (getTargetNetworks honors NEXT_PUBLIC_ENABLED_CHAINS). Accepts the same three
 * tokens as that env var — numeric chain id, viem's lowercase name ("ethereum")
 * or the indexer key ("mainnet") — so a link built from either name resolves.
 * Absent or unrecognized values resolve to undefined and must never repoint the app.
 */
export function resolveChainQueryValue(value: string | null | undefined): ChainWithAttributes | undefined {
  const v = value?.trim().toLowerCase();
  if (!v) return undefined;
  return getTargetNetworks().find(n => String(n.id) === v || n.name.toLowerCase() === v || indexerChainName(n) === v);
}

/**
 * Chain-qualified href for a market page, so the link works as a cold deep
 * link: a chainless /market/<id> URL falls back to the deployment's default
 * network, which is not necessarily where the market lives.
 */
export function marketHref(marketId: string, network: { name: string }, view?: "earn"): string {
  const suffix = view ? `&view=${view}` : "";
  return `/market/${marketId}?${CHAIN_QUERY_KEY}=${chainQueryValue(network)}${suffix}`;
}
