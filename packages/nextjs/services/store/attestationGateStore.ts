import { create } from "zustand";

/**
 * Holds the wallet address whose signed Terms attestation is complete (signature obtained
 * and, in prod, durably recorded).
 *
 * The attestation effect (hooks/useTermsAcceptanceSync) is a singleton mounted once at the
 * app root; it prompts for the EIP-712 signature after connect and publishes the completed
 * address here, so every connect funnel (ConnectGate, PredictionCards) can keep
 * transactional controls disabled until the connected address has actually signed. Without
 * this, a user who IGNORES the wallet's signature prompt (rejecting it disconnects, but
 * dismissing/ignoring it throws nothing) would remain connected with full access.
 *
 * Derive the gate from the CURRENT connected address vs `attestedAddress` (see
 * useConnectGate): a freshly-connected unsigned address never matches, so it fails closed
 * with no flash. Unlike screening, a completed attestation is durable (localStorage synced
 * marker + server record), so a stale entry from earlier in the session is harmless — a
 * re-connecting signed address re-marks itself via its synced marker.
 */
type AttestationGateState = {
  /** Lowercased address whose signed attestation is complete, or null. */
  attestedAddress: string | null;
  markAttested: (address: string) => void;
};

export const useAttestationGateStore = create<AttestationGateState>(set => ({
  attestedAddress: null,
  markAttested: address => set({ attestedAddress: address.toLowerCase() }),
}));
