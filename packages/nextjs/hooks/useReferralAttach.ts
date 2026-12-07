import { useEffect, useRef, useState } from "react";
import { useAccount, useSignTypedData } from "wagmi";
import { useAttestationGateStore } from "~~/services/store/attestationGateStore";
import { API_BASE } from "~~/utils/apiBase";
import { buildReferralTypedData } from "~~/utils/referralAttestation";
import {
  REFERRAL_SAVED_EVENT,
  captureReferralFromLocation,
  clearSavedReferralId,
  generateReferralId,
  getSavedReferralId,
} from "~~/utils/referralId";
import { fetchSafeTypedDataSignature, isSafeConnector, signTypedDataWithSafe } from "~~/utils/safeWallet";
import { notification } from "~~/utils/scaffold-eth";
import { fetchWalletReferralState } from "~~/utils/walletRegistration";

const REQUEST_TIMEOUT_MS = 10_000;
// Retry interval for a transient failure (API down, 429/5xx) and for a Safe waiting on owners.
const RETRY_MS = 30_000;

// A signature whose POST has not settled yet, kept per address so a retry — this session or after
// a reload — re-submits it instead of prompting the wallet again. Only valid for the same referrer.
const signatureKey = (addr: string) => `kairos:referralAttestation:signature:${addr}`;

const readCachedSignature = (addr: string, referrer: string): `0x${string}` | null => {
  try {
    const parsed = JSON.parse(localStorage.getItem(signatureKey(addr)) ?? "null");
    return parsed?.referrer === referrer && typeof parsed.signature === "string" ? parsed.signature : null;
  } catch {
    return null;
  }
};

const writeCachedSignature = (addr: string, entry: { referrer: string; signature: `0x${string}` } | null) => {
  try {
    if (entry) localStorage.setItem(signatureKey(addr), JSON.stringify(entry));
    else localStorage.removeItem(signatureKey(addr));
  } catch {
    // Storage unavailable — a later retry prompts again.
  }
};

// Safe App only: a referral message proposed to the Safe's owners whose threshold was not met in
// the signer's sitting. Kept so a later run collects the finished signature instead of proposing
// a second message — same idea as the Terms flow's pending Safe attestation.
type PendingSafeReferral = { referrer: string; messageHash: `0x${string}` | null };
const safePendingKey = (addr: string) => `kairos:referralAttestation:safePending:${addr}`;

const readPendingSafeReferral = (addr: string, referrer: string): PendingSafeReferral | null => {
  try {
    const parsed = JSON.parse(localStorage.getItem(safePendingKey(addr)) ?? "null");
    if (parsed?.referrer !== referrer) return null;
    if (parsed.messageHash !== null && typeof parsed.messageHash !== "string") return null;
    return parsed as PendingSafeReferral;
  } catch {
    return null;
  }
};

const writePendingSafeReferral = (addr: string, pending: PendingSafeReferral | null) => {
  try {
    if (pending) localStorage.setItem(safePendingKey(addr), JSON.stringify(pending));
    else localStorage.removeItem(safePendingKey(addr));
  } catch {
    // Storage unavailable — the next run proposes the message again.
  }
};

/**
 * Records a referral for a wallet that signed the Terms WITHOUT one — the referral code
 * arrived on a `?rid=` link only after the wallet's first
 * attestation (which is the only place hooks/useTermsAcceptanceSync binds a referrer).
 *
 * Once the connected address is attested and a referrer id is stashed (utils/referralId), asks
 * the API whether the wallet already has a referrer. If it does, the stash is dropped silently —
 * `users.referred_by` is never overwritten, so there is nothing to sign. If it does not, the
 * wallet signs an EIP-712 referral message naming the code (utils/referralAttestation) and
 * POST /referral/attach verifies that signature before filling `referred_by`, so only the
 * wallet's owner can attribute it. Declining the prompt just drops the stash: unlike the Terms
 * attestation, a referral is optional and never disconnects. A Safe whose other owners still have
 * to sign keeps the proposed message and is polled until they finish (no second proposal).
 *
 * Also captures `?rid=` on mount, so a direct referral link is stashed on every page, and
 * listens for REFERRAL_SAVED_EVENT, so a newly stashed referral is handled straight away. Mounted once at the app root.
 */
