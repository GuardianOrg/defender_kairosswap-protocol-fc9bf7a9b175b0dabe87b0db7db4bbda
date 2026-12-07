import { findRevertedError, isDeterministicRevert } from "./friendlyError";
import { formatEther } from "viem";

/**
 * Wallets answer a write they cannot send with a bare JSON-RPC internal error — MetaMask,
 * Coinbase Wallet and WalletConnect peers all reply `-32603 "Unexpected error"` (or
 * "Internal JSON-RPC error.") with no revert data when THEIR pre-flight fails, and the most
 * common reason for that pre-flight to fail is an account with no gas money. viem then
 * synthesizes a ContractFunctionRevertedError out of that message, so the user reads
 * `approve reverted: Unexpected error` — wrong on both counts (nothing reverted, and the
 * cause is knowable).
 *
 * This runs only for such synthetic errors, after the write has already failed, and asks
 * the app's own RPC one cheap question — the sender's native balance — to turn the
 * wallet's non-answer into the actual reason.
 */

const INSUFFICIENT_FUNDS = /insufficient funds|insufficient balance for transfer|gas required exceeds allowance/i;

/** JSON-RPC codes wallets use for "something went wrong on my side" (internal error, and the
 *  generic server error some providers map insufficient funds to). */
const WALLET_INTERNAL_CODES = new Set([-32603, -32000]);

const walkForCode = (error: any): number | undefined => {
  const found = error?.walk?.((e: unknown) => typeof (e as { code?: unknown })?.code === "number") as
    | { code?: number }
    | undefined;
  return found?.code;
};

const deepestMessage = (error: any): string => {
  const walked = error?.walk ? error.walk() : error;
  return String(walked?.shortMessage ?? walked?.message ?? error?.shortMessage ?? error?.message ?? "");
};

/**
 * True for a write failure the WALLET (or its RPC node) produced without any revert
 * evidence: a viem-synthesized "revert" with no data, or a bare internal/server JSON-RPC
 * error. False for real reverts, user rejections (4001) and everything else.
 */
export const isSyntheticWalletRpcError = (error: any): boolean => {
  if (!error) return false;
  if (INSUFFICIENT_FUNDS.test(deepestMessage(error))) return true;
  const reverted = findRevertedError(error);
  if (reverted) return !isDeterministicRevert(error);
  const code = walkForCode(error);
  return code !== undefined && WALLET_INTERNAL_CODES.has(code);
};

/** The slice of a viem/wagmi public client this needs — structural, because wagmi's
 *  `getPublicClient` return type is not assignable to viem's generic `PublicClient`. */
type BalanceReader = {
  chain?: { name?: string; nativeCurrency?: { symbol?: string } };
  getBalance: (args: { address: `0x${string}` }) => Promise<bigint>;
};

const withDeadline = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      err => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });

/**
 * Explain a synthetic wallet/RPC write failure in terms the user can act on. Returns null
 * when the error is not one of those, or when the diagnosis itself fails (the caller falls
 * back to the generic parser).
 */
export const explainWalletRpcError = async (
  error: any,
  publicClient: BalanceReader | undefined,
  sender: `0x${string}` | undefined,
): Promise<string | null> => {
  if (!isSyntheticWalletRpcError(error)) return null;

  const chainName = publicClient?.chain?.name ?? "this network";
  const symbol = publicClient?.chain?.nativeCurrency?.symbol ?? "ETH";
  const walletSaid = findRevertedError(error)?.reason ?? deepestMessage(error);

  if (INSUFFICIENT_FUNDS.test(deepestMessage(error))) {
    return `Not enough ${symbol} on ${chainName} to pay for gas. Fund your wallet and retry.`;
  }

  if (!publicClient || !sender) return null;
  let balance: bigint;
  try {
    balance = await withDeadline(publicClient.getBalance({ address: sender }), 3_000);
  } catch {
    return null;
  }

  if (balance === 0n) {
    return `Your wallet has no ${symbol} on ${chainName} to pay for gas, so the wallet refused to send the transaction. Fund it with a little ${symbol} and retry.`;
  }

  const code = walkForCode(error);
  const codeText = code !== undefined ? ` (code ${code})` : "";
  return (
    `The wallet refused to send the transaction${codeText}: "${walletSaid}". ` +
    `This is not a contract revert. Your ${symbol} balance on ${chainName} is ${formatEther(balance)} — ` +
    `if that is too little for gas, top up; otherwise retry, and check the wallet's network/RPC settings.`
  );
};
