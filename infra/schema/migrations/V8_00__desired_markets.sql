-- Demand capture for markets that do not exist yet. Written by POST /desired-markets
-- (packages/api/src/routes/desiredMarkets.ts) when the /fix-rate widget finds a debt or
-- yield position in the connected wallet that no live market can fix
-- (packages/nextjs/utils/walletPositions).
--
-- One row per (wallet, chain, protocol, asset, side): repeats update `last_seen_at`,
-- `seen_count` and the latest amount, so the table reads as current demand rather than a
-- click log. `amount_raw` is the position in the asset's base units as a decimal string
-- (uint256 fits in 78 digits); `amount_usd` is the frontend's indexer-priced estimate and
-- NULL when no price was known. The wallet address is self-reported (no signature).
-- Idempotent CREATE IF NOT EXISTS so the migration is safe to re-run.

CREATE TABLE IF NOT EXISTS `desired_markets` (
  `id`             bigint unsigned NOT NULL AUTO_INCREMENT,
  `wallet_address` varchar(42)     NOT NULL,
  `chain_id`       int unsigned    NOT NULL,
  `protocol`       varchar(32)     NOT NULL COMMENT 'adapter slug, e.g. aave-v3',
  `protocol_name`  varchar(64)     NOT NULL,
  `market_name`    varchar(128)    NOT NULL COMMENT 'e.g. "Aave V3 USDC supply"',
  `side`           enum('debt','yield') NOT NULL,
  `asset_address`  varchar(42)     NOT NULL,
  `asset_symbol`   varchar(32)     NOT NULL,
  `asset_decimals` tinyint unsigned NOT NULL,
  `amount_raw`     varchar(80)     NOT NULL COMMENT 'base units, decimal string',
  `amount_usd`     decimal(20,2)   NULL,
  `source_address` varchar(42)     NOT NULL COMMENT 'pool / comet / vault the position was read from',
  `surface`        varchar(32)     NOT NULL COMMENT 'where it was detected, e.g. fix-rate',
  `first_seen_at`  datetime        NOT NULL,
  `last_seen_at`   datetime        NOT NULL,
  `seen_count`     int unsigned    NOT NULL DEFAULT 1,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_desired_market` (`wallet_address`, `chain_id`, `protocol`, `asset_address`, `side`),
  KEY `idx_desired_market_demand` (`protocol`, `asset_symbol`, `side`),
  KEY `idx_desired_market_last_seen` (`last_seen_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
