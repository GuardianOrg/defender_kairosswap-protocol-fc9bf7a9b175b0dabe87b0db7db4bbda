/**
 * Minimal async counting semaphore for bounding concurrency.
 *
 * Used to (a) cap concurrent model calls globally across all models/hypotheses so a
 * parallel review doesn't spawn dozens of heavy CLI subprocesses at once, and (b) as
 * a size-1 mutex to serialize `forge` runs (Foundry's shared build cache is not safe
 * under concurrent invocations).
 *
 * The slot is TRANSFERRED directly to the next waiter on release (active is not
 * decremented when a waiter exists), so a fresh caller arriving in the microtask gap
 * between release and the waiter resuming cannot slip past the limit.
 */
export class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly max: number) {
    if (max < 1) throw new Error(`Semaphore max must be >= 1, got ${max}`);
  }

  private async acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active += 1;
      return;
    }
    // Full: wait for a slot to be handed to us (the releaser keeps `active` as-is).
    await new Promise<void>(resolve => this.waiters.push(resolve));
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) next(); // transfer the slot — active stays the same
    else this.active -= 1; // no waiter — free the slot
  }

  /** Run `fn` holding one slot; releases even if `fn` throws. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}
