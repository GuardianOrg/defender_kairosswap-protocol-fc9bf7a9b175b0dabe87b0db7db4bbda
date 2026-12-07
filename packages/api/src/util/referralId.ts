import { keccak256, toUtf8Bytes } from "ethers";

/**
 * Compact unique referral ID derived from a wallet address (8-char base62 over the first
 * 8 bytes of keccak256(lowercased-address)).
 *
 * Server-side port of packages/nextjs/utils/referralId.ts. viem's `keccak256(toHex(str))`
 * hashes the UTF-8 bytes of the string; the ethers equivalent is
 * `keccak256(toUtf8Bytes(str))`. Verified byte-for-byte equal to the frontend output
 * (referralId.test.ts pins a known vector — keep both ports in lockstep).
 *
 * Produces `users.referral_id` (routes/terms.ts writes it on every acceptance;
 * scripts/backfillReferralIds fills rows that predate it) and rejects self-referral
 * server-side (referrer === generateReferralId(address)), closing the client-only guard in
 * useReferral.ts that an attacker trivially bypasses.
 */
export function generateReferralId(walletAddress: string): string {
  const hash = keccak256(toUtf8Bytes(walletAddress.toLowerCase()));
  const hashBytes = hash.slice(2); // Remove '0x' prefix

  // Convert first 8 bytes (16 hex chars) to a BigInt
  let num = BigInt("0x" + hashBytes.slice(0, 16));

  const base62Chars = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let result = "";
  while (num > 0n) {
    result = base62Chars[Number(num % 62n)] + result;
    num = num / 62n;
  }

  // Take last 8 chars to match the Solidity generator (fills its 8-byte array right to
  // left); left-pad with '0' when shorter.
  if (result.length >= 8) {
    return result.slice(-8);
  }
  return result.padStart(8, "0");
}
