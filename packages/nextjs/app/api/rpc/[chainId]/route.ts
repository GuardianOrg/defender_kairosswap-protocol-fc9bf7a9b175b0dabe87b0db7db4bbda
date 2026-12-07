import { NextRequest, NextResponse } from "next/server";
import { createRateLimiter } from "~~/utils/rateLimiter";
import { rpcResponseCache } from "~~/utils/rpcResponseCache";
import { verifyRpcToken } from "~~/utils/rpcToken";
import { getClientIdentity } from "~~/utils/trustedClientIp";

// Server-only: read RPC URLs at request time (Amplify injects env vars lazily)
function getRpcEndpoint(chainId: string): string | undefined {
  const endpoints: Record<string, string | undefined> = {
    "1": process.env.RPC_URL_MAINNET,
    "8453": process.env.RPC_URL_BASE,
    "11155111": process.env.RPC_URL_SEPOLIA,
  };
  return endpoints[chainId];
}

const ALLOWED_METHODS = new Set([
  "eth_blockNumber",
  "eth_call",
  "eth_chainId",
  "eth_estimateGas",
  "eth_feeHistory",
  "eth_gasPrice",
  "eth_getBalance",
  "eth_getBlockByHash",
  "eth_getBlockByNumber",
  "eth_getCode",
  "eth_getLogs",
  "eth_getStorageAt",
  "eth_getTransactionByHash",
  "eth_getTransactionCount",
  "eth_getTransactionReceipt",
  "eth_maxPriorityFeePerGas",
  "net_version",
]);

// The client transport chunks at 7KB (services/web3/wagmiConfig.tsx) and the Amplify WAF caps
// /api/rpc bodies at 16KB, so 32KB is pure headroom: anything larger is not our client, and
// refusing it before `request.json()` keeps a hostile body from being buffered and parsed at all.
const MAX_BODY_BYTES = 32_768;

// A slow upstream would otherwise hold this SSR compute open long after the browser's 20s abort
// (services/web3/wagmiConfig.tsx) has already sent the caller to the public RPC fallback — burning
// Lambda time for a response nobody is waiting on. 8s leaves the client room to fall back.
const UPSTREAM_TIMEOUT_MS = 8_000;

// eth_getLogs is the one allow-listed method whose cost is caller-controlled: without limits a
// single authenticated batch could request 100 address-less full-archive scans. Rules:
//   - `blockHash` filters are always fine (one block).
//   - `fromBlock` must be a hex block number; "earliest"/"pending"/"safe"/"finalized" are refused
//     rather than resolved because resolving them costs an upstream call.
//   - A hex `toBlock` bounds the range to MAX_GET_LOGS_RANGE blocks.
//   - An open-ended `toBlock` ("latest" or omitted) is allowed only when the filter names an
//     `address`: app/nft/page.tsx reads the wrapper's Transfer history from its deploy block that
//     way on Base, and a per-contract scan is the cheap kind — the provider indexes logs by
//     address. Address-less open-ended scans are the expensive kind and are refused.
const MAX_GET_LOGS_RANGE = 10_000n;
const HEX_QUANTITY = /^0x[0-9a-f]+$/i;

