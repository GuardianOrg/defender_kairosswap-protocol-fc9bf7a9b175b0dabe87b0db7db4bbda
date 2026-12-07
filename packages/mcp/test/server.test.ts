/**
 * Run: pnpm --filter @kairosswap/mcp test
 *
 * Drives the real server through a real MCP client over the SDK's in-memory transport, with the API
 * stubbed, so the tool schemas, annotations, argument passing and error mapping are all exercised.
 */
import { type ApiClient, type ApiPath, httpApiClient } from "../src/api";
import { createKairosServer } from "../src/server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import assert from "node:assert/strict";
import { test } from "node:test";

const FIXED_ID = `0x${"a".repeat(64)}`;
const FLOAT_ID = `0x${"b".repeat(64)}`;
const ACCOUNT = `0x${"1".repeat(40)}`;

const market = (id: string, direction: "BUY_FIXED" | "BUY_FLOATING", symbol = "USDC") => ({
  marketId: id,
  label: `${symbol} · Aave V3 · 30d · ${direction}`,
  direction,
  youPay: "x",
  youReceive: "y",
  pairedMarketId: id === FIXED_ID ? FLOAT_ID : FIXED_ID,
  status: "active",
  swapToken: { symbol, address: "0xtoken", decimals: 6 },
  referenceRate: { description: "Aave V3 USDC variable borrow rate", current: { wad: "1", percent: "4.9000" } },
  baseRate: { wad: "1", percent: "5.1000" },
  riskPremium: { wad: "1", percent: "0.2000" },
  indicativeSwapRate: direction === "BUY_FIXED" ? { wad: "1", percent: "5.4000" } : null,
  termDays: 30,
  leverage: 2,
  earlyExitAllowed: true,
  availableNotional: { raw: "1", formatted: "250000" },
  pool: { totalCollateral: { raw: "1", formatted: "9" } },
});

const MARKETS = {
  chainId: 1,
  blockNumber: "123",
  referenceNotionalTokens: "1000",
  markets: [
    market(FIXED_ID, "BUY_FIXED"),
    market(FLOAT_ID, "BUY_FLOATING"),
    market(`0x${"c".repeat(64)}`, "BUY_FIXED", "USDT"),
  ],
};

const quoteBody = (executable = true) => ({
  version: 1,
  chainId: 1,
  blockNumber: "123",
  market: MARKETS.markets[0],
  notional: { raw: "2500000000", formatted: "2500" },
  rates: { fixedRate: { wad: "1", percent: "5.4000" } },
  cost: { totalIn: { raw: "1", formatted: "11.2" } },
  risk: { maxLoss: { raw: "1", formatted: "11.2" } },
  executable,
  warnings: executable ? [] : [{ code: "E508", message: "Notional exceeds available liquidity." }],
  currentAllowance: { raw: "0", formatted: "0" },
  transactions: [
    { step: 1, to: "0xtoken", function: "approve(address spender, uint256 amount)", data: "0x095ea7b3" },
    { step: 2, to: "0xcore", function: "buySwap(...)", data: "0xbuy" },
  ],
});

type Call = { path: ApiPath; params: Record<string, string> };

const connect = async (
  handler: (path: ApiPath, params: Record<string, string>) => { status: number; body: unknown },
) => {
  const calls: Call[] = [];
  const api: ApiClient = async (path, params) => {
    calls.push({ path, params });
    return handler(path, params);
  };
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createKairosServer(api).connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as {
      content: { type: string; text: string }[];
      isError?: boolean;
    };
    const textOut = res.content[0].text;
    let json: any = null;
    try {
      json = JSON.parse(textOut);
    } catch {
      // error results are plain text
    }
    return { isError: res.isError === true, text: textOut, json };
  };
  return { client, calls, call };
};

const ok = (body: unknown) => ({ status: 200, body });
const routes = (path: ApiPath) =>
  path === "markets"
    ? ok(MARKETS)
    : path === "quote"
      ? ok(quoteBody())
      : ok({
          chainId: 1,
          contracts: {
            SwapCore: { address: "0xcore", role: "entry", abi: [{ name: "buySwap" }] },
            Views: { address: "0xviews", role: "views", abi: [] },
          },
        });

