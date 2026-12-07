import { updateRateIndex } from "./accrueSwapPayments";
import { swapPositions } from "./buySwap";
import {
  ensureUserPaymentBalance,
  isUserLpInMarket,
  transferCollateralTokenFrom,
  updateCumulativeCollateralRelease,
} from "./helperFunctions";
import { claimCollateralRelease } from "./lpClaimCollateral";
import {
  calculateMarketType0FixedPayment,
  calculateMarketType0FloatingPayment,
  calculateMarketType1FixedPayment,
  calculateMarketType1FloatingPayment,
  calculateNetObligation,
} from "./SwapFormulas";
import {
  LpPosition,
  Market,
  marketIds,
  MarketRole,
  marketPositions,
  CumulativePaymentRecord,
  LpObligationRecord,
  UserPositions,
  userSwaps,
  SwapPosition,
} from "./Types";

const WAD = BigInt(1e18); // Standard WAD precision for all internal math
const SCALE_18 = BigInt(1e18);

/**
 * Supplies payment tokens to the market without settling any obligations
 * @param market The market to supply payment tokens to
 * @param paymentAmount The amount of payment tokens to supply
 * @param userAddress The address of the user supplying payment tokens
 * @returns The amount of tokens successfully transferred
 */
function supplyPayment(market: Market, paymentAmount: bigint, userAddress: string): bigint {
  // Validate inputs
  if (!marketIds[market.id]) throw new Error("Market not created");
  if (paymentAmount <= 0) throw new Error("Zero payment");

  // Transfer payment tokens from user to market
  transferCollateralTokenFrom(market.paymentToken, userAddress, market.id, paymentAmount);

  // Add to market's payment token pool
  market.paymentTokenPool += paymentAmount;

  // Ensure the user's payment token balance exists
  ensureUserPaymentBalance(market, userAddress);

  const userPosition = marketPositions[market.id!]![userAddress]! as UserPositions;

  // Now add to the payment token balance (direct bigint, not object)
  userPosition.paymentTokenBalance! += paymentAmount;

  return paymentAmount;
}

/**
 * Settles a user's obligations using their existing payment token balance
 * and any claimable amounts from counterparties
 * @param market The market to make a payment in
 * @param userAddress The address of the user making the payment
 * @returns Details about the settlement process
 */
