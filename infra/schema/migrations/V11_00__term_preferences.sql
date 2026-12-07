-- Term demand from the /borrow page. Written by POST /term-preferences
-- (packages/api/src/routes/termPreferences.ts) every time a visitor picks a fixed-rate term —
-- the live 30/60/90-day terms and the "Longer" terms (6 months, 1 year, 2 years) that are not
-- offered yet (`available` = 0), so longer-term demand can be read against the live baseline:
--
--   SELECT asset_symbol, term_days, available, COUNT(DISTINCT wallet_address) wallets, SUM(seen_count) picks
--   FROM term_preferences GROUP BY 1,2,3 ORDER BY 1,2;
--
-- Connected wallets get one row per (wallet, chain, asset, term); repeats bump `seen_count` /
-- `last_seen_at`. Visitors without a connected wallet are recorded with a NULL wallet_address,
-- which the unique key does not dedupe (one row per page-load pick). The wallet address is
-- self-reported (no signature). Idempotent CREATE IF NOT EXISTS so the migration is safe to re-run.

CREATE TABLE IF NOT EXISTS `term_preferences` (
  `id`             bigint unsigned  NOT NULL AUTO_INCREMENT,
  `wallet_address` varchar(42)      NULL COMMENT 'NULL when no wallet was connected',
  `chain_id`       int unsigned     NOT NULL,
  `asset_address`  varchar(42)      NOT NULL,
  `asset_symbol`   varchar(32)      NOT NULL,
  `term_days`      smallint unsigned NOT NULL,
  `available`      tinyint(1)       NOT NULL COMMENT '1 = a live market offered this term when picked',
  `surface`        varchar(32)      NOT NULL COMMENT 'where it was picked, e.g. borrow',
  `first_seen_at`  datetime         NOT NULL,
  `last_seen_at`   datetime         NOT NULL,
  `seen_count`     int unsigned     NOT NULL DEFAULT 1,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_term_preference` (`wallet_address`, `chain_id`, `asset_address`, `term_days`),
  KEY `idx_term_preference_demand` (`asset_symbol`, `term_days`),
  KEY `idx_term_preference_last_seen` (`last_seen_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
