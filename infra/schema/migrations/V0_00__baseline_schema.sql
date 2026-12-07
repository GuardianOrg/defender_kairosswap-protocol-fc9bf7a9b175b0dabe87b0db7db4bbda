-- Baseline: snapshot of the API database as it existed before Pyway was
-- introduced. Every statement is idempotent (CREATE IF NOT EXISTS) so this
-- file is safe to run against the live DB — it will be a no-op there and
-- only does real work against a fresh DB (local dev, restore-from-scratch).

CREATE TABLE IF NOT EXISTS `historacle_rates` (
  `id` int NOT NULL AUTO_INCREMENT,
  `timestamp` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `oracle_contract_address` varchar(42) NOT NULL,
  `rate` double NOT NULL DEFAULT '0',
  `timeframe` enum('5m','1h','1d','1w','1mo') NOT NULL DEFAULT '5m',
  `network` enum('mainnet','sepolia','base','arbitrum','optimism') DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_oracle_tf_ts` (`oracle_contract_address`,`timeframe`,`timestamp` DESC),
  KEY `idx_network` (`network`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `kairos_ref` (
  `id` int NOT NULL AUTO_INCREMENT,
  `address` varchar(42) NOT NULL,
  `referral_id` varchar(8) NOT NULL,
  `create_time` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `address` (`address`),
  KEY `referral_id` (`referral_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `swap_market_history` (
  `id` int NOT NULL AUTO_INCREMENT,
  `timestamp` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `market_id` varchar(150) NOT NULL,
  `reference_rate` double NOT NULL DEFAULT '0',
  `base_rate` double NOT NULL DEFAULT '0',
  `swap_rate` double NOT NULL DEFAULT '0',
  `available_liquidity` decimal(30,18) DEFAULT '0.000000000000000000',
  `network` enum('mainnet','sepolia','base','arbitrum','optimism') NOT NULL,
  `swap_core_address` varchar(42) DEFAULT NULL COMMENT 'Ethereum address of the swap core contract',
  `timeframe` enum('5m','1h','1d','1w','1mo') NOT NULL DEFAULT '5m',
  PRIMARY KEY (`id`),
  KEY `timestamp` (`timestamp`),
  KEY `market_id` (`market_id`),
  KEY `network` (`network`),
  KEY `market_timestamp` (`market_id`,`timestamp` DESC),
  KEY `swap_core_address` (`swap_core_address`),
  KEY `idx_market_timeframe` (`market_id`,`network`,`timeframe`,`timestamp`),
  KEY `idx_timestamp` (`timestamp`),
  KEY `idx_chart_queries` (`market_id`,`network`,`timeframe`,`timestamp` DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