function makePayment(
  market: Market,
  userAddress: string,
): {
  obligationBefore: bigint;
  obligationAfter: bigint;
  claimedAmount: bigint;
  amountSettled: bigint;
  collateralReleased: bigint;
} {
  // Validate inputs
  if (!marketIds[market.id]) throw new Error("Market not created");

  // Accrue swap payments to ensure obligations are up to date
  updateRateIndex(market);

  // Get all user's swap positions
  const userSwapIds = userSwaps[market.id]?.[userAddress] || [];
  if (userSwapIds.length === 0) {
    return {
      obligationBefore: 0n,
      obligationAfter: 0n,
      claimedAmount: 0n,
      amountSettled: 0n,
      collateralReleased: 0n,
    };
  }

  // Calculate user's current obligation across all swaps
  const obligationBefore = calculateUserObligation(market, userAddress, true);
  console.log("obligation amount in makePayment function", obligationBefore);

  // If no obligation, nothing to do
  if (obligationBefore <= 0n) {
    return {
      obligationBefore: 0n,
      obligationAfter: 0n,
      claimedAmount: 0n,
      amountSettled: 0n,
      collateralReleased: 0n,
    };
  }

  // Determine if user is an LP
  const isLp = isUserLpInMarket(market, userAddress);

  // Try to claim payments from counterparties
  let claimedAmount = 0n;
  try {
    claimedAmount = claimPayments(market, userAddress, isLp);
  } catch (error) {
    console.warn("Error during claim calculation:", error);
    // Continue with 0 claimable amount if there's an error
  }

  // Ensure user's payment balance exists
  ensureUserPaymentBalance(market, userAddress);

  // Settle the user's obligations across all swaps
  settleUserObligations(market, userAddress);

  // Calculate obligation after settlement by summing individual swap obligations
  let obligationAfter = 0n;
  for (const swapId of userSwapIds) {
    const swap = swapPositions[swapId];
    if (swap) {
      obligationAfter += swap.duePaymentObligation;
    }
  }

  // Calculate amount settled
  const amountSettled = obligationBefore - obligationAfter;

  // Check if any swaps are fully settled and expired (triggers LP collateral release)
  let collateralReleased = 0n;
  const currentTime = BigInt(Math.floor(Date.now() / 1000));

  for (const swapId of userSwapIds) {
    const userSwap = swapPositions[swapId];
    if (!userSwap) continue;

    if (userSwap.duePaymentObligation === 0n) {
      // Check if swap is expired
      const swapExpiry = userSwap.entryTimestamp + userSwap.swapTerm;

      if (currentTime >= swapExpiry) {
        // This swap is fully settled and expired
        console.log(
          `Swap ${swapId} fully settled and expired. Releasing LP collateral: ${userSwap.totalLpCollateralBacking.toString()}`,
        );

        // Trigger LP collateral release via cumulative system
        updateCumulativeCollateralRelease(market, userSwap.totalLpCollateralBacking);

        // NEW: Unlock pool collateral
        if (market.totalPoolCollateralLocked >= userSwap.totalLpCollateralBacking) {
          market.totalPoolCollateralLocked -= userSwap.totalLpCollateralBacking;
        } else {
          console.warn(`Pool collateral tracking mismatch for swap ${swapId}`);
          market.totalPoolCollateralLocked = 0n;
        }

        console.log(`LP collateral released for swap ${swapId}`);
      }
    }
  }

  // Release buyer's collateral for any eligible swaps
  collateralReleased = releaseCollateral(market, userAddress);

  // In makePayment(), after settlement, add these logs:
  console.log("=== DEBUG makePayment collateral release ===");
  console.log("userSwap exists:", !!userSwaps);
  console.log("duePaymentObligation:", userSwaps?.duePaymentObligation?.toString());
  // console.log("swapExpiry:", (userSwaps?.entryTimestamp + userSwaps?.swapTerm)?.toString());
  console.log("totalLpCollateralBacking:", userSwaps?.totalLpCollateralBacking?.toString());
  console.log("=== END DEBUG ===");

  return {
    obligationBefore,
    obligationAfter,
    claimedAmount,
    amountSettled,
    collateralReleased,
  };
}

