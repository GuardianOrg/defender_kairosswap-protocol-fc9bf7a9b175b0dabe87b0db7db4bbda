import { transferTokensToUser } from "./helperFunctions";
import { calculateAvailableLiquidity } from "./SwapFormulas";
import { LpPosition, Market, marketIds, marketPositions, MarketRole } from "./Types";

/**
 * Allows a user to withdraw collateral from their position
 * @param market The market to withdraw from
 * @param userAddress The address of the user
 * @param amount The specific amount to withdraw
 * @param fullAmount Whether to withdraw the full available collateral (overrides amount if true)
 * @param role The role (Buyer or LP) to withdraw collateral from
 * @returns The actual amount withdrawn
 * @throws Error if the user has active swaps or insufficient collateral
 */
export function withdrawCollateral(
  market: Market,
  userAddress: string,
  amount: bigint,
  fullAmount: boolean = false,
  role: MarketRole,
): bigint {
  // Validate inputs
  if (!marketIds[market.id]) throw new Error("Market not created");
  if (amount < 0n) throw new Error("Invalid withdrawal amount");
  if (!fullAmount && amount === 0n) throw new Error("Withdrawal amount cannot be zero");

  // Check if user has position in the specified role
  if (!marketPositions[market.id]?.[userAddress]?.[role]) {
    throw new Error(`User does not have a ${role === MarketRole.LP ? "LP" : "Buyer"} position`);
  }

  // Get user's position for the specified role
  const userPosition = marketPositions[market.id]?.[userAddress]?.[role];
  if (!userPosition) {
    throw new Error(`User does not have a ${role === MarketRole.LP ? "LP" : "Buyer"} position`);
  }

  // Get user's available collateral
  const availableCollateral = userPosition.collateralBalance || 0n;

  let withdrawalAmount: bigint;

  // For LP withdrawals, check pool collateral locking
  if (role === MarketRole.LP) {
    // Calculate LP's share of total pool collateral
    const totalPoolCollateral = Object.values(marketPositions[market.id] || {}).reduce((sum, user) => {
      const lpPos = user[MarketRole.LP] as LpPosition;
      return sum + (lpPos?.collateralBalance || 0n);
    }, 0n);

    if (totalPoolCollateral > 0n) {
      const lpSharePercentage = (availableCollateral * BigInt(1e18)) / totalPoolCollateral;
      const lpLockedAmount = (lpSharePercentage * (market.totalPoolCollateralLocked || 0n)) / BigInt(1e18);
      const maxWithdrawable = availableCollateral - lpLockedAmount;

      if (maxWithdrawable < 0n) {
        throw new Error("All LP collateral is currently locked backing active swaps");
      }

      // Limit withdrawal to unlocked amount
      const actualWithdrawal = fullAmount ? maxWithdrawable : amount > maxWithdrawable ? maxWithdrawable : amount;

      if (actualWithdrawal <= 0n) {
        throw new Error("No collateral available for withdrawal (locked backing swaps)");
      }

      // Update the withdrawal amount to respect locking
      withdrawalAmount = actualWithdrawal;
    } else {
      withdrawalAmount = fullAmount ? availableCollateral : amount;
    }
  } else {
    // Buyer withdrawals use existing logic
    withdrawalAmount = fullAmount ? availableCollateral : amount;
  }

  console.log("available collateral", availableCollateral, withdrawalAmount);

  // Check if user has sufficient collateral
  if (withdrawalAmount > availableCollateral) {
    console.log("Insufficient collateral balance for withdrawal");
    throw new Error("Insufficient collateral balance");
  }

  // Update user's collateral balance
  userPosition.collateralBalance -= withdrawalAmount;

  // If LP is withdrawing, update market's available liquidity
  if (role === MarketRole.LP) {
    console.log("Initial market liquidity:", market.availableLiquidity.toString());
    const liquidityDecrease = calculateAvailableLiquidity(
      withdrawalAmount,
      market.baseSwapRateOracle,
      market.swapTerm,
      market.leverageMultiplier,
    );
    console.log("Withdraw amount:", withdrawalAmount.toString());
    console.log("Parameters for liquidity calculation:", {
      amount: withdrawalAmount.toString(),
      rate: market.baseSwapRateOracle.toString(),
      term: market.swapTerm.toString(),
      threshold: market.leverageMultiplier.toString(),
    });
    console.log("liquidity decrease:", liquidityDecrease.toString());
    // Decrease market's available liquidity
    // Ensure we don't decrease below zero
    if (market.availableLiquidity > liquidityDecrease) {
      market.availableLiquidity -= liquidityDecrease;
    } else {
      market.availableLiquidity = 0n;
    }

    console.log(`Decreased market liquidity by ${liquidityDecrease.toString()} due to LP collateral withdrawal`);
  }

  // In a real implementation, transfer collateral tokens from market to user here
  transferTokensToUser(market.collateralToken, market.id, userAddress, withdrawalAmount);

  console.log(
    `Withdrew ${withdrawalAmount.toString()} collateral for ${userAddress} from ${role === MarketRole.LP ? "LP" : "Buyer"} position in market ${market.id}`,
  );

  return withdrawalAmount;
}
