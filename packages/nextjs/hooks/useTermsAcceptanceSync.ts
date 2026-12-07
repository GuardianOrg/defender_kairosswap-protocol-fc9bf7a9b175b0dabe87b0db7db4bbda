import { useEffect, useRef, useState } from "react";
import { useAccount, useDisconnect, useSignTypedData } from "wagmi";
import { useAttestationGateStore } from "~~/services/store/attestationGateStore";
import { useTermsGateStore } from "~~/services/store/termsGateStore";
import { API_BASE } from "~~/utils/apiBase";
import { REFERRAL_STORAGE_KEY, generateReferralId, isReferralId } from "~~/utils/referralId";
import { fetchSafeTypedDataSignature, isSafeConnector, signTypedDataWithSafe } from "~~/utils/safeWallet";
import { notification } from "~~/utils/scaffold-eth";
import {
  TERMS_VERSION,
  clearTermsAcceptanceFor,
  hasAcceptedTermsFor,
  hasTermsSyncedMarker,
  markTermsSynced,
  termsSyncedKey,
} from "~~/utils/termsAcceptance";
import {
  ATTESTATION_STATEMENT,
  RISK_ACKNOWLEDGMENT,
  TERMS_AGREEMENT,
  buildAttestationTypedData,
} from "~~/utils/termsAttestation";
import { fetchTermsRecorded } from "~~/utils/termsStatus";

// Every environment requires and records the attestation. API_BASE routes non-prod builds
// (dev, preview, local) to the dev API/DB, so only prod writes the compliance table.
const TERMS_API_URL = `${API_BASE}/terms/accept`;

type SignedAttestation = {
  agreement: string;
  statement: string;
  riskAcknowledgment: string;
  signedAt: string;
  referrer: string;
  signature: `0x${string}`;
};

// A signature whose POST failed is cached so the retry re-submits without re-prompting the
// wallet. A cache entry whose sentences no longer match the current wording is stale
// (copy changed without a version bump) and is ignored. Likewise, a cache whose `referrer`
// differs from the currently-computed one — or is missing — is stale: a referral appeared or
// changed since signing, and the signature must cover it, so we force a fresh signature.
const readCachedAttestation = (key: string, currentReferrer: string): SignedAttestation | null => {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      typeof parsed?.signature !== "string" ||
      typeof parsed?.signedAt !== "string" ||
      typeof parsed?.referrer !== "string" ||
      parsed?.referrer !== currentReferrer ||
      parsed?.agreement !== TERMS_AGREEMENT ||
      parsed?.statement !== ATTESTATION_STATEMENT ||
      parsed?.riskAcknowledgment !== RISK_ACKNOWLEDGMENT
    ) {
      return null;
    }
    return parsed as SignedAttestation;
  } catch {
    return null;
  }
};

// Safe App only: an attestation proposed to the Safe's owners whose signature threshold was not
// met in the signer's sitting. The message is already queued in the Safe app, so a later run
// collects its signature rather than proposing a second one. Same staleness rules as the signed
// cache: a wording or referrer change invalidates it (the owners would be signing old text).
type PendingSafeAttestation = {
  agreement: string;
  statement: string;
  riskAcknowledgment: string;
  signedAt: string;
  referrer: string;
  messageHash: `0x${string}` | null;
};

const readPendingSafeAttestation = (key: string, currentReferrer: string): PendingSafeAttestation | null => {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      typeof parsed?.signedAt !== "string" ||
      typeof parsed?.referrer !== "string" ||
      parsed?.referrer !== currentReferrer ||
      (parsed?.messageHash !== null && typeof parsed?.messageHash !== "string") ||
      parsed?.agreement !== TERMS_AGREEMENT ||
      parsed?.statement !== ATTESTATION_STATEMENT ||
      parsed?.riskAcknowledgment !== RISK_ACKNOWLEDGMENT
    ) {
      return null;
    }
    return parsed as PendingSafeAttestation;
  } catch {
    return null;
  }
};

