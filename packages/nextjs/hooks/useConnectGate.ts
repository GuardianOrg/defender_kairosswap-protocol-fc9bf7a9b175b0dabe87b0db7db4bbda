import { useAccount } from "wagmi";
import { useGeoGate } from "~~/contexts/GeolocationContext";
import { useAttestationGateStore } from "~~/services/store/attestationGateStore";
import { useScreeningGateStore } from "~~/services/store/screeningGateStore";

export type ScreeningGateStatus = "idle" | "screening" | "clear";

/**
 * Single source of truth for the connect gates shared by every connect entry point.
 *
 * - `blockedLabel`: the fail-closed geofence label, or null when the region is allowed. When
 *   non-null, render a disabled button with this text instead of any connect/action button.
 * - `status`: "loading" while the geo lookup is in flight, "blocked" once it resolves to a blocked
 *   region, "allowed" otherwise. Use it to show a spinner during "loading" rather than the
 *   placeholder `blockedLabel` ("Checking location…").
 * - `screeningStatus`: "clear" once the connected address has BOTH passed wallet screening AND
 *   completed its signed Terms attestation; "screening" while either is still outstanding (the
 *   brief post-connect window, an unanswered wallet signature prompt, or right after the address
 *   changes); "idle" when no wallet is connected. Gate transactional controls on `=== "clear"`.
 *   Both checks can only run AFTER connection, so each is derived from the connected address vs
 *   the address the global effects (`useWalletScreening`, `useTermsAcceptanceSync`) have published
 *   — never matching a fresh/changed address, so it fails closed with no flash. The attestation
 *   half is what keeps controls locked for a user who IGNORES the signature prompt (rejecting it
 *   disconnects, but dismissing it leaves the wallet connected).
 *
 * Prefer the `<ConnectGate>` component, which wires these into the standard RainbowKit connect
 * button so the connected-state UI can't render until the gates pass. Use this hook directly only
 * for non-standard connect flows — e.g. a one-click `connect({ connector })` that never opens the
 * RainbowKit modal (see PredictionCards).
 */
export function useConnectGate() {
  const { blockedLabel, status } = useGeoGate();
  const { address, isConnected } = useAccount();
  const clearedAddress = useScreeningGateStore(s => s.clearedAddress);
  const attestedAddress = useAttestationGateStore(s => s.attestedAddress);

  // `clearedAddress` is reset by useWalletScreening on every disconnect and at the start of each
  // screen, and the gate reads "idle" whenever disconnected — so a match here always means a screen
  // completed for the CURRENT connection, never a stale clearance carried across a reconnect.
  // `attestedAddress` is durable by design (a completed attestation is backed by the localStorage
  // synced marker), so a match across reconnects of the same address is a true positive.
  const screeningStatus: ScreeningGateStatus =
    !isConnected || !address
      ? "idle"
      : clearedAddress === address.toLowerCase() && attestedAddress === address.toLowerCase()
        ? "clear"
        : "screening";

  return { blockedLabel, status, screeningStatus };
}
