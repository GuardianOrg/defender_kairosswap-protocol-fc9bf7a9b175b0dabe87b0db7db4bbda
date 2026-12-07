/**
 * Fixed-window, in-memory, per-instance rate limiter shared by the API routes.
 *
 * Per-instance by design: on Amplify each warm Lambda keeps its own Map, so the effective ceiling
 * scales with instance count. That is acceptable for a defensive throttle whose goal is to bound
 * abuse (paid-quota burn, using an endpoint as a free oracle), not to meter exactly.
 *
 * Keys come from `utils/trustedClientIp` — keying on a spoofable value makes the whole thing
 * decorative, since an attacker just forges a fresh identity per request.
 */
export interface RateLimiter {
  /** Records a hit and returns true when the caller is over the limit for the current window. */
  check(key: string): boolean;
}

export function createRateLimiter({
  windowMs,
  max,
  maxKeys = 10_000,
}: {
  windowMs: number;
  max: number;
  /** Cap on distinct keys, so key churn cannot exhaust memory. */
  maxKeys?: number;
}): RateLimiter {
  const hits = new Map<string, { count: number; resetAt: number }>();

  // Evict expired entries so the Map cannot grow unbounded under IP churn.
  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (now >= entry.resetAt) hits.delete(key);
    }
  }, windowMs);
  // The timer lives for the module's lifetime and is never cleared; unref it so it cannot be the
  // thing keeping an otherwise-idle instance (or a tsx test process) alive.
  sweeper.unref?.();

  return {
    check(key: string): boolean {
      const now = Date.now();
      const entry = hits.get(key);

      if (!entry || now >= entry.resetAt) {
        // Reject brand-new keys once the map is full (bounded-memory DoS protection).
        if (!entry && hits.size >= maxKeys) return true;
        hits.set(key, { count: 1, resetAt: now + windowMs });
        return false;
      }

      entry.count++;
      return entry.count > max;
    },
  };
}
