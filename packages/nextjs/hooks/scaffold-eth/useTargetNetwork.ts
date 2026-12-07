import { useEffect, useMemo } from "react";
import { useAccount } from "wagmi";
import { useGlobalState } from "~~/services/store/store";
import { ChainWithAttributes, getTargetNetworks } from "~~/utils/scaffold-eth";

/**
 * The app's active network: the connected wallet's chain while it is one this deployment
 * enables, otherwise the browse network held in the store (seeded from the first enabled
 * network). "Enabled" is getTargetNetworks() — the NEXT_PUBLIC_ENABLED_CHAINS allowlist,
 * mainnet only on a prod build whose var is unset.
 */
export function useTargetNetwork(): { targetNetwork: ChainWithAttributes } {
  const { chain } = useAccount();
  const targetNetwork = useGlobalState(({ targetNetwork }) => targetNetwork);
  const setTargetNetwork = useGlobalState(({ setTargetNetwork }) => setTargetNetwork);
  const detour = useGlobalState(({ orderBookDetourChainId }) => orderBookDetourChainId);
  const setDetour = useGlobalState(({ setOrderBookDetourChainId }) => setOrderBookDetourChainId);

  useEffect(() => {
    const enabled = getTargetNetworks();
    // A wallet left on the order book's chain after leaving the order book isn't followed until it moves
    // (AutoSwitchToAllowedChain, store orderBookDetourChainId); once it does, it is followed again.
    if (detour !== null && chain?.id !== detour) setDetour(null);
    const walletNetwork = detour !== null && chain?.id === detour ? undefined : enabled.find(n => n.id === chain?.id);
    if (walletNetwork) {
      // The wallet's chain is authoritative while it is an enabled network. A wallet
      // on a chain this deployment does not expose (e.g. Base on the mainnet-only prod
      // build) is deliberately NOT followed: the browse network stays put, the header
      // shows the "Wrong network" dropdown offering the enabled chain, and
      // AutoSwitchToAllowedChain prompts the hop — the app never renders or reads a
      // chain the deployment has ruled out.
      if (walletNetwork.id !== targetNetwork.id) setTargetNetwork(walletNetwork);
      return;
    }
    // No wallet-driven pick: keep the browse network inside the enabled list. The store
    // already seeds from enabled[0] — the first network NEXT_PUBLIC_ENABLED_CHAINS lists
    // (mainnet on prod) — and getTargetNetworks() is env-only, so server and client agree.
    // This stays as a safety net for a store value that ends up outside the list
    // afterwards, e.g. a wallet-driven pick left behind by a disconnect.
    if (enabled.length > 0 && !enabled.some(n => n.id === targetNetwork.id)) {
      setTargetNetwork(enabled[0]);
    }
  }, [chain?.id, setTargetNetwork, targetNetwork.id, detour, setDetour]);

  return useMemo(() => ({ targetNetwork }), [targetNetwork]);
}
