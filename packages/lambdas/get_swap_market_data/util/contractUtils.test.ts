import { formatUnits } from "viem";

// ── Mocks ──────────────────────────────────────────────────────────────────
// Avoid real RPC health probes; the Views drift guard (#931) is a no-op here —
// the fake client's core() always reports the expected SwapCore.
jest.mock("../../shared", () => ({
  pickHealthyRpcUrl: jest.fn(async () => ({ url: "http://mock", tier: 0 })),
  resolveRpcUrls: jest.fn(() => ["http://mock", "http://mock-fallback"]),
  assertViewsBoundToCore: jest.fn(),
}));

// Hold the fake client the mocked createPublicClient returns. Name is
// `mock`-prefixed so jest allows referencing it inside the factory.
let mockClient: any;
jest.mock("viem", () => {
  const actual = jest.requireActual("viem");
  return { ...actual, createPublicClient: jest.fn(() => mockClient) };
});

const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const ZERO = "0x0000000000000000000000000000000000000000";

// Mirror of contractUtils.calculateAvailableLiquidity for expected-value checks.
const SECONDS_IN_YEAR_WAD = 31_536_000n;
const MIN_RATE_WAD = 10n ** 14n;
function expectedLiquidity(pool: bigint, rate: bigint, term: bigint, lev: bigint): bigint {
  if (pool === 0n || term === 0n) return 0n;
  const abs = rate < 0n ? -rate : rate;
  const eff = abs < MIN_RATE_WAD ? MIN_RATE_WAD : abs;
  return ((pool * lev) / eff) * SECONDS_IN_YEAR_WAD / term;
}

// Build a 21-slot markets() tuple matching the SWAP_CORE_ABI field order.
function marketsTuple(opts: {
  baseOracle: string;
  refOracle: string;
  token: string;
  leverage: bigint;
  swapTerm: bigint;
  rateType: number;
  premiumOracle: string;
}) {
  const a: any[] = new Array(21).fill(0n);
  a[0] = opts.baseOracle;
  a[1] = opts.refOracle;
  a[2] = opts.token;
  a[3] = opts.leverage;
  a[4] = opts.swapTerm;
  a[5] = opts.rateType;
  a[19] = opts.premiumOracle;
  return a;
}

const ok = (result: any) => ({ status: "success", result });
const fail = (error = new Error("revert")) => ({ status: "failure", error });

// A fake client whose multicall dispatches per-call (order-independent), so the
// production code's index/slice math is what's under test. `failFn` lets a test
// force specific calls to fail.
function makeClient(opts: {
  marketIds: string[];
  markets: Record<string, ReturnType<typeof marketsTuple>>;
  poolMetrics: Record<string, readonly bigint[]>;
  available: Record<string, bigint>;
  refRate: Record<string, readonly [bigint, boolean]>;
  baseRate: Record<string, readonly [bigint, boolean]>; // keyed by oracle addr
  premium: Record<string, readonly [bigint, boolean]>; // keyed by oracle addr
  decimals: Record<string, number>; // keyed by addr
  convention: Record<string, number>; // keyed by reference oracle addr: 0 = Cumulative, 1 = SpotRate
  // A cumulative reference oracle's index at the head and at the block 15 minutes back.
  liveIndex?: Record<string, { now: readonly [bigint, boolean]; past: readonly [bigint, boolean] }>;
  failFn?: (c: any) => boolean;
}) {
  return {
    chain: { contracts: { multicall3: { address: MULTICALL3 } } },
    getBlockNumber: jest.fn(async () => LATEST),
    readContract: jest.fn(async ({ functionName }: any) => {
      if (functionName === "getAllMarketIds") return opts.marketIds;
      // Views drift guard (#931): report the expected bound SwapCore.
      if (functionName === "core") return contract.address;
      throw new Error(`unexpected readContract ${functionName}`);
    }),
    multicall: jest.fn(async ({ contracts, blockNumber }: any) => {
      const atNow = blockNumber === LATEST;
      return (contracts as any[]).map((c) => {
        if (opts.failFn?.(c)) return fail();
        const id = c.args?.[0];
        switch (c.functionName) {
          case "getOracleIndexData":
            return ok([0n, 0n, opts.convention[id], 0n]);
          case "getCurrentBlockTimestamp":
            return ok(atNow ? NOW_TS : PAST_TS);
          case "getCumulativeIndex": {
            const index = opts.liveIndex?.[c.address];
            return index ? ok(atNow ? index.now : index.past) : fail();
          }
          case "markets":
            return ok(opts.markets[id]);
          case "getPoolMetrics":
            return ok(opts.poolMetrics[id]);
          case "totalLPAvailableCollateral":
            return ok(opts.available[id]);
          case "viewCurrentReferenceRate":
            return ok(opts.refRate[id]);
          case "getRateByTenor":
            return ok(opts.baseRate[c.address]);
          case "getRate":
            return ok(opts.premium[c.address]);
          case "decimals":
            return ok(opts.decimals[c.address]);
          default:
            return fail(new Error(`unexpected ${c.functionName}`));
        }
      });
    }),
  };
}

