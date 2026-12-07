// The signed request to attach a referrer to a wallet that already signed the Terms without one
// (hooks/useReferralAttach → POST /referral/attach). MUST stay byte-for-byte identical to
// packages/api/src/util/referralAttestation.ts — the API rebuilds the message from its own copy.

// Off-chain-only domain, like the Terms attestation: no chainId, no verifyingContract.
export const REFERRAL_DOMAIN = {
  name: "Kairos Referral",
  version: "1",
} as const;

export const REFERRAL_TYPES = {
  Referral: [
    { name: "wallet", type: "address" },
    { name: "statement", type: "string" },
    { name: "referrer", type: "string" },
  ],
} as const;

// Shown verbatim in the wallet's signing prompt.
export const REFERRAL_STATEMENT =
  "I was referred to Kairos by the referral code below. It is recorded once for this wallet and can never be changed.";

export const buildReferralTypedData = (wallet: string, referrer: string) =>
  ({
    domain: REFERRAL_DOMAIN,
    types: REFERRAL_TYPES,
    primaryType: "Referral",
    message: { wallet, statement: REFERRAL_STATEMENT, referrer },
  }) as const;
