import { useCallback, useEffect, useRef } from "react";
import { useAccount, useAccountEffect, useConnections } from "wagmi";
import { useConnectGate } from "~~/hooks/useConnectGate";
import { track, useAnalyticsStarted, walletName } from "~~/utils/analytics";
import { isSafeConnector } from "~~/utils/safeWallet";

type Connection = { method: "new" | "restored"; wallet: string };

/**
 * The wallet steps of the funnel Page Viewed → Wallet Connect Clicked (ConnectGate) → Wallet Connected
 * → Wallet Ready → Transaction Prompted / Confirmed. `Wallet Connected` is sent once per connection;
 * `Wallet Ready` once the address has also cleared screening and signed the Terms (useConnectGate),
 * once per address per connection. Both carry how the connection was made (`new`, or `restored`: by
 * wagmi on load, or already open when measuring started) and the wallet brand. The address is only
 * held here to tell addresses apart; it is never sent. Used by Analytics.
 */
export function useWalletFunnel(): void {
  const started = useAnalyticsStarted();
  const { address, connector, status } = useAccount();
  const connections = useConnections();
  const { screeningStatus } = useConnectGate();
  // How wagmi made the current connection; null while disconnected.
  const method = useRef<Connection["method"] | null>(null);
  // The current connection, once its Wallet Connected has been sent.
  const reported = useRef<Connection | null>(null);
  // Addresses whose Wallet Ready has been sent in the current connection.
  const ready = useRef(new Set<string>());

  // wagmi calls this before React re-renders with the new status. Stable, so it subscribes once.
  const onConnect = useCallback(({ isReconnected }: { isReconnected: boolean }) => {
    method.current = isReconnected ? "restored" : "new";
  }, []);
  useAccountEffect({ onConnect });

  useEffect(() => {
    if (status === "disconnected") {
      method.current = null;
      reported.current = null;
      ready.current.clear();
    }
    if (!started) {
      // Not measured (yet, or any more): forget what was sent, and report a wallet that is connected
      // now as restored once measuring starts.
      reported.current = null;
      ready.current.clear();
      if (status === "connected") method.current = "restored";
      return;
    }
    if (status !== "connected" || !address) return;
    // Inside Safe{Wallet} wagmi can make an injected wallet active first; useSafeAutoConnect switches
    // to the Safe straight after, and that is the wallet this visit uses.
    if (!isSafeConnector(connector) && connections.some(c => isSafeConnector(c.connector))) return;
    // Switching accounts, or wagmi re-checking a live connection, is not a new connection.
    if (!reported.current) {
      reported.current = { method: method.current ?? "restored", wallet: walletName(connector?.name) };
      track("Wallet Connected", reported.current);
    }
    const key = address.toLowerCase();
    if (screeningStatus === "clear" && !ready.current.has(key)) {
      ready.current.add(key);
      track("Wallet Ready", { method: reported.current.method, wallet: walletName(connector?.name) });
    }
  }, [started, status, address, connector, connections, screeningStatus]);
}
