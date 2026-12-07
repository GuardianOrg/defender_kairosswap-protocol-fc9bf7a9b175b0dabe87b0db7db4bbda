# Morpho Blue cbBTC/USDC — Pricing Model

## Overview

This document describes the pricing model for fixed-rate interest rate swaps on Morpho Blue's cbBTC/USDC market. The model produces three quotes per swap: `baseRate` (expected realized APY), `fixed_rate_offer` (LP receives fixed), and `fixed_rate_bid` (LP pays fixed). This document covers the `baseRate` estimator and `riskPremium`; utilization fee is documented separately.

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

In code:

```python
SECONDS_PER_YEAR   = 365 * 24 * 3600        # 31_536_000 — matches contract exactly
CURVE_STEEPNESS    = 4.0
TARGET_UTIL        = 0.90
ADJUSTMENT_SPEED   = 50  / SECONDS_PER_YEAR  # ≈ 1.585e-6 per second
MIN_RATE_AT_TARGET = 0.001 / SECONDS_PER_YEAR
MAX_RATE_AT_TARGET = 2.0   / SECONDS_PER_YEAR
```

**Practical implication of $\lambda = 50$/year**: at sustained moderate above-target utilization ($err \approx +0.5$, $U \approx 95\%$), $\rho$ approximately doubles over 7 days and nearly triples over 14 days. At maximum error ($err = +1$, $U = 100\%$), $\rho$ hits $\rho_{\max}$ within days. This makes $\rho$ drift the dominant risk in short-tenor swaps.

### Key properties

At $err_t = 0$ (utilization exactly at target): $f(err_t) = 1$, so $r_t = \rho_t$ exactly.

At extremes: $r_t \in [\rho_t / C,\ C \cdot \rho_t]$ — a 16× band at any given $\rho_t$ level.

Above-target slope $(C-1 = 3)$ is **4× steeper** than below-target slope $(1 - 1/C = 0.75)$ — the IRM is designed to react aggressively when liquidity is tight.

$\rho_t$ has no fixed attractor. Its drift direction and speed are set by $err_t$: positive $err$ drives $\rho$ up geometrically, negative $err$ drives it down. The percentage change per unit time equals $\lambda \cdot err_t$.

---

## Why a Simple Snapshot Fails

The naive estimator — plugging inception utilization into the IRM and reading off a rate — is:

$$\text{baseRate}^{\text{naive}} = e^{f(err_0)\cdot\rho_0\cdot T_{year}} - 1$$

This is biased whenever $\rho_0$ is trending. If utilization has been above target for several days, $\rho_0$ is already drifting upward and will continue to drift throughout the tenor. The naive estimator treats $\rho_0$ as a static constant and systematically understates the realized rate in those periods.

The bias is asymmetric: it is worst precisely when the market is most stressed (sustained above-target utilization), which is when accurate pricing matters most.

---

## BaseRate Estimator (ρ-Drift)

### Projection assumption

Assume utilization stays frozen at its inception level $err_0$ for the entire tenor. Under this assumption, $\rho$ evolves deterministically:

$$\rho_t^{\rho\text{-drift}} = \rho_0 \cdot e^{\lambda \cdot err_0 \cdot t}$$

and the instantaneous rate follows:

$$r_t^{\rho\text{-drift}} = f(err_0) \cdot \rho_0 \cdot e^{\lambda \cdot err_0 \cdot t}$$

### Time-averaged projected rate

The RCR is approximately the time-average of instantaneous rates over the tenor. Taking the time-average of $r_t^{\rho\text{-drift}}$:

$$\bar{r}^{\rho\text{-drift}} = \frac{1}{T}\int_0^T f(err_0)\cdot\rho_0\cdot e^{\lambda\cdot err_0\cdot t}\,dt = f(err_0)\cdot\rho_0\cdot\frac{e^{\lambda\cdot err_0\cdot T}-1}{\lambda\cdot err_0\cdot T}$$

