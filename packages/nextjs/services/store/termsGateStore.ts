import { create } from "zustand";
import { recordTermsAcceptance } from "~~/utils/termsAcceptance";

/**
 * Drives the Terms-of-Service acceptance gate.
 *
 * The gate is decided AFTER the wallet connects, per address (hooks/useTermsGateEnforcement):
 * a wallet whose acceptance of the current Terms is on record — this browser's marker, or the
 * API's `/terms/status` — is let straight in; any other connected wallet gets `openGate()`, and
 * cancelling disconnects it (handled in the modal), since it can't stay connected without
 * accepting. Asking only once the address is known is what spares a returning user on a new
 * browser or device from accepting and signing again.
 *
 * The modal itself (components/TermsAcceptanceModal) is mounted once globally and
 * reads this store, so every entry point shares one gate and one modal.
 */
type TermsGateState = {
  isOpen: boolean;
  /**
   * Bumped on every `accept()`. A reactive signal for listeners (e.g. useTermsAcceptanceSync)
   * to re-run after acceptance — localStorage isn't reactive, and the wallet is already
   * connected, so no wagmi state changes to trigger the server sync otherwise.
   */
  acceptedNonce: number;
  openGate: () => void;
  /** `address` is the connected wallet the acceptance belongs to. */
  accept: (address: string) => void;
  cancel: () => void;
};

export const useTermsGateStore = create<TermsGateState>((set, get) => ({
  isOpen: false,
  acceptedNonce: 0,
  openGate: () => {
    if (get().isOpen) return;
    set({ isOpen: true });
  },
  accept: address => {
    recordTermsAcceptance(address);
    set({ isOpen: false, acceptedNonce: get().acceptedNonce + 1 });
  },
  cancel: () => set({ isOpen: false }),
}));
