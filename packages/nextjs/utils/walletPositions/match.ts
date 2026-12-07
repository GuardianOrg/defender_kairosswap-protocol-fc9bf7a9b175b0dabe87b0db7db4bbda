/**
 * Tie a detected position to a fix-rate market group. Matching is by venue (regex over the
 * reference oracle's description()), asset (swapToken) and side — never by market id — so a
 * newly launched market on a known venue is picked up with no frontend change.
 */
import type { DetectedPosition, PositionSide } from "./types";

/** Which rate a market's reference oracle tracks, derived from its description(). */
export type RateKind = "borrow" | "supply";

// Descriptions seen in the wild: "Aave V3 Ethereum USDC index-TWAR base rate (24h, …)" (a borrow
// index — the deployment is *_usdc_borrow but the text says "base rate"), "Aave V3 Base USDC
// index-TWAR supply rate (12h, …)", "COMPOUND USDC Borrow APR". Anything not explicitly a
// supply/deposit/savings rate is treated as a borrow rate.
const SUPPLY_WORDS = /\b(supply|deposit|lend(?:ing)?|yield|earn|saving[s]?)\b/i;
export const rateKindFromDescription = (description: string | undefined): RateKind =>
  description && SUPPLY_WORDS.test(description) ? "supply" : "borrow";

/** rateType 0 = BUY_FIXED (pay fixed, receive floating), 1 = BUY_FLOATING (receive fixed). */
export const BUY_FIXED = 0;
export const BUY_FLOATING = 1;

/** The minimum a market group must expose for matching. FixRateMarketGroup satisfies it. */
export interface MatchableGroup {
  key: string;
  swapToken: string;
  description?: string;
  rateType: number;
}

/**
 * A borrower paying a variable rate hedges with BUY_FIXED on a borrow index; a supplier earning a
 * variable rate locks it with BUY_FLOATING on a supply index. Any other pairing is not a hedge.
 */
export const sideMatchesGroup = (side: PositionSide, group: MatchableGroup): boolean => {
  const kind = rateKindFromDescription(group.description);
  return side === "debt"
    ? group.rateType === BUY_FIXED && kind === "borrow"
    : group.rateType === BUY_FLOATING && kind === "supply";
};

export const positionMatchesGroup = (position: DetectedPosition, group: MatchableGroup): boolean => {
  if (group.swapToken.toLowerCase() !== position.assetLower) return false;
  const description = group.description ?? "";
  if (!position.venueMatch.test(description)) return false;
  if (position.descriptionMatch && !position.descriptionMatch.test(description)) return false;
  return sideMatchesGroup(position.side, group);
};

/** First group the position can be fixed on, or undefined when the venue/asset/side has no market yet. */
export const findMatchingGroup = <G extends MatchableGroup>(position: DetectedPosition, groups: readonly G[]) =>
  groups.find(g => positionMatchesGroup(position, g));