// Block reads for the live-index path: the head, and 15 minutes (450 Base blocks) back.
const LATEST = 1_000n;
const NOW_TS = 1_800_000_900n;
const PAST_TS = 1_800_000_000n;
const IDX_PAST = 1_160_000_000_000_000_000_000_000_000n;
const IDX_NOW = 1_160_001_000_000_000_000_000_000_000n;
const liveRate = (now: bigint, past: bigint, elapsed: number) =>
  (Math.log1p(Number(now - past) / Number(past)) * (365 * 24 * 3600)) / elapsed;

const BASE_A = "0x000000000000000000000000000000000000bAAA";
const BASE_B = "0x000000000000000000000000000000000000bBBB";
const REF_A = "0x000000000000000000000000000000000000rEfA".toLowerCase().padEnd(42, "0");
const REF_B = "0x000000000000000000000000000000000000rEfB".toLowerCase().padEnd(42, "0");
const TOKEN = "0x0000000000000000000000000000000000000Aaa"; // shared by both markets
const PREM_A = "0x000000000000000000000000000000000000PrmA".toLowerCase().padEnd(42, "0");
const ID_A = "0x" + "aa".repeat(32);
const ID_B = "0x" + "bb".repeat(32);

const contract = { address: "0xD8F2639cEf2602D63f27596DfD6Dfb3Fc4Eb8f96", network: "base", rpcUrl: "" };

function baseFixture() {
  return {
    marketIds: [ID_A, ID_B],
    markets: {
      [ID_A]: marketsTuple({
        baseOracle: BASE_A,
        refOracle: REF_A,
        token: TOKEN,
        leverage: 5_000000000000000000n, // 5 WAD
        swapTerm: 2592000n, // 30d
        rateType: 0, // buy_fix
        premiumOracle: PREM_A,
      }),
      [ID_B]: marketsTuple({
        baseOracle: BASE_B,
        refOracle: REF_B,
        token: TOKEN,
        leverage: 1_000000000000000000n, // 1 WAD
        swapTerm: 7776000n, // 90d
        rateType: 1, // buy_var
        premiumOracle: ZERO, // no risk premium
      }),
    },
    poolMetrics: {
      [ID_A]: [0n, 1_000_000_000n, 0n] as const, // 1000 @ 6dp
      [ID_B]: [0n, 250_000_000n, 0n] as const, // 250 @ 6dp
    },
    available: { [ID_A]: 500_000_000n, [ID_B]: 100_000_000n },
    refRate: {
      [ID_A]: [30_000_000_000_000_000n, true] as const, // 0.03
      [ID_B]: [40_000_000_000_000_000n, true] as const, // 0.04
    },
    baseRate: {
      [BASE_A]: [50_000_000_000_000_000n, true] as const, // 0.05
      [BASE_B]: [60_000_000_000_000_000n, true] as const, // 0.06
    },
    premium: { [PREM_A]: [10_000_000_000_000_000n, true] as const }, // 0.01
    decimals: { [BASE_A]: 18, [BASE_B]: 18, [TOKEN]: 6, [PREM_A]: 18 },
    // Spot oracles: the reference rate is Views'.
    convention: { [REF_A]: 1, [REF_B]: 1 } as Record<string, number>,
  };
}

