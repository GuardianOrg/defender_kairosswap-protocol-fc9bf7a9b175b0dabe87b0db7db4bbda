-- Add `lp_collateral` — total LP supply for the market — alongside the
-- existing `available_liquidity`. Both come from on-chain accessors per
-- tick:
--   * lp_collateral       = pool.totalCollateral (from getPoolMetrics)
--   * available_liquidity = calculateAvailableLiquidity(
--                             totalLPAvailableCollateral,
--                             baseRate, swapTerm, leverageMultiplier)
--
-- Pre-existing rows had available_liquidity defaulted to 0 (the post-#814
-- lambda never wrote it). No backfill — the new lambda overwrites both on
-- the next active-market tick.

ALTER TABLE `swap_market_history`
  ADD COLUMN `lp_collateral` decimal(30,18) DEFAULT 0 AFTER `available_liquidity`;
