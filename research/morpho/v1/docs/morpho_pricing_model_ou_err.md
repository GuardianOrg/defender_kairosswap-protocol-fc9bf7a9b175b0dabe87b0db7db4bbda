# Morpho Blue cbBTC/USDC — Pricing Model (OU-err Estimator)

## Overview

This document describes the pricing model for fixed-rate interest rate swaps on Morpho Blue's cbBTC/USDC market using the **OU-err estimator**. The model produces three quotes per swap: `baseRate` (expected realized APY), `fixed_rate_offer` (LP receives fixed), and `fixed_rate_bid` (LP pays fixed). This document covers the `baseRate` estimator and `riskPremium`; utilization fee is documented separately.

The OU-err estimator extends the ρ-drift estimator by replacing the frozen-utilization assumption with an OU mean-reversion process for $err_t$. This addresses the dominant bias on markets where utilization mean-reverts fast relative to the tenor — where freezing $err_0$ overestimates the time-average curve multiplier $\bar{f}(err)$ and compounds the overquote by feeding an inflated $err_0$ into the $\rho$ drift projection.

The estimator uses two structural refinements. First, asymmetric mean-reversion rates $\kappa^+(T)$ and $\kappa^-(T)$ for above- and below-target inception, reflecting the IRM's structurally different restoring forces on each side of $U^*$. Second, tenor-matched calibration: rather than fitting a single decay rate to the full autocorrelation structure, $\kappa$ is chosen per tenor so that the projected $err$ path integral matches the empirically expected cumulative $err$ over $[0, T]$. This is the correct calibration target because the baseRate depends on the time-integral of the $err$ path, not on the value of $err$ at any single moment.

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

All three of $\lambda$, $\rho_{\min}$, $\rho_{\max}$ are immutable — no governance mechanism can change them. The contract uses `365 days = 31,536,000` seconds exactly.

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

At extremes: $r_t \in [\rho_t / C,\ C \cdot \rho_t]$ — a 16× band at any given $\rho_t$ level.

Above-target slope $(C-1 = 3)$ is **4× steeper** than below-target slope $(1 - 1/C = 0.75)$ — the IRM is designed to react aggressively when liquidity is tight.

$\rho_t$ has no fixed attractor. Its drift direction and speed are set by $err_t$: positive $err$ drives $\rho$ up geometrically, negative $err$ drives it down. The percentage change per unit time equals $\lambda \cdot err_t$.

---

## Motivation: Why Frozen err Fails on Fast Mean-Reverting Markets

The ρ-drift estimator freezes $err$ at inception for the entire tenor:

$$r_t^{\rho\text{-drift}} = f(err_0) \cdot \rho_0 \cdot e^{\lambda \cdot err_0 \cdot t}$$

This produces two compounding biases when utilization mean-reverts fast relative to the tenor:

**Bias 1 — $f(err)$ overestimate**: $f(err_0)$ is used as the curve multiplier for all $t \in [0, T]$. If $err_t$ decays toward zero during the tenor, the realized time-average $\bar{f}(err)$ is substantially lower than $f(err_0)$. The overestimate grows with both $err_0$ and the speed of mean reversion relative to the tenor length.

**Bias 2 — $\rho$ drift overestimate**: the $\rho$ projection is fed the constant $err_0$, so $\rho$ is projected to drift at speed $\lambda \cdot err_0$ throughout the tenor. But if $err_t$ is decaying, the actual $\rho$ drift is much slower — $\rho$ is effectively driven by the decayed $err$ path, not the frozen $err_0$. The ρ-drift correction amplifies rather than fixes the overquote in this regime.

The OU-err estimator addresses both biases simultaneously by replacing the frozen $err_0$ path with an exponentially decaying projection.

---

## BaseRate Estimator (OU-err)

### Why a single globally-fitted $\kappa$ is misspecified

The natural instinct is to fit one $\kappa$ to the full autocorrelation decay curve of $err_t$ — for example, by regressing $err_{t+1}$ on $err_t$ (AR(1)) or finding where the empirical ACF crosses a threshold. Both approaches produce a valid summary of the process, but neither produces the right $\kappa$ for pricing.

