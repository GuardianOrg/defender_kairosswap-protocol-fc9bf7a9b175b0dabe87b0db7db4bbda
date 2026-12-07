/**
 * Calculate pool utilization as a decimal (0-1).
 * utilization = lockedCollateral / totalCollateral
 */
export function calculateUtilization(lockedCollateral: bigint, totalCollateral: bigint): number {
  if (totalCollateral === 0n) return 0;
  return Number(lockedCollateral) / Number(totalCollateral);
}
