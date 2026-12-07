import { hashKey, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_QUOTE_REFETCH_MS,
  KairosProvider,
  kairosQueryKey,
  kairosQueryKeys,
  useHistoricalSwapRates,
  useMarket,
  useSwapQuote,
  useSwapsByOwner,
  useWrappedPositions,
} from "../../src/react";

const MARKET = "0x97CFC9D38D152BB8B35B639D5481D30C9B70AB17F76F1FDDB94055A237BF0587";
const OWNER = "0x000000000000000000000000000000000000dEaD" as const;

vi.mock("wagmi", () => ({
  useChainId: () => 8453,
  usePublicClient: () => ({ chain: { id: 8453 } }),
  useConfig: () => ({}),
}));

// The provider builds whatever createKairosClient returns: a fake client with spied methods.
const fake = vi.hoisted(() => ({
  chainId: 8453,
  getMarket: vi.fn(async (marketId: string) => ({ id: marketId.toLowerCase(), exists: true })),
  getSwapQuote: vi.fn(async (opts: { marketId: string; notional: bigint }) => ({
    marketId: opts.marketId,
    notional: opts.notional,
    swapRate: 41_600_000_000_000_000n,
    totalRequired: opts.notional / 10n,
  })),
  getSwapsByOwner: vi.fn(async () => []),
  indexer: { getWrappedPositions: vi.fn(async () => []) },
  api: { getHistoricalSwapRates: vi.fn(async () => ({ items: [], truncated: false, beginstamp: "" })) },
}));
vi.mock("../../src/client", () => ({ createKairosClient: () => fake }));

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <KairosProvider>{children}</KairosProvider>
    </QueryClientProvider>
  );
  return { queryClient, wrapper };
}

const settle = () => new Promise(r => setTimeout(r, 20));

afterEach(() => vi.clearAllMocks());

describe("query keys", () => {
  it("convert bigints so react-query can hash them", () => {
    const huge = 10n ** 30n;
    expect(() => JSON.stringify(["kairos", 1, huge])).toThrow(); // what the helper protects against
    const key = kairosQueryKeys.swapQuote(8453, MARKET, huge);
    expect(key).toEqual(["kairos", 8453, "swapQuote", MARKET.toLowerCase(), "1000000000000000000000000000000"]);
    expect(() => hashKey(key)).not.toThrow();
    expect(() => hashKey(kairosQueryKey(1, { nested: [1n, { deep: -2n }], skip: undefined }))).not.toThrow();
    expect(kairosQueryKey(1, { nested: [1n, { deep: -2n }], skip: undefined })).toEqual(["kairos", 1, { nested: ["1", { deep: "-2" }] }]);
  });

  it("share a prefix per chain and ignore id case", () => {
    expect(kairosQueryKeys.all(8453)).toEqual(["kairos", 8453]);
    expect(kairosQueryKeys.market(8453, MARKET)).toEqual(kairosQueryKeys.market(8453, MARKET.toLowerCase()));
    expect(kairosQueryKeys.lpPositions(1, OWNER).slice(0, 2)).toEqual(["kairos", 1]);
  });

  it("bucket the history start so a moving `from` keeps one cache entry", () => {
    const a = kairosQueryKeys.historicalSwapRates(8453, { marketId: MARKET, timeframe: "1h", from: 1_700_000_000_000 });
    const b = kairosQueryKeys.historicalSwapRates(8453, { marketId: MARKET, timeframe: "1h", from: 1_700_000_100_000 });
    expect(a).toEqual(b);
    // Seconds instead of ms doesn't throw during render; the query reports it instead.
    expect(() => kairosQueryKeys.historicalSwapRates(8453, { marketId: MARKET, timeframe: "1h", from: 1_700_000_000 })).not.toThrow();
  });
});

