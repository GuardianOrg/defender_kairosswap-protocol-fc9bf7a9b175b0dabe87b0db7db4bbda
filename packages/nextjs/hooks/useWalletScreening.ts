import { useEffect } from "react";
import { useAccount, useDisconnect } from "wagmi";
import { useScreeningGateStore } from "~~/services/store/screeningGateStore";
import { addressValidator } from "~~/utils/addressValidator";
import { notification } from "~~/utils/scaffold-eth";

// Shown when screening disconnects the wallet. Without it the wallet just flashes "connected" and
// drops back, with nothing to tell a blocked wallet from a screening outage.
const disconnectMessage = (reason: Awaited<ReturnType<typeof addressValidator>>["reason"]) => {
  switch (reason) {
    case "blocked":
      return "This wallet did not pass compliance screening and has been disconnected.";
    case "rate_limited":
      return "Too many wallet checks from your network, so your wallet was disconnected. Wait a minute and reconnect.";
    default:
      return "Wallet screening is temporarily unavailable, so your wallet was disconnected. Please try again shortly.";
  }
};

/**
 * useWalletScreening Hook
 *
 * Singleton screening effect, mounted once at the app root (ScaffoldEthAppWithProviders).
 * Screens the connected wallet for compliance and DISCONNECTS non-compliant or unscreenable
 * wallets.
 *
 * It also publishes the cleared address to the screening gate store so the connect funnels
 * (ConnectGate, PredictionCards) keep transactional controls disabled until the connected address
 * clears — closing the brief post-connect window where a not-yet-screened wallet could submit a tx
 * before the disconnect lands.
 *
 * Runs a fresh check on every connection / address change — no client-side caching, so a stale or
 * tampered local value can't grant access. The cleared address is reset at the start of every
 * connection/address change and on disconnect, so "cleared" always reflects a completed live screen
 * of the current wallet (no stale "allow").
 */
export const useWalletScreening = () => {
  const { address, isConnected } = useAccount();
  const { disconnect } = useDisconnect();
  const markClear = useScreeningGateStore(s => s.markClear);
  const reset = useScreeningGateStore(s => s.reset);

  useEffect(() => {
    if (!isConnected || !address) {
      reset();
      return;
    }

    let cancelled = false;
    // Start every connection un-cleared so the gate reads "screening" until the live screen passes.
    reset();

    const screenAddress = async () => {
      try {
        const result = await addressValidator(address);

        if (cancelled) return;

        if (result.compliant) {
          markClear(address);
        } else {
          console.warn("Wallet screening failed — disconnecting:", {
            reason: result.reason,
            status: result.status,
            error: result.error,
          });
          notification.error(disconnectMessage(result.reason));
          disconnect();
        }
      } catch (error) {
        console.error("Error screening wallet:", error);
        // Fail closed — disconnect when screening cannot be performed.
        if (!cancelled) {
          notification.error(disconnectMessage("unavailable"));
          disconnect();
        }
      }
    };

    screenAddress();

    return () => {
      cancelled = true;
    };
  }, [address, isConnected, disconnect, markClear, reset]);
};

export default useWalletScreening;
