import { updateRateIndex } from "./accrueSwapPayments";
import { transferCollateralTokenFrom } from "./helperFunctions";
import { calculateAvailableLiquidity } from "./SwapFormulas";
import { marketIds, Market, MarketRole, BuyerPosition, LpPosition, UserPositions } from "./Types";

// Initialize the marketPositions object globally (lowercase m, plural)
/**
 * Supplies collateral to a specified market
 * @param {string} marketId - The ID of the market to supply collateral to
 * @param {bigint} collateralAmount - The amount of collateral to supply
 * @param {string} address - The address of the user supplying collateral
 * @returns {boolean} - Returns true if the operation was successful
 * @throws {Error} - Throws an error if the market doesn't exist or if collateralAmount is invalid
 */
function supplyCollateral(
  market: Market,
  marketPositions: Record<string, Record<string, UserPositions>>,
  collateralAmount: bigint,
  userAddress: string,
  role: MarketRole,
): void {
  // Validate inputs
  if (!marketIds[market.id]) throw new Error("Market not created");
  if (collateralAmount <= 0) throw new Error("Zero assets");

  // Accrue swap payments
  updateRateIndex(market);

  // Create market entry if needed
  if (!marketPositions[market.id]) {
    marketPositions[market.id] = {};
  }

  // Create user entry if needed
  if (!marketPositions[market.id][userAddress]) {
    marketPositions[market.id][userAddress] = {};
  }

  // Create or get the position for this role
  if (!marketPositions[market.id][userAddress][role]) {
    // Create appropriate position type based on role
    if (role === MarketRole.Buyer) {
      marketPositions[market.id][userAddress][role] = new BuyerPosition();
    } else {
      marketPositions[market.id][userAddress][role] = new LpPosition();
    }
  }

  // Get the position
  const position = marketPositions[market.id][userAddress][role];

  // Add the collateral directly
  position!.collateralBalance += collateralAmount;

  // For LP role, update market liquidity (happens on every LP collateral supply)
  if (role === MarketRole.LP) {
    console.log(
      "additionalLiquidity inputs",
      collateralAmount,
      market.baseSwapRateOracle,
      market.swapTerm,
      market.leverageMultiplier,
    );
    const additionalLiquidity = calculateAvailableLiquidity(
      collateralAmount,
      market.baseSwapRateOracle,
      market.swapTerm,
      market.leverageMultiplier,
    );
    console.log("available liquidity value", additionalLiquidity);
    market.availableLiquidity += additionalLiquidity;
  }

  // Transfer tokens
  transferCollateralTokenFrom(market.collateralToken, userAddress, market.id, collateralAmount);
}

export { supplyCollateral };
