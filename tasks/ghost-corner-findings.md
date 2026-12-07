# Bucket Ghost-Corner Findings — Impact Summary (Findings 1 & 3)

All figures are pool-wide share-price (mint/burn) impact, measured on prod geometry (7×15d buckets,
90d term, band 4, Cumulative) via `ZZStaleTaxSweep.t.sol` / `ZZFeeGhostSweep.t.sol` (throwaway probes).
Common trigger for both: a member departs (early exit, liquidation, or cross-generation settlement
after ring reuse) while others remain — same-generation settlement resets the bucket cleanly.

## Finding 1 — stale `minMemberNotional` (rate/index/time ghost) — **FIXED**

Departed dust at a rate extreme left the Samuelson certifier dead; the ghost corner priced the
surviving cohort. Fix (branch `fix/bucket-certifier-ghost-corners`): fresh survivor-min bound from
`sumNotionalSq`.

**Pre-fix conditions needed (all at once):**
- **Notional skew essential** — certifier fully dead only when dust ≤ bucketTotal/65
  (~5 USDC collateral beside ≥~350 USDC combined); partial degradation from ~1/10.
- **Leverage ≥ 3x** — 1.5x/2x measured zero everywhere; 3x → 8–12% late-life; 4x → up to 28%; 12x → up to 78%.
- **Big bucket** — >1% pool tax additionally needed bucket notional ≈ 4–6× pool NAV.

**Post-fix:** 0.00bp in every scenario (incl. 12x worst case); stale/clean prices bit-identical.
Regression: `RolloverStaleBucket_Resolved.t.sol` (auditor PoC, all 3 rate conventions, ≤0.1bp).

## Finding 3 — fee box never recertified (`minFeeSum`/`maxFeeSum` ghost) — **FIXED**

Fix (same branch, cf502c99): weightedFeeSq moment + fee-axis certification in certifiedBoxTighten,
gated for legacy buckets like sumNotionalSq. Every departed-ghost sweep scenario below now measures
0.00bp; live outliers unchanged (finding 2). Regression: FeeGhostPremiumSwing_Resolved.t.sol.
Pre-fix impact profile (kept for reference):

A departed member's feeSum (utilFee + riskPremium at entry) persists as a box corner forever. The
fee axis is **unbanded** (bucket key = baseRate only), so any premium co-buckets.

- **No skew needed** — the box is notional-blind: a $1 ghost poisons identically to a $300M ghost.
  `minCollateral` provides zero mitigation (contrast with finding 1).
- **FeeSum-gap knee by leverage** (gap between departed extreme and survivors):

  | LM | Gap that trips | First fires | Once tripped (600M bucket / 5M NAV) |
  |----|----------------|-------------|--------------------------------------|
  | 2x | 3.5pp safe; 4pp trips | last ~5d | 37–44% burn |
  | 3x | 1pp safe; 1.25pp trips | last 7–20d (grows with gap) | 19–45% burn |
  | 4x | <0.5pp | last 10–30d | 10–58% burn |

