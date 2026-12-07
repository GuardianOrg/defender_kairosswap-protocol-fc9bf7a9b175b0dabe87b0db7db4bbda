import { isRpcFresh } from "./rpcFreshness";
import { getRpcToken } from "./rpcTokenManager";
import { wagmiConnectors } from "./wagmiConnectors";
import { Chain, RpcRequestError, Transport, createClient, custom, fallback, http } from "viem";
import { hardhat, mainnet } from "viem/chains";
import { createConfig } from "wagmi";
import scaffoldConfig, { ScaffoldConfig } from "~~/scaffold.config";
import { getPublicRpcUrl, getTargetNetworks } from "~~/utils/scaffold-eth";

const { targetNetworks } = scaffoldConfig;

// We always want to have mainnet enabled (ENS resolution, ETH price, etc). But only once.
// Typed as the union of the concrete scaffold chains (not `Chain`) so the config keeps its
// literal chain ids — wagmi's getPublicClient(wagmiConfig) return type drops `undefined`
// only while `chains[number]['id']` narrows below `number`.
type AppChain = (typeof targetNetworks)[number] | typeof mainnet;
const allChains: readonly AppChain[] = targetNetworks.some((network: Chain) => network.id === mainnet.id)
  ? targetNetworks
  : [...targetNetworks, mainnet];

// wagmi's default chain — what a bare usePublicClient() / useChainId() / useReadContract
// without `chainId` resolves to while no wallet is connected — is chains[0]
// (@wagmi/core createConfig#getInitialState). Lead with the first ENABLED network
// (getTargetNetworks()[0]: mainnet on prod) rather than scaffold.config's element 0 (base),
// so a fresh visitor of a mainnet-only deployment never fires reads at Base. Every other
// scaffold chain stays configured so switchChain / the "Wrong network" dropdown can still
// move a wallet off a disallowed chain. A chainId persisted in localStorage (`wagmi.store`)
// survives this ordering — AutoSwitchToAllowedChain re-pins it to the browse network.
const primaryChainId = getTargetNetworks()[0].id;
export const enabledChains = [
  allChains.find(chain => chain.id === primaryChainId) ?? allChains[0],
  ...allChains.filter(chain => chain.id !== primaryChainId),
] as const;

// ---------------------------------------------------------------------------
// Batching JSON-RPC transport for the /api/rpc/[chainId] proxy.
//
// viem's custom() transport issues one HTTP POST per JSON-RPC request, and the
// proxy's rate limiter counts POSTs — so a page mount that fires dozens of
// requests (getCode checks, blockNumber polls, multicall aggregates) burns the
// 200-per-10s budget fast, and anything the multicall layer can't merge makes
// it worse. The proxy route already accepts JSON-RPC batch arrays; this
// transport queues requests for a short window and ships them as one array
// POST, matching responses back to callers by id. eth_call coalescing into
// Multicall3 still happens first (client `batch.multicall`); this layer merges
// whatever is left into a handful of HTTP requests.
// ---------------------------------------------------------------------------
const BATCH_WAIT_MS = 16; // one frame — negligible next to RPC round-trip latency
const BATCH_MAX = 50; // stay well under upstream JSON-RPC batch caps (typically 100)
// The AWS WAF in front of Amplify blocks oversized request bodies (8KB managed
// rule site-wide; /api/rpc/* is exempted up to 16KB). Keep every POST under
// the stricter limit so the app works even if the Amplify-managed web ACL is
// ever recreated with defaults. MULTICALL_BATCH_SIZE bounds the calldata of a
// single Multicall3 aggregate (~6× wire amplification for small calls keeps
// the JSON body near 6KB); BATCH_MAX_BYTES bounds the serialized batch array.
const BATCH_MAX_BYTES = 7_000;
const MULTICALL_BATCH_SIZE = 512;

type PendingRpcRequest = {
  method: string;
  params: unknown;
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
};

