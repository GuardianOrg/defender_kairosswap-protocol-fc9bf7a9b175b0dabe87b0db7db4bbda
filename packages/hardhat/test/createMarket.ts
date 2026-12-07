import { createMarketParams } from "./Types";

/**
 * Creates a new market object with initial values
 * @param {Object} params - Market creation parameters
 * @param {string} params.priceOracle - Oracle for collateral token price
 * @param {string} params.referenceRateOracle - Oracle for floating rate
 * @param {string} params.forwardCurveOracle - Oracle for forward rates
 * @param {string} params.discountCurveOracle - Oracle for discount rates
 * @param {string} params.collateralToken - Token used as collateral
 * @param {string} params.paymentToken - Token used for payments
 * @param {bigint} params.leverageMultiplier - Liquidation threshold (as percentage, e.g. 8500n = 85%)
 * @param {bigint} params.swapTerm - Duration of swaps in this market (seconds)
 * @param {number} params.rateType - Market type (0 = sell floating, buy fixed, 1 = sell fixed, buy floating)
 * @param {bigint} params.feeSpread - Fee spread in basis points (i.e. .1% = 10000n)
 * @param {string} params.baseSwapRateOracle - orace for base swap rate
 * @param {string} [marketId] - Optional market ID, will generate UUID if not provided
 * @returns {Object} New market object
 */
function createMarket(params: createMarketParams, marketId = null) {
  // Generate unique ID if not provided
  const id = marketId || generateMarketId();

  // Get current timestamp
  const now = BigInt(Math.floor(Date.now() / 1000));

  // Create market object with all required properties
  const market = {
    // Unique identifier
    id,

    // Original creation parameters
    priceOracle: params.priceOracle,
    referenceRateOracle: params.referenceRateOracle,
    forwardCurveOracle: params.forwardCurveOracle,
    discountCurveOracle: params.discountCurveOracle,
    collateralToken: params.collateralToken,
    paymentToken: params.paymentToken,
    leverageMultiplier: params.leverageMultiplier,
    swapTerm: params.swapTerm,
    rateType: params.rateType,
    feeSpread: params.feeSpread,
    baseSwapRateOracle: params.baseSwapRateOracle,

    // Indices for payment tracking (initialized to 0)
    cumulativeFixedIndex: 0n,
    cumulativeFloatingIndex: 0n,
    lastUpdate: now,

    // Market size tracking (initialized to 0)
    totalNotionalAmount: 0n,
    availableLiquidity: 0n,

    // Payment pool (initialized to 0)
    paymentTokenPool: 0n,
    cumulativePaymentPerShare: 0n,
    cumulativePaymentHistory: [],
    paymentIndex: 0n,

    // Payment obligations (initialized)
    cumulativeLpObligationPerShare: 0n,
    cumulativeLpObligationHistory: [],
    lpObligationIndex: 0n,
    totalLpShares: 0n,

    // Cumulative collateral release tracking (initialized)
    cumulativeReleasableCollateralPerShare: 0n,
    cumulativeCollateralReleaseHistory: [],
    collateralReleaseIndex: 0n,

    totalPoolCollateralLocked: 0n,
  };

  return market;
}

/**
 * Generates a unique market ID (simple implementation)
 * In production, you might want to use a more robust UUID library
 * @returns {string} Unique market identifier
 */
function generateMarketId() {
  return "market_" + Date.now() + "_" + Math.random().toString(36).substr(2, 9);
}

// Export the function if using modules
export { createMarket, generateMarketId };
