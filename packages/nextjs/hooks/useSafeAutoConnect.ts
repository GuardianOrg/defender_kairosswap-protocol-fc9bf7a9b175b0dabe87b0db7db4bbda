import { useEffect, useRef } from "react";
import { useAccount, useSwitchAccount } from "wagmi";
import { isSafeConnector } from "~~/utils/safeWallet";

/**
 * Inside Safe{Wallet}'s iframe the app must act as the Safe, as the Safe Apps SDK docs require:
 * "we want to automatically connect to the Safe if the app is loaded in the Safe Context"
 * (safe-global/safe-apps-sdk, packages/safe-apps-wagmi/README.md).
 *
 * wagmi's reconnect-on-mount connects the Safe there (its connector is authorized whenever the
 * Safe UI answers), but it tries connectors in config order and makes the FIRST authorized one
 * active — an injected wallet (MetaMask etc. inject into iframes too) that has ever been
 * connected to this origin wins over the Safe, and every transaction would then go from that EOA
 * instead of the Safe the user opened the app from.
 *
 * So once that first connection settles, make the Safe the active one if reconnect connected it
 * alongside another wallet. This never connects on its own — it only switches between
 * connections wagmi already made, so it cannot race reconnect — and it acts once per page load:
 * after the first settled connection, a deliberate disconnect (e.g. cancelling the Terms gate)
 * or a later wallet choice is left alone.
 */
export function useSafeAutoConnect() {
  const { connector: active, status } = useAccount();
  const { connectors: connected, switchAccount } = useSwitchAccount();
  const settled = useRef(false);

  useEffect(() => {
    if (settled.current || status !== "connected") return;
    settled.current = true;
    if (isSafeConnector(active)) return;
    const safe = connected.find(isSafeConnector);
    if (safe) switchAccount({ connector: safe });
  }, [status, active, connected, switchAccount]);
}
