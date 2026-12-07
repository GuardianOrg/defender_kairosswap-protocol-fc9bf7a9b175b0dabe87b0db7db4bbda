# Morpho Blue cbBTC/USDC — Pricing Model (Two-Factor Estimator)

## Overview

This document describes the pricing model for fixed-rate interest rate swaps on Morpho Blue's cbBTC/USDC market using the **two-factor estimator**. The model produces three quotes per swap: `baseRate` (expected realized APY), `fixed_rate_offer` (LP receives fixed), and `fixed_rate_bid` (LP pays fixed). This document covers the `baseRate` estimator and `riskPremium`; utilization fee is documented separately.

The two-factor estimator replaces the mechanical projection of the $err$ path used by the ρ-drift and OU-err estimators with a direct empirical decomposition. The realized rate is approximated as a product of two independently calibrated factors: a **curve-shape persistence** factor $\alpha$ that blends the inception curve multiplier $f(err_0)$ toward 1 (target), and an **anchor-drift** factor $\gamma$ that captures the conditional expected drift of $\rho$ over the tenor given $err_0$. Each factor is calibrated by ordinary least squares on historical windows. The decomposition sidesteps the multi-scale ACF problem inherent to mechanical $err$-path projections, at the cost of treating the two factors as conditionally independent within a single product.

For v1 this estimator is the production choice; the ρ-drift and OU-err documents are retained as comparative baselines.

---

## Settlement Definition

The swap settles on the **Realized Compounded Rate (RCR)** over tenor $[\tau_0, \tau_1]$, derived from Kairos's `CumulativeIndexBorrowMorpho` contract:

$$\text{index}_t = \frac{\text{totalBorrowAssets}_t + V_A}{\text{totalBorrowShares}_t + V_S} \times 10^{27}$$

$$\text{RCR} = \frac{\text{index}_{\tau_1}}{\text{index}_{\tau_0}} - 1 \quad \text{(annualized by } \div \tau\text{)}$$

where $V_A = 1$, $V_S = 10^6$ are Morpho's virtual assets and shares. The baseRate estimator targets the expected value of this RCR.

---

## AdaptiveCurveIRM Mechanics

Unlike Aave's memoryless piecewise-linear IRM, Morpho's AdaptiveCurveIRM produces a rate that is the product of two jointly evolving quantities.

### Instantaneous borrow rate

$$r_t = f(err_t) \cdot \rho_t$$

where:

**Normalized utilization error:**
$$err_t = \begin{cases} \dfrac{U_t - U^*}{1 - U^*} & U_t > U^* \\[8pt] \dfrac{U_t - U^*}{U^*} & U_t \leq U^* \end{cases} \quad \in (-1, 1)$$

**Curve multiplier** (piecewise linear, asymmetric):
$$f(err_t) = \begin{cases} (C-1)\cdot err_t + 1 & err_t \geq 0 \\ (1 - 1/C)\cdot err_t + 1 & err_t < 0 \end{cases}$$

**rateAtTarget dynamics** (geometric, path-dependent):
$$\rho_t = \text{clamp}\!\left(\rho_0 \cdot e^{\lambda \int_0^t err_s\, ds},\ \rho_{\min},\ \rho_{\max}\right)$$

### IRM constants (`ConstantsLib` — hardcoded, immutable)

| Parameter | Symbol | Solidity value | Decoded |
|---|---|---|---|
| `TARGET_UTILIZATION` | $U^*$ | `0.9 ether` | 90% |
| `CURVE_STEEPNESS` | $C$ | `4 ether` | 4 |
| `ADJUSTMENT_SPEED` | $\lambda$ | `50 ether / 365 days` | 50/year ≈ 1.585×10⁻⁶ /sec |
| `MIN_RATE_AT_TARGET` | $\rho_{\min}$ | `0.001 ether / 365 days` | 0.1%/year → min borrow rate 0.025%/year |
| `MAX_RATE_AT_TARGET` | $\rho_{\max}$ | `2.0 ether / 365 days` | 200%/year → max borrow rate 800%/year |
| `INITIAL_RATE_AT_TARGET` | $\rho_{\text{init}}$ | `0.04 ether / 365 days` | 4%/year (first interaction only) |

