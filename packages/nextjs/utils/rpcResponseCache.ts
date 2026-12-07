/**
 * Per-instance micro-cache for JSON-RPC read results served by /api/rpc/[chainId].
 *
 * Every browser tab reads the same chain state, so at launch scale most of the proxy's upstream
 * calls are duplicates of a call another tab made milliseconds earlier. Caching the *result* of
 * the block-scoped reads for ~one block interval collapses that fan-out without changing what any
 * caller can observe: a value that was true on the latest block 2s ago is what an uncached call
 * would most likely have returned anyway.
 *
 * Per-instance by design (same as `utils/rateLimiter`): on Amplify each warm Lambda keeps its own
 * Map, so the hit rate is partial. It is a cost/latency optimization, not a correctness mechanism.
 *
 * What is cached:
 *   - chain/block-scoped reads (`eth_blockNumber`, `eth_chainId`, `net_version`, fee methods)
 *   - `eth_call` ONLY at the "latest" block (or with the block parameter absent, which the
 *     JSON-RPC spec defines as "latest")
 * Everything else is deliberately never cached — balances, nonces, receipts, tx lookups, code,
 * storage, logs, estimateGas, block lookups — because a stale value there can mis-sequence a
 * pending transaction or hide a just-mined one. Responses carrying an `error` are never cached
 * either: an upstream hiccup must not be replayed to everyone for the TTL.
 *
 * Freshness bypass: a request carrying the header `x-rpc-fresh: 1` skips cache READS but still
 * WRITES. The client sends it for a few seconds after a transaction settles so post-tx refetches
 * never observe a pre-tx cached value; the write keeps the cache warm for everyone else with the
 * fresher result.
 */

const BLOCK_SCOPED_TTL_MS = 2_000;

const CACHEABLE_TTL_MS: Record<string, number> = {
  eth_blockNumber: BLOCK_SCOPED_TTL_MS,
  eth_chainId: BLOCK_SCOPED_TTL_MS,
  net_version: BLOCK_SCOPED_TTL_MS,
  eth_gasPrice: BLOCK_SCOPED_TTL_MS,
  eth_maxPriorityFeePerGas: BLOCK_SCOPED_TTL_MS,
  eth_feeHistory: BLOCK_SCOPED_TTL_MS,
  eth_call: BLOCK_SCOPED_TTL_MS,
};

/**
 * TTL for a request, or null when the method/params combination must never be cached.
 */
export function cacheTtlMs(method: string, params: unknown): number | null {
  const ttl = CACHEABLE_TTL_MS[method];
  if (ttl === undefined) return null;
  if (method === "eth_call") {
    // params[1] is the block parameter. Anything other than "latest"/absent (a block number,
    // a tag like "pending"/"safe", or a {blockHash} object) pins the read to a specific
    // state and must go upstream.
    if (!Array.isArray(params)) return null;
    const block = params[1];
    if (block !== undefined && block !== "latest") return null;
  }
  return ttl;
}

export interface RpcResponseCache {
  /** Cached `result` for this request, wrapped so a cached `null` result is distinguishable from a miss. */
  get(chainId: string, method: string, params: unknown): { result: unknown } | undefined;
  /**
   * Stores the `result` of a JSON-RPC response object. No-op when the method/params combination
   * is not cacheable, or when the response carries an `error` / lacks a `result`.
   */
  set(chainId: string, method: string, params: unknown, response: unknown): void;
  /** Number of live-or-expired entries currently held (for tests and diagnostics). */
  readonly size: number;
}

export function createRpcResponseCache({
  maxEntries = 500,
  now = Date.now,
}: {
  /** Cap on entries, so key churn (distinct eth_call payloads) cannot exhaust memory. */
  maxEntries?: number;
  /** Clock, injectable for tests. */
  now?: () => number;
} = {}): RpcResponseCache {
  const entries = new Map<string, { result: unknown; expiresAt: number }>();

  // `params` absent and `params: []` are the same request on the wire, so they share a key.
  const keyFor = (chainId: string, method: string, params: unknown) =>
    `${chainId}:${method}:${JSON.stringify(params ?? [])}`;

  return {
    get(chainId, method, params) {
      const entry = entries.get(keyFor(chainId, method, params));
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        entries.delete(keyFor(chainId, method, params));
        return undefined;
      }
      return { result: entry.result };
    },

    set(chainId, method, params, response) {
      const ttl = cacheTtlMs(method, params);
      if (ttl === null) return;
      if (typeof response !== "object" || response === null || "error" in response || !("result" in response)) return;
      const { result } = response as { result: unknown };
      // Bound memory: drop expired entries when full, then hard-reset if still over (cheap and
      // rare). Mirrors the geolocation route's cache.
      if (entries.size >= maxEntries) {
        const current = now();
        for (const [k, v] of entries) if (v.expiresAt <= current) entries.delete(k);
        if (entries.size >= maxEntries) entries.clear();
      }
      entries.set(keyFor(chainId, method, params), { result, expiresAt: now() + ttl });
    },

    get size() {
      return entries.size;
    },
  };
}

/** Module-level instance shared by the proxy route on this warm instance. */
export const rpcResponseCache = createRpcResponseCache();
