-- Bring `swap_market_history` into line with what the data lambda already
-- writes: drops the legacy stored swap_rate (now derived in the API from
-- reference_rate/base_rate + risk_premium_buy_fixed/variable depending on
-- trade side), adds the tenor + per-side risk-premium columns, extends the
-- network enum to include polygon, and adds a tenor-aware chart_queries
-- index. `available_liquidity` is preserved.
--
-- Tenor-agnostic chart pulls (e.g. the existing API route) keep using
-- `idx_chart_queries (market_id, network, timeframe, timestamp DESC)`.
-- The two redundant indexes are dropped:
--   * `idx_timestamp` — exact duplicate of the renamed `timestamp_idx`.
--   * `idx_market_timeframe` — same columns as `idx_chart_queries`, only
--     differs in sort direction; MySQL 8 backward-scans the DESC index
--     for `ORDER BY ... ASC` queries, so it's covered.

-- New columns. tenor is NOT NULL with a temporary DEFAULT so the ~3.9M
-- existing rows backfill cleanly; default is dropped after the add so the
-- final shape matches the target schema. risk_premium_* keep their
-- DEFAULT 0 — lambda always supplies a value but default keeps the column
-- definition tidy.
ALTER TABLE `swap_market_history`
  ADD COLUMN `tenor` int NOT NULL DEFAULT 0 AFTER `timeframe`,
  ADD COLUMN `risk_premium_buy_fixed` double NOT NULL DEFAULT 0 AFTER `base_rate`,
  ADD COLUMN `risk_premium_buy_variable` double NOT NULL DEFAULT 0 AFTER `risk_premium_buy_fixed`;

ALTER TABLE `swap_market_history`
  ALTER COLUMN `tenor` DROP DEFAULT;

-- Drop the now-derived single-rate column. The API route
-- (packages/api/src/routes/swapRates.ts) that SELECTs `swap_rate` must be
-- updated in the same release: it should compute the trade-side rate from
-- reference_rate/base_rate + the matching risk_premium_buy_* column.
ALTER TABLE `swap_market_history`
  DROP COLUMN `swap_rate`;

-- Extend the network enum with polygon.
ALTER TABLE `swap_market_history`
  MODIFY COLUMN `network` enum('mainnet','sepolia','base','arbitrum','optimism','polygon') NOT NULL;

-- Drop the redundant indexes.
ALTER TABLE `swap_market_history`
  DROP INDEX `idx_timestamp`,
  DROP INDEX `idx_market_timeframe`;

-- Rename the single-column indexes to match the new `_idx` naming.
-- Compound indexes (market_timestamp, idx_chart_queries) keep their names.
ALTER TABLE `swap_market_history`
  RENAME INDEX `timestamp` TO `timestamp_idx`,
  RENAME INDEX `market_id` TO `market_id_idx`,
  RENAME INDEX `network` TO `network_idx`,
  RENAME INDEX `swap_core_address` TO `swap_core_address_idx`;

-- Tenor-aware compound index for chart queries that filter on tenor.
-- Sits alongside `idx_chart_queries` (which serves tenor-agnostic pulls).
ALTER TABLE `swap_market_history`
  ADD INDEX `chart_queries` (`market_id`, `network`, `tenor`, `timeframe`, `timestamp` DESC);