describe("enabled gating", () => {
  it("useMarket waits for a market id", async () => {
    const { wrapper } = setup();
    const { result, rerender } = renderHook(({ id }: { id: string | undefined }) => useMarket(id), {
      wrapper,
      initialProps: { id: undefined as string | undefined },
    });
    await settle();
    expect(result.current.fetchStatus).toBe("idle");
    expect(fake.getMarket).not.toHaveBeenCalled();

    rerender({ id: MARKET });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(fake.getMarket).toHaveBeenCalledWith(MARKET);
  });

  it("useSwapQuote does not quote a missing, zero or negative notional", async () => {
    const { wrapper } = setup();
    for (const notional of [undefined, 0n, -5n]) {
      const { result } = renderHook(() => useSwapQuote({ marketId: MARKET, notional }), { wrapper });
      await settle();
      expect(result.current.fetchStatus).toBe("idle");
    }
    const { result } = renderHook(() => useSwapQuote({ marketId: undefined, notional: 5n }), { wrapper });
    await settle();
    expect(result.current.fetchStatus).toBe("idle");
    expect(fake.getSwapQuote).not.toHaveBeenCalled();
  });

  it("a caller's enabled: false keeps a ready query off", async () => {
    const { wrapper } = setup();
    const { result } = renderHook(() => useMarket(MARKET, { enabled: false }), { wrapper });
    await settle();
    expect(result.current.fetchStatus).toBe("idle");
    expect(fake.getMarket).not.toHaveBeenCalled();
  });

  it("indexer and API hooks wait for their inputs", async () => {
    const { wrapper } = setup();
    renderHook(
      () => {
        useSwapsByOwner(undefined);
        useWrappedPositions(undefined);
        useHistoricalSwapRates({ marketId: MARKET, timeframe: "1h", from: undefined });
      },
      { wrapper },
    );
    await settle();
    expect(fake.getSwapsByOwner).not.toHaveBeenCalled();
    expect(fake.indexer.getWrappedPositions).not.toHaveBeenCalled();
    expect(fake.api.getHistoricalSwapRates).not.toHaveBeenCalled();
  });
});

describe("useSwapQuote", () => {
  it("returns the quote for a bigint notional and polls every 12s by default", async () => {
    const { wrapper, queryClient } = setup();
    const notional = 1_000_000n * 10n ** 18n;
    const { result } = renderHook(() => useSwapQuote({ marketId: MARKET, notional }), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toMatchObject({ marketId: MARKET, notional, swapRate: 41_600_000_000_000_000n });
    expect(fake.getSwapQuote).toHaveBeenCalledWith({ marketId: MARKET, notional });

    const query = queryClient.getQueryCache().find({ queryKey: kairosQueryKeys.swapQuote(8453, MARKET, notional) });
    expect(query?.state.data).toBe(result.current.data);
    expect((query?.options as { refetchInterval?: unknown }).refetchInterval).toBe(DEFAULT_QUOTE_REFETCH_MS);
  });

  it("takes react-query options: refetchInterval override and select", async () => {
    const { wrapper, queryClient } = setup();
    const { result } = renderHook(
      () => useSwapQuote({ marketId: MARKET, notional: 100n }, { refetchInterval: false, select: q => q.totalRequired }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.data).toBe(10n));
    const query = queryClient.getQueryCache().find({ queryKey: kairosQueryKeys.swapQuote(8453, MARKET, 100n) });
    expect((query?.options as { refetchInterval?: unknown }).refetchInterval).toBe(false);
  });
});

describe("indexer / API hooks", () => {
  it("useWrappedPositions and useHistoricalSwapRates call the bound clients with the provider's chain", async () => {
    const { wrapper } = setup();
    const { result } = renderHook(
      () => ({
        wrapped: useWrappedPositions(OWNER),
        history: useHistoricalSwapRates({ marketId: MARKET, timeframe: "1d", from: 1_700_000_000_000, tenor: 2_592_000 }),
        swaps: useSwapsByOwner(OWNER, { status: "open" }),
      }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.history.isSuccess && result.current.wrapped.isSuccess && result.current.swaps.isSuccess).toBe(true));
    expect(fake.indexer.getWrappedPositions).toHaveBeenCalledWith({ chainId: 8453, owner: OWNER });
    expect(fake.getSwapsByOwner).toHaveBeenCalledWith(OWNER, { status: "open" });
    expect(fake.api.getHistoricalSwapRates).toHaveBeenCalledWith(
      expect.objectContaining({ chainId: 8453, marketId: MARKET, timeframe: "1d", from: 1_700_000_000_000, tenor: 2_592_000, signal: expect.any(AbortSignal) }),
    );
  });
});