The reason is that $err_t$ is not a pure single-rate OU process. Utilization is driven by forces operating on multiple timescales simultaneously — short-horizon flows (hourly borrower and supplier activity) and longer-horizon regime drift (collateral price trends, macro shifts, supply-side cycles). Each component has its own mean-reversion rate. The total autocorrelation is a weighted average of these rates, and no single exponential fits the full curve correctly at all lags.

As a result, different estimators of $\kappa$ disagree structurally. AR(1) regression weights the one-step change heavily, picking up the fast component. ACF crossing at a fixed threshold picks up the lag at which the slow component dominates. Neither is wrong as a measurement — they describe different aspects of the same multi-scale process. But both produce a $\kappa$ that is miscalibrated for pricing, in opposite directions.

### The correct calibration target: the path integral

The baseRate formula depends on the **time-integral** of the $err$ path over the tenor, not on the value of $err$ at any single moment:

$$\bar{r}^{OU} = \frac{1}{T}\int_0^T f\!\left(err_t^{OU}\right) \cdot \rho_t^{OU}\, dt$$

Both the curve multiplier $f(err_t^{OU})$ and the $\rho$ projection $\rho_t^{OU} = \rho_0 \exp\!\left(\lambda \int_0^t err_s^{OU}\, ds\right)$ are functions of the cumulative $err$ path. The pricing formula is therefore an integral of an integral — it is the total area under the $err$ trajectory that determines the baseRate, not where $err$ ends up.

For any zero-mean stationary process, the expected path integral given inception is:

$$\mathbb{E}\!\left[\int_0^T err_t\, dt \;\middle|\; err_0\right] = err_0 \cdot \int_0^T \text{ACF}(t)\, dt$$

by linearity of expectation, since $\mathbb{E}[err_t \mid err_0] = err_0 \cdot \text{ACF}(t)$ for any stationary zero-mean process. This holds regardless of the process's internal structure — it is a model-free statement about the empirical ACF.

For a single-$\kappa$ OU projection, the corresponding path integral is:

$$\int_0^T err_0 \cdot e^{-\kappa t}\, dt = err_0 \cdot \frac{1 - e^{-\kappa T}}{\kappa}$$

For these to agree, the OU's decay factor must satisfy:

$$\frac{1 - e^{-\kappa T}}{\kappa} = \int_0^T \text{ACF}(t)\, dt$$

Within the class of single-exponential approximations to the ACF, the $\kappa$ that best satisfies this integral equation is the one that matches the empirical ACF at the tenor endpoint:

$$e^{-\kappa T} = \text{ACF}(T) \quad\Rightarrow\quad \kappa(T) = \frac{-\ln \text{ACF}(T)}{T}$$

This works because for a convex, decreasing ACF curve, the endpoint value $\text{ACF}(T)$ anchors the exponential at the right terminal level, which makes the integral $\frac{1-e^{-\kappa T}}{\kappa}$ approximately match $\int_0^T \text{ACF}(t)\, dt$. Matching at any other point — such as the one-step AR(1) coefficient or the ACF midpoint — would get the long-run integral systematically wrong.

The resulting $\kappa$ is **tenor-dependent by design**: longer tenors integrate a larger portion of the ACF curve, during which the slow components of $err$ continue to contribute. A longer tenor therefore requires a smaller $\kappa$ (slower effective decay) to match the larger integral. This is not a pathology — it reflects the genuine multi-scale structure of the process.

### Asymmetric rates

The IRM's restoring force on $err$ is structurally asymmetric. Above target ($err > 0$), the curve slope is $(C-1) = 3$ — rates rise aggressively, discouraging borrowing and attracting supply. Below target ($err < 0$), the slope is $(1-1/C) = 0.75$ — rates fall gently, producing a weaker restoring force. The theoretical prior is therefore $\kappa^+(T) > \kappa^-(T)$ — above-target mean reversion is faster at any given tenor.

The tenor-matched calibration is applied separately for each side:

$$\kappa(T) = \begin{cases} \kappa^+(T) = \dfrac{-\ln \text{ACF}^+(T)}{T} & err_0 \geq 0 \\[10pt] \kappa^-(T) = \dfrac{-\ln \text{ACF}^-(T)}{T} & err_0 < 0 \end{cases}$$

where $\text{ACF}^+(T)$ and $\text{ACF}^-(T)$ are the empirical autocorrelations at lag $T$ computed from above- and below-target windows separately.

### Projected path

