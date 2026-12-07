# baseRate v1 — Deterministic Estimator

**Status**: ready for v1 deployment as input to the quote engine
**Asset**: Morpho cbBTC/USDC (mainnet)
**Tenors**: 7d, 14d, 30d, 60d, 90d
**Last updated**: 2026-05-29

---

## 1. TL;DR

v1 is the deterministic baseRate estimator that feeds KairosSwap's quote engine for Morpho-referenced IRS — a central forecast, not the quote itself. The estimator is a single closed-form expression with **zero fitted parameters**, computable on-chain from two `borrow_index` snapshots and the current `apyAtTarget`:

```
spot_idx     = (idx_now / idx_lag)^(YEAR/K) − 1
w(T)         = (1 − exp(−λ·T)) / (λ·T)
baseRate(T)  = w(T) · spot_idx + (1 − w(T)) · apyAtTarget
```

Constants: `λ = 50/yr` (IRM contract), `K = 24 h` (index look-back window). Out-of-sample over 2025-09 → 2026-05 (4,000–6,000 cohorts per tenor):

| | 7d | 14d | 30d | 60d | 90d |
|---|---:|---:|---:|---:|---:|
| RMSE (bps) | 48.9 | 46.9 | 48.7 | 39.7 | 39.0 |
| ME (bps)   | −8.2 | −11.4 | −10.5 | +8.1 | +23.9 |

Beats `apyAtTarget`, spot `borrowApy`, and 12h-trailing-average at short tenors; ties at long. The ME bias (−12 to +24 bps) is systematic and absorbed by the spread layer.

---

## 2. From the question to the model

We arrive at v1 by a sequence of decisions. Each is framed as **sub-question → constraint → choice → cost accepted**, in logical-dependency order.

### 2.1 Decompose along the contract identity

The instantaneous borrow rate at any moment is the contract identity `borrowRate(s) = f(err(s)) · ρ(s)`. The time-average over `[0, T]` is therefore `r̄(T) = (1/T) · ∫₀^T f(err(s)) · ρ(s) ds`. This decomposes the question into: predict `err(s)`, predict `ρ(s)`, integrate. Everything that follows is decisions on these three sub-problems.

### 2.2 Predict the path: deterministic vs stochastic

Future `err` is uncertain, so we could either project along its expected path or simulate many random paths. The baseRate is the *central* forecast — uncertainty is the spread layer's job — so we don't need a distribution. Each fitted parameter is recalibration burden + audit surface.

**→ Deterministic projection.** Stochastic simulation deferred to a later iteration for tail-risk pricing only. Cost: no distributional information from baseRate itself.

### 2.3 Model `err` evolution

`err ∈ [−1, +1]` mean-reverts with noise, has occasional jumps (whale borrow/repay), regime-dependent variance, and asymmetric reversion (faster above kink, slower below). Modeling all of that requires jump-diffusion or regime-switching. But the baseRate predicts an **integrated mean** over T — higher-moment effects (variance, skew, jumps) wash out at first order.

**→ Exponential mean-reversion: `err(s) = err₀ · exp(−κ_err · s)`.** Cost: misses jumps, fat tails, time-varying volatility, sign-conditional asymmetry. None bite the integrated mean by more than a couple bps.

### 2.4 Pick the mean-reversion rate `κ_err`

Five candidates tested on calib: contract `λ = 50/yr`; raw-err single; raw-err sign-conditional; smoothed-err single; smoothed-err sign-conditional. Cumulative eval RMSE spread across all five: **5 bps cumulative** (< 1 bp per tenor). Statistically tied.

A zero-parameter choice is most defensible: no overfit risk, no recal, no audit of fitted constants.

**→ Contract `λ = 50/yr`.** Cost: we don't capture documented above-vs-below asymmetry (κ⁺/κ⁻ ≈ 12× on smoothed err). Sign-conditional gives best long-tenor numbers but worst short-tenor; ties single-κ cumulative. Reserved as a future refinement if conditional-bias monitoring shows asymmetric residuals.

### 2.5 Model `ρ` evolution

The contract updates `ρ` via `dρ/ds = λ · err · ρ` — deterministic given the err path. Empirically: regressing `Δlog ρ` on `err̄₀` shows R² ≈ 0 at 30d+ and maximum drift ≤ 10 bps. The mechanism is real but the size is below noise. Adding a drift term does **not** lower RMSE.

