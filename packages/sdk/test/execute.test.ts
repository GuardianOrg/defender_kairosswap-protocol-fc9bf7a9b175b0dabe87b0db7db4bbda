import type { Hash } from "viem";
import { createPublicClient, createWalletClient, custom, erc20Abi } from "viem";
import { mainnet } from "viem/chains";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TransactionReplacedError, TransactionRevertedError, sendCalls } from "../src/contracts/execute";

type Replacement = { reason: "cancelled" | "replaced" | "repriced"; transaction: { hash: Hash } };
type Mined = { replacedBy?: Replacement; status?: "success" | "reverted" };

const actions = vi.hoisted(() => ({
  sent: [] as string[],
  mined: [] as Mined[],
}));

vi.mock("viem/actions", async importOriginal => ({
  ...(await importOriginal<typeof import("viem/actions")>()),
  simulateContract: vi.fn(async (_client, args) => ({ request: args })),
  writeContract: vi.fn(async () => {
    const hash = `0x${(actions.sent.length + 1).toString(16).padStart(64, "0")}` as Hash;
    actions.sent.push(hash);
    return hash;
  }),
  waitForTransactionReceipt: vi.fn(
    async (_client, { hash, onReplaced }: { hash: Hash; onReplaced?: (r: Replacement) => void }) => {
      const next = actions.mined.shift() ?? {};
      if (next.replacedBy) onReplaced?.(next.replacedBy);
      return { transactionHash: next.replacedBy?.transaction.hash ?? hash, status: next.status ?? "success" };
    },
  ),
}));

const ME = "0x000000000000000000000000000000000000dEaD" as const;
const transport = custom({ request: async () => null });
const publicClient = createPublicClient({ chain: mainnet, transport });
const walletClient = createWalletClient({ chain: mainnet, transport, account: ME });
const call = {
  address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  abi: erc20Abi,
  functionName: "approve",
  args: [ME, 1n],
} as const;
const OTHER = `0x${"ab".repeat(32)}` as Hash;

beforeEach(() => {
  actions.sent = [];
  actions.mined = [];
});

describe("sendCalls", () => {
  it("sends every call in order and returns the mined hashes", async () => {
    const mined: Hash[] = [];
    const hashes = await sendCalls(walletClient, publicClient, [call, call], { onMined: h => void mined.push(h) });
    expect(hashes).toEqual(actions.sent);
    expect(mined).toEqual(actions.sent);
  });

  it.each(["cancelled", "replaced"] as const)(
    "stops the batch when the wallet %s a transaction, even though the replacement succeeded",
    async reason => {
      actions.mined = [{ replacedBy: { reason, transaction: { hash: OTHER } } }];
      const onMined = vi.fn();
      const error = await sendCalls(walletClient, publicClient, [call, call], { onMined }).catch(e => e);
      expect(error).toBeInstanceOf(TransactionReplacedError);
      expect(error).toMatchObject({ hash: actions.sent[0], replacementHash: OTHER, reason, step: 0 });
      expect(actions.sent).toHaveLength(1);
      expect(onMined).not.toHaveBeenCalled();
    },
  );

  it("follows a sped-up transaction to its new hash and carries on", async () => {
    actions.mined = [{ replacedBy: { reason: "repriced", transaction: { hash: OTHER } } }];
    const onRepriced = vi.fn();
    const hashes = await sendCalls(walletClient, publicClient, [call, call], { onRepriced });
    expect(hashes).toEqual([OTHER, actions.sent[1]]);
    expect(onRepriced).toHaveBeenCalledWith(OTHER, actions.sent[0], 0);
  });

  it("throws TransactionRevertedError on a reverted receipt and sends nothing after it", async () => {
    actions.mined = [{ status: "reverted" }];
    const error = await sendCalls(walletClient, publicClient, [call, call]).catch(e => e);
    expect(error).toBeInstanceOf(TransactionRevertedError);
    expect(error).toMatchObject({ hash: actions.sent[0], step: 0 });
    expect(actions.sent).toHaveLength(1);
  });
});