The selected $\kappa(T)$ is fixed at inception and held constant for the entire tenor. The projected $err$ path:

$$err_t^{OU} = err_0 \cdot e^{-\kappa(T) \cdot t}$$

Under this path, $\rho$ evolves as:

$$\rho_t^{OU} = \rho_0 \cdot \exp\!\left(\lambda \cdot err_0 \cdot \frac{1 - e^{-\kappa(T) t}}{\kappa(T)}\right)$$

and the instantaneous projected rate is:

$$r_t^{OU} = f\!\left(err_0\, e^{-\kappa(T) t}\right) \cdot \rho_0 \cdot \exp\!\left(\lambda \cdot err_0 \cdot \frac{1 - e^{-\kappa(T) t}}{\kappa(T)}\right)$$

Both the curve multiplier and the $\rho$ projection are fed the same decaying $err$ path.

### Time-averaged projected rate

The baseRate is the time-average of $r_t^{OU}$ over tenor $T$. No closed form exists — numerical integration is required:

$$\bar{r}^{OU} = \frac{1}{T}\int_0^T f\!\left(err_0\, e^{-\kappa t}\right) \cdot \rho_0 \cdot \exp\!\left(\lambda \cdot err_0 \cdot \frac{1 - e^{-\kappa t}}{\kappa}\right) dt$$

### Asymptotic properties

As $\kappa(T) \to 0$ (no mean reversion at this tenor): $err_t^{OU} \to err_0$ for all $t$, and $\bar{r}^{OU}$ recovers the ρ-drift baseRate exactly. This is the relevant limit when the empirical ACF$(T)$ is close to 1 — the process retains nearly all of its inception level through the full tenor.

As $\kappa(T) \to \infty$ (complete reversion within the tenor): $err_t^{OU} \to 0$ for all $t > 0$, $f(err_t^{OU}) \to 1$, and $\rho_t^{OU} \to \rho_0$. The baseRate collapses to $e^{\rho_0 \cdot T_{year}} - 1$ — the rate at target with no curve amplification. This occurs when ACF$(T) \approx 0$.

With asymmetric and tenor-dependent $\kappa$, the above-target and below-target regimes interpolate independently. Longer tenors produce smaller $\kappa(T)$ values — slower effective decay — because longer integration windows give more weight to the slow component of the ACF. This is structurally correct: a longer swap is more exposed to persistent regime-level drift that does not mean-revert within the tenor.

### Edge cases

**$err_0 = 0$**: $\kappa(T)$ selection is undefined — use $\kappa^+(T)$ by convention. Either way, $err_t^{OU} = 0$ for all $t$, $f = 1$, $\rho_t^{OU} = \rho_0$. baseRate $= e^{\rho_0 \cdot T_{year}} - 1$.

**ACF$(T) \leq 0$**: $\kappa(T)$ is undefined (log of non-positive number). Treat as full reversion — set $\kappa(T) = \infty$ and use the $\kappa \to \infty$ limit: baseRate $= e^{\rho_0 \cdot T_{year}} - 1$.

**$\kappa(T) \cdot T \ll 1$** (ACF$(T)$ close to 1, nearly no reversion): use first-order Taylor expansion $e^{-\kappa t} \approx 1 - \kappa t$ to avoid numerical precision loss.

---

## Inputs at Inception

| Input | Source | Description |
|---|---|---|
| $U_0$ | Morpho API / `market()` | Utilization at inception |
| $\rho_0$ | Morpho API / `rateAtTarget[id]` | rateAtTarget at inception (WAD, per-second) |
| $T$ | Swap parameters | Tenor in seconds |
| $\kappa^+(T)$ | Calibrated from above-target windows | Tenor-matched rate for $err_0 \geq 0$ |
| $\kappa^-(T)$ | Calibrated from below-target windows | Tenor-matched rate for $err_0 < 0$ |
| $\lambda, C, U^*$ | `ConstantsLib` (hardcoded) | IRM constants — immutable, no fetch needed |

$err_0$ and $f(err_0)$ are derived from $U_0$ — not fetched separately. For each tenor, two numbers ($\kappa^+(T)$ and $\kappa^-(T)$) are calibrated once and frozen. For v1 with tenors \{7d, 14d\}, this yields four calibrated constants total.

---

## Implementation

