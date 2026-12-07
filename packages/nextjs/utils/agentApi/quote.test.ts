/**
 * Run: pnpm test:agent-api
 */
import {
  DEFAULT_SLIPPAGE_BPS,
  approvalAmounts,
  buySwapBounds,
  buyerTotals,
  collateralBaseRate,
  isMarketId,
  marketLabel,
  parseTokenAmount,
  preflightWarnings,
  referenceRateLabel,
  wadToPercent,
} from "./quote";

let failures = 0;
const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = show(got) === show(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `\n  got:  ${show(got)}\n  want: ${show(want)}`}`);
};

const WAD = 10n ** 18n;
const pct = (p: number) => BigInt(Math.round(p * 1e16)); // percent → WAD

// --- parseTokenAmount ---
eq("whole amount", parseTokenAmount("2500", 6), 2_500_000_000n);
eq("fractional amount", parseTokenAmount("2500.5", 6), 2_500_500_000n);
eq("too many decimals rejected", parseTokenAmount("1.1234567", 6), null);
eq("zero rejected", parseTokenAmount("0", 6), null);
eq("negative rejected", parseTokenAmount("-5", 6), null);
eq("exponent rejected", parseTokenAmount("1e6", 6), null);
eq("empty rejected", parseTokenAmount("", 6), null);

// --- wadToPercent: signed, 4 dp, half-up ---
eq("positive rate", wadToPercent(pct(4.12345)), "4.1235");
eq("negative rate", wadToPercent(-pct(0.5)), "-0.5000");
eq("zero", wadToPercent(0n), "0.0000");
eq("tiny negative rounds to unsigned zero", wadToPercent(-1n), "0.0000");

// --- isMarketId ---
eq("valid id", isMarketId(`0x${"ab".repeat(32)}`), true);
eq("short id", isMarketId("0x1234"), false);

// --- labels ---
eq(
  "aave label",
  referenceRateLabel("CumulativeIndexBorrowAave_aave_v3_usdc_borrow"),
  "Aave V3 USDC variable borrow rate",
);
eq("unknown oracle", referenceRateLabel(undefined), null);
eq(
  "market label",
  marketLabel("USDC", "CumulativeIndexBorrowAave_aave_v3_usdc_borrow", 30 * 86_400, 0),
  "USDC · Aave V3 · 30d · BUY_FIXED",
);

// --- collateralBaseRate: larger magnitude of the pair, ties keep own ---
eq("unpaired keeps own", collateralBaseRate(pct(4), undefined), pct(4));
eq("twin larger wins", collateralBaseRate(pct(4), pct(4.2)), pct(4.2));
eq("own larger wins", collateralBaseRate(pct(4.2), pct(4)), pct(4.2));
eq("magnitude, not sign", collateralBaseRate(pct(1), -pct(3)), -pct(3));
eq("tie keeps own", collateralBaseRate(pct(4), -pct(4)), pct(4));

// --- buyerTotals: mirrors SwapCore.buySwap totalBuyerRequired ---
{
  const notional = 10_000n * 10n ** 6n;
  const collateral = 50n * 10n ** 6n;
  const t = buyerTotals({
    notional,
    buyerCollateral: collateral,
    liquidationIncentive: pct(5), // 5% of collateral
    protocolFeeRate: pct(1), // 1%/yr
    swapTerm: 31_536_000n / 2n, // half a year
  });
  eq("liquidation bounty = 5% of collateral", t.liquidationBounty, 2_500_000n);
  eq("protocol fee = 1%/yr × notional × 0.5y", t.protocolFee, 50_000_000n);
  eq("totalIn sums all three", t.totalIn, collateral + 2_500_000n + 50_000_000n);
  eq(
    "zero protocol fee",
    buyerTotals({
      notional,
      buyerCollateral: collateral,
      liquidationIncentive: 0n,
      protocolFeeRate: 0n,
      swapTerm: 86_400n,
    }).totalIn,
    collateral,
  );
}

// --- buySwapBounds: same derivation as OrderWidget ---
{
  const common = {
    swapRate: pct(5),
    baseRate: pct(4.5),
    utilFee: pct(0.3),
    riskPremium: pct(0.2),
    totalIn: 1_000_000n,
  };
  const fixed = buySwapBounds({ ...common, rateType: 0, slippage: DEFAULT_SLIPPAGE_BPS });
  eq("BUY_FIXED caps swapRate + 10bps", fixed.rateBound, pct(5.1));
  eq("BUY_FIXED markup check off", fixed.maxMarkup, 0n);
  eq("maxTotalIn pads 50bps", fixed.maxTotalIn, 1_005_000n);

  const floating = buySwapBounds({ ...common, rateType: 1, slippage: DEFAULT_SLIPPAGE_BPS });
  eq("BUY_FLOATING floors baseRate − 10bps", floating.rateBound, pct(4.4));
  eq("BUY_FLOATING markup = fees + 10bps", floating.maxMarkup, pct(0.6));

  const negative = buySwapBounds({
    ...common,
    baseRate: pct(0.05),
    rateType: 1,
    slippage: { rate: 10, fee: 0, totalIn: 0 },
  });
  eq("floor may go negative", negative.rateBound, -pct(0.05));
  eq("zero total-in tolerance = exact total", negative.maxTotalIn, 1_000_000n);
}

// --- preflightWarnings ---
{
  const base = {
    notional: 1_000n * 10n ** 6n,
    availableLiquidity: 5_000n * 10n ** 6n,
    buyerCollateral: 10n * 10n ** 6n,
    baseRate: pct(5),
    swapTerm: 30n * 86_400n,
    leverageMultiplier: 2n * WAD,
    minCollateral: 1n * 10n ** 6n,
    terminated: false,
  };
  eq("healthy quote has no warnings", preflightWarnings(base), []);
  eq(
    "over liquidity → E508",
    preflightWarnings({ ...base, notional: 6_000n * 10n ** 6n }).map(w => w.code),
    ["E508"],
  );
  eq(
    "terminated → E304",
    preflightWarnings({ ...base, terminated: true }).map(w => w.code),
    ["E304"],
  );
  // LP collateral for 1,000 @ 5% × 30d / 2x ≈ 2.05 tokens; a 3-token minimum trips the dust gate.
  eq(
    "dust → E503",
    preflightWarnings({ ...base, minCollateral: 3n * 10n ** 6n }).map(w => w.code),
    ["E503"],
  );
}

// --- approvalAmounts: USDT-style reset when raising a non-zero allowance ---
eq("no account → single approve", approvalAmounts({ required: 100n, currentAllowance: null, needsReset: true }), [
  100n,
]);
eq("allowance covers → none", approvalAmounts({ required: 100n, currentAllowance: 100n, needsReset: true }), []);
eq("zero allowance → single approve", approvalAmounts({ required: 100n, currentAllowance: 0n, needsReset: true }), [
  100n,
]);
eq(
  "USDT leftover allowance → reset then approve",
  approvalAmounts({ required: 100n, currentAllowance: 40n, needsReset: true }),
  [0n, 100n],
);
eq(
  "ordinary token leftover → single approve",
  approvalAmounts({ required: 100n, currentAllowance: 40n, needsReset: false }),
  [100n],
);

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall agent-api tests passed");
