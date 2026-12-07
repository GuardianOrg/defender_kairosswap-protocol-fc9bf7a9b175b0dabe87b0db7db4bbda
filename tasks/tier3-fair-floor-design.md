# Tier-3 A4 — Pooled Fair Floor: Design Note

> **SUPERSEDED / REVERTED (July 2026).** The pooled path this note designs shipped and was then
> reverted as unsound (`atRiskCount` is a non-monotone read-time predicate) in `1ec408e3`; the
> implementation is archived on branch `archive/pooled-path`. Kept for the analysis only — do not
> implement from this document.


> **SUPERSEDED / REVERTED (July 2026).** The pooled path this note designs (A0–A4) shipped and was
> then reverted as unsound (`atRiskCount` is a non-monotone read-time predicate) in `1ec408e3`;
> the implementation is archived on branch `archive/pooled-path`. Kept for the analysis only —
> do not implement from this document.


> Status: DESIGN (pre-implementation). Decision requested at the end.
> Prereq context: A0–A3.2 landed (pooled accrued bounds + cheap-calm router, committed `b48650b7`).
> This note nails the **fair leg** so the supply path can go O(1). Withdraw (Phase C) reuses the
> same machinery but is a payout, not a vest cap — treated separately at the end.

---

## 0. Why this note exists (the coupling finding)

