import { describe, expect, it, vi } from "vitest";
import { ApiError, HISTORICAL_RATES_ROW_LIMIT, createApiClient, historyBeginstamp } from "../src/api";
import { KAIROS_ENDPOINTS } from "../src/chains";

const MARKET = "0x" + "Ab".repeat(32);

function setup(handler: (url: URL) => Response | Promise<Response>, url?: string) {
  const urls: URL[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const u = new URL(String(input));
    urls.push(u);
    return handler(u);
  });
  const client = createApiClient({ fetch: fetch as typeof globalThis.fetch, ...(url ? { url } : {}) });
  return { client, fetch, urls };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const row = (overrides: Record<string, unknown> = {}) => ({
  market_type: "buy_fix",
  reference_rate: "0.0416",
  base_rate: -0.002,
  risk_premium_rate: "0",
  tenor: 2592000,
  available_liquidity: "12345.678",
  lp_collateral: "20000",
  timestamp: "2026-10-01T12:00:00Z",
  market_id: MARKET.toLowerCase(),
  network: "base",
  swap_core_address: "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01",
  ...overrides,
});

describe("historyBeginstamp", () => {
  const t = Date.UTC(2026, 9, 5, 13, 47, 31, 123); // 2026-10-05T13:47:31.123Z

  it("rounds down to 5 minutes, 1 hour, or 1 day by timeframe", () => {
    expect(historyBeginstamp(t, "5m")).toBe("2026-10-05T13:45:00.000Z");
    expect(historyBeginstamp(t, "1h")).toBe("2026-10-05T13:00:00.000Z");
    expect(historyBeginstamp(t, "1d")).toBe("2026-10-05T00:00:00.000Z");
    expect(historyBeginstamp(t, "1w")).toBe("2026-10-05T00:00:00.000Z");
    expect(historyBeginstamp(new Date(t), "1mo")).toBe("2026-10-05T00:00:00.000Z");
  });

  it("gives every request inside a bucket the same value (cacheable URL)", () => {
    expect(historyBeginstamp(t, "5m")).toBe(historyBeginstamp(t + 60_000, "5m"));
    expect(historyBeginstamp(t, "5m")).not.toBe(historyBeginstamp(t + 300_000, "5m"));
  });

  it("rejects seconds and invalid dates", () => {
    expect(() => historyBeginstamp(1_759_672_051, "1h")).toThrow(/MILLISECONDS/);
    expect(() => historyBeginstamp(new Date("nope"), "1h")).toThrow(TypeError);
  });
});