// Diagnostic for the fallback path. viem's fallback() moves a request to the next
// transport on ANY error the proxy transport raises except a revert, and nothing
// on that path was observable: the proxy route only logs its own 403s, an upstream
// 429/5xx is passed through as-is, the 20s abort and the token-manager backoff
// never reach a server, and a non-revert JSON-RPC error is just rejected. So a
// "why are we on the public RPC?" question could not be answered from any log.
// console.error (not warn) because production builds strip everything but error.
//
// Throttled: an outage makes EVERY chunk fail, and one console.error per chunk
// (dozens per second on a busy page) is itself a burden on a tab that is already
// struggling. Let the first few through so the initial cause is visible, then at
// most one line per minute carrying the count of what was suppressed.
const createThrottledLogger = (burst: number, quietMs: number) => {
  let seen = 0;
  let suppressed = 0;
  let lastAt = 0;
  return (format: (suppressedCount: number) => string) => {
    seen += 1;
    const now = Date.now();
    if (seen > burst && now - lastAt < quietMs) {
      suppressed += 1;
      return;
    }
    lastAt = now;
    console.error(format(suppressed));
    suppressed = 0;
  };
};
const logFallback = createThrottledLogger(3, 60_000);
const reportFallback = (chainId: number, chunk: PendingRpcRequest[], reason: string) => {
  const methods = Array.from(new Set(chunk.map(p => p.method))).join(",");
  logFallback(
    suppressed =>
      `[rpc-proxy] chain ${chainId}: ${reason}; ${chunk.length} request(s) [${methods}] fall back to the public RPC` +
      (suppressed > 0 ? ` (${suppressed} earlier report(s) suppressed)` : ""),
  );
};
// Mirrors viem's fallback.shouldThrow: only a revert stays on the proxy transport.
const isRevert = (message: string | undefined) => /execution reverted/.test(message ?? "");

