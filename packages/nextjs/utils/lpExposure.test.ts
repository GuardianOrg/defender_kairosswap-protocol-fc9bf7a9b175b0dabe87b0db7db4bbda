/**
 * Run: pnpm test:lp-exposure
 */
import {
  ExposurePool,
  ExposureSwap,
  ONE_BP,
  SECONDS_PER_YEAR,
  computeLpExposure,
  hedgePlan,
  netAt,
  poolProfile,
  profileDv01,
  sharesToReachOwnership,
  sumProfiles,
} from "./lpExposure";

let failures = 0;
const close = (name: string, got: number, want: number, tol = 1e-9) => {
  const ok = Math.abs(got - want) <= tol;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${got}, want ${want}`);
};
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
};

const DAY = 86_400;
const NOW = 1_700_000_000;
const RATE = "0xaave-usdc-borrow";

const fixedPool = (over: Partial<ExposurePool> = {}): ExposurePool => ({
  marketId: "fixed-30d",
  rateKey: RATE,
  rateType: 0,
  share: 1,
  ...over,
});
const floatPool = (over: Partial<ExposurePool> = {}): ExposurePool => ({
  marketId: "float-30d",
  rateKey: RATE,
  rateType: 1,
  share: 1,
  ...over,
});
const swap = (marketId: string, notional: number, daysLeft: number, term = 30): ExposureSwap => ({
  marketId,
  notional,
  // entered so that maturity = NOW + daysLeft days
  entryTimestamp: NOW + daysLeft * DAY - term * DAY,
  swapTerm: term * DAY,
});

// --- one position: sensitivity = sign × notional × remaining days, entry rates irrelevant ---
{
  const profile = poolProfile(fixedPool(), [swap("fixed-30d", 1_000_000, 10)], NOW);
  eq("single swap profile", profile, [
    { t: NOW, net: -1_000_000 },
    { t: NOW + 10 * DAY, net: 0 },
  ]);
  close("single swap DV01", profileDv01(profile), (-1_000_000 * 10 * DAY * ONE_BP) / SECONDS_PER_YEAR);
  close("single swap DV01 in dollars", profileDv01(profile), -2.7397260274, 1e-6);
}

// --- Cumulative convention: accrued index growth scales the sensitivity ---
{
  const profile = poolProfile(fixedPool(), [{ ...swap("fixed-30d", 1_000, 10), growth: 1.02 }], NOW);
  eq("growth-weighted profile", profile, [
    { t: NOW, net: -1_020 },
    { t: NOW + 10 * DAY, net: 0 },
  ]);
}

// --- matured swaps are ignored; share scales everything ---
{
  const profile = poolProfile(fixedPool({ share: 0.25 }), [swap("fixed-30d", 400, 5), swap("fixed-30d", 999, -1)], NOW);
  eq("share-weighted, matured dropped", profile, [
    { t: NOW, net: -100 },
    { t: NOW + 5 * DAY, net: 0 },
  ]);
}

// --- same-maturity swaps collapse into one step ---
{
  const profile = poolProfile(floatPool(), [swap("float-30d", 100, 7), swap("float-30d", 50, 7)], NOW);
  eq("same maturity merges", profile, [
    { t: NOW, net: 150 },
    { t: NOW + 7 * DAY, net: 0 },
  ]);
}

// --- two pools, same rate: an LP in both nets ---
{
  const out = computeLpExposure(
    [fixedPool(), floatPool()],
    [swap("fixed-30d", 1_000, 10), swap("float-30d", 1_000, 10)],
    NOW,
  );
  eq("one rate bucket", out.rates.length, 1);
  close("perfect net now", out.rates[0].netNow, 0);
  close("perfect net DV01", out.rates[0].dv01, 0);
  close(
    "gross shows what did not offset",
    out.rates[0].grossDv01,
    (2 * (1_000 * 10 * DAY * ONE_BP)) / SECONDS_PER_YEAR,
  );
}

// --- cross-tenor: a 30d position cannot net a 90d position beyond day 30 ---
{
  const out = computeLpExposure(
    [fixedPool(), floatPool({ marketId: "float-90d" })],
    [swap("fixed-30d", 1_000, 30), swap("float-90d", 1_000, 90, 90)],
    NOW,
  );
  const r = out.rates[0];
  eq("profile steps: flat then long-only then zero", r.profile, [
    { t: NOW, net: 0 },
    { t: NOW + 30 * DAY, net: 1_000 },
    { t: NOW + 90 * DAY, net: 0 },
  ]);
  close("DV01 = only the unhedged 60 days", r.dv01, (1_000 * 60 * DAY * ONE_BP) / SECONDS_PER_YEAR);
  close("netAt before day 30", netAt(r.profile, NOW + 10 * DAY), 0);
  close("netAt after day 30", netAt(r.profile, NOW + 40 * DAY), 1_000);
  close("netAt after maturity", netAt(r.profile, NOW + 100 * DAY), 0);
}

// --- different rates do not net: gross vs net-if-together ---
{
  const other = "0xmorpho-cbbtc-usdc";
  const out = computeLpExposure(
    [fixedPool(), floatPool({ marketId: "float-other", rateKey: other })],
    [swap("fixed-30d", 1_000, 10), swap("float-other", 1_000, 10)],
    NOW,
  );
  eq("two rate buckets", out.rates.map(r => r.rateKey).sort(), [RATE, other].sort());
  const one = (1_000 * 10 * DAY * ONE_BP) / SECONDS_PER_YEAR;
  close("gross across rates", out.grossDv01, 2 * one);
  close("net-if-together across rates", out.netIfTogetherDv01, 0);
}

// --- sumProfiles handles disjoint breakpoints ---
{
  const a = [
    { t: 0, net: 10 },
    { t: 100, net: 0 },
  ];
  const b = [
    { t: 0, net: -4 },
    { t: 50, net: 0 },
  ];
  eq("sum of step profiles", sumProfiles([a, b]), [
    { t: 0, net: 6 },
    { t: 50, net: 10 },
    { t: 100, net: 0 },
  ]);
}

// --- pool with no open swaps: present, zero everywhere ---
{
  const out = computeLpExposure([fixedPool()], [], NOW);
  eq("empty pool row", out.rates[0].pools[0].openSwaps, 0);
  close("empty pool DV01", out.rates[0].dv01, 0);
  eq("empty profile is a single zero point", out.rates[0].profile, [{ t: NOW, net: 0 }]);
}

// --- hedge plan: reachable when the other pool has enough open notional ---
{
  // LP owns 10% of a fixed pool with 1,000 open and 10% of a floating pool with 5,000 open.
  const out = computeLpExposure(
    [fixedPool({ share: 0.1 }), floatPool({ share: 0.1 })],
    [swap("fixed-30d", 1_000, 10), swap("float-30d", 5_000, 10)],
    NOW,
  );
  const plan = hedgePlan(out.rates[0])!;
  // Bigger side is the floating one (500 vs 100); target = fixed pool; needs 500/1000 = 50% ownership.
  eq("hedge target is the smaller side's pool", plan.targetMarketId, "fixed-30d");
  close("required ownership", plan.requiredShare, 0.5);
  eq("reachable", plan.reachable, true);
  close("max hedged = 1 when reachable", plan.maxHedged, 1);
  close("hedged now = 1 - 400/600", plan.hedgedNow, 1 - 400 / 600);
  close("shares to go from 10% to 50% of 1000 shares", sharesToReachOwnership(100, 1_000, 0.5), 800);
}

// --- hedge plan: capped by the other pool's open notional ---
{
  const out = computeLpExposure(
    [fixedPool({ share: 0.5 }), floatPool({ share: 0.1 })],
    [swap("fixed-30d", 10_000, 10), swap("float-30d", 2_000, 10)],
    NOW,
  );
  const plan = hedgePlan(out.rates[0])!;
  // Fixed side: 5,000; floating pool fully owned gives only 2,000 → 250% ownership needed.
  close("required ownership > 1", plan.requiredShare, 2.5);
  eq("not reachable", plan.reachable, false);
  // Hedged statistic with the floating pool fully owned: net 3000, gross 7000 → 1 − 3/7.
  close("max hedged = 1 - 3000/7000", plan.maxHedged, 1 - 3000 / 7000);
  eq("infinite shares past 100%", sharesToReachOwnership(1, 10, 1) === Infinity, true);
}

// --- hedge plan: exactly 100% ownership needed → not reachable by any finite deposit ---
{
  // Fixed side fully owned (1,000) against 10% of a floating pool with 1,000 open: the floating pool
  // fully owned would exactly match, so required ownership is 100% and no finite deposit reaches it.
  const out = computeLpExposure(
    [fixedPool({ share: 1 }), floatPool({ share: 0.1 })],
    [swap("fixed-30d", 1_000, 10), swap("float-30d", 1_000, 10)],
    NOW,
  );
  const plan = hedgePlan(out.rates[0])!;
  close("required ownership is exactly 1", plan.requiredShare, 1);
  eq("exactly 100% → not reachable", plan.reachable, false);
  close("max hedged = 1 at full ownership", plan.maxHedged, 1);
}

// --- hedge plan: other pool funded but empty → required ownership is infinite, flagged not reachable ---
{
  const out = computeLpExposure(
    [fixedPool({ share: 0.2 }), floatPool({ share: 0.3 })],
    [swap("fixed-30d", 1_000, 10)],
    NOW,
  );
  const plan = hedgePlan(out.rates[0])!;
  eq("empty target pool → not reachable", plan.reachable, false);
  eq("empty target pool → infinite ownership", plan.requiredShare === Infinity, true);
  close("empty target pool → max hedged 0", plan.maxHedged, 0);
}

// --- hedge plan: undefined for one pool ---
{
  const out = computeLpExposure([fixedPool()], [swap("fixed-30d", 1_000, 10)], NOW);
  eq("no plan with one pool", hedgePlan(out.rates[0]), null);
}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall passed");
