# Plan: Band BUY_FIXED swaps by `baseRate` instead of `swapRate`

## Goal

Make both market sides band on `baseRate`. Today BUY_FIXED bands on the fee-inclusive
`swapRate = baseRate + utilFee + riskPremium`; BUY_FLOATING already bands on `baseRate`.
Moving BUY_FIXED to `baseRate` pulls fee/premium dispersion out of the convex directional
bounds and keeps fee-inflated swaps out of the open-cap bracket.

**Scope boundary:** this change ONLY. The upper-band re-ladder (widening bands past 4pp) is
DEFERRED — do it after this ships and is verified. This change makes that re-ladder strictly
safer (base-only box cap-binds later), but the two are shipped and verified separately.

## Why (measured)

`test-foundry/zz_POCs/DbgFeeBandingTaxTradeoff.t.sol` (Cumulative, base 15% held constant,
premium dispersed, LEV 2, ~60% util, 40d mid-life):

| scenario | swapRate band | round-trip | after change |
|---|---|---|---|
| within-band (premium small) | band 7 NET | 34 bps | 34 (unchanged) |
| premium > 18% cap | band 8 BRACKET | **2503 bps** | ~34 (band by base 15%) |
| premium straddles cap | mixed | **931 bps** | ~34 |
| reference (premium 0) | band 7 NET | 35 bps | 35 |

Benefit is **open-cap avoidance**: when `utilFee+riskPremium` pushes `swapRate` past the 18%
Cumulative open cap while `baseRate` stays band-interior. Within-band books already net
(`ProdBucketNettingTax` proves the netting path absorbs the fee-widened box), so the change
buys ~nothing there — it is NOT a universal haircut cut. Absolute bps inflated by
concentration; ~divide by 6 at a realistic ~10% bucket share (still hundreds of bps).

## Pre-implementation verification — DONE

1. **Settlement is banding-key-independent.** ✓ settleSwap/liquidateSwap payouts use per-swap
   `swap.swapRate`/`swap.baseRate` (Utils:1052/1056), never the bucket key. The only
   getBucketId in those paths (Utils:880, 1706) builds the vest-ctx bucketId, whose amount is
   banding-invariant (EarlyExitBandConventionRegression). Add/remove both key off `lpRateOf`,
   so a swap lives in and is removed from the same bucket.
2. **`weightedLpRateSq` becomes a duplicate of `weightedRateSq`** (both `Σ N·baseRate²/WAD`).
   Optional consolidation (size/gas), NOT free — they're maintained on different path-sets
   (Utils:2045 SKIPs weightedLpRateSq on the virtual-scan path; weightedRateSq copied at 2031).
   Treat as an optional follow-up, not part of the correctness change.
3. **No off-chain banding replication.** ✓ indexer/nextjs/api/lambdas only read `bucketInterval`
   from chain; none recompute band assignment. No desync risk.

## Implementation

### 1. Banding key → `baseRate` (3 sites, must move together)
The banding key is NOT a single function — two sites hand-inline the ternary:
- [ ] `Utils.lpRateOf` (Utils.sol:1823) → `return swap.baseRate;` (collapses; rateType-independent)
- [ ] PoolInternalsLib.sol:148 → `int256 lpRate = swap.baseRate;`
- [ ] VirtualShareLib.sol:323 → `swap.baseRate`
Update the doc comment at Utils.sol:1819-1821 (no longer "folds swapRate").

### 2. The one real math edit — `SwapFormulas.calculateBucketUnrealizedPnL`
`avgFixedRate = weightedLpRate / lpNotional` (line 918) becomes avg BASE rate. Re-route fees:
- [ ] Line 971 (accrued fixed leg): drop the `- avgUtilFee - avgRiskPremium` strip → pass
      `avgFixedRate` for both sides (fees still passed separately as the fee args).