// A 429/503/504 from the proxy is transient by definition, and the route tells us
// how long to hold off via Retry-After. Honouring it with ONE in-place retry keeps
// the chunk on the proxy instead of instantly shifting a tab's whole read load onto
// the public RPC fallback (which is exactly what the fallback tier's budget is
// there to prevent). The default covers a missing/unparseable header; the cap keeps
// a misbehaving upstream from parking a read for longer than a user would wait.
const RETRY_AFTER_STATUSES = new Set([429, 503, 504]);
const RETRY_AFTER_DEFAULT_S = 2;
const RETRY_AFTER_MAX_S = 5;
const retryAfterMs = (header: string | null) => {
  const seconds = header === null || header.trim() === "" ? NaN : Number(header);
  const clamped = Number.isFinite(seconds) && seconds >= 0 ? seconds : RETRY_AFTER_DEFAULT_S;
  return Math.min(clamped, RETRY_AFTER_MAX_S) * 1000;
};
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function createProxyBatchTransport(chainId: number) {
  let queue: PendingRpcRequest[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | undefined;

  const sendChunk = async (chunk: PendingRpcRequest[]) => {
    try {
      const token = await getRpcToken();
      const body = chunk.map((p, i) => ({ jsonrpc: "2.0", id: i, method: p.method, params: p.params }));
      const post = () =>
        fetch(`/api/rpc/${chainId}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-rpc-token": token,
            // Inside the post-settle window the proxy must not serve its short response
            // cache — the whole point of that refetch is to see the state the tx changed.
            ...(isRpcFresh() ? { "x-rpc-fresh": "1" } : {}),
          },
          // Single requests go up as a bare object to keep the wire format
          // identical to the pre-batching transport for the common case.
          body: JSON.stringify(body.length === 1 ? body[0] : body),
          // Without a timeout a stalled connection hangs the request forever —
          // react-query then sits in `pending` and the UI shows an endless
          // loading state until a hard refresh. Abort instead so fallback()
          // moves on to the public RPC.
          signal: AbortSignal.timeout(20_000),
        });
      let res = await post();
      let retriedAfterMs: number | undefined;
      if (RETRY_AFTER_STATUSES.has(res.status)) {
        retriedAfterMs = retryAfterMs(res.headers.get("Retry-After"));
        // Release the connection; the body of a throttle response is not worth reading.
        void res.body?.cancel().catch(() => undefined);
        await sleep(retriedAfterMs);
        res = await post();
      }
      if (!res.ok) {
        // Upstream status is passed through by the route, so a QuickNode 429/5xx lands
        // here with its body — keep a slice of it, it names the actual limit hit.
        const body = (await res.text().catch(() => "")).slice(0, 200);
        const retried = retriedAfterMs === undefined ? "" : ` after one retry (waited ${retriedAfterMs}ms)`;
        throw new Error(`RPC proxy error: HTTP ${res.status}${retried}${body ? ` ${body}` : ""}`);
      }
      const json = await res.json();
      const responses: { id: number; result?: unknown; error?: { code?: number; message?: string; data?: unknown } }[] =
        Array.isArray(json) ? json : [json];
      const byId = new Map(responses.map(r => [r.id, r]));
      const fallingBack = chunk.filter((_, i) => {
        const r = byId.get(i);
        return !r || (r.error && !isRevert(r.error.message));
      });
      if (fallingBack.length > 0) {
        const first = byId.get(chunk.indexOf(fallingBack[0]));
        reportFallback(
          chainId,
          fallingBack,
          first?.error
            ? `JSON-RPC error ${first.error.code ?? "?"}: ${first.error.message ?? ""}`
            : "missing response for batched request",
        );
      }
      chunk.forEach((p, i) => {
        const r = byId.get(i);
        if (!r) p.reject(new Error("RPC proxy error: missing response for batched request"));
        else if (r.error)
          // Reject with viem's RpcRequestError (what the http() transport throws), preserving
          // the JSON-RPC error's `code` and `data`. A bare Error(message) here strips the
          // ABI-encoded revert payload, so viem can never build ContractFunctionRevertedError
          // and every contract revert — E510/E513 slippage, E503 dust, Error(string) reasons —
          // surfaces as an undecodable "execution reverted" (and the friendlyError E-code map
          // plus extractErrorCode-based UI branches all go blind).
          p.reject(
            new RpcRequestError({
              body: { method: p.method, params: p.params },
              error: { code: r.error.code ?? -32603, message: r.error.message ?? "RPC error", data: r.error.data },
              url: `/api/rpc/${chainId}`,
            }),
          );
        else p.resolve(r.result);
      });
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      // Token failure / backoff, the 20s abort (AbortError / TimeoutError), a network
      // failure, or the non-2xx above — every one of these sends the chunk to the fallback.
      reportFallback(chainId, chunk, `${e.name}: ${e.message}`);
      // Reject individually so viem's fallback() retries each request on the
      // public RPC on its own, exactly as it did pre-batching.
      chunk.forEach(p => p.reject(e));
    }
  };

  // Serialized size of one request on the wire; hex payloads are ASCII, so
  // string length equals byte length.
  const requestSize = (p: PendingRpcRequest) =>
    JSON.stringify({ jsonrpc: "2.0", id: 0, method: p.method, params: p.params }).length;

  const flush = () => {
    flushTimer = undefined;
    const pending = queue;
    queue = [];
    // Chunk by both request count and serialized bytes — 50 tiny requests fit
    // in one POST, but two ~6KB multicall aggregates must not share one. A
    // single request over BATCH_MAX_BYTES can't be split; it ships alone.
    let chunk: PendingRpcRequest[] = [];
    let chunkBytes = 2; // enclosing "[]"
    for (const p of pending) {
      const size = requestSize(p) + 1; // +1 for the separating comma
      if (chunk.length > 0 && (chunk.length >= BATCH_MAX || chunkBytes + size > BATCH_MAX_BYTES)) {
        void sendChunk(chunk);
        chunk = [];
        chunkBytes = 2;
      }
      chunk.push(p);
      chunkBytes += size;
    }
    if (chunk.length > 0) void sendChunk(chunk);
  };

  return custom({
    async request({ method, params }) {
      return new Promise((resolve, reject) => {
        queue.push({ method, params, resolve, reject });
        if (queue.length >= BATCH_MAX) {
          if (flushTimer) clearTimeout(flushTimer);
          flush();
        } else if (!flushTimer) {
          flushTimer = setTimeout(flush, BATCH_WAIT_MS);
        }
      });
    },
  });
}

// ---------------------------------------------------------------------------
// Request budget for the last-resort fallback tier.
//
// The fallback is an unmetered http() straight to a keyless public RPC. When the
// proxy degrades, fallback() moves 100% of a tab's read traffic there at once — and
// a page that polls every block keeps it there — so a proxy incident turns into a
// storm against a rate-limited public endpoint and, once that throttles too, a storm
// of failing requests. Cap the tier per tab at a rate that keeps a degraded session
// usable (a few reads a second) but not one that gets the site's users IP-banned.
// Requests over budget reject immediately: react-query's retry/backoff then spaces
// them out, which is the behaviour we want while upstream recovers.
// ---------------------------------------------------------------------------
const FALLBACK_BUDGET_REQUESTS = 60;
const FALLBACK_BUDGET_WINDOW_MS = 30_000;

const withRequestBudget = (inner: Transport, label: string): Transport => {
  const sent: number[] = []; // timestamps of forwarded requests inside the window
  const logExhausted = createThrottledLogger(1, 60_000);
  return config => {
    const transport = inner(config);
    const request: typeof transport.request = async (args, options) => {
      const now = Date.now();
      while (sent.length > 0 && now - sent[0] >= FALLBACK_BUDGET_WINDOW_MS) sent.shift();
      if (sent.length >= FALLBACK_BUDGET_REQUESTS) {
        logExhausted(
          suppressed =>
            `[rpc-fallback] ${label}: budget of ${FALLBACK_BUDGET_REQUESTS} requests per ${FALLBACK_BUDGET_WINDOW_MS / 1000}s exhausted; rejecting ${String(args.method)}` +
            (suppressed > 0 ? ` (${suppressed} more rejected since last report)` : ""),
        );
        throw new Error("RPC fallback budget exhausted");
      }
      sent.push(now);
      return transport.request(args, options);
    };
    return { ...transport, request };
  };
};

export const wagmiConfig = createConfig({
  chains: enabledChains,
  connectors: wagmiConnectors,
  ssr: true,
  client({ chain }) {
    let rpcFallbacks: Transport[] = [http()];

    const isProxied = (scaffoldConfig.rpcProxyChains as readonly number[] | undefined)?.includes(chain.id);
    const rpcOverrideUrl = (scaffoldConfig.rpcOverrides as ScaffoldConfig["rpcOverrides"])?.[chain.id];
    const publicRpcUrl = getPublicRpcUrl(chain.id);

    // Last-resort fallback when the primary transport fails. Prefer a keyless,
    // CORS-enabled public endpoint (utils/scaffold-eth/networks.ts:PUBLIC_RPC_URLS)
    // over a bare http(), whose viem chain defaults are browser-hostile: mainnet
    // resolves to eth.merkle.io (no Access-Control-Allow-Origin → CORS-blocked
    // from the browser) and Base to mainnet.base.org (public, aggressively
    // rate-limited → 429). When the proxy 403s, retrying into those defaults
    // spins a failing poll loop that pins CPU/memory. No keyed URL goes here:
    // it would ship in the client bundle (the paid upstreams stay server-side
    // behind the proxy). Budgeted per tab (see withRequestBudget) so a proxy
    // incident cannot turn into unbounded traffic on the public endpoint.
    const publicFallback = withRequestBudget(publicRpcUrl ? http(publicRpcUrl) : http(), `chain ${chain.id}`);

    if (isProxied) {
      // Route through our server-side proxy with HMAC token auth, batching
      // concurrent JSON-RPC requests into single POSTs (see above).
      // Proxy first, then the public fallback. retryCount: 0 so a proxy
      // failure falls through immediately instead of retrying the token fetch.
      rpcFallbacks = [createProxyBatchTransport(chain.id), publicFallback];
    } else if (rpcOverrideUrl) {
      rpcFallbacks = [http(rpcOverrideUrl), publicFallback];
    } else if (publicRpcUrl) {
      rpcFallbacks = [http(publicRpcUrl), http()];
    }

    return createClient({
      chain,
      transport: fallback(rpcFallbacks, { retryCount: 0 }),
      ...(chain.id !== (hardhat as Chain).id
        ? {
            pollingInterval: scaffoldConfig.pollingInterval,
            // Coalesce concurrent eth_call reads into a single Multicall3
            // request, so a block-watch refetch burst becomes one or two POSTs
            // to the RPC proxy instead of one per contract read. Skipped on
            // hardhat, which has no Multicall3 deployed. The 16ms window (vs
            // the default 0 = per-tick) lets a page-mount burst that fires
            // across several ticks merge into the same aggregate call.
            // batchSize (sub-call calldata bytes) is lowered from the 1024
            // default so an aggregate's JSON body stays under the WAF's
            // body-size limits (see BATCH_MAX_BYTES above) — at 1024 a burst
            // of small reads produced ~12KB bodies that CloudFront blocked.
            batch: { multicall: { wait: 16, batchSize: MULTICALL_BATCH_SIZE } },
          }
        : {}),
    });
  },
});
