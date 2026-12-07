import { NextRequest, NextResponse } from "next/server";
import { isAddress } from "viem";
import { isAllowedOrigin } from "~~/utils/isAllowedOrigin";
import { createRateLimiter } from "~~/utils/rateLimiter";
import { screenAddress } from "~~/utils/trmScreening";
import { getTrustedClientIp } from "~~/utils/trustedClientIp";

// ---------------------------------------------------------------------------
// Per-principal rate limiter.
//
// The Origin/Referer check is cheap defense-in-depth but is forgeable by any non-browser client, so
// on its own it does not stop an attacker from draining our paid TRM quota or using this endpoint as
// a free compliance/sanctions oracle for arbitrary addresses. We add a hard per-IP request cap keyed
// on a TRUSTED client-IP position (see getTrustedClientIp) rather than the spoofable leftmost XFF —
// otherwise an attacker forges a fresh identity per request and the limit is meaningless.
//
// In-memory / per-instance by design, mirroring app/api/rpc/[chainId]/route.ts. On Amplify each warm
// Lambda keeps its own Map, so the effective ceiling scales with instance count; that is acceptable
// for a defensive throttle whose goal is to bound abuse, not to meter exactly. Requests whose trusted
// IP cannot be resolved share a single "unknown" bucket (fail-safe: over-restrict, never open).
// ---------------------------------------------------------------------------
const rateLimiter = createRateLimiter({ windowMs: 60_000, max: 20 });

/**
 * API Route: /api/compliance
 *
 * Securely proxies wallet address screening requests to TRM Labs API
 * This keeps the TRM API key secure on the server side
 */
export async function POST(request: NextRequest) {
  const origin = request.headers.get("origin");
  const referer = request.headers.get("referer");
  if (!isAllowedOrigin(origin, referer)) {
    console.error("Invalid origin attempt:", origin);
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  // Hard per-principal throttle. Origin alone is forgeable, so this is what actually bounds quota
  // burn and prevents the endpoint being used as an open sanctions/compliance oracle.
  const clientIp = getTrustedClientIp(request.headers) ?? "unknown";
  if (rateLimiter.check(clientIp)) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  }

  let address: unknown;
  try {
    ({ address } = await request.json());
  } catch {
    return NextResponse.json({ error: "Screening service unavailable", compliant: false }, { status: 503 });
  }

  // Validate address is provided
  if (!address || typeof address !== "string" || !isAddress(address)) {
    return NextResponse.json({ error: "Address is required" }, { status: 400 });
  }

  const result = await screenAddress(address);
  if (result.status === "unavailable") {
    return NextResponse.json({ error: result.error, compliant: false }, { status: 503 });
  }
  if (result.status === "blocked") {
    // Reason stays server-side (logged by screenAddress); the client only learns it is blocked.
    return NextResponse.json({ compliant: false }, { status: 403 });
  }
  return NextResponse.json({ compliant: true }, { status: 200 });
}
