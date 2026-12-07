import { API_BASE } from "~~/utils/apiBase";

const REQUEST_TIMEOUT_MS = 10_000;

export type WalletReferralState = { registered: boolean; referred: boolean };

/**
 * GET /referral/wallet/:address — whether the wallet is a known user (`registered`: it has a
 * `users` row, i.e. it signed the Terms at some version) and whether it already has a referrer.
 * Resolves null when the API could not answer (network error, timeout, non-2xx, bad shape), so
 * callers can fail closed.
 *
 * Consumed by hooks/useReferralAttach (an attributed wallet is never asked to sign a referral).
 */
export const fetchWalletReferralState = async (address: string): Promise<WalletReferralState | null> => {
  try {
    const response = await fetch(`${API_BASE}/referral/wallet/${address}`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (typeof data?.registered !== "boolean" || typeof data?.referred !== "boolean") return null;
    return data;
  } catch {
    return null;
  }
};