describe("getHistoricalSwapRates", () => {
  it("defaults to the production API and sends the route's exact params", async () => {
    const { client, urls, fetch } = setup(() => json({ data: [row()] }));
    expect(client.url).toBe(KAIROS_ENDPOINTS.production.api);
    const from = Date.UTC(2026, 9, 1, 12, 34, 56);
    await client.getHistoricalSwapRates({ chainId: 8453, marketId: MARKET, timeframe: "1h", from, tenor: 2592000 });
    const u = urls[0]!;
    expect(u.origin + u.pathname).toBe(`${KAIROS_ENDPOINTS.production.api}/historical_swap_rates`);
    expect([...u.searchParams.keys()]).toEqual(["market_id", "beginstamp", "network", "timeframe", "tenor"]);
    expect(u.searchParams.get("market_id")).toBe(MARKET.toLowerCase());
    expect(u.searchParams.get("beginstamp")).toBe("2026-10-01T12:00:00.000Z");
    expect(u.searchParams.get("network")).toBe("base");
    expect(u.searchParams.get("timeframe")).toBe("1h");
    expect(u.searchParams.get("tenor")).toBe("2592000");
    const init = (fetch.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.method).toBe("GET");
    expect(init.headers).toEqual({ accept: "application/json" }); // no content-type → no CORS preflight
  });

  it("maps chain ids to the API's network names and omits tenor when unset", async () => {
    const { client, urls } = setup(() => json({ data: [] }), "https://api.test/");
    await client.getHistoricalSwapRates({ chainId: 1, marketId: MARKET, timeframe: "5m", from: new Date() });
    await client.getHistoricalSwapRates({ chainId: 11155111, marketId: MARKET, timeframe: "5m", from: new Date() });
    expect(urls[0]!.href.startsWith("https://api.test/historical_swap_rates?")).toBe(true);
    expect(urls.map(u => u.searchParams.get("network"))).toEqual(["mainnet", "sepolia"]);
    expect(urls[0]!.searchParams.has("tenor")).toBe(false);
  });

  it("parses numbers, keeps signed values, and returns null (not 0) for missing/invalid", async () => {
    const { client } = setup(() =>
      json({
        data: [
          row(),
          row({ market_type: null, reference_rate: null, base_rate: "", risk_premium_rate: "abc", available_liquidity: undefined, swap_core_address: null }),
        ],
      }),
    );
    const res = await client.getHistoricalSwapRates({ chainId: 8453, marketId: MARKET, timeframe: "1d", from: Date.now() });
    const [a, b] = res.items;
    expect(a).toEqual({
      timestamp: Date.UTC(2026, 9, 1, 12) / 1000,
      marketId: MARKET.toLowerCase(),
      marketType: "buy_fix",
      referenceRate: 0.0416,
      baseRate: -0.002,
      riskPremiumRate: 0,
      tenor: 2592000,
      availableLiquidity: 12345.678,
      lpCollateral: 20000,
      network: "base",
      swapCoreAddress: "0xabcdef0123456789abcdef0123456789abcdef01",
    });
    expect(b).toMatchObject({ marketType: null, referenceRate: null, baseRate: null, riskPremiumRate: null, availableLiquidity: null, swapCoreAddress: null });
    expect(res.truncated).toBe(false);
  });

  it("flags a response at the row limit as truncated", async () => {
    const { client } = setup(() => json({ data: Array.from({ length: HISTORICAL_RATES_ROW_LIMIT }, () => row()) }));
    const res = await client.getHistoricalSwapRates({ chainId: 8453, marketId: MARKET, timeframe: "5m", from: Date.now() });
    expect(res.truncated).toBe(true);
  });

  it("treats the route's no-data 404 as empty, but other 404s and errors as ApiError", async () => {
    const { client } = setup(() => json({ error: "No historical swap rate data found", market_id: MARKET }, 404));
    await expect(
      client.getHistoricalSwapRates({ chainId: 8453, marketId: MARKET, timeframe: "1h", from: Date.now() }),
    ).resolves.toMatchObject({ items: [], truncated: false });

    const { client: c2 } = setup(() => new Response("Cannot GET /historical_swap_rates", { status: 404 }));
    await expect(
      c2.getHistoricalSwapRates({ chainId: 8453, marketId: MARKET, timeframe: "1h", from: Date.now() }),
    ).rejects.toMatchObject({ name: "ApiError", kind: "http", status: 404 });

    const { client: c3 } = setup(() => new Response("busy", { status: 503 }));
    const err = await c3.getHistoricalSwapRates({ chainId: 8453, marketId: MARKET, timeframe: "1h", from: Date.now() }).catch(e => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(503);

    const { client: c4 } = setup(() => {
      throw new TypeError("fetch failed");
    });
    await expect(
      c4.getHistoricalSwapRates({ chainId: 8453, marketId: MARKET, timeframe: "1h", from: Date.now() }),
    ).rejects.toMatchObject({ kind: "network" });
  });

  it("validates inputs before any request", async () => {
    const { client, fetch } = setup(() => json({ data: [] }));
    const base = { chainId: 8453 as const, marketId: MARKET, timeframe: "1h" as const, from: Date.now() };
    await expect(client.getHistoricalSwapRates({ ...base, marketId: "0x12&network=x" })).rejects.toThrow(TypeError);
    await expect(client.getHistoricalSwapRates({ ...base, timeframe: "15m" as never })).rejects.toThrow(TypeError);
    await expect(client.getHistoricalSwapRates({ ...base, tenor: -1 })).rejects.toThrow(TypeError);
    await expect(client.getHistoricalSwapRates({ ...base, chainId: 42161 as never })).rejects.toThrow(TypeError);
    expect(fetch).not.toHaveBeenCalled();
  });
});
