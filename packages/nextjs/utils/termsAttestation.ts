import { TERMS_VERSION } from "~~/utils/termsAcceptance";

// The exact sentences the user agrees to and certifies. Single source of truth: the
// attestation statement is rendered verbatim as the second modal checkbox, and both are
// embedded in the EIP-712 message, so the wallet displays precisely what the user saw
// and checked. If either wording changes, bump TERMS_VERSION so active users re-sign.
//
// The first modal checkbox renders this sentence with hyperlinks on the document names;
// the signed copy carries the URLs inline instead, since wallet signing UIs display
// plain text only. Keep the modal copy and this constant in sync.
export const TERMS_AGREEMENT =
  "I have read and agree to the Kairos Terms of Service (https://kairosswap.com/terms) and Privacy Policy (https://kairosswap.com/privacy).";

export const ATTESTATION_STATEMENT =
  "I certify that I am not a U.S. Person and am not located in, or a resident of, any Restricted Territory, as described in the Terms of Service.";

// Rendered verbatim in the modal's intro paragraph AND signed, so the user's wallet
// shows the same risk acknowledgment the modal presented. Deliberately limited to the
// user's own acceptance of loss risk — disclosures (e.g. the Protocol being
// non-custodial) live in the modal copy and the Terms, not in the signed message.
export const RISK_ACKNOWLEDGMENT =
  "I understand and accept the risks of using the Services, including the possible loss of some or all of my funds.";

// Off-chain-only domain: no chainId (the attestation is chain-agnostic) and no
// verifyingContract (nothing on-chain ever consumes this signature).
export const ATTESTATION_DOMAIN = {
  name: "Kairos Terms Attestation",
  version: "1",
} as const;

export const ATTESTATION_TYPES = {
  Attestation: [
    { name: "wallet", type: "address" },
    { name: "termsVersion", type: "string" },
    { name: "agreement", type: "string" },
    { name: "statement", type: "string" },
    { name: "riskAcknowledgment", type: "string" },
    { name: "signedAt", type: "string" },
    { name: "referrer", type: "string" },
  ],
} as const;

// `signedAt` (ISO-8601) is informational and bound into the signature; the DB row's
// server-side accepted_at timestamp remains the authoritative acceptance time.
// `wallet` is a plain string per the project-wide abitype register override
// (types/abitype/abi.d.ts sets AddressType = string).
// `referrer` folds referral attribution into the same signature, so one signed message
// cryptographically binds the referral to the address's owner. It is an 8-char base62
// referral id, or "" when there is no referral.
export const buildAttestationTypedData = (wallet: string, signedAt: string, referrer: string) =>
  ({
    domain: ATTESTATION_DOMAIN,
    types: ATTESTATION_TYPES,
    primaryType: "Attestation",
    message: {
      wallet,
      termsVersion: TERMS_VERSION,
      agreement: TERMS_AGREEMENT,
      statement: ATTESTATION_STATEMENT,
      riskAcknowledgment: RISK_ACKNOWLEDGMENT,
      signedAt,
      referrer,
    },
  }) as const;
