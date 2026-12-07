let cachedToken: string | null = null;
let expiresAt = 0;
let pendingFetch: Promise<string> | null = null;
let failedAt = 0;

const REFRESH_BUFFER_S = 30;
const FAILURE_BACKOFF_MS = 10_000; // Don't retry for 10s after a failure

async function fetchToken(): Promise<string> {
  // Timeout so a stalled token fetch can't wedge every proxied RPC request
  // behind the shared in-flight promise.
  const res = await fetch("/api/rpc-token", { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`RPC token fetch failed: ${res.status}`);
  const { token, ttl } = await res.json();
  cachedToken = token;
  expiresAt = Date.now() + (ttl - REFRESH_BUFFER_S) * 1000;
  failedAt = 0;
  return token;
}

export async function getRpcToken(): Promise<string> {
  // Return cached token if still valid
  if (cachedToken && Date.now() < expiresAt) return cachedToken;

  // Back off after recent failure to avoid hammering the endpoint. Note the cost: for
  // the whole window EVERY proxied request is refused here and lands on the public
  // fallback RPC — the caller logs that per chunk.
  if (failedAt && Date.now() - failedAt < FAILURE_BACKOFF_MS) {
    throw new Error(
      `RPC token unavailable (backoff, ${Math.ceil((FAILURE_BACKOFF_MS - (Date.now() - failedAt)) / 1000)}s left)`,
    );
  }

  // Deduplicate concurrent requests — share a single in-flight promise
  if (!pendingFetch) {
    pendingFetch = fetchToken()
      .catch(e => {
        failedAt = Date.now();
        // Survives production builds (console.error is kept) — the backoff that follows
        // is otherwise invisible: no server sees it, and the proxy transport only reports
        // the generic "token unavailable" per chunk.
        console.error(`[rpc-token] mint failed, backing off ${FAILURE_BACKOFF_MS / 1000}s:`, e);
        throw e;
      })
      .finally(() => {
        pendingFetch = null;
      });
  }

  return pendingFetch;
}
