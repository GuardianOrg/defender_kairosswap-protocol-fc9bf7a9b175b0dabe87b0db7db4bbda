import { NextRequest } from "next/server";
import { type ApiClient, type ApiPath, handleMcpHttpRequest } from "@kairosswap/mcp";
import { GET as buildExitGET } from "~~/app/api/public/build-exit/route";
import { GET as buildLoanGET } from "~~/app/api/public/build-loan/route";
import { GET as buildSettleGET } from "~~/app/api/public/build-settle/route";
import { GET as contractsGET } from "~~/app/api/public/contracts/route";
import { GET as loanOptionsGET } from "~~/app/api/public/loan-options/route";
import { GET as loanQuoteGET } from "~~/app/api/public/loan-quote/route";
import { GET as marketsGET } from "~~/app/api/public/markets/route";
import { GET as positionGET } from "~~/app/api/public/position/route";
import { GET as positionsGET } from "~~/app/api/public/positions/route";
import { GET as quoteGET } from "~~/app/api/public/quote/route";

/**
 * POST /api/mcp — the hosted KairosSwap MCP server (Streamable HTTP, stateless, JSON responses; GET and
 * DELETE get 405).
 * Add it to any MCP client as a remote server: https://kairosswap.com/api/mcp. Tools and guardrails live
 * in packages/mcp; this route only wires them to the public API.
 *
 * The tools call the /api/public handlers in-process with the caller's own headers rather than over HTTP,
 * so the per-IP rate limits and TRM screening key on the real caller, not on this server.
 */
export const dynamic = "force-dynamic";

const HANDLERS: Record<ApiPath, (request: NextRequest) => Promise<Response> | Response> = {
  markets: marketsGET,
  quote: quoteGET,
  contracts: contractsGET,
  positions: positionsGET,
  position: positionGET,
  "build-exit": buildExitGET,
  "build-settle": buildSettleGET,
  "loan-options": loanOptionsGET,
  "loan-quote": loanQuoteGET,
  "build-loan": buildLoanGET,
};

const inProcessApi =
  (request: NextRequest): ApiClient =>
  async (path, params) => {
    const url = new URL(`/api/public/${path}`, request.url);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    // Keep the caller's identity headers (client IP for the limits); drop the MCP POST's body headers,
    // which don't describe this GET.
    const headers = new Headers(request.headers);
    for (const h of ["content-length", "content-type", "transfer-encoding"]) headers.delete(h);
    const res = await HANDLERS[path](new NextRequest(url, { headers }));
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      // Handlers always answer JSON; a parse failure is reported by status alone.
    }
    return { status: res.status, body };
  };

export const POST = (request: NextRequest) => handleMcpHttpRequest(request, inProcessApi(request));

/** CORS preflight for browser-based MCP clients; the allow headers are set in next.config.ts. */
export const OPTIONS = () => new Response(null, { status: 204 });