/**
 * Requires an EIP-712 wallet signature over the jurisdiction attestation, then writes the
 * durable, address-tied record of Terms acceptance + attestation (signature included).
 *
 * The Terms modal (opened by useTermsGateEnforcement for a connected wallet with no acceptance
 * of the current Terms on record) captures the checkbox acceptance; the signature and server
 * record happen here. Gated on `hasAcceptedTermsFor(address)` so we only act on a genuine
 * click-through of the modal BY THIS ADDRESS on this browser — never a silent auto-reconnect
 * of a pre-gate session, and never a wallet switch to an address that has not seen the modal
 * (useTermsGateEnforcement opens it for them first).
 *
 * The signature is REQUIRED to stay connected: if the user rejects the wallet prompt (or
 * signing fails), the wallet is disconnected and this address's acceptance is cleared, so a
 * reconnect re-opens the modal rather than re-prompting the wallet — at most one signature
 * request per click-through, never a prompt loop through auto-reconnect. The signed
 * message embeds the exact attestation sentence (ATTESTATION_STATEMENT) so the wallet
 * displays verbatim what is being certified; signing is off-chain — no gas, no public record.
 *
 * A per-(version, address) localStorage marker avoids re-posting every session; the endpoint
 * also dedups by (wallet_address, terms_version) as a backstop. If the account is switched
 * mid-prompt the signature may not recover to `address` — server-side verification rejects
 * that with a 400, which drops the cached signature, notifies, and disconnects; the next
 * connect re-prompts a fresh signature.
 *
 * Safe App (utils/safeWallet.ts): the signature is EIP-1271 — the Safe UI collects owner
 * signatures over the typed data and the endpoint verifies it against the Safe contract. A
 * 1-of-1 Safe signs in one sitting exactly like an EOA. When the Safe needs more owners, the
 * message waits in the Safe app: the wallet stays connected (there is nothing to re-prompt),
 * transactional controls stay locked behind the attestation gate, and the retry timer polls
 * the Safe for the finished signature — so the other owners' signing unlocks the app without
 * a reconnect. Rejecting the Safe prompt disconnects, as for an EOA.
 */
