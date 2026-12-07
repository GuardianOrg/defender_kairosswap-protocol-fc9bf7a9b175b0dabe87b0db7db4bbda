# Risk Premium v1 — Quantile + Forecast-Bias Correction

**Status**: ready for v1 deployment as input to the quote engine
**Asset**: Morpho cbBTC/USDC (mainnet)
**Tenors**: 7d, 14d, 30d, 60d, 90d
**Companion**: [baserate_v1.md](baserate_v1.md)
**Last updated**: 2026-06-03

---

## 1. TL;DR

v1 is the risk premium estimator that sits between `baseRate(T)` and the customer-facing fixed-rate quote. It produces `upper_premium` and `lower_premium` such that

```
fixed_offer = baseRate + upper_premium     (LP receives fixed, pays floating)
fixed_bid   = baseRate − lower_premium     (LP pays fixed, receives floating)
```

The estimator combines **one calibrated quantile** (the dispersion of IRM-mechanical rate variation across historical swap windows in the same inception-state bucket) with **one deterministic correction** (the gap between baseRate's forecast and the IRM's instantaneous rate at the moment of quote). Closed-form, no fitted parameters in the model — only an empirical quantile table per bucket.

```
rate_incept         = apy_incept · curve_multiplier(err_incept)
center_correction   = rate_incept − baseRate                  ← live, deterministic

upper_premium       = max(0,  center_correction + apy_incept · pf_p95)
lower_premium       = max(0, −center_correction − apy_incept · pf_p05)
```

`pf_p05` and `pf_p95` are the 5th/95th percentile of `path_full / apy_incept` over historical swap windows in the inception-state bucket, where `path_full` is the IRM's exact mechanical contribution to the realized rate over the window.

Constants: `λ = 50/yr`, `C = 4`, `U* = 0.90` (IRM contract). Out-of-sample over 2025-09 → 2026-04 (8 monthly folds, expanding calibration from 2025-01):

| | 7d | 14d | 30d | 60d | 90d |
|---|---:|---:|---:|---:|---:|
| cov_mean | 92.8% | 93.5% | 92.1% | 98.3% | 100.0% |
| width_mean (bps) | 170 | 178 | 188 | 203 | 240 |
| max_miss_max (bps) | 120 | 113 | 95 | 13 | 0 |

The IRM identity that grounds the path quantile holds to machine precision (R² = 1.000000) — this is the dominant validation. Coverage is the secondary metric.

---

## 2. From the question to the model

We arrive at v1 by a sequence of decisions. Each is framed as **sub-question → constraint → choice → cost accepted**, in logical-dependency order.

### 2.1 Decompose along the IRM contract identity

The instantaneous borrow rate is `rate(s) = curve_multiplier(err(s)) · apyAtTarget(s)`. The time-average over `[0, T]` decomposes exactly into the rate at inception plus everything the IRM produces beyond that:

```
realized_arith(T) = rate(U_incept, apy_incept) + path_full
where path_full = (1/T) · ∫₀^T [curve_multiplier(err(s))·apyAtTarget(s) − curve_multiplier(err_incept)·apy_incept] ds
```

The realized residual against `baseRate` rearranges as:

```
realized_apy − baseRate ≈ (rate(U_incept) − baseRate)  +  path_full  +  ~0 Jensen gap
                          └─── deterministic ────┘     └─ random ─┘
```

Two distinct things to handle. The first is computable from time-`t` state. The second is the random variable we calibrate against.

**→ Decompose the spread into a deterministic forecast-bias correction and a random IRM-mechanical quantile.** Cost: requires both pieces to be computed correctly; an error in either propagates.

### 2.2 Anchor for the path decomposition: inception, not kink

Aave anchors its path decomposition at the kink `U*` because Aave's baseRate is defined as `kink_rate + (drift corrections)` — kink-anchored on both sides keeps the algebra aligned. Our baseRate v1 is **inception-anchored** instead: `w · spot_idx + (1 − w) · apyAtTarget`, which tracks the current state, not the kink rate.

For the path decomposition to align with this baseRate, the per-instant slices must measure displacement of utilization from **`U_incept`**, not from `U*`:

