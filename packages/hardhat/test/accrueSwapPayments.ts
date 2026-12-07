import { calculateCurrentFixedIndex, calculateNewRateIndex } from "./SwapFormulas";
import { Market } from "./Types";

/**
 * Simplified accrueSwapPayments function that focuses on essential index updates
 * and efficient payment distribution tracking.
 *
 * Removes redundant market-level obligation calculations while preserving
 * the scalable cumulative per-share payment distribution system.
 *
 * @param market The market to update indices and payment tracking for
 * @returns boolean indicating if any updates occurred
 */
export function updateRateIndex(market: Market): boolean {
  // Get current timestamp
  const currentTimestamp = BigInt(Math.floor(Date.now() / 1000));

  // Calculate time elapsed since last update
  const elapsed = currentTimestamp - market.lastUpdate;

  // If no time has elapsed, return early
  if (elapsed === 0n) return false;

  // ===== Update Rate Indices =====
  const currentFloatingRate = BigInt(30000);
  // Update floating rate index (critical for floating rate calculations)
  const newFloatingIndex = calculateNewRateIndex(market.cumulativeFloatingIndex, currentFloatingRate, elapsed);

  // Update fixed rate index (kept for consistency, though individual fixed payments use direct calculation)
  const newFixedIndex = calculateCurrentFixedIndex(
    market.cumulativeFixedIndex,
    0n, // Fixed rate index uses 0 as no weighted average is tracked
    elapsed,
  );

  // Update market indices
  market.cumulativeFloatingIndex = newFloatingIndex;
  market.cumulativeFixedIndex = newFixedIndex;

  // ===== Update Market State =====

  // Update market's last update timestamp
  market.lastUpdate = currentTimestamp;

  return true;
}
