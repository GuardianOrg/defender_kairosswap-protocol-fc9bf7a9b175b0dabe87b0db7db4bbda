-- Durable, address-tied record that a wallet accepted the Terms of Service and
-- affirmatively certified they are not a U.S. person / in a restricted
-- jurisdiction. Written by POST /terms/accept (packages/api/src/routes/terms.ts);
-- the row's existence implies the attestation, so there is no separate flag.
--
-- One row per (wallet_address, terms_version). `terms_version` is an opaque
-- version token (currently ISO dates like "2026-06-17"), kept as VARCHAR(32)
-- to match the API contract rather than DATE. `accepted_at` is written via
-- UTC_TIMESTAMP(). Idempotent CREATE IF NOT EXISTS so it is safe to re-run.

CREATE TABLE IF NOT EXISTS `terms_acceptances` (
  `wallet_address` varchar(42) NOT NULL,
  `terms_version` varchar(32) NOT NULL,
  `accepted_at` datetime NOT NULL,
  PRIMARY KEY (`wallet_address`,`terms_version`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