function settleUserObligations(market: Market, userAddress: string): void {
  // Get the user's payment balance
  const paymentBalance = marketPositions[market.id!]![userAddress]!.paymentTokenBalance || 0n;

  // ADD THIS DEBUG:
  console.log("=== DEBUG settleUserObligations ===");
  console.log("paymentBalance:", paymentBalance.toString());

  // If no payment balance, nothing to do
  if (paymentBalance <= 0n) return;

  // Get all user's swap positions in this market
  const userSwapIds = userSwaps[market.id]?.[userAddress] || [];
  if (userSwapIds.length === 0) return;

  // Determine if the user is an LP (has LP shares)
  const isLp = (marketPositions[market.id][userAddress][MarketRole.LP] as LpPosition)?.marketShares?.[market.id] > 0n;

  // Collect all swaps with due obligations, sorted by urgency (closest to expiration first)
  const swapsWithObligations: Array<{ swapId: string; swap: SwapPosition; obligation: bigint; urgency: bigint }> = [];
  const currentTime = BigInt(Math.floor(Date.now() / 1000));

  for (const swapId of userSwapIds) {
    const userSwap = swapPositions[swapId];
    if (!userSwap || userSwap.duePaymentObligation <= 0n) continue;

    // Calculate urgency (time until expiration)
    const timeUntilExpiry = userSwap.entryTimestamp + userSwap.swapTerm - currentTime;

    swapsWithObligations.push({
      swapId,
      swap: userSwap,
      obligation: userSwap.duePaymentObligation,
      urgency: timeUntilExpiry,
    });
  }

  // Sort by urgency (most urgent first)
  swapsWithObligations.sort((a, b) => Number(a.urgency - b.urgency));

  // Distribute payment across swaps (prioritizing most urgent)
  let remainingPayment = paymentBalance;
  let totalAmountSettled = 0n;

  for (const { swapId, swap } of swapsWithObligations) {
    if (remainingPayment <= 0n) break;

    // Calculate how much to settle for this swap
    const amountToSettle = swap.duePaymentObligation <= remainingPayment ? swap.duePaymentObligation : remainingPayment;

    if (amountToSettle <= 0n) continue;

    // Reduce due obligation for this specific swap
    swap.duePaymentObligation -= amountToSettle;

    // Update remaining payment
    remainingPayment -= amountToSettle;
    totalAmountSettled += amountToSettle;

    console.log(
      `Settled ${amountToSettle.toString()} for swap ${swapId}, remaining obligation: ${swap.duePaymentObligation.toString()}`,
    );
  }

  // Update global payment tracking (same logic as before)
  if (totalAmountSettled > 0n) {
    if (isLp) {
      // When an LP pays, update cumulative index for buyers to claim
      const lpPosition = marketPositions[market.id][userAddress][MarketRole.LP] as LpPosition;
      const lpTotalNotional = lpPosition?.marketShares?.[market.id] || 0n;

      if (lpTotalNotional > 0n && market.totalNotionalAmount > 0n) {
        const paymentPerNotional = (totalAmountSettled * WAD) / market.totalNotionalAmount;
        market.cumulativeLpObligationPerShare += paymentPerNotional;
        recordCumulativeUpdate(market, false);
        market.lpObligationIndex += 1n;
      }
    } else {
      // When a buyer pays, update cumulative index for LPs to claim
      if (market.totalLpShares > 0n) {
        const paymentPerShare = (totalAmountSettled * WAD) / market.totalLpShares;
        market.cumulativePaymentPerShare += paymentPerShare;
        recordCumulativeUpdate(market, true);
        market.paymentIndex += 1n;
      }
    }

    // Reduce payer's payment balance
    (marketPositions[market.id][userAddress] as any).paymentTokenBalance -= totalAmountSettled;
  }
}

/**
 * Claims payments for a user (either LP or buyer)
 * @param market The market to claim from
 * @param userAddress Address of the user
 * @param isLp Whether the user is claiming as an LP (true) or buyer (false)
 * @returns The amount claimed
 */
