/**
 * The protocol a market tracks (Aave, Morpho, …), read from the first word of its reference-rate
 * oracle's on-chain `description()` ("Aave V3 Ethereum USDC variable borrow index" → Aave,
 * "Morpho Blue Ethereum USDC/cbBTC borrow index" → Morpho). The oracle description is the single
 * source of truth: no parallel market → protocol table is kept anywhere.
 *
 * Pure (server-safe); the hook that reads the descriptions is hooks/useMarketProtocols.
 */

/** Query param for the protocol filter on /markets and /earn: `?market=morpho`. */
export const MARKET_PROTOCOL_QUERY_KEY = "market";

export type MarketProtocol = {
  /** Lowercased first word — the URL value and comparison key ("morpho"). */
  key: string;
  /** The first word as the oracle spells it — the display label ("Morpho"). */
  label: string;
};

/** First word of an oracle description, or null when there is none. */
export const protocolFromDescription = (description: string | null | undefined): MarketProtocol | null => {
  const label = description?.trim().split(/\s+/)[0];
  return label ? { key: label.toLowerCase(), label } : null;
};

/**
 * Friendly venue labels for known rate-source oracles. Matched against the oracle's
 * description() string. Add entries here as new rate sources are onboarded.
 */
export const RATE_SOURCE_VENUES: { match: RegExp; venue: string }[] = [
  { match: /aave/i, venue: "Aave V3" },
  { match: /compound/i, venue: "Compound V3" },
  { match: /morpho/i, venue: "Morpho Blue" },
  { match: /spark/i, venue: "SparkLend" },
];

/** The friendly venue an oracle description names ("Morpho Blue"), if it is a known one. */
export const venueFromDescription = (description: string | null | undefined): string | undefined =>
  description ? RATE_SOURCE_VENUES.find(v => v.match.test(description))?.venue : undefined;

/** Normalizes a `?market=` value for comparison with MarketProtocol.key; null when absent/blank. */
export const normalizeProtocolKey = (raw: string | null | undefined): string | null => {
  const key = raw?.trim().toLowerCase();
  return key ? key : null;
};
