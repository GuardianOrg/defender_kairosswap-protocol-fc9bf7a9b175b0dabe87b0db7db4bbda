// Client-side record that the user accepted the Terms of Service and Privacy Policy.
// Persisted in localStorage so a returning user is not re-prompted on every wallet
// connection. This is intentionally best-effort: clearing storage, private/incognito
// windows, or a different browser/device will re-prompt.
//
// Per address (`hasAcceptedTermsFor`): "THIS address clicked through the current Terms".
// This is what gates the signed attestation. It matters on wallet switch: address A's
// acceptance must not send address B straight to a wallet signature prompt with no modal —
// B sees the modal first, then signs once. The modal only ever opens for a connected wallet
// (hooks/useTermsGateEnforcement), so every acceptance is tied to an address.
//
// Bump TERMS_VERSION when the Terms change materially to force re-acceptance.
// 2026-06-17: added the affirmative jurisdiction attestation checkbox to the gate, so every
// active user must pass through the new modal and certify — a re-acceptance event by design.
// 2026-07-15: Terms now define "U.S. Person" and "Restricted Territory" and the attestation
// references those defined terms — broader scope, so prior certifications must be renewed.
// 2026-09-07: Terms now disclose the timelocked core-contract upgrade authority, the Market
// Creation Fee, and settlement vesting — the risks users accepted changed materially, so prior
// acceptances must be renewed. Attestation wording is unchanged.
// 2026-10-20: Terms now disclose that Kairos may trade for its own account (including as the
// user's counterparty), other Kairos-administered contracts and their fees, delegated permissions,
// and promotions and rewards — prior acceptances must be renewed. Attestation wording is unchanged.
export const TERMS_VERSION = "2026-10-20";

const STORAGE_KEY = `kairos:termsAccepted:v${TERMS_VERSION}`;
const addressKey = (address: string) => `${STORAGE_KEY}:${address.toLowerCase()}`;

/** localStorage marker written once this address's signed attestation is durably recorded
 *  (hooks/useTermsAcceptanceSync). A synced address has, by construction, accepted. */
export const termsSyncedKey = (address: string) => `kairos:termsSynced:v${TERMS_VERSION}:${address.toLowerCase()}`;

export const hasTermsSyncedMarker = (address: string): boolean => {
  try {
    return localStorage.getItem(termsSyncedKey(address)) !== null;
  } catch {
    return false;
  }
};

/** Write the synced marker: this address's attestation is durably recorded (by this browser's
 *  POST, or found on the server via GET /terms/status). Best-effort, like every marker here. */
export const markTermsSynced = (address: string): void => {
  try {
    localStorage.setItem(termsSyncedKey(address), new Date().toISOString());
  } catch {
    // Storage unavailable — the server record is the durable one; the next session re-asks it.
  }
};

// In-memory fallback for browsers where storage is unavailable (private mode / blocked
// cookies): without it, an acceptance that fails to persist is invisible to the checks
// below, so the signed-attestation flow (useTermsAcceptanceSync) never runs and
// transactional controls stay locked for the whole session. With it, the session
// proceeds normally — the next session simply re-prompts, as documented above.
const acceptedAddressesInSession = new Set<string>();

/** Record a click-through of the modal by the connected `address`. */
export const recordTermsAcceptance = (address: string): void => {
  if (typeof window === "undefined") return;
  const addr = address.toLowerCase();
  acceptedAddressesInSession.add(addr);
  try {
    localStorage.setItem(addressKey(addr), new Date().toISOString());
  } catch {
    // Storage unavailable — the in-session set keeps this session working.
  }
};

/** True when THIS address clicked through the current Terms on this browser, or already
 *  completed its signed attestation (synced marker) — a returning signer never re-sees the modal. */
export const hasAcceptedTermsFor = (address: string): boolean => {
  if (typeof window === "undefined") return false;
  const addr = address.toLowerCase();
  if (acceptedAddressesInSession.has(addr)) return true;
  try {
    return localStorage.getItem(addressKey(addr)) !== null || hasTermsSyncedMarker(addr);
  } catch {
    return false;
  }
};

/** Forget this address's acceptance. Used when the attestation signature is rejected: the
 *  wallet is disconnected, and an auto-reconnect must land on the modal again — never on a
 *  bare wallet prompt — so the user is asked to sign at most once per click-through. */
export const clearTermsAcceptanceFor = (address: string): void => {
  const addr = address.toLowerCase();
  acceptedAddressesInSession.delete(addr);
  try {
    localStorage.removeItem(addressKey(addr));
  } catch {
    // Storage unavailable — nothing persisted to remove.
  }
};
