import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createPublicClient, createWalletClient, custom, encodeAbiParameters, pad, toHex, type Hash, type Hex } from "viem";
import { base } from "viem/chains";
import { afterEach, describe, expect, it, vi } from "vitest";
import { approveCall, buySwapCall } from "../../src/contracts/calls";
import { KairosProvider, useKairosTransaction } from "../../src/react";

const ME = "0x000000000000000000000000000000000000dEaD" as const;
const TOKEN = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;
const SPENDER = "0x1111111111111111111111111111111111111111" as const;
const MARKET = "0x97cfc9d38d152bb8b35b639d5481d30c9b70ab17f76f1fddb94055a237bf0587";
const APPROVE = "0x095ea7b3";
const E510 = "0xfc91b787"; // "Swap rate exceeds your maximum"

// ── A scripted JSON-RPC node: approve simulates fine, buySwap reverts E510, every tx mines. ──
const node = vi.hoisted(() => ({
  sent: [] as { to: string; data: string }[],
  chainId: 8453,
  /** When set, each receipt lookup waits until the test calls `release()`. */
  pause: false,
  waiting: [] as (() => void)[],
}));
/** Let the oldest paused receipt lookup answer. */
const release = () => node.waiting.shift()?.();
async function request({ method, params }: { method: string; params?: unknown }): Promise<unknown> {
  switch (method) {
    case "eth_chainId":
      return toHex(node.chainId);
    case "eth_blockNumber":
      return "0x64";
    case "eth_call": {
      const [tx] = params as [{ data: Hex }];
      if (tx.data.startsWith(APPROVE)) return encodeAbiParameters([{ type: "bool" }], [true]);
      throw Object.assign(new Error("execution reverted"), { code: 3, data: E510 });
    }
    case "eth_sendTransaction": {
      const [tx] = params as [{ to: string; data: string }];
      node.sent.push(tx);
      return pad(toHex(node.sent.length), { size: 32 });
    }
    case "eth_getTransactionByHash": {
      const [hash] = params as [Hash];
      const tx = node.sent[Number(BigInt(hash)) - 1];
      return {
        hash,
        blockHash: pad("0xb", { size: 32 }),
        blockNumber: "0x64",
        transactionIndex: "0x0",
        from: ME,
        to: tx?.to ?? TOKEN,
        input: tx?.data ?? "0x",
        nonce: "0x0",
        value: "0x0",
        gas: "0x5208",
        maxFeePerGas: "0x1",
        maxPriorityFeePerGas: "0x1",
        type: "0x2",
        chainId: toHex(node.chainId),
        v: "0x0",
        r: pad("0x1", { size: 32 }),
        s: pad("0x1", { size: 32 }),
        accessList: [],
      };
    }
    case "eth_getTransactionReceipt": {
      const [hash] = params as [Hash];
      if (node.pause) await new Promise<void>(resolve => node.waiting.push(resolve));
      return {
        transactionHash: hash,
        blockHash: pad("0xb", { size: 32 }),
        blockNumber: "0x64",
        transactionIndex: "0x0",
        from: ME,
        to: TOKEN,
        status: "0x1",
        type: "0x2",
        logs: [],
        logsBloom: pad("0x0", { size: 256 }),
        gasUsed: "0x5208",
        cumulativeGasUsed: "0x5208",
        effectiveGasPrice: "0x1",
        contractAddress: null,
      };
    }
    default:
      throw new Error(`unexpected RPC ${method}`);
  }
}
const transport = custom({ request }, { retryCount: 0 });
const publicClient = createPublicClient({ chain: base, transport, pollingInterval: 10 });
const walletClient = createWalletClient({ chain: base, transport, account: ME });

const wagmi = vi.hoisted(() => ({ chainId: 8453 }));
vi.mock("wagmi", () => ({
  useChainId: () => wagmi.chainId,
  usePublicClient: () => (wagmi.chainId === 8453 ? publicClient : undefined),
  useConfig: () => ({}),
}));
vi.mock("wagmi/actions", () => ({
  getWalletClient: vi.fn(async () => walletClient),
  getPublicClient: vi.fn(() => publicClient),
}));

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // A cached Kairos query that a mined transaction should invalidate.
  queryClient.setQueryData(["kairos", 8453, "market", MARKET], { stale: false });
  queryClient.setQueryData(["other"], 1);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <KairosProvider>{children}</KairosProvider>
    </QueryClientProvider>
  );
  const isInvalidated = (key: readonly unknown[]) => queryClient.getQueryState(key)?.isInvalidated;
  return { wrapper, isInvalidated };
}

