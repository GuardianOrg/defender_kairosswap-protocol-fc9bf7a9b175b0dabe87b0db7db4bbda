/**
 * Run: pnpm test:carry-trades
 */
import {
  LlamaPool,
  MIN_TVL_USD,
  PendleMarket,
  effectiveCarryPct,
  opportunitiesFromLlama,
  opportunitiesFromPendle,
  opportunityFromFunding,
} from "./carryTrades";

let failures = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
};

const pool = (over: Partial<LlamaPool>): LlamaPool => ({
  pool: "p",
  chain: "Ethereum",
  project: "x",
  symbol: "SUSDE",
  tvlUsd: MIN_TVL_USD * 10,
  apyBase: 8,
  apyReward: 0,
  ...over,
});

// --- DefiLlama ---
{
  const out = opportunitiesFromLlama([
    pool({ pool: "small", tvlUsd: MIN_TVL_USD * 2 }),
    pool({ pool: "deep", tvlUsd: MIN_TVL_USD * 50, apyBase: 7, apyReward: 1.5 }),
    pool({ pool: "thin", tvlUsd: MIN_TVL_USD / 2, apyBase: 30 }),
    pool({ pool: "otherchain", chain: "Arbitrum", tvlUsd: MIN_TVL_USD * 99 }),
    pool({ pool: "base", chain: "Base", tvlUsd: MIN_TVL_USD * 99 }),
  ]);
  const susde = out.find(o => o.id === "susde");
  eq(
    "sUSDe: picks the deepest mainnet pool (Base/other chains excluded)",
    susde?.url,
    "https://defillama.com/yields/pool/deep",
  );
  eq("sUSDe: prices on base APY", susde?.apyPct, 7);
  eq("sUSDe: rewards shown separately", susde?.rewardApyPct, 1.5);
  eq("symbol match is case-insensitive", opportunitiesFromLlama([pool({ symbol: "sUSDe" })]).length, 1);
  eq("falls back to apy when apyBase is null", opportunitiesFromLlama([pool({ apyBase: null, apy: 5 })])[0]?.apyPct, 5);
  eq(
    "fallback strips rewards from total apy",
    opportunitiesFromLlama([pool({ apyBase: null, apy: 10, apyReward: 8 })])[0]?.apyPct,
    2,
  );
  eq("no base and no total → no card", opportunitiesFromLlama([pool({ apyBase: null, apy: null })]).length, 0);
  eq("drops absurd APYs", opportunitiesFromLlama([pool({ apyBase: 400 })]).length, 0);
  eq("drops zero APYs", opportunitiesFromLlama([pool({ apyBase: 0 })]).length, 0);

  const lending = opportunitiesFromLlama([
    pool({ pool: "aave", symbol: "USDC", project: "aave-v3", apyBase: 9 }),
    pool({ pool: "morpho", symbol: "USDC", project: "morpho-blue", apyBase: 6 }),
    pool({ pool: "euler", symbol: "USDC", project: "euler-v2", apyBase: 7 }),
  ]);
  const bestUsdc = lending.find(o => o.id === "best-usdc-lending");
  eq("lending card: excludes venues outside the list (Aave funds the loan)", bestUsdc?.url.endsWith("/aave"), false);
  eq("lending card: picks the highest APY venue", bestUsdc?.url, "https://defillama.com/yields/pool/euler");
  eq("lending card: names the venue", bestUsdc?.name, "Best USDC lending market · euler-v2");
}

// --- Pendle ---
{
  const now = 1_790_000_000;
  const iso = (sec: number) => new Date(sec * 1000).toISOString();
  const m = (over: Partial<PendleMarket>): PendleMarket => ({
    name: "sUSDe",
    address: "0xABC",
    expiry: iso(now + 90 * 86400),
    details: { liquidity: MIN_TVL_USD * 4, impliedApy: 0.1 },
    ...over,
  });
  const out = opportunitiesFromPendle(
    [
      m({}),
      m({ name: "wstETH", address: "0x1" }),
      m({ address: "0x2", expiry: iso(now + 3 * 86400) }),
      m({ address: "0x3", details: { liquidity: 1, impliedApy: 0.2 } }),
    ],
    { id: 1, name: "Ethereum" },
    now,
  );
  eq("pendle: keeps only liquid, dollar, not-yet-maturing PTs", out.length, 1);
  eq("pendle: implied APY → percent", out[0]?.apyPct, 10);
  eq("pendle: flagged fixed", out[0]?.fixedYield, true);
  eq("pendle: implied APY is compounded", out[0]?.apyCompounded, true);
  eq("pendle: maturity in seconds", out[0]?.maturity, now + 90 * 86400);
  eq("pendle: id lowercases the address", out[0]?.id, "pendle-1-0xabc");
}

// --- Hyperliquid funding ---
{
  const hourly = 0.0000125; // ≈ 10.95% a year
  const o = opportunityFromFunding("BTC", [{ fundingRate: String(hourly) }, { fundingRate: hourly }]);
  eq("funding: annualized", Number(o?.apyPct.toFixed(4)), Number((hourly * 24 * 365 * 100).toFixed(4)));
  eq("funding: a simple annualized rate", o?.apyCompounded, false);
  eq("funding: negative gives no card", opportunityFromFunding("ETH", [{ fundingRate: "-0.00001" }]), null);
  eq("funding: empty gives no card", opportunityFromFunding("ETH", []), null);
}

{
  const DAY = 86400;
  const T = 90 * DAY;
  const now = 1_790_000_000;
  const simple = { apyCompounded: false };
  const net = (carryPct: number, notional: number, term: number) => (notional * carryPct * term) / (100 * 365 * DAY);
  const r4 = (n: number) => Number(n.toFixed(4));

  eq(
    "carry: simple rate, no maturity → plain spread",
    r4(effectiveCarryPct({ ...simple, apyPct: 9 }, 6.5, T, now)),
    2.5,
  );
  eq(
    "carry: PT maturing after the term earns the full term",
    r4(effectiveCarryPct({ ...simple, apyPct: 9, maturity: now + 2 * T }, 6.5, T, now)),
    2.5,
  );
  // Matures a third of the way in: earns 10% for 30 of 90 days (≈3.33%) against 6% for all 90.
  eq(
    "carry: PT maturing inside the term is cut at maturity",
    r4(effectiveCarryPct({ ...simple, apyPct: 10, maturity: now + T / 3 }, 6, T, now)),
    r4(10 / 3 - 6),
  );
  eq(
    "carry: already matured earns nothing",
    r4(effectiveCarryPct({ ...simple, apyPct: 10, maturity: now - 1 }, 6, T, now)),
    -6,
  );

  // Review example: 10% compounded APY for 30 days on $10k earns ≈ $78.64; a 9.8% simple borrow costs
  // ≈ $80.55 — a $1.90 loss, where linear pro-rating showed a $1.64 profit.
  const M = 30 * DAY;
  const pt = effectiveCarryPct({ apyCompounded: true, apyPct: 10, maturity: now + M }, 9.8, M, now);
  eq("carry: compounded APY converted over the period (loss)", Number(net(pt, 10_000, M).toFixed(2)), -1.9);
  eq("carry: compounded APY is not profitable here", pt > 0, false);
  eq(
    "carry: compounded over a full year equals the APY",
    r4(effectiveCarryPct({ apyCompounded: true, apyPct: 10 }, 6, 365 * DAY, now)),
    4,
  );
}

if (failures) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
console.log("All carryTrades tests passed");
