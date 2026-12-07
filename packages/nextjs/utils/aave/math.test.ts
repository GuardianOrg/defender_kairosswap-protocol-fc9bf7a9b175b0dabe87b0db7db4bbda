/**
 * Run: pnpm test:aave-math
 */
import {
  EMPTY_ACCOUNT,
  aprToApy,
  aprToTermRate,
  ceilToDecimalsString,
  effectiveRate,
  healthFactorWithNewDebt,
  hedgeCoverage,
  hedgedNotional,
  notionalConverged,
  positionAfter,
  protectionBand,
  rayToApr,
  requiredCollateralTokens,
} from "./math";

let failures = 0;
const check = (name: string, cond: boolean, detail?: unknown) => {
  if (!cond) {
    failures++;
    console.error(`FAIL ${name}`, detail ?? "");
  } else {
    console.log(`ok   ${name}`);
  }
};
const near = (a: number, b: number, tol = 1e-9) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));

// Rates
check("rayToApr 5%", near(rayToApr(5n * 10n ** 25n), 0.05));
check("apy > apr", aprToApy(0.05) > 0.05 && near(aprToApy(0.05), Math.exp(0.05) - 1, 1e-6));
const r90 = aprToTermRate(0.05, 90 * 86400);
check("term rate between apr and apy", r90 > 0.05 && r90 < aprToApy(0.05), r90);
check("term rate at 1y == e^r − 1", near(aprToTermRate(0.05, 31_536_000), Math.exp(0.05) - 1));

// Collateral sizing: 10,000 USDC against ETH at $3,000, LT 82.5%, LTV 80%.
const eth = { priceUsd: 3000, ltvBps: 8000, liquidationThresholdBps: 8250 };
const need = requiredCollateralTokens(EMPTY_ACCOUNT, 10_000, eth, 1.6);
check("collateral for HF 1.6", near(need, (1.6 * 10_000) / (3000 * 0.825)), need);
const after = positionAfter(EMPTY_ACCOUNT, 10_000, eth, need);
check("resulting HF == target", near(after.healthFactor, 1.6), after.healthFactor);
check("liq price = debt / (amount·LT)", near(after.liquidationPriceUsd!, 10_000 / (need * 0.825)));
// LTV binds when the HF target is below 1/LTV·LT ratio (HF 1.0 < 0.825/0.8).
const ltvBound = requiredCollateralTokens(EMPTY_ACCOUNT, 10_000, eth, 1.0);
check("LTV constraint binds", near(ltvBound, 10_000 / (3000 * 0.8)), ltvBound);
// Existing collateral covers the loan entirely.
const rich = { collateralUsd: 100_000, debtUsd: 0, liquidationThresholdBps: 8250, ltvBps: 8000 };
check("existing collateral suffices", requiredCollateralTokens(rich, 10_000, eth, 2) === 0);
check("ceil string rounds up", ceilToDecimalsString(1.234567891, 8) === "1.2345679");
check("ceil string trims", ceilToDecimalsString(2, 18) === "2");

// Notional sizing: maxTotalIn is 0.7% of notional → N = loan / 0.993.
const loan = 10_000_000_000n; // 10,000 USDC
const n1 = hedgedNotional(loan, loan, 70_000_000n);
check("notional grossed up", n1 === 10_070_493_455n, n1);
check("loan out covers the loan", n1 - (n1 * 70_000_000n) / loan >= loan);
check("converged within 5 bps", notionalConverged(n1, hedgedNotional(loan, n1, (n1 * 7n) / 1000n)));

// Band: 5% fixed, 90d, L = 1.75, i = 2%. C = N·s·T/(Y·L), P = N·b·T/(Y·L) with b = s.
const N = 1_000_000_000_000n;
const T = 90 * 86400;
const s = 5n * 10n ** 16n;
const C = (N * s * BigInt(T)) / (31_536_000n * 175n * 10n ** 16n);
const band = protectionBand({
  swapRateWad: s,
  buyerCollateral: C,
  poolBacking: C,
  notional: N,
  termSeconds: T,
  liquidationIncentiveWad: 2n * 10n ** 16n,
})!;
const capPct = Number(band.capWad) / 1e16;
const floorPct = Number(band.floorWad) / 1e16;
check("cap ≈ s + b·(1−i)/L = 7.8%", near(capPct, 5 + (5 * 0.98) / 1.75, 1e-4), capPct);
check("floor ≈ s·(1 − 1/L) = 2.14%", near(floorPct, 5 * (1 - 1 / 1.75), 1e-4), floorPct);

// Coverage
const cov = hedgeCoverage(10_000n, [
  { notional: 6_000n, swapRateWad: 4n * 10n ** 16n, expiry: 200 },
  { notional: 2_000n, swapRateWad: 6n * 10n ** 16n, expiry: 100 },
]);
check("coverage 80%", cov.coverageBps === 8_000, cov.coverageBps);
check("blended 4.5%", cov.blendedRateWad === 45n * 10n ** 15n, cov.blendedRateWad);
check("next expiry", cov.nextExpiry === 100);
check("uncovered", cov.uncovered === 2_000n);
check(
  "over-hedged coverage > 100%",
  hedgeCoverage(1_000n, [{ notional: 2_000n, swapRateWad: 0n, expiry: 1 }]).coverageBps === 20_000,
);
check("effective rate", near(effectiveRate(10_000n, 8_000n, 0.045, 0.07), 0.8 * 0.045 + 0.2 * 0.07));
check("effective rate caps at 100%", near(effectiveRate(1_000n, 2_000n, 0.045, 0.07), 0.045));

check(
  "hf with new debt",
  near(
    healthFactorWithNewDebt(
      { collateralUsd: 20_000, debtUsd: 5_000, liquidationThresholdBps: 8000, ltvBps: 7500 },
      5_000,
    ),
    1.6,
  ),
);

// Reviewer's example: 1 existing ETH + 1 new ETH at $2,000, LT 80%, $2,000 total debt → liquidation at $1,250.
const eth80 = { priceUsd: 2000, ltvBps: 7500, liquidationThresholdBps: 8000 };
const withExisting = positionAfter(
  { collateralUsd: 2000, debtUsd: 0, liquidationThresholdBps: 8000, ltvBps: 7500 },
  2000,
  eth80,
  1,
  1,
);
check("liq price counts existing same-asset collateral", near(withExisting.liquidationPriceUsd!, 1250), withExisting);
// 10 existing ETH + 1 new at $3,000, LT 82.5%, $20,000 debt → ≈ $2,204.
const big = positionAfter(
  { collateralUsd: 30_000, debtUsd: 0, liquidationThresholdBps: 8250, ltvBps: 8000 },
  20_000,
  eth,
  1,
  10,
);
check("liq price ≈ 2204", near(big.liquidationPriceUsd!, 20_000 / (11 * 0.825), 1e-9), big.liquidationPriceUsd);

if (failures) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall aave math tests passed");