test("advertises twelve read-only tools and server instructions", async () => {
  const { client } = await connect(routes);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t => t.name).sort(), [
    "build_early_exit",
    "build_fixed_rate_loan",
    "build_open_swap",
    "build_settle",
    "get_contracts",
    "get_market",
    "get_position_health",
    "get_positions",
    "list_loan_options",
    "list_markets",
    "quote_fixed_rate_loan",
    "quote_swap",
  ]);
  for (const t of tools) assert.equal(t.annotations?.readOnlyHint, true, `${t.name} readOnlyHint`);
  assert.match(client.getInstructions() ?? "", /llms\.txt/);
  const build = tools.find(t => t.name === "build_open_swap")!;
  assert.deepEqual((build.inputSchema as { required?: string[] }).required?.sort(), [
    "account",
    "marketId",
    "notional",
  ]);
});

test("list_markets summarizes, picks the right fixed rate per direction, and filters", async () => {
  const { call, calls } = await connect(routes);
  const all = await call("list_markets");
  assert.equal(all.json.count, 3);
  const [fixed, floating] = all.json.markets;
  assert.equal(fixed.fixedRatePercent, "5.4000", "BUY_FIXED shows the indicative all-in rate");
  assert.equal(floating.fixedRatePercent, "5.1000", "BUY_FLOATING shows the base rate it receives");
  assert.equal(fixed.floatingRateNowPercent, "4.9000");
  assert.equal(fixed.pool, undefined, "pool detail is left to get_market");

  const usdt = await call("list_markets", { token: "usdt" });
  assert.deepEqual(
    usdt.json.markets.map((m: any) => m.token),
    ["USDT"],
  );
  const floats = await call("list_markets", { direction: "BUY_FLOATING" });
  assert.deepEqual(
    floats.json.markets.map((m: any) => m.marketId),
    [FLOAT_ID],
  );

  await call("list_markets", { chainId: 8453 });
  assert.deepEqual(calls.at(-1), { path: "markets", params: { chainId: "8453" } });
  assert.deepEqual(calls[0].params, {}, "chainId omitted when not given");
});

test("get_market returns full detail, case-insensitively, and errors for unknown ids", async () => {
  const { call } = await connect(routes);
  const found = await call("get_market", { marketId: FIXED_ID.toUpperCase().replace("0X", "0x") });
  assert.equal(found.json.market.marketId, FIXED_ID);
  assert.ok(found.json.market.pool, "full detail includes pool");
  const missing = await call("get_market", { marketId: `0x${"d".repeat(64)}` });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /MARKET_NOT_LISTED/);
});

test("quote_swap passes arguments through, never an account, and drops transactions", async () => {
  const { call, calls } = await connect(routes);
  const q = await call("quote_swap", { marketId: FIXED_ID, notional: "2500", rateSlippageBps: 20 });
  assert.deepEqual(calls[0], {
    path: "quote",
    params: { marketId: FIXED_ID, notional: "2500", rateSlippageBps: "20" },
  });
  assert.equal(q.json.transactions, undefined);
  assert.equal(q.json.cost.totalIn.formatted, "11.2");
});

test("argument validation rejects bad ids, amounts and tolerances before calling the API", async () => {
  const { call, calls } = await connect(routes);
  for (const args of [
    { marketId: "0x1234", notional: "1" },
    { marketId: FIXED_ID, notional: "1e6" },
    { marketId: FIXED_ID, notional: "-5" },
    { marketId: FIXED_ID, notional: "10", totalInSlippageBps: 5000 },
  ]) {
    const r = await call("quote_swap", args);
    assert.equal(r.isError, true, JSON.stringify(args));
  }
  assert.equal(calls.length, 0);
});

test("build_open_swap returns ordered transactions for an executable quote", async () => {
  const { call, calls } = await connect(routes);
  const b = await call("build_open_swap", { marketId: FIXED_ID, notional: "2500", account: ACCOUNT });
  assert.equal(calls[0].params.account, ACCOUNT);
  assert.equal(b.isError, false);
  assert.deepEqual(
    b.json.transactions.map((t: any) => t.step),
    [1, 2],
  );
  assert.match(b.json.howToSend, /in step order/);
});

test("build_open_swap refuses a quote that would revert", async () => {
  const { call } = await connect(path => (path === "quote" ? ok(quoteBody(false)) : routes(path)));
  const b = await call("build_open_swap", { marketId: FIXED_ID, notional: "9999999", account: ACCOUNT });
  assert.equal(b.isError, true);
  assert.match(b.text, /NOT_EXECUTABLE.*E508/);
  assert.doesNotMatch(b.text, /0xbuy/, "no calldata leaks on refusal");
});

