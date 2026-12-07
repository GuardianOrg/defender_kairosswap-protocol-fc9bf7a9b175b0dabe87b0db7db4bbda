-- Split the V9 table back into the two things it was conflating.
--
-- V9 renamed `terms_acceptances` to `users` and added `referral_id` / `referred_by` to it — but
-- that table is keyed (wallet_address, terms_version): one row per Terms VERSION a wallet signs,
-- kept as the compliance history (V7). A "users" table with several rows per user forced the
-- API to pick "one row per wallet" for attribution and needed a functional unique key to hold
-- that line. This migration puts each concept in its own table and keeps every row of data:
--
--   users              one row per wallet, created at first sign-up. Holds what belongs to the
--                      user: their own referral code (`referral_id`, UNIQUE — serves the
--                      early-access lookup) and who referred them (`referred_by`, set once at
--                      sign-up from the signed referrer — serves the referral count). Attribution
--                      is unique per wallet by the PRIMARY KEY alone.
--   terms_acceptances  one row per (wallet, Terms version): the acceptance metadata only —
--                      server time, the client's signed-at, the signature, and `referrer`, the
--                      referrer string bound into THAT signature so each row is re-verifiable
--                      on its own. FK to users and to terms_versions.
--
-- Data: `users` is built from the V9 rows grouped per wallet (earliest acceptance = created_at;
-- `referral_id` is identical across a wallet's rows; `referred_by` is the one attributed row's
-- value, or the legacy kairos_ref attribution if V9 missed it). `referral_id` is NOT NULL, so the
-- INSERT fails closed if any wallet was never backfilled — nothing is dropped silently.
-- `terms_acceptances` is copied row for row; its `referrer` is NULL on migrated rows (V9 did not
-- keep the signed value), and NULL from here on means "the signed referrer was the empty string"
-- for API-written rows. The V9 table is kept as `users_v9`, and `kairos_ref` is kept too, until
-- V11 drops both after prod is verified.
--
-- Guard first, DDL second. MySQL DDL is not transactional, so a failure half-way leaves the
-- rename and the new tables in place with no way to re-run. The one input this file depends on
-- is "every wallet has a referral_id" (V9's code-side backfill, `pnpm --filter @se-2/api
-- backfill:referral-ids` — MySQL cannot compute the keccak). Both live databases were backfilled
-- before this file existed, but a database upgraded from V8 in a single `pyway migrate` (a
-- snapshot restore) runs V9 and V10 back to back with the backfill in between never run. The
-- first statements below therefore abort, before touching anything, if any referral_id is NULL:
-- run the backfill against the (still V9-shaped) database and re-run ./migrate.sh.
--
-- Deploy window: the V9 API build reads columns `users` no longer has, so POST /terms/accept
-- answers 500 from this migration until the new build is live (the frontend retries a failed
-- POST after 30 s without re-signing); the referral lookups keep working. Run this immediately
-- before the merge that deploys, per environment. Needs an admin account (RENAME / DROP VIEW /
-- CREATE TABLE); if the app user's grants are table-level, a grant on `users` follows the
-- RENAME to `users_v9`, so re-grant SELECT/INSERT on the new `users` and `terms_acceptances`.
-- Not idempotent; pyway runs it once per database.

-- Guard: INSERT NULL into a NOT NULL column fails (ER_BAD_NULL_ERROR) when any referral_id is
-- missing, and nothing below runs. STRICT_ALL_TABLES makes that an error whatever the server's
-- sql_mode (in a non-strict session it would be silently coerced to 0); the setting is per
-- session, so it also governs every statement after it in this file.
SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',STRICT_ALL_TABLES');
CREATE TEMPORARY TABLE `v10_guard` (`every_wallet_has_a_referral_id` int NOT NULL);
INSERT INTO `v10_guard`
SELECT IF(COUNT(*) = 0, 1, NULL) FROM `users` WHERE `referral_id` IS NULL;
DROP TEMPORARY TABLE `v10_guard`;

DROP VIEW IF EXISTS `terms_acceptances`;

RENAME TABLE `users` TO `users_v9`;

CREATE TABLE `users` (
  `wallet_address` varchar(42) NOT NULL,
  `referral_id`    varchar(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL
    COMMENT 'the wallet''s own code: generateReferralId(wallet_address), case-sensitive',
  `referred_by`    varchar(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NULL
    COMMENT 'referral_id of the wallet that referred this one; set at sign-up, never changed',
  `created_at`     datetime NOT NULL COMMENT 'first Terms acceptance, UTC',
  PRIMARY KEY (`wallet_address`),
  UNIQUE KEY `uq_users_referral_id` (`referral_id`),
  KEY `idx_users_referred_by` (`referred_by`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- One user per wallet. wallet_address compares case-insensitively, so a checksummed and a
-- lowercased spelling of one wallet group into one user, as the old PK already treated them.
-- MIN(referral_id) skips NULLs; if a wallet has no referral_id at all the NOT NULL fails the
-- statement. MAX(referred_by) is the single attributed row (uq_users_attribution in V9).
INSERT INTO `users` (`wallet_address`, `referral_id`, `referred_by`, `created_at`)
SELECT `wallet_address`, MIN(`referral_id`), MAX(`referred_by`), MIN(`accepted_at`)
FROM `users_v9`
GROUP BY `wallet_address`;

-- Legacy attributions the V9 copy could have missed (rows kairos_ref gained during the V9
-- deploy window). kairos_ref has one row per referred wallet.
UPDATE `users` u
  JOIN `kairos_ref` r ON r.address = u.wallet_address
  SET u.referred_by = r.referral_id
  WHERE u.referred_by IS NULL;

CREATE TABLE `terms_acceptances` (
  `wallet_address` varchar(42) NOT NULL,
  `terms_version`  varchar(32) NOT NULL,
  `accepted_at`    datetime    NOT NULL COMMENT 'server time, UTC',
  `signed_at`      varchar(40) NOT NULL COMMENT 'client timestamp, verbatim: part of the signed message',
  `signature`      text        NOT NULL COMMENT 'EIP-712 attestation signature',
  `referrer`       varchar(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NULL
    COMMENT 'referrer string bound into this signature, verbatim (self-referral included); NULL = signed empty, or not recorded pre-V10',
  PRIMARY KEY (`wallet_address`, `terms_version`),
  KEY `idx_terms_acceptances_version` (`terms_version`),
  CONSTRAINT `fk_terms_acceptances_user` FOREIGN KEY (`wallet_address`) REFERENCES `users` (`wallet_address`),
  CONSTRAINT `fk_terms_acceptances_version` FOREIGN KEY (`terms_version`) REFERENCES `terms_versions` (`version`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

INSERT INTO `terms_acceptances` (`wallet_address`, `terms_version`, `accepted_at`, `signed_at`, `signature`, `referrer`)
SELECT `wallet_address`, `terms_version`, `accepted_at`, `signed_at`, `signature`, NULL
FROM `users_v9`;
