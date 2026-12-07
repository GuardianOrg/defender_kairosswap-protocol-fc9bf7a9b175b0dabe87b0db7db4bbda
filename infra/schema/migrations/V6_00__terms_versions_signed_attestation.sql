-- Schema support for wallet-signed (EIP-712) terms attestation (PR #1013).
--
-- 1. `terms_versions` — one row per terms version, holding the canonical
--    attestation sentence texts. These MUST stay byte-for-byte identical to
--    SIGNED_TERMS in packages/api/src/util/termsAttestation.ts (and the
--    frontend copy in packages/nextjs/utils/termsAttestation.ts): the server
--    reconstructs the signed message from its canonical texts, so a version
--    row whose text drifts from the code would describe a message nobody can
--    have signed.
-- 2. `terms_acceptances` gains the verified `signature` and the client-claimed
--    `signed_at` (opaque ISO-8601 string, <=40 chars — it is part of the signed
--    message, so it is stored verbatim as signed rather than as a DATETIME),
--    plus an FK guaranteeing every acceptance points at a known version.
--
-- Wiping terms_acceptances is safe here: pre-launch, it holds only test rows,
-- and none of them carry a signature — they could not satisfy the new NOT NULL
-- columns or the FK. Existing users simply re-attest under 2026-07-15.
-- DELETE rather than TRUNCATE: TRUNCATE needs the DROP privilege, which the
-- migration user (dev_app_rw) intentionally does not have.

CREATE TABLE IF NOT EXISTS `terms_versions` (
  `version` varchar(32) NOT NULL,
  `agreement` text NOT NULL,
  `statement` text NOT NULL,
  `risk_acknowledgment` text NOT NULL,
  PRIMARY KEY (`version`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Seed the current version with the exact canonical strings from
-- SIGNED_TERMS["2026-07-15"]. INSERT IGNORE keeps the migration re-runnable.
INSERT IGNORE INTO `terms_versions` (`version`, `agreement`, `statement`, `risk_acknowledgment`) VALUES (
  '2026-07-15',
  'I have read and agree to the Kairos Terms of Service (https://kairosswap.com/terms) and Privacy Policy (https://kairosswap.com/privacy).',
  'I certify that I am not a U.S. Person and am not located in, or a resident of, any Restricted Territory, as described in the Terms of Service.',
  'I understand and accept the risks of using the Services, including the possible loss of some or all of my funds.'
);

DELETE FROM `terms_acceptances`;

ALTER TABLE `terms_acceptances`
  ADD COLUMN `signature` text NOT NULL,
  ADD COLUMN `signed_at` varchar(40) NOT NULL,
  ADD CONSTRAINT `fk_terms_version` FOREIGN KEY (`terms_version`) REFERENCES `terms_versions` (`version`);