describe("fetchAllMarketData (multicall)", () => {
  beforeEach(() => {
    jest.resetModules(); // fresh module-level decimalsCache per test
  });

  it("returns one correctly-decoded row per market and dedupes decimals", async () => {
    const fx = baseFixture();
    mockClient = makeClient(fx);
    const { fetchAllMarketData } = require("./contractUtils");

    const rows = await fetchAllMarketData(contract);

    expect(rows).toHaveLength(2);
    const a = rows.find((r: any) => r.market_id === ID_A);
    const b = rows.find((r: any) => r.market_id === ID_B);

    expect(a).toMatchObject({
      market_type: "buy_fix",
      tenor: 2592000,
      network: "base",
      reference_rate: "0.03",
      base_rate: "0.05",
      risk_premium_rate: "0.01",
      lp_collateral: "1000",
    });
    expect(a.available_liquidity).toBe(
      formatUnits(expectedLiquidity(500_000_000n, 50_000_000_000_000_000n, 2592000n, 5_000000000000000000n), 6),
    );

    expect(b).toMatchObject({
      market_type: "buy_var",
      tenor: 7776000,
      reference_rate: "0.04",
      base_rate: "0.06",
      risk_premium_rate: "0", // no premium oracle
      lp_collateral: "250",
    });

    // Exactly 2 multicalls (Phase A + Phase B). TOKEN shared → decimals fetched once.
    expect(mockClient.multicall).toHaveBeenCalledTimes(2);
    const phaseB = mockClient.multicall.mock.calls[1][0].contracts;
    const decimalsCalls = phaseB.filter((c: any) => c.functionName === "decimals");
    const decimalsAddrs = decimalsCalls.map((c: any) => c.address);
    expect(decimalsAddrs).toHaveLength(new Set(decimalsAddrs).size); // no dupes
    // Unique addresses only: BASE_A, TOKEN, PREM_A (market A) + BASE_B (market B);
    // TOKEN is shared and must not be requested twice.
    expect(decimalsCalls).toHaveLength(4);
  });

  it("stores null for invalid oracle reads instead of a 0 sentinel", async () => {
    const fx = baseFixture();
    // Rates are signed — 0 is a real value, so invalidity must map to null.
    fx.refRate[ID_A] = [0n, false] as const; // invalid reference read
    fx.baseRate[BASE_B] = [0n, false] as const; // invalid base read
    fx.premium[PREM_A] = [10_000_000_000_000_000n, false] as const; // invalid premium read
    mockClient = makeClient(fx);
    const { fetchAllMarketData } = require("./contractUtils");

    const rows = await fetchAllMarketData(contract);
    const a = rows.find((r: any) => r.market_id === ID_A);
    const b = rows.find((r: any) => r.market_id === ID_B);

    // A: reference + premium invalid → null; base still valid.
    expect(a).toMatchObject({ reference_rate: null, base_rate: "0.05", risk_premium_rate: null });
    // B: base invalid → null; reference still valid; no premium oracle → genuine "0".
    expect(b).toMatchObject({ reference_rate: "0.04", base_rate: null, risk_premium_rate: "0" });
  });

  it("skips a market whose Phase A read fails, keeps the rest", async () => {
    const fx = baseFixture();
    mockClient = makeClient({
      ...fx,
      failFn: (c) => c.functionName === "getPoolMetrics" && c.args?.[0] === ID_B,
    });
    const { fetchAllMarketData } = require("./contractUtils");

    const rows = await fetchAllMarketData(contract);
    expect(rows).toHaveLength(1);
    expect(rows[0].market_id).toBe(ID_A);
  });

  it("skips a market whose risk-premium read fails", async () => {
    const fx = baseFixture();
    mockClient = makeClient({
      ...fx,
      failFn: (c) => c.functionName === "getRate" && c.address === PREM_A,
    });
    const { fetchAllMarketData } = require("./contractUtils");

    const rows = await fetchAllMarketData(contract);
    // A (premium failed) skipped; B has no premium and survives.
    expect(rows.map((r: any) => r.market_id)).toEqual([ID_B]);
  });

  it("takes a cumulative market's reference rate from its oracle's live index, not Views", async () => {
    const fx = baseFixture();
    fx.convention[REF_A] = 0; // Cumulative
    mockClient = makeClient({
      ...fx,
      liveIndex: { [REF_A]: { now: [IDX_NOW, true], past: [IDX_PAST, true] } },
    });
    const { fetchAllMarketData } = require("./contractUtils");

    const rows = await fetchAllMarketData(contract);
    const a = rows.find((r: any) => r.market_id === ID_A);
    const b = rows.find((r: any) => r.market_id === ID_B);

    // A ignores Views' 0.03 for the index's growth over the last 15 minutes; B (spot) keeps Views'.
    expect(a.reference_rate).toBe(liveRate(IDX_NOW, IDX_PAST, 900).toFixed(18));
    expect(b.reference_rate).toBe("0.04");
    // Phase C reads only the cumulative oracle, at the head and 450 Base blocks back.
    const phaseC = mockClient.multicall.mock.calls.filter((c: any) => c[0].blockNumber !== undefined);
    expect(phaseC.map((c: any) => Number(c[0].blockNumber)).sort((x: number, y: number) => x - y)).toEqual([
      Number(LATEST - 450n),
      Number(LATEST),
    ]);
    for (const call of phaseC) {
      const indexReads = call[0].contracts.filter((c: any) => c.functionName === "getCumulativeIndex");
      expect(indexReads.map((c: any) => c.address)).toEqual([REF_A]);
    }
  });

  it("asks each reference oracle's convention once, then caches it", async () => {
    const fx = baseFixture();
    // Both markets of a pair share one reference oracle.
    fx.markets[ID_B][1] = REF_A;
    mockClient = makeClient(fx);
    const { fetchAllMarketData } = require("./contractUtils");

    await fetchAllMarketData(contract);
    const conventionReads = (n: number) =>
      mockClient.multicall.mock.calls[n][0].contracts.filter((c: any) => c.functionName === "getOracleIndexData");
    expect(conventionReads(1).map((c: any) => c.args[0])).toEqual([REF_A]);

    await fetchAllMarketData(contract);
    expect(conventionReads(3)).toEqual([]);
  });

  it("stores a null reference rate, keeping the row, when the live index read fails", async () => {
    const fx = baseFixture();
    fx.convention[REF_A] = 0;
    mockClient = makeClient(fx); // no liveIndex for REF_A: its getCumulativeIndex fails
    const { fetchAllMarketData } = require("./contractUtils");

    const rows = await fetchAllMarketData(contract);
    const a = rows.find((r: any) => r.market_id === ID_A);
    // Not Views' smoothed 0.03: an unknown rate is NULL, and the rest of the row still lands.
    expect(a).toMatchObject({ reference_rate: null, base_rate: "0.05", risk_premium_rate: "0.01" });
  });

  it("stores a null reference rate when the oracle's convention can't be read", async () => {
    const fx = baseFixture();
    mockClient = makeClient({
      ...fx,
      failFn: (c) => c.functionName === "getOracleIndexData" && c.args?.[0] === REF_A,
    });
    const { fetchAllMarketData } = require("./contractUtils");

    const rows = await fetchAllMarketData(contract);
    expect(rows.find((r: any) => r.market_id === ID_A).reference_rate).toBeNull();
    expect(rows.find((r: any) => r.market_id === ID_B).reference_rate).toBe("0.04");
  });

  it("returns empty when Multicall3 is unavailable on the chain", async () => {
    const fx = baseFixture();
    mockClient = makeClient(fx);
    mockClient.chain = { contracts: {} }; // no multicall3
    const { fetchAllMarketData } = require("./contractUtils");

    const rows = await fetchAllMarketData(contract);
    expect(rows).toEqual([]);
    expect(mockClient.multicall).not.toHaveBeenCalled();
  });
});

