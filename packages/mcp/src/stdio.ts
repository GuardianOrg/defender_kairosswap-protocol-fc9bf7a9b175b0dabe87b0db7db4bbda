/**
 * `kairos-mcp`: the KairosSwap MCP server over stdio, for desktop clients and self-hosting.
 *
 *   KAIROS_API_URL  API origin (default https://kairosswap.com). Point it at a preview deploy or
 *                   http://localhost:3000 to test against a local app.
 *
 * Logs go to stderr: stdout carries the MCP protocol.
 */
import { DEFAULT_API_URL, httpApiClient } from "./api";
import { createKairosServer } from "./server";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const main = async () => {
  const apiUrl = process.env.KAIROS_API_URL || DEFAULT_API_URL;
  const server = createKairosServer(httpApiClient(apiUrl));
  await server.connect(new StdioServerTransport());
  console.error(`kairos-mcp connected (API: ${apiUrl})`);
};

main().catch(err => {
  console.error("kairos-mcp failed to start:", err);
  process.exit(1);
});
