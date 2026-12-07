import { Hash, ReplacementReturnType, SendTransactionParameters, TransactionReceipt, WalletClient } from "viem";
import { Config, useAccount, useWalletClient } from "wagmi";
import { getAccount, getPublicClient, getWalletClient } from "wagmi/actions";
import { SendTransactionMutate } from "wagmi/query";
import { markRpcFresh } from "~~/services/web3/rpcFreshness";
import { wagmiConfig } from "~~/services/web3/wagmiConfig";
import { contextSnapshot, trackTx } from "~~/utils/analytics";
import { blockTimeMs } from "~~/utils/blockTime";
import { describeSafeQueued, getSafeQueueUrl, isSafeConnected, trackSafeTransaction } from "~~/utils/safeWallet";
import { getBlockExplorerTxLink, getParsedError, notification } from "~~/utils/scaffold-eth";
import { TransactorFuncOptions, withDeadline } from "~~/utils/scaffold-eth/contract";
import { explainWalletRpcError } from "~~/utils/scaffold-eth/explainWalletRpcError";
import { getFriendlyErrorMessage } from "~~/utils/scaffold-eth/friendlyError";
import { txProgressToastsQuiet } from "~~/utils/scaffold-eth/quietTxToasts";
import { decideReplacement, isUnconfirmedAfterBroadcast, recordBroadcastHash } from "~~/utils/transactorOutcome";

// Resolves to the on-chain transaction hash once mined, or `undefined` when there is nothing
// to wait for on-chain: no connected account, or (Safe App) a proposal queued in the Safe
// pending other owners' signatures — callers that parse the receipt guard on the hash.
// A transaction the wallet sped up resolves to the replacement's hash (the one that mined); one
// it cancelled or replaced with a different call rejects with TransactionCancelledError. A
// failure after broadcast with no receipt rejects with the original error, its hash kept aside
// for `broadcastHashOf` (utils/transactorOutcome): the transaction may still mine.
type TransactionFunc = (
  tx: (() => Promise<Hash>) | Parameters<SendTransactionMutate<Config, undefined>>[0],
  options?: TransactorFuncOptions,
) => Promise<Hash | undefined>;

/** How long a mined revert's explanation (options.explainRevert) may hold up its toast. */
const EXPLAIN_REVERT_DEADLINE_MS = 4_000;

/**
 * Custom notification content for TXs.
 */
const TxnNotification = ({
  message,
  blockExplorerLink,
  linkLabel = "check out transaction",
}: {
  message: string;
  blockExplorerLink?: string;
  linkLabel?: string;
}) => {
  return (
    <div className={`flex flex-col ml-1 cursor-default`}>
      <p className="my-0">{message}</p>
      {blockExplorerLink && blockExplorerLink.length > 0 ? (
        <a href={blockExplorerLink} target="_blank" rel="noreferrer" className="block link text-md">
          {linkLabel}
        </a>
      ) : null}
    </div>
  );
};

/**
 * Runs Transaction passed in to returned function showing UI feedback.
 * @param _walletClient - Optional wallet client to use. If not provided, will use the one from useWalletClient.
 * @returns function that takes in transaction function as callback, shows UI feedback for transaction and returns a promise of the transaction hash
 */
