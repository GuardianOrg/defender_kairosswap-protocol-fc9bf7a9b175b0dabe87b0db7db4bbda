/**
 * Utility functions for calculating yield and APR on leveraged positions
 */

/**
 * Calculate yield (ROI for swap term duration) on user's collateral
 * Formula: leverage * spreadDecimal * (swapTerm / seconds in year)
 * This gives the actual ROI over the swap term on the user's collateral
 *
 * @param leverage - Leverage ratio (e.g., 1000 for 1000x)
 * @param spreadValue - Spread in percentage points (e.g., 0.17 for 0.17%)
 * @param swapTerm - Swap term in seconds
 * @returns Yield as a decimal (e.g., 0.0326 for 3.26%)
 */
export const calculateYield = (
  leverage: number | null,
  spreadValue: number | null,
  swapTerm: bigint | number | null,
): number | null => {
  if (leverage === null || spreadValue === null || !swapTerm) {
    return null;
  }

  const SECONDS_IN_YEAR = 365 * 24 * 60 * 60; // 31,536,000 seconds
  const swapTermNumber = typeof swapTerm === "bigint" ? Number(swapTerm) : swapTerm;

  // spreadValue is in percentage points (e.g., 0.17 for 0.17%)
  // We earn the spread on the full leveraged amount, so multiply by leverage
  return leverage * (spreadValue / 100) * (swapTermNumber / SECONDS_IN_YEAR);
};

/**
 * Calculate APR based on user's collateral ROI
 * Formula: (Yield over term) × (365 days / swap term in days)
 * This shows the annualized return on the user's actual collateral deposit
 *
 * @param yieldValue - Yield over the swap term as a decimal
 * @param swapTerm - Swap term in seconds
 * @returns APR as a decimal (e.g., 1.70 for 170%)
 */
export const calculateAPR = (yieldValue: number | null, swapTerm: bigint | number | null): number | null => {
  if (yieldValue === null || !swapTerm) {
    return null;
  }

  const swapTermNumber = typeof swapTerm === "bigint" ? Number(swapTerm) : swapTerm;
  // Annualize the term yield
  return (yieldValue * (365 * 24 * 60 * 60)) / swapTermNumber;
};

/**
 * Format a decimal value as a percentage string
 *
 * @param value - Decimal value (e.g., 0.0326 for 3.26%)
 * @param options - Intl.NumberFormat options
 * @returns Formatted percentage string (e.g., "3.26%")
 */
export const formatAsPercentage = (
  value: number | null,
  options: Intl.NumberFormatOptions = {
    style: "percent",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  },
): string | null => {
  if (value === null) {
    return null;
  }

  return new Intl.NumberFormat("en-US", options).format(value);
};

/**
 * Calculate both yield and APR in one function
 *
 * @param leverage - Leverage ratio
 * @param spreadValue - Spread in percentage points
 * @param swapTerm - Swap term in seconds
 * @returns Object with yield and APR values and formatted strings
 */
export const calculateYieldAndAPR = (
  leverage: number | null,
  spreadValue: number | null,
  swapTerm: bigint | number | null,
) => {
  const yieldValue = calculateYield(leverage, spreadValue, swapTerm);
  const aprValue = calculateAPR(yieldValue, swapTerm);

  return {
    yieldValue,
    aprValue,
    yieldFormatted: formatAsPercentage(yieldValue),
    aprFormatted: formatAsPercentage(aprValue),
  };
};

/**
 * Calculate profit in dollars for a specific rate difference scenario
 *
 * @param collateralAmount - User's collateral in dollars
 * @param leverage - Leverage ratio
 * @param rateDifference - Rate difference in percentage points (e.g., 1 for 1%)
 * @param swapTerm - Swap term in seconds
 * @returns Profit in dollars
 */
export const calculateProfitAtRateDifference = (
  collateralAmount: number,
  leverage: number | null,
  rateDifference: number,
  swapTerm: bigint | number | null,
): number | null => {
  if (leverage === null || !swapTerm || collateralAmount === 0) {
    return null;
  }

  const SECONDS_IN_YEAR = 365 * 24 * 60 * 60;
  const swapTermNumber = typeof swapTerm === "bigint" ? Number(swapTerm) : swapTerm;

  // Calculate the profit as a percentage of collateral
  // leverage * (rateDifference / 100) * (swapTerm / year)
  const profitPercentage = leverage * (rateDifference / 100) * (swapTermNumber / SECONDS_IN_YEAR);

  // Convert to dollar profit
  return collateralAmount * profitPercentage;
};
