/**
 * Run: pnpm --filter @kairosswap/mcp test
 *
 * The hosted transport as a remote client sees it: raw JSON-RPC over HTTP, stateless, JSON responses.
 */
import type { ApiClient } from "../src/api";
import { handleMcpHttpRequest } from "../src/http";
import assert from "node:assert/strict";
import { test } from "node:test";

const api: ApiClient = async () => ({
  status: 200,
  body: { chainId: 1, blockNumber: "7", referenceNotionalTokens: "1000", markets: [] },
});

const post = (body: unknown) =>
  handleMcpHttpRequest(
    new Request("https://kairosswap.com/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify(body),
    }),
    api,
  );

test("initialize returns server info and instructions as JSON", async () => {
  const res = await post({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  const body = await res.json();
  assert.equal(body.result.serverInfo.name, "kairosswap");
  assert.match(body.result.instructions, /llms\.txt/);
  assert.equal(res.headers.get("mcp-session-id"), null, "stateless: no session id");
});

test("tools/call works without a prior initialize on the same instance (stateless)", async () => {
  const res = await post({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "list_markets", arguments: {} },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(JSON.parse(body.result.content[0].text).blockNumber, "7");
});

test("notifications are accepted with 202 and no body", async () => {
  const res = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(res.status, 202);
});

test("GET and DELETE are 405 (no stream, no session)", async () => {
  for (const method of ["GET", "DELETE"]) {
    const res = await handleMcpHttpRequest(new Request("https://kairosswap.com/api/mcp", { method }), api);
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get("allow"), "POST");
  }
});
