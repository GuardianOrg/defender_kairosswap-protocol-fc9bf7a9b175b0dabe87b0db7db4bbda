import { NextRequest, NextResponse } from "next/server";
import { isAllowedOrigin } from "~~/utils/isAllowedOrigin";
import { createRateLimiter } from "~~/utils/rateLimiter";
import { TOKEN_TTL_S, generateRpcToken } from "~~/utils/rpcToken";
import { getClientIdentity } from "~~/utils/trustedClientIp";

// Minting is cheap but unmetered: without a cap this is the one API route a client can hit in a
// tight loop for free. A browser mints roughly one token per 4.5 minutes (see utils/rpcToken), so
// 30/min per trusted IP is generous for legitimate use while making a mint loop pointless.
const rateLimiter = createRateLimiter({ windowMs: 60_000, max: 30 });

export async function GET(request: NextRequest) {
  const origin = request.headers.get("origin");
  const referer = request.headers.get("referer");
  // Origin/Referer are a best-effort filter only — they are freely forgeable by
  // any non-browser client and MUST NOT be treated as authentication. The real
  // binding is the client-IP-bound token minted below.
  if (!isAllowedOrigin(origin, referer)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  // Bind the minted token to the true client IP so it cannot be used as a
  // transferable bearer credential for the paid backend RPC. If no trustworthy
  // address can be derived we refuse to mint rather than binding every caller
  // to one constant — that would hand out exactly the bearer token this guards
  // against. `/api/rpc` rejects the same case, so mint and proxy stay in sync.
  const clientIp = getClientIdentity(request.headers);
  if (!clientIp) {
    console.error("rpc-token: no trustworthy client address in x-forwarded-for; refusing to mint");
    return NextResponse.json({ error: "Client address unavailable" }, { status: 503 });
  }

  if (rateLimiter.check(clientIp)) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429, headers: { "Retry-After": "10" } });
  }

  const token = generateRpcToken(clientIp);
  if (!token) {
    return NextResponse.json({ error: "Not configured" }, { status: 503 });
  }
  // Never cache: the client computes the token's expiry from the moment it receives this response,
  // so a cached token would be handed out with its clock already running down.
  return NextResponse.json({ token, ttl: TOKEN_TTL_S }, { headers: { "Cache-Control": "no-store" } });
}