```python
import math
import numpy as np

SECONDS_PER_YEAR   = 365 * 24 * 3600
C                  = 4.0
WAD                = 1e18
TARGET_UTIL        = 0.90
ADJUSTMENT_SPEED   = 50  / SECONDS_PER_YEAR
MIN_RATE_AT_TARGET = 0.001 / SECONDS_PER_YEAR
MAX_RATE_AT_TARGET = 2.0   / SECONDS_PER_YEAR

def alpha(err):
    return (C - 1) if err >= 0 else (1 - 1/C)

def f(err):
    return alpha(err) * err + 1

def compute_baseRate(U_0: float,
                     rho_0_ray: int,
                     T_seconds: int,
                     kappa_plus: float,
                     kappa_minus: float,
                     dt: int = 3600) -> float:
    """
    Compute OU-err baseRate for Morpho Blue cbBTC/USDC.

    Parameters
    ----------
    U_0         : utilization at inception, e.g. 0.85 for 85%
    rho_0_ray   : rateAtTarget at inception in WAD (per-second)
    T_seconds   : tenor in seconds, e.g. 7*86400 for 7 days
    kappa_plus  : tenor-matched mean-reversion rate for above-target inception
                  = -ln(ACF_plus(T)) / T, calibrated from above-target windows
    kappa_minus : tenor-matched mean-reversion rate for below-target inception
                  = -ln(ACF_minus(T)) / T, calibrated from below-target windows
    dt          : integration step in seconds (default 3600 = hourly)

    Returns
    -------
    baseRate    : expected realized APY as a decimal, e.g. 0.08 for 8%
    """
    rho_0 = rho_0_ray / WAD

    err_norm = (1 - TARGET_UTIL) if U_0 > TARGET_UTIL else TARGET_UTIL
    err_0    = (U_0 - TARGET_UTIL) / err_norm

    # select tenor-matched kappa based on sign of err_0 at inception
    kappa = kappa_plus if err_0 >= 0 else kappa_minus

    steps = T_seconds // dt
    total = 0.0

    for i in range(steps):
        t = i * dt

        # projected err decays toward zero
        err_t_ou = err_0 * math.exp(-kappa * t)

        # projected rho fed the decayed err path
        # integral of err_s^OU from 0 to t = err_0 * (1 - exp(-kappa*t)) / kappa
        if kappa < 1e-12:
            cum_err = err_0 * t          # kappa → 0: frozen err
        else:
            cum_err = err_0 * (1 - math.exp(-kappa * t)) / kappa

        rho_t_ou = rho_0 * math.exp(ADJUSTMENT_SPEED * cum_err)
        rho_t_ou = max(MIN_RATE_AT_TARGET, min(MAX_RATE_AT_TARGET, rho_t_ou))

        total += f(err_t_ou) * rho_t_ou

    r_bar_ou = total / steps  # per-second time-average

    # convert to APY
    base_rate = math.exp(r_bar_ou * SECONDS_PER_YEAR) - 1
    return base_rate
```

### Calibrating $\kappa^+$ and $\kappa^-$

### Calibrating $\kappa^+(T)$ and $\kappa^-(T)$

**Why endpoint-matching works**

The calibration target is not the full decay shape of $err_t$ — it is the expected path integral $\mathbb{E}[\int_0^T err_t\, dt \mid err_0]$. For any zero-mean stationary process this equals $err_0 \cdot \int_0^T \text{ACF}(t)\, dt$ by linearity of expectation. The OU projection produces $err_0 \cdot \frac{1 - e^{-\kappa T}}{\kappa}$ for the same integral. Within the class of single-exponential approximations, the $\kappa$ that best matches the empirical integral is the one that satisfies:

$$e^{-\kappa T} = \text{ACF}(T) \quad\Rightarrow\quad \kappa(T) = \frac{-\ln \text{ACF}(T)}{T}$$

For a convex, decreasing ACF curve, matching the endpoint anchors the exponential at the right terminal value and makes the resulting integral approximately correct across the full $[0, T]$ range. Any other anchor — the one-step AR(1) coefficient or the lag where ACF crosses an arbitrary threshold — matches the ACF at a timescale irrelevant to the tenor and produces a systematically wrong path integral.

This calibration is applied separately for above- and below-target inception windows, and separately for each tenor.

