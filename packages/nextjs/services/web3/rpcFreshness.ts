// Post-settle freshness signal for the RPC proxy.
//
// The proxy route caches identical JSON-RPC responses for a couple of seconds
// to absorb the read burst a page mount produces. Right after a transaction
// confirms that cache is actively harmful: the refetch that follows a receipt
// would read back the pre-tx state and the UI would look stuck until the next
// poll. Callers mark a short window as "fresh" the moment a receipt lands; the
// proxy transport adds `x-rpc-fresh: 1` to every request inside it so the
// server bypasses its cache for exactly those reads and nothing else.
//
// Module-level state on purpose: one tab, one signal — the transport has no
// React context to reach for, and the window is short enough that sharing it
// across concurrent writes is the desired behaviour.
const DEFAULT_FRESH_WINDOW_MS = 6_000;

let freshUntil = 0;

/** Bypass the proxy's response cache for the next `ms` milliseconds. */
export const markRpcFresh = (ms: number = DEFAULT_FRESH_WINDOW_MS): void => {
  // Never shorten a window another caller already opened.
  freshUntil = Math.max(freshUntil, Date.now() + ms);
};

export const isRpcFresh = (): boolean => Date.now() < freshUntil;