function claimPayments(market: Market, userAddress: string, isLp: boolean = true): bigint {
  // First, log params for debugging
  console.log(`Claiming payments for ${userAddress}`, {
    isLp,
    marketLpObligationIndex: market.lpObligationIndex.toString(),
    marketPaymentIndex: market.paymentIndex.toString(),
    currentObligationPerShare: market.cumulativeLpObligationPerShare.toString(),
    currentPaymentPerShare: market.cumulativePaymentPerShare.toString(),
  });

  if (isLp) {
    const lpPosition = marketPositions[market.id][userAddress][MarketRole.LP] as LpPosition;

    // Check for valid LP position
    if (!lpPosition || !lpPosition.marketShares || !lpPosition.marketShares[market.id]) {
      console.log("Invalid LP position or no shares");
      return 0n;
    }

    const shareAmount = lpPosition.marketShares[market.id] || 0n;
    if (shareAmount === 0n) {
      console.log("LP has zero shares");
      return 0n;
    }

    // Initialize lastClaimedIndex if it doesn't exist
    if (!lpPosition.lastClaimedIndex) {
      lpPosition.lastClaimedIndex = {};
    }
    const lastClaimedIndex = lpPosition.lastClaimedIndex[market.id] || 0n;

    // Skip if no new claims, but handle index 0 specially
    if (lastClaimedIndex > 0n && lastClaimedIndex >= market.paymentIndex) {
      console.log("LP already claimed up to current index");
      return 0n;
    }

    console.log("LP claim details:", {
      lpShares: shareAmount.toString(),
      lastClaimedIndex: lastClaimedIndex.toString(),
      currentIndex: market.paymentIndex.toString(),
    });

    // Skip if no new claims
    if (lastClaimedIndex >= market.paymentIndex) {
      console.log("LP already claimed up to current index");
      return 0n;
    }

    const paymentShare = calculatePaymentShare(market, shareAmount, lastClaimedIndex, true);
    console.log("LP payment share calculated:", paymentShare.toString());

    // IMPORTANT: Always update the index, even if share is 0
    lpPosition.lastClaimedIndex[market.id] = market.paymentIndex;

    // Credit payment balance
    ensureUserPaymentBalance(market, userAddress);
    (marketPositions[market.id][userAddress] as any).paymentTokenBalance.paymentTokenBalance += paymentShare;

    return paymentShare;
  } else {
    // Buyer specific code - aggregate across all swaps
    const userSwapIds = userSwaps[market.id]?.[userAddress] || [];

    if (userSwapIds.length === 0) {
      console.log("No swap positions found for buyer");
      return 0n;
    }

    let totalNotionalAmount = 0n;
    let oldestLastClaimedIndex = market.lpObligationIndex; // Start with current index

    // First pass: calculate total notional and find oldest unclaimed index
    for (const swapId of userSwapIds) {
      const swapPosition = swapPositions[swapId];
      if (!swapPosition || swapPosition.notionalAmount === 0n) continue;

      totalNotionalAmount += swapPosition.notionalAmount;

      const lastClaimedIndex = swapPosition.lastClaimedLpObligationIndex || 0n;
      if (lastClaimedIndex < oldestLastClaimedIndex) {
        oldestLastClaimedIndex = lastClaimedIndex;
      }
    }

    if (totalNotionalAmount === 0n) {
      console.log("Buyer has zero total notional amount");
      return 0n;
    }

    // Skip if no new claims
    if (oldestLastClaimedIndex >= market.lpObligationIndex) {
      console.log("Buyer already claimed up to current index");
      return 0n;
    }

    console.log("Buyer claim details:", {
      totalNotionalAmount: totalNotionalAmount.toString(),
      oldestLastClaimedIndex: oldestLastClaimedIndex.toString(),
      currentIndex: market.lpObligationIndex.toString(),
    });

    // Calculate payment share based on total notional and oldest unclaimed index
    const paymentShare = calculatePaymentShare(market, totalNotionalAmount, oldestLastClaimedIndex, false);
    console.log("Buyer total payment share calculated:", paymentShare.toString());

    // Update all swaps to current index
    for (const swapId of userSwapIds) {
      const swapPosition = swapPositions[swapId];
      if (swapPosition) {
        swapPosition.lastClaimedLpObligationIndex = market.lpObligationIndex;
      }
    }

    // Credit payment balance
    ensureUserPaymentBalance(market, userAddress);
    (marketPositions[market.id][userAddress] as any).paymentTokenBalance += paymentShare;

    return paymentShare;
  }
}

/**
 * Calculates a user's share of payments based on their share/notional amount
 * @param market The market containing the payments
 * @param amount The user's share (for LP) or notional amount (for buyer)
 * @param lastClaimedIndex The last index at which the user claimed payments
 * @param isLp Whether calculating for an LP (true) or buyer (false)
 * @returns The amount of payments the user can claim
 */
function calculatePaymentShare(market: Market, amount: bigint, lastClaimedIndex: bigint, isLp: boolean = true): bigint {
  // Get the current and last indices based on user type
  const currentIndex = isLp ? market.paymentIndex : market.lpObligationIndex;

  // If this is the first claim or nothing to claim, return 0
  if (lastClaimedIndex >= currentIndex || amount === 0n) {
    return 0n;
  }

  // Get the current cumulative per-share value
  const currentCumulative = isLp ? market.cumulativePaymentPerShare : market.cumulativeLpObligationPerShare;

  // Get the historical cumulative per-share value
  const lastCumulative = getHistoricalCumulativeAtIndex(market, lastClaimedIndex, isLp);

  // Calculate the unclaimed amount per share
  const unclaimedPerShare = currentCumulative - lastCumulative;

  // Calculate the payment share based on user type
  let paymentShare: bigint;
  if (isLp) {
    // Simply multiply by proportion
    paymentShare = (unclaimedPerShare * amount) / WAD;
  } else {
    // Same for buyers
    paymentShare = (unclaimedPerShare * amount) / WAD;
  }

  return paymentShare;
}

