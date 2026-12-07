import { useEffect } from "react";
import { useAccount } from "wagmi";
import { useAttestationGateStore } from "~~/services/store/attestationGateStore";
import { useTermsGateStore } from "~~/services/store/termsGateStore";
import { hasAcceptedTermsFor, markTermsSynced } from "~~/utils/termsAcceptance";
import { fetchTermsRecorded } from "~~/utils/termsStatus";

/**
 * The Terms gate: decided on connection STATE, per ADDRESS, once the wallet is connected —
 * whether it connected through a connect button, auto-reconnected on a return visit, was
 * switched to inside the wallet, or had its acceptance invalidated by a TERMS_VERSION bump.
 * If the connected address has no acceptance of the current Terms on record, the modal opens
 * (cancelling it disconnects the wallet), so "connected" always implies "this address
 * accepted the current Terms". The signature prompt (useTermsAcceptanceSync) only ever follows
 * an acceptance by the same address, so a wallet switch shows the modal, never a bare prompt.
 *
 * Order of evidence: this browser's storage first; failing that, the API's record
 * (GET /terms/status) — a returning signer on a new browser/device, or a Safe whose owners
 * finished signing in the Safe app, is let straight in: the synced marker is written and the
 * attestation gate unlocked, exactly as if this browser had recorded the row. Only when neither
 * knows the address (or the API can't answer) does the modal open — a new wallet, or a user
 * who signed an older version and must accept and sign the current one. While the API is
 * asked, the gate stays closed and transactional controls stay locked (attestation gate) — no
 * flash.
 */
export function useTermsGateEnforcement() {
  const { address, isConnected } = useAccount();

  useEffect(() => {
    if (!isConnected || !address) {
      // Disconnected from the wallet itself while prompted: nothing left to gate.
      if (useTermsGateStore.getState().isOpen) useTermsGateStore.getState().cancel();
      return;
    }
    if (hasAcceptedTermsFor(address)) return;

    let cancelled = false;
    fetchTermsRecorded(address).then(recorded => {
      // The address changed or disconnected while we asked — the next run handles it.
      if (cancelled) return;
      if (recorded) {
        markTermsSynced(address);
        useAttestationGateStore.getState().markAttested(address);
        return;
      }
      useTermsGateStore.getState().openGate();
    });
    return () => {
      cancelled = true;
    };
  }, [isConnected, address]);
}
