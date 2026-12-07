-- terms_acceptances becomes the `users` table, and every user carries their referral code.
--
-- Why: a referral code is a hash of its owner's address (generateReferralId in
-- packages/api/src/util/referralId.ts — 8 base62 chars, CASE-SENSITIVE), and until now it was
-- stored nowhere: the API rebuilt an in-memory address→code map from terms_acceptances to answer
-- "is this a real user's code?" (per worker, refreshed at most once a minute), and the referred
-- side lived in the legacy `kairos_ref` table. Nothing was queryable by SQL and nothing could
-- count referrals. Now:
--
--   users.referral_id   the wallet's own code. Written by POST /terms/accept on every new row and
--                       identical on every row of a wallet. NULLable only because MySQL cannot
--                       compute keccak: this file adds the column and `infra/schema/migrate.sh`
--                       — the one command that applies migrations — fills every existing row
--                       right after `pyway migrate` (packages/api/src/scripts/
--                       backfillReferralIds.ts) and fails unless none is left NULL. The API
--                       never backfills. Serves GET /referral/:referralId (early-access unlock).
--   users.referred_by   the code of the wallet that referred this one. For rows the new API
--                       writes it is taken from the EIP-712 attestation the wallet signed (see
--                       routes/terms.ts), on at most ONE row per wallet — the first acceptance
--                       that carried a valid, non-self referrer — so a wallet is attributed
--                       once (uq_users_attribution makes a second attributed row impossible —
--                       the guarantee kairos_ref's UNIQUE(address) gave) and the value is the
--                       one bound into that row's own signature. Attributions
--                       copied from kairos_ref below are placed on the wallet's earliest row
--                       and are NOT signature-bound (the old API recorded the referrer in a
--                       separate table, from whichever acceptance carried it). Serves
--                       GET /referral/:referralId/count.
--
-- The table is RENAMED, not recreated: it keeps its rows, its PRIMARY KEY (wallet_address,
-- terms_version) — one row per wallet per Terms version is the compliance history (V7) — and the
-- fk_terms_version constraint, which survives a RENAME TABLE unchanged.
--
-- Collation: the database default utf8mb4_0900_ai_ci compares case-INsensitively, which is right
-- for wallet_address (a checksummed and a lowercased spelling of one wallet must collide on the
-- PK) but wrong for referral codes, where `MJK7CPLn` and `mjk7cpln` are two different wallets.
-- Both code columns therefore use utf8mb4_0900_bin. (kairos_ref.referral_id was ai_ci — a latent
-- case-folding bug that goes away with the table.)
--
-- Rollout order — the API is deployed automatically on push while migrations run by hand, so
-- the two cannot be atomic:
--   1. `./migrate.sh` (this file + the referral_id backfill). The old build (which still says
--      `terms_acceptances`) keeps working through the VIEW at the end — a single-table view with
--      only NULLable additions is insertable — and keeps writing referrals to `kairos_ref` and
--      rows with a NULL `referral_id` until step 2.
--   2. Deploy the new build (merge). From here every new row carries `referral_id` and
--      `referred_by`.
--   3. `./migrate.sh` again — pyway finds nothing pending; the backfill fills the rows the old
--      build wrote during the window.
--   4. V10 (follow-up PR, once both environments run the new API): re-run the kairos_ref →
--      referred_by copy below FIRST — the old build kept writing `kairos_ref` during the window,
--      and those attributions exist nowhere else — then DROP the view and `kairos_ref`.
--
-- Privileges: RENAME TABLE needs DROP on the old name, CREATE VIEW needs CREATE VIEW, and the
-- pyway user (dev_app_rw) intentionally has neither (see V6). Run this file — and V10 — with an
-- admin account:  PYWAY_DATABASE_USERNAME=<admin> PYWAY_DATABASE_PASSWORD=… ./migrate.sh
-- Before running, `SHOW GRANTS FOR 'dev_app_rw'` (and the API's user): RENAME TABLE does not
-- move TABLE-level grants — they stay attached to the old name, i.e. the view. Database-level
-- grants (`ON <db>.*`) need nothing; table-level ones need
-- `GRANT SELECT, INSERT, UPDATE ON users TO ...` for the new build and INSERT on the view for the
-- old one, or every /terms/accept and /referral/* answers 500 after the rename.
--
-- Before V10 drops kairos_ref, record the rows that had no matching user (pre-V6 attributions —
-- V6 wiped terms_acceptances but not kairos_ref) so the loss is a known number:
--   SELECT COUNT(*) FROM kairos_ref r LEFT JOIN users u ON u.wallet_address = r.address
--   WHERE u.wallet_address IS NULL;
--
-- Not idempotent (MySQL has no RENAME TABLE IF EXISTS / ADD COLUMN IF NOT EXISTS); pyway runs it
-- exactly once per database.

RENAME TABLE `terms_acceptances` TO `users`;

ALTER TABLE `users`
  ADD COLUMN `referral_id` varchar(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NULL
    COMMENT 'generateReferralId(wallet_address); identical on every row of a wallet'
    AFTER `wallet_address`,
  ADD COLUMN `referred_by` varchar(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NULL
    COMMENT 'signed referrer code; set on at most one row per wallet (first attribution wins)',
  ADD KEY `idx_users_referral_id` (`referral_id`),
  ADD KEY `idx_users_referred_by` (`referred_by`),
  -- At most ONE attributed row per wallet, enforced by the database: the functional key is the
  -- wallet on attributed rows and NULL (never colliding) on the rest, so two first acceptances
  -- racing under different Terms versions cannot both store a referrer — the loser's INSERT
  -- fails on this key and the API re-inserts it unattributed (routes/terms.ts). This is the
  -- guarantee kairos_ref's UNIQUE(address) used to give.
  ADD UNIQUE KEY `uq_users_attribution` ((CASE WHEN `referred_by` IS NULL THEN NULL ELSE `wallet_address` END));

-- Carry the existing attributions over: kairos_ref holds one row per referred wallet, and it
-- lands on exactly one row of that wallet — the earliest acceptance, ties on the DATETIME second
-- broken by terms_version, so (wallet_address, terms_version) = PK pins a single row (and
-- uq_users_attribution would reject anything else). The derived tables are materialised, so
-- updating `users` while grouping over it is allowed. V10 re-runs this same statement before
-- dropping kairos_ref (see the rollout order above).
UPDATE `users` u
  JOIN `kairos_ref` r ON r.address = u.wallet_address
  JOIN (
    SELECT e.wallet_address, MIN(e.terms_version) AS first_version
    FROM `users` e
    JOIN (
      SELECT wallet_address, MIN(accepted_at) AS first_at FROM `users` GROUP BY wallet_address
    ) m ON m.wallet_address = e.wallet_address AND m.first_at = e.accepted_at
    GROUP BY e.wallet_address
  ) f ON f.wallet_address = u.wallet_address AND f.first_version = u.terms_version
  SET u.referred_by = r.referral_id
  WHERE u.referred_by IS NULL;

-- Compatibility for API builds that predate the rename (dropped by V10).
CREATE VIEW `terms_acceptances` AS SELECT * FROM `users`;
