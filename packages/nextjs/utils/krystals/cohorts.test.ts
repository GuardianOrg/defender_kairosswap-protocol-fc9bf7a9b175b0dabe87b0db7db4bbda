/**
 * Run: pnpm test:krystals
 */
import { type KrystalMintRow, compareCohorts, distribution, mintSources } from "./cohorts";

let failures = 0;
const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = show(got) === show(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${show(got)}, want ${show(want)}`);
};
const near = (name: string, got: number, want: number, eps = 1e-9) => {
  const ok = Math.abs(got - want) <= eps;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${got}, want ${want}`);
};

const K = 10n ** 18n;

// ── distribution ────────────────────────────────────────────────────────────────────────────────
{
  const d = distribution([1n * K, 2n * K, 3n * K, 4n * K, 0n]);
  eq("zero balances are not holders", d.count, 4);
  eq("total", d.total, 10n * K);
  eq("median (nearest rank)", d.median, 2n * K);
  eq("p90", d.p90, 4n * K);
  eq("max", d.max, 4n * K);
  near("top 10 hold everything when there are 4", d.top10Share, 1);
  near("gini of 1,2,3,4", d.gini, 0.25);
}
{
  const even = distribution(Array.from({ length: 20 }, () => 5n * K));
  near("gini of an even split is 0", even.gini, 0);
  near("top 10 of 20 equal holders hold half", even.top10Share, 0.5);
  const one = distribution([7n * K]);
  near("a single holder has gini 0", one.gini, 0);
  eq("empty", distribution([]), { count: 0, total: 0n, median: 0n, p90: 0n, max: 0n, top10Share: 0, gini: 0 });
}

// ── mintSources ─────────────────────────────────────────────────────────────────────────────────
{
  const mints: KrystalMintRow[] = [
    { to: "0xA", amount: 5n * K, reason: "Swap completion reward", isBatch: false, timestamp: 100 },
    { to: "0xa", amount: 1n * K, reason: "Swap completion reward", isBatch: false, timestamp: 300 },
    { to: "0xB", amount: 2n * K, reason: "Swap completion reward", isBatch: false, timestamp: 200 },
    { to: "0xC", amount: 20n * K, reason: "x2", isBatch: true, timestamp: 400 },
    { to: "0xD", amount: 20n * K, reason: "x2", isBatch: true, timestamp: 400 },
  ];
  eq(
    "grouped by reason and batch, largest first, wallets case-insensitive",
    mintSources(mints).map(s => [s.reason, s.isBatch, s.mints, s.wallets, s.total, s.firstAt, s.lastAt]),
    [
      ["x2", true, 2, 2, 40n * K, 400, 400],
      ["Swap completion reward", false, 3, 2, 8n * K, 100, 300],
    ],
  );
}

// ── compareCohorts ──────────────────────────────────────────────────────────────────────────────
{
  const beta = new Map([
    ["0xaaa", 100n * K],
    ["0xbbb", 300n * K],
    ["0xteam", 1_000n * K],
  ]);
  const s0 = new Map([
    ["0xbbb", 500n * K],
    ["0xccc", 9_500n * K],
  ]);
  const c = compareCohorts(beta, s0, 10, new Set(["0xteam"]));
  eq("beta excludes insiders", [c.beta.count, c.beta.total], [2, 400n * K]);
  eq("season 0 totals", [c.season0.count, c.season0.total], [2, 10_000n * K]);
  eq("overlap", c.overlap, ["0xbbb"]);
  near("beta share after a 1:1 Season 0 mint", c.betaShareAfterSeason0, 400 / 10_400);
  near("collateral-days to match the median beta wallet at 10/day", c.collateralDaysToMatchMedianBeta, 10);
}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall cohort tests passed");
