/**
 * A per-instance cache for a read that every visitor shares (each warm Lambda has its own): a result younger than
 * `freshMs` is served as it is; an older one starts a new read, which concurrent requests share, and is served while
 * that read takes longer than `waitMs`, for up to `staleMs`. Past that, or with nothing cached, a request waits for the
 * read. A read that fails leaves the last result in place; one that never settles (a frozen instance's sockets) is
 * replaced after `stuckMs`, and if it settles after all, its result is kept only over an older one.
 */
export const snapshotCache = <T>({
  freshMs,
  staleMs,
  waitMs,
  stuckMs,
  now = Date.now,
}: {
  freshMs: number;
  staleMs: number;
  waitMs: number;
  stuckMs: number;
  now?: () => number;
}) => {
  /** `at`: when `value` was read; `from`: when its read started. `since`: when `reading` started. */
  type Entry = { value?: T; at: number; from: number; reading?: Promise<T>; since: number };
  const entries = new Map<string, Entry>();

  return async (key: string, read: () => Promise<T>): Promise<T> => {
    let entry = entries.get(key);
    if (!entry) {
      entry = { at: 0, from: -Infinity, since: 0 };
      entries.set(key, entry);
    }
    const e = entry;
    const t = now();
    if (e.value !== undefined && t - e.at < freshMs) return e.value;
    if (!e.reading || t - e.since >= stuckMs) {
      const reading = read().then(value => {
        if (t >= e.from) {
          e.value = value;
          e.at = now();
          e.from = t;
        }
        return value;
      });
      e.reading = reading;
      e.since = t;
      // Cleared only by the read that is still the entry's, so a stuck read that settles late can't clear its successor.
      const clear = () => {
        if (e.reading === reading) e.reading = undefined;
      };
      void reading.then(clear, clear);
    }
    const reading = e.reading;
    const stale = e.value;
    if (stale === undefined || t - e.at >= staleMs) return reading;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<T>(resolve => {
      timer = setTimeout(() => resolve(stale), waitMs);
    });
    try {
      return await Promise.race([reading.catch(() => stale), late]);
    } finally {
      clearTimeout(timer);
    }
  };
};
