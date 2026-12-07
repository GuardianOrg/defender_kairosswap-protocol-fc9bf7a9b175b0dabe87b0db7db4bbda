import { describe, expect, it, vi } from "vitest";
import { KAIROS_ENDPOINTS } from "../src/chains";
import {
  IndexerError,
  createIndexerClient,
  getAllSwaps,
  getLiquidations,
  getLpEvents,
  getMarketDailyMetrics,
  getSwap,
  getSwaps,
  getTokenPrices,
  getWrappedPositions,
  gqlLiteral,
} from "../src/indexer";

// ─── helpers ────────────────────────────────────────────────────────────────

type Handler = (query: string, call: number) => Response | Promise<Response>;

function setup(handler: Handler, config: { timeoutMs?: number } = {}) {
  const queries: string[] = [];
  const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { query: string };
    queries.push(body.query);
    return handler(body.query, queries.length);
  });
  const client = createIndexerClient({ url: "https://idx.test/graphql", fetch: fetch as typeof globalThis.fetch, ...config });
  return { client, fetch, queries };
}

/** The error a promise rejects with (fails the test if it resolves). */
const rejection = (p: Promise<unknown>): Promise<IndexerError> =>
  p.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: unknown) => e as IndexerError,
  );

const ok = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200, headers: { "content-type": "application/json" } });
const gqlError = (message: string, status = 200) =>
  new Response(JSON.stringify({ errors: [{ message }] }), { status, headers: { "content-type": "application/json" } });
const conn = (items: unknown[], pageInfo = { hasNextPage: false, endCursor: null as string | null }, totalCount = items.length) => ({
  items,
  pageInfo,
  totalCount,
});

const MARKET = "0x" + "Ab".repeat(32);
const SWAP_ID = "0x" + "Cd".repeat(32);
const OWNER = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01";

function swapRow(overrides: Record<string, unknown> = {}) {
  return {
    id: `base-${SWAP_ID.toLowerCase()}`,
    swapId: SWAP_ID.toLowerCase(),
    chain: "base",
    marketId: MARKET.toLowerCase(),
    token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    buyer: OWNER.toLowerCase(),
    originalBuyer: OWNER.toLowerCase(),
    caller: OWNER.toLowerCase(),
    notionalAmount: "1000000000",
    buyerCollateral: "5000000",
    poolCollateralBacking: "7000000",
    swapRate: "-12000000000000000",
    baseRate: "45000000000000000",
    entryTimestamp: 1_700_000_000,
    entryFloatingIndex: "1000000000000000000000000000",
    utilFee: "1000000000000000",
    riskPremium: "0",
    swapTerm: 2_592_000,
    rateType: 0,
    protocolFee: "1000",
    liquidationBounty: "2000",
    createdBlockNumber: "123",
    createdTimestamp: 1_700_000_000,
    createdTxHash: "0x" + "ef".repeat(32),
    status: "open",
    closureType: null,
    buyerCollateralReleased: null,
    lpCollateralReleased: null,
    amountSettled: null,
    totalPaymentsMade: null,
    netRecipient: null,
    floatingPayment: null,
    fixedPayment: null,
    earlyExitFee: null,
    floatingRate: null,
    netSettlement: null,
    liquidatorReward: null,
    closedBlockNumber: null,
    closedTimestamp: null,
    closeSharePrice: null,
    ...overrides,
  };
}

// ─── transport ──────────────────────────────────────────────────────────────