```python
SECONDS_PER_YEAR   = 365 * 24 * 3600        # 31_536_000 — matches contract exactly
CURVE_STEEPNESS    = 4.0
TARGET_UTIL        = 0.90
ADJUSTMENT_SPEED   = 50  / SECONDS_PER_YEAR  # ≈ 1.585e-6 per second
MIN_RATE_AT_TARGET = 0.001 / SECONDS_PER_YEAR
MAX_RATE_AT_TARGET = 2.0   / SECONDS_PER_YEAR
```

### Key properties

At $err_t = 0$ (utilization exactly at target): $f(err_t) = 1$, so $r_t = \rho_t$ exactly.

Above-target slope $(C-1 = 3)$ is **4× steeper** than below-target slope $(1 - 1/C = 0.75)$. This asymmetry produces a non-zero long-run mean of $err_t$ — the equilibrium err is biased slightly negative because borrowers are deterred more strongly above target than they are attracted below it.

---

## Motivation: Why Mechanical err Projection Falls Short

The ρ-drift and OU-err estimators both project the $err$ path forward mechanically — frozen at $err_0$, or decaying exponentially toward zero. They then feed the projected path into the IRM equations to derive rate. Two structural problems remain:

**Multi-scale ACF**: the empirical autocorrelation of $err_t$ is not single-exponential. Fast components (hourly flow noise) and slow components (regime drift) coexist. Tenor-matched $\kappa$ approximates the path integral well at one tenor, but the underlying process is mis-described.

**Non-zero equilibrium**: both estimators assume $err$ mean-reverts to zero. The IRM's curve asymmetry actually produces a non-zero long-run mean. Forcing the projection through zero misses a structural secular component.

**Coupled drift in $\rho$**: $\rho$ drift over the tenor is driven by $\int_0^T err_s\, ds$, which depends on the entire $err$ trajectory. When $err_0$ is large, the realized $\rho_T$ tends to drift in a way that is not fully captured by either the frozen-$err_0$ or OU-decay paths.

The two-factor estimator sidesteps these problems by directly regressing the realized rate against $(err_0, \rho_0)$ and decomposing the result into two empirical factors. No projected $err$ path is required — the calibrated coefficients absorb the multi-scale and equilibrium effects automatically.

---

## BaseRate Estimator (Two-Factor)

### Decomposition

The exact forward-realized rate over horizon $T$ is:

$$\text{realized\_APY} = \exp\!\left(\int_0^T f(err_s) \cdot \rho_s\, ds\right) - 1$$

The two-factor estimator approximates this integral as a product of two scalar factors:

$$\boxed{\text{baseRate} = \exp\!\Big(\big[\alpha \cdot f(err_0) + (1 - \alpha)\big] \cdot \gamma \cdot \rho_0^{yr}\Big) - 1}$$

where:

- $\rho_0^{yr} = \ln(1 + \text{apyAtTarget}_0) = \rho_0 \cdot T_{year}$ — the continuously-compounded per-year anchor rate at inception
- $\alpha = \alpha(T, \text{sign}(err_0)) \in [0, 1]$ — curve-shape persistence factor
- $\gamma = \gamma(T, err_0)$ — anchor-drift factor

The bracketed term $\alpha \cdot f(err_0) + (1 - \alpha)$ is a convex blend between the inception curve multiplier $f(err_0)$ (at $\alpha = 1$, full persistence — rate stays at its inception multiplier for the full tenor) and 1 (at $\alpha = 0$, full decay — utilization mean-reverts to target within the tenor and the curve multiplier collapses to 1). The product $\gamma \cdot \rho_0^{yr}$ is the conditionally expected per-year anchor rate at the end of the tenor.

### Curve-shape persistence factor α