test("API errors (screening, rate limit, network) become tool errors with the API's code", async () => {
  const blocked = await connect(() => ({
    status: 403,
    body: { error: { code: "ACCOUNT_BLOCKED", message: "This account is not eligible to use KairosSwap." } },
  }));
  const r1 = await blocked.call("build_open_swap", { marketId: FIXED_ID, notional: "10", account: ACCOUNT });
  assert.equal(r1.isError, true);
  assert.match(r1.text, /^ACCOUNT_BLOCKED: /);

  const limited = await connect(() => ({ status: 429, body: null }));
  assert.match((await limited.call("list_markets")).text, /^HTTP_429/);

  const offline = await connect(() => ({ status: 0, body: { error: { code: "NETWORK", message: "ECONNREFUSED" } } }));
  assert.match((await offline.call("list_markets")).text, /Could not reach the KairosSwap API: ECONNREFUSED/);
});

test("get_contracts strips ABIs unless asked, and filters by name", async () => {
  const { call } = await connect(routes);
  const plain = await call("get_contracts");
  assert.deepEqual(plain.json.contracts.SwapCore, { address: "0xcore", role: "entry" });
  const withAbi = await call("get_contracts", { includeAbis: true, names: ["swapcore"] });
  assert.deepEqual(Object.keys(withAbi.json.contracts), ["SwapCore"]);
  assert.deepEqual(withAbi.json.contracts.SwapCore.abi, [{ name: "buySwap" }]);
});