/**
 * Retrieves the historical cumulative per-share value at a specific index
 * @param market The market to query
 * @param index The index to look up
 * @param isLp Whether looking up LP payment (true) or LP obligation (false)
 * @returns The cumulative per-share value at that index
 */
function getHistoricalCumulativeAtIndex(market: Market, index: bigint, isLp: boolean = true): bigint {
  // Get the appropriate history and indices based on type
  const history = isLp ? market.cumulativePaymentHistory : market.cumulativeLpObligationHistory;
  const latestIndex = isLp ? market.paymentIndex : market.lpObligationIndex;
  const latestValue = isLp ? market.cumulativePaymentPerShare : market.cumulativeLpObligationPerShare;

  // If no history or invalid index, return 0
  if (!history || history.length === 0) {
    console.log("no history buddy");
    return 0n;
  }

  // If index is before first recorded index, return 0
  if (index < history[0].index) {
    console.log("too early index");
    return 0n;
  }

  // If index is at or after the latest index, return latest value
  if (index >= latestIndex) {
    console.log("latest index");
    return latestValue;
  }

  // Binary search for the closest index
  let left = 0;
  let right = history.length - 1;

  while (left <= right) {
    const mid = Math.floor((left + right) / 2);
    const record = history[mid];

    if (record.index === index) {
      console.log("exact match index");

      // Exact match
      return isLp
        ? (record as CumulativePaymentRecord).cumulativePaymentPerShare
        : (record as LpObligationRecord).cumulativeLpObligationPerShare;
    } else if (record.index < index) {
      // Look in right half
      left = mid + 1;
    } else {
      // Look in left half
      right = mid - 1;
    }
  }

  // If we didn't find an exact match, use the closest previous record
  if (right >= 0) {
    const record = history[right];
    return isLp
      ? (record as CumulativePaymentRecord).cumulativePaymentPerShare
      : (record as LpObligationRecord).cumulativeLpObligationPerShare;
  }

  // Fallback to 0 if no suitable record found
  return 0n;
}

/**
 * Records a new cumulative per-share value in the market's history
 * @param market The market to update
 * @param isLp Whether recording LP payment (true) or LP obligation (false)
 */

function recordCumulativeUpdate(market: Market, isLp: boolean = true): void {
  // Get the appropriate history and values based on type
  const history = isLp ? market.cumulativePaymentHistory : market.cumulativeLpObligationHistory;
  const index = isLp ? market.paymentIndex + 1n : market.lpObligationIndex + 1n;
  const value = isLp ? market.cumulativePaymentPerShare : market.cumulativeLpObligationPerShare;

  // Create the history array if it doesn't exist yet
  if (!history) {
    if (isLp) {
      market.cumulativePaymentHistory = [];
    } else {
      market.cumulativeLpObligationHistory = [];
    }
  }

  if (isLp) {
    const paymentRecord: CumulativePaymentRecord = {
      index: index,
      timestamp: BigInt(Math.floor(Date.now() / 1000)),
      cumulativePaymentPerShare: value,
    };
    market.cumulativePaymentHistory.push(paymentRecord);
  } else {
    const obligationRecord: LpObligationRecord = {
      index: index,
      timestamp: BigInt(Math.floor(Date.now() / 1000)),
      cumulativeLpObligationPerShare: value,
    };
    market.cumulativeLpObligationHistory.push(obligationRecord);
  }
}

/**
 * Calculates a user's current payment obligation based on market indices
 * Updates the duePaymentObligation only when appropriate (swap expired or payment term reached)
 * @param market The market containing the swap
 * @param userAddress Address of the user whose obligation is being calculated
 * @returns The calculated obligation amount (regardless of whether duePaymentObligation was updated)
 */
