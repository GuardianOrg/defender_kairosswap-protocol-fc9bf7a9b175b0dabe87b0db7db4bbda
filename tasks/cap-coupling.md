# Plan: Per-member fee-coupling of the buyer cap (bucket bounds bracket)

## Goal

When a bucket misses the netting gate, the composition bracket cross-pairs fee corners: the
gain corner is evaluated at the high-fee corner (fHi/pHi) while the cap that limits it
(`capBuyerMin`) is computed at the low-fee corner (fLo/pLo) — bracketing a member that doesn't
exist. Fix: evaluate each fee corner's gain against THAT corner's own buyer cap, inside the
corner enumeration (`SwapFormulas._dualPnlRanges`), and pass the resulting coupled
`gainOvershoot` to `composeBounds` per mark.

**Scope boundary:** fee/premium coupling ONLY. The cap's rate argument stays at the box-min
|base| — base-rate-dimension coupling is DEFERRED (gain(r) and cap(|r|) are both
piecewise-linear-convex, so their difference is not corner-attained without breakpoint analysis
at the r=0 crossing + the compound-escape regime). The enumerated netting gate IS coupled
(its own droppable commit); the calm-certificate gate keeps box-min `capBuyerMin`.

## Why (measured)

`DbgCapBindTax.test_dbg_D_feeConservatismSplit` decomposes the fee-dispersion burn tax into
real limited-liability haircut vs excess bracket conservatism: ~91–98% excess (recoverable by
this change), ~2–9% real (scheme-independent — fees leveraged ÷LM and fused with the base leg
at settlement; must stay, else uncollectable fee income is over-recognized). Fee dispersion
moved cap-bind onset 28–33 days earlier and added +1900–3300 bps vs an identical-mean control
(concentration-inflated ~6× vs a realistic ~10% bucket share). The tax hits the burn side only
(`gainOvershoot` enters `lower`; `upper` is loss-side).

## Soundness argument

At fixed (rate, index, entryTime) corners, member PnL is LINEAR in (fee, premium) in every
branch (compound accrued splits base from a linear fee slice; the fee-exclusion clamp kinks on
the t-axis only, which `_entryTimeCorners` enumerates), and `calculateBuyerCollateral` is
linear in (fee, premium). So per-member (gain − cap) is corner-attained in (f,p). The cap's
rate arg at box-min |base| under-approximates every member's cap in the rate dimension.
Per-notional homogeneity preserves Σ-composition. The `_negFoldEscapeCover` folds into the
signed overshoot max PRE-clamp (accrued mark), mirroring `accruedHi += cover`.

## Implementation (shipped in this branch)

1. `SwapFormulas`: `_baseAbsRange` helper; `capAt[c][d]` hoisted pre-loop in `_dualPnlRanges`
   (struct-out signature) + the single-mark twin `calculateBucketPnLCornerRange` (third return);
   `DualResult.accGainOvershoot/fairGainOvershoot`; `CornerRangeParams.leverageMultiplier`.
2. `BucketBoundsLib.composeBounds`: `capBuyerMin` param → precomputed `gainOvershoot`;
   `_activeBucketBounds` passes the mark-matched overshoot; `buyerCapBinds = accGainOvershoot > 0`
   (non-maskability: a liquidatable member forces a positive overshoot at its own fee corner).
3. Enumerated netting gate buyer-side: `accGainOvershoot == 0 && fairGainOvershoot == 0`
   (strictly more sound nettings; certificate gate unchanged).
4. Halmos P2 → P2′ (`gainOvershoot ≥ Σ(vᵢ−colᵢ)⁺` assumed; buyer half carried by
   `BucketCapCouplingPremise`); `BucketBoundsRef`/`BucketCornerRange`/probe lockstep.

## Validation — DONE (2026-08-03)

- [x] `pnpm halmos` — 51/51 properties green. The containment theorem needed a proof
      decomposition (containment at the premise-minimal ogMin + a gainOvershootOnlyLowersLower
      lemma, mirroring the liqExt corollary) AND a solver split: the wide-but-linear containment
      queries are z3-intractable (600s+) but bitwuzla-easy, while the mulDiv liqExt lemma is the
      exact converse — new `BucketBoundsBitwuzlaHalmos` contract, two-leg script/CI.
- [x] `BucketCapCouplingPremise` at 40k runs green (P2′ carrier + regression pin + neg-fold witness).
- [x] Containment suite green (122 tests): fused==ref bit-identity, dual==single==caps identity
      incl. overshoots, 30k-run adversarial straddles, CalmCertificate (cert==enum fire-parity),
      NettingIndexResidual, ProdBucketNettingTax.
- [x] Guard suite 63/63 — guard fires strictly less often, never misses a genuine bind.
- [x] Two-compile confirmation (`docs/lp-withdraw-tax-findings.md` Part 9): fee-channel excess
      1368–3320 → **0 bps** at days 60/75 (2–3×); onset at 2× day 87 vs control never; dilution
      CLOSED; base channel unchanged (1198–2154 bps — the deferred rate-coupling remainder).
- [x] `DbgCertMissOccupancyGas` worst case 13.17M vs 16.78M cap — no regression.

## Out of scope (deferred)

- ~~Base-rate-dimension coupling (the base-dispersion excess channel, also ~91–98%) — needs its
  own breakpoint soundness story.~~ **SHIPPED 2026-08-04** (`_foldOvershoot`, commit 2f631494):
  full (rate, fee, premium) coupling with the ±MIN_RATE kink points injected as evaluation
  points. The anticipated "breakpoint analysis at r=0" dissolved (effectiveRate's floor makes
  cap flat across [−m, m] — kinks only at ±m); the real subtlety was the OPPOSITE convexity:
  the compound accrued leg is CONCAVE in rate, handled by a tight chord-deviation pad
  ceil(n·Δy²/32) on rLo ≥ 0 and a bail to the old box-min fold on the synthetic rLo < 0 regime.
  Pre-onset base-channel excess 1198–2154 → ~0 bps; fee channel bit-identical; calm gas BELOW
  the pre-coupling baseline. See `docs/lp-withdraw-tax-findings.md` Part 10,
  `scripts/verify_rate_axis_coupling.py`, and the extended `BucketCapCouplingPremise`.
- Certificate-gate coupling (fast path stays box-min, conservative one-way).