describe("fetchIndexSourceData", () => {
  const SOURCE = "0xFed87a9228C00FeDc118EEdF916F66d3d9D48dcA";

  // Answers each multicall by the block it reads at: LATEST, or the block 450 Base blocks back.
  function makeIndexClient(index: { now: readonly [bigint, boolean]; past: readonly [bigint, boolean] }) {
    return {
      chain: { contracts: { multicall3: { address: MULTICALL3 } } },
      getBlockNumber: jest.fn(async () => LATEST),
      multicall: jest.fn(async ({ contracts, blockNumber }: any) => {
        const atNow = blockNumber === LATEST;
        return (contracts as any[]).map((c) =>
          c.functionName === "getCurrentBlockTimestamp"
            ? ok(atNow ? NOW_TS : PAST_TS)
            : ok(atNow ? index.now : index.past),
        );
      }),
    };
  }

  beforeEach(() => {
    jest.resetModules();
  });

  it("stores the index's 15-minute rate as Views would, keyed by the source address", async () => {
    mockClient = makeIndexClient({ now: [IDX_NOW, true], past: [IDX_PAST, true] });
    const { fetchIndexSourceData } = require("./contractUtils");

    const rows = await fetchIndexSourceData([{ network: "base", address: SOURCE }]);

    const blocks = mockClient.multicall.mock.calls.map((c: any) => Number(c[0].blockNumber)).sort((a: number, b: number) => a - b);
    expect(blocks).toEqual([Number(LATEST - 450n), Number(LATEST)]);
    const expected = liveRate(IDX_NOW, IDX_PAST, 900);
    expect(rows).toEqual([
      {
        market_id: SOURCE.toLowerCase(),
        market_type: null,
        network: "base",
        swap_core_address: SOURCE.toLowerCase(),
        tenor: 0,
        reference_rate: expected.toFixed(18),
        base_rate: null,
        risk_premium_rate: null,
        available_liquidity: "0",
        lp_collateral: "0",
      },
    ]);
  });

  it("stores a null rate when a read is invalid or the index didn't grow", async () => {
    for (const index of [
      { now: [IDX_NOW, false], past: [IDX_PAST, true] },
      { now: [IDX_PAST, true], past: [IDX_PAST, true] },
    ] as const) {
      jest.resetModules();
      mockClient = makeIndexClient(index);
      const { fetchIndexSourceData } = require("./contractUtils");
      const rows = await fetchIndexSourceData([{ network: "base", address: SOURCE }]);
      expect(rows).toHaveLength(1);
      expect(rows[0].reference_rate).toBeNull();
    }
  });

  it("skips the source when a read fails", async () => {
    mockClient = makeIndexClient({ now: [IDX_NOW, true], past: [IDX_PAST, true] });
    mockClient.multicall = jest.fn(async ({ contracts }: any) =>
      (contracts as any[]).map((c) => (c.functionName === "getCurrentBlockTimestamp" ? ok(NOW_TS) : fail())),
    );
    const { fetchIndexSourceData } = require("./contractUtils");

    expect(await fetchIndexSourceData([{ network: "base", address: SOURCE }])).toEqual([]);
  });
});