`BucketBoundsLib.poolBounds` ([BucketBoundsLib.sol:344](../packages/hardhat/contracts/lib/BucketBoundsLib.sol#L344))
does **one fused walk**: each active bucket gets a single dual-range enumeration that produces the
accrued **and** fair legs together. Both transactable consumers need `min(fairLower, accruedLower)`:

- supply anchor — `VirtualShareLib.poolMintAndAnchorPrices` ([VirtualShareLib.sol:568-571](../packages/hardhat/contracts/lib/VirtualShareLib.sol#L568))
- withdraw burn — `VirtualShareLib.poolBurnPrice` ([VirtualShareLib.sol:624-627](../packages/hardhat/contracts/lib/VirtualShareLib.sol#L624))

So **every occupied bucket must still be walked for its fair leg**, calm or not. Pooling only the
accrued leg (A3) yields *zero* gas benefit on the transactable path — a cheap-calm bucket still needs
its fair enumeration. Wiring A3 alone would *regress* gas (pooled-accrued pass **+** full fair walk).

**Conclusion: A3-accrued and A4-fair are inseparable for the supply DoS fix.** The mint *price* is
pure-accrued and O(1) on its own, but `poolMintAndAnchorPrices` also computes the anchor, which needs
the fair leg. This note is the missing half.

---

## 1. The fair leg, decomposed

From `SwapFormulas.calculateBucketUnrealizedPnL` ([SwapFormulas.sol:905-942](../packages/hardhat/contracts/lib/SwapFormulas.sol#L905)),
a bucket's fair PnL = its accrued PnL **plus a remaining (projected) leg**:

```
fairPnL_b = accruedPnL_b + remainingLeg_b
remainingLeg_b (BUY_FIXED)  =  remainingFixed_b − remainingFloating_b
remainingLeg_b (BUY_FLOATING) = remainingFloating_b − remainingFixed_b

remainingFixed_b     = n_b · avgFixedRate_b   · remainingTenor_b / YEAR
remainingFloating_b  = n_b · projectedRate_b  · remainingTenor_b / YEAR  (+ fees + Cumulative cross-term)
remainingTenor_b     = swapTerm − (now − avgEntryTime_b)
```

`accruedPnL_b` is exactly what A3 already pools/bounds. **So the only new quantity is the remaining
leg**, and its only oracle dependence is `projectedRate_b` — the per-tenor forward base rate from
`Utils.getBaseRateOracleBatch` ([Utils.sol:1325](../packages/hardhat/contracts/lib/Utils.sol#L1325)),
which reads `ITenorRateOracle.getRates(tenors)`.

### 1.1 `min(fair, accrued)` — when the fair floor even matters

The consumer takes `min(fairLower, accruedLower)`. `fair < accrued` **iff the remaining leg is
negative** — i.e. the position is projected to lose going forward (BUY_FIXED: `projectedRate >
avgFixedRate`). When rates are benign, `min` = accrued and the fair leg is inert. So the fair floor
only bites under an adverse projected move, and we only need a **conservative lower bound** on it.

---

## 2. The remaining leg pools EXACTLY under a single worst-case rate

Substitute `remainingTenor_b = (swapTerm − now) + avgEntryTime_b`. Then, summing over buckets:

```
Σ remainingFixed_b    = [ (swapTerm−now)·Σ n_b·rate_b  +  Σ n_b·rate_b·avgEntryTime_b ] / YEAR
                      = [ (swapTerm−now)·weightedLpRate*  +  weightedRateTime ] / YEAR      ← O(1), exact
```

(`weightedLpRate*` = the base-rate variant, net of fees for BUY_FIXED; both are existing PoolMoments,
[Types.sol:137-151](../packages/hardhat/contracts/interfaces/Types.sol#L137).)

The projected floating leg is per-tenor, but if we replace every `projectedRate_b` with a **single
worst-case rate R** over the occupied tenor span, it *also* collapses to moments:

```
Σ n_b·R·remainingTenor_b / YEAR
    = R · [ (swapTerm−now)·Σ n_b  +  Σ n_b·avgEntryTime_b ] / YEAR
    = R · [ (swapTerm−now)·lpNotional  +  weightedEntryTime ] / YEAR                        ← O(1), exact
```

Both are closed forms in **existing** moments. The Cumulative cross-term
(`cumulativeRemainingCrossTerm`, [SwapFormulas.sol:928](../packages/hardhat/contracts/lib/SwapFormulas.sol#L928))
pools through `weightedInverseIndex` (harmonic-mean numerator) with the same single-R substitution —
**needs a soundness check** (§5), but no new state.

**So the entire pooled fair floor is O(1): existing moments + ONE worst-case rate `R`.**
- BUY_FIXED  floor → use **R_max** (max projected rate over the span) — floating is subtracted.
- BUY_FLOATING floor → use **R_min** (min projected rate over the span) — floating is added.

Everything else (the fixed leg, the tenor sums) is exact from moments. **The whole problem reduces to
computing `R_max`/`R_min` over the occupied remaining-tenor span in O(1).**

---

## 3. The worst-case rate `R` over a tenor span — per oracle

`R` = extremum of `getRateByTenor(t)` for `t ∈ [tMin, tMax]`, where `[tMin, tMax]` is the occupied
remaining-tenor span (trivially `[ε, swapTerm]`; tighter with maintained min/max — §6).

Findings from the adapter audit:

| Oracle | `baseRate(T)` shape in tenor | O(1) endpoint bound sound? |
|---|---|---|
| **IndexBaseRateV1** (Aave-style) | monotone: increasing if realized `r>0`, decreasing if `r<0` (convex/concave `expWad`) | **Yes** — extremum at an endpoint |
| **RawIndexBaseRateV1** | constant in T | Yes (trivial) |
| **MorphoBaseRateV1** | mean-reversion blend `w(T)·spot + (1−w)·target`, then **clamp to `[targetCc/4, targetCc·4]`** → saturates at *interior* tenors | **No** — extremum can be interior |
| **RawMorphoBaseRateV1** | same blend/clamp, un-bumped | No |

- Index: read `getRateByTenor(tMin)`, `getRateByTenor(tMax)`, take the pair's max/min. Two O(1) reads.
- Morpho: endpoints miss the interior clamp-saturation extremum. A **sound** O(1) bound exists — the
  clamp guarantees `ccBlend ∈ [targetCc/4, targetCc·4]` for *all* T, and `baseRate` is monotone in
  both `ccBlend` and (for fixed `ccBlend`) in T — so `R_max ≤ bump(targetCc·4, tMax)` and
  `R_min ≥ bump(targetCc/4, tMin)`. **But `targetCc` and the clamp constant are oracle-internal**
  (`_targetCc()`, `CURVE_STEEPNESS`, [MorphoBaseRateV1.sol:762](../packages/hardhat/contracts/oracles/BaseRateAverageIndex/MorphoBaseRateV1.sol#L762)) —
  not reachable through `ITenorRateOracle`.

### 3.1 Proposed interface: push worst-case INTO the oracle

Add to `ITenorRateOracle`:

```solidity
/// Conservative rate envelope over the tenor interval [tMinSec, tMaxSec]:
/// minRate ≤ getRateByTenor(t) ≤ maxRate for all t in the interval. O(1).
function rateEnvelope(uint256 tMinSec, uint256 tMaxSec)
    external view returns (int256 minRate, int256 maxRate, bool ok);
```

Each adapter implements its *own* worst-case, where the knowledge lives:
- **Index**: evaluate the two endpoints (monotone) → `(min, max)` of the pair.
- **Morpho**: evaluate endpoints **and** the clamp-saturated bounds it can compute internally
  (`bump(targetCc/4, ·)`, `bump(targetCc·4, ·)`), return the true interval extremes.
- **Mocks / Chainlink-fed / unknown**: either implement trivially (constant/flat) or advertise
  `ok=false` → caller **falls back to the exact per-tenor walk** for that market (no soundness risk;
  just no gas win there).

This keeps `BucketBoundsLib` oracle-agnostic and makes soundness the *adapter's* local obligation
(unit-testable per adapter). Cost: a small method on 2 production adapters + the interface + a
`try/catch`-style capability probe in the pooled path.

**Alternative (no interface change):** sample `getRates` at K fixed tenors bracketing the span. Sound
only if K is large enough to bound Morpho's interior extremum — not provable in general, so rejected
for the transactable path.

---

## 4. Anchor conservatism / real tax

The pooled floor replaces each `projectedRate_b` with the span-wide `R_max`, so it **over-subtracts**
the floating leg by `Σ n_b·(R_max − projectedRate_b)·remainingTenor_b / YEAR` → the pooled fair floor
sits **at or below** the true `Σ fairLower_b`. Consequences:

- **Supply anchor = vest cap, not a payout.** A lower anchor ⇒ a *stricter* `min(currentPrice,
  entryPrice)` cap during the ≤12h vest window and a stricter E414 deposit floor. It can never let a
  depositor *overpay-in* or skim — it only makes the deposit-then-exit-within-vest path slightly
  worse for that same LP. So the error direction is incumbent-safe.
- **Magnitude.** Gap ≈ `notional · (R_max − r̄) · avgRemainingTenor / YEAR`. Tight span + Index oracle:
  `R_max − r̄` is just the rate curve's tenor spread (sub-bp for short terms). Morpho clamp envelope
  (`R_max` up to `targetCc·4`): materially looser — a few bps on long-dated/high-rate books, ~0 on
  short-dated. Matches the plan's "sub-bp … ~15 bps worst-case (365d/high-rate)" estimate.
- **Tightening lever:** scope `[tMin, tMax]` to the *occupied* remaining-tenor span (§6). For a market
  with a narrow live tenor spread, this collapses `R_max − r̄` toward 0 even for Morpho.

Net: for short-dated markets the tax is dust regardless of oracle; for long-dated Morpho markets it's
a few bps of a *vest-window-only* cap — acceptable, and shrinkable with the occupied-span refinement.

---

## 5. Soundness obligations (before wiring the transactable path)

1. **Fair-floor containment.** `pooledFairFloor ≤ Σ_b fairLower_b(exact)` for every book — mirror the
   existing `testFuzz_pooledContainment_broad` but on the fair leg, differentially vs `poolBounds`'
   `fairLower`. Load-bearing.
2. **`rateEnvelope` per-adapter soundness.** For each adapter, fuzz `tMin,tMax` and assert
   `minRate ≤ getRateByTenor(t) ≤ maxRate` for sampled `t` in-range (Morpho especially, across the
   clamp-saturation regime). This is the piece that replaces the exact per-tenor read.
3. **Cumulative cross-term under single-R.** Verify the harmonic cross-term pooled with `R` (not the
   per-tenor rate) stays a valid lower bound — the `weightedInverseIndex` mean is only approximate
   (the same residual flagged in `_activeBucketBounds`' netted-path soundness scope). Bound or fall
   back to exact for Cumulative until proven.
4. **Non-negativity gate.** `Utils.requireNonNegativeCumulativeRate` currently guards each `fairRates[i]`
   for Cumulative markets ([BucketBoundsLib.sol:446,453](../packages/hardhat/contracts/lib/BucketBoundsLib.sol#L446));
   the pooled path must apply the equivalent gate to `R`.
5. **Snapshot re-pins.** `MintBurnPriceTable`, `LpWithdrawTaxRegimes`, `MintBurnPriceTable` move on the
   supply anchor (downward by ≤ the §4 gap). Re-pin and assert the bound direction.

---

## 6. Optional tightening: maintained occupied-tenor span

To scope `R` to live tenors, maintain pool-level **min/max occupied entry time** (or entry-bucket
index) incrementally in `Utils.addSwapToBucket`/`removeSwapFromBucket` — one comparison + conditional
SSTORE per op, same pattern as the other moments. `remainingTenor` maps monotonically to entry time,
so `[tMin,tMax]` follows directly. **Deferrable**: start with the trivial span `[ε, swapTerm]` (always
sound, just looser), add the maintained span only if the Morpho tax proves too high in the re-pin.

---

## 7. Proposed staged implementation (once approved)

1. **A4.0 — `rateEnvelope` interface + adapters.** Add the method to `ITenorRateOracle`, implement on
   `IndexBaseRateV1` (endpoints) and `MorphoBaseRateV1` (clamp-aware). Per-adapter soundness fuzz.
   No consumer wiring yet — pure additive.
2. **A4.1 — pooled fair floor math (SwapFormulas).** `pooledFairFloor(pm, R, swapTerm, now, rateType,
   convention, oracleIndex)` in closed form from moments. Differential + containment fuzz vs
   `poolBounds` fairLower (with an exact-`R` oracle mock to isolate the pooling from the envelope).
3. **A4.2 — fairMode split + wire SUPPLY only.** `poolBounds`/a fused entry point takes
   `fairMode ∈ {exact, pooledFloor}`. `poolMintAndAnchorPrices` passes `pooledFloor` (+ envelope
   capability probe → fall back to `exact` when `ok=false`). `poolBurnPrice` (withdraw) stays `exact`.
   Behavior change: supply anchor moves down by ≤ §4. Re-pin snapshots. **This is the supply DoS fix.**
4. **A4.3 — gas assertion.** Reduced-slope test: `poolMintAndAnchorPrices` gas vs occupied calm
   buckets is ~flat (envelope path) vs `poolBounds`' ~99k/bucket. Document the residual walk (occupancy
   scan + cheap-calm ~4k/bucket) honestly.

**Phase C (withdraw, later, audit-heavy):** the same `pooledFairFloor`, but withdraw is a *payout*, so
the bound must be tight enough that the exit tax is acceptable, and the cross-term/harmonic residual
(§5.3) must be *proven* bounded, not just fuzzed. Sequence with the planned redeploy. Until then
withdraw stays on the exact walk (`MAX_NUM_BUCKETS` is its only guardrail).

---

## 8. Decisions requested

1. **Interface change OK?** Adding `rateEnvelope` to `ITenorRateOracle` + the 2 production adapters is
   the clean, provable path. Confirm we can touch the oracle adapters (vs. a looser no-interface
   fallback that only de-DoS's Index-oracle markets).
2. **Occupied-tenor span now or deferred?** Start trivial `[ε, swapTerm]` and only add the maintained
   min/max span if the Morpho re-pin shows too much tax? (Recommended: defer.)
3. **Cumulative cross-term:** fuzz-and-ship, or require a proven bound before the pooled Cumulative
   fair floor is enabled (fall back to exact for Cumulative until then)? Given prod markets are all
   Cumulative ([project memory], `rateConvention:0`), this gates whether A4 helps prod at all — so it
   may be the real critical path, not Morpho.

---

## 9. UPDATE — Cumulative cross-term resolved (analysis)

Reading the exact math ([SwapFormulas.sol:833-834,905-930](../packages/hardhat/contracts/lib/SwapFormulas.sol#L833)):
the Cumulative fair floating leg (base + `cumulativeRemainingCrossTerm`, fees stripped for BUY_FIXED)
collapses to

```
fairFloat_b = n_b · R · Δt_b · oracleIndex / (YEAR · entryIndex_b)      (base·(1+growth) = base·idx_now/idx_entry)
```

which is **linear in 1/entryIndex_b**. Summed over swaps with `Δt = (swapTerm−now) + t_entry`:

```
Σ fairFloat = (R·oracleIndex/YEAR) · [ (swapTerm−now)·Σ n/idx  +  Σ n·t/idx ]
            = (R·oracleIndex/YEAR) · [ (swapTerm−now)·weightedInverseIndex/INIT  +  weightedInvIdxTime/INIT ]
```

- `Σ n/idx` = `weightedInverseIndex` (existing moment). ✓
- `Σ n·t/idx` = **ONE new additive moment** `weightedInvIdxTime = Σ n·t·INITIAL_INDEX/entryIndex` —
  maintainable per-swap in `Utils.add/removeSwapFromBucket` exactly like the others, validated by a
  per-swap shadow accumulator (same as `weightedRateSqTime`).

The remaining FIXED leg and the fee leg are already linear → pool via existing moments. **The whole
fair value is linear (no compounding in fair mode — `compoundAccruedBase=false`), so it pools in
CLOSED FORM with the one added moment. Decision #3 is NOT a blocker for prod.**

**Residual.** `poolBounds` values each bucket's fair leg at its bucket-harmonic `avgEntryIndex`
([SwapFormulas.sol:797-834](../packages/hardhat/contracts/lib/SwapFormulas.sol#L797)); the swap-level
moment pool is exact per-swap. They differ only by the **intra-bucket Jensen gap** — the SAME residual
already flagged for the accrued netted path (`_activeBucketBounds` soundness scope), **zero for
single-swap buckets** (the DoS vector), within dust in the Tier-2 differential. It is bounded/handled
by the at-risk clamp correction (composeBounds), identical to A3.

**Revised A4 shape** (supersedes §7's A4.1 ordering): add `weightedInvIdxTime` → `pooledFairFloor`
closed form → extend the at-risk correction to the fair leg (mirror A3's subtract-straight/add-exact)
→ then the R-envelope (§3) and wiring. Validate the closed form FIRST against `poolBounds` fairLower
on the flat-`MockOracle` test markets (their `getRateByTenor` is tenor-constant, so `R_b ≡ R` — free
isolation of the *pooling* soundness from the *envelope* tax).

### 9a. UPDATE — closed form BUILT + validated (commit `7950cb17`)

`SwapFormulas.pooledStraightLineFairPnL` (Cumulative, unclamped) implements the closed form above.
Differential-validated vs the exact per-swap fair sum at a single R (flat-oracle isolation):
- deterministic single-swap book → matches to **1 atom** (accrued + remaining + fees);
- fuzz 50k, clamp-free regime → remaining leg matches to **<$1** (cancellation rounding).

Two implementation facts worth carrying into the at-risk step:
- **Unaccrued fees are excluded** from fair value (`calculateBucketUnrealizedPnL`'s `timeRemaining>0`
  correction). So the remaining FIXED leg is base-only (BUY_FIXED strips the unaccrued fee slice from
  the all-in `weightedLpRate`); the remaining FLOATING fee slice cancels for BUY_FLOATING.
- The exact per-bucket mark is **collateral-clamped** to `[−totalPoolBacking, totalBuyerCollateral]`
  (`calculateBucketUnrealizedPnL:1007-1014`). The pooled base is unclamped, so it diverges exactly
  when a mark nears its (thin) per-bucket backing — the at-risk regime. The fair at-risk correction
  (next step) reuses A3's `composeBounds` clamp machinery on the fair mark.

**Still to build for A4:** `weightedInvIdxTime` as a real maintained moment (+shadow-accumulator
invariant) → fair at-risk correction (fairMode in the pooled loop) → R-envelope (§3, oracle
`rateEnvelope`) → wire supply anchor + re-pin. Withdraw stays exact (Phase C).

### 9b. UPDATE — A4.2a done (commit `440eca40`); bucket-twin requirement found

`weightedInvIdxTime` is now a maintained pool moment (add/remove in Utils, reusing the floored
`inverseContribution` so the cancellation is exact; drain-to-0 remove test). Validated to 1 atom.

**Requirement for the fair at-risk correction:** it needs each at-risk bucket's OWN
`weightedInvIdxTime` to subtract that bucket's contribution to the pooled base
(`base − Σ_atrisk(bucketFairTerm) + Σ_atrisk(exactBracket)`). That value couples entry-time and
entry-index per swap → NOT derivable from the bucket's existing aggregates → needs a **Bucket twin**
field (mirroring `weightedInverseIndex`), making `weightedInvIdxTime` twinned (pool = Σ-buckets)
rather than pool-only. Small/mechanical, but touches the Bucket struct + the tight remove-side stack.

**Why not skip the at-risk correction and use the unclamped pooled base as the anchor floor?** Unsound:
the FAIR mark has no `liqExt` but DOES carry `gainOvershoot` (a bucket's fair gain past its buyer-
collateral cap lowers the exact burn floor below the unclamped base), so the base can OVER-value the
floor. The at-risk correction (which reproduces `poolBounds` for at-risk buckets, base for calm) is
required for a sound, tight anchor.

### 9c. UPDATE — A4.2b done (commit `04040630`); pooledFairBounds spec

Bucket twin + `bucketStraightLineFairTerm` landed; Σ-buckets==pool invariant covers the twin.
`pooledFairBounds` (BucketBoundsLib, 5.7 KiB headroom) — the last pricing piece — is now fully
specified by a **loss-side / gain-side asymmetry** worked out here:

- **Loss side is FREE (auto-conservative).** With the worst-case `R_max`, the fair mark is pushed
  toward loss. Leaving a loss-heavy bucket in the *unclamped* base gives `base ≤ −backing ≤ true`
  (composeBounds floors the truth at −backing) — a valid, if loose, lower bound. A single global
  intersection with `−pool.lockedCollateral` bounds the worst-case tax without any per-bucket loss work.
- **Gain side NEEDS per-bucket correction.** A bucket whose fair mark is a GAIN above its buyer cap has
  `true = min(mark, buyerCap)` while the pooled base keeps the full (uncapped) gain → over-values. So a
  bucket must route to the exact `composeBounds` bracket whenever its fair *gain* can exceed the buyer
  cap. Wide bands (rate >16%) are always routed anyway; the open case is narrow buckets, where the gain
  can still exceed the cap (≈ `leverage·(rate−R)/rate·remaining/term`, which tops 1 at leverage 2).
- **Cheap check = gain-side only.** `_cheapFairCalm` keeps a (single-member, narrow) bucket in the base
  iff its fair-gain upper bound ≤ `capBuyerLB`, computed with **R_min** (min floating ⇒ max gain). This
  is the fair twin of `_cheapAccruedCalm`'s buyer-side test; the loss side needs no per-bucket check.

Concrete `pooledFairBounds(buckets, market, rateIndex, oracleIndex, R_min, R_max, pm)`:
```
fairLower = pooledStraightLineFairPnL(pm, R_max, …) − POOLED_DUST     // base (conservative loss)
for each occupied bucket b:
    expired         → correct to exact fair point − straightFairTerm
    _cheapFairCalm  → continue (stays in base)                        // gain-side proven safe
    else            → fairLower += _activeBucketBounds(…,R_max).fairLo − bucketStraightLineFairTerm(b,R_max,…)
fairLower = max(fairLower, −safeCast(pool.lockedCollateral))          // global loss-tax bound (sound)
```
R_min/R_max from endpoint `getBaseRateOracle` reads over `[ε, swapTerm]` (A4.3; Morpho→exact fallback).
Validate: differential fuzz `pooledFairBounds ≤ poolBounds.fairLower` (containment) across regimes —
the load-bearing soundness fuzz, mirroring the A3.2 cheap-calm effort. Then wire the supply anchor
(Cumulative-gated) + re-pin. **This is the soundness-critical pricing core — build it carefully, not fast.**

### 9d. UPDATE — A4.2c BUILT + validated (this commit)

`BucketBoundsLib.pooledFairBounds` + `_cheapFairCalm` landed, exactly per the §9c spec:
- base = `pooledStraightLineFairPnL(pm, rWorst) − POOLED_DUST`; `rWorst = BUY_FIXED?rMax:rMin`,
  `rGain = BUY_FIXED?rMin:rMax` (the fair floating leg is subtracted for BUY_FIXED, added for BUY_FLOATING).
- `_cheapFairCalm`: single-member + narrow + `fairPoint(rGain) ≤ capBuyerLB`. Single-member ⇒ degenerate boxes
  ⇒ `bucketStraightLineFairTerm(b, rGain)` is the EXACT fair point (fair mode is straight-line) and the
  box-min cap is exact, so the test is tight. `fairHi ≤ 0 → true` short-circuit.
- at-risk (incl. ALL heterogeneous): `fairLower += _activeBucketBounds(…,rWorst,allowNet=false).fairLo −
  bucketStraightLineFairTerm(b, rWorst)`. Expired: exact fair point − straightTerm. Global clamp
  `max(fairLower, −pool.lockedCollateral)`.

**Clean soundness result (better than the accrued path):** the intra-bucket harmonic residual CANNOT leak in.
Every bucket left in the base is single-member (exact, no residual); every heterogeneous bucket is corrected,
and since the fair pool is linear in the moments, `bucketStraightLineFairTerm` removes that bucket's base
contribution EXACTLY (residual cancels) before adding its sound `composeBounds` bracket. So each bucket
contributes either its exact single-member value (calm) or its exact `composeBounds` bracket (at-risk).

Validated (flat MockOracle ⇒ envelope exact, `rMin==rMax`): `test_fairContainment_mixed_atRisk` (hetero +
single-swap, deep-clamp regime: pooled −613.2M ≤ exact −607.9M) + `testFuzz_fairContainment` **20k runs green**
(narrow+wide bands, 0.5×–4× index moves, varied notionals/pool/elapsed). Tier2 (8) + Tier3AtRisk (5) unchanged.

### 9e. ⚠️ BLOCKING A4.3 FINDING — at-risk correction MUST use the per-tenor rate, not rWorst

The A4.2c correction prices the at-risk bracket at `rWorst`. Under the flat oracle (this step) `rWorst ==
per-tenor rate`, so it reproduces `poolBounds` exactly and containment is tight. **Under a NON-flat envelope
(Index oracle: monotone in tenor; `rMax > per-tenor` for short tenors) this is UNSOUND for a gain-capped
heterogeneous bucket**, because `composeBounds.fairLo` is NOT monotone in R there:
`lower = pnlLo − gainOvershoot`, and raising R lowers `pnlLo` (↓lower) but also lowers `pnlHi` ⇒ shrinks
`gainOvershoot` (↑lower) — the caps are rate-independent. Concrete: per-tenor `pnlLo=100,pnlHi=200,cap=50 ⇒
lower=−50`; at `rMax` `pnlLo=80,pnlHi=120 ⇒ gainOvershoot=70 ⇒ lower=10 > −50`. So `composeBounds.fairLo(rMax)`
can EXCEED `composeBounds.fairLo(per-tenor)` ⇒ `pooledFairBounds > poolBounds.fairLower` ⇒ over-values the floor.

**Fix (A4.3):** the at-risk correction must add `composeBounds.fairLo(per-tenor rate for THAT bucket)` (the
exact rate `poolBounds` already batch-reads), while the SUBTRACTED base term keeps `rWorst` (it must match the
`rWorst` base). `rWorst`/`rGain` stay only on the base and the cheap-calm gate — where cheap-calm guarantees no
gain cap binds, so the monotonicity hole never appears. Mechanically: read the per-tenor `fairRates[i]` for the
(few) at-risk buckets inside the loop and pass it to `_activeBucketBounds`, exactly as `poolBounds` does. This
is sound for ANY envelope and leaves the flat-oracle A4.2c behavior byte-identical.

### 9f. UPDATE — A4.3 BUILT + validated (this commit)

`pooledFairBounds` now reads the oracle itself (two-pass, mirroring `poolBounds`): it batch-reads the per-tenor
base rates for the ACTIVE occupied tenors, takes the envelope `[rMin, rMax]` as the **min/max over those actual
occupied tenors** (sound for ANY oracle shape — no continuous-span interior extremum to miss, so NO
`rateEnvelope` interface change is needed, superseding §3/§7-A4.0), and prices each at-risk bucket at its OWN
`fairRates[j]` (§9e). At-risk buckets thus contribute EXACTLY `poolBounds`' fairLo (same rate, same
`composeBounds`) — sound by construction, not by a monotonicity argument. Signature dropped the `rMin,rMax`
params (now internal). Cheap-calm buckets fold into the base at `rWorst` (checked at `rGain = rMin`, the
max-gain rate, so calm ⟹ the exact path applies no gainOvershoot — conservative for any own-rate ≥ rMin).

**Second bug found + fixed (the load-bearing one this pass):** `SwapFormulas.pooledStraightLineFairPnL`
guarded the remaining-float leg with `invIdxDt > 0` (guard-to-0). Applied at the POOL level in the base but at
the BUCKET level in `bucketStraightLineFairTerm`, this broke LINEARITY for EXPIRED buckets (`invIdxDt < 0`,
past-maturity remaining tenor), so the at-risk/expired correction didn't cancel the base term and OVER-valued
the floor (targeted witness `test_fairContainment_gainCap_decreasingCurve`: 779 > 748 tokens). Fixed by making
`remFloat` SIGNED (`invIdxDt != 0`, magnitude·sign) so the pool value is linear in the per-bucket moments and
the cancellation is exact; ACTIVE buckets (`invIdxDt ≥ 0`, the whole E415 supply path) are byte-unchanged.

Validated: `testFuzz_fairContainment` (flat) + `testFuzz_fairContainment_tenorVarying` (Index-shaped curve) +
`test_fairContainment_gainCap_decreasingCurve` (expired + gain regime) all green @15k; `testFuzz_fairPool_matchesExact`
@8k; Tier2 (8). **pooledFairBounds is now sound for any oracle and any active/expired mix — ready to wire (A4.4).**
