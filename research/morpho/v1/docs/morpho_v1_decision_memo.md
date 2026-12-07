# Morpho cbBTC/USDC — v1 Launch Decision Memo

**Status**: recommendation for review (not yet approved)
**Scope**: Morpho cbBTC/USDC (mainnet); tenors **1/30/60/90 (calibrated) + 180/365 (prior-priced)** — Aave-parity set, drops 7/14, adds 1d
**Companions**: [baserate_v1.md](baserate_v1.md), [risk_premium_v1.md](risk_premium_v1.md)
**Author**: pricing review, 2026-06-22

---

## 0. TL;DR

The v1 model (deterministic baseRate + empirical-quantile risk premium) is **sound and Aave-consistent**, and the gap from "as-researched" to "shippable" is **small and specific** — not a redesign. After verifying the load-bearing assumptions against the actual panel, the residual concerns reduce to: **(a) conservatism on a few under-sampled extreme-utilization buckets, (b) MtM should read the autonomous on-chain baseRate, (c) the backtest cannot certify the tail — the phased rollout is the real out-of-sample test.**

**Recommendation: ship baseRate as-is; ship the risk-premium band where it is well-sampled; add a conservative overlay on the thin extreme cells; launch behind the phased caps and treat them as risk-budgeted evidence collection.**

---

## 1. What is being shipped

- **baseRate** (on-chain, zero fitted params): `baseRate(T) = w(T)·spot_idx + (1−w(T))·apyAtTarget`, `w(T)=(1−e^{−λT})/(λT)`, `λ=50/yr`, `K=24h`. OOS RMSE 39–49bp.
- **risk premium** (off-chain Lambda, 12h cron → `RiskRateOracle`): per (8-bucket × tenor) empirical `p05/p95` of `path_full/apy_incept`, plus a deterministic `center_correction = rate_incept − baseRate`, with `max(0,·)` gating and an IRM envelope clamp `[ρ/C, ρ·C]`.
- Same lambda/oracle architecture as `packages/lambdas/pricing_oracle_victory/` (Aave).

---

## 2. What we verified (against `pricing_model_4/cache/active_derived.csv`, calib Jan–Sep 2025)

These are the load-bearing assumptions, measured rather than assumed.

### 2.1 The κ=λ convenience is safe for the *quote*, live only for MtM
`λ=50/yr` is the IRM's ρ-adjustment speed, reused as the err mean-reversion rate `κ`. It is **not** physically the same quantity; the doc justifies it by an empirical "tie."
- The `spot_idx − apyAtTarget` gap (which `w(T)` scales) is **near-zero at the median but fat-tailed**: calib p90 140bp, p95 212bp, max 708bp; fat in every sub-period (not a calm-regime artifact).
- Halving κ (50→25) moves the baseRate by: 30d median 7bp / **p95 39bp / max 131bp**; 90d median 3 / p95 17 / max 57. So the central forecast genuinely depends on κ in high-deviation states.
- **But κ does not reach the quote.** Because `center_correction = rate_incept − baseRate`, when a premium is active the bracket = `rate_incept ± apy·[p05,p95]` and baseRate cancels. Empirically **both premiums were active in 100% of 27,291 eval quotes** — so κ (and baseRate forecast error generally) never reached a customer bid/offer. It also cancels lambda↔chain (identical formula both sides).
- **Consequence**: κ matters only where baseRate is consumed *raw* — i.e. **MtM** (§4). → keep `λ` for the quote; **validate/refine κ** because MtM is its one real consumer.

### 2.2 `path_full/apy` is skewed, not Gaussian
- n-weighted **|skew| = 0.58** (sign-flips with tenor: positive at short, negative at long — i.e. up-spikes short-horizon, mean-reversion-down long-horizon), |excess-kurtosis| = 0.72.
- A **symmetric `μ ± kσ` band would understate the fat side by 500–900bp** in skewed cells (e.g. 90d `[-5,0)` empirical p05 −3733bp vs Gaussian −2833bp). → **Keep the empirical quantiles** (they capture the real skew); **reject** a symmetric parametric band. If extrapolation is needed for thin cells, only an *asymmetric* parametric form is acceptable.

