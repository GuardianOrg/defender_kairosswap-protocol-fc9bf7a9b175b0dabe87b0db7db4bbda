import { LpPosition, Market, marketPositions, MarketRole } from "./Types";

const WAD = BigInt(1e18); // Standard WAD precision for all internal math

/**
 * Allows LPs to claim released collateral from expired swaps
 * @param market The market to claim from
 * @param lpAddress Address of the LP
 * @returns The amount of collateral claimed
 */
export function claimCollateralRelease(market: Market, lpAddress: string): bigint {
  const lpPosition = marketPositions[market.id][lpAddress][MarketRole.LP] as LpPosition;

  // Check for valid LP position
  if (!lpPosition || !lpPosition.marketShares || !lpPosition.marketShares[market.id]) {
    return 0n;
  }

  const shareAmount = lpPosition.marketShares[market.id] || 0n;
  if (shareAmount === 0n) return 0n;

  // Initialize lastClaimedCollateralIndex if it doesn't exist
  if (!lpPosition.lastClaimedCollateralIndex) {
    lpPosition.lastClaimedCollateralIndex = {};
  }
  const lastClaimedIndex = lpPosition.lastClaimedCollateralIndex[market.id] || 0n;

  // Skip if no new releases
  if (lastClaimedIndex >= market.collateralReleaseIndex) {
    return 0n;
  }

  // Calculate collateral release share
  const collateralShare = calculateCollateralReleaseShare(market, shareAmount, lastClaimedIndex);

  // Update the claimed index
  lpPosition.lastClaimedCollateralIndex[market.id] = market.collateralReleaseIndex;

  // Add released collateral back to LP's available balance
  lpPosition.collateralBalance += collateralShare;

  console.log("=== DEBUG claimCollateralRelease ===");
  console.log("market.collateralReleaseIndex:", market.collateralReleaseIndex.toString());
  console.log(
    "market.cumulativeReleasableCollateralPerShare:",
    market.cumulativeReleasableCollateralPerShare.toString(),
  );
  console.log("LP shares:", lpPosition.marketShares[market.id]?.toString());
  console.log("=== END DEBUG ===");
  return collateralShare;
}

/**
 * Calculates LP's share of collateral releases based on their market shares
 * @param market The market containing the releases
 * @param shareAmount The LP's share amount
 * @param lastClaimedIndex The last index at which the LP claimed releases
 * @returns The amount of collateral the LP can claim
 */
export function calculateCollateralReleaseShare(market: Market, shareAmount: bigint, lastClaimedIndex: bigint): bigint {
  const currentCumulative = market.cumulativeReleasableCollateralPerShare;

  // If this is the first claim (index 0), use full current value
  let lastCumulative: bigint;
  if (lastClaimedIndex === 0n) {
    lastCumulative = 0n;
  } else {
    lastCumulative = getHistoricalCollateralReleaseAtIndex(market, lastClaimedIndex);
  }

  const unclaimedPerShare = currentCumulative - lastCumulative;
  const collateralShare = (unclaimedPerShare * shareAmount) / WAD;

  return collateralShare;
}

/**
 * Retrieves the historical cumulative collateral release value at a specific index
 * @param market The market to query
 * @param index The index to look up
 * @returns The cumulative release value at that index
 */
export function getHistoricalCollateralReleaseAtIndex(market: Market, index: bigint): bigint {
  const history = market.cumulativeCollateralReleaseHistory;
  const latestIndex = market.collateralReleaseIndex;
  const latestValue = market.cumulativeReleasableCollateralPerShare;

  // If no history or invalid index, return 0
  if (!history || history.length === 0) {
    return 0n;
  }

  // If index is before first recorded index, return 0
  if (index < history[0].index) {
    return 0n;
  }

  // If index is at or after the latest index, return latest value
  if (index >= latestIndex) {
    return latestValue;
  }

  // Binary search for the closest index
  let left = 0;
  let right = history.length - 1;

  while (left <= right) {
    const mid = Math.floor((left + right) / 2);
    const record = history[mid];

    if (record.index === index) {
      return record.cumulativeReleasableCollateralPerShare;
    } else if (record.index < index) {
      left = mid + 1;
    } else {
      right = mid - 1;
    }
  }

  // If we didn't find an exact match, use the closest previous record
  if (right >= 0) {
    return history[right].cumulativeReleasableCollateralPerShare;
  }

  return 0n;
}
