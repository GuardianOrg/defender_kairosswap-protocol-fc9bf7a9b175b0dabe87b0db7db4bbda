/**
 * Standalone regression guard for what useTransactor records about a write after it left the wallet. No test
 * framework is configured in this package, so this runs directly via tsx: `pnpm test:transactor` (from
 * packages/nextjs) or `pnpm --filter @se-2/nextjs test:transactor`. Exits non-zero on any mismatch.
 *
 * The hook itself needs wagmi and a wallet; its decisions live in utils/transactorOutcome.ts and are pinned here:
 * a sped-up transaction is followed under its new hash, a cancelled or replaced one fails, and a failure after
 * broadcast with no receipt keeps the hash beside the (unchanged) error.
 */
import {
  TransactionCancelledError,
  broadcastHashOf,
  cancelReasonOf,
  decideReplacement,
  isTransactionCancelled,
  isUnconfirmedAfterBroadcast,
  recordBroadcastHash,
} from "./transactorOutcome";
import { WaitForTransactionReceiptTimeoutError } from "viem";

let failures = 0;
const eq = (label: string, got: unknown, want: unknown) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  const ok = g === w;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}  got=${g} want=${w}`);
};

const ORIGINAL = `0x${"11".repeat(32)}` as const;
const REPLACEMENT = `0x${"22".repeat(32)}` as const;

console.log("--- decideReplacement ---");
const repriced = decideReplacement("repriced", REPLACEMENT);
eq("repriced: follow the replacement", repriced.kind, "follow");
eq("repriced: resolves to the replacement's hash", repriced.kind === "follow" ? repriced.hash : null, REPLACEMENT);
for (const reason of ["cancelled", "replaced"] as const) {
  const decision = decideReplacement(reason, REPLACEMENT);
  eq(`${reason}: fails`, decision.kind, "cancelled");
  if (decision.kind === "cancelled") {
    eq(`${reason}: a TransactionCancelledError`, decision.error instanceof TransactionCancelledError, true);
    eq(`${reason}: an Error`, decision.error instanceof Error, true);
    eq(`${reason}: named`, decision.error.name, "TransactionCancelledError");
    eq(`${reason}: message`, decision.error.message, "Transaction was cancelled or replaced in the wallet");
    eq(`${reason}: keeps the reason`, decision.error.reason, reason);
    eq(`${reason}: keeps the replacement hash`, decision.error.replacementHash, REPLACEMENT);
  }
}

console.log("--- isTransactionCancelled ---");
const cancelled = new TransactionCancelledError("cancelled", REPLACEMENT);
eq("the error itself", isTransactionCancelled(cancelled), true);
eq("wrapped in a cause", isTransactionCancelled(new Error("Failed", { cause: cancelled })), true);
eq("by name (another module copy)", isTransactionCancelled({ name: "TransactionCancelledError" }), true);
eq("a plain error", isTransactionCancelled(new Error("Transaction reverted")), false);
eq("undefined", isTransactionCancelled(undefined), false);
eq("reason: cancelled", cancelReasonOf(cancelled), "cancelled");
eq("reason: replaced", cancelReasonOf(new TransactionCancelledError("replaced", REPLACEMENT)), "replaced");
eq("reason: through a cause", cancelReasonOf(new Error("Failed", { cause: cancelled })), "cancelled");
eq("reason: unknown shape reads as replaced", cancelReasonOf({ name: "TransactionCancelledError" }), "replaced");
eq("reason: another error", cancelReasonOf(new Error("Transaction reverted")), undefined);
eq("a string", isTransactionCancelled("TransactionCancelledError"), false);

console.log("--- isUnconfirmedAfterBroadcast ---");
const timeout = new WaitForTransactionReceiptTimeoutError({ hash: ORIGINAL });
const rpc429 = Object.assign(new Error("HTTP request failed. Status: 429"), { name: "HttpRequestError" });
eq("receipt wait timed out", isUnconfirmedAfterBroadcast(timeout, { hash: ORIGINAL, receiptReceived: false }), true);
eq("RPC failed while polling", isUnconfirmedAfterBroadcast(rpc429, { hash: ORIGINAL, receiptReceived: false }), true);
eq("not sent yet (declined)", isUnconfirmedAfterBroadcast(rpc429, { hash: undefined, receiptReceived: false }), false);
eq(
  "a receipt arrived (mined revert)",
  isUnconfirmedAfterBroadcast(new Error("Transaction reverted"), { hash: ORIGINAL, receiptReceived: true }),
  false,
);
eq(
  "cancelled in the wallet: known",
  isUnconfirmedAfterBroadcast(cancelled, { hash: ORIGINAL, receiptReceived: false }),
  false,
);
const safeFailed = Object.assign(new Error("The transaction was executed by your Safe but failed on-chain."), {
  name: "SafeTransactionFailedError",
});
eq(
  "Safe ran it and it failed: known",
  isUnconfirmedAfterBroadcast(safeFailed, { hash: ORIGINAL, receiptReceived: false }),
  false,
);

console.log("--- recordBroadcastHash / broadcastHashOf ---");
const sentThenTimedOut = new Error("Timed out while waiting for transaction");
eq("nothing recorded yet", broadcastHashOf(sentThenTimedOut), undefined);
recordBroadcastHash(sentThenTimedOut, ORIGINAL);
eq("recorded", broadcastHashOf(sentThenTimedOut), ORIGINAL);
eq("the error is not changed", Object.keys(sentThenTimedOut).length, 0);
eq("the error keeps its message", sentThenTimedOut.message, "Timed out while waiting for transaction");
eq(
  "found through a wrapping cause",
  broadcastHashOf(new Error("Failed to buy", { cause: sentThenTimedOut })),
  ORIGINAL,
);
eq("another error: none", broadcastHashOf(new Error("Timed out while waiting for transaction")), undefined);
eq("undefined: none", broadcastHashOf(undefined), undefined);
eq("a primitive is ignored", (recordBroadcastHash("boom", ORIGINAL), broadcastHashOf("boom")), undefined);

if (failures) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
console.log("All transactor outcome tests passed");
