/**
 * Streamable HTTP for the hosted server (packages/nextjs app/api/mcp). Stateless with JSON responses:
 * each request gets a fresh server and transport, which suits serverless hosts with no session affinity.
 * Lives here, not in the Next route, so the app never depends on the MCP SDK (or its zod) directly.
 */
import type { ApiClient } from "./api";
import { createKairosServer } from "./server";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

export const handleMcpHttpRequest = async (request: Request, api: ApiClient): Promise<Response> => {
  // Stateless + JSON: there is no server-initiated stream to GET and no session to DELETE. The spec
  // allows 405 for both; answering it also keeps a serverless function from holding an idle stream open.
  if (request.method !== "POST") {
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: use POST." }, id: null }),
      { status: 405, headers: { Allow: "POST", "Content-Type": "application/json" } },
    );
  }
  const server = createKairosServer(api);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    // Responses are JSON (not streamed), so the exchange is complete once handleRequest resolves.
    await server.close();
  }
};