$\alpha$ is calibrated **sign-conditionally** because the IRM's restoring force is asymmetric. Above target the curve slope is $C - 1 = 3$, producing strong restoring pressure and faster decay of $f(err_t)$ toward 1 — so $\alpha^+$ is typically smaller. Below target the slope is $1 - 1/C = 0.75$, producing weaker restoring pressure and slower decay — so $\alpha^-$ is typically larger. Tenor-dependence is also expected: longer tenors give the curve multiplier more time to revert, so $\alpha$ generally decreases with $T$.

$$\alpha(T, err_0) = \begin{cases} \alpha^+(T) & err_0 \geq 0 \\ \alpha^-(T) & err_0 < 0 \end{cases}$$

### Anchor-drift factor γ

$\gamma$ is parameterized as a single-coefficient exponential in $err_0$:

$$\gamma(T, err_0) = \exp\!\big(\beta(T) \cdot err_0\big)$$

This is **through-origin** — $\gamma = 1$ when $err_0 = 0$, meaning the model assigns no expected drift to $\rho$ when utilization is at target. $\beta(T) > 0$ implies above-target inception predicts $\rho$ drifting up over the tenor; $\beta(T) < 0$ implies the opposite. $\beta(T)$ is fitted per tenor by OLS-through-origin on $\log(\rho_T / \rho_0) = \beta(T) \cdot err_0$.

### Why through-origin γ over with-intercept γ

A natural alternative is $\gamma(T, err_0) = \exp(a(T) + \beta(T) \cdot err_0)$ — adding an intercept absorbs the secular drift component (when the long-run mean of $err$ is non-zero, $\rho$ has a non-zero drift even at $err_0 = 0$). The with-intercept version typically improves in-sample fit but degrades out-of-sample at long tenors. The intercept fits a regime — when the regime changes, the estimate breaks. The through-origin version is biased (it ignores the secular component) but stable across rolling windows. Bias is also one-line correctable post-hoc if desired; variance is not. The through-origin form is therefore the production choice; the with-intercept form is retained as a research diagnostic to monitor regime shifts.

### Edge cases

**$err_0 = 0$**: $f(err_0) = 1$, $\gamma = 1$, the bracket simplifies to 1, and $\text{baseRate} = \exp(\rho_0^{yr}) - 1 = \text{apyAtTarget}_0$. The estimator recovers the trivial "rate at target stays at target" prediction.