- **Magnitude** ≈ half of (poisoned bucket's combined buyer+pool collateral / pool NAV);
  >1% tax needs the bucket to hold ~2% of NAV in combined collateral (~$95k on a $5M pool).
  Equal-weighted 6-bucket book (bucket = NAV/6): **4.6% burn tax at a 1.5pp gap, 9% at 3pp**,
  during that cohort's last 1–3 weeks. High-fee ghosts additionally tax **mint** (~1.4% at 3x).
- **Realism:** riskPremium runs 0.5–3% live → gaps to 2.5pp are ordinary recalibration.
  **3x/3.5x (coded deploy configs) are exposed by routine premium drift + one exit/liquidation.**
  2x needs >3.5pp: unreachable from normal calibration, reachable after premium spikes (>4.5%) or
  via utilFee near kink (maxKinkFee 20–30%).

## Finding 2 — live extreme member (no removal, certifier irrelevant) — **FIXED (skewed variant)**

A live small swap at an in-band extreme widens the box legitimately; the whole bucket pays
bracket pricing when the cap-bind gate trips. Not a ghost — no fix-1/3 change helps.

**Fix (`fix/live-extreme-mass-cap`, stacked on the cap-basis branch):** weighted Chebyshev mass
cap on the bracketed route — the stored second moments bound the notional that can sit near a box
extreme, and each cap-bound bracketed mark re-prices as the whole bucket on the clamped (μ±d) box
plus a near-mass correction charged at the full-box extreme (both axes; overshoot fold included,
P2′-preserving; `buyerCapBinds` stays full-box). Gated: cap-bind marks only, hot-data pair screen
for 2-member books, `MASS_CAP_MAX_PER_SCAN = 8` valve. Zero calm-path cost (gas gates re-passed
isolated on both suites incl. a 63-bucket whale+dust adversarial regime under the EIP-7825 cap).

**K calibration (swept 16/32/64, day-5 burn tax):** L2 (4x high-util) 13.1% → 19.0% → 27.7%
(≈pre-fix — the clamp-inside-box condition fails first on moderate skew); L3 (12x) 17.3% → 9.9% →
10.5%; L8 (3.5x) 2.65% → 1.8% → 1.4%; FV1a (2x/5pp fee) 2.7% → — → 0.7%. **K=16 shipped** — it
minimizes the worst launch-leverage residual.

- **Rate axis, live dust — pre-fix:** 1.5x/2x → zero; 3x → 8–12% late-life; 3.5x → 17–28% from
  day one; 4x → up to 28%; 12x → up to 76%.
  **Post-fix (K=16):** 1.5x/2x → zero (unchanged); 3x → 0 until late-life, ≤4.6% day-5 (L6),
  ≤1.6% max-ghost (L7); 3.5x → 2.1–2.7% (L8, was 17–28%); 4x → ≤13.1% late-life high-util (L2,
  was ~28%), ≤0.07% at auditor scale (L1); 12x → 17.3–22.7% (L3, was up to 76%).
- **Skew NOT essential at high LM** — two EQUAL members spread across band 4 (no dust): ~6bp at 2x,
  but 36% at 3.5x and 39–45% at 4x. This equal-dispersion tax is **fix-2-resistant** (variance is
  genuinely large; a mass cap can't tighten it) — remedies are finer bands or a leverage cap.
- **Fee axis, live outlier — pre-fix: the finding-3 knee table carries over exactly** (live 2x/5pp:
  41–45% vs departed 43.6%; live 3x/1.5pp: 23–24% vs departed 22–24%; 3.5pp at 2x: zero both ways).
  Same mechanism, two entry paths: departed extreme = finding 3 (fix 3 cures), live extreme =
  finding 2 (the corner is legitimately occupied — the mass cap is the fix).
  **Post-fix (K=16):** 2x/5pp → 0 until ~day-10, then 2.6–2.8% (FV1a, was 41–45%); 2x/3.5pp → zero
  throughout (FV1b); 3x/1.5pp → 0 until ~day-7, then 1.4–1.5% (FV1c, was 23–24%).
- **Rate volatility does not break the 2x bound** — the tax prices *dispersion between members*,
  and a rate move is common to the bucket (moves the level, not the in-band spread). Big adverse
  moves instead surface the separate cap-bind residual (keeper-latency-bounded: ~0 buyer-side,
  ≤48bp pool-side with daily marks — prior float-path/liquidation batteries), and drive the
  liquidation/exit churn that creates finding-3 fee ghosts. Caveat: these probes ran benign paths;
  the adverse-path evidence is from the cap-bind campaign, not a re-run of the dust scenarios.
- **Equal-dispersion controls re-measured post-fix — unchanged, as predicted** (the pair screen
  correctly identifies genuinely-large variance and skips): B0 band-0 19.7%/9.8–7.7%; D1 2x
  ~6–7bp; D2 3.5x day-5 36.5%; D3 4x 39.7–45.5%. Remedies stay finer bands / leverage cap.
- **Paired / floating-side re-measurement (the finding-4 knock-on) — done, and it found a
  coverage gap that is now fixed.** The PL fixtures buy the FLOATING market with the fixed twin
  quoting a 25bp bumped spread above raw (surplus axis live). Two results:
  (1) the spread itself is immaterial — PL8 with 25bp and with zero spread are bit-identical, so
  the flat-mock L-tables stand for paired markets as far as the surplus axis is concerned;
  (2) the FLOATING side brackets whale+dust buckets **without cap-bind** (pool-side liquidation
  danger alone; buyer caps inert), which an interim overshoot-only fold gate skipped entirely —
  62–67% burn tax at 3.5x, worse than any fixed-side pre-fix cell. The shipped fold gates on the
  bracket alone. **Post-fix floating side:** 2x → zero (PL4); 3.5x max ghost → 10.4–13.1% (PL8,
  was 62–67% gated); 3x auditor ghost → 0 / 26.7% / 40.5% by day (PL6); 4x high-util →
  0 / 38.7% / 26.6% (PL2). The 3–4x floating residuals (26–40% at specific life stages, vs 4.6%
  and 13% on the fixed side) have a different binding structure than the fixed side. Day-5
  floating mint premium ~68% is the sound mint-side full-loss-floor conservatism, untouched by
  the fold by design.
- **Floating-residual decomposition (follow-up DONE — ZZFloatResidualProbe):** the mass cap IS
  applied (P6 day-5: box clamps 7.9% → 7.1%), but d = 4σ is **cohort-spread-dominated** (two
  300M survivors 0.4pp apart → σ = 0.2pp → d = 0.8pp), so the clamp recovers only half the
  dust's widening; the tightened loss corner (−3.00M) then crosses the **pre-liquidation
  trigger floor** (capPoolMin·(1−liqInc) = 2.86M), fires liqExt, and slams into the
  −totalPoolBacking floor (−3.11M) while the clean control's corner (−2.10M) sits under the
  trigger — the cliff is nearly the whole 40%. Overshoot is 0 on every mark. Mechanism
  asymmetry: on BUY_FIXED a high-rate dust moves the MINT-side corner; on BUY_FLOATING it moves
  the BURN-side corner straight into the trigger — that is why the fixed-side tables are benign
  at the same shapes. These are high-utilization cliff cells: books whose corner sits under the
  trigger pay ~zero.
  **K is not the lever**: K=8 probe (d = 2.8σ, charge n/8) trades PL6 40.5%→31.6% and L2
  13.1%→9.8% against L3 17.3%→32% (41.6% day-89) and PL8 13.1%→20%; PL2 doesn't move. K=16
  stays. Remaining remedies are structural (a dust-mass-targeted clamp keyed off
  minMemberNotional rather than variance — separates cohort spread from the outlier; new
  machinery, own proof burden) or parametric (finer bands shrink in-band cohort σ; leverage
  cap) — future work, priority driven by whether floating-side high-util books are expected at
  launch.
- **Proofs/coverage:** per-arm Halmos containment (bitwuzla, 211s+46s) + composeMassCapBounds
  wellFormed (z3, 993s); fused==ref routing pin on an applied whale+dust storage book;
  ref-vs-transcription differential (4096 runs); 20k-run multi-member soundness carrier vs
  single-member ground truth.

## Policy summary

- **≤2x, interior bands, feeSum spread ≤3.5pp (+ daily keeper marks) → zero measured tax** across
  all probes, pre/post fix, under any rate path measured or modeled.
  Standing exception: band 0 (<1.5% books) is bracket-only and leverage-independent (8–20%).
- **Fixes 1 and 3 both shipped** on `fix/bucket-certifier-ghost-corners` — every DEPARTED-extreme
  ghost axis now recertifies. **Fix 2 (skewed live extremes) shipped** on
  `fix/live-extreme-mass-cap` — the post-fix knee tables above apply. What remains open is the
  equal-dispersion variant (genuinely large variance; fix-2-resistant by design) and elevated
  residuals at leverage extremes (12x) — market-parameter territory (finer bands / leverage cap).

## Finding 4 — Paired collateral omission underprices LP burns (M-07 family) — FIXED

- **Mechanism (distinct from 1–3):** not a stale box — a wrong RECONSTRUCTION BASIS. buySwap sizes
  buyer collateral off the larger paired quote (bumped vs raw), but every bucket buyer-cap rebuild
  (`_dualBoxMinCaps`, the overshoot fold, `anyBucketCapBinds`) used the local rate box + fee box.
  On the lower-quoted side the cap was understated even with perfectly fresh boxes → false
  cap-bind → bracket-floor burn. PoC: burn 1.16411 vs exact 1.18630; 1.11M USDC on a 100M pool
  transferred from the withdrawing LP to the remaining LP.
- **Fix (`fix/paired-collateral-cap-basis`):** per-bucket cap-surplus axis. Member coordinate
  d' = largest fee-like delta with calculateBuyerCollateral(n, rate, feeSum + d', …) ≤ posted
  collateral — exactly inverted from STORED position fields (`PoolInternalsLib.capSurplusOf`), so
  add/remove stay in bit-exact lockstep with NO new per-swap storage and ZERO SwapCore delta.
  Box + linear/square moments follow the fix-3 template (certified tightening covers departed
  surplus ghosts); consumption adds the box-min surplus to the fee coordinate at every buyer-cap
  site (cap-only — never a PnL leg, never a new corner dimension).
- **Verified:** resolved PoC regression (no false cap-bind, burn == exact accrued, early exit ==
  hold-to-maturity); adversarial certifier fuzz + containment on the new axis; hot-copy
  differential pins; premise carrier (P2') re-proven at worst-case surplus; full suite at the
  9-known-failure baseline; both occupancy gas budgets pass under --isolate (worst single-mark
  withdraw 15.57M vs 16.777M cap).
- **Knock-on (RESOLVED):** the finding-2 knee tables were measured on flat-mock caps; the
  bumped/raw pair re-run (PL fixtures, finding-2 section) showed the spread is immaterial to the
  tables — but surfaced the floating-side bracket-without-cap-bind gap, fixed in
  `fix/live-extreme-mass-cap` (fold gates on the bracket alone).

## Post-fix audit sweep — residuals (2026-08-23)

Three parallel read-only sweeps over the whole fix train (moment-coverage matrix, exit-door
value-basis, adversarial fix-regression) turned up no new high/medium value-extraction bug. The
direct-LP mint/burn path has no exploitable round trip; the two dominant recent fixes (min(accrued,
fair) vest sizing + the H-06 homogeneity gate + accrued-only burn floor) close the primary two-door
mismatches. What follows are the residuals worth recording. None is a mispricing of the direct-LP
withdraw path.

### R1 — Conservative vest floor: bound scoped, not a mispricing — **DOCS+TEST SHIPPED**

`vestSettlementJump`'s fallback branch (`jump = realizedNavChange + originalPoolBacking`,
`PoolInternalsLib.sol:128-134`) carried a comment claiming a *provable UPPER bound on the true
jump* via the collateral clamps. False as written: the clamp argument only telescopes when the
with- and without-marks sit on the same side of the **bucket-level** loss clamp. With the with-mark
pinned at the clamp and survivors net-positive, the raw netted marginal is lower than
`-originalPoolBacking` by up to the survivors' caps. What IS provable — and what the branch actually
needs — is that the floor covers every **transactable** release: the bracket route is
per-member-capped, and the netting gate admits a mark only when no per-swap cap can bind (there the
marginal is the swap's own cap-slack value ≥ -originalPoolBacking). The excess lives only on marks
the netting gate keeps out of transactable prices, so no extraction. Comment corrected + both
directions pinned by `VestConservativeFloorCapPinned.t.sol` (commit `d471fe12`, on
`fix/live-extreme-mass-cap` — vesting-adjacent, cherry-pickable to a vest branch). Severity:
low-medium (wrong invariant text, no live extraction found).

### R2 — Dust-bucket short-circuit suppresses the `capBinds` signal (adapter-only) — **OPEN, low**

`BucketBoundsLib.sol:346-355` `continue`s before any overshoot computation when a bucket's
`totalBuyerCollateral` AND `totalPoolBacking` are both ≤ `poolTotalCollateral / DUST_BUCKET_DIVISOR`
(1e6). `buyerCapBinds` (`BucketBoundsLib.sol:664`) is only set on the tight path, so a
buyer-side-liquidatable member inside a dust bucket never trips it. **Consumer is adapter-only:**
the flag gates the permissionless adapter exit only — read off the withdrawal's own fold in
`VirtualShareLib._requireForcedExitOpen` (E421); the `anyBucketCapBinds` view serves Views and tests. The direct-LP mint/burn path never reads
`capBinds` (it consumes the bounds, which for a dust bucket are the always-sound full-box bracket),
so direct LPs are unaffected. Blast radius: a forceDeallocate permitted just ahead of a dust
member's liquidation, bounded to ≤1e-6 of pool collateral per dust bucket by the threshold that
defines "dust." The gap is that the suppression is **undocumented** — the dust-divisor comment
claims only price-impact soundness. Fix options: document, or hoist the `capBinds` computation ahead
of the short-circuit. Severity: low (adapter-only, dust-bounded).

### R3 — Mass-cap valve is order-dependent (`MASS_CAP_MAX_PER_SCAN`) — **OPEN, low (griefing)**

The valve budgets 8 mass-cap *tightening applications* per withdraw scan
(`BucketBoundsLib.sol:405,454-456`), consumed in ascending bucket-id order. It does NOT push netted
buckets into bracketing, and it never makes any bucket worse than the pre-feature full-box bracket:
past the budget, an eligible bucket simply forfeits the *narrowing* and reverts to the (sound,
wider) bracket it would have had before the mass cap existed. Because consumption is scan-order
first-come, an actor holding ≥8 mass-cap-eligible (cap-bound live-extreme) positions in lower-id
sub-buckets can exhaust the budget so a higher-id victim bucket forfeits its tightening. Non-
extractive (widening the spread is incumbent-favored and taxes the attacker's own transactions too)
and carries a standing per-position funding cost. See R-remedy below for the prioritization option.
Severity: low (griefing, no self-extraction).

### R4 — H-06 gate is cheaply and permanently armable — **OPEN, medium (griefing), design pass needed**

`minEntryTime` is a min-over-ever-added: widened down on add (`Utils.sol:2157`), ratcheted up only
by the certifier's Samuelson bound (`PoolInternalsLib.sol:522`), zeroed on full drain
(`Utils.sol:2356`). In a whale+minnow survivor set the certifier's √((N−n)/n) term is too wide to
lift `minEntryTime` past a *departed* oldest member's entry time, so the ghost pins it at window
open. From `t0 + swapTerm` onward the homogeneity gate (`PoolInternalsLib.sol:125-126`) reads a
FALSE positive on every forced exit and buyer-side liquidation in that bucket, booking the
conservative floor (≈ seized + backing) where the exact branch would book ~0. Arming is one dust
swap opened at window open + early-exited, plus one live minnow to keep the ratio degenerate; it
never disarms until the bucket fully drains. The floor is fail-closed, over-reserves, and drips
back, so each event is bounded and self-healing — the concern is **unbounded aggregate griefing
cost** on a high-traffic armed bucket, and it feeds the accepted vault-layer JIT dilution (bigger
reserves = bigger dilution pot).

**A fixed-depth tracker is NOT a real fix.** Tracking the second-oldest entry time defeats the
one-swap arm but is bypassed by two swaps removed in sequence; a depth-K tracker is bypassed by K+1.
The bucket stores no per-member entry times, so order statistics can't be recovered from aggregates
after arbitrary removals — a depth tracker only raises the arming price to K+1 dust swaps.

**Robust direction:** the protocol already maintains an order-preserving structure that answers the
gate's real question. `expiryQueue[marketId]` is entry-ordered (`SwapCore.sol:1016`); since a
market's swaps share `swapTerm`, entry order == expiry order, and `expiryQueuePointer` +
`hasExpiredUnsettledAtHead` (`SwapCore.sol:1781`) already track whether the oldest UNsettled swap
has matured. A cleanly-departed swap advances the pointer (the ghost does not), so the queue
distinguishes "old member left" from "old member matured and still sitting there" — exactly the
true-vs-false-positive line the gate gets wrong. The gap is that the queue is per-market while the
gate is per-bucket, so deriving a per-bucket "contains a matured-unsettled member" signal from the
queue is its own design pass. Lighter alternative: accept the self-healing fallback and ship a
regression that bounds the aggregate griefing cost. **This fix belongs on its own branch off dev**
(H-06 vesting path, distinct from the mass-cap bracket stack; #1121 already merged to dev).

**Update (2026-09-07, fused time-axis certificate):** the certifier's entry-time half-width was the
genuine √ratio term PLUS an epoch-timestamp floor artifact — E[t²] − ⌊t̄⌋² fabricates ~2·t̄·frac(t̄)
≈ 1e9 s², a ~12 h half-width × √ratio on any cohort at production timestamps. With the fused form
(`PoolInternalsLib._certHalfRaw`) the residual half is the true σ_t·√ratio ≈ the whale-to-minnow
entry gap. R4 stays OPEN: the arm still works when the minnow sits further after the organic whales
than the ghost led them (VestArmedBucketCostBound's fixture, 1-day lead vs 3-day gap). What closed is
the lead-free arm — the old fixture's 4-day lead against a 2-day gap no longer arms
(`test_ghostLeadBeyondGap_certifiedAway`), and its ~41k USDC cost figure was measured under the
artifact. Similar-notional cohorts get no false arm at all (DbgCertHalfTimeAxis: 12.2 h window → 0).