export function calculateUserObligation(market: Market, userAddress: string, swapExpired: boolean = false): bigint {
  // Get all user's swap positions in this market
  const userSwapIds = userSwaps[market.id]?.[userAddress] || [];
  if (userSwapIds.length === 0) return 0n;

  let totalObligation = 0n;

  // Calculate obligations for each swap
  for (const swapId of userSwapIds) {
    const swapPosition = swapPositions[swapId];
    if (!swapPosition) continue;

    // Get current timestamp
    const currentTimestamp = BigInt(Math.floor(Date.now() / 1000));

    // Determine if user is an LP (has LP shares)
    const isLp = isUserLpInMarket(market, userAddress);

    // Notional amount for this position
    const notionalAmount = swapPosition.notionalAmount;
    if (notionalAmount === 0n) continue;

    const timeElapsed = swapExpired
      ? swapPosition.swapTerm // Use exact swap term for due obligations
      : currentTimestamp - swapPosition.entryTimestamp; // Real elapsed time for pending

    // Calculate fixed and floating payments based on market type and user role
    let fixedPayment = 0n;
    let floatingPayment = 0n;

    if (market.rateType === 0) {
      // Market Type 0 (LP Sells Fixed, Buyer Pays Fixed)
      if (!isLp) {
        // Buyer pays fixed
        fixedPayment = calculateMarketType0FixedPayment(notionalAmount, swapPosition.swapRate, timeElapsed);
      } else {
        // LP pays floating
        floatingPayment = calculateMarketType0FloatingPayment(
          notionalAmount,
          swapPosition.entryFloatingIndex,
          market.cumulativeFloatingIndex,
        );
      }
    } else {
      // Market Type 1 (LP Sells Floating, Buyer Pays Floating)
      if (!isLp) {
        // Buyer pays floating
        floatingPayment = calculateMarketType1FloatingPayment(
          notionalAmount,
          swapPosition.entryFloatingIndex,
          market.cumulativeFloatingIndex,
        );
      } else {
        // LP pays fixed
        fixedPayment = calculateMarketType1FixedPayment(notionalAmount, market.baseSwapRateOracle, timeElapsed);
      }
    }

    // Calculate net obligation
    let netObligation = calculateNetObligation(fixedPayment, floatingPayment);

    // For LP payments, scale by their market share percentage
    if (isLp) {
      const lpMarketShare =
        (marketPositions[market.id][userAddress][MarketRole.LP] as LpPosition)?.marketShares?.[market.id] || 0n;
      const totalLpShares = market.totalLpShares;

      // Calculate share percentage
      const sharePercentage = totalLpShares > 0n ? (lpMarketShare * SCALE_18) / totalLpShares : 0n;

      // Adjust obligation proportionally
      netObligation = (netObligation * sharePercentage) / SCALE_18;
    }

    // Determine if user actually owes money based on market type and role
    let owes = false;
    if (
      (market.rateType === 0 && !isLp && fixedPayment > floatingPayment) ||
      (market.rateType === 0 && isLp && floatingPayment > fixedPayment) ||
      (market.rateType === 1 && !isLp && floatingPayment > fixedPayment) ||
      (market.rateType === 1 && isLp && fixedPayment > floatingPayment)
    ) {
      owes = true;
    }

    // Only update duePaymentObligation if the user owes AND conditions are met
    if (owes) {
      const swapExpiry = swapPosition.entryTimestamp + swapPosition.swapTerm;

      // Check if swap has expired
      const isExpired = currentTimestamp >= swapExpiry;

      // Update duePaymentObligation if swap has expired
      if (isExpired) {
        swapPosition.pendingPaymentObligation = 0n; // Reset pending
        swapPosition.duePaymentObligation = netObligation;

        // Update entry indices to current to avoid double-counting
        swapPosition.entryFixedIndex = market.cumulativeFixedIndex;
        swapPosition.entryFloatingIndex = market.cumulativeFloatingIndex;

        totalObligation += swapPosition.duePaymentObligation;
      } else {
        // If no payment is due yet, track as pending
        swapPosition.pendingPaymentObligation = netObligation;
        totalObligation += netObligation;
      }
    }
  }

  return totalObligation;
}