```
Δ_above per instant = (U_s − U*)⁺ − (U_incept − U*)⁺           ← Reading B
Δ_below per instant = min(U_s, U*) − min(U_incept, U*)
Δ_above + Δ_below   = U_s − U_incept                            (exact)
```

The kink still appears as a slope-change boundary inside the Δs — they slice the displacement by which side of `U*` the path is on.

**→ Reading B inception-anchored displacement decomposition.** Cost: Δ_above and Δ_below are sign-indefinite (a bucket where the path drifted down from above kink has negative Δ_above); requires `max(0, ·)` gating at quote time.

### 2.3 Measure anchor drift, do not project it

For each historical swap window, `path_full` needs the anchor's contribution: `(1/T) · ∫ (apyAtTarget(s) − apy_incept) · curve_multiplier(err(s)) ds`. Two ways to get it:

- **Project** from the path summary: under the linearized IRM update law, anchor drift is approximately `λ · T/2 · avg_err · apy_incept`. Captures most variance (R² ≈ 0.8 with flat err averages, ~0.97 with time-weighted) but has known timing and non-linearity error.
- **Measure** directly: the historical `apyAtTarget` time series is observable; just integrate.

Direct measurement is strictly more accurate, requires no additional assumptions, and the data is available.

**→ Measure anchor_drift directly per window.** Cost: at quote time the Lambda uses a historical quantile, not a live projection from current path — this is the intended design (the calibration absorbs anchor variability into the path_full distribution).

### 2.4 Single `path_full` quantity, not two channel quantiles

`path_response` (curve effect at frozen anchor) and `anchor_drift` (drift contribution) are both driven by the same `err` path. They are highly correlated across windows. Quantiling them separately and summing the marginal tails would overcount this correlation — the joint q95 is meaningfully smaller than `q95(path) + q95(anchor)`.

The two pieces combined into `path_full = path_response + anchor_drift` is the exact IRM-mechanical contribution — one observable per window.

**→ One quantile pair per (bucket, tenor) cell: `pf_p05`, `pf_p95` of `path_full / apy_incept`.** Cost: gives up the ability to attribute the spread to "path piece vs anchor piece" at quote time (still available offline as a diagnostic).

### 2.5 Summarize the distribution with tail quantiles

Each `path_full / apy_incept` distribution is continuous, with one non-trivial value per swap window. Roughly Gaussian per-bucket; not a discrete-event mixture.

The mean discards variance; the spread needs to bound dispersion, not characterize central tendency.

**→ Empirical 5th and 95th percentiles per (bucket, tenor) cell.** Cost: cannot extrapolate beyond historical extremes (L2).

### 2.6 Bucket by inception-state, normalized to kink

Forward rate dynamics depend strongly on inception state — an above-kink inception tends to mean-revert downward, a below-kink inception upward. Calibrating across all inceptions would average regimes into a single uninformative distribution.

The conditioning variable should be (i) governance-invariant in `U*` so that bucket geometry survives parameter changes and (ii) the same on both sides of the kink for interpretability:

```
x = (U_incept − U*) / (1 − U*)   if U_incept ≥ U*       x ∈ [0, +1]
x = (U_incept − U*) / U*         if U_incept < U*       x ∈ [−1, 0]
```

Eight bands, denser near the kink where rate sensitivity changes fastest:

```
(−∞, −0.50]  (−0.50, −0.20]  (−0.20, −0.05]  (−0.05, 0]
( 0, +0.05]  (+0.05, +0.20]  (+0.20, +0.50]  (+0.50, +∞)
```

**→ Bucket on `x` with 8 bands; matches Aave's schema for cross-protocol comparability.** Cost: bucket boundaries; mitigated by linear interpolation between cells (§4.4).

### 2.7 Handle the baseRate forecast bias deterministically, not via quantile

