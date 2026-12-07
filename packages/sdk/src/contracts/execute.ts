import type { Abi, Account, Address, Chain, Client, ContractFunctionArgs, ContractFunctionName, Hash, Transport, WalletClient } from "viem";
import { erc20Abi } from "viem";
import { readContract, simulateContract, waitForTransactionReceipt, writeContract } from "viem/actions";
import { approveCall } from "./calls";

/** A call built by one of the `*Call` helpers. */
export interface KairosCall<
  abi extends Abi = Abi,
  functionName extends ContractFunctionName<abi, "nonpayable" | "payable"> = ContractFunctionName<abi, "nonpayable" | "payable">,
> {
  address: Address;
  abi: abi;
  functionName: functionName;
  args: ContractFunctionArgs<abi, "nonpayable" | "payable", functionName>;
}

/**
 * Simulate then send a call from `walletClient`'s account, so a revert surfaces (decodable with
 * `parseKairosError`) before anything is signed. Returns the transaction hash.
 */
export async function sendCall(
  walletClient: WalletClient<Transport, Chain | undefined, Account>,
  publicClient: Client,
  call: KairosCall,
): Promise<Hash> {
  const walletChain = walletClient.chain?.id;
  const readChain = publicClient.chain?.id;
  if (walletChain !== undefined && readChain !== undefined && walletChain !== readChain) {
    throw new Error(`Wallet is on chain ${walletChain} but the call targets chain ${readChain}; switch networks first`);
  }
  const { request } = await simulateContract(publicClient, {
    ...call,
    account: walletClient.account,
    chain: walletClient.chain,
  } as Parameters<typeof simulateContract>[1]);
  return writeContract(walletClient, request as Parameters<typeof writeContract>[1]);
}

/** A transaction was mined but reverted. Simulation passed, so state changed in between. */
export class TransactionRevertedError extends Error {
  constructor(
    readonly hash: Hash,
    /** Index of the call in the batch passed to `sendCalls`. */
    readonly step: number,
  ) {
    super(`Transaction ${hash} (call ${step + 1}) reverted on-chain`);
    this.name = "TransactionRevertedError";
  }
}

/**
 * The wallet replaced a sent transaction with a different one (a cancel, or another transaction
 * at the same nonce), so the call never executed. Later calls are not sent.
 */
export class TransactionReplacedError extends Error {
  constructor(
    readonly hash: Hash,
    readonly replacementHash: Hash,
    readonly reason: "cancelled" | "replaced",
    /** Index of the call in the batch passed to `sendCalls`. */
    readonly step: number,
  ) {
    super(`Transaction ${hash} (call ${step + 1}) was ${reason} by ${replacementHash} and did not execute`);
    this.name = "TransactionReplacedError";
  }
}

export interface SendCallsHooks {
  /** Before call `step` is simulated and sent. */
  onStep?: (step: number) => void;
  /** After call `step` is broadcast, before it is mined. */
  onSent?: (hash: Hash, step: number) => void;
  /** The wallet sped up call `step` (same call, higher fee): `hash` replaces `previousHash`. */
  onRepriced?: (hash: Hash, previousHash: Hash, step: number) => void;
  /** After call `step` is mined successfully. */
  onMined?: (hash: Hash, step: number) => void;
}

/**
 * Send calls one after another, waiting for each to be mined (and to succeed) before the next.
 * For multi-step flows such as approve-then-buy or `getWrapCalls`. Throws
 * `TransactionRevertedError` if a mined transaction reverted, or `TransactionReplacedError` if the
 * wallet cancelled or replaced it; later calls are not sent. A sped-up transaction is followed to
 * its new hash, which is what the returned array holds.
 */
export async function sendCalls(
  walletClient: WalletClient<Transport, Chain | undefined, Account>,
  publicClient: Client,
  calls: readonly KairosCall[],
  hooks: SendCallsHooks = {},
): Promise<Hash[]> {
  const hashes: Hash[] = [];
  for (const [step, call] of calls.entries()) {
    hooks.onStep?.(step);
    const sent = await sendCall(walletClient, publicClient, call);
    hooks.onSent?.(sent, step);
    // viem follows a nonce replacement and returns the replacement's receipt, which succeeds for a
    // wallet "cancel" (a 0-value self-send) even though the call itself never ran.
    let replacement: { reason: "cancelled" | "replaced" | "repriced"; hash: Hash } | undefined;
    const receipt = await waitForTransactionReceipt(publicClient, {
      hash: sent,
      onReplaced: r => {
        replacement = { reason: r.reason, hash: r.transaction.hash };
      },
    });
    if (replacement && replacement.reason !== "repriced") {
      throw new TransactionReplacedError(sent, replacement.hash, replacement.reason, step);
    }
    const hash = receipt.transactionHash;
    if (hash !== sent) hooks.onRepriced?.(hash, sent, step);
    if (receipt.status !== "success") throw new TransactionRevertedError(hash, step);
    hashes.push(hash);
    hooks.onMined?.(hash, step);
  }
  return hashes;
}

/**
 * Tokens that revert when an allowance is changed from one non-zero value to another (USDT's
 * approve race guard), keyed by lowercase address. Their allowance is reset to 0 first.
 */
const RESET_BEFORE_APPROVE = new Set(["0xdac17f958d2ee523a2206206994597c13d831ec7"]);

/**
 * Approval calls needed for `spender` to pull `amount` of `token` from `owner`: none when the
 * allowance already covers it, a reset to 0 first for USDT-style tokens, then one exact approve.
 */
export async function getApprovalCalls(
  client: Client,
  opts: { token: Address; owner: Address; spender: Address; amount: bigint },
) {
  const allowance = await readContract(client, {
    address: opts.token,
    abi: erc20Abi,
    functionName: "allowance",
    args: [opts.owner, opts.spender],
  });
  if (allowance >= opts.amount) return [];
  const approve = approveCall({ token: opts.token, spender: opts.spender, amount: opts.amount });
  return allowance > 0n && RESET_BEFORE_APPROVE.has(opts.token.toLowerCase())
    ? [approveCall({ token: opts.token, spender: opts.spender, amount: 0n }), approve]
    : [approve];
}
