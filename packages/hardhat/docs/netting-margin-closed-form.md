# Netting-margin leak: closed-form derivation

> First-pass symbolic analysis of the entry-time convexity leak that `SwapFormulas.nettingMargin`
> covers. Goal: replace "the whole coefficient is fuzz-fitted" with "the functional form and leading
> coefficient are *derived*; only an O(1) safety multiplier and a bounded higher-order remainder stay
> empirical." Companion to the measurements in `NettingIndexResidual.t.sol` and the soundness-scope
> comment in `BucketBoundsLib._activeBucketBounds`.

## 1. What "the leak" is

The netted mark values a heterogeneous bucket by plugging *aggregate* (notional-weighted) parameters
into the single-swap valuation `v`, instead of summing per-swap valuations:

```
leak  L  =  N · v(P̄)  −  Σᵢ nᵢ · v(Pᵢ)
```

where `Pᵢ = (Rᵢ, tᵢ, idxᵢ, …)` is member i's profile and `P̄` the notional-weighted mean. `nettingMargin`
must dominate `|L|` on both the fair and accrued marks so the netted point can never be moved against
the pool (theft) or against the LP (dilution). Everything below is Cumulative-convention, the only regime
the danger gate nets (Spot is gated out upstream). All members share one bucket, so notional weights are
`nᵢ/N`; write `E[·]` for the notional-weighted mean, `Var`/`Cov` for the central moments the bucket stores
(`weightedTimeSq`, `weightedRateSq`, `weightedRateTime`).

## 2. Which terms leak — term-by-term elimination

Decompose the fair per-member PnL (BUY_FIXED; BUY_FLOATING is the sign mirror) into the five pieces
`calculateBucketUnrealizedPnL` assembles, with `elapsedᵢ = now − tᵢ`, `remᵢ = T − elapsedᵢ`, `T = swapTerm`:

1. **Fixed leg, accrued + remaining.** Straight-line on the fair mark:
   `nᵢRᵢ·elapsedᵢ/Y + nᵢRᵢ·remᵢ/Y = nᵢRᵢ·T/Y`. The entry time **cancels** — the split is internal.
   Summed, this is `Σ nᵢRᵢ·T/Y`; the aggregate is `N·R̄·T/Y`. Both equal `T/Y · ΣnᵢRᵢ`. **Zero leak.**
   (This is why `NettingIndexResidual.test_rateBandLeak_vsWidth` measures ~0 fair leak in the pure
   rate-spread — the fair fixed leg is linear in the member's own rate and full-term, nothing to net.)

2. **Floating accrued.** `nᵢ·(oracleIndex/idxᵢ − 1)`. The harmonic-mean index
   `īdx = N / Σ(nᵢ/idxᵢ)` is defined precisely so `N·(oracleIndex/īdx) = Σ nᵢ·oracleIndex/idxᵢ`.
   **Exact, zero leak.**

3. **Remaining floating base.** `nᵢ·ρ·remᵢ/Y` with a single bucket-level projected rate `ρ`. `ρ` is
   homogeneous, so `Σ nᵢρ·remᵢ/Y = Nρ·(T−(now−t̄))/Y` exactly. **Zero leak** (`remᵢ` sums to `N·rem̄`).

4. **Unaccrued-fee exclusion.** Corrected exactly by `weightedFeeTime` (linear cross-moment). **Zero leak.**

5. **Cumulative remaining cross-term** `cumulativeRemainingCrossTerm(nᵢρ·remᵢ/Y, idxᵢ, oracleIndex)`
   `= nᵢρ·remᵢ/Y · (oracleIndex/idxᵢ − 1)`. This is the **only** non-factoring term: it multiplies the
   realized growth `gᵢ = oracleIndex/idxᵢ − 1` (index-dependent) by the remaining time `remᵢ`
   (entry-time-dependent), and `idxᵢ` correlates with `tᵢ` along the index path. The harmonic mean makes
   the marginal `gᵢ` sum exactly, but not its **product** with `remᵢ`. **All fair leak lives here.**

## 3. The dominant fair coefficient, in closed form

Write the leak of term 5 as a covariance. With unit-ish notional and `g` the realized growth:

```
L_fair  =  N·E[g]·E[ρ·rem/Y]  −  N·E[g · ρ·rem/Y]  =  −(Nρ/Y)·Cov(g, rem)
```

Along a Cumulative path at floating rate `ρ`, growth since entry is `gᵢ = oracleIndex/idxᵢ − 1 ≈
ρ·elapsedᵢ/Y` to first order, so `g` is affine in `elapsed` with slope `ρ/Y`. And `rem = T − elapsed`,
slope `−1`. Hence

```
Cov(g, rem) = (ρ/Y)·(−1)·Var(elapsed) = −(ρ/Y)·Var(t)         (Var(elapsed) = Var(t))
```

Substituting:

```
┌──────────────────────────────────────────────────────────────┐
│  L_fair  ≈  (Nρ/Y) · (ρ/Y) · Var(t)  =  N · ρ² · Var(t) / Y²  │
└──────────────────────────────────────────────────────────────┘
```

which is **exactly** `base` in `nettingMargin`
(`base = n·absRate²·Var(t)/(WAD²·YEAR²)`, with `ρ ↔ absRate`). The functional form the margin ships —
**quadratic in rate, linear in Var(t) (= O(bucketInterval²))** — is therefore *derived*, not fitted, and
the leading coefficient is analytically `1`.

**Numeric confirmation** (`/docs` model, K=10, rate 14%, 90d, mid-life, rate-homogeneous so term 5 is
isolated):

| entry window | leak / base |
|---|---|
| 3d  | 1.017 |
| 9d  | 1.016 |
| 18d | 1.014 |
| 45d | 1.009 |
| 90d | 1.000 |

Flat at ≈ 1.0 across the full reachable width, matching the `≈ 1.05` the Solidity residual test measures
(the residual 0.03–0.05 is the compounded-quote curvature and fee legs the first-order model drops —
higher order in `ρ·T/Y`, i.e. the `g ≈ ρ·elapsed/Y` truncation).

**Margin dominance (fair):** `fairMargin = 2·base + lin ≥ 1.9 × |L_fair|` — the derived leak is `≈ base`,
measured `1.05·base`, and the shipped `2·base` clears it with ~1.9× headroom. ∎ (leading order)

## 4. Why the accrued mark needs only `base/2`

The accrued mark applies **both** covariance corrections (`_fixedLegConvexityCorrection` for the
compounded branch, the exact linear `crossGap` for the straight-line branch — see
`calculateBucketUnrealizedPnL` lines ~874 and ~898). These cancel the entire **second-order** Jensen term
that term 5 contributes on the accrued side. What survives is the Taylor remainder:

- The **3rd-order** term vanishes for a symmetric entry-time spread (odd moment of a symmetric
  distribution) and is O(skew) otherwise;
- The leading survivor is **4th-order**, so the accrued residual grows as **Var(t)² ~ width⁴**, not width².

`NettingIndexResidual.test_rateBandLeak_vsWidth` measures exactly this quartic growth (each width-doubling
≈ 16×'s the residual). Since `Var(t) ≤ (bucketInterval/2)²` and the term is `O(Var(t)²)`, the accrued
residual is `~ (base)·Var(t)·(rate-curvature)` — dust below ~3d and worst-observed `≈ 0.19·base`.

**Margin dominance (accrued):** `accruedMargin = 0.5·base + lin/8 ≥ 2.6 × 0.19·base`. ∎ (empirical constant)

## 5. The linear tail and the per-member floor

Two contributions do **not** scale with `base = κ·Var(t)` and are covered by the additive tails:

- **Linear-in-rate tail** `lin = n·absRate/(WAD·1e7)`. At tiny `Var(t)` the `g ≈ ρ·elapsed/Y` truncation's
  next term (independent of Var(t)) and the discretization of a small member count dominate the quadratic
  base. This tail is linear in rate and W-independent, peaking at short intervals — matching the residual
  test's small-window behavior.
- **Aggregation floor** `memberCount · 64`. Each per-member mark floors its integer divisions
  independently, so `netted − Σ` diverges by ≤ O(1) atom per member regardless of magnitude. `64/member`
  sits ≫ the observed ~1/member need, keeping both margins strictly above the rounding noise at tiny
  notionals / short windows.
- **Cumulative inverse-index round trip (index-scaled, inside the floor).** One per-member term does
  depend on magnitude. Cumulative buckets store `W = Σ floor(nᵢ·RAY/Iᵢ)` and value the float leg as
  `I_now·W/RAY − n`, so the `< 1`-per-member floor loss in `W` becomes a float-leg error of
  `< memberCount·I_now/RAY` atoms. That is linear in the absolute index level, not the notional. The
  flat floor covers it only up to a bounded index scale. The supported range is `I_now ≤ 32·RAY`,
  where the round trip uses at most half the floor (`CumulativeIndexScaleEnvelope.t.sol`, with a
  128·RAY breach as the positive control). That range is an onboarding constraint on Cumulative
  reference sources (`launch-checklist-and-audit-scope.md` item 4), not something the margin proves.

## 6. Status: what is proven vs what remains empirical

**Derived (this note):**
- The leak's functional form `base = κ·Var(t)`, `κ = n·rate²/(WAD²·YEAR²)` — from the covariance identity
  `Cov(g, rem) = −(ρ/Y)Var(t)` in the single non-factoring term.
- The dominant fair coefficient is analytically `1` (measured `1.05`).
- The accrued mark is `O(Var(t)²)` (width⁴) because both 2nd-order corrections cancel — so `base/2`
  over-covers a term that is itself far smaller than `base`.

**Still empirical (remaining upgrade surface):**
- The O(1) safety multipliers (`2×` fair, `0.5×` accrued) vs a rigorous Taylor-remainder bound on the
  0.05·base fair excess and the 0.19·base accrued quartic constant.
- The exact `lin` / floor coefficients (order-of-magnitude argued, not bounded).

**Bounded by an operating assumption, not by the margin:**
- The Cumulative inverse-index round trip (§5) is analytically `< memberCount·I_now/RAY`. It stays
  inside the flat floor only for reference indexes `≤ 32·RAY`.

This narrows the empirical surface from "the entire coefficient" to "an O(1) constant multiplying a proven
functional form," and pins the leading term to a covariance identity. A complete proof would bound the
Lagrange remainder of the `g ≈ ρ·elapsed/Y` expansion over the parameter box; `NettingMarginClosedForm.t.sol`
encodes the dominance check (`derived bound ≥ measured residual`) as an executable regression in the interim.