The correction factor $\frac{e^{\lambda\cdot err_0\cdot T}-1}{\lambda\cdot err_0\cdot T}$ is the time-average of the exponential drift:

- $> 1$ when $err_0 > 0$ (utilization above target, $\rho$ drifting up) — increases baseRate vs naive
- $< 1$ when $err_0 < 0$ (utilization below target, $\rho$ drifting down) — decreases baseRate vs naive
- $= 1$ when $err_0 = 0$ (utilization at target, $\rho$ stationary) — recovers naive estimator

### Final baseRate formula

$$\boxed{\text{baseRate} = e^{\,f(err_0)\cdot\rho_0\cdot\dfrac{e^{\lambda\cdot err_0\cdot T}-1}{\lambda\cdot err_0\cdot T}\cdot T_{year}} - 1}$$

where $T_{year} = 31{,}536{,}000$ seconds.

### Edge case: $err_0 = 0$

When utilization is exactly at target, $\lambda \cdot err_0 \cdot T = 0$ and the correction term is $0/0$. By L'Hôpital's rule:

$$\lim_{err_0 \to 0}\frac{e^{\lambda\cdot err_0\cdot T}-1}{\lambda\cdot err_0\cdot T} = 1$$

Apply the threshold $|x| < 10^{-10}$ in code and set correction $= 1$.

---

## Inputs at Inception

All inputs are read directly from on-chain state or the Morpho API at swap inception $\tau_0$. No calibration required for the baseRate itself.

| Input | Source | Description |
|---|---|---|
| $U_0$ | Morpho API / `market()` | Utilization at inception |
| $\rho_0$ | Morpho API / `rateAtTarget[id]` | rateAtTarget at inception (WAD, per-second) |
| $T$ | Swap parameters | Tenor in seconds |
| $\lambda, C, U^*$ | `ConstantsLib` (hardcoded) | IRM constants — immutable, no fetch needed |

$err_0$ and $f(err_0)$ are derived from $U_0$ — not fetched separately.

---

## Implementation

```python
import math

SECONDS_PER_YEAR   = 365 * 24 * 3600        # 31_536_000 — matches contract exactly
C                  = 4.0
WAD                = 1e18
TARGET_UTIL        = 0.90
ADJUSTMENT_SPEED   = 50  / SECONDS_PER_YEAR  # ≈ 1.585e-6 per second
MIN_RATE_AT_TARGET = 0.001 / SECONDS_PER_YEAR
MAX_RATE_AT_TARGET = 2.0   / SECONDS_PER_YEAR

def compute_baseRate(U_0: float,
                     rho_0_ray: int,
                     T_seconds: int) -> float:
    """
    Compute ρ-drift baseRate for Morpho Blue cbBTC/USDC.

    Parameters
    ----------
    U_0         : utilization at inception, e.g. 0.85 for 85%
    rho_0_ray   : rateAtTarget at inception in WAD (per-second)
    T_seconds   : tenor in seconds, e.g. 7*86400 for 7 days

    Returns
    -------
    baseRate    : expected realized APY as a decimal, e.g. 0.08 for 8%
    """
    # Convert rho from WAD to per-second float
    rho_0 = rho_0_ray / WAD

    # Normalized utilization error
    err_norm = (1 - TARGET_UTIL) if U_0 > TARGET_UTIL else TARGET_UTIL
    err_0    = (U_0 - TARGET_UTIL) / err_norm

    # Curve multiplier at inception
    if err_0 >= 0:
        f_err_0 = (C - 1) * err_0 + 1
    else:
        f_err_0 = (1 - 1/C) * err_0 + 1

    # rho drift correction: time-average of exp(ADJUSTMENT_SPEED * err_0 * t) over [0, T]
    x = ADJUSTMENT_SPEED * err_0 * T_seconds
    if abs(x) < 1e-10:
        drift_correction = 1.0          # L'Hopital: err_0 ≈ 0
    else:
        drift_correction = (math.exp(x) - 1) / x

    # Projected time-average per-second rate
    r0_rho_drift_per_sec = f_err_0 * rho_0 * drift_correction

    # Convert to annualized continuous APR, then to APY
    r0_rho_drift_apr = r0_rho_drift_per_sec * SECONDS_PER_YEAR
    base_rate        = math.exp(r0_rho_drift_apr) - 1

    return base_rate
```