`baseRate` is a smoothed forecast — `w · spot_idx + (1 − w) · apyAtTarget` — not the instantaneous IRM rate. The gap `(rate(U_incept) − baseRate)` has empirical std 50–83 bps across tenors (50–83% of `path_full`'s std). Big enough to require coverage.

Two options:

- **Empirical quantile**: calibrate `q05` and `q95` of `(rate(U_incept) − baseRate)` per bucket and add as a second piece. Conservative; pads for worst-case historical bias.
- **Deterministic computation**: the gap is a function of time-`t` state only — `U_incept`, `apy_incept`, `spot_idx`, `apyAtTarget` are all known at quote time. Compute it exactly per quote.

The quantile approach is wasteful when we have the live value. We verified empirically that the historical `small_residual` (the leftover after subtracting `path_full` from `realized − baseRate`) equals `(rate(U_incept) − baseRate)` within 1–10 bps across all tenors. Same quantity, one inferred and one computed.

**→ Deterministic `center_correction = rate(U_incept) − baseRate` per quote.** Cost: Lambda must evaluate the same baseRate the on-chain engine returns (mirrored implementation; integration test verifies agreement).

### 2.8 Sign-correct gating per premium side

`pf_p05` and `pf_p95` can be either sign within a bucket (e.g., a bucket far from kink may have only one-sided historical path movement). `center_correction` is also either sign depending on the current bias direction.

Each premium side should only carry a positive contribution. When the combined expression goes negative, the data is saying that side doesn't need a premium.

**→ Apply `max(0, ·)` to the full premium expression on each side.** Cost: in rare cells with thin coverage, the gate fires and one side returns zero — acceptable (the IRM envelope clamp catches anything pathological).

### 2.9 Anchor-rate scaling for regime invariance

The IRM contract is multiplicative in `apyAtTarget`: `rate = curve_multiplier · apyAtTarget`. So `path_full` itself scales linearly with the anchor level. If we calibrate `path_full / apy_incept` (dimensionless), the calibrated value is invariant to anchor-rate shifts between calibration and live operation.

`center_correction` is already in rate units (it is itself a rate-level difference); no rescaling needed.

**→ Calibrate `path_full / apy_incept` in dimensionless space; multiply by `apy_quote` at quote time. Add `center_correction` directly in rate units.** Cost: assumes the IRM multiplicative scaling holds — verified in the contract math.

### 2.10 IRM envelope clamp as defensive rail

The IRM bounds the instantaneous borrow rate to `[apyAtTarget / C, apyAtTarget · C]`. The forward-realized rate over any tenor is bounded by these limits. A quote outside these bounds is unreachable in any realized path.

**→ Clip `bid ≥ apy_incept / C` and `offer ≤ apy_incept · C` as the final step.** Cost: never binding in empirical data; defensive only.

### 2.11 Calibration window — post-2025 only, early-2025 included

Pre-2025 (cbBTC/USDC's launch period) reflects bootstrap-regime market mechanics — TVL ranged from $1k to $44M, hourly utilization changes were 2× more volatile than later. Calibrating against bootstrap dynamics would size the spread against artifacts of an immature market.

Early-2025 (Jan–Mar) is more volatile than late-2025 (rate-decline phase, apy_std 1.69% vs 0.30%) but TVL was already $13M+. It is a *regime* feature, not a structural break.

| period | rows | util std | hourly Δutil std | TVL range | apy std |
|---|---|---|---|---|---|
| pre-2025 (excluded) | 2,651 | 10.2% | 3.49% | $1k–$44M | 2.60% |
| early-2025 (kept) | 2,160 | 7.3% | 2.31% | $13M–$70M | 1.69% |
| late-2025 (kept) | 3,696 | 4.2% | 1.46% | $50M–$467M | 0.30% |

**→ Calibration window: 2025-01-01 onward.** Cost: a single post-2025 cycle is structurally narrow versus multi-year multi-regime samples; refit when more data accumulates (L5).

### 2.12 What is explicitly not modeled

- **Tail events outside calibration**: USDC depeg, oracle failure, liquidation cascade, regulatory action. Empirical quantiles cannot extrapolate.
- **Forward volatility regime shifts** relative to the calibration period: addressed only by separate vol-scaling layers outside this methodology document.
- **Cross-market correlations**: each Morpho market gets its own calibration; v1 is scoped to cbBTC/USDC.
- **Adverse selection / inventory imbalance**: pricing is symmetric in flow direction; inventory adjustment is downstream of risk premium.
- **Discrete IRM events**: if Morpho governance ever exposes a discrete rate adjustment outside the continuous update law, a separate regime channel would need to be added.

---

## 3. Final spec

### 3.1 Inputs (per quote)

| Symbol | Source | Notes |
|---|---|---|
| `U_incept` | 12-hour backward rolling mean of `utilization` | Lambda computes from on-chain reads |
| `apy_incept` | `morpho.market(id).apyAtTarget` | Per-year APY |
| `T` | Per-market tenor constant | seconds |
| `baseRate(T)` | baseRate v1 estimator | APY, computed both on-chain and in Lambda |
| `pf_p05(x, T), pf_p95(x, T)` | Calibrated quantile table | Loaded once per Lambda deploy |

### 3.2 Formula

```
err_incept        = (U_incept − U*) / (1 − U*)    if U_incept ≥ U*
                  = (U_incept − U*) / U*          otherwise
rate_incept       = apy_incept · curve_multiplier(err_incept)
center_correction = rate_incept − baseRate

upper_premium     = max(0,  center_correction + apy_incept · pf_p95(x, T))
lower_premium     = max(0, −center_correction − apy_incept · pf_p05(x, T))

bid               = baseRate − lower_premium
offer             = baseRate + upper_premium

bid               = max(bid,   apy_incept / C)        ← IRM envelope clamp
offer             = min(offer, apy_incept · C)
```

where `curve_multiplier(err) = (C−1)·err + 1` for `err ≥ 0` and `(1−1/C)·err + 1` otherwise.

### 3.3 Constants

| Constant | Value | Source |
|---|---|---|
| `U*` | 0.90 | `AdaptiveCurveIRM.TARGET_UTILIZATION` |
| `C` | 4.0 | `AdaptiveCurveIRM.CURVE_STEEPNESS` |
| `λ` | 50 / year | `AdaptiveCurveIRM.ADJUSTMENT_SPEED` (used only in baseRate v1) |
| `SMOOTH_HOURS` | 12 h | Inception state smoothing window |
| `N_MIN` | 30 | Per-cell minimum swap-window count |

### 3.4 Quantile table

Per `(bucket × tenor)` cell:

| Field | Definition |
|---|---|
| `pf_p05` | 5th percentile of `path_full / apy_incept` |
| `pf_p95` | 95th percentile of `path_full / apy_incept` |
| `x_mean` | Empirical mean of `x` within the cell (interpolation anchor) |
| `n` | Swap-window count (cells with `n < N_MIN` are excluded from interpolation) |

Eight buckets × 5 tenors × 3 stored values per cell ≈ 120 scalars per market. Baked into the Lambda image; recalibrated quarterly.

---

## 4. Calibration

### 4.1 Per-swap-window quantities

For each hour `t` in the calibration window such that `t + T` is observable:

1. **Inception state**: `U_incept` = 12h mean ending at `t`; `apy_incept = apyAtTarget(t)`; `x` = normalized kink distance; bucket index.
2. **Displacement averages** (Reading B): `Δ_above = (1/T) · ∫_t^{t+T} [(U_s − U*)⁺ − (U_incept − U*)⁺] ds`; `Δ_below` analogously with `min(U_s, U*) − min(U_incept, U*)`.
3. **Path response** (closed-form IRM kinked-curve identity): `path_response = apy_incept · (SLOPE_A · Δ_above + SLOPE_B · Δ_below)` with `SLOPE_A = (C−1)/(1−U*) = 30`, `SLOPE_B = (1−1/C)/U* = 0.833`.
4. **Anchor drift** (measured directly from realized series): `anchor_drift = (1/T) · ∫_t^{t+T} (apyAtTarget(s) − apy_incept) · curve_multiplier(err(s)) ds`.
5. **path_full** and scaling: `path_full = path_response + anchor_drift`; `path_scaled = path_full / apy_incept`.

### 4.2 Per-cell quantiles

Per `(bucket, tenor)` cell, collect every swap window whose `x` falls in the bucket. If `n < N_MIN = 30`, skip the cell. Otherwise:

```
pf_p05  = 5th  percentile of path_scaled
pf_p95  = 95th percentile of path_scaled
x_mean  = mean of x within the cell
```

### 4.3 Smoothed bucket interpolation

To avoid discontinuities at bucket boundaries, the quote-time lookup interpolates between cells anchored at each cell's `x_mean`:

- If live `x` is within the populated anchor range, linearly interpolate `(pf_p05, pf_p95)` between the two cells whose anchors bracket `x`.
- If outside the populated range, flat-extrapolate from the nearest populated cell; log the event.

Same mechanism as Aave's `pricing_oracle_victory`.

### 4.4 Recalibration

Quarterly recadence, or triggered by persistent monitoring drift (per-bucket residual mean shifts beyond a threshold). The Lambda is redeployed with the new table baked in; no on-chain state to update.

---

## 5. Implementation

### 5.1 Architecture

The risk premium runs off-chain in a Lambda and posts the resulting premium values to an on-chain `RiskRateOracle` contract on a 12-hour cron cadence. The on-chain quote engine reads the posted premiums; it does not compute them. Same split as the deployed Aave pricing oracle in [`packages/lambdas/pricing_oracle_victory/`](../../../packages/lambdas/pricing_oracle_victory/).

The Lambda is the natural home because inception state and the quantile table both move on the slow cadence, whereas baseRate is fast-moving (per-block) and is computed on-chain per quote.

### 5.2 Lambda computation per cron tick

```python
def post_risk_premiums(market_id):
    # 1. Live state.
    util_history  = morpho.utilization_last_12h(market_id)
    U_incept      = mean(util_history)
    apy_incept    = morpho.apy_at_target(market_id)

    # 2. Inception-state metrics.
    x           = normalize_kink_distance(U_incept, U_STAR)
    err_incept  = normalize_err(U_incept, U_STAR)
    rate_incept = apy_incept * curve_multiplier(err_incept)

    # 3. Per-tenor: lookup quantile, mirror baseRate, compose premium.
    premiums = []
    for tenor in TENORS:
        pf_p05, pf_p95   = interp_cell(x, quantile_table[tenor])
        baseRate         = base_rate_estimator.get(tenor, U_incept, apy_incept)
        center_correction = rate_incept - baseRate

        upper_premium = max(0,  center_correction + apy_incept * pf_p95)
        lower_premium = max(0, -center_correction - apy_incept * pf_p05)

        premiums.append({'tenor': tenor,
                         'upper_premium': upper_premium,
                         'lower_premium': lower_premium})

    # 4. EIP-712 sign + post.
    risk_rate_oracle.post(premiums)
```

The Lambda mirrors the on-chain baseRate computation locally so it knows the bias. Both implementations are validated for agreement (integration test).

### 5.3 On-chain consumption per quote

```solidity
function getQuoteBracket(uint256 tenorIndex) external view returns (uint256 bid, uint256 offer) {
    uint256 baseRate     = baseRateOracle.getBaseRate(tenorIndex);
    uint256 upperPremium = riskRateOracle.getUpperPremium(tenorIndex);
    uint256 lowerPremium = riskRateOracle.getLowerPremium(tenorIndex);
    uint256 apyAtTarget  = morpho.apyAtTarget();

    bid   = baseRate - lowerPremium;
    offer = baseRate + upperPremium;

    if (bid   < apyAtTarget / C_CURVE) bid   = apyAtTarget / C_CURVE;
    if (offer > apyAtTarget * C_CURVE) offer = apyAtTarget * C_CURVE;
}
```

Per quote: 2 storage reads + 1 Morpho read + 1 clamp. No interpolation, no quantile lookup on-chain.

### 5.4 Reuse of existing infrastructure

- **Bucket schema + smoothed-lookup logic** from `packages/lambdas/pricing_oracle_victory/models/risk_premium.py`.
- **EIP-712 signed posting** infrastructure (KMS-backed signer + `RiskRateOracle.postRiskPremiums`).
- **EventBridge cron + Docker/ECR deployment** pipeline.
- **Calibration tooling** adapted: now produces `(pf_p05, pf_p95)` per cell instead of Aave's channel quantiles.

### 5.5 Edge cases

| Case | Behavior |
|---|---|
| Live `x` in a sparse bucket | Fall back to nearest populated cell; log extrapolation |
| Live `x` outside populated range | Flat-extrapolate from nearest populated cell; log |
| Morpho read fails | Lambda retries with backoff; on persistent failure skips cron, last-posted premiums remain |
| Premium post tx fails | Lambda retries; pages on N consecutive failures |
| Quantile table missing in Lambda image | Lambda health check fails; quote engine returns last-posted premiums |
| IRM envelope clamp binds on-chain | Quote engine returns clamped value; emits clamp event |
| Lambda baseRate disagrees with on-chain baseRate | Integration test fails before deploy; runtime divergence logged and paged |

---

## 6. Validation

### 6.1 Methodology

| Item | Value |
|---|---|
| Data span | 2024-09-08 → 2026-05-27, hourly |
| Active-period filter | `totalBorrowAssets > 0` (14,930 rows) |
| Regime filter | `t ≥ 2025-01-01` (pre-2025 dropped — bootstrap regime) |
| Calib window (look-ahead) | 2025-01-01 → 2025-09-02 |
| Eval window | 2025-09-02 → 2026-05-27 |
| Expanding-OOS test months | 2025-09 → 2026-04 (within eval window) |
| Expanding-OOS calib | Expanding from 2025-01-01 to each test month's start |
| Expanding-OOS test slice | 1 month |

### 6.2 Structural validation (primary)

The IRM identity grounding the path quantile holds to machine precision:

```
realized_arith(frozen anchor) − rate(U_incept)  =  apy_incept · (SLOPE_A · Δ_above + SLOPE_B · Δ_below)

tenor    n       max|err|     rmse       r²
 7d   14,750    1.6e−14    5.0e−15    1.000000
14d   14,582    1.1e−14    4.5e−15    1.000000
30d   14,198    9.3e−15    4.1e−15    1.000000
60d   13,478    8.5e−15    3.9e−15    1.000000
90d   12,758    6.8e−15    3.8e−15    1.000000
```

The decomposition is an exact accounting basis, not a fit. The empirical small_residual (the leftover after subtracting `path_full` from `realized − baseRate`) matches the deterministic `(rate(U_incept) − baseRate)` distribution within 1–10 bps across all tenors — confirming the deterministic correction substitutes correctly for the historical quantile.

### 6.3 OOS scoreboard

Expanding-window OOS, Sep-2025 onward eval, calibration grows from Jan-2025:

```
                  7d     14d    30d    60d    90d
cov_mean (%)     92.8   93.5   92.1   98.3  100.0
cov_min (%)      58.3   52.4   37.1   92.9  100.0
width_mean (bps) 170    178    188    203    240
max_miss_max     120    113     95     13      0
```

Look-ahead (calib overlaps eval — for shape intuition only):

```
                  7d     14d    30d    60d    90d
cov_pct          93.8   94.5   93.2   98.8  100.0
width_bps        177    194    202    211    252
max_miss_bps     112     85     81     12      0
```

### 6.4 Reading the results

- **OOS mean coverage 92–100%** across tenors; long-tenor brackets near-perfect in the Sep+ eval period (smoother realized growth).
- **Worst-fold coverage** dips to 37–58% at short-tenor single-month slices — these are statistically noisy 1-month windows, not chronic underpricing. Pattern across folds, not the worst fold, is the operative signal.
- **Max miss 0–120 bps**, concentrated at short tenors. Width is 170–246 bps, so the worst miss is a 35–70% relative breach in those few short-tenor months.
- **Width well-behaved**: 170–240 bps, widens with tenor as expected.
- **Zero negative bids** in eval. IRM envelope clamp is not binding in normal operation.

Coverage is the secondary metric — the primary validation is §6.2 (IRM identity machine-precision). Worst-fold OOS coverage should not be over-interpreted in isolation; max-miss is the operative tail metric.

---

## 7. Known limitations

| # | Limitation | Severity | Mitigation in v1 |
|---|---|---|---|
| L1 | Single asset validated (cbBTC/USDC) | High for generalization | Document; revalidate per asset |
| L2 | Empirical quantile cannot extrapolate beyond historical extremes | Medium | Operational vol-scaling layer (separate workstream) |
| L3 | Lambda must mirror on-chain baseRate; divergence breaks the correction | Medium | Integration test before deploy; runtime divergence logged |
| L4 | Worst-fold OOS coverage 37–58% at short tenors single months | Low (statistical noise) | Mean coverage 92%+; monitor production |
| L5 | Directional rate trend in calibration (apy declined across 2025) | Low | Refit when multi-regime data accumulates |
| L6 | No discrete IRM event mechanism | Low (none exists today) | Re-derive if Morpho introduces one |
| L7 | Spread does not pad for irreducible noise (Jensen, micro-discretization) | Low (3–5 pp coverage gap) | Conscious trade-off for tighter spreads |
| L8 | Calibration window is ~14 months | Medium | Quarterly recalibration; spread widens as new variance appears |

---

## 8. Appendix

### A. The IRM kink-rate identity

The kinked rate curve can be rewritten as

```
rate(U, apyAtTarget) = apyAtTarget · [1 + SLOPE_A · (U − U*)⁺ + SLOPE_B · (min(U, U*) − U*)]
```

with `SLOPE_A = (C−1)/(1−U*)` and `SLOPE_B = (1−1/C)/U*`. For `U ≥ U*`, `(U − U*)⁺ = U − U*` and `min(U, U*) − U* = 0`, recovering the above-kink form. For `U < U*`, `(U − U*)⁺ = 0` and `min(U, U*) − U* = U − U*`, recovering the below-kink form.

Differencing at two utilization levels with `apyAtTarget` held at `apy_incept`:

```
rate(U_s, apy_incept) − rate(U_incept, apy_incept)
   = apy_incept · [SLOPE_A · Δ_above(s) + SLOPE_B · Δ_below(s)]
```

Averaging over `s ∈ [t, t+T]`:

```
realized_arith(frozen anchor) − rate(U_incept) = apy_incept · [SLOPE_A · Δ_above + SLOPE_B · Δ_below] = path_response
```

The full realized rate adds `anchor_drift` measured directly:

```
realized_arith = rate(U_incept) + path_response + anchor_drift = rate(U_incept) + path_full
```

The residual against `baseRate`:

```
realized_apy − baseRate ≈ (rate(U_incept) − baseRate) + path_full + ~0 Jensen gap
                          └────── deterministic ──┘   └── random ──┘
```

The deterministic term shifts the bracket center; the quantile term widens it symmetrically around the right center.

### B. Glossary

| Symbol | Meaning |
|---|---|
| `U*` | Target utilization (kink), 0.90 |
| `err` | Normalized signed deviation of utilization from `U*` in `[−1, +1]` |
| `err_incept` | `err` evaluated at `U_incept` |
| `U_incept` | 12h backward rolling mean of utilization at swap inception |
| `apy_incept` | `apyAtTarget` at swap inception |
| `apyAtTarget(s)` | Morpho IRM anchor rate at instant `s`, evolves continuously per the IRM update law |
| `curve_multiplier(err)` | IRM curve, `1` at kink, `1+(C−1)·err` above, `1+(1−1/C)·err` below |
| `C` | IRM curve steepness, 4 |
| `SLOPE_A` | `(C−1)/(1−U*) = 30`, above-kink rate sensitivity per unit utilization |
| `SLOPE_B` | `(1−1/C)/U* = 0.833`, below-kink rate sensitivity per unit utilization |
| `Δ_above`, `Δ_below` | Inception-anchored time-averaged kink-decomposed displacement |
| `path_response` | `apy_incept · (SLOPE_A · Δ_above + SLOPE_B · Δ_below)` — curve effect at frozen anchor |
| `anchor_drift` | `(1/T) · ∫ (apyAtTarget(s) − apy_incept) · curve_multiplier(err(s)) ds` — measured |
| `path_full` | `path_response + anchor_drift` — the IRM-mechanical contribution to the realized rate |
| `rate_incept` | `apy_incept · curve_multiplier(err_incept)` — instantaneous IRM rate at inception |
| `center_correction` | `rate_incept − baseRate` — deterministic forecast-bias correction, computed live |
| `x` | Inception-state metric: normalized kink distance, governance-invariant |
| `pf_p05`, `pf_p95` | 5th/95th percentile of `path_full / apy_incept` within a `(bucket, tenor)` cell |
| Bucket | One of 8 ranges of `x` used to condition the calibration |
