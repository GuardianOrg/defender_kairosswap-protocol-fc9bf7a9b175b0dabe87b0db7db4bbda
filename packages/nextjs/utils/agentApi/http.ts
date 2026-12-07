/**
 * Shared request plumbing for the public agent API routes: chain-id parsing, a per-IP throttle and
 * JSON error bodies. CORS for /api/public/* is set in next.config.ts.
 */
import { NextRequest, NextResponse } from "next/server";
import { type AgentChainId, DEFAULT_CHAIN_ID, isAgentChainId } from "./reads";
import { createRateLimiter } from "~~/utils/rateLimiter";
import { getTrustedClientIp } from "~~/utils/trustedClientIp";

/** Every agent request costs upstream RPC calls, so the routes share one per-IP budget. */
const limiter = createRateLimiter({ windowMs: 60_000, max: 60 });

/**
 * Tighter budget for requests that name an `account`: each can cost a paid TRM screening call, and a
 * 403-vs-200 answer must not become a free sanctions oracle. Cached verdicts still count against it.
 */
const screeningLimiter = createRateLimiter({ windowMs: 60_000, max: 10 });

export const apiError = (
  status: number,
  code: string,
  message: string,
  headers?: Record<string, string>,
  extra?: Record<string, unknown>,
) => NextResponse.json({ error: { code, message, ...extra } }, { status, headers });

/** Returns a 429 response when the caller is over budget, else null. Unresolvable IPs share one bucket. */
export const throttle = (request: NextRequest): NextResponse | null =>
  limiter.check(getTrustedClientIp(request.headers) ?? "unknown")
    ? apiError(429, "RATE_LIMITED", "Too many requests: 60 per minute per IP.", { "Retry-After": "60" })
    : null;

/** `?chainId=` (default 1, Ethereum mainnet). Returns an error response for an unsupported chain. */
export const parseChainId = (request: NextRequest): AgentChainId | NextResponse => {
  const raw = request.nextUrl.searchParams.get("chainId");
  if (raw === null) return DEFAULT_CHAIN_ID;
  const n = Number(raw);
  return isAgentChainId(n) ? n : apiError(400, "UNSUPPORTED_CHAIN", "chainId must be 1, 8453 or 11155111.");
};

/** BigInt-safe JSON with a short shared cache. */
export const ok = (body: unknown, maxAgeSeconds: number) =>
  NextResponse.json(body, {
    headers: { "Cache-Control": `public, max-age=${maxAgeSeconds}, s-maxage=${maxAgeSeconds}` },
  });

/** Returns a 429 response when the caller is over the screened-request budget, else null. */
export const throttleScreening = (request: NextRequest): NextResponse | null =>
  screeningLimiter.check(getTrustedClientIp(request.headers) ?? "unknown")
    ? apiError(429, "RATE_LIMITED", "Too many requests with `account`: 10 per minute per IP.", { "Retry-After": "60" })
    : null;
