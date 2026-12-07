import type { TypedDataField } from "ethers";
import { verifyWalletTypedData } from "./termsAttestation";

/**
 * Server-side canonical copy of the referral EIP-712 message — the signed request to attach a
 * referrer to a wallet that has ALREADY signed the Terms without one (POST /referral/attach).
 *
 * MUST stay byte-for-byte identical to packages/nextjs/utils/referralAttestation.ts. The
 * statement is reconstructed from THIS constant, never from the client, so a signature over
 * other wording never verifies.
 */
export const REFERRAL_DOMAIN = {
  name: "Kairos Referral",
  version: "1",
} as const;

export const REFERRAL_TYPES: Record<string, TypedDataField[]> = {
  Referral: [
    { name: "wallet", type: "address" },
    { name: "statement", type: "string" },
    { name: "referrer", type: "string" },
  ],
};

export const REFERRAL_STATEMENT =
  "I was referred to Kairos by the referral code below. It is recorded once for this wallet and can never be changed.";

/**
 * Did `address` sign the referral message naming `referrer`? Replaying the signature is
 * harmless: it can only ever attach that same referrer to that same wallet, and only while the
 * wallet has none. Throws (server fault) when a contract-wallet check has no RPC configured.
 */
export async function verifyReferralSignature(address: string, referrer: string, signature: string): Promise<boolean> {
  return verifyWalletTypedData(
    address,
    REFERRAL_DOMAIN,
    REFERRAL_TYPES,
    { wallet: address, statement: REFERRAL_STATEMENT, referrer },
    signature,
  );
}
