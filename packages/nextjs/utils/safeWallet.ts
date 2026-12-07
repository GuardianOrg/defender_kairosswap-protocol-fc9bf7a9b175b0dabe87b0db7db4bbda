import type SafeAppsSDK from "@safe-global/safe-apps-sdk";
import type {
  DetailedExecutionInfo,
  EIP712TypedData,
  GatewayTransactionDetails,
  MultisigExecutionDetails,
} from "@safe-global/safe-apps-sdk";
import { Hash, TransactionReceipt, WaitForTransactionReceiptParameters, toEventSelector } from "viem";
import { getAccount } from "wagmi/actions";
import { wagmiConfig } from "~~/services/web3/wagmiConfig";

/**
 * Running as a Safe App: the page is embedded in app.safe.global's iframe and connected through
 * wagmi's `safe` connector (RainbowKit's `safeWallet` entry in services/web3/wagmiConnectors.tsx
 * wraps it and auto-connects inside that iframe). The connector talks to the Safe UI over
 * postMessage, and three things differ from an EOA wallet:
 *
 *  - `eth_sendTransaction` resolves with a SAFE transaction hash, not an on-chain hash. The Safe
 *    executes it once enough owners have signed — seconds for a 1-of-1, days for a 3-of-5 — so a
 *    receipt for that hash cannot be awaited on the app's RPC (it has never seen it).
 *  - A Safe lives on one chain; the connector has no `switchChain`.
 *  - Message signatures are EIP-1271: the Safe UI collects owner signatures for a SafeMessage and
 *    hands the aggregate back once the threshold is met.
 *
 * Everything here is a no-op for every other connector — callers branch on `isSafeConnected()` /
 * `isSafeConnector(useAccount().connector)` and keep their existing path otherwise.
 */
export const SAFE_CONNECTOR_ID = "safe";

export const isSafeConnector = (connector: { id: string } | undefined): boolean => connector?.id === SAFE_CONNECTOR_ID;

/** Non-hook read of the live connection, for async code paths (transactor, hook callbacks). */
export const isSafeConnected = (): boolean => isSafeConnector(getAccount(wagmiConfig).connector);

// Safe{Wallet}'s short chain prefixes for the networks scaffold.config enables.
const SAFE_CHAIN_PREFIXES: Record<number, string> = {
  1: "eth",
  8453: "base",
  11155111: "sep",
};

/** The connected Safe's transaction queue in Safe{Wallet}, where pending proposals are signed and executed. */
export const getSafeQueueUrl = (chainId: number | undefined, safeAddress: string | undefined): string => {
  const prefix = chainId !== undefined ? SAFE_CHAIN_PREFIXES[chainId] : undefined;
  const safe = prefix && safeAddress ? `?safe=${prefix}:${safeAddress}` : "";
  return `https://app.safe.global/transactions/queue${safe}`;
};

export const safeWrongNetworkMessage = (walletChainName: string | undefined, wantedChainName: string): string =>
  `Your Safe is on ${walletChainName ?? "another network"} and a Safe cannot switch networks. Open Kairos from a Safe on ${wantedChainName} to transact there.`;

// One SDK instance per page, created on first use. The module itself is already in the bundle
// (wagmi's Safe connector requires it, and next.config.ts aliases this import to that same
// file); the connector keeps its instance private, and the SDK is a thin postMessage client, so
// a second instance is cheap and keeps us on the public API.
let sdkPromise: Promise<SafeAppsSDK> | null = null;
export const getSafeAppsSdk = (): Promise<SafeAppsSDK> => {
  sdkPromise ??= import("@safe-global/safe-apps-sdk").then(module => new module.default());
  return sdkPromise;
};

export type SafeTransactionOutcome =
  | { status: "executed"; txHash: Hash; receipt: TransactionReceipt }
  | { status: "queued"; confirmationsSubmitted?: number; confirmationsRequired?: number };

export class SafeTransactionFailedError extends Error {
  constructor(status: string) {
    super(
      status === "CANCELLED"
        ? "The transaction was rejected in your Safe."
        : "The transaction was executed by your Safe but failed on-chain.",
    );
    this.name = "SafeTransactionFailedError";
  }
}