describe("createIndexerClient transport", () => {
  it("defaults to the production endpoint and POSTs JSON", async () => {
    const fetch = vi.fn(async () => ok({ ping: 1 }));
    const client = createIndexerClient({ fetch: fetch as unknown as typeof globalThis.fetch });
    expect(client.url).toBe(KAIROS_ENDPOINTS.production.indexer);
    await expect(client.query("{ ping }", { a: 1 })).resolves.toEqual({ ping: 1 });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(KAIROS_ENDPOINTS.production.indexer);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["content-type"]).toBe("application/json");
    expect(JSON.parse(String(init.body))).toEqual({ query: "{ ping }", variables: { a: 1 } });
  });

  it("throws IndexerError(http) with status when res.ok is false", async () => {
    const { client } = setup(() => new Response("<html>bad gateway</html>", { status: 502, statusText: "Bad Gateway" }));
    const err = await rejection(client.query("{ x }"));
    expect(err).toBeInstanceOf(IndexerError);
    expect(err.kind).toBe("http");
    expect(err.status).toBe(502);
  });

  it("surfaces GraphQL errors (even on a 400) with every message", async () => {
    const { client } = setup(
      () => new Response(JSON.stringify({ errors: [{ message: "first" }, { message: "second" }] }), { status: 400 }),
    );
    const err = await rejection(client.query("{ x }"));
    expect(err.kind).toBe("graphql");
    expect(err.status).toBe(400);
    expect(err.message).toBe("first");
    expect(err.graphqlErrors).toEqual(["first", "second"]);
  });

  it("rejects a 200 without data as invalid-response", async () => {
    const { client } = setup(() => new Response("not json", { status: 200 }));
    await expect(client.query("{ x }")).rejects.toMatchObject({ kind: "invalid-response" });
  });

  it("wraps fetch rejections as network errors", async () => {
    const { client } = setup(() => {
      throw new TypeError("fetch failed");
    });
    await expect(client.query("{ x }")).rejects.toMatchObject({ name: "IndexerError", kind: "network" });
  });

  it("times out via AbortController", async () => {
    const fetch = vi.fn(
      (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))),
    );
    const client = createIndexerClient({ fetch: fetch as typeof globalThis.fetch, timeoutMs: 20 });
    await expect(client.query("{ x }")).rejects.toMatchObject({ kind: "timeout" });
  });

  it("honours a caller abort signal", async () => {
    const fetch = vi.fn(
      (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))),
    );
    const client = createIndexerClient({ fetch: fetch as typeof globalThis.fetch });
    const ac = new AbortController();
    const p = client.query("{ x }", undefined, { signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toMatchObject({ kind: "aborted" });
  });
});

// ─── literal safety ─────────────────────────────────────────────────────────

describe("gqlLiteral", () => {
  it("escapes strings with JSON.stringify and validates keys", () => {
    expect(gqlLiteral({ a: 'x" } ) { evil', b: [1, true], c: undefined })).toBe('{ a: "x\\" } ) { evil", b: [1, true] }');
    expect(() => gqlLiteral({ "a b": "x" })).toThrow(TypeError);
    expect(() => gqlLiteral(Number.NaN)).toThrow(TypeError);
  });
});

// ─── swaps ──────────────────────────────────────────────────────────────────

