# Tier-2 Pool Valuation Aggregate — Scope

> **SUPERSEDED / REVERTED (July 2026).** The pooled path this note designs shipped and was then
> reverted as unsound (`atRiskCount` is a non-monotone read-time predicate) in `1ec408e3`; the
> implementation is archived on branch `archive/pooled-path`. Kept for the analysis only — do not
> implement from this document.


Status: **design / scoping**. Motivated by the LP-withdraw DoS (`lp-withdraw-tax-findings.md` Part 3b): `poolBounds` is O(occupied sub-buckets) on every LP op (~99k gas/bucket, bricks a withdraw at ~301 buckets).

**Naming (this branch already has a "Tier-1"):**
- **Tier-1** (existing, shipped on `bucket-bounds-optimization`): the *fused single-pass* `poolBounds` refactor — one occupancy scan + one per-bucket loop, expiry indices resolved **inline** (no precomputed 1810-word array, no second scan). A **constant-factor** cut; still **O(occupied buckets)**. The ~99k/bucket in the DoS analysis is measured *post*-Tier-1.
- **Tier-2** (this doc): a pool-level running **moment aggregate** that makes the *unclamped* pool value O(1) — an **order** reduction, not a constant-factor one.
- **Tier-3** (this doc, §4): the at-risk clamp correction that lets Tier-2 replace the per-bucket loop for real (the piece that actually removes the DoS).

**Non-goal:** removing M-15/16/17. Those are landed audit fixes and stay exact — Tier-2 *carries* them, it does not touch them.

---

## 1. What pools exactly, and what doesn't

Today there is no pool-level valuation state (`Pool = {totalShares, totalCollateral, lockedCollateral}`); the only granularity is the bucket. Every bucket moment is **additive** (a Σ over members), so `Σ bucket-moment = pool-moment`. The question is whether the *valuation* built on those moments is additive.