### 2.3 The real gap is the under-sampled extreme buckets
Cell counts are by inception state (tenor-independent). Calib window:

| bucket | util range | n (calib) | status | risk |
|---|---|---:|---|---|
| `<-50` | U < 45% | 0 | EMPTY | low (floored by `apy/C`) |
| `[-50,-20)` | 45–72% | 114 | THIN | low |
| `[-20,-5)` | 72–85.5% | 1813 | ok | — |
| `[-5,0)` | 85.5–90% | 1649 | ok | — |
| `[0,5)` | 90–90.5% | 939 | ok | — |
| `[5,20)` | 90.5–92% | 1171 | ok | — |
| `[20,50)` | 92–95% | 170 | THIN | **high** (stress) |
| `>50` | U > 95% | 0 | EMPTY | **highest** (demand spike) |

→ Overlay is really about the **high-util side**: `>50` (U>95%, empty, no data on the crunch state) is top priority, then `[20,50)` (U 92–95%). The low-util empties are bounded by the IRM floor `apy/C` and need only light overlay. Hard outer bound everywhere = IRM envelope `[ρ/C, ρ·C]`; **do not** fit these cells.

### 2.4 The backtest cannot certify the tail
- Independent (non-overlapping) windows: ~**3–5 at 60/90d**, ~9 at 30d. The thousands of "cohorts" are autocorrelated overlapping inceptions; episode-weighting fixes the point estimate, not the independent count. The 60/90d tail quantiles rest on ~2–5 independent observations.
- The entire usable history is **one confounded regime** (2025 rate-decline + protocol maturation, TVL $13M→$467M) — immaturity, macro, and BTC vol are collinear.
- Worst single-month OOS coverage falls to **29–37%** (vs 87–93% mean); these are statistically empty single-month slices, but the point stands: **coverage is a sanity floor, not evidence.**

### 2.5 Volatility is not in the band
- The band is an *unconditional* quantile; vol enters only as a bolt-on operational multiplier (clamp **3×**). But calib spans a **5.6×** vol range (early-2025 apy_std 1.69% vs late 0.30%), so the 3× cap is below the range already in-sample, and the unconditional band over-covers calm months / under-covers stressed ones (the source of the coverage swings). Vol-conditioning is *not* reliably calibratable on this data (and trailing vol is a noisy forward predictor) → use **static conservatism**, not a dynamic vol model, for v1.

### 2.6 The apy-proportional scaling holds only approximately (tested 2026-06-23)
The entire model works in apy-scaled units (`resp_sc = path_response/apy_incept`, etc.) — calibrate scaled, re-scale by live apyAtTarget. The IRM's multiplicative form (`rate = apyAtTarget·f(err)`, `dρ/ρ = λ·err·ds`) justifies the *rate-translation* of any util path scaling with apyAtTarget; the untested half was whether the *util-path distribution itself* is independent of the apy level.
- **Measured** (calib, by apyAtTarget tercile): scaled dispersion is **~1.5–2× wider in the high-apy tercile** (30d `resp_sc` width 1344→2343 mid→high; 90d `anchor_sc` 1621→3524). So scaling **under-corrects at high rates**.
- **But confounded with vol** — high-apy = early-2025 = high-vol — so this is the §2.5 vol gap, not a pure level effect.
- **Consequence**: the pooled band over-covers calm/low-rate and **under-covers stressed/high-rate** states — exactly where protection matters most. Handled by static conservatism (anchor factors) + phased caps; *not* vol-conditioned (deferred). **Status: tested, holds approximately, with a quantified high-rate under-dispersion** (was "untested").
- **Deploy-time invariant, NOT contract-enforced**: this scaling (and the off-chain band guardrails — `bid ≤ baseRate ≤ offer`, `bid≥0`, the bug-cap) all live in the lambda; the on-chain contract trusts the posted `(tenor, up, lo)` and does **not** re-validate them. So they must be guaranteed off-chain — re-verify the scaling on fresh data before each deploy, and assert the band-ordering invariants in the lambda + monitor — because nothing on-chain will catch a breach.

