import { Hash, TransactionReceipt, WaitForTransactionReceiptParameters } from "viem";
import { getAccount } from "wagmi/actions";
import { wagmiConfig } from "~~/services/web3/wagmiConfig";
import { SafeTransactionFailedError, isSafeConnected, waitForTransactionReceiptCompat } from "~~/utils/safeWallet";

type FlowClient = {
  waitForTransactionReceipt: (args: WaitForTransactionReceiptParameters) => Promise<TransactionReceipt>;
  getTransactionReceipt: (args: { hash: Hash }) => Promise<TransactionReceipt>;
};

// Per step: the hash the wallet returned (a Safe transaction hash under a Safe) and, once the
// Safe has executed it, the on-chain transaction hash.
type StepRecord = { safeTxHash: Hash; txHash?: Hash };

// The input the run was started with is stored with its steps: the proposals already queued or
// executed were built from it, so a resumed run must replay with the same values, not with
// whatever a reloaded form holds.
type FlowRecord<TInput> = { input: TInput; steps: Record<string, StepRecord> };

/**
 * A multi-transaction flow (create a vault, then configure it; create an adapter, then register
 * it) that survives a Safe proposal being queued behind other owners' signatures.
 *
 * Under a Safe each `step` proposes at most once: the proposal's hash is recorded in localStorage
 * before it is awaited, so when the wait ends in `SafeTransactionQueuedError` the flow aborts
 * with its progress kept, and running the same flow again after the owners execute the proposal
 * picks up that step's receipt instead of proposing a second copy (for a factory call that would
 * mean a second vault or adapter). Steps already executed resolve to their on-chain receipt
 * again, so callers re-derive anything they need (a created address) from it. A proposal the
 * Safe rejected or that failed on-chain is forgotten, so the next run proposes that step afresh.
 * The run's input is recorded with the first proposal and returned from `input` on every later
 * run, so the remaining steps use the values the earlier ones were built from (`resumed` says
 * when that happened). `clear()` ends the flow once every step has executed.
 *
 * With any other wallet a step sends and waits exactly as before, `input` is the value passed
 * in, and nothing is recorded.
 */
export class SafeFlow<TInput> {
  private readonly key: string | null;
  private readonly record: FlowRecord<TInput>;
  /** True when a previous run of this flow left executed or queued steps behind. */
  readonly resumed: boolean;
  /** The input to run with: the original run's when resuming, otherwise the one passed in. */
  readonly input: TInput;

  constructor(
    name: string,
    private readonly publicClient: FlowClient,
    input: TInput,
  ) {
    const { address, chainId } = getAccount(wagmiConfig);
    this.key =
      isSafeConnected() && address && chainId ? `kairos:safeFlow:${name}:${chainId}:${address.toLowerCase()}` : null;
    const stored = this.load();
    this.resumed = stored !== null;
    this.record = stored ?? { input, steps: {} };
    this.input = this.record.input;
  }

  private load(): FlowRecord<TInput> | null {
    if (!this.key) return null;
    try {
      const raw = localStorage.getItem(this.key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && "input" in parsed && "steps" in parsed
        ? (parsed as FlowRecord<TInput>)
        : null;
    } catch {
      return null;
    }
  }

  private save() {
    if (!this.key) return;
    try {
      localStorage.setItem(this.key, JSON.stringify(this.record));
    } catch {
      // Storage unavailable — the step still runs; only resumption is lost.
    }
  }

  clear() {
    if (!this.key) return;
    try {
      localStorage.removeItem(this.key);
    } catch {
      // Storage unavailable — nothing recorded to drop.
    }
  }

  async step(id: string, send: () => Promise<Hash>): Promise<TransactionReceipt> {
    if (!this.key) {
      const hash = await send();
      return this.publicClient.waitForTransactionReceipt({ hash });
    }

    let entry = this.record.steps[id];
    if (entry?.txHash) return this.publicClient.getTransactionReceipt({ hash: entry.txHash });
    if (!entry) {
      entry = { safeTxHash: await send() };
      this.record.steps[id] = entry;
      this.save();
    }
    try {
      const receipt = await waitForTransactionReceiptCompat(this.publicClient, { hash: entry.safeTxHash });
      entry.txHash = receipt.transactionHash;
      this.save();
      return receipt;
    } catch (error) {
      if (error instanceof SafeTransactionFailedError) {
        delete this.record.steps[id];
        this.save();
      }
      throw error;
    }
  }
}

/** The message a flow shows when a step is queued in the Safe: what happened and how to continue. */
export const describeQueuedFlowStep = (error: Error): string =>
  `${error.message} Once it has executed, submit again to continue from this step.`;