export class SafeTransactionQueuedError extends Error {
  constructor(outcome: Extract<SafeTransactionOutcome, { status: "queued" }>) {
    super(describeSafeQueued(outcome));
    this.name = "SafeTransactionQueuedError";
  }
}

export const describeSafeQueued = (outcome: Extract<SafeTransactionOutcome, { status: "queued" }>): string => {
  const { confirmationsSubmitted, confirmationsRequired } = outcome;
  const signatures =
    confirmationsSubmitted !== undefined && confirmationsRequired !== undefined
      ? ` (${confirmationsSubmitted} of ${confirmationsRequired} signatures)`
      : "";
  return `Proposed to your Safe${signatures}. It executes once the remaining owners sign and execute it in the Safe app; Kairos updates after execution.`;
};

type ReceiptClient = {
  waitForTransactionReceipt: (args: WaitForTransactionReceiptParameters) => Promise<TransactionReceipt>;
};

const SAFE_TRACK_POLL_MS = 4_000;
// Long enough for a 1-of-1 Safe's "sign and execute" to mine and for the Safe gateway to index
// it (mainnet can take a minute); a proposal still unexecuted after this is reported as queued.
const SAFE_TRACK_DEADLINE_MS = 120_000;

// Safe's `execTransaction` succeeds as an Ethereum transaction even when the inner call reverts —
// it emits ExecutionFailure instead of ExecutionSuccess — so the outer receipt's status is not
// the transaction's outcome.
const SAFE_EXECUTION_FAILURE_TOPIC = toEventSelector("ExecutionFailure(bytes32,uint256)");

const safeExecutionFailed = (receipt: TransactionReceipt, safeAddress: string): boolean =>
  receipt.logs.some(
    log => log.address.toLowerCase() === safeAddress.toLowerCase() && log.topics[0] === SAFE_EXECUTION_FAILURE_TOPIC,
  );

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const isMultisigExecution = (execution: DetailedExecutionInfo): execution is MultisigExecutionDetails =>
  "confirmationsRequired" in execution;

/**
 * Follows a Safe transaction hash to its on-chain outcome. Polls the Safe gateway (through the
 * Safe UI) for the proposal's status: once it carries an Ethereum transaction hash the real
 * receipt is awaited on the app's RPC and returned; a proposal still short of its signature
 * threshold — or unexecuted at the deadline — is reported as queued so the caller can stop
 * waiting and tell the user where to finish it. Throws for a proposal the Safe rejected or
 * whose inner call reverted.
 */
export async function trackSafeTransaction(
  safeTxHash: Hash,
  publicClient: ReceiptClient,
  options?: { confirmations?: number; deadlineMs?: number },
): Promise<SafeTransactionOutcome> {
  const sdk = await getSafeAppsSdk();
  const deadline = Date.now() + (options?.deadlineMs ?? SAFE_TRACK_DEADLINE_MS);
  let counts: { confirmationsSubmitted?: number; confirmationsRequired?: number } = {};

  for (;;) {
    let details: GatewayTransactionDetails | undefined;
    try {
      details = await sdk.txs.getBySafeTxHash(safeTxHash);
    } catch {
      // The gateway indexes a fresh proposal (and a fresh execution) with a lag; retry.
    }

    if (details) {
      const status = String(details.txStatus);
      if (status === "FAILED" || status === "CANCELLED") throw new SafeTransactionFailedError(status);

      const execution = details.detailedExecutionInfo;
      if (execution && isMultisigExecution(execution)) {
        counts = {
          confirmationsSubmitted: execution.confirmations.length,
          confirmationsRequired: execution.confirmationsRequired,
        };
      }

      if (details.txHash) {
        const txHash = details.txHash as Hash;
        const receipt = await publicClient.waitForTransactionReceipt({
          hash: txHash,
          confirmations: options?.confirmations,
        });
        // The gateway can hand out the hash before it has indexed the outcome, so judge the
        // receipt itself: a reverted outer transaction, or a successful one whose inner call
        // failed, is a failure — never an executed outcome for callers that don't re-check.
        if (receipt.status === "reverted" || safeExecutionFailed(receipt, details.safeAddress)) {
          throw new SafeTransactionFailedError("FAILED");
        }
        return { status: "executed", txHash, receipt };
      }

      if (
        counts.confirmationsSubmitted !== undefined &&
        counts.confirmationsRequired !== undefined &&
        counts.confirmationsSubmitted < counts.confirmationsRequired
      ) {
        return { status: "queued", ...counts };
      }
    }

    if (Date.now() >= deadline) return { status: "queued", ...counts };
    await sleep(SAFE_TRACK_POLL_MS);
  }
}