describe("fetchFundingHours", () => {
  const FEED = "0x037c26656c63008EfdF18712E284BeD95fd31014";
  const source = { network: "base", address: FEED };
  const HOUR_MS = 3600 * 1000;
  // 0.00125% and -0.0005% an hour, in WAD.
  const UP = 12_500_000_000_000n;
  const DOWN = -5_000_000_000_000n;

  // A feed reporting `rates` (by hour) from `firstHour`: its running total, unavailable before then.
  function makeFundingClient(firstHour: number, rates: bigint[]) {
    const totals = new Map<number, bigint>();
    rates.reduce((sum, rate, i) => {
      totals.set(firstHour + i, sum + rate);
      return sum + rate;
    }, 0n);
    const latest = rates.length === 0 ? 0 : firstHour + rates.length - 1;
    return {
      chain: { contracts: { multicall3: { address: MULTICALL3 } } },
      readContract: jest.fn(async ({ functionName }: any) => {
        if (functionName === "latestFundingHour") return BigInt(latest);
        throw new Error(`unexpected ${functionName}`);
      }),
      multicall: jest.fn(async ({ contracts }: any) =>
        (contracts as any[]).map((c) => {
          const total = totals.get(Number(c.args[0]));
          return total === undefined ? [0n, false] : [total, true];
        }),
      ),
    };
  }

  beforeEach(() => {
    jest.resetModules();
  });

  it("writes each hour after the last stored one, annualized exactly and stamped at its settlement", async () => {
    mockClient = makeFundingClient(500_000, [UP, UP, DOWN, UP]);
    const { fetchFundingHours } = require("./contractUtils");

    const rows = await fetchFundingHours(source, 500_001);

    expect(rows.map((r: any) => [r.timestamp.getTime() / HOUR_MS, r.reference_rate])).toEqual([
      [500_002, "-0.0438"],
      [500_003, "0.1095"],
    ]);
    expect(rows[0]).toMatchObject({
      market_id: FEED.toLowerCase(),
      market_type: null,
      network: "base",
      swap_core_address: FEED.toLowerCase(),
      tenor: 0,
      timeframe: "1h",
      base_rate: null,
      risk_premium_rate: null,
    });
  });

  it("writes only the latest hour when none is stored, and nothing when no hour is new", async () => {
    mockClient = makeFundingClient(500_000, [UP, DOWN]);
    const { fetchFundingHours } = require("./contractUtils");

    const first = await fetchFundingHours(source, undefined);
    expect(first.map((r: any) => r.timestamp.getTime() / HOUR_MS)).toEqual([500_001]);
    expect(await fetchFundingHours(source, 500_001)).toEqual([]);
  });

  it("caps a run at the latest MAX_FUNDING_HOURS_PER_RUN hours", async () => {
    mockClient = makeFundingClient(500_000, Array(100).fill(UP));
    const { fetchFundingHours, MAX_FUNDING_HOURS_PER_RUN } = require("./contractUtils");

    const rows = await fetchFundingHours(source, 500_000);

    expect(rows).toHaveLength(MAX_FUNDING_HOURS_PER_RUN);
    expect(rows[rows.length - 1].timestamp.getTime() / HOUR_MS).toBe(500_099);
  });

  it("skips the first reported hour, which has no hour before it, and a feed yet to report", async () => {
    mockClient = makeFundingClient(500_000, [UP, UP]);
    let { fetchFundingHours } = require("./contractUtils");
    const rows = await fetchFundingHours(source, 499_990);
    expect(rows.map((r: any) => r.timestamp.getTime() / HOUR_MS)).toEqual([500_001]);

    jest.resetModules();
    mockClient = makeFundingClient(500_000, []);
    ({ fetchFundingHours } = require("./contractUtils"));
    expect(await fetchFundingHours(source, undefined)).toEqual([]);
    expect(mockClient.multicall).not.toHaveBeenCalled();
  });
});