**Extreme-state handling = manipulation cap + data-insufficiency overlay (2026-06-24).** The quote-time band (`quote.py`) is built in three layers:
1. **Calibrated band** — `baseRate ± (center_correction, apy·pf_quantiles)`, used as-is in the **rich** central buckets (`|err|≤0.2`).
2. **Data-insufficiency overlay** — blend the calibrated band toward the conservative **scenario span** as we leave the kink (`omega = min(1, |err|/0.35)`, **ramped from the kink** so there's no seam/peak at the rich↔thin boundary; ≈0 in the rich centre, ≈full at the thin/empty buckets). The span is: protect *persistence* (rate stays at `rate_incept`) and *reversion/overshoot* (util snaps to U\* → realized → `apyAtTarget`), each + the dispersion cushion → band ≈ `[apyAtTarget − cushion , max(rate_incept,apyAtTarget) + cushion]`. This supplies the overshoot/persistence cushion the thin data can't (verified: at `[+20,+50)`/`>+50` the uncapped bid sat *at/above* the anchor — no cushion — until the overlay).
3. **Manipulation cap (everywhere)** — `u_incept` is manipulable (util snaps in a block) but `apyAtTarget` is slow/robust, so **above kink the bid ≤ apyAtTarget**, **below kink the offer ≥ apyAtTarget**. Blocks spike-util→inflated-bid (and the shallower mirror). Data still drags bid/offer *past* the anchor for genuine overshoot (rich buckets, where the cap doesn't bind).
- Net: **rich → trust data; thin/empty → two-sided conservative span; manipulation cap holds across all**. Replaces the earlier `|err|>0.5`-only overlay and the (dropped) `persist_h` floor. Still 🟡 not yet stress-reviewed end-to-end / not approved.
- Known residual (competitiveness, not risk): long-tenor *below-kink* bids are wide (365d bid → ~0–1% from a trough) because the symmetric anchor is sized partly off the high-rate/high-vol regime (§2.6) — fix is apy/vol-conditioning the anchor (v2).

---

## 3. Decisions

| Item | Decision | Rationale |
|---|---|---|
| baseRate formula | **SHIP** | Structural, zero-param, beats naive baselines; κ cancels in quote |
| κ refinement | **DO** (validate/sign-conditional) | κ is live for MtM (§4) — its one real consumer |
| Empirical-quantile band, near-kink cells | **SHIP** | Well-sampled; captures real skew |
| Thin extreme-deviation buckets | **REVISE** — conservative overlay + IRM envelope | n=0–170; no trustworthy estimate possible |
| Symmetric Gaussian (μ+kσ) band | **REJECT** | Skew 0.58 → understates fat side 500–900bp |
| Vol-conditioning | **DEFER** | Not calibratable on this data; use static conservatism |
| Monte-Carlo band | **DEFER to v2** | Needs a calibrated process; data too thin |
| Regime wedge (Aave-style) | **OMIT** + remove dead fields | Morpho IRM is continuous/immutable — no governance-regime channel to price |
| Posting cadence | **15-min, drift-gated** (bootstrap/drift/heartbeat) | Aave `posting_policy.decide_post` pattern; host-glue → lives in `pricing_oracle_core` |
| Inception smoothing | **12h → ~1h** | Coupled to cadence; 12h forced a ~110–190bp floor. 1h pickoff p95 ≈ 14bp |
| Premium floor | **~15bp/side** (1h smoothing) | Derived from cbBTC pickoff: floor scales with smoothing window (1h→15bp, 2h→40bp, 12h→190bp). 2h/40bp if single-block gaming is a concern |
| Tenor set + **conservatism scales with tenor** | 1d solid; 30/60/90 thin; 180/365 prior/defer | Independent calib windows: 1d=243, 30d=8, 60d=4, **90d=2**, 180d=1, 365d=0. Only 1d is well-sampled; 60/90d tails are unestimable (semi-prior-priced, heavy overlay); 180/365 fully prior-priced or deferred. Ramp tenors into rollout by data support (1d→30d→60/90→180/365) |
| Quote clamp | **DROP** the inception-envelope quote clamp | Realized rate genuinely reaches ~40% (`apy·C`+convexity, 100% util, Jan-2025), and `apyAtTarget` drifts up in a crunch → clamping the offer to `apy_incept·C` under-prices the LP-protective side in the stress tail. Keep: baseRate garbage-guard clamp + `bid≥0` + a wide forward-aware bug-cap; let the overlay price above `apy_incept·C` |

---

## 4. Mark-to-market decision

**MtM / LP share price / liquidations → use the autonomous on-chain baseRate, not the posted bracket.**
- The on-chain baseRate depends only on Morpho's own 24h cumulative index + apyAtTarget — manipulation requires real, bounded, self-limiting borrowing; no signing key, no staleness.
- Marking off the bracket would couple solvency-critical valuation to the 12h signed oracle (key + staleness surface). Wrong trade for solvency.
- Cost of choosing on-chain baseRate: (a) the κ tail bias (→ §2.1, fix at source), (b) basis vs the bracket you actually unwind at → cover with a **conservative static haircut** (mark adverse), not an oracle read.
- Reserve bracket-consistent valuation for **display/PnL** (non-solvency).

---

## 5. Ship criteria & rollout

The phased rollout is the **out-of-sample test we cannot run offline** — caps make over-conservatism cheap while independent observations accrue.

1. **Shadow** (post, do not quote) — N weeks; verify lambda↔chain baseRate agreement (L3) and posting health. **Launch check (center coherence):** the bracket centre `rate_incept + apy·median(path_full)` must track baseRate (the MtM mark) — measured agreement is ±11bp at 1–90d (−11/+10/+9/+2), widening to −19/−53bp at 180/365d (prior-priced; basis covered by the §4 MtM haircut). A divergence beyond ~±25bp at a calibrated tenor signals a center/anchor mismatch and blocks promotion.
2. **Phase 1** — $50k cap, 7d/14d only; promote on observed breach behavior over ≥14 consecutive days (not mean coverage alone).
3. **Phase 2** — $250k cap, all tenors; same gating.

**Monitoring (page-worthy):** per-bucket residual drift; flat-extrapolation events (live `x` outside populated range); vol-scale-cap invocation (regime novelty); lambda-vs-chain baseRate divergence (L3); κ conditional bias (asymmetric residuals).

**Per-market discipline:** every new Morpho market (ETH/USDC, …) gets its **own** calibration — do not reuse cbBTC/USDC bands.

---

## 5b. Finalized methods (first-principles)

**baseRate — κ:** keep `λ=50/yr`, single κ. Data validates it: raw-err κ is noise (half-life 0.1d, unstable, below-kink φ>1); smoothed-err κ=38 (stable halves 42/33) but smoothing-inflated → true κ bracketed, λ=50 sits inside. Insufficient to replace, and it cancels in the quote anyway. Asymmetry is real (above-kink 2.6d vs below-kink 30d half-life, ~12×) but the level is unstable → defer asymmetric κ to v2 (anchor it to the IRM slope ratio, don't free-fit); fold the known long-tenor above-kink center bias into asymmetric high-util conservatism.

**baseRate — ρ:** keep flat-ρ (ρ-drift is exogenous macro — competing yields, crypto-leverage, rates — unmodelable from one regime; the doc's drift fit was R²≈0). Long-tenor baseRate is honestly a **carry-forward of today's anchor** (weight `1−w(T)`: 7d 0.36 → 90d 0.92), not a forecast; carry the ρ-risk in band width + caps scaled by `1−w(T)`, not in the center. Fine for MtM (today's-anchor is a neutral mark).

**riskPremium — band under thin data (the big one): decompose by identifiability, recombine in quadrature.**
- `path_full = path_response + anchor_drift`, and they are **~uncorrelated at 30d+** (corr −0.02 to −0.05) — refutes the doc's §2.4 "combine because correlated." Widths add in quadrature.
- **`path_response`** (util-curve; ~50% width, tenor-flat; known IRM): calibrate from well-sampled cells, **extrapolate structurally** to thin/empty extreme buckets via the curve. Identifiable → trust it.
- **`anchor_drift`** (ρ-drift; unidentifiable, share grows **5%→36%→46%→51%→52%** for 1/30/60/90/180d): put the **explicit tenor-scaled conservative prior here** — the anchor-share is the conservatism dial. Refine via phased rollout.
- This subsumes the floor, overlay, and prior-pricing into one principled mechanism: data/mechanism on the near-term util part, conservatism on the exogenous anchor future, scaled by tenor.

## 5c. Build plan — decomposed calibration (the Morpho adapter `compute_quotes`)

Tenor set **1/30/60/90/180/365**; each tenor is calibrate-or-prior **per component** by data availability:

| tenor | indep. windows | path_response | anchor_drift |
|---|---:|---|---|
| 1d | 243 | calibrate | calibrate (5%) |
| 30d | 8 | calibrate | calibrate + moderate prior (36%) |
| 60d | 4 | calibrate near-kink / extrapolate extremes | prior, heavy (46%) |
| 90d | 2 | calibrate near-kink / extrapolate extremes | prior, heavy (51%) |
| 180d | 1 | extrapolate (structural) | prior, large + cap (52%) |
| 365d | 0 | extrapolate (structural) | prior, largest + tightest cap |

Rule: `path_response` calibrated where (indep windows ≥ threshold AND cell n ≥ N_MIN), else structurally extrapolated via the known IRM curve; `anchor_drift` always a conservative prior with margin scaling by anchor-share (tenor).

Steps:
1. **Panel + inception states** (regime-filtered Jan-2025+); **sweep the smoothing window** (12h vs 24h…, pick most-predictive, must match calibration — like baseRate's K-sweep). Reuse cumsum decomposition prototype.
2. **Per-(inception, tenor) decomposition**: `path_response = apy·(30·Δ_above + 0.833·Δ_below)`; `anchor_drift = mean(borrowApy) − apy_incept·mean(borrowApy/apyAtTarget)`; both /apy_incept. (Prototyped in pricing_model_4/cache/active_derived.csv via cumsum.)
3. **path_response**: per (tenor,bucket) empirical p05/p95 where n≥N_MIN; thin/empty → fit dispersion ~ f(dist-from-kink, tenor) on sampled cells, impose monotonicity, extrapolate, cap by mechanical bound (util∈[0,1]).
4. **anchor_drift prior**: observed dispersion per tenor (coarse-bucket) × documented conservatism factor (≥1, scales with anchor-share) and/or macro-stress ρ-trend floor. Tunable knob; phased rollout refines.
5. **Recombine in quadrature** (corr≈0): `pf_p05/p95 = √(resp² + anchor²)`. Center stays live (`center_correction`). Clamp: drop inception-envelope, keep bid≥0 + wide bug-cap.
6. **Emit table** (JSON, baked into Morpho lambda): per (tenor,bucket) resp_p05/p95, anchor_p05/p95, recombined pf_p05/p95, calibrated/extrapolated/prior flag, n, metadata (smoothing window, conservatism factor, regime window, content hash).
7. **Validate**: structural identity (resp+anchor+rate_incept=realized, machine precision) = primary; decomposed coverage (path_response separately from full band); per-tenor calibrated-vs-prior report.

Lives in `research/morpho/v1/calibration/` + CLI script (pays down notebook-only debt), emits the table → wired into the lambda engine (the Morpho adapter, NOT `pricing_oracle_core`). Order: 1–2 → 3–5 → 6–7 → lambda wiring. Steps 1–2 prototyped.

## 5d. Build results (2026-06-23) — `research/morpho/v1/calibration/`

The decomposed calibration is built and runs end-to-end (`panel.py`,
`smoothing_sweep.py`, `calibrate.py`, `run_calibrate.py`; emits
`mu_table_morpho_cbbtc_usdc.json`, deterministic content hash).

**Confirmed empirically (24h smoothing, calib=Jan–Sep 2025, eval=Sep 2025+):**
- **Decomposition is exact**: IRM identity `realized − rate_incept = resp + anchor` holds to ~1e-15 at every tenor.
- **Quadrature is valid + conservative**: corr(resp,anchor) = 0.02 → −0.03 at 30d+ (0.46 at 1d but anchor-share there is 0.25%, harmless); √(resp²+anchor²) reconstructs the directly-measured full band to within +5–10% (over-, not under-).
- **Anchor-share dial** (band-width basis): 0.25% / 30% / 42% / 50% / 56% / 58% for 1/30/60/90/180/365 — monotone, matches the memo gradient.
- **Smoothing sweep → 24h** (within-bucket band width): short tenors favor 6–12h, long favor 24–48h; 24h is the robust min across launch tenors (best at 60/90, ~tie at 30/180/365), manipulation-resistant. The shrink-% metric favoring 1h is an artifact (short smoothing inflates the unconditional denominator). **Locked 24h.** *Window-alignment principle:* the riskPremium inception-state smoothing (utilization → bucket) and baseRate's index window K are **distinct quantities** but are deliberately set to the **same 24h** — `center_correction = rate_incept − baseRate` is a difference of two "current rate" reads, and it stays clean (not a window-mismatch artifact) only if both reflect the same "now" over the same window; it also keeps the bracket (on `rate_incept`) and the MtM mark (baseRate) reacting to the same conditions.
- **Center coherence (Q2):** the bracket centre `rate_incept + apy·median(path_full)` agrees with baseRate to ±11bp at 1–90d (−11/+10/+9/+2) — the median `path_response` reversion reproduces baseRate's `w·spot+(1−w)·apyAtTarget` blend from the other side. Confirms the band is anchored correctly despite baseRate being a blend (and baseRate cancels in the quote anyway). Recorded as a launch check in §5.
- **Sampling**: 2 empty buckets (`<-50` U<45%, `>+50` U>95%) extrapolated at every tenor; 2 thin (~90, calibrated, corroborated by cross-tenor flatness); 4 central well-sampled. `path_response` is monotone in bucket and tenor-flat (e.g. `[+20,+50)` p05 ≈ −8500…−9000bp at every tenor).
- **Aave-parity calibration mechanics added (2026-06-23):** (i) **episode-weighting** — quantiles are now weighted by `w = max(1/R, 1/T_h)` (R = contiguous inception-run length), so an overlapping multi-day episode counts ≈ once instead of hundreds of times (same `_cluster_weights`/`_wquantile` as `calibrate_mu_episode.py`). Improved `path_response` OOS coverage (60d 85→92, 90d 85→95, 180d 78→84%). (ii) **interpolation** — quotes interpolate cell quantiles in err between bucket anchors (`quote.interp_cell`, Aave `_interp_cell` analog) → **continuous quotes**, killing the bucket-boundary step discontinuities. (iii) **cross-bucket monotonicity** — `path_response` forced non-increasing across buckets (memo Step 3), removing thin-bucket sampling noise. Together these make the quote sweep smooth & monotone.
- **Empty-bucket extrapolation = structural (IRM-curve), not linear.** Correction (2026-06-23): the first cut extrapolated the empty `>+50`/`<-50` cells by linear extension of the neighbour quantiles — which **under-states** the steep high-util reversion (`path_response` is ∝ SLOPE_A=30 above the kink). Diagnostic: the empirical reversion fraction φ = empirical_p50 / full-reversion-to-U* is ~0.55–0.62 in the populated high-util buckets, but linear extension implied much less. Fixed to `centre = φ·mech_full(u_mid)` with φ calibrated from the adjacent populated bucket and dispersion carried from it, clipped to the mechanical `util∈[0,1]` bound (`_mech_full` in `calibrate.py`). Effect: high-util long-tenor offers dropped (365d @ u=0.99: 13.4%→12.1%; u=0.96: 9.7%→8.5%) and the `>+50` region is now continuous with `[+20,+50)`. Coverage unchanged (empty cells have no eval data). The residual height at u→1 is the deliberate symmetric anchor + the steady-state-sweep artifact, not the extrapolation.

**OOS coverage (eval, target ~90%):** full band 1d 90.7 / 30d 90.5 / 60d 99.7 / 90d 100 / 180d 100 (365d not validatable — no forward window). `path_response` sub-band alone slips to 85/85/78% at 60/90/180d OOS — the eval-regime util paths ran more extreme than calib; **the anchor prior absorbs it** (full band stays ≥99.7%). Band widths 47–91% of apy_incept (1d→180d).

**Open tuning knobs (not blockers; phased rollout refines):**
1. **Anchor conservatism — now DATA-DRIVEN (pre-launch item 2, 2026-06-24).** Replaced the six hand-set factors with `factor = 1 + K_CONS/√(indep_windows + 0.5)`, `K_CONS=0.5`, where `indep_windows` = non-overlapping draws (true independence: 1d 243 → 365d 0). Grounded in quantile-estimation error ~1/√N: pads most where independence is lowest, and **auto-tightens toward 1 as live data grows independence** (the built-in v2 tightening path). One knob (`K_CONS`) instead of six arbitrary numbers; it reproduces the prior safe shape (1d 1.03, 30d 1.17, 60d 1.24, 90d 1.32, 180d 1.41, 365d 1.71). Mechanism unchanged: `k` multiplies the symmetric anchor half-width before quadrature. Phased rollout turns `K_CONS` down (or just lets growing `indep` do it). **Also (item 1): the arbitrary calibrated-vs-prior-priced tenor binary was removed** — every cell carries `n_resp` (raw), `n_eff` (episode-weighted), and per-tenor `indep_windows`; treatment is per-cell by its own data. All 6 tenors ship.
2. **Anchor asymmetry = regime bet → RESOLVED: symmetric anchor.** The empirical anchor p05/p95 was skewed negative (365d −7958/+1119 bp) because 2025 was a rate-*decline* regime. **Decision (2026-06-23): centre anchor_drift at 0 and use the larger observed half-width on both sides** (`calibrate_anchor_drift(symmetric=True)`, default). First-principles justification: the exogenous future-rate *direction* is unforecastable from one regime, so we don't bake 2025's decline into the offer — `path_response` keeps its legitimate mechanical (bucket-conditional) skew; `anchor_drift` carries a direction-neutral symmetric width. This is **not** tuned to OOS coverage. *Sanity check only* (not validation — single regime): 30d one-sided upper breach 9.4%→8.0%, full-band coverage 1d 90.7 / 30d 91.8 / 60–180d 100%. The residual 30d upper tilt (~8% total breach, near the 10% nominal of a 5/95 band) lives in `path_response`, not the anchor — **deliberately not chased** (inflating it would overfit the thin eval regime); phased caps cover it. Cost: wider offers, esp. long tenors (180d width ~1.3×apy) — acceptable under v1 caps; 180/365 are prior-priced anyway.

### 5e. Figures

Generated by `calibration/figures.py` → `../figures/` (deterministic from the table).

**Band decomposition** (Aave `sweep_decomp` style) — tenor columns × {offer, bid} side; stacked areas = the band half-width split into `path_response` (blue, calibrated) ⊕ `anchor_drift` (red, prior) via the quadrature shares. The red anchor share grows with tenor (1d ~all blue → 365d ~all red) — the conservatism dial, visually:

![band decomposition](../figures/fig_premium_decomp.png)

**Quote sweep** across current utilization state `u_incept` (apy_incept=4.03%, steady-state spot). bid/baseRate/offer per tenor: the band fans with tenor, baseRate tracks current spot at short tenor and reverts to the anchor at long tenor (the `w(T)` blend), and from a high-util spike the offer sits *below* `rate_incept` (mean-reversion down) while bid floors near baseRate. (Caveat: the steady-state `spot = rate_incept` assumption feeds a util spike fully into baseRate at short tenors, so the high-util region is amplified vs a real 24h-trailing spot.):

![quote sweep](../figures/fig_quote_sweep.png)

## 6. Open / v2

- Vol-conditioned or structural-MC band once multi-regime data accrues.
- Anchored-ρ dynamics → unlocks 180d/365d.
- **Conditional anchor-drift centre (the IRM-push hook).** v1 centres `anchor_drift` at 0. But the current err state *does* carry directional information about where `apyAtTarget` is heading before the deviation closes — the IRM controller `dρ/ds = λ·err·ρ` mechanically pushes `apyAtTarget` the same sign as err. Measured `E[anchor_sc|bucket]` confirms it: at **1d** it is monotone, same-sign-as-err (−104 low-util → +150 high-util) but negligible (±150bp of apy ≈ ±7bp abs in a ~5000bp band); at **30d+** it is real but **entangled with — and at 90d+ swamped by — the exogenous 2025 decline** (every bucket negative regardless of err), so it cannot be cleanly separated from one regime. Doing it *right* needs `E[∫err over tenor]` (a sign-conditional util mean-reversion κ model) fed into `ρ·exp(λ·∫err)` — i.e. a *derived* conditional centre, not a free-fit conditional mean off one regime. **v2 hook:** when κ lands, plug the predicted err-decay path into the IRM ρ-equation to set a principled conditional anchor centre. (Part of the residual 30d upside tilt is this discarded high-util push — deliberately not chased in v1.)
- Sign-conditional κ⁺/κ⁻ if MtM conditional-bias monitoring flags it.
- Tail events (depeg, liquidation cascade), cross-market correlations, discrete IRM events — all explicitly out of v1.

---

## 7. One-line for the boss

> The Morpho model is sound and Aave-consistent; we verified its key assumptions hold. We can't *prove* the tail with 16 months of one-regime data, so we ship conservatively on the under-sampled extremes, mark LP value off the manipulation-resistant on-chain rate, and use small phased caps as the live experiment that earns us the confidence the backtest can't.

---

## 8. Pre-launch checklist (decisions log, 2026-06-24)

Confirmed one-by-one toward launch-ready. ✅ done · ⏳ pending.

1. ✅ **Tenor scope** — ship all 6 (1/30/60/90/180/365). No arbitrary calibrated/prior-priced binary; every cell carries `n_resp` (raw), `n_eff` (episode-weighted), and per-tenor `indep_windows` (non-overlapping = true independence: 243/8/4/2/1/0). Treatment is per-cell by its own data.
2. ✅ **Anchor conservatism** — data-driven `factor = 1 + K_CONS/√(indep_windows+0.5)` (K_CONS=0.5), grounded in ~1/√N quantile error; auto-tightens as live data grows independence. One knob, replaces six hand-set numbers; reproduces the prior safe shape.
3. ✅ **Post-quote manipulation** — accept the structural defense for v1: realized settles on the **TWAR / cumulative index** (time-average → expensive to move, cost scales with tenor), **position caps bound the payoff**, and we **monitor** short-tenor realized for manipulation signatures. *Action:* verify in the contracts that settlement reads the TWAR/index, not a spot value. Threat model: **pre-quote** (spike u_incept → quote) handled by the manipulation cap; **post-quote** (move realized) handled by TWAR-settlement + caps, short-tenor residual monitored.
4. ↗︎ **MtM / solvency** — *ops/contracts handoff (out of research scope).* Research input given: mark off on-chain baseRate (§4); v1 no haircut (deferred); haircut shape `apy·h(tenor)` if leverage/liquidations land.
5. ✅ **Invariant tests** — `test_invariants.py` (8 tests, passing): band ordering (bid≤base≤offer, bid≥0), manipulation cap, bug-cap, quote+table determinism, decomposition identity (~1e-15), channel-sum, continuity (no jumps).
6. ↗︎ **Phased rollout + caps** — *ops/risk handoff.* Structure: shadow → small cap → larger, breach-gated promotion (§5); $ sizes are a treasury/risk call.
7. ↗︎ **Instrumentation / feedback loop** — *ops handoff.* The v2 calibration set (quoted-vs-realized, flow, breaches); spec it when v2 starts.