/**
 * Attempts to release collateral for a user if their swap is fully settled and expired
 * For buyers: releases collateral from their individual swap position
 * For LPs: uses the cumulative collateral release system
 * @param market The market containing the swap
 * @param userAddress The user's address
 * @returns The amount of collateral released, or 0 if none
 */
function releaseCollateral(market: Market, userAddress: string): bigint {
  // Determine if user is an LP
  const isLp = isUserLpInMarket(market, userAddress);

  if (isLp) {
    // LPs use the new cumulative collateral release system
    return claimCollateralRelease(market, userAddress);
  } else {
    // Buyers use individual swap position collateral release for each eligible swap

    // Get all user's swap positions in this market
    const userSwapIds = userSwaps[market.id]?.[userAddress] || [];
    if (userSwapIds.length === 0) return 0n;

    let totalCollateralReleased = 0n;
    const currentTime = BigInt(Math.floor(Date.now() / 1000));

    // Get the buyer's position
    const buyerPosition = marketPositions[market.id][userAddress][MarketRole.Buyer];
    if (!buyerPosition) {
      console.error(`Failed to get buyer position for ${userAddress}`);
      return 0n;
    }

    // Check each swap for collateral release eligibility
    for (const swapId of userSwapIds) {
      const userSwap = swapPositions[swapId];
      if (!userSwap || userSwap.collateralBalance === 0n) continue;

      // Only release if there are no remaining obligations
      if (userSwap.duePaymentObligation > 0n) continue;

      // Check if swap is expired
      const swapExpiry = userSwap.entryTimestamp + userSwap.swapTerm;
      if (currentTime < swapExpiry) continue;

      // Release collateral from this swap to buyer position
      const collateralFromThisSwap = userSwap.collateralBalance;
      buyerPosition.collateralBalance += collateralFromThisSwap;
      userSwap.collateralBalance = 0n; // Set swap collateral to zero after transfer

      totalCollateralReleased += collateralFromThisSwap;

      console.log(
        `Released ${collateralFromThisSwap.toString()} buyer collateral from swap ${swapId} to position for ${userAddress}`,
      );
    }

    if (totalCollateralReleased > 0n) {
      console.log(`Total buyer collateral released: ${totalCollateralReleased.toString()} for ${userAddress}`);
    }

    return totalCollateralReleased;
  }
}

export { supplyPayment, claimPayments, makePayment, releaseCollateral };

// Our payment tracking system uses a pool-based approach with a cumulative payment
// per share mechanism, inspired by DeFi protocols. When users make payments on their
// swap obligations, the amount is added to the market's payment pool and increases
// the market's cumulative payment per share value, which is recorded in a timestamped
// history. LPs can claim their portion of payments based on the difference between the
//  current cumulative value and the value at their last claim, multiplied by their
//  share in the market. This creates an accounting system that efficiently maps payments
//  to the appropriate LPs without requiring individual payment tracking per swap.
// This structure was chosen because it scales efficiently to markets with many LPs (10-100)
//  per swap and hundreds of thousands of swaps. The implementation is highly gas-efficient
//  with O(1) complexity for adding payments and O(log n) for claims, regardless of the
//  number of swaps or LPs. It also enables precise accounting that ensures LPs receive
//  payments proportional to their contribution while maintaining a clear audit trail. The
// binary search for historical values balances storage efficiency with accurate distribution,
//  making this approach ideal for high-volume interest rate swap markets.

// For buyers, the payment process is more straightforward and individualized. When a buyer
//  supplies payment tokens, they're first added to their personal payment token balance,
//  which is then automatically used to settle any due obligations on their specific swap
// positions. Unlike LPs who receive payments from a shared pool based on their proportional
//  market share, buyers make direct payments against their personal obligations and don't
// participate in the pooled payment distribution system. This design ensures buyers are only
//  responsible for their own swap obligations while giving them the convenience of a single
// payment balance that can automatically settle multiple positions as needed.