function getLogsRejectReason(params: unknown): string | null {
  const filter = Array.isArray(params) ? params[0] : undefined;
  if (typeof filter !== "object" || filter === null) return "eth_getLogs: filter must be an object";
  if ("blockHash" in filter) return null;
  const { fromBlock, toBlock, address } = filter as { fromBlock?: unknown; toBlock?: unknown; address?: unknown };
  if (typeof fromBlock !== "string" || !HEX_QUANTITY.test(fromBlock)) {
    return "eth_getLogs: fromBlock must be a hex block number";
  }
  if (toBlock === undefined || toBlock === "latest") {
    return address ? null : "eth_getLogs: open-ended range requires an address filter";
  }
  if (typeof toBlock !== "string" || !HEX_QUANTITY.test(toBlock)) {
    return 'eth_getLogs: toBlock must be a hex block number or "latest"';
  }
  if (BigInt(toBlock) - BigInt(fromBlock) > MAX_GET_LOGS_RANGE) {
    return `eth_getLogs: range exceeds ${MAX_GET_LOGS_RANGE} blocks`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Rate limiter — defense-in-depth, not the primary gate.
// Keyed on the trusted client IP: the leftmost x-forwarded-for entries are
// supplied by the client and are spoofable, so keying on them would let an
// attacker rotate the header to escape the cap. See utils/trustedClientIp.
// ---------------------------------------------------------------------------
const rateLimiter = createRateLimiter({ windowMs: 10_000, max: 200 });

// ---------------------------------------------------------------------------
// Rejection — 403, never 401.
// This route authenticates with its own token, not HTTP auth, so a rejection must
// not look like an HTTP auth failure. A 401 without WWW-Authenticate is invalid per
// RFC 9110 §15.5.2, and Chrome treats one on a request it sent cached Basic
// credentials with as those credentials being rejected: it evicts them, and the
// next navigation on an Amplify password-protected branch gets the CloudFront
// challenge again. That is the "endless password prompt" on dev/testnet.
//
// Rejections also log the raw x-forwarded-for and the identity derived from it
// (throttled) so a mint/verify mismatch can be diagnosed from CloudWatch instead
// of guessed at — the derivation in utils/trustedClientIp depends on what the
// hosting layer appends, which is not observable any other way.
// ---------------------------------------------------------------------------
const REJECT_LOG_INTERVAL_MS = 60_000;
let lastRejectLogAt = 0;

function reject(request: NextRequest, reason: string, ip: string | null): NextResponse {
  const now = Date.now();
  if (now - lastRejectLogAt > REJECT_LOG_INTERVAL_MS) {
    lastRejectLogAt = now;
    console.warn(
      `rpc: rejected (${reason}); method=${request.method} xff=${JSON.stringify(request.headers.get("x-forwarded-for"))} ` +
        `derived=${ip ?? "null"} viewer=${JSON.stringify(request.headers.get("cloudfront-viewer-address"))}`,
    );
  }
  return new NextResponse("Forbidden", { status: 403 });
}

type JsonRpcRequest = { id?: unknown; method: string; params?: unknown };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

// ---------------------------------------------------------------------------
// Route handler
// ---------------------------------------------------------------------------
export async function POST(request: NextRequest, { params }: { params: Promise<{ chainId: string }> }) {
  // Derive the true client IP. Used both to validate the token binding and to
  // key the rate limiter. Derived identically to /api/rpc-token — if no
  // trustworthy address is available we reject, mirroring the mint route's
  // refusal, rather than collapsing every caller onto one shared identity.
  const ip = getClientIdentity(request.headers);
  if (!ip) {
    return reject(request, "no trustworthy client address", ip);
  }

  // 1. Verify HMAC token — primary auth gate. The token is bound to the client
  // IP at mint time, so a leaked/shared token is rejected from any other IP.
  const token = request.headers.get("x-rpc-token");
  if (!token || !verifyRpcToken(token, ip)) {
    return reject(request, token ? "token does not verify for derived client address" : "missing token", ip);
  }

  // 2. Rate limit by IP
  if (rateLimiter.check(ip)) {
    return new NextResponse("Rate limited", { status: 429 });
  }

  // 3. Resolve upstream
  const { chainId } = await params;
  const rpcUrl = getRpcEndpoint(chainId);
  if (!rpcUrl) {
    return new NextResponse("Unsupported chain", { status: 400 });
  }

  // 4. Parse and validate methods
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    return new NextResponse("Payload too large", { status: 413 });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new NextResponse("Invalid JSON", { status: 400 });
  }

  const rawRequests = Array.isArray(body) ? body : [body];
  // Cap batch size so JSON-RPC batching can't amplify a single rate-limited
  // POST into an unbounded number of upstream calls. The client transport
  // chunks at 50 (see services/web3/wagmiConfig.tsx), so 100 leaves headroom.
  if (rawRequests.length === 0 || rawRequests.length > 100) {
    return new NextResponse("Invalid batch size", { status: 400 });
  }
  const requests: JsonRpcRequest[] = [];
  for (const req of rawRequests) {
    const method = isObject(req) && typeof req.method === "string" ? req.method : null;
    if (!method || !ALLOWED_METHODS.has(method)) {
      // Log the offending method (throttled like the auth rejections) so an
      // allowlist gap is diagnosable from CloudWatch — a silent 403 here is
      // indistinguishable client-side from a token/IP rejection.
      return reject(request, `method not allowed: ${method ?? "<missing>"}`, ip);
    }
    if (method === "eth_getLogs") {
      const reason = getLogsRejectReason(req.params);
      if (reason) return reject(request, reason, ip);
    }
    requests.push(req as JsonRpcRequest);
  }

  // 5. Serve what we can from the per-instance cache (see utils/rpcResponseCache for what is
  // cacheable and why). `x-rpc-fresh: 1` skips reads — but not writes — so a post-transaction
  // refetch can never observe a pre-transaction value.
  const fresh = request.headers.get("x-rpc-fresh") === "1";
  const responses: unknown[] = new Array(requests.length);
  const misses: { index: number; req: JsonRpcRequest }[] = [];
  requests.forEach((req, index) => {
    const hit = fresh ? undefined : rpcResponseCache.get(chainId, req.method, req.params);
    if (hit) responses[index] = { jsonrpc: "2.0", id: req.id, result: hit.result };
    else misses.push({ index, req });
  });

  // 6. Forward only the misses upstream. Always as a batch (every provider we use accepts one),
  // which keeps the id-matching below to a single code path; the caller still gets back the shape
  // it sent (bare object or array). Upstream ids are rewritten to the miss's position: JSON-RPC
  // does not forbid a caller reusing an id within a batch, and matching on caller ids would let
  // two requests share one response (and cache it under the wrong params). The caller's own id
  // is restored on the way back.
  if (misses.length > 0) {
    let rpcResponse: Response;
    try {
      rpcResponse = await fetch(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(misses.map((m, j) => ({ ...m.req, id: j }))),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch (err) {
      // Both names occur: TimeoutError from AbortSignal.timeout, AbortError on older runtimes.
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      return timedOut
        ? new NextResponse("Upstream timeout", { status: 504, headers: { "Retry-After": "2" } })
        : new NextResponse("Upstream unavailable", { status: 502 });
    }

    if (!rpcResponse.ok) {
      // Pass the upstream status through. On 429/503 also forward (or supply) a Retry-After so
      // the client can back off instead of hammering the fallback.
      const headers: Record<string, string> = {
        "Content-Type": rpcResponse.headers.get("Content-Type") || "application/json",
      };
      if (rpcResponse.status === 429 || rpcResponse.status === 503) {
        headers["Retry-After"] = rpcResponse.headers.get("Retry-After") ?? "2";
      }
      // The body may still be JSON-RPC (some providers return errors with a 4xx/5xx). Its ids
      // are the positional ones we sent, so map them back to the caller's ids and shape before
      // returning; anything that is not JSON-RPC is passed through verbatim.
      const text = await rpcResponse.text().catch(() => "");
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return new NextResponse(text, { status: rpcResponse.status, headers });
      }
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const remapped = list.map(r => {
        if (!isObject(r) || typeof r.id !== "number") return r;
        const miss = misses[r.id];
        return miss ? { ...r, id: miss.req.id } : r;
      });
      return NextResponse.json(Array.isArray(body) ? remapped : remapped[0], {
        status: rpcResponse.status,
        headers,
      });
    }

    let upstream: unknown;
    try {
      upstream = await rpcResponse.json();
    } catch {
      return new NextResponse("Upstream returned invalid JSON", { status: 502 });
    }
    const upstreamList: unknown[] = Array.isArray(upstream) ? upstream : [upstream];

    // JSON-RPC lets a server reorder batch responses, so match on the positional id we sent;
    // fall back to array position for a server that does not echo ids. Each upstream response
    // is consumed at most once.
    const byPosition = new Map<number, Record<string, unknown>>();
    for (const r of upstreamList) {
      if (isObject(r) && typeof r.id === "number" && Number.isInteger(r.id) && !byPosition.has(r.id)) {
        byPosition.set(r.id, r);
      }
    }
    misses.forEach(({ index, req }, j) => {
      const positional = upstreamList[j];
      const r = byPosition.get(j) ?? (byPosition.size === 0 && isObject(positional) ? positional : undefined);
      if (!r) {
        responses[index] = {
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32603, message: "Missing upstream response" },
        };
        return;
      }
      rpcResponseCache.set(chainId, req.method, req.params, r);
      responses[index] = { ...r, id: req.id };
    });
  }

  return NextResponse.json(Array.isArray(body) ? responses : responses[0]);
}
