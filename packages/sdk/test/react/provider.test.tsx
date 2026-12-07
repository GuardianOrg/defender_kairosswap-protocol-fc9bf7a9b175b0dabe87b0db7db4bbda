import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createPublicClient, custom, type PublicClient } from "viem";
import { base, mainnet } from "viem/chains";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KairosProvider, useKairos, useKairosClient, useMarkets, type KairosProviderConfig } from "../../src/react";

// wagmi is stubbed: the provider only needs the current chain id and a public client for it.
const wagmi = vi.hoisted(() => ({
  chainId: 8453,
  clients: {} as Record<number, unknown>,
  usePublicClientCalls: [] as unknown[],
}));
vi.mock("wagmi", () => ({
  useChainId: () => wagmi.chainId,
  usePublicClient: (args?: { chainId?: number }) => {
    wagmi.usePublicClientCalls.push(args);
    return wagmi.clients[args?.chainId ?? wagmi.chainId];
  },
  useConfig: () => ({}),
}));

const rpc = vi.fn(async ({ method }: { method: string }) => {
  throw new Error(`unexpected RPC ${method}`);
});
const clientFor = (chain: typeof base | typeof mainnet) =>
  createPublicClient({ chain, transport: custom({ request: rpc }, { retryCount: 0 }) }) as PublicClient;
wagmi.clients[8453] = clientFor(base);
wagmi.clients[1] = clientFor(mainnet);

function wrapper(config?: KairosProviderConfig) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <KairosProvider config={config}>{children}</KairosProvider>
    </QueryClientProvider>
  );
}

afterEach(() => {
  wagmi.chainId = 8453;
  wagmi.usePublicClientCalls.length = 0;
  rpc.mockClear();
});

describe("KairosProvider", () => {
  it("builds a client bound to wagmi's chain and keeps it across renders", () => {
    const { result, rerender } = renderHook(() => useKairos(), { wrapper: wrapper() });
    expect(result.current.isSupportedChain).toBe(true);
    expect(result.current.chainId).toBe(8453);
    expect(result.current.client?.chainId).toBe(8453);
    const first = result.current.client;
    rerender();
    expect(result.current.client).toBe(first);
  });

  it("holds a null client (and does not throw) on a chain Kairos isn't deployed on", async () => {
    wagmi.chainId = 42161;
    const { result } = renderHook(() => ({ ctx: useKairos(), markets: useMarkets() }), { wrapper: wrapper() });
    expect(result.current.ctx).toEqual({ client: null, chainId: 42161, isSupportedChain: false });
    // Hooks stay idle rather than erroring.
    await new Promise(r => setTimeout(r, 20));
    expect(result.current.markets.status).toBe("pending");
    expect(result.current.markets.fetchStatus).toBe("idle");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("holds a null client when wagmi has no public client for a supported chain", () => {
    wagmi.chainId = 11155111; // supported by Kairos, but absent from this wagmi config
    const { result } = renderHook(() => useKairos(), { wrapper: wrapper() });
    expect(result.current).toEqual({ client: null, chainId: 11155111, isSupportedChain: true });
  });

  it("config.chainId pins the chain regardless of wagmi's current chain", () => {
    const { result } = renderHook(() => useKairosClient(), { wrapper: wrapper({ chainId: 1 }) });
    expect(result.current?.chainId).toBe(1);
    expect(wagmi.usePublicClientCalls).toContainEqual({ chainId: 1 });
  });

  it("passes endpoint overrides through to the client", () => {
    const { result } = renderHook(() => useKairosClient(), {
      wrapper: wrapper({ indexerUrl: "https://example.test/graphql", apiUrl: "https://api.example.test/" }),
    });
    expect(result.current?.indexer.url).toBe("https://example.test/graphql");
    expect(result.current?.api.url).toBe("https://api.example.test");
  });

  it("rebuilds the client when the chain changes", async () => {
    const { result, rerender } = renderHook(() => useKairosClient(), { wrapper: wrapper() });
    expect(result.current?.chainId).toBe(8453);
    wagmi.chainId = 1;
    rerender();
    await waitFor(() => expect(result.current?.chainId).toBe(1));
  });

  it("hooks throw a clear error outside the provider", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => renderHook(() => useKairosClient())).toThrow(/inside <KairosProvider>/);
    spy.mockRestore();
  });
});
