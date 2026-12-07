import { create } from "zustand";

/**
 * Holds the wallet address that has passed compliance screening on the current session.
 *
 * The screening effect (hooks/useWalletScreening) is a singleton mounted once at the app root; it
 * disconnects non-compliant wallets AND publishes the cleared address here, so every connect funnel
 * (ConnectGate, PredictionCards) can keep transactional controls disabled until the connected
 * address clears — closing the brief post-connect window where a not-yet-screened wallet could act.
 *
 * Derive the gate from the CURRENT connected address vs `clearedAddress` (see useConnectGate): a
 * freshly-connected or changed address never matches, so it reads as "screening" with no flash.
 * There is no cached "allow" across sessions — the address is reset on every new connection and on
 * disconnect, so "cleared" always reflects a completed live screen of the current wallet.
 */
type ScreeningGateState = {
  /** Lowercased address that passed screening this session, or null. */
  clearedAddress: string | null;
  markClear: (address: string) => void;
  reset: () => void;
};

export const useScreeningGateStore = create<ScreeningGateState>(set => ({
  clearedAddress: null,
  markClear: address => set({ clearedAddress: address.toLowerCase() }),
  reset: () => set({ clearedAddress: null }),
}));