```python
def calibrate_kappa_at_tenor(df_hourly, tenor_seconds, above_target=True):
    """
    Tenor-matched kappa: choose kappa so that e^(-kappa*T) = ACF(T).
    Computed separately for above- and below-target inception windows.

    Parameters
    ----------
    df_hourly     : DataFrame with 'utilization' column, hourly frequency
    tenor_seconds : int — tenor in seconds, e.g. 7*86400
    above_target  : bool — if True, use windows where err_0 >= 0;
                           if False, use windows where err_0 < 0

    Returns
    -------
    kappa : float — tenor-matched mean-reversion rate (per-second)
    """
    def err_from_util(U):
        norm = (1 - TARGET_UTIL) if U > TARGET_UTIL else TARGET_UTIL
        return (U - TARGET_UTIL) / norm

    err = df_hourly["utilization"].apply(err_from_util).values
    lag_steps = tenor_seconds // 3600  # hourly data

    # select inception rows by sign of err_0
    if above_target:
        mask = err[:len(err) - lag_steps] >= 0
    else:
        mask = err[:len(err) - lag_steps] < 0

    err_0 = err[:len(err) - lag_steps][mask]
    err_T = err[lag_steps:][mask]

    # ACF at tenor lag: corr(err_0, err_T) over sign-selected windows
    acf_T = np.corrcoef(err_0, err_T)[0, 1]

    if acf_T <= 0:
        return np.inf   # full reversion within tenor — use kappa → ∞ limit

    kappa = -np.log(acf_T) / tenor_seconds
    return kappa


# Calibrate all four constants for v1 tenors
TENOR_7D  = 7  * 86400
TENOR_14D = 14 * 86400

kappa_plus_7d   = calibrate_kappa_at_tenor(df_hourly, TENOR_7D,  above_target=True)
kappa_minus_7d  = calibrate_kappa_at_tenor(df_hourly, TENOR_7D,  above_target=False)
kappa_plus_14d  = calibrate_kappa_at_tenor(df_hourly, TENOR_14D, above_target=True)
kappa_minus_14d = calibrate_kappa_at_tenor(df_hourly, TENOR_14D, above_target=False)
```

At pricing time, select the appropriate $\kappa$ based on tenor and sign of $err_0$:

```python
KAPPA_TABLE = {
    (7,  "plus"):  kappa_plus_7d,
    (7,  "minus"): kappa_minus_7d,
    (14, "plus"):  kappa_plus_14d,
    (14, "minus"): kappa_minus_14d,
}

def get_kappa(tenor_days, err_0):
    side = "plus" if err_0 >= 0 else "minus"
    return KAPPA_TABLE[(tenor_days, side)]
```

**Before using the fitted values**, verify: that $\kappa^+(T) > \kappa^-(T)$ as the structural asymmetry predicts, and that both are stable across regime subsamples. If $\kappa^+(T)$ and $\kappa^-(T)$ are statistically indistinguishable for a given tenor, collapse to a single $\kappa(T)$ and treat asymmetry as a v2 refinement.

---

## Risk Premium

The risk premium prices the distribution of realized deviations from the OU-err baseRate projection. The structure is identical to the ρ-drift estimator — historical bootstrap, quantile conditioning, $p_{05}$/$p_{95}$ gates — but the projection baseline changes.

### Deviation Decomposition

The per-second deviation of the realized rate from the OU-err projection at time $t$:

$$\delta r_t = r_t - r_t^{OU} = f(err_t)\cdot\rho_t - f(err_t^{OU})\cdot\rho_t^{OU}$$

Adding and subtracting $f(err_t)\cdot\rho_t^{OU}$:

$$\delta r_t = \underbrace{f(err_t)\cdot\left(\rho_t - \rho_t^{OU}\right)}_{\text{Term A: }\rho\text{ path surprise}} + \underbrace{\left(f(err_t) - f(err_t^{OU})\right)\cdot\rho_t^{OU}}_{\text{Term B: utilization surprise}}$$

**Term A** is the gap between realized $\rho_t$ and the OU-err projected $\rho_t^{OU}$, amplified by the realized curve multiplier. It is nonzero when the actual cumulative error integral diverges from the OU-projected path $\int_0^t err_0 e^{-\kappa s}\, ds$.