export function useTermsAcceptanceSync() {
  const { address, isConnected, connector } = useAccount();
  const isSafe = isSafeConnector(connector);
  const { disconnect } = useDisconnect();
  const { signTypedDataAsync } = useSignTypedData();
  // Re-run after an acceptance even when wallet state is unchanged — e.g. an already-connected
  // wallet forced through the enforcement modal, where nothing in wagmi changes on accept.
  const acceptedNonce = useTermsGateStore(s => s.acceptedNonce);
  // In-flight attempts keyed per (version, address) — not a single flag — so a signature
  // prompt or POST for one address never blocks handling a different address the user
  // switches to mid-request.
  const inFlight = useRef<Set<string>>(new Set());
  // A signed-but-unrecorded attestation (API/DB outage) retries on a timer so recovery
  // doesn't require a refresh or reconnect: the timer bumps retryNonce, which re-runs the
  // effect through its normal guards. A spurious firing is harmless — the effect early-
  // returns once synced.
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  // The address a run may still act for. A run that resumes after an await (the status lookup)
  // must not prompt the wallet when the user has switched accounts or disconnected meanwhile —
  // it would request a signature over the OLD address's payload from whoever is connected now,
  // and the rejection/400 would disconnect them. Set on every effect run, cleared on disconnect.
  const activeAddress = useRef<string | null>(null);

  // Clear any pending retry on unmount only (the hook is mounted once at the app root).
  useEffect(
    () => () => {
      if (retryTimer.current) clearTimeout(retryTimer.current);
    },
    [],
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    activeAddress.current = isConnected && address ? address.toLowerCase() : null;
    if (!isConnected || !address) return;
    // Only act if THIS address accepted via the modal on this browser.
    if (!hasAcceptedTermsFor(address)) return;

    const addr = address.toLowerCase();
    const syncedKey = termsSyncedKey(addr);
    const signatureKey = `kairos:termsAttestation:v${TERMS_VERSION}:${addr}`;
    const pendingSafeKey = `kairos:termsAttestation:safePending:v${TERMS_VERSION}:${addr}`;
    // Publishes "this address has completed its signed attestation" for the connect-funnel
    // gate (useConnectGate) — transactional controls stay disabled until this fires.
    const markAttested = () => useAttestationGateStore.getState().markAttested(addr);

    // The referrer to sign: the captured id (a `?rid=` link via useReferral / useReferralAttach,
    // which write REFERRAL_STORAGE_KEY), but only if it is a valid 8-char base62 id AND not the user's own id
    // (self-referral). Anything else — no capture, malformed, self-referral, or storage
    // unavailable — signs the empty string (no referral). Folding it into the signature is what
    // binds the referral to this address's owner; it is consumed here (signed + posted) rather
    // than by a standalone /referral write, and the API stores it as `users.referred_by` on the
    // wallet's first attributed acceptance.
    let referrer = "";
    try {
      const rid = localStorage.getItem(REFERRAL_STORAGE_KEY);
      if (rid && isReferralId(rid) && rid !== generateReferralId(address)) {
        referrer = rid;
      }
    } catch {
      // Storage unavailable — sign with no referral.
    }

    if (hasTermsSyncedMarker(addr)) {
      // Returning signer (marker persists across sessions) — unlock the gate for them.
      markAttested();
      return;
    }

    if (inFlight.current.has(syncedKey)) return;
    inFlight.current.add(syncedKey);

    // Re-attempt a failed POST after 30s without user action — but only while a cached
    // signature (or, for a Safe, a message already proposed to its owners) exists, so a
    // retry can never spontaneously re-open the wallet prompt (e.g. after a 400 dropped the
    // cache, or if the cache write itself failed).
    const scheduleRetry = () => {
      if (
        retryTimer.current ||
        (!readCachedAttestation(signatureKey, referrer) && !readPendingSafeAttestation(pendingSafeKey, referrer))
      ) {
        return;
      }
      retryTimer.current = setTimeout(() => {
        retryTimer.current = null;
        setRetryNonce(n => n + 1);
      }, 30_000);
    };

    const markSynced = () => {
      // Unlock the gate regardless of storage health — the attestation itself is done.
      markAttested();
      markTermsSynced(addr);
      try {
        localStorage.removeItem(signatureKey);
        localStorage.removeItem(pendingSafeKey);
        // The captured referral id is deliberately NOT cleared here: the wallet may have been
        // recorded without it (an existing user, signed on another device, or a code entered
        // mid-flight). hooks/useReferralAttach picks it up once this address is attested and
        // clears it — without a prompt when the API already has a referrer for the wallet.
      } catch {
        // Storage unavailable — endpoint dedup prevents duplicate rows on retry.
      }
    };

    const cacheAttestation = (attestation: SignedAttestation) => {
      try {
        localStorage.setItem(signatureKey, JSON.stringify(attestation));
      } catch {
        // Storage unavailable — a failed POST below will re-prompt next session.
      }
    };

    const run = async () => {
      try {
        let attestation = readCachedAttestation(signatureKey, referrer);

        // Safe: a message the owners are still signing — collect its signature, never
        // propose another. Until they finish, keep the gate locked and poll on the retry timer.
        const pendingSafe = !attestation && isSafe ? readPendingSafeAttestation(pendingSafeKey, referrer) : null;
        if (pendingSafe) {
          const signature = await fetchSafeTypedDataSignature(
            buildAttestationTypedData(address, pendingSafe.signedAt, referrer),
            pendingSafe.messageHash,
          ).catch((error: unknown) => {
            console.error("Could not check the Safe for the attestation signature:", error);
            return null;
          });
          if (!signature) {
            scheduleRetry();
            return;
          }
          attestation = {
            agreement: TERMS_AGREEMENT,
            statement: ATTESTATION_STATEMENT,
            riskAcknowledgment: RISK_ACKNOWLEDGMENT,
            signedAt: pendingSafe.signedAt,
            referrer,
            signature,
          };
          cacheAttestation(attestation);
        }

        if (!attestation) {
          // Nothing signed or proposed on this browser. Before asking the wallet, ask the API:
          // the address may already be recorded (signed on another browser/device, or a Safe
          // whose owners finished in the Safe app). A recorded row implies a verified signature,
          // so it is synced exactly like a POST of our own; only an unknown address signs.
          const recorded = await fetchTermsRecorded(address);
          // Switched accounts or disconnected during the lookup: this run is stale. The effect
          // run for the new address (if any) handles it from scratch; never prompt for this one.
          if (activeAddress.current !== addr) return;
          if (recorded) {
            markSynced();
            return;
          }
          const signedAt = new Date().toISOString();
          let signature: `0x${string}`;
          try {
            const typedData = buildAttestationTypedData(address, signedAt, referrer);
            if (isSafe) {
              const result = await signTypedDataWithSafe(typedData);
              if ("pending" in result) {
                try {
                  const pending: PendingSafeAttestation = {
                    agreement: TERMS_AGREEMENT,
                    statement: ATTESTATION_STATEMENT,
                    riskAcknowledgment: RISK_ACKNOWLEDGMENT,
                    signedAt,
                    referrer,
                    messageHash: result.messageHash,
                  };
                  localStorage.setItem(pendingSafeKey, JSON.stringify(pending));
                } catch {
                  // Storage unavailable — the next connection proposes the message again.
                }
                notification.info(
                  "Your Safe needs more owner signatures on the Kairos attestation. Once the other owners sign it in the Safe app, Kairos unlocks automatically.",
                  { duration: 15_000 },
                );
                scheduleRetry();
                return;
              }
              signature = result.signature;
            } else {
              signature = await signTypedDataAsync(typedData);
            }
          } catch {
            // Rejected or failed — the signed attestation is required to use the Services,
            // so the wallet cannot stay connected without it. Drop this address's acceptance
            // first: if the wallet auto-reconnects, the enforcement gate shows the modal
            // again instead of this effect firing another wallet prompt.
            clearTermsAcceptanceFor(address);
            notification.error(
              "You must sign the attestation to use Kairos. Your wallet has been disconnected — reconnect to try again.",
            );
            disconnect();
            return;
          }
          attestation = {
            agreement: TERMS_AGREEMENT,
            statement: ATTESTATION_STATEMENT,
            riskAcknowledgment: RISK_ACKNOWLEDGMENT,
            signedAt,
            referrer,
            signature,
          };
          cacheAttestation(attestation);
        }

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 10_000);
        try {
          const response = await fetch(TERMS_API_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              address,
              termsVersion: TERMS_VERSION,
              attestedNotRestricted: true,
              agreement: attestation.agreement,
              statement: attestation.statement,
              riskAcknowledgment: attestation.riskAcknowledgment,
              signedAt: attestation.signedAt,
              referrer: attestation.referrer,
              signature: attestation.signature,
            }),
            signal: controller.signal,
          });

          // Mark synced only when the record is durably persisted: 2xx (created) or 409
          // (already recorded). Everything else — 400 (invalid payload or a signature that
          // fails server-side verification), 5xx, or a network error — leaves the marker
          // unset so the next connection retries. A repeated attempt is cheap; a
          // silently-suppressed missing record is not.
          if (response.ok || response.status === 409) {
            markSynced();
          } else if (response.status === 400) {
            // The server rejected this exact payload — re-POSTing it can never succeed
            // (e.g. the signature doesn't recover to the address, or client/server
            // wording is out of sync). Mirror the rejection path: drop the cache,
            // notify, disconnect. The next connect re-prompts one fresh signature.
            // Deliberately NO auto-retry — with the cause still present it would
            // loop wallet prompts; leaving the user connected-but-locked with no
            // feedback until a manual refresh is the failure mode this avoids.
            try {
              localStorage.removeItem(signatureKey);
              localStorage.removeItem(pendingSafeKey);
            } catch {
              // Storage unavailable — nothing cached to drop.
            }
            const data = await response.json().catch(() => ({}));
            console.error("Terms attestation rejected by server:", data.error || response.status);
            notification.error("Your attestation could not be verified. Reconnect your wallet to try again.");
            disconnect();
          } else {
            const data = await response.json().catch(() => ({}));
            console.error("Failed to record terms acceptance:", data.error || response.status);
            scheduleRetry();
          }
        } catch (error) {
          // Network error / timeout — signature stays cached; the scheduled retry (and any
          // future connection) re-POSTs without re-prompting the wallet.
          console.error("Network error recording terms acceptance:", error);
          scheduleRetry();
        } finally {
          clearTimeout(timeoutId);
        }
      } finally {
        inFlight.current.delete(syncedKey);
      }
    };

    run();
  }, [address, isConnected, isSafe, acceptedNonce, retryNonce, signTypedDataAsync, disconnect]);
}