describe("getSwaps", () => {
  it("builds a lowercased, literal-only filter, newest first", async () => {
    const { client, queries } = setup(() => ok({ swapss: conn([swapRow()], { hasNextPage: true, endCursor: "c1" }, 7) }));
    const page = await client.getSwaps({ chainId: 8453, owner: OWNER, status: ["open", "expired"], marketIds: [MARKET], limit: 5 });
    const q = queries[0]!;
    expect(q).toContain(`chain: "base"`);
    expect(q).toContain(`buyer: "${OWNER.toLowerCase()}"`);
    expect(q).toContain(`status_in: ["open", "expired"]`);
    expect(q).toContain(`marketId_in: ["${MARKET.toLowerCase()}"]`);
    expect(q).toContain(`orderBy: "createdTimestamp", orderDirection: "desc", limit: 5`);
    expect(q).not.toMatch(/[A-F]{2}/); // no mixed-case hex leaked into the query
    expect(page.totalCount).toBe(7);
    expect(page.pageInfo).toEqual({ hasNextPage: true, endCursor: "c1" });
  });

  it("serialises the cursor safely", async () => {
    const { client, queries } = setup(() => ok({ swapss: conn([]) }));
    await client.getSwaps({ chainId: 1, after: 'abc"\\' });
    expect(queries[0]).toContain(`chain: "mainnet"`);
    expect(queries[0]).toContain(`after: "abc\\"\\\\"`);
  });

  it("rejects malformed hex and enum inputs before any request", async () => {
    const { client, fetch } = setup(() => ok({}));
    await expect(client.getSwaps({ chainId: 8453, owner: '0x1" }) { __schema' })).rejects.toThrow(TypeError);
    await expect(client.getSwaps({ chainId: 8453, marketIds: ["0x1234"] })).rejects.toThrow(TypeError);
    await expect(client.getSwaps({ chainId: 8453, status: "closed" as never })).rejects.toThrow(TypeError);
    await expect(client.getSwaps({ chainId: 8453, limit: 1001 })).rejects.toThrow(TypeError);
    await expect(client.getSwaps({ chainId: 999 as never })).rejects.toThrow(TypeError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fails closed on an empty marketIds list without a request", async () => {
    const { client, fetch } = setup(() => ok({}));
    await expect(client.getSwaps({ chainId: 8453, marketIds: [] })).resolves.toEqual({
      items: [],
      totalCount: 0,
      pageInfo: { hasNextPage: false, endCursor: null },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("parses bigints, keeps signs, and preserves null closure fields", async () => {
    const closed = swapRow({
      status: "earlyExit",
      closureType: 1,
      buyerCollateralReleased: "0",
      amountSettled: "250",
      netSettlement: "-250",
      floatingRate: "-3000000000000000",
      netRecipient: 0,
      closedTimestamp: 1_700_100_000,
      closedBlockNumber: "200",
      // lpCollateralReleased etc. not yet backfilled → stays null
    });
    const { client } = setup(() => ok({ swapss: conn([swapRow(), closed]) }));
    const [open, exited] = (await client.getSwaps({ chainId: 8453 })).items;
    expect(open!.swapRate).toBe(-12_000_000_000_000_000n);
    expect(open!.riskPremium).toBe(0n);
    expect(open!.entryFloatingIndex).toBe(10n ** 27n);
    expect(open!.createdBlockNumber).toBe(123n);
    expect(open!.entryTimestamp).toBe(1_700_000_000);
    expect(open!.chainId).toBe(8453);
    expect(open!.amountSettled).toBeNull();
    expect(open!.floatingRate).toBeNull();
    expect(open!.closedTimestamp).toBeNull();
    expect(exited!.buyerCollateralReleased).toBe(0n); // a real zero stays 0n
    expect(exited!.netSettlement).toBe(-250n);
    expect(exited!.floatingRate).toBe(-3_000_000_000_000_000n);
    expect(exited!.lpCollateralReleased).toBeNull();
    expect(exited!.totalPaymentsMade).toBeNull();
    expect(exited!.netRecipient).toBe(0);
  });

  it("throws invalid-response when a required column is missing or malformed", async () => {
    const { client } = setup(() => ok({ swapss: conn([swapRow({ notionalAmount: null })]) }));
    await expect(client.getSwaps({ chainId: 8453 })).rejects.toMatchObject({ kind: "invalid-response" });
    const { client: c2 } = setup(() => ok({ swapss: conn([swapRow({ swapRate: "1.5" })]) }));
    await expect(c2.getSwaps({ chainId: 8453 })).rejects.toMatchObject({ kind: "invalid-response" });
  });
});

describe("optional-column fallback", () => {
  it("drops every column the indexer rejects as unknown and retries once", async () => {
    const { client, queries } = setup((q, call) => {
      if (call === 1) {
        return new Response(
          JSON.stringify({
            errors: [
              { message: 'Cannot query field "createdTxHash" on type "swaps".' },
              { message: 'Cannot query field "originalBuyer" on type "swaps".' },
            ],
          }),
          { status: 200 },
        );
      }
      const { createdTxHash: _a, originalBuyer: _b, ...legacy } = swapRow();
      return ok({ swapss: conn([legacy]) });
    });
    const { items } = await client.getSwaps({ chainId: 8453 });
    expect(queries).toHaveLength(2);
    expect(queries[0]).toContain("createdTxHash");
    expect(queries[1]).not.toContain("createdTxHash");
    expect(queries[1]).not.toContain("originalBuyer");
    expect(queries[1]).toContain("liquidatorReward"); // untouched optional fields stay
    expect(items[0]!.createdTxHash).toBeNull();
    expect(items[0]!.originalBuyer).toBe(OWNER.toLowerCase()); // falls back to buyer
  });

  it("does not swallow network errors", async () => {
    const { client, fetch } = setup(() => {
      throw new TypeError("connection reset (createdTxHash)");
    });
    await expect(client.getSwaps({ chainId: 8453 })).rejects.toMatchObject({ kind: "network" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not swallow HTTP errors or unrelated GraphQL errors", async () => {
    const { client, fetch } = setup(() => new Response("upstream down", { status: 503 }));
    await expect(client.getSwaps({ chainId: 8453 })).rejects.toMatchObject({ kind: "http", status: 503 });
    expect(fetch).toHaveBeenCalledTimes(1);

    const { client: c2, fetch: f2 } = setup(() => gqlError("Internal server error"));
    await expect(c2.getSwaps({ chainId: 8453 })).rejects.toMatchObject({ kind: "graphql" });
    expect(f2).toHaveBeenCalledTimes(1);
  });

  it("does not treat a substring match as the rejected field", async () => {
    // "closedBlockNumber" contains no other optional name, but make sure we match exact quoted names only.
    const { client, fetch } = setup(() => gqlError('Cannot query field "createdTxHashV2" on type "swaps".'));
    await expect(client.getSwaps({ chainId: 8453 })).rejects.toMatchObject({ kind: "graphql" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("getAllSwaps pagination", () => {
  it("follows the cursor with 1000-row pages", async () => {
    const { client, queries } = setup((_q, call) =>
      ok({
        swapss: conn([swapRow({ id: `row-${call}` })], call < 3 ? { hasNextPage: true, endCursor: `cur${call}` } : { hasNextPage: false, endCursor: null }),
      }),
    );
    const items = await client.getAllSwaps({ chainId: 8453, owner: OWNER });
    expect(items.map(s => s.id)).toEqual(["row-1", "row-2", "row-3"]);
    expect(queries[0]).toContain("limit: 1000");
    expect(queries[0]).not.toContain("after:");
    expect(queries[1]).toContain(`after: "cur1"`);
    expect(queries[2]).toContain(`after: "cur2"`);
  });

  it("throws at the page cap instead of returning a partial set", async () => {
    const { client, fetch } = setup((_q, call) => ok({ swapss: conn([swapRow()], { hasNextPage: true, endCursor: `c${call}` }) }));
    const err = await rejection(client.getAllSwaps({ chainId: 8453, maxPages: 3 }));
    expect(err).toBeInstanceOf(IndexerError);
    expect(err.kind).toBe("pagination-cap");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("keeps the reduced optional field set across pages", async () => {
    const { client, queries } = setup((q, call) => {
      if (q.includes("closeSharePrice")) return gqlError('Cannot query field "closeSharePrice" on type "swaps".');
      return ok({ swapss: conn([swapRow()], call < 3 ? { hasNextPage: true, endCursor: "next" } : { hasNextPage: false, endCursor: null }) });
    });
    await client.getAllSwaps({ chainId: 8453 });
    // 1 rejected + 2 pages; the second page never re-asks for the dropped column.
    expect(queries).toHaveLength(3);
    expect(queries[2]).not.toContain("closeSharePrice");
  });
});

describe("getSwap", () => {
  it("queries by lowercased chain + swapId and returns null when absent", async () => {
    const { client, queries } = setup(() => ok({ swapss: conn([]) }));
    await expect(getSwap(client, { chainId: 11155111, swapId: SWAP_ID })).resolves.toBeNull();
    expect(queries[0]).toContain(`where: { chain: "sepolia", swapId: "${SWAP_ID.toLowerCase()}" }`);
    expect(queries[0]).toContain("limit: 1)");
  });
});

// ─── LP events / liquidations / daily / prices / wrapped ───────────────────

const lpRow = (id: string, timestamp: number, extra: Record<string, unknown>) => ({
  id,
  chain: "base",
  marketId: MARKET.toLowerCase(),
  token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  onBehalfOf: OWNER.toLowerCase(),
  caller: OWNER.toLowerCase(),
  amount: "100",
  sharePrice: "1000000000000000000",
  blockNumber: String(timestamp),
  timestamp,
  ...extra,
});

describe("getLpEvents", () => {
  it("merges supplies and withdrawals newest first with lowercased filters", async () => {
    const { client, queries } = setup(q =>
      q.includes("collateralSupplieds")
        ? ok({ collateralSupplieds: conn([lpRow("s1", 300, { sharesMinted: "90", txHash: "0xaa" }), lpRow("s2", 100, { sharesMinted: "10", txHash: null })]) })
        : ok({ collateralTokenWithdrawns: conn([lpRow("w1", 200, { sharesRedeemed: "50", txHash: "0xbb" })]) }),
    );
    const events = await getLpEvents(client, { chainId: 8453, account: OWNER, marketId: MARKET });
    expect(events.map(e => [e.id, e.type])).toEqual([["s1", "supply"], ["w1", "withdraw"], ["s2", "supply"]]);
    const w = events[1]!;
    expect(w.type === "withdraw" && w.sharesRedeemed).toBe(50n);
    expect(events[2]!.txHash).toBeNull();
    for (const q of queries) {
      expect(q).toContain(`onBehalfOf: "${OWNER.toLowerCase()}"`);
      expect(q).toContain(`marketId: "${MARKET.toLowerCase()}"`);
    }
  });

  it("falls back without txHash on an indexer that predates it", async () => {
    const { client, queries } = setup(q => {
      if (q.includes("txHash")) return gqlError('Cannot query field "txHash" on type "collateralSupplied".');
      return q.includes("collateralSupplieds")
        ? ok({ collateralSupplieds: conn([lpRow("s1", 1, { sharesMinted: "1" })]) })
        : ok({ collateralTokenWithdrawns: conn([]) });
    });
    const events = await getLpEvents(client, { chainId: 8453 });
    expect(events).toHaveLength(1);
    expect(events[0]!.txHash).toBeNull();
    expect(queries.filter(q => !q.includes("txHash"))).toHaveLength(2);
  });
});

describe("getLiquidations", () => {
  it("filters liquidatedParty lowercased and parses booleans/bigints", async () => {
    const { client, queries } = setup(() =>
      ok({
        swapLiquidateds: conn([
          {
            id: "l1", chain: "base", marketId: MARKET.toLowerCase(), swapId: SWAP_ID.toLowerCase(),
            token: null, liquidatedParty: OWNER.toLowerCase(), buyerLiquidated: true, poolLiquidated: false,
            collateralTransferred: "42", liquidator: OWNER.toLowerCase(), blockNumber: "9", timestamp: 5, sharePrice: null,
          },
        ]),
      }),
    );
    const [liq] = await getLiquidations(client, { chainId: 8453, account: OWNER });
    expect(queries[0]).toContain(`liquidatedParty: "${OWNER.toLowerCase()}"`);
    expect(queries[0]).toContain(`orderBy: "timestamp", orderDirection: "desc"`);
    expect(liq).toMatchObject({ buyerLiquidated: true, poolLiquidated: false, collateralTransferred: 42n, sharePrice: null, token: null });
  });
});

describe("getMarketDailyMetrics", () => {
  it("filters by marketId_in / dayTimestamp_gte and keeps nullable snapshots null", async () => {
    const day = {
      id: "d", chain: "base", marketId: MARKET.toLowerCase(), dayTimestamp: 1_700_006_400,
      swapsOpened: 2, earlyExitsCount: 0, liquidationsCount: 0, volumeOpened: "5000",
      volumeOpenedUsd: 5.0, weightedVolumeOpenedUsd: 0.4, liquidationVolumeUsd: 0,
      sharePrice: null, mintPrice: "1010000000000000000", burnPrice: null, vestingOutstanding: "0",
      ratePnlAccrued: "-77", utilization: 0, poolTotalCollateral: null,
    };
    const { client, queries } = setup(() => ok({ marketMetricsDailys: conn([day]) }));
    const [row] = await getMarketDailyMetrics(client, { chainId: 8453, marketIds: [MARKET], fromTimestamp: 1_700_000_000 });
    expect(queries[0]).toContain(`marketId_in: ["${MARKET.toLowerCase()}"]`);
    expect(queries[0]).toContain("dayTimestamp_gte: 1700000000");
    expect(queries[0]).toContain(`orderBy: "dayTimestamp", orderDirection: "asc"`);
    expect(row).toMatchObject({
      volumeOpened: 5000n,
      sharePrice: null,
      mintPrice: 1_010_000_000_000_000_000n,
      burnPrice: null,
      vestingOutstanding: 0n,
      ratePnlAccrued: -77n,
      utilization: 0,
      poolTotalCollateral: null,
      settlementsCount: null,
    });
  });

  it("returns [] for an empty market list without a request", async () => {
    const { client, fetch } = setup(() => ok({}));
    await expect(getMarketDailyMetrics(client, { chainId: 8453, marketIds: [] })).resolves.toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("getTokenPrices", () => {
  it("keys by lowercase token and maps the indexer's 0 sentinel to null", async () => {
    const { client, queries } = setup(() =>
      ok({
        tokenPriceSnapshots: conn([
          { token: "0x833589FCD6eDb6E08f4c7C32D4f71b54bdA02913", priceUsd: 0.9998, timestamp: 10 },
          { token: "0x0000000000000000000000000000000000000001", priceUsd: 0, timestamp: 11 },
        ]),
      }),
    );
    const prices = await getTokenPrices(client, { chainId: 8453 });
    expect(queries[0]).toContain(`where: { chain: "base" }`);
    expect(prices).toEqual({
      "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": { priceUsd: 0.9998, timestamp: 10 },
      "0x0000000000000000000000000000000000000001": { priceUsd: null, timestamp: 11 },
    });
  });
});

describe("getWrappedPositions", () => {
  const wrapped = {
    id: "base-7", chain: "base", tokenId: "7", swapId: SWAP_ID.toLowerCase(), currentOwner: OWNER.toLowerCase(),
    status: "active", settled: false, settledAmount: null, wrappedAt: 100, closedAt: null, blockNumber: "5", timestamp: 100,
  };

  it("defaults to active positions of the lowercased owner", async () => {
    const { client, queries } = setup(() => ok({ wrappedPositions: conn([wrapped]) }));
    const [pos] = await getWrappedPositions(client, { chainId: 8453, owner: OWNER });
    expect(queries[0]).toContain(`currentOwner: "${OWNER.toLowerCase()}", status: "active"`);
    expect(pos).toMatchObject({ tokenId: 7n, settled: false, settledAmount: null, closedAt: null });
  });

  it("accepts a status list", async () => {
    const { client, queries } = setup(() => ok({ wrappedPositions: conn([]) }));
    await getWrappedPositions(client, { chainId: 8453, owner: OWNER, status: ["active", "redeemed"] });
    expect(queries[0]).toContain(`status_in: ["active", "redeemed"]`);
  });

  it("returns [] on an indexer without the table, but rethrows other failures", async () => {
    const { client } = setup(() => gqlError('Cannot query field "wrappedPositions" on type "Query".'));
    await expect(getWrappedPositions(client, { chainId: 8453, owner: OWNER })).resolves.toEqual([]);
    const { client: c2 } = setup(() => new Response("", { status: 500 }));
    await expect(getWrappedPositions(c2, { chainId: 8453, owner: OWNER })).rejects.toMatchObject({ kind: "http" });
  });
});

describe("standalone and bound query functions agree", () => {
  it("client.getSwaps === getSwaps(client)", async () => {
    const { client, queries } = setup(() => ok({ swapss: conn([swapRow()]) }));
    const a = await client.getSwaps({ chainId: 8453 });
    const b = await getSwaps(client, { chainId: 8453 });
    expect(a).toEqual(b);
    expect(queries[0]).toBe(queries[1]);
    expect(await getAllSwaps(client, { chainId: 8453, swapIds: [] })).toEqual([]);
  });
});