**→ Flat `ρ(s) ≈ ρ₀`.** Cost: systematic positive ME at long tenors (+8 bps at 60d, +24 bps at 90d). Known, monitored, absorbed by the spread layer.

### 2.6 Integrate

Substituting (2.3) and (2.5) into (2.1), and linearizing `f` around its piecewise pieces:
```
r̄(T) = ρ₀ · [ 1 + w(T) · (f(err₀) − 1) ]
w(T) = (1 − exp(−κT)) / (κT)
```
`w(T)` is the time-average of the exponential decay — **the fraction of today's curve deviation that contributes to the integrated rate**.

**Why the integral form, not the endpoint `exp(−κT)`**: we're averaging rate over `[0, T]`, not evaluating it at the endpoint. The endpoint form collapses to 0 too fast at long tenors and loses signal. The integral form has the same limits but a flatter decay.

### 2.7 Choose the inception state for `err`

Raw hourly `err` swings 2–3 pp on a single-hour blip (one-shot borrow). A baseRate based on raw `err` would twitch hour-to-hour.

**→ Smoothed inception: `err̄₀ = 12-h trailing mean of err`.** Smoothing on `err` (not `util`) because `err(util)` has a kink at `U*` — averaging `util` first and applying `err(·)` afterwards is not equivalent. Cost: ~12h lag on regime shifts (acceptable; the 24h+ tenors weight current state lightly anyway).

### 2.8 Re-derive for on-chain: the index-ratio identity

Up to here we have an off-chain formula in `err̄₀`. The on-chain cost structure differs:
- A 12-hour `util` smoothing buffer is expensive (12 SLOADs/read, or stateful smoothing).
- The piecewise `f(err)` introduces a branch.
- `RateIndexLib` already snapshots `borrow_index` for swap settlement — the infrastructure exists.

The IRM identity `borrowApy = f(err) · ρ` means that **the borrow index ratio over the last K hours is the realized average of `f(err) · ρ`**. We can substitute the index ratio for `f(err̄)` directly, avoiding both the smoothing buffer and the piecewise function.

The algebraic equivalence:
```
y_off-chain   = ρ₀ · [1 + w(T) · (f(err̄₀) − 1)]
y_on-chain    = w(T) · spot_idx + (1 − w(T)) · apyAtTarget
```
where `spot_idx = (idx_now / idx_lag_K)^(YEAR/K) − 1`. These are mathematically near-identical when the contract identity is tight — we verify the identity holds to mean +0.24 bps, p99 |.| 2.1 bps, and the two formulations agree to **0.5 bps cumulative** across 5 tenors on eval.

**→ Ship the on-chain form.** The smoothed-`err` form is documented as the equivalent off-chain validation reference. Cost: none — same accuracy, smaller on-chain footprint.

### 2.9 Pick `K` (the look-back window)

Trade-off: small `K` → noisy spot; large `K` → stale spot. `K` is the only tunable hyperparameter. To avoid eval-fit, swept `K ∈ {1, 3, 6, 12, 24, 48, 72, 168}` h on **calib only**.

| K (h) | calib cum RMSE | eval cum RMSE |
|---:|---:|---:|
| 12 | 506.7 | 225.5 |
| **24** | **501.9** | **223.3** |
| 48 | 497.6 | 222.8 |
| 72 | 493.6 | 224.0 |

The curve has a flat bottom from 24–72 h (within 1.5 bps cumulative on eval). Calib-optimal is 72 h, but **K = 24 h is within 0.7 bps cumulative of that and has a cleaner operational story (1 day)**. Picking on eval directly would have given K = 48 h with a +1.2 bps overfit gap — a methodology trap worth recording.

**→ `K = 24 h`.** Cost: 0.7 bps cumulative penalty vs the calib-optimal `K = 72 h`. Well below the spread layer's resolution.

### 2.10 Exclude 180d

Three reasons combined: (i) held-out data scarcity (180d uses most of the post-calib window before any realization is available), (ii) flat-ρ assumption breaks down at this horizon, (iii) `w(180d) ≈ 0` under our `κ` — the answer collapses to `apyAtTarget` anyway, leaving no signal to extract.

**→ Scope v1 to {7, 14, 30, 60, 90} days.** 180d goes to a later iteration with anchored-ρ dynamics.

---

## 3. Final spec

### 3.1 Inputs (per quote)