test("httpApiClient builds /api/public URLs and maps network failures to status 0", async () => {
  let seen = "";
  const fake = (async (url: URL) => {
    seen = url.toString();
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as unknown as typeof fetch;
  const res = await httpApiClient("https://example.test", fake)("quote", { marketId: FIXED_ID, notional: "1" });
  assert.equal(seen, `https://example.test/api/public/quote?marketId=${FIXED_ID}&notional=1`);
  assert.deepEqual(res, { status: 200, body: { ok: true } });

  const down = (async () => {
    throw new Error("ECONNREFUSED");
  }) as unknown as typeof fetch;
  const r2 = await httpApiClient("https://example.test", down)("markets", {});
  assert.equal(r2.status, 0);

  const html = (async () => new Response("<html>bad gateway</html>", { status: 502 })) as unknown as typeof fetch;
  assert.deepEqual(await httpApiClient("https://example.test", html)("markets", {}), { status: 502, body: null });
});

const SWAP_ID = `0x${"e".repeat(64)}`;
const SWAP_ID_2 = `0x${"f".repeat(64)}`;

test("get_positions passes account, includeClosed and swapIds (comma-joined) through", async () => {
  const { call, calls } = await connect(() => ok({ positions: [{ swapId: SWAP_ID, state: "open" }] }));
  const r = await call("get_positions", { account: ACCOUNT });
  assert.deepEqual(calls[0], { path: "positions", params: { account: ACCOUNT } });
  assert.equal(r.json.positions[0].swapId, SWAP_ID);

  await call("get_positions", { account: ACCOUNT, includeClosed: true, swapIds: [SWAP_ID, SWAP_ID_2], chainId: 1 });
  assert.deepEqual(calls[1].params, {
    account: ACCOUNT,
    chainId: "1",
    includeClosed: "true",
    swapIds: `${SWAP_ID},${SWAP_ID_2}`,
  });
  await call("get_positions", { account: ACCOUNT, includeClosed: false });
  assert.deepEqual(calls[2].params, { account: ACCOUNT }, "includeClosed=false is omitted");
  await call("get_positions", { account: ACCOUNT, cursor: "abc=", closedCursor: "def=" });
  assert.deepEqual(calls[3].params, { account: ACCOUNT, cursor: "abc=", closedCursor: "def=" }, "cursors pass through");
});

test("get_position_health and build_early_exit route to their endpoints", async () => {
  const { call, calls } = await connect(() => ok({ position: { swapId: SWAP_ID } }));
  await call("get_position_health", { swapId: SWAP_ID });
  await call("build_early_exit", { swapId: SWAP_ID, account: ACCOUNT, exitSlippageBps: 25 });
  assert.deepEqual(calls, [
    { path: "position", params: { swapId: SWAP_ID } },
    { path: "build-exit", params: { swapId: SWAP_ID, account: ACCOUNT, exitSlippageBps: "25" } },
  ]);
});

test("build_early_exit surfaces E415 with the blocking swap ids to settle first", async () => {
  const { call } = await connect(() => ({
    status: 409,
    body: { error: { code: "E415", message: "Settle it first.", blockingSwapIds: [SWAP_ID_2] } },
  }));
  const r = await call("build_early_exit", { swapId: SWAP_ID, account: ACCOUNT });
  assert.equal(r.isError, true);
  assert.match(r.text, /^E415: Settle it first\. Details: /);
  assert.match(r.text, new RegExp(SWAP_ID_2));
});

test("build_settle joins ids, rejects an empty list, and reports skipped ids", async () => {
  const { call, calls } = await connect(() => ({
    status: 409,
    body: {
      error: {
        code: "NOTHING_TO_SETTLE",
        message: "None can be settled.",
        skipped: [{ swapId: SWAP_ID, reason: "not_matured" }],
      },
    },
  }));
  const empty = await call("build_settle", { swapIds: [] });
  assert.equal(empty.isError, true);
  assert.equal(calls.length, 0, "validation fails before the API is called");

  const r = await call("build_settle", { swapIds: [SWAP_ID, SWAP_ID_2] });
  assert.deepEqual(calls[0], { path: "build-settle", params: { swapIds: `${SWAP_ID},${SWAP_ID_2}` } });
  assert.match(r.text, /NOTHING_TO_SETTLE.*not_matured/);
});

test("errors without extra fields stay a single line", async () => {
  const { call } = await connect(() => ({
    status: 404,
    body: { error: { code: "SWAP_NOT_FOUND", message: "No swap." } },
  }));
  const r = await call("get_position_health", { swapId: SWAP_ID });
  assert.equal(r.text, "SWAP_NOT_FOUND: No swap.");
});

test("loan tools pass their arguments through to the loan endpoints", async () => {
  const { call, calls } = await connect(() => ok({ fixedRate: { percent: "5.1" } }));
  await call("list_loan_options");
  await call("quote_fixed_rate_loan", { asset: "USDC", amount: "10000", termDays: 30 });
  await call("quote_fixed_rate_loan", {
    asset: "USDT",
    amount: "5000",
    termDays: 90,
    mode: "hedge",
    account: ACCOUNT,
  });
  await call("build_fixed_rate_loan", {
    asset: "USDC",
    amount: "10000",
    termDays: 30,
    collateral: "ETH",
    collateralAmount: "5",
    account: ACCOUNT,
    rateSlippageBps: 20,
  });
  assert.deepEqual(calls, [
    { path: "loan-options", params: {} },
    { path: "loan-quote", params: { asset: "USDC", amount: "10000", termDays: "30" } },
    { path: "loan-quote", params: { asset: "USDT", amount: "5000", termDays: "90", mode: "hedge", account: ACCOUNT } },
    {
      path: "build-loan",
      params: {
        asset: "USDC",
        amount: "10000",
        termDays: "30",
        collateral: "ETH",
        collateralAmount: "5",
        account: ACCOUNT,
        rateSlippageBps: "20",
      },
    },
  ]);
});

test("build_fixed_rate_loan requires an account and validates amounts and terms before calling the API", async () => {
  const { call, calls } = await connect(() => ok({}));
  for (const args of [
    { asset: "USDC", amount: "10000", termDays: 30 },
    { asset: "USDC", amount: "1e4", termDays: 30, account: ACCOUNT },
    { asset: "USDC", amount: "10000", termDays: 30.5, account: ACCOUNT },
    { asset: "USDC", amount: "10000", termDays: 30, mode: "short", account: ACCOUNT },
  ]) {
    assert.equal((await call("build_fixed_rate_loan", args)).isError, true, JSON.stringify(args));
  }
  assert.equal(calls.length, 0);
});

test("a refused loan surfaces the blocking warnings", async () => {
  const { call } = await connect(() => ({
    status: 409,
    body: {
      error: {
        code: "NOT_EXECUTABLE",
        message: "This loan would fail or is unsafe as requested.",
        warnings: [{ code: "EXCEEDS_LTV", message: "Add collateral.", blocking: true }],
      },
    },
  }));
  const r = await call("build_fixed_rate_loan", { asset: "USDC", amount: "10000", termDays: 30, account: ACCOUNT });
  assert.equal(r.isError, true);
  assert.match(r.text, /^NOT_EXECUTABLE: .*Details: .*EXCEEDS_LTV/);
});
