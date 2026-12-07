import type { Hash, ReplacementReason } from "viem";

/**
 * What useTransactor learns about a write once it has left the wallet, kept out of the hook so it stays pure: a
 * host's error classifier (utils/trade/errors.ts) and transactorOutcome.test.ts read it without loading wagmi.
 *
 * Two facts a caller cannot get from the thrown error alone:
 * - a transaction the wallet replaced (viem's `onReplaced`): sped up, it is the same call under a new hash; cancelled
 *   or replaced by a different call, the original can never execute (`decideReplacement`);
 * - a failure AFTER the transaction was broadcast, with no receipt to say how it ended (a receipt wait that timed
 *   out, an RPC that failed while polling): the transaction may still mine, so a retry can do it twice. The
 *   transactor records the hash against the error it rethrows, unchanged (`broadcastHashOf`).
 */

/** The wallet swapped the transaction for one that does something else (a cancel, or a different call). */
export class TransactionCancelledError extends Error {
  readonly reason: Exclude<ReplacementReason, "repriced">;
  /** The transaction that took its nonce. */
  readonly replacementHash: Hash;

  constructor(reason: Exclude<ReplacementReason, "repriced">, replacementHash: Hash) {
    super("Transaction was cancelled or replaced in the wallet");
    this.name = "TransactionCancelledError";
    this.reason = reason;
    this.replacementHash = replacementHash;
  }
}

export type ReplacementDecision =
  | { kind: "follow"; hash: Hash }
  | { kind: "cancelled"; error: TransactionCancelledError };

/**
 * What a replacement means for the write (viem's reasons, from waitForTransactionReceipt):
 * - `repriced`: same recipient, value and calldata at a new fee ("speed up"). It is the same transaction, so the
 *   write carries on with the replacement's receipt and resolves to its hash, which is the one callers can find.
 * - `cancelled` (a 0-value transfer to the sender at the same nonce) or `replaced` (anything else): the original
 *   will never execute, whatever the replacement's own receipt says. The write fails with TransactionCancelledError.
 */
export const decideReplacement = (reason: ReplacementReason, replacementHash: Hash): ReplacementDecision =>
  reason === "repriced"
    ? { kind: "follow", hash: replacementHash }
    : { kind: "cancelled", error: new TransactionCancelledError(reason, replacementHash) };

type Named = { name?: unknown; cause?: unknown };

/** The errors (along the cause chain, bounded) a caller may have wrapped the transactor's throw in. */
const chainOf = (error: unknown): object[] => {
  const out: object[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth++) {
    out.push(current);
    current = (current as Named).cause;
  }
  return out;
};

/** Matched by name, not `instanceof`, so a second copy of this module still matches. */
export const isTransactionCancelled = (error: unknown): boolean => cancelReasonOf(error) !== undefined;

/**
 * Why a TransactionCancelledError (anywhere on the cause chain) was thrown: `cancelled`, a 0-value transfer to the
 * sender took the nonce; `replaced`, some other transaction did (which this code has not inspected). Undefined for
 * any other error.
 */
export const cancelReasonOf = (error: unknown): TransactionCancelledError["reason"] | undefined => {
  for (const e of chainOf(error)) {
    if ((e as Named).name !== "TransactionCancelledError") continue;
    const reason = (e as { reason?: unknown }).reason;
    return reason === "cancelled" ? "cancelled" : "replaced";
  }
  return undefined;
};

/**
 * Whether a write that threw after its transaction was sent ended in a way nobody knows yet, so its hash is worth
 * recording. Not when a receipt arrived (a mined revert, or a success the caller's own callback then failed on), nor
 * for an outcome that is known without one: the wallet cancelled or replaced it (TransactionCancelledError), or a
 * Safe rejected it or ran it and it failed (utils/safeWallet's SafeTransactionFailedError, matched by name so this
 * module stays free of wagmi).
 */
export const isUnconfirmedAfterBroadcast = (
  error: unknown,
  sent: { hash: Hash | undefined; receiptReceived: boolean },
): boolean =>
  sent.hash !== undefined &&
  !sent.receiptReceived &&
  !chainOf(error).some(e => {
    const name = (e as Named).name;
    return name === "TransactionCancelledError" || name === "SafeTransactionFailedError";
  });

const broadcastHashes = new WeakMap<object, Hash>();

/** Remembers that `error` was thrown after `hash` was broadcast. The error itself is left untouched. */
export const recordBroadcastHash = (error: unknown, hash: Hash): void => {
  if (error && typeof error === "object") broadcastHashes.set(error, hash);
};

/**
 * The hash of the transaction a write had already broadcast when it threw `error` with no receipt (see
 * `isUnconfirmedAfterBroadcast`), else undefined. The transaction may have mined, may still mine, or may never: the
 * caller should send the user to check before offering the same write again. Looks along the cause chain, so an
 * error a caller wrapped still answers. Under a Safe the hash is the Safe's proposal hash, not an on-chain one.
 */
export const broadcastHashOf = (error: unknown): Hash | undefined => {
  for (const e of chainOf(error)) {
    const hash = broadcastHashes.get(e);
    if (hash) return hash;
  }
  return undefined;
};