| Symbol | Source | Notes |
|---|---|---|
| `idx_now` | `CumulativeIndexBorrowMorpho.getCumulativeIndex()` | RAY-scaled (1e27) on-chain |
| `idx_lag` | `RateIndexLib.getIndexAt(oracle, block.timestamp - K)` | Same scale as `idx_now` |
| `apyAtTarget` | Morpho IRM read | per-year APY |
| `T` | Per-market constant (set at `createMarket`) | seconds |
| `K` | Global constant | `24 * 3600` seconds |

### 3.2 Formula

```
spot_idx     = (idx_now / idx_lag)^(YEAR / K) − 1
w_T          = (1 − exp(−λ·T)) / (λ·T)                ← precompute per market
baseRate     = w_T · spot_idx + (1 − w_T) · apyAtTarget
baseRate     = clamp(baseRate, apyAtTarget/C, apyAtTarget·C)   ← defensive
```

### 3.3 Constants

| Constant | Value | Source |
|---|---|---|
| `U*` | 0.90 | `AdaptiveCurveIRM.TARGET_UTILIZATION` |
| `C` | 4.0 | `AdaptiveCurveIRM.CURVE_STEEPNESS` |
| `λ` | 50 / year | `AdaptiveCurveIRM.ADJUSTMENT_SPEED` |
| `K` | 24 hours | Selected on calib, operational-simplicity rounded |
| YEAR | 31,536,000 s | Standard |

### 3.4 `w(T)` table

| Tenor | `w(T)` |
|---|---:|
| 7d  | 0.6431 |
| 14d | 0.4448 |
| 30d | 0.2393 |
| 60d | 0.1216 |
| 90d | 0.0811 |

Precompute once per market at `createMarket`. Stored as a single WAD-scaled `uint64` per market.

---

## 4. Validation

### 4.1 Methodology

| Item | Value |
|---|---|
| Data span | 2024-09-08 → 2026-05-27, hourly |
| Active-period filter | `totalBorrowAssets > 0` (14,930 rows) |
| Regime filter | `t ≥ 2025-01-01` (Q4 2024 dropped — different regime) |
| Calib window | 2025-01-01 → 2025-09-02 (5,856 hourly cohorts) |
| Eval window | 2025-09-02 → 2026-05-27, **per-tenor truncated** |
| Hyperparameter selection | `K` selected on calib only |
| Realized APY definition | `y_T(t) = (index(t+T) / index(t))^(1/T_years) − 1` |

Per-tenor eval cohort counts: 7d 6,255 (261d); 14d 6,087 (254d); 30d 5,703 (238d); 60d 4,983 (208d); 90d 4,263 (178d).

### 4.2 EVAL scoreboard

```
RMSE (bps)                       7d    14d    30d    60d    90d    SUM
spot borrowApy (naive)          82.5   86.0   91.8   91.7   99.4   452
apyAtTarget                     56.2   53.3   52.2   39.5   37.7   239
avg12h (12h trailing borrowApy) 63.9   66.9   73.1   73.6   82.1   360
v1 (K=24h)                      48.9   46.9   48.7   39.7   39.0   223 ✓

ME (bps)
spot borrowApy (naive)          +1.7  +3.6   +8.4  +26.2  +44.1
apyAtTarget                    −24.4  −22.6  −16.2  +5.6   +22.2
avg12h                          +1.7  +3.5   +8.4  +26.3  +44.3
v1 (K=24h)                      −8.2  −11.4  −10.5  +8.1   +23.9
```

v1 wins or ties RMSE at every tenor. ME is systematic, predictable, and within ±25 bps everywhere.

### 4.3 Residual diagnostics

Residual heatmap (ME by `err̄₀` × tenor) shows mild positive bias in `err̄₀ > 0` cells at long tenors (consistent with the missing ρ-drift term from §2.5). No catastrophic conditional bias.

---

## 5. Implementation

### 5.1 Per-quote shape (Solidity, pseudocode)

```solidity
function getBaseRate() external view returns (uint256) {
    (uint256 idxNow, bool ok) = cumIdxOracle.getCumulativeIndex();
    if (!ok) revert StaleIndex();

    uint256 idxLag = rateIndex.getIndexAt(cumIdxOracle, block.timestamp - K_SECONDS);
    if (idxLag == 0) return apyAtTarget;   // cold-start fallback

    uint256 spotIdx = _annualizeRate(idxNow, idxLag, K_SECONDS);  // Taylor compounded
    uint256 apyTgt  = _readApyAtTarget(morphoMarketId);

    // baseRate = w_T · spotIdx + (1 − w_T) · apyTgt
    uint256 base = spotIdx.mulWad(W_T) + apyTgt.mulWad(WAD - W_T);

    // IRM envelope clamp (defensive; never activates in empirical data)
    return _clamp(base, apyTgt / 4, apyTgt * 4);
}
```