/**
 * Drop-in for `publicClient.waitForTransactionReceipt` at call sites that submit through a wallet
 * client directly (bypassing useTransactor). Identical to that call for every non-Safe wallet;
 * under a Safe it follows the proposal instead and throws `SafeTransactionQueuedError` when the
 * Safe has not executed it — these flows need the receipt to continue, so the honest outcome is
 * an error that tells the user to execute the proposal in the Safe app and come back.
 */
export async function waitForTransactionReceiptCompat(
  publicClient: ReceiptClient,
  params: WaitForTransactionReceiptParameters,
): Promise<TransactionReceipt> {
  if (!isSafeConnected()) return publicClient.waitForTransactionReceipt(params);
  const outcome = await trackSafeTransaction(params.hash, publicClient, { confirmations: params.confirmations });
  if (outcome.status === "executed") return outcome.receipt;
  throw new SafeTransactionQueuedError(outcome);
}

// Structural stand-in for the SDK's `EIP712TypedData`, which wants mutable arrays: the app builds
// its typed data `as const` (readonly) for wagmi, and the SDK only reads it.
export type SafeTypedData = {
  domain: object;
  types: Record<string, readonly { readonly name: string; readonly type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
};

const asSdkTypedData = (typedData: SafeTypedData): EIP712TypedData => typedData as unknown as EIP712TypedData;

export type SafeTypedDataSignResult =
  | { signature: `0x${string}` }
  // Proposed to the Safe's owners; `messageHash` identifies the SafeMessage for
  // `fetchSafeTypedDataSignature`, or is null when the Safe chose on-chain signing.
  | { pending: true; messageHash: `0x${string}` | null };

/**
 * Signs EIP-712 typed data through the Safe UI. Asks for off-chain signing first (an EIP-1271
 * signature over a SafeMessage — no gas, no transaction) and returns the aggregate signature when
 * the Safe's threshold is met in the same sitting (always, for a 1-of-1). Otherwise the message
 * waits for the other owners in the Safe app and `pending` is returned; the Safe UI hands back no
 * signature bytes in that case (the wagmi provider would surface it as a bare "0x").
 */
export async function signTypedDataWithSafe(typedData: SafeTypedData): Promise<SafeTypedDataSignResult> {
  const sdk = await getSafeAppsSdk();
  await sdk.eth.setSafeSettings([{ offChainSigning: true }]).catch(() => undefined);
  const response = await sdk.txs.signTypedMessage(asSdkTypedData(typedData));
  // The Safe UI includes the prepared signature once the threshold is met; the SDK's response
  // type predates that field.
  const signature = (response as { signature?: string }).signature;
  if (signature && signature !== "0x") return { signature: signature as `0x${string}` };
  if ("messageHash" in response && response.messageHash) {
    return { pending: true, messageHash: response.messageHash as `0x${string}` };
  }
  return { pending: true, messageHash: null };
}

/**
 * Collects the signature for a message previously proposed with `signTypedDataWithSafe`: the
 * off-chain aggregate once the owners have signed, or "0x" for a message the Safe signed on-chain
 * (its fallback handler validates those from the `signedMessages` registry with empty signature
 * bytes). Null while the owners have not finished.
 */
export async function fetchSafeTypedDataSignature(
  typedData: SafeTypedData,
  messageHash: `0x${string}` | null,
): Promise<`0x${string}` | null> {
  const sdk = await getSafeAppsSdk();
  if (messageHash) {
    const signature = await sdk.safe.getOffChainSignature(messageHash).catch(() => "");
    if (signature && signature !== "0x") return signature as `0x${string}`;
  }
  const signedOnChain = await sdk.safe.isMessageSigned(asSdkTypedData(typedData)).catch(() => false);
  return signedOnChain ? "0x" : null;
}
