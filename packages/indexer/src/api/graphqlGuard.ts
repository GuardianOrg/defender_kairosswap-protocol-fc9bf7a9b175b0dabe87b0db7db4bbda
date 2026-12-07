import { createHash } from "node:crypto";
import type { MiddlewareHandler } from "hono";

/**
 * Front of the GraphQL mounts. This process also runs the indexer, so a burst of API traffic must
 * not be able to queue up behind the database pool and starve it. Two mechanisms:
 *
 * 1. Short response cache with single-flight. Responses are keyed by the exact request body and
 *    kept for CACHE_TTL_MS; identical requests that arrive while one is being answered wait for it
 *    instead of running again. Anonymous, read-only data, so the body is the whole cache key. The
 *    TTL is well under a block time, so no reader sees data meaningfully staler than the indexer's.
 * 2. Load shedding. At most MAX_IN_FLIGHT requests reach Ponder at once (its read-only pool gets
 *    9 of the default 30 connections); past that, answer 503 immediately rather than queue.
 *    Cache hits and requests waiting on an identical one do not count.
 */
const MAX_IN_FLIGHT = 32;
const CACHE_TTL_MS = 2_000;
const CACHE_MAX_BYTES = 32 * 1024 * 1024;
const CACHE_MAX_ENTRY_BYTES = 1024 * 1024;

type Entry = { body: string; contentType: string; expires: number };

const cache = new Map<string, Entry>();
const pending = new Map<string, Promise<Entry | null>>();
let cacheBytes = 0;
let inFlight = 0;
let shed = 0;

/** Counters for /info. `shed` counts 503s since the process started. */
export const graphqlGuardStats = () => ({ inFlight, maxInFlight: MAX_IN_FLIGHT, shed, cacheEntries: cache.size });

function drop(key: string) {
  const old = cache.get(key);
  if (!old) return;
  cache.delete(key);
  cacheBytes -= old.body.length;
}

// Map iteration is insertion order and the TTL is fixed, so the oldest entries are first: drop
// from the front until the oldest is live and the byte budget holds.
function evict(now: number) {
  for (const [key, entry] of cache) {
    if (entry.expires > now && cacheBytes <= CACHE_MAX_BYTES) break;
    drop(key);
  }
}

export const graphqlGuard: MiddlewareHandler = async (c, next) => {
  // Only POST executes operations: Ponder 0.16 answers every GET with the static GraphiQL page
  // (graphql/middleware.js) and never runs a `?query=`, and the WAF blocks GET here anyway.
  // Recheck this if a Ponder upgrade starts executing GET queries.
  if (c.req.method !== "POST") return next();

  // Clone so Ponder can still read the original body stream.
  const key = createHash("sha256")
    .update(await c.req.raw.clone().text())
    .digest("base64");
  const now = Date.now();
  evict(now);

  const hit = cache.get(key);
  if (hit && hit.expires > now) return c.body(hit.body, 200, { "content-type": hit.contentType });

  const shared = pending.get(key);
  if (shared) {
    const entry = await shared;
    if (entry) return c.body(entry.body, 200, { "content-type": entry.contentType });
  }

  if (inFlight >= MAX_IN_FLIGHT) {
    shed++;
    c.header("Retry-After", "2");
    return c.text("Service busy", 503);
  }

  inFlight++;
  let settle!: (entry: Entry | null) => void;
  pending.set(key, new Promise(resolve => (settle = resolve)));
  let entry: Entry | null = null;
  try {
    await next();
    // Ponder answers GraphQL errors with 200 too; caching those briefly is fine (same input, same
    // error) and keeps a repeated failing query from reaching the database every time.
    if (c.res.status === 200) {
      const body = await c.res.clone().text();
      entry = {
        body,
        contentType: c.res.headers.get("content-type") ?? "application/json",
        expires: Date.now() + CACHE_TTL_MS,
      };
      if (body.length <= CACHE_MAX_ENTRY_BYTES) {
        drop(key);
        cache.set(key, entry);
        cacheBytes += body.length;
      }
    }
  } finally {
    inFlight--;
    pending.delete(key);
    settle(entry);
  }
};
