// Relative, not `~~`: Hardhat's ts-node loads this file (test/ReferralIdGenerator.test.ts) without the Next alias.
import { baseUrl } from "./scaffold-eth/getMetadata";
import { keccak256, toHex } from "viem";

/**
 * localStorage key holding a captured referrer id, awaiting a signature from the connected
 * wallet: the Terms attestation folds it in on the wallet's first connection
 * (hooks/useTermsAcceptanceSync), and a wallet that had already signed the Terms without one
 * signs a separate referral message (hooks/useReferralAttach). Either way the API stores it as
 * `users.referred_by` — only when the wallet has none, never overwriting. Written by
 * `captureReferralFromLocation` (`?rid=` links, via hooks/useReferral and useReferralAttach).
 * Cleared by useReferralAttach once the wallet's attribution is settled.
 */
export const REFERRAL_STORAGE_KEY = "kairos_referral_id";

/** Window event fired when a referrer id is stashed, so useReferralAttach reacts without a reload. */
export const REFERRAL_SAVED_EVENT = "kairos:referral-saved";

/** A referral id is exactly 8 base62 characters (see generateReferralId). Case-sensitive. */
export const isReferralId = (value: string): boolean => /^[0-9a-zA-Z]{8}$/.test(value);

/**
 * The referral id inside whatever the user gave us: a bare code, or a referral LINK such as
 * `https://kairosswap.com?rid=MJK7CPLn` (any path, any other params, with or without a scheme —
 * `new URL` would reject the scheme-less form, hence the regex). Whitespace anywhere is dropped
 * first so a copy-paste with a stray line break still works. Case is preserved: codes are
 * case-sensitive. `null` when nothing of the right shape is present. Pure and SSR-safe.
 */
export const extractReferralId = (raw: string): string | null => {
  const compact = raw.replace(/\s+/g, "");
  if (isReferralId(compact)) return compact;
  const match = /[?&#]rid=([0-9a-zA-Z]{8})(?=[&#]|$)/.exec(compact);
  return match ? match[1] : null;
};

/**
 * Stash a captured referrer id for the terms sync to consume. Best-effort: with storage
 * unavailable (private mode / blocked site data) the referral is simply not attributed.
 */
export const saveReferralId = (rid: string): void => {
  if (typeof window === "undefined" || !isReferralId(rid)) return;
  try {
    localStorage.setItem(REFERRAL_STORAGE_KEY, rid);
  } catch {
    // Storage unavailable — the referral is dropped; nothing else depends on it.
    return;
  }
  window.dispatchEvent(new Event(REFERRAL_SAVED_EVENT));
};

/** Drop the stashed referrer id (best-effort). */
export const clearSavedReferralId = (): void => {
  if (typeof window === "undefined") return;
  try {
    localStorage.removeItem(REFERRAL_STORAGE_KEY);
  } catch {
    // Storage unavailable — nothing stashed to drop.
  }
};

/** The stashed referrer id, or null when none / malformed / storage unavailable / SSR. */
export const getSavedReferralId = (): string | null => {
  if (typeof window === "undefined") return null;
  try {
    const rid = localStorage.getItem(REFERRAL_STORAGE_KEY);
    return rid && isReferralId(rid) ? rid : null;
  } catch {
    return null;
  }
};

/**
 * Capture a `?rid=` referral id from the current URL into storage and return it (null when the
 * URL carries none, it is malformed, or on the server). Idempotent, so every surface that needs
 * the id at mount can call it without depending on which effect ran first.
 */
export const captureReferralFromLocation = (): string | null => {
  if (typeof window === "undefined") return null;
  const rid = new URLSearchParams(window.location.search).get("rid");
  if (!rid || !isReferralId(rid)) return null;
  saveReferralId(rid);
  return rid;
};

/**
 * Generate a compact unique referral ID from wallet address using base62 encoding
 * Uses keccak256 to match Solidity implementation for on-chain verification
 *
 * @param walletAddress The wallet address to generate ID from
 * @returns 8-character base62 encoded referral ID
 */
export function generateReferralId(walletAddress: string): string {
  // Hash the lowercase wallet address using keccak256 (same as Solidity)
  const hash = keccak256(toHex(walletAddress.toLowerCase()));
  const hashBytes = hash.slice(2); // Remove '0x' prefix

  // Convert first 8 bytes (16 hex chars) to a BigInt
  let num = BigInt("0x" + hashBytes.slice(0, 16));

  // Base62 encoding (a-z, A-Z, 0-9)
  const base62Chars = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let result = "";

  while (num > 0n) {
    result = base62Chars[Number(num % 62n)] + result;
    num = num / 62n;
  }

  // Take last 8 characters to match Solidity (which fills 8-byte array from right to left)
  // If less than 8 characters, pad with '0' on the left
  // 8 base62 chars = ~218 trillion unique combinations
  if (result.length >= 8) {
    return result.slice(-8); // Take last 8 characters
  }
  return result.padStart(8, "0"); // Pad if less than 8
}

/** An invite link: `path` on the site (e.g. "/quest") with the referral code, which any page captures (`?rid=`). */
export const referralUrl = (rid: string, path = "") => `${baseUrl}${path}?rid=${encodeURIComponent(rid)}`;

/** What a "Share on X" post says before the link. */
const X_SHARE_TEXT =
  "New DeFi primitive just dropped @KairosSwap ⏳ Trade interest rate swaps on-chain, hedge risk, earn yield and speculate on rates. Try it out: \n";

/** A "Share on X" link: a new post with the share text and `link` (e.g. an invite link from `referralUrl`). */
export const xShareUrl = (link: string) =>
  `https://x.com/intent/tweet?text=${encodeURIComponent(X_SHARE_TEXT)}&url=${encodeURIComponent(link)}`;