---

## Risk Premium

The baseRate is the model's best point forecast of the realized RCR under the frozen-utilization assumption. In practice, utilization is stochastic — it deviates from $err_0$ during the tenor, causing $\rho_t$ to drift differently from the Option B projection and the curve multiplier to shift. The risk premium prices this residual uncertainty, widening the quote into a bid/ask band around the baseRate.

---

### Deviation Decomposition

Define the per-second deviation of the realized rate from the Option B projection at time $t$:

$$\delta r_t = r_t - r_t^{\rho\text{-drift}} = f(err_t)\cdot\rho_t - f(err_0)\cdot\rho_0\cdot e^{\lambda\cdot err_0\cdot t}$$

Adding and subtracting $f(err_t)\cdot\rho_0\, e^{\lambda\cdot err_0\cdot t}$:

$$\delta r_t = \underbrace{f(err_t)\cdot\left(\rho_t - \rho_0\, e^{\lambda\cdot err_0\cdot t}\right)}_{\text{Term A: }\rho\text{ path surprise}} + \underbrace{\left(f(err_t) - f(err_0)\right)\cdot\rho_0\, e^{\lambda\cdot err_0\cdot t}}_{\text{Term B: utilization surprise}}$$

**Term A** captures the gap between realized $\rho_t$ and the ρ-drift projection $\rho_t^{\rho\text{-drift}} = \rho_0 e^{\lambda err_0 t}$, amplified by the current curve multiplier. It is zero by construction if utilization stays frozen at $err_0$. It is nonzero whenever the actual cumulative error integral $\int_0^t err_s\, ds$ diverges from the frozen path $err_0 \cdot t$.

Expanding:

$$\text{Term A} = f(err_t)\cdot\rho_0\, e^{\lambda err_0 t}\left(e^{\lambda\int_0^t(err_s - err_0)\,ds} - 1\right)$$

**Term B** captures the rate impact of the curve multiplier shifting away from $f(err_0)$, scaled by the Option B projected $\rho$ level at time $t$. Using the general slope operator:

$$\alpha(err) = \begin{cases} C - 1 & err \geq 0 \\ 1 - 1/C & err < 0 \end{cases}$$

the four-regime general form is:

$$\text{Term B} = \left[\alpha(err_t)\cdot err_t - \alpha(err_0)\cdot err_0\right]\cdot\rho_0\, e^{\lambda\cdot err_0\cdot t}$$

This handles all combinations of $err_t$ and $err_0$ crossing zero (below target at inception drifting above, or vice versa) without approximation.

The time-averaged total deviation over tenor $T$:

$$\overline{\delta R} = \frac{1}{T}\int_0^T \delta r_t\, dt = \overline{\text{Term A}} + \overline{\text{Term B}}$$

---

### Why Terms A and B are Correlated

Unlike Aave's below/above-kink components which are largely independent, Terms A and B in Morpho are positively correlated by construction. When utilization spikes above target:

- Term B increases immediately via $\alpha(err_t)\cdot err_t$ growing large
- $\rho_t$ is simultaneously being pushed upward, inflating Term A via $f(err_t)\cdot(\rho_t - \rho_t^B)$
- $f(err_t)$ is large (above-target slope = $C-1 = 3$) exactly when $\rho_t$ is elevated

This compounding means the upper tail of $\overline{\delta R}$ is **fatter than a naive sum of independent quantiles** would suggest. The premium formula must use the total $\overline{\delta R}$ distribution, not decomposed quantiles summed separately.

---

### Asymmetry of the Tails

