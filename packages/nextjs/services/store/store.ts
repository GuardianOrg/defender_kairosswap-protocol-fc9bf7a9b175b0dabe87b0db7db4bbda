import { create } from "zustand";
import type { SwapEntity } from "~~/hooks/useIndexer";
import { ChainWithAttributes, getTargetNetworks } from "~~/utils/scaffold-eth";

/**
 * Zustand Store
 *
 * You can add global state to the app using this useGlobalState, to get & set
 * values from anywhere in the app.
 *
 * Think about it as a global useState.
 */

// Optimistic swap entries written immediately after a successful buySwap tx so
// the user sees their position before the indexer catches up. Shape matches the
// indexer's SwapEntity so the portfolio merge path doesn't need a second code path.
export type OptimisticSwap = SwapEntity & { addedAt: number };

type GlobalState = {
  nativeCurrency: {
    price: number;
    isFetching: boolean;
  };
  setNativeCurrencyPrice: (newNativeCurrencyPriceState: number) => void;
  setIsNativeCurrencyFetching: (newIsNativeCurrencyFetching: boolean) => void;
  targetNetwork: ChainWithAttributes;
  setTargetNetwork: (newTargetNetwork: ChainWithAttributes) => void;
  optimisticSwaps: OptimisticSwap[];
  addOptimisticSwap: (swap: OptimisticSwap) => void;
  removeOptimisticSwap: (chain: string, swapId: string) => void;
  pruneOptimisticSwaps: (maxAgeMs: number) => void;
  /**
   * Chain a Krystals claim is in flight on (KrystalsDistributor lives on Base), or null. While set,
   * AutoSwitchToAllowedChain leaves the wallet on that chain even when the deployment doesn't enable it.
   */
  crossChainClaimChainId: number | null;
  setCrossChainClaimChainId: (chainId: number | null) => void;
  /**
   * The network the visitor was browsing when they opened an order book page (utils/orderBookFlag.ts
   * isOrderBookPath), or null off it: the app goes back to it when they leave.
   */
  orderBookReturnNetwork: ChainWithAttributes | null;
  setOrderBookReturnNetwork: (network: ChainWithAttributes | null) => void;
  /**
   * The order book's chain while a wallet switched there for it is still on it after leaving the order book, or
   * null. useTargetNetwork doesn't follow the wallet to it meanwhile, so the rest of the app keeps showing the
   * network browsed before; the wallet is asked to switch only when the visitor acts (each write switches first).
   */
  orderBookDetourChainId: number | null;
  setOrderBookDetourChainId: (chainId: number | null) => void;
};

export const useGlobalState = create<GlobalState>(set => ({
  nativeCurrency: {
    price: 0,
    isFetching: true,
  },
  setNativeCurrencyPrice: (newValue: number): void =>
    set(state => ({ nativeCurrency: { ...state.nativeCurrency, price: newValue } })),
  setIsNativeCurrencyFetching: (newValue: boolean): void =>
    set(state => ({ nativeCurrency: { ...state.nativeCurrency, isFetching: newValue } })),
  // Seeded from the first network this deployment ENABLES (env-filtered; mainnet on prod),
  // not scaffoldConfig.targetNetworks[0] (base) — otherwise the first render, and every RPC
  // read it fires, targets a chain the deployment may not expose until useTargetNetwork's
  // corrective effect runs. Only the wallet (useTargetNetwork), the network dropdown, and
  // ?chain= deep links move it from here, all restricted to enabled networks.
  targetNetwork: getTargetNetworks()[0],
  setTargetNetwork: (newTargetNetwork: ChainWithAttributes) => set(() => ({ targetNetwork: newTargetNetwork })),
  crossChainClaimChainId: null,
  setCrossChainClaimChainId: (chainId: number | null) => set(() => ({ crossChainClaimChainId: chainId })),
  orderBookReturnNetwork: null,
  setOrderBookReturnNetwork: (network: ChainWithAttributes | null) => set(() => ({ orderBookReturnNetwork: network })),
  orderBookDetourChainId: null,
  setOrderBookDetourChainId: (chainId: number | null) => set(() => ({ orderBookDetourChainId: chainId })),
  optimisticSwaps: [],
  addOptimisticSwap: (swap: OptimisticSwap) =>
    set(state => {
      const key = `${swap.chain}-${swap.swapId.toLowerCase()}`;
      const next = state.optimisticSwaps.filter(s => `${s.chain}-${s.swapId.toLowerCase()}` !== key);
      next.unshift(swap);
      return { optimisticSwaps: next };
    }),
  removeOptimisticSwap: (chain: string, swapId: string) =>
    set(state => ({
      optimisticSwaps: state.optimisticSwaps.filter(
        s => !(s.chain === chain && s.swapId.toLowerCase() === swapId.toLowerCase()),
      ),
    })),
  pruneOptimisticSwaps: (maxAgeMs: number) =>
    set(state => {
      const cutoff = Date.now() - maxAgeMs;
      const filtered = state.optimisticSwaps.filter(s => s.addedAt >= cutoff);
      return filtered.length === state.optimisticSwaps.length ? state : { optimisticSwaps: filtered };
    }),
}));