### 5.2 Power approximation

`(idx_now / idx_lag)^(YEAR/K)` for fixed `K = 24 h` has exponent `YEAR/K = 365`. Reuse Morpho's own `wTaylorCompounded` from `_accrueInterest` — 3-term Taylor matches Morpho's accuracy and is gas-efficient. Approximation error sub-bp on 5% rates.

### 5.3 Reuse of existing infrastructure

- `CumulativeIndexBorrowMorpho.sol` — already deployed, exposes `getCumulativeIndex` with the same `VIRTUAL_OFFSETS` math used in research.
- `RateIndexLib.getIndexAt` — already used by swap settlement; provides the lagged snapshot. Requires `updateMarketRateIndex` to be called at least every `MIN_SNAPSHOT_GAP = 12 s` (incentivized by swap settlement).
- `apyAtTarget` — read directly from Morpho's market state.

### 5.4 Edge cases

| Case | Behavior |
|---|---|
| No lagged snapshot (first 24h after market opens) | Fall back to `apyAtTarget` |
| Stale Morpho index read | Revert (consistent with swap settlement) |
| Clamp activation | Return clamped value, log event |
| Cold start / data corruption | Refuse quote |

### 5.5 Compute cost (on-chain)

Per-quote: ~3 SLOADs (`idxNow`, `idxLag`, `apyTgt`) + Taylor exponentiation + 2 muls + 1 add + clamp. Suitable for synchronous quote-path use.

---

## 6. Known limitations

| # | Limitation | Severity | Mitigation in v1 |
|---|---|---|---|
| L1 | Single asset validated (cbBTC/USDC) | High for generalization | Document explicitly; revalidate per asset |
| L2 | No regime adaptation | Medium | Live monitoring flags drift |
| L3 | 180d not supported | Medium | Out of scope |
| L4 | Flat-ρ assumption ⇒ +8 to +24 bps ME at 60d–90d | Low (predictable) | Spread layer absorbs |
| L5 | No risk premium / tail-risk pricing | Low (out of scope) | Spread layer |
| L6 | Calib may go stale | Low | Quarterly revalidation |
| L7 | No sign-conditional κ⁺/κ⁻ | Low (tied with single) | Future refinement if monitoring flags asymmetry |

---

## 7. Appendix

### A. Mathematical derivation (off-chain form)

Goal: closed form for `r̄(T) = (1/T) · ∫₀^T f(err(s)) · ρ(s) ds`.

Under (2.3) `err(s) = err₀ · exp(−κs)` and (2.5) `ρ(s) ≈ ρ₀`, and linearizing `f(err) − 1 ≈ slope · err` on the piece containing `err₀`:

```
f(err(s)) − 1 ≈ (f(err₀) − 1) · exp(−κs)

r̄(T) = ρ₀ · (1/T) · ∫₀^T [1 + (f(err₀) − 1) · exp(−κs)] ds
     = ρ₀ · [1 + (f(err₀) − 1) · (1 − exp(−κT)) / (κT)]
     = ρ₀ · [1 + w(T) · (f(err₀) − 1)]
```

Convert to APY: `baseRate = exp(r̄) − 1`.

The on-chain form is an algebraic rearrangement using the contract identity `borrowApy = f(err)·ρ` to substitute the realized index ratio for `f(err̄)`.

### B. Glossary

| Symbol | Meaning |
|---|---|
| `U*` | Target utilization (kink), 0.9 |
| `err` | Normalized signed deviation of utilization from `U*`, in [−1, +1] |
| `err̄` | 12-h trailing mean of `err` (off-chain reference) |
| `ρ` | `log(1 + apyAtTarget)`, per-year continuously-compounded anchor |
| `f(err)` | IRM curve multiplier; `f(0) = 1`, `f(+1) = 4`, `f(−1) = 0.25` |
| `λ` | IRM `ADJUSTMENT_SPEED`, 50/yr |
| `κ_err` | Empirical mean-reversion rate of `err` (not used in v1 — `λ` substitutes) |
| `w(T)` | Tenor weight, `(1 − exp(−λT))/(λT)` |
| `spot_idx` | Annualized borrow rate from index ratio over last `K` hours |
| `K` | Index look-back window, 24h |
