import { marketCardSubtitle } from "~~/components/MarketListCard";
import MARKET_IMAGES from "~~/utils/marketImgs";

/**
 * Plain-words labels for the homepage rates board. No swap jargon ("Pay Fixed", "Receive Floating").
 *
 * Imported only by the lazily loaded RatesBoardLive: it pulls in MarketListCard and the image maps, which nothing
 * else on the homepage needs, so it must stay off the static path (LandingRatesBoard → RatesBoardParts).
 */

/** The description, or undefined for useOracleDescription's placeholders (loading, or a failed read). */
const resolved = (description: string | null | undefined): string | undefined =>
  !description || description === "Loading..." || description === "Oracle" ? undefined : description;

/**
 * "Aave V3 Ethereum USDC variable borrow index" → "Aave V3 borrow rate". Reuses the markets cards' subtitle parser
 * (venue up to its version word, then the rate it tracks) and keeps only the kind of rate, because the board's own
 * "Variable now" column already says it floats. Undefined until the description resolves.
 */
export const indexRateLabel = (description: string | null | undefined, symbol: string | undefined) => {
  const known = resolved(description);
  if (!known) return undefined;
  const [venue, rate = ""] = marketCardSubtitle(known, symbol).split(" · ");
  if (/borrow/i.test(rate)) return `${venue} borrow rate`;
  if (/supply|lend/i.test(rate)) return `${venue} supply rate`;
  return rate ? `${venue} ${rate} rate` : venue;
};

/** Venue logo for an oracle description, keyed like MarketCardHeader (first word, lowercased). */
export const venueIcon = (description: string | null | undefined): string | undefined => {
  const known = resolved(description);
  return known ? MARKET_IMAGES[known.split(" ")[0].toLowerCase()] : undefined;
};