**Term B** captures the rate impact of realized $err_t$ deviating from the projected $err_t^{OU} = err_0 e^{-\kappa t}$. Using the general slope operator $\alpha(err) = C-1$ if $err \geq 0$, else $1 - 1/C$:

$$\text{Term B} = \left[\alpha(err_t)\cdot err_t - \alpha(err_t^{OU})\cdot err_t^{OU}\right]\cdot\rho_t^{OU}$$

Note that unlike the ρ-drift decomposition, Term B here compares $err_t$ against the **time-varying** projected $err_t^{OU}$, not the fixed $err_0$. The premium captures residual surprises after the OU decay is already accounted for — so the distribution of $\overline{\delta R}$ should be tighter than under the ρ-drift estimator if the OU model is well-specified.

The time-averaged total deviation:

$$\overline{\delta R} = \frac{1}{T}\int_0^T \delta r_t\, dt = \overline{\text{Term A}} + \overline{\text{Term B}}$$

### Calibration: Historical Bootstrap

```python
def compute_delta_R_ou(hourly_util, hourly_rho, rho_0, err_0,
                       kappa_plus, kappa_minus,
                       TARGET_UTIL=0.90, C=4.0):
    """
    Compute time-averaged deviation δR̄ for one historical window
    under the OU-err projection with asymmetric mean-reversion rates.

    Parameters
    ----------
    hourly_util : list of float  — realized utilization per hour
    hourly_rho  : list of float  — realized rateAtTarget per hour (per-second)
    rho_0       : float          — rateAtTarget at inception (per-second)
    err_0       : float          — normalized utilization error at inception
    kappa_plus  : float          — mean-reversion rate for err_0 >= 0 (per-second)
    kappa_minus : float          — mean-reversion rate for err_0 <  0 (per-second)

    Returns
    -------
    delta_R_bar : float          — time-averaged deviation (per-second units)
    term_a_bar  : float          — Term A contribution (diagnostics)
    term_b_bar  : float          — Term B contribution (diagnostics)
    """
    dt = 3600

    # select kappa at inception — fixed for the entire window
    kappa = kappa_plus if err_0 >= 0 else kappa_minus

    term_a_list = []
    term_b_list = []

    for t_idx, (U_t, rho_t) in enumerate(zip(hourly_util, hourly_rho)):
        t = t_idx * dt

        # realized err_t
        err_norm = (1 - TARGET_UTIL) if U_t > TARGET_UTIL else TARGET_UTIL
        err_t = (U_t - TARGET_UTIL) / err_norm

        # OU-err projected err and rho at time t
        err_t_ou = err_0 * math.exp(-kappa * t)
        cum_err_ou = err_0 * (1 - math.exp(-kappa * t)) / kappa \
                     if kappa >= 1e-12 else err_0 * t
        rho_t_ou = rho_0 * math.exp(ADJUSTMENT_SPEED * cum_err_ou)
        rho_t_ou = max(MIN_RATE_AT_TARGET, min(MAX_RATE_AT_TARGET, rho_t_ou))

        # Term A: rho path surprise against OU projection
        term_a = f(err_t) * (rho_t - rho_t_ou)

        # Term B: utilization surprise against OU projected err (four-case general form)
        delta_f = alpha(err_t) * err_t - alpha(err_t_ou) * err_t_ou
        term_b  = delta_f * rho_t_ou

        term_a_list.append(term_a)
        term_b_list.append(term_b)

    N = len(hourly_util)
    term_a_bar  = sum(term_a_list) / N
    term_b_bar  = sum(term_b_list) / N
    delta_R_bar = term_a_bar + term_b_bar

    return delta_R_bar, term_a_bar, term_b_bar
```

Collect $\overline{\delta R}$ across all windows within each bucket cell:

```python
# Per (x_bucket, rho_bucket, tenor) cell:
delta_r_windows = [
    compute_delta_R_ou(..., kappa_plus=kappa_plus, kappa_minus=kappa_minus)[0]
    for window in cell_windows
]

upper_premium_APR = max(0,  np.quantile(delta_r_windows, 0.95))
lower_premium_APR = max(0, -np.quantile(delta_r_windows, 0.05))
```

### Bucketing

Identical structure to the ρ-drift estimator:

**Normalized distance to target** $x$ (governance-invariant):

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

