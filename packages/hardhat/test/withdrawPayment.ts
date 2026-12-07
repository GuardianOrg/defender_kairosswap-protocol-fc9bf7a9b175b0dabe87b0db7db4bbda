import { swapPositions } from "./buySwap";
import { ensureUserPaymentBalance, transferTokensToUser } from "./helperFunctions";
import { Market, marketIds, marketPositions, userSwaps } from "./Types";

/**
 * Allows a user to withdraw tokens from their payment token balance
 * @param market The market to withdraw from
 * @param userAddress The address of the user
 * @param amount The specific amount to withdraw
 * @param fullAmount Whether to withdraw the full available balance (overrides amount if true)
 * @returns The actual amount withdrawn
 * @throws Error if the user has unpaid obligations or insufficient balance
 */
export function withdrawPayment(
  market: Market,
  userAddress: string,
  amount: bigint,
  fullAmount: boolean = false,
): bigint {
  // Validate inputs
  if (!marketIds[market.id]) throw new Error("Market not created");
  if (amount < 0n) throw new Error("Invalid withdrawal amount");
  if (!fullAmount && amount === 0n) throw new Error("Withdrawal amount cannot be zero");

  // Ensure user payment balance exists
  ensureUserPaymentBalance(market, userAddress);

  // Get user's payment balance
  const userPaymentBalance = marketPositions[market.id][userAddress].paymentTokenBalance || 0n;

  // Check if user has any payment obligations across all their swaps
  let hasDueObligations = false;

  // Get all user's swap positions in this market
  const userSwapIds = userSwaps[market.id]?.[userAddress] || [];

  for (const swapId of userSwapIds) {
    const swap = swapPositions[swapId];
    if (swap && swap.duePaymentObligation > 0n) {
      hasDueObligations = true;
      break;
    }
  }

  // Don't allow withdrawal if user has unpaid obligations
  //   TODO: allow user to withdraw difference of their balance and unpaid obligations
  if (hasDueObligations) {
    throw new Error("Cannot withdraw with unpaid obligations. Make payment first");
  }

  // Determine withdrawal amount based on fullAmount flag
  const withdrawalAmount = fullAmount ? userPaymentBalance : amount;

  // Check if user has sufficient balance
  if (withdrawalAmount > userPaymentBalance) {
    throw new Error("Insufficient payment token balance");
  }

  // Update user's payment balance
  marketPositions[market.id!][userAddress].paymentTokenBalance! -= withdrawalAmount;

  // Update market's payment token pool
  market.paymentTokenPool -= withdrawalAmount;

  // In a real implementation, transfer tokens from market to user here
  transferTokensToUser(market.paymentToken, market.id, userAddress, withdrawalAmount);

  console.log(`Withdrew ${withdrawalAmount.toString()} tokens for ${userAddress} from market ${market.id}`);

  return withdrawalAmount;
}
