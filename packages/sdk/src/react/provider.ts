import { createContext, createElement, useContext, useMemo, type ReactNode } from "react";
import { useChainId, usePublicClient } from "wagmi";
import { createKairosClient, isSupportedChainId, type KairosClient, type KairosClientConfig } from "@kairosswap/sdk";

/** Provider options: everything `createKairosClient` takes except the viem clients, which come from wagmi. */
export type KairosProviderConfig = Omit<KairosClientConfig, "publicClient" | "walletClient">;

export interface KairosProviderProps {
  children?: ReactNode;
  /**
   * Indexer/API endpoints and an optional fixed `chainId`. Without `chainId` the client follows
   * wagmi's current chain. Keep the object (or at least a custom `fetch`) referentially stable:
   * a new `fetch` function rebuilds the client.
   */
  config?: KairosProviderConfig;
}

export interface KairosContextValue {
  /** Bound to `chainId`; null when Kairos isn't deployed there or wagmi has no client for it. */
  client: KairosClient | null;
  /** The chain the provider is on: `config.chainId`, else wagmi's current chain. */
  chainId: number;
  /** Whether the SDK ships Kairos deployments for `chainId`. */
  isSupportedChain: boolean;
}

const KairosContext = createContext<KairosContextValue | undefined>(undefined);
KairosContext.displayName = "KairosContext";

/**
 * Makes a `KairosClient` for the current chain available to the Kairos hooks.
 *
 * Render it INSIDE your app's `WagmiProvider` and `QueryClientProvider`: it reads wagmi's
 * public client and chain, and the hooks use your QueryClient (this provider never creates one).
 *
 * ```tsx
 * <WagmiProvider config={wagmiConfig}>
 *   <QueryClientProvider client={queryClient}>
 *     <KairosProvider config={{ environment: "production" }}>
 *       <App />
 *     </KairosProvider>
 *   </QueryClientProvider>
 * </WagmiProvider>
 * ```
 *
 * On a chain without a Kairos deployment the context holds `client: null` (hooks stay idle)
 * instead of throwing, so the app can render a "switch network" prompt.
 */
export function KairosProvider({ children, config }: KairosProviderProps) {
  const wagmiChainId = useChainId();
  const chainId = config?.chainId ?? wagmiChainId;
  const publicClient = usePublicClient({ chainId });
  const environment = config?.environment;
  const indexerUrl = config?.indexerUrl;
  const apiUrl = config?.apiUrl;
  const fetch = config?.fetch;

  const value = useMemo<KairosContextValue>(() => {
    const isSupportedChain = isSupportedChainId(chainId);
    const client =
      isSupportedChain && publicClient
        ? createKairosClient({
            publicClient,
            chainId,
            environment,
            indexerUrl,
            apiUrl,
            fetch,
          })
        : null;
    return { client, chainId, isSupportedChain };
  }, [chainId, publicClient, environment, indexerUrl, apiUrl, fetch]);

  return createElement(KairosContext.Provider, { value }, children);
}

/** The provider's client, chain id and whether that chain is supported. Throws outside `KairosProvider`. */
export function useKairos(): KairosContextValue {
  const value = useContext(KairosContext);
  if (!value) {
    throw new Error(
      "Kairos hooks must be used inside <KairosProvider>, which itself must be inside wagmi's <WagmiProvider> and react-query's <QueryClientProvider>.",
    );
  }
  return value;
}

/** The `KairosClient` for the current chain, or null when Kairos isn't deployed there. Throws outside `KairosProvider`. */
export function useKairosClient(): KairosClient | null {
  return useKairos().client;
}
