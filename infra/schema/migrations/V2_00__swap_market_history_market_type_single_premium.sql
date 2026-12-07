-- Collapse `risk_premium_buy_fixed` + `risk_premium_buy_variable` into a
-- single `risk_premium_rate` column, and add an explicit `market_type` enum
-- so consumers don't have to infer the side from "which premium column is
-- non-zero". Previously every market emitted one row with one of the two
-- split columns populated and the other left at 0, which both wasted
-- storage and forced JOIN-by-correspondingMarketId reasoning for charts.

-- New columns. market_type is nullable: legacy rows that pre-date the
-- split-premium era (where both columns were defaulted to 0) can't be
-- attributed to a side from the data alone, so they stay NULL rather than
-- carrying an incorrect default. New rows from the lambda will always have
-- a value.
ALTER TABLE `swap_market_history`
  ADD COLUMN `market_type` enum('buy_fix','buy_var') NULL AFTER `market_id`,
  ADD COLUMN `risk_premium_rate` double NOT NULL DEFAULT 0 AFTER `base_rate`;

-- Backfill: rows where exactly one of the split-premium columns is
-- non-zero are unambiguous; copy the non-zero value into risk_premium_rate
-- and tag the market_type accordingly. Rows where both are 0 stay
-- risk_premium_rate=0 / market_type=NULL — the new lambda will overwrite
-- on the next tick for active markets.
UPDATE `swap_market_history`
   SET `market_type` = 'buy_fix',
       `risk_premium_rate` = `risk_premium_buy_fixed`
 WHERE `risk_premium_buy_fixed` > 0;

UPDATE `swap_market_history`
   SET `market_type` = 'buy_var',
       `risk_premium_rate` = `risk_premium_buy_variable`
 WHERE `risk_premium_buy_variable` > 0;

-- Drop the now-redundant split columns.
ALTER TABLE `swap_market_history`
  DROP COLUMN `risk_premium_buy_fixed`,
  DROP COLUMN `risk_premium_buy_variable`;

-- Index market_type so per-side filtered chart queries stay efficient.
ALTER TABLE `swap_market_history`
  ADD INDEX `market_type_idx` (`market_type`);
