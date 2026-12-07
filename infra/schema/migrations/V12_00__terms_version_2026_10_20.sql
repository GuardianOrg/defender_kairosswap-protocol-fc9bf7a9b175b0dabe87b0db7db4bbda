-- Register terms version 2026-10-20: the Terms now disclose that Kairos may trade
-- for its own account (including as the user's counterparty), other
-- Kairos-administered contracts and their fees, delegated permissions, and
-- promotions and rewards, so every active wallet re-attests under the new version.
--
-- The three attestation sentences are unchanged from 2026-07-15; only the
-- version string bound into the signed message differs. This row MUST stay
-- byte-for-byte identical to SIGNED_TERMS["2026-10-20"] in
-- packages/api/src/util/termsAttestation.ts (see V6_00 for why).
-- INSERT IGNORE keeps the migration re-runnable. Earlier acceptances are left
-- in place as the historical record.

INSERT IGNORE INTO `terms_versions` (`version`, `agreement`, `statement`, `risk_acknowledgment`) VALUES (
  '2026-10-20',
  'I have read and agree to the Kairos Terms of Service (https://kairosswap.com/terms) and Privacy Policy (https://kairosswap.com/privacy).',
  'I certify that I am not a U.S. Person and am not located in, or a resident of, any Restricted Territory, as described in the Terms of Service.',
  'I understand and accept the risks of using the Services, including the possible loss of some or all of my funds.'
);
