/**
 * Wait for a submitted transaction to confirm, then log the outcome.
 *
 * `sendTransaction` (shared) is fire-and-forget — it logs only that a tx was
 * submitted. This waits for the receipt so we can emit a confirmed-success
 * INFO log (with an explorer link + remaining wallet balance) or route a revert
 * to Slack as an error.
 */

import { ethers } from "ethers";
import { runnerBalanceEth } from "../shared";
import { EXPLORERS } from "./constants";

type Logger = (message: any, level?: "info" | "error" | "warn" | "debug" | "success") => void;

/** Number of confirmations / timeout (ms) to wait for a tx receipt. */
const CONFIRMATIONS = 1;
const WAIT_TIMEOUT_MS = 90_000;

export function txLink(network: string, hash: string): string {
  const base = EXPLORERS[network];
  return base ? `${base}/tx/${hash}` : hash;
}

/**
 * Await confirmation of `tx` and log the result. `label` describes the action
 * (e.g. "Updated rate index for market 0x…"). Never throws — a confirmation
 * timeout or RPC hiccup is logged as a warning so the keeper keeps running.
 *
 * Returns the receipt of a confirmed (status 1) tx, or null when it reverted or
 * was not confirmed (both already logged at error level). `successLevel: "info"`
 * keeps the confirmation line out of Slack, for routine txs whose caller posts
 * its own summary or none (RateUpDown's hourly checkpoints).
 */
export async function confirmTx(
  tx: ethers.TransactionResponse,
  network: string,
  label: string,
  contract: ethers.Contract,
  logger: Logger,
  options: { successLevel?: "success" | "info" } = {},
): Promise<ethers.TransactionReceipt | null> {
  const link = txLink(network, tx.hash);
  try {
    const receipt = await tx.wait(CONFIRMATIONS, WAIT_TIMEOUT_MS);
    // wait() can resolve to null (timeout / replaced) — that's "not confirmed",
    // not a revert. Surface it without claiming the tx failed.
    if (receipt === null) {
      logger(`[${network}] ⚠️ ${label} — not confirmed within timeout (still pending)\n${link}`, "error");
      return null;
    }
    // Prefer the balance as of the receipt's block (reflects this tx's gas spend);
    // fall back to "latest" since non-archive RPCs reject historical state reads.
    let balance = await runnerBalanceEth(contract, receipt.blockNumber);
    if (balance === "unknown") balance = await runnerBalanceEth(contract);
    // Exact gas cost from the receipt — never stale, no extra RPC call.
    const gasCost = ethers.formatEther(receipt.gasUsed * receipt.gasPrice);
    // wait() resolves only for a successful (status 1) receipt — a revert rejects
    // with CALL_EXCEPTION and is handled in catch. Keep the explorer link at the
    // END (no trailing punctuation, which Slack absorbs into the URL).
    logger(
      `[${network}] ✅ ${label} — confirmed in block ${receipt.blockNumber} ` +
        `(gas ${receipt.gasUsed}, cost ${gasCost} ETH); wallet balance ${balance} ETH\n${link}`,
      options.successLevel ?? "success",
    );
    return receipt;
  } catch (err: any) {
    // ethers v6: wait() rejects with CALL_EXCEPTION on a reverted tx (err.receipt
    // present, status 0). That's a real on-chain failure — distinguish it from a
    // timeout / RPC issue so we don't mislabel a revert as merely "not confirmed".
    if (err?.code === "CALL_EXCEPTION" || err?.receipt) {
      const block = err.receipt?.blockNumber;
      logger(
        `[${network}] ❌ ${label} — transaction REVERTED${block ? ` in block ${block}` : ""}\n${link}`,
        "error",
      );
    } else {
      logger(`[${network}] ⚠️ ${label} — submitted but not confirmed: ${err.message}\n${link}`, "error");
    }
    return null;
  }
}
