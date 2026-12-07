/**
 * Bounded retry with exponential backoff for transient provider failures (§P2.1).
 *
 * Used by the HTTP providers to ride out rate limits (429) and transient server
 * errors (5xx) — the failures a scheduled, unattended reviewer hits most. The
 * local-CLI providers rely instead on the engine's per-hypothesis resilience (one
 * failed call skips that hypothesis), because retrying a multi-minute CLI timeout
 * just doubles the wall-clock.
 */

import { log } from "../logger";

export interface RetryOptions {
  /** Total attempts including the first. Default 3. */
  attempts?: number;
  /** Base backoff; delay = base · 2^attempt. Default 800ms. */
  baseDelayMs?: number;
  label?: string;
  /** Whether a given error should be retried. */
  isRetryable: (err: unknown) => boolean;
}

export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions): Promise<T> {
  const attempts = opts.attempts ?? 3;
  const base = opts.baseDelayMs ?? 800;
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i === attempts - 1 || !opts.isRetryable(err)) throw err;
      const delay = base * 2 ** i;
      log.warn("provider call failed — retrying after backoff", {
        label: opts.label,
        attempt: i + 1,
        of: attempts,
        delayMs: delay,
        error: (String(err).split("\n")[0] ?? "").slice(0, 150),
      });
      await new Promise(r => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

/** Error carrying an HTTP status so `withRetry` can decide retryability. */
export class HttpProviderError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpProviderError";
  }
}

/** Transient HTTP: 429 (rate limit) and 5xx (server) are worth retrying; 4xx
 *  (auth, bad request) are not — they will fail identically on retry. */
export function isTransientHttp(err: unknown): boolean {
  if (err instanceof HttpProviderError) return err.status === 429 || err.status >= 500;
  // Network-level fetch failures (connection reset / DNS blip) surface as TypeError.
  const msg = String(err).toLowerCase();
  return msg.includes("econnreset") || msg.includes("etimedout") || msg.includes("fetch failed");
}
