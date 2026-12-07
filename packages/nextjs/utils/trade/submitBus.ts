/**
 * How a /get-started submit ended, for a flow mounted after it began. A visit to Portfolio mid-send unmounts the flow
 * that sent it; coming back mounts a new one, which restores the `sending` lock from the session draft (urlState
 * `settleDraftSubmit`). The draft is read once, on mount, so an outcome that lands later reaches the mounted flow
 * through here instead. Plain module state: one tab, one page (a storage event never fires in the tab that wrote).
 */
import type { DraftLock } from "./urlState";

/** One settled step of a submit, as the draft recorded it. */
export type SubmitSettled = {
  rate: string;
  term: number;
  marketId: string;
  amount: string;
  /** The lock that applies now (queued, unconfirmed), or null: nothing went through, or it filled. */
  next: DraftLock | null;
  filled: boolean;
};

type Listener = (settled: SubmitSettled) => void;
const listeners = new Set<Listener>();

export const publishSubmit = (settled: SubmitSettled): void => {
  for (const listener of [...listeners]) listener(settled);
};

/** Subscribes to settled submits; returns the unsubscribe (an effect's cleanup). */
export const subscribeSubmit = (listener: Listener): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** What a mounted flow holds for this purpose: its rate and term, its amount and its submit lock. */
export type HeldOrder = {
  rate: string | undefined;
  term: number | undefined;
  amount: string;
  lock: Pick<DraftLock, "marketId" | "amount"> | null;
};

/**
 * The lock a mounted flow should now hold after `settled`, or undefined when it is about another order (or the flow
 * holds no lock for it). A failure clears the lock, so the order can be tried again; a queued or unconfirmed outcome
 * replaces it with that kind. A fill changes nothing here: the restored lock already says the order may have gone
 * through, and the draft (already cleared) starts the next visit fresh.
 */
export const settledLock = (held: HeldOrder, settled: SubmitSettled): DraftLock | null | undefined => {
  if (settled.filled || held.rate === undefined || held.term === undefined || !held.lock) return undefined;
  if (held.rate.toLowerCase() !== settled.rate.toLowerCase() || held.term !== settled.term) return undefined;
  if (held.amount !== settled.amount || held.lock.amount !== settled.amount) return undefined;
  if (held.lock.marketId.toLowerCase() !== settled.marketId.toLowerCase()) return undefined;
  return settled.next;
};