The upper tail of $\overline{\delta R}$ is structurally larger than the lower tail for any symmetric utilization distribution. Three sources of asymmetry:

**Curve slope asymmetry**: above-target slope $(C-1=3)$ is 4× the below-target slope $(1-1/C=0.75)$. A utilization spike above target contributes 4× more to Term B than an equal-magnitude drop below.

**$\rho$ compounding asymmetry**: $\rho_t$ grows geometrically during above-target periods and is amplified by $f(err_t)$ being large at the same time. The upward compounding has no symmetric downward counterpart because $\rho_{\min}$ creates a floor.

**Cross-kink amplification** (Case 3): when $err_0 < 0$ (inception below target) and utilization crosses above target during the tenor, Term B contribution is $(C-1)\cdot err_t - (1-1/C)\cdot err_0$. Since $err_0 < 0$, the second term adds rather than offsets — crossing the target from below produces a larger deviation than the same-magnitude move entirely above target.

---

### Calibration: Historical Bootstrap

For each historical window of length $T$ starting at inception index $i$:

```python
import math
import numpy as np

def compute_delta_R(hourly_util, rho_0, err_0,
                    TARGET_UTIL=0.90, C=4.0,
                    MIN_RAT=MIN_RATE_AT_TARGET,
                    MAX_RAT=MAX_RATE_AT_TARGET):
    """
    Compute time-averaged deviation δR̄ for one historical window.

    Parameters
    ----------
    hourly_util : list of float  — realized utilization per hour during tenor
    rho_0       : float          — rateAtTarget at inception (per-second, float)
    err_0       : float          — normalized utilization error at inception

    Returns
    -------
    delta_R_bar : float          — time-averaged deviation (per-second units)
    term_a_bar  : float          — Term A contribution (diagnostics)
    term_b_bar  : float          — Term B contribution (diagnostics)
    """
    dt = 3600  # hourly steps in seconds

    def alpha(err):
        return (C - 1) if err >= 0 else (1 - 1/C)

    def f(err):
        return alpha(err) * err + 1

    cumulative_err_integral = 0.0
    term_a_list = []
    term_b_list = []

    for t_idx, U_t in enumerate(hourly_util):
        t = t_idx * dt

        # realized err_t
        err_norm = (1 - TARGET_UTIL) if U_t > TARGET_UTIL else TARGET_UTIL
        err_t = (U_t - TARGET_UTIL) / err_norm

        # realized rho_t
        cumulative_err_integral += err_t * dt
        rho_t = rho_0 * math.exp(ADJUSTMENT_SPEED * cumulative_err_integral)
        rho_t = max(MIN_RAT, min(MAX_RAT, rho_t))

        # ρ-drift projected rho at time t
        rho_t_proj = rho_0 * math.exp(ADJUSTMENT_SPEED * err_0 * t)
        rho_t_proj = max(MIN_RAT, min(MAX_RAT, rho_t_proj))

        # Term A: rho path surprise
        term_a = f(err_t) * (rho_t - rho_t_proj)

        # Term B: utilization surprise (general four-case form)
        delta_f = alpha(err_t) * err_t - alpha(err_0) * err_0
        term_b  = delta_f * rho_t_proj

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
delta_r_windows = [compute_delta_R(...)[0] for window in cell_windows]

upper_premium_APR = max(0,  np.quantile(delta_r_windows, 0.95))
lower_premium_APR = max(0, -np.quantile(delta_r_windows, 0.05))
```

The `max(0, .)` gates ensure the upper premium is only charged when the $p_{95}$ tail genuinely exceeds the baseRate, and symmetrically for the lower. They do not route Term A and Term B separately — the total $\overline{\delta R}$ distribution is used because the two terms are correlated and their joint tail is what matters.

---

### Bucketing

The calibration table is indexed by three dimensions evaluated at inception:

**Normalized distance to target** $x$:

$$x = \begin{cases} \dfrac{U_0 - U^*}{1 - U^*} & U_0 \geq U^* \\[8pt] \dfrac{U_0 - U^*}{U^*} & U_0 < U^* \end{cases} \quad \in [-1, 1]$$

Bucket boundaries (governance-invariant, same as Aave v1):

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

**$\rho_0$-bucket**: discretizes `rateAtTarget` at inception. Whether this dimension is necessary depends on the empirical correlation between $U_0$ and $\rho_0$ in your data. If $\text{corr}(U_0, \rho_0) > 0.8$, collapse to 2D $(x, \text{tenor})$. If low, use 3 levels (low/mid/high) set from $\rho_0$ percentile distribution. **Determine from data before committing.**

**Tenor**: {7d, 14d} for v1.

**Empty-bucket clamping**: if a cell has fewer than $n_{\min}$ windows, clamp to the nearest populated cell and log a warning.

---

### Fixed Rate Quotes

Premiums are added and subtracted in continuous APR space before converting to APY — exact, no Taylor approximation:

$$\text{fixed\_rate\_offer} = e^{\,\bar{r}^{\rho\text{-drift}}\cdot T_{year} + \text{upper\_premium\_APR}} - 1$$

$$\text{fixed\_rate\_bid}   = e^{\,\bar{r}^{\rho\text{-drift}}\cdot T_{year} - \text{lower\_premium\_APR}} - 1$$

$$\text{bid\_ask\_spread} = \text{fixed\_rate\_offer} - \text{fixed\_rate\_bid}$$

where $\bar{r}^{\rho\text{-drift}}\cdot T_{year}$ is the continuous APR form of the baseRate (before exponentiation). This guarantees $\text{fixed\_rate\_offer} \geq \text{baseRate} \geq \text{fixed\_rate\_bid}$ in every regime.

---

### Inputs Required for Calibration

Per historical window, from the Morpho API hourly snapshots:

| Field | Used for |
|---|---|
| $U_0$ at inception | compute $x$, $err_0$, bucket assignment |
| $\rho_0$ at inception | compute $\rho_0$-bucket, ρ-drift projection |
| $[U_t]_{t=1}^T$ during tenor | compute $err_t$, Term A, Term B per step |
| $[\rho_t]_{t=1}^T$ during tenor | compute realized $\rho_t$ for Term A |

RCR target from RPC index ratio — not from the API `borrowRate` field.

---

## Known Limitations

**Frozen utilization assumption (baseRate)**: The baseRate assumes utilization stays at $err_0$ for the entire tenor. Systematic bias from this assumption is what the risk premium partially hedges, but the baseRate ME should be validated empirically across $(x, \rho_0)$ buckets before deployment.

**$\rho_0$ dimension viability**: With ~20 months of cbBTC/USDC data, the 3D calibration table may be too sparse to populate reliably. Check cell counts and collapse to 2D if needed. This is an empirical decision, not a modeling one.

**Clamping at $\rho_{\min}$ / $\rho_{\max}$**: Both the baseRate drift correction and the Term A computation ignore clamping bounds. When $\rho$ is near a bound, actual drift is slower than projected. Flag windows where $\rho_0$ is within 10% of either bound.

**Overlapping windows**: With hourly data and 7–14 day tenors, calibration windows overlap heavily. Effective independent sample count per cell is approximately $\text{total\_hours} / \text{tenor\_hours}$, not the raw window count. Report both when assessing calibration uncertainty.

**Jensen gap**: The baseRate and deviation decomposition both treat RCR as approximately the time-average of instantaneous rates. The true RCR is a compounded product; the gap is $\approx \frac{1}{2}\text{Var}(\bar{r})\cdot T$ — small in calm regimes (~3–5bp at 30d), material during high-volatility above-target episodes. Reserved for v2.

**Short data history**: cbBTC/USDC launched August 2024, giving ~20 months of history. The bootstrapping period (first 4–8 weeks of low utilization) should be excluded from calibration as unrepresentative of steady-state dynamics.