export const useTransactor = (_walletClient?: WalletClient): TransactionFunc => {
  const { data: hookWalletClient } = useWalletClient();
  const { address } = useAccount();

  // The explicit client (Faucet's burner) wins; otherwise the hook's cached client, when it has one.
  const walletClient = _walletClient ?? hookWalletClient;

  // Only a RAW tx object needs a wallet client here — a prepared tx (function) signs through
  // wagmi's own connector-client resolution. Resolve on demand instead of trusting the hook's
  // react-query cache: that cache only fills once wagmi reports "connected", never refetches
  // on focus (disabled app-wide), and parks in `error` with no data after a transient
  // connector/chain mismatch (a wallet that emits chainChanged before its eth_chainId catches
  // up). Gating every send on it surfaced as a bare "Cannot access account" against a visibly
  // connected wallet — with no hint of what actually failed. A fresh resolution either works
  // or throws the real wagmi error (not connected / connector chain mismatch), which the catch
  // below turns into a diagnosable toast.
  const resolveWalletClient = async (): Promise<WalletClient> => walletClient ?? getWalletClient(wagmiConfig);

  const result: TransactionFunc = async (tx, options) => {
    if (!_walletClient && !address) {
      notification.error("Please connect your wallet");
      console.error("⚡️ ~ file: useTransactor.tsx ~ no connected account");
      return;
    }

    let notificationId: string | null = null;
    // Every event of this write keeps the page it started on, even if the visitor moves on while it mines.
    const startedOn = contextSnapshot();
    // A progress toast is held back only when a quiet page (quietTxToasts) held them both when this write started and
    // when the toast is due: a write started elsewhere always reports, even on arriving at that page, and one started
    // there still reports wherever the user went if they left before it mined.
    const quietAtStart = txProgressToastsQuiet();
    const quiet = () => quietAtStart && txProgressToastsQuiet();
    let transactionHash: Hash | undefined = undefined;
    let transactionReceipt: TransactionReceipt | undefined;
    let blockExplorerTxURL = "";
    try {
      // Get full transaction from public client
      const publicClient = getPublicClient(wagmiConfig);

      // Progress toasts are skipped while a page that states them in place holds them (quietTxToasts, `quiet`).
      notificationId = quiet()
        ? null
        : notification.loading(<TxnNotification message="Awaiting for user confirmation" />);
      trackTx("Prompted", options?.analytics, undefined, startedOn);
      if (typeof tx === "function") {
        // Tx is already prepared by the caller
        const result = await tx();
        transactionHash = result;
      } else if (tx != null) {
        const client = await resolveWalletClient();
        transactionHash = await client.sendTransaction(tx as SendTransactionParameters);
      } else {
        throw new Error("Incorrect transaction passed to transactor");
      }
      if (notificationId) notification.remove(notificationId);
      notificationId = null;
      trackTx("Submitted", options?.analytics, undefined, startedOn);

      // Resolved AFTER submission: it's only needed for the explorer link, and querying
      // the wallet before the prompt adds a round-trip that can hang on stale
      // WalletConnect sessions — delaying the confirmation popup for no benefit.
      // Non-fatal: a missing link must not fail a transaction that was already sent.
      // Without a client at hand, wagmi's connection state already knows the chain.
      const network = walletClient
        ? await walletClient.getChainId().catch(() => undefined)
        : getAccount(wagmiConfig).chainId;

      if (isSafeConnected()) {
        // Safe App: the wallet returned a Safe transaction hash. The app's RPC will never
        // produce a receipt for it — follow the proposal through the Safe instead, and
        // resolve to the real on-chain hash (or to nothing, if the Safe still needs its
        // other owners) before rejoining the normal success path below.
        const safeQueueUrl = getSafeQueueUrl(network, getAccount(wagmiConfig).address);
        notificationId = notification.loading(
          <TxnNotification
            message="Submitted to your Safe — waiting for it to execute."
            blockExplorerLink={safeQueueUrl}
            linkLabel="open Safe queue"
          />,
        );
        const outcome = await trackSafeTransaction(transactionHash, publicClient, {
          confirmations: options?.blockConfirmations,
        });
        if (outcome.status === "queued") {
          notification.remove(notificationId);
          notification.info(
            <TxnNotification
              message={describeSafeQueued(outcome)}
              blockExplorerLink={safeQueueUrl}
              linkLabel="open Safe queue"
            />,
            { duration: 15_000 },
          );
          trackTx("Queued", options?.analytics, undefined, startedOn);
          // Callers that chain a dependent step (an allowance raise after a reset, an LP action
          // after settling expired swaps) must stop here: nothing has executed on-chain.
          return undefined;
        }
        transactionHash = outcome.txHash;
        transactionReceipt = outcome.receipt;
        blockExplorerTxURL = network ? getBlockExplorerTxLink(network, transactionHash) : "";
      } else {
        blockExplorerTxURL = network ? getBlockExplorerTxLink(network, transactionHash) : "";

        notificationId = quiet()
          ? null
          : notification.loading(
              <TxnNotification message="Waiting for transaction to complete." blockExplorerLink={blockExplorerTxURL} />,
            );

        // viem reports a transaction the wallet replaced at the same nonce, and resolves with the
        // REPLACEMENT's receipt. Sped up, that is this transaction under a new hash; cancelled or
        // swapped for a different call, this one never executes, so its receipt must not read as
        // success (see decideReplacement).
        const replaced: { value?: ReplacementReturnType } = {};
        const receipt = await publicClient.waitForTransactionReceipt({
          hash: transactionHash,
          confirmations: options?.blockConfirmations,
          // The clients poll every 30 s (scaffold.config's pollingInterval) to spare the RPC budget, which would
          // leave a mined transaction unconfirmed in the UI for up to 30 s. A pending transaction polls once a
          // block instead (2 s on Base, 12 s on mainnet), and only while it waits. Hardhat has no block time
          // and keeps its own interval.
          pollingInterval: Math.min(
            publicClient.pollingInterval,
            blockTimeMs(publicClient.chain) ?? publicClient.pollingInterval,
          ),
          onReplaced: replacement => {
            replaced.value = replacement;
          },
        });
        if (replaced.value) {
          const decision = decideReplacement(replaced.value.reason, replaced.value.transaction.hash);
          if (decision.kind === "cancelled") throw decision.error;
          transactionHash = decision.hash;
          blockExplorerTxURL = network ? getBlockExplorerTxLink(network, transactionHash) : "";
        }
        transactionReceipt = receipt;
      }
      // Every caller refetches its reads right after this resolves (onBlockConfirmation,
      // or the awaiting widget). Open the freshness window first so those reads bypass
      // the proxy's response cache and see the state this tx just changed.
      markRpcFresh();
      if (notificationId) notification.remove(notificationId);

      if (transactionReceipt.status === "reverted") throw new Error("Transaction reverted");

      trackTx("Confirmed", options?.analytics, undefined, startedOn);
      if (!quiet()) {
        notification.success(
          <TxnNotification message="Transaction completed successfully!" blockExplorerLink={blockExplorerTxURL} />,
          {
            icon: "🎉",
          },
        );
      }

      if (options?.onBlockConfirmation) options.onBlockConfirmation(transactionReceipt);
    } catch (error: any) {
      if (notificationId) {
        notification.remove(notificationId);
      }
      // Sent, but no receipt says how it ended (the wait timed out, or the RPC failed while polling):
      // it may still mine. Keep the hash beside the error, which is rethrown unchanged below, so a
      // caller can tell this apart from a send that never left the wallet.
      if (
        transactionHash &&
        isUnconfirmedAfterBroadcast(error, { hash: transactionHash, receiptReceived: transactionReceipt !== undefined })
      ) {
        recordBroadcastHash(error, transactionHash);
      }
      trackTx("Failed", options?.analytics, { error, reverted: transactionReceipt?.status === "reverted" }, startedOn);
      console.error("⚡️ ~ file: useTransactor.ts ~ error", error);
      // A caller that words every failure of this write itself (notifyErrors: false) gets the error, no toast.
      if (options?.notifyErrors === false) throw error;
      // Bounded: on a slow RPC the toast (and the caller's pending state) should not wait on the explanation.
      const revertReason =
        transactionReceipt?.status === "reverted" && options?.explainRevert
          ? await withDeadline(options.explainRevert(transactionReceipt), EXPLAIN_REVERT_DEADLINE_MS).catch(() => null)
          : null;
      const friendly = revertReason ?? getFriendlyErrorMessage(error);
      // A wallet that could not send (typically: no gas money) answers with a bare
      // "-32603 Unexpected error" that viem presents as a contract revert. Ask the app's
      // RPC for the sender's balance and say what actually happened; null when the error
      // is a real revert or the diagnosis fails, in which case the generic parser applies.
      // Ask about the chain the wallet tried to send on (a claim on Base from a mainnet-default app),
      // not the app's default chain, whose balance says nothing about this failure.
      const failedChainId = getAccount(wagmiConfig).chainId as (typeof wagmiConfig)["chains"][number]["id"] | undefined;
      const explained = friendly
        ? null
        : await explainWalletRpcError(
            error,
            getPublicClient(wagmiConfig, failedChainId ? { chainId: failedChainId } : undefined),
            (walletClient?.account?.address ?? address) as `0x${string}` | undefined,
          ).catch(() => null);
      const message = friendly ?? explained ?? getParsedError(error);
      // Debug which toast will be shown
      console.error("[useTransactor.catch] about to toast", {
        rawError: error,
        friendly,
        parsedError: message,
      });

      // if receipt was reverted, show notification with block explorer link and return error
      if (transactionReceipt?.status === "reverted") {
        notification.error(<TxnNotification message={message} blockExplorerLink={blockExplorerTxURL} />);
        throw error;
      }

      notification.error(message);
      throw error;
    }

    return transactionHash;
  };

  return result;
};
