-- Represent invalid oracle reads in `swap_market_history` as NULL instead of
-- the legacy 0 sentinel. Rates are signed (int256 on-chain) and can be
-- negative or cross zero, so 0 is a legitimate sampled value and must not
-- double as "no data". The get_swap_market_data lambda now writes NULL when
-- an oracle read reports invalid; consumers (chart, averaging) render/skip
-- NULL as a gap.
--
-- Note: MODIFY rebuilds the table (millions of rows) — expect this migration
-- to take a while.

ALTER TABLE `swap_market_history`
  MODIFY COLUMN `reference_rate` double NULL DEFAULT NULL,
  MODIFY COLUMN `base_rate` double NULL DEFAULT NULL,
  MODIFY COLUMN `risk_premium_rate` double NULL DEFAULT NULL;

-- One-time cleanup: in practice every existing 0 in reference_rate/base_rate
-- is the old invalid-read sentinel (validity-gated reads were coerced to
-- "0"), so convert them to NULL. This also catches longer-timeframe rows
-- whose lookback window contained only sentinel samples (average = exactly 0).
-- risk_premium_rate is left alone: 0 there is a real value (markets without a
-- premium oracle).
UPDATE `swap_market_history` SET `reference_rate` = NULL WHERE `reference_rate` = 0;
UPDATE `swap_market_history` SET `base_rate` = NULL WHERE `base_rate` = 0;
