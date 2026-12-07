/**
 * Standalone regression guard for the RPC proxy's response micro-cache. No test framework is
 * configured in this package, so this runs directly via tsx: `pnpm test:rpc-cache` (from
 * packages/nextjs) or `pnpm --filter @se-2/nextjs test:rpc-cache`. Exits non-zero on any mismatch
 * so it's CI-usable.
 *
 * The correctness-relevant property under test is what must NEVER be served stale: anything that
 * is not a latest-block read, any pinned eth_call, and any upstream error. The rest is TTL and
 * memory-bound behaviour.
 */
import { cacheTtlMs, createRpcResponseCache } from "./rpcResponseCache";

let failures = 0;
const eq = (label: string, got: unknown, want: unknown) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  const ok = g === w;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}  got=${g} want=${w}`);
};

// Injectable clock so TTL behaviour is deterministic.
let clock = 1_000_000;
const now = () => clock;
const make = (maxEntries?: number) => createRpcResponseCache({ maxEntries, now });

console.log("--- cacheTtlMs: what is cacheable ---");
eq("eth_blockNumber", cacheTtlMs("eth_blockNumber", []), 2_000);
eq("eth_chainId", cacheTtlMs("eth_chainId", []), 2_000);
eq("net_version", cacheTtlMs("net_version", []), 2_000);
eq("eth_gasPrice", cacheTtlMs("eth_gasPrice", []), 2_000);
eq("eth_maxPriorityFeePerGas", cacheTtlMs("eth_maxPriorityFeePerGas", []), 2_000);
eq("eth_feeHistory", cacheTtlMs("eth_feeHistory", ["0x4", "latest", []]), 2_000);
eq("eth_call latest", cacheTtlMs("eth_call", [{ to: "0x1", data: "0x" }, "latest"]), 2_000);
eq("eth_call block param absent", cacheTtlMs("eth_call", [{ to: "0x1", data: "0x" }]), 2_000);
eq("eth_call pinned block number", cacheTtlMs("eth_call", [{ to: "0x1", data: "0x" }, "0x10"]), null);
eq("eth_call pending", cacheTtlMs("eth_call", [{ to: "0x1", data: "0x" }, "pending"]), null);
eq("eth_call safe", cacheTtlMs("eth_call", [{ to: "0x1", data: "0x" }, "safe"]), null);
eq("eth_call blockHash object", cacheTtlMs("eth_call", [{ to: "0x1", data: "0x" }, { blockHash: "0xabc" }]), null);
eq("eth_call non-array params", cacheTtlMs("eth_call", { to: "0x1" }), null);
for (const m of [
  "eth_getBalance",
  "eth_getTransactionCount",
  "eth_getTransactionReceipt",
  "eth_getTransactionByHash",
  "eth_getCode",
  "eth_getStorageAt",
  "eth_getLogs",
  "eth_estimateGas",
  "eth_getBlockByNumber",
  "eth_getBlockByHash",
  "eth_sendRawTransaction",
]) {
  eq(`${m} never cached`, cacheTtlMs(m, ["0x1", "latest"]), null);
}

console.log("\n--- get/set round trip ---");
{
  const cache = make();
  eq("miss on empty", cache.get("8453", "eth_blockNumber", []), undefined);
  cache.set("8453", "eth_blockNumber", [], { result: "0x10" });
  eq("hit after set", cache.get("8453", "eth_blockNumber", []), { result: "0x10" });
  eq("absent params and [] share a key", cache.get("8453", "eth_blockNumber", undefined), { result: "0x10" });
  eq("different chain is a miss", cache.get("1", "eth_blockNumber", []), undefined);
  cache.set("8453", "eth_call", [{ to: "0xa", data: "0x1" }, "latest"], { result: "0xaa" });
  eq(
    "eth_call hit needs identical params",
    cache.get("8453", "eth_call", [{ to: "0xa", data: "0x2" }, "latest"]),
    undefined,
  );
  eq("eth_call hit on identical params", cache.get("8453", "eth_call", [{ to: "0xa", data: "0x1" }, "latest"]), {
    result: "0xaa",
  });
  cache.set("8453", "eth_call", [{ to: "0xa", data: "0x1" }, "latest"], { result: null });
  eq(
    "a cached null result is a hit, not a miss",
    cache.get("8453", "eth_call", [{ to: "0xa", data: "0x1" }, "latest"]),
    {
      result: null,
    },
  );
}

console.log("\n--- TTL expiry ---");
{
  const cache = make();
  cache.set("8453", "eth_gasPrice", [], { result: "0x1" });
  clock += 1_999;
  eq("still fresh at 1999ms", cache.get("8453", "eth_gasPrice", []), { result: "0x1" });
  clock += 1;
  eq("expired at exactly 2000ms", cache.get("8453", "eth_gasPrice", []), undefined);
  eq("expired entry is dropped on read", cache.size, 0);
}

console.log("\n--- non-cacheable set is a no-op ---");
{
  const cache = make();
  cache.set("8453", "eth_getBalance", ["0xabc", "latest"], { result: "0x5" });
  eq("eth_getBalance not stored", cache.get("8453", "eth_getBalance", ["0xabc", "latest"]), undefined);
  cache.set("8453", "eth_call", [{ to: "0xa", data: "0x1" }, "0x100"], { result: "0xaa" });
  eq(
    "eth_call at a pinned block not stored",
    cache.get("8453", "eth_call", [{ to: "0xa", data: "0x1" }, "0x100"]),
    undefined,
  );
  cache.set("8453", "eth_getTransactionReceipt", ["0xhash"], { result: { status: "0x1" } });
  eq("receipt not stored", cache.get("8453", "eth_getTransactionReceipt", ["0xhash"]), undefined);
  eq("nothing stored", cache.size, 0);
}

console.log("\n--- error responses are never cached ---");
{
  const cache = make();
  cache.set("8453", "eth_blockNumber", [], {
    jsonrpc: "2.0",
    id: 1,
    error: { code: -32000, message: "header not found" },
  });
  eq("error response not stored", cache.get("8453", "eth_blockNumber", []), undefined);
  cache.set("8453", "eth_blockNumber", [], { jsonrpc: "2.0", id: 1 });
  eq("response without result not stored", cache.get("8453", "eth_blockNumber", []), undefined);
  cache.set("8453", "eth_blockNumber", [], "0x10");
  eq("bare non-object not stored", cache.get("8453", "eth_blockNumber", []), undefined);
  eq("nothing stored", cache.size, 0);
}

console.log("\n--- eviction when full ---");
{
  const cache = make(3);
  cache.set("8453", "eth_call", [{ data: "0x1" }, "latest"], { result: "a" });
  cache.set("8453", "eth_call", [{ data: "0x2" }, "latest"], { result: "b" });
  clock += 2_000; // the first two are now expired
  cache.set("8453", "eth_call", [{ data: "0x3" }, "latest"], { result: "c" });
  eq("full at max entries", cache.size, 3);
  cache.set("8453", "eth_call", [{ data: "0x4" }, "latest"], { result: "d" });
  eq("expired entries evicted first", cache.size, 2);
  eq("fresh entry survived eviction", cache.get("8453", "eth_call", [{ data: "0x3" }, "latest"]), { result: "c" });
  eq("expired entry gone", cache.get("8453", "eth_call", [{ data: "0x1" }, "latest"]), undefined);
  cache.set("8453", "eth_call", [{ data: "0x5" }, "latest"], { result: "e" });
  eq("full again with all fresh", cache.size, 3);
  cache.set("8453", "eth_call", [{ data: "0x6" }, "latest"], { result: "f" });
  eq("hard reset when nothing is expired, then stores the new entry", cache.size, 1);
  eq("the new entry is the survivor", cache.get("8453", "eth_call", [{ data: "0x6" }, "latest"]), { result: "f" });
}

console.log(`\n${failures === 0 ? "ALL PASSED" : failures + " FAILED"}`);
process.exit(failures === 0 ? 0 : 1);