- [ ] Line 991 (convexity correction): drop the strip → `avgFixedRate`.
- [ ] Line 1013-1015 (`sumNotionalBase` cross-gap): collapse both branches to
      `bucket.weightedLpRate` (already base).
- [ ] **Line 1022-1024 (remaining fixed leg): ADD fee back** — this is the ONLY full-rate
      consumer. Today it uses `avgFixedRate` (=full swapRate) with fee args 0. After: base +
      fees, e.g. `calculateSwapPayment(lpNotional, avgFixedRate, timeRemaining, avgUtilFee,
      avgRiskPremium)` for BUY_FIXED (0 fees for BUY_FLOATING, unchanged).
- [ ] Confirm net: 3 strips removed, 1 add-back — a simplification. Re-audit that the fixed leg
      (accrued + remaining) still earns the full base+fee over the term.
- [ ] Line 2282 (`nettingMargin` avgRate): now base-only — CORRECT/tighter, no edit needed
      (fee dispersion is linear, contributes no convex leak).

### 3. Box reconstruction — delete the branch
- [ ] `BucketBoundsLib._baseBox` (line 580-587): both branches become `bLo=rLo, bHi=rHi`.
      Delete the BUY_FIXED subtraction (the fee-box double-count source). Update comment 577-579.
- [ ] Confirm `_boxMinCaps` (612) collateral caps stay sound: base box is now the exact base
      range; fee boxes (fLo/fHi/pLo/pHi) still feed caps separately — no member's true cap
      under-covered.

### 4. Category-A accumulators — ride the key change, no logic edits
Verify (don't edit): Utils:2098/2069-2082/2162-2172/2021, VirtualShareLib:324,
PoolInternalsLib:150/218/274/297-302. All now store/tighten base-only. `weightedLpRate`,
`minLpRate/maxLpRate`, `weightedLpRateSq` become base-only automatically.

### 5. Negative-base Spot regression — accept + document + pin
- [ ] Decision: ACCEPT (prod is all Cumulative → immune via E512). A Spot BUY_FIXED swap with
      `baseRate ≤ 0` but `swapRate > 0` now bands at 0 (low open cap). Document on its own terms
      (no finding-ID tags per repo convention). Add a Spot negative-base test pinning the regime.

## Validation

- [ ] `forge test` full suite green (cd packages/hardhat).
- [ ] Two-compile confirmation: rerun `DbgFeeBandingTaxTradeoff` AFTER the change — scenarios 2/3
      must collapse from 2503/931 bps onto ~34 bps.
- [ ] `ProdBucketNettingTax` still nets (its premise "BUY_FIXED fee-fold widens the rate box" is
      now false — the box is tighter; expect still ≤2 bps, likely tighter).
- [ ] Contract sizes: expect neutral-to-smaller (deleted branch + strips). Check SwapCore/Utils
      vs the ~24 KiB limit.

## Test surface to update

- [ ] `ProdBucketNettingTax` — reframe premise (box no longer fee-widened).
- [ ] `BucketRateBands`, `BucketBounds`(Adversarial), `CalmCertificate`, `Cand003BandingReconcile`
      — any that assert BUY_FIXED bands by swapRate. Update expected bands to baseRate.
- [ ] `EarlyExitBandConventionRegression` / `LiquidationBandConventionRegression` — these use
      base≈swapRate (slope 0.01, rp 0) so likely SURVIVE unchanged; verify each.
- [ ] Add: fee-heavy BUY_FIXED over-cap test asserting it nets post-change (promote a
      DbgFeeBandingTaxTradeoff scenario to a hard assertion).
- [ ] Add: Spot negative-base band-0 regression test.

## Optional follow-up (not this PR)

- [ ] Consolidate `weightedLpRateSq` into `weightedRateSq` (size/gas). Reconcile the
      virtual-scan maintenance-path asymmetry (Utils:2045 vs 2031) first.

## Out of scope (deferred)

- Upper-band re-ladder (widen bands past 4pp). Ship + verify THIS change first.