**$\rho_0$-bucket**: same empirical decision as ρ-drift estimator — check $\text{corr}(U_0, \rho_0)$ and collapse to 2D if $> 0.8$.

**Tenor**: {7d, 14d} for v1.

**Empty-bucket clamping**: clamp to nearest populated cell, log warning.

### Fixed Rate Quotes

$$\text{fixed\_rate\_offer} = e^{\,\bar{r}^{OU}\cdot T_{year} + \text{upper\_premium\_APR}} - 1$$

$$\text{fixed\_rate\_bid}   = e^{\,\bar{r}^{OU}\cdot T_{year} - \text{lower\_premium\_APR}} - 1$$

$$\text{bid\_ask\_spread} = \text{fixed\_rate\_offer} - \text{fixed\_rate\_bid}$$

where $\bar{r}^{OU}\cdot T_{year}$ is the continuous APR form of the OU-err baseRate. Guarantees $\text{fixed\_rate\_offer} \geq \text{baseRate} \geq \text{fixed\_rate\_bid}$ in every regime.

### Inputs Required for Calibration

Per historical window, from the Morpho API hourly snapshots:

| Field | Used for |
|---|---|
| $U_0$ at inception | compute $x$, $err_0$, bucket assignment |
| $\rho_0$ at inception | compute $\rho_0$-bucket, OU-err projection |
| $[U_t]_{t=1}^T$ during tenor | compute realized $err_t$, Term B |
| $[\rho_t]_{t=1}^T$ during tenor | compute realized $\rho_t$, Term A |

RCR target from RPC index ratio — not from the API `borrowRate` field.

---

## Known Limitations

**Tenor-matched $\kappa$ captures first moment only**: The calibration target $e^{-\kappa T} = \text{ACF}(T)$ ensures the projected $err$ path integral matches the empirically expected cumulative $err$ over $[0, T]$. It does not match the variance of that integral, which governs the width of the risk premium bid-ask spread. The risk premium calibration handles variance correctly via the empirical $\overline{\delta R}$ bootstrap, so this is not a gap in the overall model — but the baseRate point estimate alone does not capture the full distributional uncertainty.

**$\kappa(T)$ is not monotone by assumption**: Longer tenors integrate more of the ACF curve and typically produce smaller $\kappa(T)$ values, but this depends on the empirical ACF shape, which is market-specific. Do not assume $\kappa$ decreases monotonically with tenor without verifying on your data.

**$\kappa(T)$ averages across regimes**: The tenor-matched ACF is computed over all historical windows of a given sign. If the ACF differs materially in stress vs calm regimes — for example, slower mean reversion during liquidation cascades — the calibrated $\kappa(T)$ will be misspecified in stress periods. Validate by computing $\kappa(T)$ on stress and calm subsamples separately.

**Asymmetry may not be statistically significant**: The theoretical prior for $\kappa^+(T) > \kappa^-(T)$ is strong, but with limited data history the difference may not be resolvable. If the two fitted values are within each other's confidence intervals for a given tenor, collapse to a single $\kappa(T)$ and treat asymmetry as a v2 refinement.

**Exponential decay is a single-component approximation**: The true ACF of $err_t$ reflects multi-scale dynamics — fast components from hourly flows and slow components from regime drift. The tenor-matched $\kappa$ is the best single-exponential approximation for the path integral at horizon $T$, not a correct description of the process. This approximation is accurate for the baseRate first moment but does not model the multi-scale structure directly.

**$\rho_0$ dimension viability**: same constraint as ρ-drift estimator — with limited data history, the 3D calibration table may be too sparse. Check cell counts empirically and collapse to 2D if needed.

**Clamping at $\rho_{\min}$ / $\rho_{\max}$**: the OU-err $\rho$ projection ignores clamping bounds. Flag windows where $\rho_0$ is within 10% of either bound.

**Overlapping windows**: effective independent sample count per cell is approximately $\text{total\_hours} / \text{tenor\_hours}$. Report alongside raw window count.

**Jensen gap**: baseRate targets time-average of instantaneous rates, not the true compounded RCR. Gap $\approx \frac{1}{2}\text{Var}(\bar{r})\cdot T$ — reserved for v2.

**Short data history**: cbBTC/USDC launched August 2024. Exclude the bootstrapping period (first 4–8 weeks) from calibration.