| Component | Uses | Pools exactly? |
|---|---|---|
| Fixed leg, straight-line (both accrued + remaining, swap's own locked rate) | `Σn·rate`, `Σn·rate·t` | ✅ linear |
| **Accrued** floating leg (Cumulative, index ratio) | `Σn/idx` (harmonic), `Σn` | ✅ linear |
| Fee exclusion + **M-17** (fee/time covariance) | `Σfee`, `Σfee·t` | ✅ linear |
| **M-16** (BUY_FLOATING straight-line base covariance) | `Σn·rate·t` | ✅ linear |
| **Remaining** floating leg, FAIR (projected forward rate per remaining tenor) | `projRate(tenorᵢ)·timeRemᵢ` | ❌ **nonlinear in tenor** |
| Fixed leg, **compounded accrued** (`exp`-based) + **M-15** correction | `Σn·rate²`, `Σn·t²`, local means | ❌ **nonlinear / local** |

**CORRECTION (2026-07-25):** an earlier version of this doc claimed "the fair basis pools exactly." **It does not.** The fair mark (`calculateTotalUnrealizedPnL`, `accruedOnly=false`) prices each bucket's **remaining floating leg** at a **per-tenor projected forward rate** — `getBaseRateOracleBatch(baseSwapRateOracle, trimmedTenors)` → `calculateBucketUnrealizedPnL`'s `remainingFloatingPayment` — so the term is `Σ nᵢ·projRate(tenorᵢ)·timeRemainingᵢ`, nonlinear in tenor for any non-flat curve (prod curves are non-flat: `getRateByTenor` / `blendedCcForTenor`). So **neither** transactable-adjacent mark pools exactly: **fair** is blocked by the projected leg, **compounded-accrued** by M-15.

**What DOES pool exactly** is the intersection — the **straight-line accrued** basis (no projected leg, no compounding): the fixed leg (both accrued+remaining at the swap's locked rate), the accrued floating leg (index ratio), and the M-16/M-17 linear covariance corrections. This is the conservative **straight-line accrued floor** (Option B below), computable O(1) from the **7 moments already committed** — no `Σn·t` needed, since `now·Σn·rate − Σn·rate·t` supplies the elapsed factor. That, not the fair midpoint, is Tier-2's exact-O(1) target.

---

## 2. Tier-2 state and maintenance

Add pool-level twins of the additive moments (a sibling struct keyed by marketId — **not** on `Pool`, to avoid changing the `Market` auto-getter tuple / storage layout):

```
P_notional   = Σ lpNotional
P_lpRate     = Σ weightedLpRate      (int256; Σ n·lpRate)
P_rateTime   = Σ weightedRateTime    (Σ n·rate·t) — also serves M-16 pool-wide
P_invIndex   = Σ weightedInverseIndex (Σ n·RAY/idx) — harmonic-mean numerator
P_utilFee    = Σ weightedUtilFee
P_riskPrem   = Σ weightedRiskPremium
P_feeTime    = Σ weightedFeeTime      — serves M-17 pool-wide
```

~7 slots. **Not** `Σn·rate²` / `Σn·t²` — those only feed M-15, which doesn't pool, so Tier-2 doesn't carry them.

**Hooks:** `Utils.addSwapToBucket` / `removeSwapFromBucket` already mutate every one of these per-bucket — add the same ± to the pool twin in the same function. O(1) per swap (~7 extra SSTOREs on `buySwap`, mirrored on settle/liquidate/early-exit — **buyer/settler gas, *not* the LP read path**).

**Validity window:** the aggregate is only consulted where the existing E415 gate already guarantees no expired-unsettled swap is in the queue head (the same invariant that makes bucket MTM accurate). No new expiry handling needed.

**Invariant guard (free regression test):** after every op, `recompute Σ buckets == pool twin` for all 7 moments. Cheap to assert, catches any maintenance drift.

### O(1) straight-line accrued evaluation (the exact-poolable target)

The accrued-only mark **drops the projected remaining leg entirely** (`accruedOnly` skips `getBaseRateOracleBatch`), and on a straight-line basis it also drops M-15. What's left pools exactly, from the committed 7 moments:

```
accruedFixed  = (now·Σn·lpRate − Σn·lpRate·t) / YEAR
              = (now·P_lpRate − (P_rateTime + P_feeTime)) / YEAR   // Σn·lpRate·t = rateTime + feeTime (BUY_FIXED)
accruedFloat  = oracleIndex·P_invIndex/RAY − P_notional            // Cumulative accrued
− fee exclusion (P_utilFee, P_riskPrem, P_feeTime)                 // unearned-fee deferral
```

No bucket loop, no projected-rate oracle read. This is a **straight-line** value — it under-estimates the live *compounded* accrued mark by the M-15 amount (dust), which is exactly why it's a conservative floor. Differential test compares it against Σ per-bucket `calculateBucketUnrealizedPnL(accruedOnly=true, compoundAccrued=false)` (to rounding).

---

## 3. The crux: the compounded-accrued basis (mint + burn floors)

The transactable prices need the accrued basis: `mint = accrued upper`, `burn = min(fairLower, accruedLower)`. Since accrued-compounded doesn't pool, three options:

Note the GATE finding (§1): the **fair** basis does *not* pool (projected leg), so "serve `getPoolSharePrice` first" is off the table — the exact-poolable target is the straight-line accrued value.

- **A — keep accrued per-bucket (superseded).** Originally "Tier-2 serves the fair midpoint." Dropped once we found fair doesn't pool: there is no exact O(1) fair to serve, so this option delivers nothing.
- **B — pool a *straight-line* accrued floor.** Straight-line accrued LP PnL ≤ compounded accrued (compounding earns more on the LP-received fixed leg), so a straight-line-pooled floor is **strictly more conservative** and O(1)-exact from the committed moments. Cost: a small, bounded conservatism (the compounding gap) on the burn floor, plus a **margin** on the mint upper (straight-line under-estimates, so it can't serve as a conservative upper without padding). Makes the calm burn+mint O(1) **once Tier-3 supplies the clamps** — the unclamped pooled value is not a valid transactable floor on its own. **This is the target.**
- **C — pooled straight-line + per-at-risk compounded delta.** Keep B's O(1) for calm buckets; add the exact compounded+M-15 delta only for the small at-risk set. Most accurate, no extra tax, most complex (this is really Tier-3 territory).

Recommendation: **build the O(1) straight-line accrued eval (B) as the next building block** — exact-poolable, no new moments, no behavior change (not consumed until Tier-3). Then Tier-3 supplies the clamps to deploy it on the transactable path.

---

## 4. Tier-3 boundary (out of this scope, flagged)

Tier-2 gives the *unclamped* pool value. Security still requires the per-swap collateral clamps. Tier-3 = `poolValue = Tier2 − Σ_at-risk(unclamped) + Σ_at-risk(bracket)`, where the at-risk set is buckets whose caps can bind at the current index/time (empty when calm → O(1)). **The at-risk-set soundness is the load-bearing correctness obligation and the main audit surface** — deliberately out of this scope, which only lays the O(1) foundation Tier-3 builds on. Note Tier-3 can be griefed only by *forcing buckets at-risk* (near-liquidation capital), a far more expensive attack than filling calm buckets — but the at-risk loop itself still needs a bound (the `MAX_NUM_BUCKETS` cap and/or an explicit at-risk-loop cap).

---

## 5. Phases, effort, risk

| Phase | Deliverable | Effort | Risk |
|---|---|---|---|
| **0** | Lower `MAX_NUM_BUCKETS` (interim DoS guardrail) — **deferred** (kept at 181; revisit) | hours | trivial |
| **1** | Tier-2 aggregate + invariant (✅ done) + O(1) **straight-line accrued** eval + differential test (Option B math, not yet consumed) | ~2–3 days | low–med |
| **2** | Accrued strategy (A→B/C); calm mint+burn O(1) | ~1 wk + design | med |
| **3** | Tier-3 at-risk clamp correction | ~1–2 wk + **audit** | high (soundness) |

**Honest framing (don't oversell Phase 1):**
- **Neither tier reduces the mint/burn tax** — that was the danger-gated netting (separate). Tier-2/3 carry that win at lower gas; they don't add to it. Option B would *slightly increase* the burn tax (the dust-conservatism).
- **Phase 1 alone *increases* net gas** (buy-side aggregate maintenance) and only speeds the *informational* fair price. It does **not** reduce transactable supply/withdraw gas or fix the DoS.
- The transactable/DoS win needs **Phase 2 (B/C) + Phase 3 (Tier-3)**. Phase 1 is committed groundwork, valuable only as step 1 toward that.

**Risks / watch-items:**
1. **Maintenance drift** — pool twin desyncs from Σ buckets → the invariant assertion guards it; make it a fuzz test.
2. **Fair-accuracy change** — Tier-2 fair restores the covariance today's `getPoolSharePrice` drops, so the informational price shifts slightly → regenerate snapshot suites, reconcile every `getPoolSharePrice` consumer.
3. **Moment overflow** — `Σ n·rate·t` etc. grow with swap count; bound vs uint256 (per-swap `Σn·t²` ≈ 4e30, thousands of swaps ≈ 1e34 ≪ 1e77 — safe, but assert).
4. **Contract size** — new pool state + eval is net code; watch EIP-170 headroom (SwapCore already near limit).

**Test plan:** (a) differential — Tier-2 fair == current per-bucket fair sum across fuzzed books; (b) the Σ-buckets==pool-twin invariant after add/remove/settle sequences; (c) gas — re-run `DbgMaxOccupancyGas`, confirm the fair path is O(1) (flat vs occupancy); (d) M-15/16/17 suites stay green (Tier-2 must not disturb them).

---

## 6. Bottom line

- **Tier-2 fair is a clean, exact, O(1) computation** and even improves fair-mark accuracy — but on its own (Phase 1 / Option A) it is **substrate, not a payoff**: it adds buy-side gas and does not touch the transactable path.
- **The accrued-compounded basis is the hard boundary** — it cannot be a single pool term (M-15 is inherently local); Phase 2 decides between a conservative straight-line pooled floor + mint margin (B) or a per-at-risk delta (C).
- **The DoS fix lives in Tier-3** (at-risk clamp correction), whose at-risk soundness is the real audit work.
- **Phase 0** (`MAX_NUM_BUCKETS`) is the independent immediate guardrail — currently **deferred** (cap kept at 181), to revisit.
