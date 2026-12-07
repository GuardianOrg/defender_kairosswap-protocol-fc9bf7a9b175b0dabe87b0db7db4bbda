import { useEffect } from "react";
import { useAccount, useDisconnect } from "wagmi";
import { useGeoGate } from "~~/contexts/GeolocationContext";

/**
 * Enforces the geofence on connection STATE, not just the connect/action buttons.
 *
 * Mirrors `useWalletScreening` and `useTermsGateEnforcement`: a wallet can become connected
 * without passing a gated button — wagmi auto-reconnects on return visits, or the user's location
 * changes between sessions. Any such wallet that resolves to a blocked region is disconnected, so
 * "connected" always implies "in an allowed region".
 *
 * Acts ONLY once geo has RESOLVED to "blocked" — never during the "loading" window — so we don't
 * tear down a session before the location is known (every page load briefly looks not-allowed while
 * the lookup is in flight). Fail-closed by construction: a failed lookup resolves to "blocked" and
 * disconnects, matching `useWalletScreening`. The dev bypass is honored automatically because
 * `status` comes from `useGeoGate`, which folds it in.
 */
export function useGeoGateEnforcement() {
  const { isConnected } = useAccount();
  const { disconnect } = useDisconnect();
  const { status } = useGeoGate();

  useEffect(() => {
    if (isConnected && status === "blocked") disconnect();
  }, [isConnected, status, disconnect]);
}