**$\alpha$ outside $[0, 1]$**: the bracket $\alpha \cdot f(err_0) + (1-\alpha)$ is geometrically a convex blend between the inception multiplier and 1 only when $\alpha \in [0, 1]$; outside that range it linearly extrapolates past one of the anchor points. The OLS does not constrain itself to the convex region and may return $\alpha$ outside $[0, 1]$ — and this is **empirically meaningful**, not a numerical artifact. $\alpha > 1$ encodes regime continuation (the cohort's curve multiplier ended up further from target than at inception, e.g., utilization continued drifting away rather than mean-reverting). $\alpha < 0$ encodes overshoot during reversion (utilization passed through target into the opposite regime). Both patterns are physically realizable on real markets and tend to appear at long tenors where the IRM's mean-reversion is slow relative to the regime persistence in the underlying utilization process.

**Do not clip $\alpha$ to $[0, 1]$.** Clipping discards real signal — the OLS minimizes squared prediction error end-to-end, and constraining $\alpha$ to its geometrically-interpretable range introduces bias against the data. Two cleaner guardrails replace the clip:

1. **Calibration-time sanity check**: if $|\alpha|$ exceeds a market-specific threshold (chosen from rolling-window history), treat it as a refit failure signal — investigate the underlying regression rather than papering over it per quote.
2. **Quote-time output bound**: cap the predicted APY by the IRM's structural envelope on instantaneous rate, $\text{apyAtTarget}_0 / C \leq \text{predicted\_APY} \leq C \cdot \text{apyAtTarget}_0$. This bounds the *output* (the quantity the LP cares about) using a constraint the protocol itself enforces, rather than an internal regression coefficient.

**Empty $\alpha^+$ or $\alpha^-$ cell**: if one sign has fewer than $n_{\min}$ inception windows at a tenor, fall back to the opposite sign's $\alpha$ and log a warning.

---

## Inputs at Inception

| Input | Source | Description |
|---|---|---|
| $U_0$ | Morpho API / `market()` | Utilization at inception |
| $\rho_0$ | Morpho API / `rateAtTarget[id]` | rateAtTarget at inception (WAD, per-second) |
| $\text{apyAtTarget}_0$ | Morpho API / `apyAtTarget` | Pre-computed APY at target — equals $\exp(\rho_0 \cdot T_{year}) - 1$ |
| $T$ | Swap parameters | Tenor in seconds |
| $\beta(T)$ | Calibrated per tenor | OLS-through-origin coefficient for $\gamma$ |
| $\alpha^+(T), \alpha^-(T)$ | Calibrated per tenor and sign | Sign-conditional curve persistence factors |
| $\lambda, C, U^*$ | `ConstantsLib` (hardcoded) | IRM constants — immutable, no fetch needed |

$err_0$ and $f(err_0)$ are derived from $U_0$ — not fetched separately. For each tenor, three calibrated scalars ($\beta, \alpha^+, \alpha^-$) are required. For v1 with tenors {7d, 14d}, this yields six calibrated constants total.

---

## Implementation

```python
import math

SECONDS_PER_YEAR   = 365 * 24 * 3600
C                  = 4.0
WAD                = 1e18
TARGET_UTIL        = 0.90

def f_curve(err: float) -> float:
    if err >= 0:
        return (C - 1) * err + 1
    else:
        return (1 - 1/C) * err + 1

def compute_baseRate(U_0: float,
                     rho_0_ray: int,
                     T_seconds: int,
                     beta_T: float,
                     alpha_plus: float,
                     alpha_minus: float) -> float:
    """
    Compute two-factor baseRate for Morpho Blue cbBTC/USDC.

    Parameters
    ----------
    U_0          : utilization at inception, e.g. 0.85 for 85%
    rho_0_ray    : rateAtTarget at inception in WAD (per-second)
    T_seconds    : tenor in seconds, e.g. 7*86400 for 7 days
    beta_T       : through-origin OLS coefficient on err_0 for log(rho_T/rho_0)
    alpha_plus   : curve-shape persistence factor for err_0 >= 0
    alpha_minus  : curve-shape persistence factor for err_0 <  0

    Returns
    -------
    baseRate     : expected realized APY as a decimal, e.g. 0.08 for 8%
    """
    rho_0 = rho_0_ray / WAD

    # Normalized utilization error
    err_norm = (1 - TARGET_UTIL) if U_0 > TARGET_UTIL else TARGET_UTIL
    err_0    = (U_0 - TARGET_UTIL) / err_norm

    # Curve multiplier at inception
    f_0 = f_curve(err_0)

    # Per-year continuously-compounded anchor rate at inception
    rho_0_yr = rho_0 * SECONDS_PER_YEAR

    # Anchor-drift factor (through-origin in err_0)
    gamma = math.exp(beta_T * err_0)

    # Sign-conditional curve persistence (shipped raw — see "α outside [0, 1]" notes)
    alpha = alpha_plus if err_0 >= 0 else alpha_minus

    # Two-factor product
    bracket   = alpha * f_0 + (1 - alpha)
    apr_pred  = bracket * gamma * rho_0_yr
    base_rate = math.exp(apr_pred) - 1

    # Output bound — IRM's structural envelope on instantaneous rate
    apy_target = math.expm1(rho_0_yr)
    base_rate  = max(apy_target / C, min(C * apy_target, base_rate))
    return base_rate
```

---

## Calibration

The two factors are fit in a fixed two-step order. $\gamma$ is fit first because it depends only on $(err_0, \rho_0/\rho_T)$ and not on the realized rate. $\alpha$ is then fit conditional on the calibrated $\gamma$, because the shrinkage equation rearranges to a linear regression once $\gamma$ is known.

### Step 1: Fit β(T) for γ

Per tenor $T$, collect all historical inception windows. For each window, compute $err_0$ from $U_0$ and the realized $\rho_T / \rho_0$ ratio at the end of the tenor. Fit:

$$\log\!\left(\frac{\rho_T}{\rho_0}\right) = \beta(T) \cdot err_0 \quad \text{(OLS-through-origin)}$$

```python
import numpy as np

def fit_beta(err_0: np.ndarray, rho_0: np.ndarray, rho_T: np.ndarray):
    """
    Fit the through-origin γ coefficient: log(rho_T/rho_0) = beta * err_0.

    Returns
    -------
    beta : float — fitted coefficient
    se   : float — standard error
    n    : int   — number of valid windows used
    """
    err_0 = np.asarray(err_0, dtype=float)
    rho_0 = np.asarray(rho_0, dtype=float)
    rho_T = np.asarray(rho_T, dtype=float)

    y = np.log(rho_T / rho_0)
    x = err_0

    valid = np.isfinite(x) & np.isfinite(y) & (np.abs(x) > 1e-9)
    if valid.sum() < 30:
        return np.nan, np.nan, int(valid.sum())

    x, y  = x[valid], y[valid]
    beta  = float(np.dot(x, y) / np.dot(x, x))
    resid = y - beta * x
    sig2  = float(np.dot(resid, resid) / max(len(x) - 1, 1))
    se    = float(np.sqrt(sig2 / np.dot(x, x)))
    return beta, se, len(x)
```

### Step 2: Fit α⁺(T) and α⁻(T) given γ

Rearrange the shrinkage equation. Taking logs of the predicted APY equality and dropping the $-1$ exponential:

$$\log(1 + \text{realized}) = \big[\alpha \cdot f(err_0) + (1 - \alpha)\big] \cdot \gamma \cdot \rho_0^{yr}$$

Subtract $\gamma \cdot \rho_0^{yr}$ from both sides:

$$\log(1 + \text{realized}) - \gamma \cdot \rho_0^{yr} = \alpha \cdot \big(f(err_0) - 1\big) \cdot \gamma \cdot \rho_0^{yr}$$

This is a one-coefficient OLS-through-origin in $\alpha$, with $x = (f(err_0) - 1) \cdot \gamma \cdot \rho_0^{yr}$ and $y = \log(1 + \text{realized}) - \gamma \cdot \rho_0^{yr}$. Fit separately for $err_0 \geq 0$ and $err_0 < 0$ samples.

```python
def fit_alpha(err_0: np.ndarray,
              apy_0: np.ndarray,
              realized: np.ndarray,
              gamma: np.ndarray):
    """
    OLS-through-origin for the shrinkage model.

    gamma may be a scalar or a per-window array (e.g. from precomputed
    γ(T, err_0) = exp(beta(T) * err_0)).

    Returns
    -------
    alpha : float — fitted persistence factor
    se    : float — standard error
    n     : int   — number of valid windows used
    """
    err_0    = np.asarray(err_0,    dtype=float)
    apy_0    = np.asarray(apy_0,    dtype=float)
    realized = np.asarray(realized, dtype=float)
    gamma    = np.asarray(gamma,    dtype=float)

    rho_0_yr = np.log1p(apy_0)
    f_0      = np.where(err_0 >= 0,
                        (C - 1) * err_0 + 1,
                        (1 - 1/C) * err_0 + 1)

    x = (f_0 - 1) * gamma * rho_0_yr
    y = np.log1p(realized) - gamma * rho_0_yr

    valid = np.isfinite(x) & np.isfinite(y) & (np.abs(x) > 1e-9)
    if valid.sum() < 30:
        return np.nan, np.nan, int(valid.sum())

    x, y  = x[valid], y[valid]
    alpha = float(np.dot(x, y) / np.dot(x, x))
    resid = y - alpha * x
    sig2  = float(np.dot(resid, resid) / max(len(x) - 1, 1))
    se    = float(np.sqrt(sig2 / np.dot(x, x)))
    return alpha, se, len(x)
```

### Walk-forward refit

Both $\beta$ and $\alpha^\pm$ should be refitted on a rolling trailing window and held constant within each refit cycle. This keeps the model responsive to slow regime drift without overfitting any single regime. Refit cadence and window length should be chosen to balance responsiveness against parameter churn — verify on out-of-sample windows that more frequent refits yield measurable accuracy gains before adopting them.

**Before deployment**, verify: (1) $\beta(T)$ has the expected sign ($> 0$ — above-target err predicts $\rho$ drifting up); (2) $\alpha^+(T) < \alpha^-(T)$ at each tenor, reflecting faster above-target reversion; (3) all calibrated values are stable across non-overlapping subsamples.

---

## Risk Premium

The two-factor baseRate is the model's best point forecast of the realized RCR. The risk premium prices the empirical residual distribution — it does not require a separate dynamics model because the two-factor calibration already absorbs the systematic component of the residual, leaving an approximately mean-zero noise distribution to bootstrap.

### Residual definition

Per historical window:

$$\delta_i = \log(1 + \text{realized}_i) - \log(1 + \text{baseRate}_i)$$

This is the log-APY residual — symmetric around the model's prediction in expectation. Per-second deviation form for compatibility with the ρ-drift and OU-err premium pipelines:

$$\overline{\delta R}_i = \frac{\delta_i}{T_{year}}$$

### Calibration: Historical Bootstrap

```python
def compute_residual_apr(realized: float, baseRate: float) -> float:
    """
    Continuously-compounded APR-space residual for one historical window.
    Positive = realized exceeded prediction.
    """
    return math.log1p(realized) - math.log1p(baseRate)


# Per (x_bucket, rho_bucket, tenor) cell:
residual_windows = [
    compute_residual_apr(w["realized"], w["baseRate"]) for w in cell_windows
]

upper_premium_APR = max(0,  np.quantile(residual_windows, 0.95))
lower_premium_APR = max(0, -np.quantile(residual_windows, 0.05))
```

The `max(0, .)` gates ensure the upper premium is only charged when the $p_{95}$ tail genuinely exceeds the baseRate, and symmetrically for the lower.

### Bucketing

Identical structure to the ρ-drift estimator:

**Normalized distance to target** $x$:

$$x = \begin{cases} \dfrac{U_0 - U^*}{1 - U^*} & U_0 \geq U^* \\[8pt] \dfrac{U_0 - U^*}{U^*} & U_0 < U^* \end{cases}$$

```
< -0.50
-0.50 to -0.20
-0.20 to -0.05
-0.05 to  0.00
 0.00 to +0.05
+0.05 to +0.20
+0.20 to +0.50
> +0.50
```

**$\rho_0$-bucket**: as in the ρ-drift estimator — check $\text{corr}(U_0, \rho_0)$ and collapse to 2D if $> 0.8$.

**Tenor**: {7d, 14d} for v1.

**Empty-bucket clamping**: clamp to nearest populated cell, log warning.

### Fixed Rate Quotes

$$\text{fixed\_rate\_offer} = \exp\!\Big(\log(1 + \text{baseRate}) + \text{upper\_premium\_APR}\Big) - 1$$

$$\text{fixed\_rate\_bid} = \exp\!\Big(\log(1 + \text{baseRate}) - \text{lower\_premium\_APR}\Big) - 1$$

$$\text{bid\_ask\_spread} = \text{fixed\_rate\_offer} - \text{fixed\_rate\_bid}$$

Guarantees $\text{fixed\_rate\_offer} \geq \text{baseRate} \geq \text{fixed\_rate\_bid}$ in every regime.

---

## Inputs Required for Calibration

Per historical window, from the Morpho API hourly snapshots:

| Field | Used for |
|---|---|
| $U_0$ at inception | compute $x$, $err_0$, bucket assignment |
| $\rho_0$ at inception | compute $\rho_0$-bucket, $\rho_0^{yr}$, baseRate |
| $\rho_T$ at end of tenor | fit $\beta(T)$ for $\gamma$ |
| $\text{realized RCR}$ over tenor | fit $\alpha^\pm(T)$, compute residuals |

RCR target from RPC index ratio — not from the API `borrowRate` field.

---

## Why RMSE, not Mean Error, Is the Acceptance Metric

The two-factor calibration is fit by OLS, which minimizes RMSE. Mean error (ME) of the residuals is a separate diagnostic that on its own does not characterize quote quality:

**RMSE captures unrecoverable loss.** Across many trades, a non-zero ME is correctable with a one-line constant offset added to the baseRate at quote time. The variance component of MSE is not — every individual quote is mispriced by at least the residual standard deviation, and that error does not cancel across trades because each trade settles independently.

**ME is monitored, not optimized.** A persistent non-zero ME after a fresh refit indicates regime drift faster than the calibration window can track. Treat it as a refit-cadence signal, not as evidence the model is broken.

**Acceptance criteria**: walk-forward RMSE within an LP-acceptable band per tenor; ME bounded post-correction. Specific thresholds are set per market from holdout calibration data, not prescribed by the methodology.

---

## Known Limitations

**Through-origin γ has known directional bias under sustained non-zero-err regimes**: when the long-run mean of $err$ is non-zero, a secular drift in $\rho$ exists that the through-origin $\gamma$ does not absorb. A one-line ME correction at quote time recovers most of this bias without sacrificing OOS variance.

**$\alpha$ outside $[0, 1]$ at long tenors**: at long tenors $\alpha^- > 1$ and $\alpha^+ < 0$ commonly appear. This is **not** a misspecification artifact — it reflects regime continuation and reversion overshoot in the underlying utilization process, both of which the realized rate genuinely embeds. The deployable predictor ships these values raw; the structural output bound on predicted APY (the IRM's $[1/C, C]$ envelope around $\text{apyAtTarget}$) handles any extreme extrapolation. Long-tenor accuracy is still bounded by the conditional independence approximation between $\alpha$ and $\gamma$ — see the next limitation — so refining the joint $(\alpha, \gamma)$ specification is the right v2 direction, not constraining $\alpha$.

**Conditional independence of α and γ is an approximation**: the product structure assumes the curve-shape decay and anchor drift can be priced independently given $err_0$. They are jointly driven by the same utilization process, and the product approximation breaks worst when $err$ crosses zero during the tenor (regime-switching $f$). The bias grows with tenor.

**Calibration assumes stationary OLS coefficients**: rolling-window refit limits the damage but introduces a single-window-of-history dependence. Stress periods that fall outside the trailing window are not represented in the calibration. Augmenting the trailing window with stress-period subsamples under explicit weighting is a v2 refinement.

**Point estimate only — no native risk distribution**: unlike the Monte Carlo SDE estimator, the two-factor model produces a single number per quote. Risk premium relies entirely on historical bootstrap of residuals, which assumes future residuals are draws from the historical distribution. Multimodal regimes are not represented.

**$\rho_0$-bucket viability**: on markets with limited history, the 3D calibration table for the residual bootstrap may be too sparse. Check cell counts and collapse to 2D if needed.

**Clamping at $\rho_{\min}$ / $\rho_{\max}$**: the two-factor model treats $\gamma$ as unbounded; in regimes where $\rho_0$ approaches a bound, $\gamma \cdot \rho_0$ can imply a $\rho_T$ outside the protocol's clamp range. Flag windows where $\rho_0$ is within 10% of either bound and validate the residuals on those windows separately.

**Overlapping windows**: effective independent sample count per cell is approximately $\text{total\_hours} / \text{tenor\_hours}$. Report alongside raw window count when assessing calibration uncertainty.

**Jensen gap**: baseRate targets the mean of $\log(1 + \text{realized})$, which is not exactly the mean of $\text{realized}$. The gap is $\approx \tfrac{1}{2} \text{Var}(\log(1 + \text{realized}))$ — small in calm regimes, material during high-volatility above-target episodes. Reserved for v2.

**Short data history**: on newly launched markets, exclude the bootstrapping period from calibration as unrepresentative of steady-state dynamics.
