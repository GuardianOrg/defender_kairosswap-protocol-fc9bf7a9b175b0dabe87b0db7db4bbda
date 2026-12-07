import { API_BASE } from "~~/utils/apiBase";
import { TERMS_VERSION } from "~~/utils/termsAcceptance";

const STATUS_TIMEOUT_MS = 5_000;

/**
 * Asks the API whether `address` already has a recorded acceptance of the latest Terms
 * (GET /terms/status). Resolves true/false on a definite answer and null when the API could
 * not answer (network error, timeout, 5xx) — callers fall back to their local state, i.e.
 * the modal / signature prompt, exactly as before this check existed.
 *
 * The API decides which version is latest (its `terms_versions` table), never this client.
 * Its answer counts only when that version is the one this build signs (TERMS_VERSION): a
 * frontend deployed ahead of the version's migration, or behind it, must fail closed rather
 * than unlock on a record of some other version.
 *
 * Consulted only AFTER local storage has no synced marker: it is what lets a returning
 * signer on a new browser or device — or a Safe whose last owner signed in the Safe app —
 * in without a second signature. A recorded row implies a verified signature (the API only
 * writes one after verification), so a true answer is as good as the local marker.
 */
export async function fetchTermsRecorded(address: string): Promise<boolean | null> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), STATUS_TIMEOUT_MS);
  try {
    const response = await fetch(`${API_BASE}/terms/status/${address}`, { signal: controller.signal });
    if (!response.ok) return null;
    const data = await response.json();
    if (typeof data?.recorded !== "boolean") return null;
    return data.recorded && data.version === TERMS_VERSION;
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}