export function useReferralAttach() {
  const { address, isConnected, connector } = useAccount();
  const isSafe = isSafeConnector(connector);
  const { signTypedDataAsync } = useSignTypedData();
  const attestedAddress = useAttestationGateStore(s => s.attestedAddress);
  const [savedNonce, setSavedNonce] = useState(0);
  // One attempt at a time per (address, referrer).
  const inFlight = useRef<Set<string>>(new Set());
  // The address an attempt may still act for. An attempt that resumes after an await must not
  // prompt, or settle the stash, once the user has switched accounts or disconnected: the wallet
  // would sign the OLD address's payload and the rejection would drop the new account's referral.
  const activeAddress = useRef<string | null>(null);
  // Re-runs the effect after a transient failure, or while a Safe referral waits on its owners.
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (pollTimer.current) clearTimeout(pollTimer.current);
    },
    [],
  );

  useEffect(() => {
    captureReferralFromLocation();
    const onSaved = () => setSavedNonce(n => n + 1);
    window.addEventListener(REFERRAL_SAVED_EVENT, onSaved);
    return () => window.removeEventListener(REFERRAL_SAVED_EVENT, onSaved);
  }, []);

  useEffect(() => {
    activeAddress.current = isConnected && address ? address.toLowerCase() : null;
    if (!isConnected || !address) return;
    const addr = address.toLowerCase();
    // Until the wallet's Terms attestation is recorded, the stash belongs to that flow, which
    // signs it into the attestation itself.
    if (attestedAddress !== addr) return;

    const referrer = getSavedReferralId();
    if (!referrer) return;
    if (referrer === generateReferralId(address)) {
      clearSavedReferralId();
      return;
    }

    const key = `${addr}:${referrer}`;
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key);

    const isStale = () => activeAddress.current !== addr;
    // Settle only the referral this attempt was about — a newer one saved meanwhile is kept.
    const settle = () => {
      writePendingSafeReferral(addr, null);
      writeCachedSignature(addr, null);
      if (getSavedReferralId() === referrer) clearSavedReferralId();
    };
    const pollLater = () => {
      if (pollTimer.current) return;
      pollTimer.current = setTimeout(() => {
        pollTimer.current = null;
        setSavedNonce(n => n + 1);
      }, RETRY_MS);
    };

    const run = async () => {
      const state = await fetchWalletReferralState(address);
      if (isStale()) return;
      // API unreachable: keep the stash and try again shortly.
      if (!state) {
        pollLater();
        return;
      }
      // No user row yet (the Terms record is still landing): the next attestation change re-runs this.
      if (!state.registered) return;
      if (state.referred) {
        settle();
        return;
      }

      let signature = readCachedSignature(addr, referrer) ?? undefined;
      const typedData = buildReferralTypedData(address, referrer);
      // Safe: a message the owners are still signing — collect its signature, never propose another.
      const pendingSafe = !signature && isSafe ? readPendingSafeReferral(addr, referrer) : null;
      if (pendingSafe) {
        const collected = await fetchSafeTypedDataSignature(typedData, pendingSafe.messageHash).catch(() => null);
        if (isStale()) return;
        if (!collected) {
          pollLater();
          return;
        }
        signature = collected;
        writeCachedSignature(addr, { referrer, signature });
      }
      if (!signature) {
        try {
          if (isSafe) {
            const result = await signTypedDataWithSafe(typedData);
            if ("pending" in result) {
              // More owners must sign in the Safe app: keep the proposal and poll for the result.
              writePendingSafeReferral(addr, { referrer, messageHash: result.messageHash });
              notification.info(
                "Your Safe needs more owner signatures on the Kairos referral. It is applied once they sign it in the Safe app.",
                { duration: 15_000 },
              );
              pollLater();
              return;
            }
            signature = result.signature;
          } else {
            signature = await signTypedDataAsync(typedData);
          }
        } catch {
          // Account switched mid-prompt: not this address's answer, leave the stash alone.
          if (isStale()) return;
          // Declined or failed — the referral is optional; don't ask again.
          settle();
          return;
        }
        // Signed by whoever is connected NOW; if that is no longer `address`, drop it.
        if (isStale()) return;
        writeCachedSignature(addr, { referrer, signature });
      }

      try {
        const response = await fetch(`${API_BASE}/referral/attach`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ address, referrer, signature }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (response.ok) {
          notification.success("Referral applied");
        } else if (response.status >= 500 || response.status === 429) {
          // Transient — keep the stash and the signature, and retry without a prompt.
          console.error("Failed to record referral:", response.status);
          pollLater();
          return;
        } else {
          // 409 already referred (never overwritten), 400 rejected, 404 no user row: settled.
          const data = await response.json().catch(() => ({}));
          if (response.status !== 409) console.error("Referral rejected:", data.error || response.status);
        }
        // Switched accounts while posting: the stash now belongs to the new account's attempt.
        if (!isStale()) settle();
      } catch (error) {
        console.error("Network error recording referral:", error);
        pollLater();
      }
    };

    run().finally(() => inFlight.current.delete(key));
  }, [address, isConnected, isSafe, attestedAddress, savedNonce, signTypedDataAsync]);
}