/** Render the hook and record every (step, hashes) it reports. */
function renderTx(wrapper: ReturnType<typeof setup>["wrapper"]) {
  const seen: { step: number | null; hashes: number; status: string }[] = [];
  const hook = renderHook(
    () => {
      const tx = useKairosTransaction();
      seen.push({ step: tx.step, hashes: tx.hashes.length, status: tx.status });
      return tx;
    },
    { wrapper },
  );
  return { ...hook, seen };
}

afterEach(() => {
  node.sent.length = 0;
  node.pause = false;
  node.waiting.length = 0;
  wagmi.chainId = 8453;
});

describe("useKairosTransaction", () => {
  it("sends two calls in order, reporting each step and hash, then invalidates Kairos queries", async () => {
    const { wrapper, isInvalidated } = setup();
    const { result, seen } = renderTx(wrapper);
    const calls = [
      approveCall({ token: TOKEN, spender: SPENDER, amount: 0n }),
      approveCall({ token: TOKEN, spender: SPENDER, amount: 5n }),
    ];

    node.pause = true;
    let pending!: Promise<Hash[]>;
    act(() => {
      pending = result.current.sendAsync(calls);
    });

    // Call 0 sent, waiting to be mined.
    await waitFor(() => expect(result.current).toMatchObject({ status: "pending", step: 0, totalSteps: 2 }));
    await waitFor(() => expect(result.current.hashes).toHaveLength(1));
    expect(node.sent).toHaveLength(1); // the next call waits for this one's receipt
    await waitFor(() => expect(node.waiting).toHaveLength(1));
    act(() => release());

    // Call 1 sent, waiting to be mined.
    await waitFor(() => expect(result.current).toMatchObject({ step: 1 }));
    await waitFor(() => expect(result.current.hashes).toHaveLength(2));
    await waitFor(() => expect(node.waiting).toHaveLength(1));
    act(() => release());

    const hashes = await act(() => pending);
    expect(hashes).toEqual([pad("0x1", { size: 32 }), pad("0x2", { size: 32 })]);
    expect(node.sent.map(tx => tx.to.toLowerCase())).toEqual([TOKEN.toLowerCase(), TOKEN.toLowerCase()]);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.hashes).toEqual(hashes);
    expect(result.current.totalSteps).toBe(2);
    expect(result.current.step).toBeNull();
    expect(result.current.errorMessage).toBeNull();
    expect(seen.map(s => s.step)).toEqual(expect.arrayContaining([0, 1]));
    expect(isInvalidated(["kairos", 8453, "market", MARKET])).toBe(true);
    expect(isInvalidated(["other"])).toBe(false);
  });

  it("stops at a reverting call and reports the decoded Kairos error", async () => {
    const { wrapper, isInvalidated } = setup();
    const { result } = renderTx(wrapper);
    const calls = [
      approveCall({ token: TOKEN, spender: SPENDER, amount: 5n }),
      buySwapCall(8453, { marketId: MARKET, notional: 5n, onBehalfOf: ME, rateBound: 1n, maxMarkup: 0n, maxTotalIn: 9n }),
    ];

    act(() => result.current.send(calls));
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(node.sent).toHaveLength(1); // the buySwap was simulated, never signed
    expect(result.current.hashes).toEqual([pad("0x1", { size: 32 })]);
    expect(result.current.step).toBe(1);
    expect(result.current.totalSteps).toBe(2);
    expect(result.current.revert).toEqual({ name: "E510", message: "Swap rate exceeds your maximum (slippage protection)" });
    expect(result.current.errorMessage).toBe("E510: Swap rate exceeds your maximum (slippage protection)");
    // The approval was mined, so cached reads (allowances, balances) are refreshed anyway.
    expect(isInvalidated(["kairos", 8453, "market", MARKET])).toBe(true);

    act(() => result.current.reset());
    await waitFor(() => expect(result.current.status).toBe("idle"));
    expect(result.current).toMatchObject({ step: null, totalSteps: 0, hashes: [], revert: undefined, errorMessage: null });
  });

  it("refuses to send on a chain without a Kairos deployment", async () => {
    wagmi.chainId = 42161;
    const { wrapper, isInvalidated } = setup();
    const { result } = renderTx(wrapper);
    act(() => result.current.send([approveCall({ token: TOKEN, spender: SPENDER, amount: 1n })]));
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.errorMessage).toMatch(/not deployed on chain 42161/);
    expect(node.sent).toHaveLength(0);
    expect(isInvalidated(["kairos", 8453, "market", MARKET])).toBe(false);
  });
});
