/**
 * Run: pnpm test:agent-api
 */
import {
  exitPayoutCeiling,
  explainRevert,
  feeExcludedPayoutEstimate,
  liquidationHealth,
  minExitAmount,
  parseSwapIds,
  positionState,
} from "./positions";

let failures = 0;
const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = show(got) === show(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `\n  got:  ${show(got)}\n  want: ${show(want)}`}`);
};

const A = `0x${"a".repeat(64)}`;
const B = `0x${"b".repeat(64)}`;

// --- parseSwapIds ---
eq("comma list, trimmed, lowercased, deduped", parseSwapIds(` ${A.toUpperCase().replace("0X", "0x")}, ${B},${A} `, 5), [
  A,
  B,
]);
eq("malformed entry rejects the whole list", parseSwapIds(`${A},0x1234`, 5), null);
eq("empty rejected", parseSwapIds(" , ", 5), null);
eq("over the cap rejected", parseSwapIds(`${A},${B}`, 1), null);

// --- positionState: maturity boundary is inclusive, like SwapCore (expiry <= now ⇒ settle path) ---
const base = { settled: false, entryTimestamp: 1_000n, swapTerm: 100n };
eq("before maturity → open", positionState({ ...base, now: 1_099n }), "open");
eq("at maturity → awaiting_settlement", positionState({ ...base, now: 1_100n }), "awaiting_settlement");
eq("settled wins", positionState({ ...base, settled: true, now: 2_000n }), "settled");

// --- liquidationHealth: both Utils.liquidateSwap triggers ---
// Collateral 1,000; pool backing 4,000 with a 5% incentive → pool-side trigger at 4,000 − 200 = 3,800.
const WAD = 10n ** 18n;
const h = (netAmount: bigint, netRecipient: number) =>
  liquidationHealth({
    netAmount,
    netRecipient,
    collateralBalance: 1_000n,
    poolCollateralBacking: 4_000n,
    liquidationIncentive: WAD / 20n,
  });
eq("buyer owes 30% → low", [h(300n, 0).collateralUsedPercent, h(300n, 0).risk, h(300n, 0).cushion], [30, "low", 700n]);
eq("buyer owes 60% → elevated", h(600n, 0).risk, "elevated");
eq("buyer owes 85% → high", h(850n, 0).risk, "high");
eq(
  "owed == collateral → buyer-side liquidatable (trigger is >=)",
  [h(1_000n, 0).liquidatable, h(1_000n, 0).liquidationSide, h(1_000n, 0).risk, h(1_000n, 0).cushion],
  [true, "buyer", "liquidatable", 0n],
);
eq(
  "buyer winning below the pool trigger: not liquidatable, cap usage vs the trigger",
  [h(1_900n, 1).liquidatable, h(1_900n, 1).gainCapUsedPercent, h(1_900n, 1).risk, h(1_900n, 1).collateralUsedPercent],
  [false, 50, "low", 0],
);
eq(
  "gain at backing − reward → pool-side liquidatable",
  [h(3_800n, 1).liquidatable, h(3_800n, 1).liquidationSide, h(3_800n, 1).risk, h(3_800n, 1).gainCapUsedPercent],
  [true, "pool", "liquidatable", 100],
);
eq("one unit under the pool trigger → not liquidatable", h(3_799n, 1).liquidatable, false);
eq(
  "zero collateral and zero backing never read as liquidatable",
  liquidationHealth({
    netAmount: 0n,
    netRecipient: 1,
    collateralBalance: 0n,
    poolCollateralBacking: 0n,
    liquidationIncentive: 0n,
  }).liquidatable,
  false,
);

// --- exitPayoutCeiling: the gain cap ---
const posted = { collateralBalance: 1_000n, liquidationBounty: 50n };
eq("uncapped: value passes through", exitPayoutCeiling({ buyerValue: 1_400n, gainCapped: false, ...posted }), 1_400n);
eq(
  "capped + winning: exit pays collateral + bounty",
  exitPayoutCeiling({ buyerValue: 1_400n, gainCapped: true, ...posted }),
  1_050n,
);
eq(
  "capped + losing: value already below, unchanged",
  exitPayoutCeiling({ buyerValue: 700n, gainCapped: true, ...posted }),
  700n,
);

// --- feeExcludedPayoutEstimate: fee × the value's distance from what was posted ---
eq(
  "losing: 1,050 posted, value 650 → 400 away, 25% fee → 650 − 100",
  feeExcludedPayoutEstimate({ ceiling: 650n, ...posted, earlyExitFee: WAD / 4n }),
  550n,
);
eq(
  "winning: value 1,450 → 400 away, 25% fee → 1,450 − 100",
  feeExcludedPayoutEstimate({ ceiling: 1_450n, ...posted, earlyExitFee: WAD / 4n }),
  1_350n,
);
eq("fee bound rounds up", feeExcludedPayoutEstimate({ ceiling: 1_051n, ...posted, earlyExitFee: WAD / 2n }), 1_050n);
eq("never below zero", feeExcludedPayoutEstimate({ ceiling: 10n, ...posted, earlyExitFee: WAD }), 0n);
// Regression: the live USDC 60d position that collapsed #1452's bound to 0 (collateral 286.182444, bounty
// 5.723648, value 61.344627, 25% fee). Read as fee-free, the obligation is 230.561465; the exit would charge
// 288.20 but takes at most the collateral and pays the 5.723648 bounty. The estimate stays below that.
{
  const live = { collateralBalance: 286_182_444n, liquidationBounty: 5_723_648n, earlyExitFee: WAD / 4n };
  const est = feeExcludedPayoutEstimate({ ceiling: 61_344_627n, ...live });
  eq("live 60d position: fee-excluded estimate is 3.704260", est, 3_704_260n);
  eq("live 60d position: at or below what that exit pays (5.723648)", est <= 5_723_648n, true);
}

// Property: build-exit's estimate never exceeds what exitSwapEarly pays, and on the deployed SwapCore it is
// exact. The route probes the ceiling with a simulated exit and falls back to the fee-excluded estimate only
// when the probe reverts (E552: the payout is below the ceiling). A model of
// Utils.calculateEarlyExitSettlement + settleSwap: `pre` is the obligation before the fee.
{
  const exitPayout = (pre: bigint, buyerOwes: boolean, C: bigint, B: bigint, P: bigint, f: bigint) => {
    const fee = (pre * f) / WAD; // mulDiv, floored, as the contract does
    return buyerOwes ? C + B - (pre + fee < C ? pre + fee : C) : C + B + (pre - fee < P ? pre - fee : P);
  };
  const feeFreeCloseout = (pre: bigint, buyerOwes: boolean, C: bigint, B: bigint, P: bigint) =>
    buyerOwes ? C + B - (pre < C ? pre : C) : C + B + (pre < P ? pre : P);
  const routeEstimate = (value: bigint, payout: bigint, C: bigint, B: bigint, f: bigint) => {
    const ceiling = exitPayoutCeiling({
      buyerValue: value,
      gainCapped: false,
      collateralBalance: C,
      liquidationBounty: B,
    });
    const probePasses = payout >= ceiling;
    return probePasses
      ? ceiling
      : feeExcludedPayoutEstimate({ ceiling, collateralBalance: C, liquidationBounty: B, earlyExitFee: f });
  };

  let unsafe = 0;
  let loose = 0;
  let checked = 0;
  const C = 1_000_000n;
  const B = 50_000n;
  for (const P of [10_000n, 1_000_000n, 4_000_000n]) {
    for (const fBps of [0n, 10n, 50n, 100n, 500n, 2_500n, 10_000n]) {
      const f = (fBps * WAD) / 10_000n;
      for (const pre of [
        0n,
        1n,
        999n,
        500_000n,
        790_000n,
        800_000n,
        990_000n,
        1_000_000n,
        1_010_000n,
        3_999_999n,
        4_000_000n,
        9_000_000n,
      ]) {
        for (const buyerOwes of [true, false]) {
          const payout = exitPayout(pre, buyerOwes, C, B, P, f);
          const feeFree = feeFreeCloseout(pre, buyerOwes, C, B, P);
          // getBuyerSettlementValue = min(accrued, closeout): the closeout itself, or a lower accrued value.
          for (const [closeout, deployed] of [
            [payout, true],
            [feeFree, false],
          ] as const) {
            for (const value of [closeout, (closeout * 9n) / 10n, 0n]) {
              const est = routeEstimate(value, payout, C, B, f);
              checked++;
              if (est > payout) unsafe++;
              // On the deployed SwapCore (value includes the fee) the probe passes, so the estimate is the
              // value itself: never loosened by the fee bound.
              if (deployed && est !== value) loose++;
            }
          }
        }
      }
    }
  }
  eq(`estimate ≤ exit payout on both SwapCore versions (${checked} cases)`, unsafe, 0);
  eq("deployed SwapCore: estimate is the value itself (probe passes, no fee haircut)", loose, 0);
}

// --- minExitAmount ---
eq("50 bps under the value", minExitAmount(1_000_000n, 50), 995_000n);
eq("0 bps = exact value", minExitAmount(1_000_000n, 0), 1_000_000n);
eq("a tiny value keeps a 1-unit floor (0 would disable the contract's check)", minExitAmount(1n, 50), 1n);
eq("a worthless position floors at 0", minExitAmount(0n, 50), 0n);

// --- explainRevert ---
eq("known code gets guidance", explainRevert("E415").message.includes("blockingSwapIds"), true);
eq("unknown code passes through", explainRevert("E999"), {
  code: "E999",
  message: "The transaction would revert (E999).",
});
eq("no error name", explainRevert(null).code, "REVERT");

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall positions tests passed");
