# Morpho Blue cbBTC/USDC — Pricing Model (Monte Carlo SDE Estimator)

## Overview

This document describes the pricing model for fixed-rate interest rate swaps on Morpho Blue's cbBTC/USDC market using the **Monte Carlo SDE estimator**. The model produces three quotes per swap: `baseRate` (expected realized APY), `fixed_rate_offer` (LP receives fixed), and `fixed_rate_bid` (LP pays fixed). This document covers the `baseRate` estimator and `riskPremium`; utilization fee is documented separately.

The Monte Carlo estimator simulates the joint dynamics of $(\rho_t, err_t)$ as a coupled stochastic system and computes the expected realized rate by averaging over many simulated paths. Unlike the ρ-drift, OU-err, and two-factor estimators — all of which produce closed-form point estimates — Monte Carlo produces a full distribution of possible realized rates per quote. The mean of that distribution is the baseRate; the quantiles directly furnish the risk premium without a separate historical bootstrap. This makes the estimator natively risk-aware and scenario-able, at the cost of substantially higher computational expense and more calibration parameters.

For v1 this estimator is **not** the production choice — the closed-form two-factor estimator is. Monte Carlo is documented as the v2 candidate for two scenarios where the two-factor model loses information: long-tenor pricing (T ≥ 30d) where the deterministic decomposition breaks down, and explicit tail-risk underwriting where the LP needs to price the worst-case rate path rather than the mean.

---

## Settlement Definition

The swap settles on the **Realized Compounded Rate (RCR)** over tenor $[\tau_0, \tau_1]$, derived from Kairos's `CumulativeIndexBorrowMorpho` contract:

$$\text{index}_t = \frac{\text{totalBorrowAssets}_t + V_A}{\text{totalBorrowShares}_t + V_S} \times 10^{27}$$

$$\text{RCR} = \frac{\text{index}_{\tau_1}}{\text{index}_{\tau_0}} - 1 \quad \text{(annualized by } \div \tau\text{)}$$

where $V_A = 1$, $V_S = 10^6$ are Morpho's virtual assets and shares. The baseRate estimator targets the expected value of this RCR.

---

## AdaptiveCurveIRM Mechanics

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

---

## Motivation: Why Closed-Form Approximations Lose Information

The ρ-drift, OU-err, and two-factor estimators all reduce the joint $(rho, err)$ dynamics to a closed-form expression by collapsing the path distribution to a conditional mean. Three things are lost in this collapse:

**Path-dependence at the kink**: $f(err)$ is piecewise linear with a kink at $err = 0$. When the realized $err_t$ crosses zero during a tenor, the integrand $f(err_t) \cdot \rho_t$ switches regime mid-path. None of the closed-form estimators capture this — they evaluate $f$ at the projected $err_t^{\text{proj}}$, which is a deterministic decay that only crosses zero at $t = \infty$ (or never, in the ρ-drift case).

**Risk distribution**: closed-form estimators produce a point estimate. To get a $p_{95}$ quote band you need an empirical residual distribution, which you can only obtain from historical bootstrap. The bootstrap conflates the model's structural error with the genuinely random path noise — and it is data-hungry, requiring enough windows in each $(x, \rho_0, T)$ bucket to populate a distribution.

**Tail asymmetry from compounding**: the realized rate is $\exp(\int r_t\, dt) - 1$, which is convex in the integrand. By Jensen's inequality, the mean of the realized rate exceeds $\exp(\overline{r}) - 1$, with a gap proportional to $\text{Var}(\overline{r}) \cdot T$. Closed-form estimators ignore this gap; Monte Carlo prices it directly.

The Monte Carlo estimator addresses all three by simulating the joint paths and averaging. The trade is computational cost ($N \cdot T / dt$ floating-point operations per quote) and three additional calibrated parameters per side ($\kappa^\pm, \mu^\pm, \sigma^\pm$).

---

## SDE Specification

### State variables

Two state variables evolve jointly: the rate anchor $\rho_t$ and the normalized utilization error $err_t$. Initial conditions are $\rho_0$ (read from on-chain) and $err_0$ (derived from on-chain $U_0$).

### Anchor dynamics — IRM rule, deterministic given err

The AdaptiveCurveIRM update rule, applied as a continuous-time SDE, is purely deterministic given the $err$ path:

$$d\rho_t = \lambda \cdot err_t \cdot \rho_t \cdot dt$$

with hard clamps at $\rho_{\min}$ and $\rho_{\max}$. There is no noise term here — the anchor's randomness is fully inherited from $err$. In log-space (numerically more stable):

$$d\log\rho_t = \lambda \cdot err_t \cdot dt \quad\Rightarrow\quad \rho_{t + dt} = \rho_t \cdot \exp(\lambda \cdot err_t \cdot dt)$$

### Err dynamics — sign-conditional OU with drift to a non-zero level

$err_t$ is modeled as a mean-reverting Ornstein–Uhlenbeck process with sign-conditional parameters:

$$d(err_t) = -\kappa(err_t) \cdot \big(err_t - \mu(err_t)\big) \cdot dt + \sigma(err_t) \cdot dW_t$$

where the sign-conditional dispatch is:

$$\kappa(err) = \begin{cases} \kappa^+ & err \geq 0 \\ \kappa^- & err < 0 \end{cases} \qquad \mu(err) = \begin{cases} \mu^+ & err \geq 0 \\ \mu^- & err < 0 \end{cases} \qquad \sigma(err) = \begin{cases} \sigma^+ & err \geq 0 \\ \sigma^- & err < 0 \end{cases}$$

$dW_t$ is a standard Brownian increment. The empirical motivation:

- $\kappa^+ > \kappa^-$: faster mean reversion above target (the IRM's restoring force is steeper there).
- $\mu^- < 0 \leq \mu^+$: the long-run mean of $err$ is biased negative because the IRM's curve asymmetry deters borrowing above target more strongly than it attracts borrowing below target. The asymmetry persists at the equilibrium level.
- $\sigma^+ \neq \sigma^-$: above-target shocks tend to be larger because liquidations and rate spikes both happen near full utilization.

err is hard-clamped to $[-1, +1]$ at each step (reflecting the protocol's $U \in [0, 1]$).

### What the model deliberately does not capture

**No feedback from $\rho$ to err**: in reality, when $\rho$ rises borrowers pay more and respond by repaying or migrating, which feeds back into utilization and therefore $err$. The MC model treats $err$ as exogenous OU and lets $\rho$ react one-way. This is acceptable for short-to-medium tenors where the feedback loop is slow relative to the $err$ noise process; at long tenors it underprices the negative correlation between $\rho$ shocks and subsequent utilization decay.

**No cross-market contagion**: utilization shocks driven by collateral price moves (cbBTC drawdowns triggering liquidations) are absorbed into the OU noise but not modeled as a separate jump process. Add a jump component for v3.

**No regime switching**: $\kappa, \mu, \sigma$ are constants over the simulation horizon. Calibration on a rolling window partially addresses regime drift, but within a single quote's tenor the parameters are frozen.

---

## BaseRate Estimator (Monte Carlo)

### Single path simulation

Discretize $[0, T]$ into $N_{\text{steps}} = T / dt$ hourly steps. Starting from $(\rho_0, err_0)$, advance both state variables jointly:

1. Determine sign-conditional parameters from current $err_t$.
2. Draw $dW \sim \mathcal{N}(0, dt)$.
3. Update $err$: $err_{t+dt} = err_t + \kappa \cdot (\mu - err_t) \cdot dt + \sigma \cdot dW$, then clamp to $[-1, +1]$.
4. Update $\rho$: $\rho_{t+dt} = \rho_t \cdot \exp(\lambda \cdot err_t \cdot dt)$, then clamp to $[\rho_{\min}, \rho_{\max}]$.
5. Accumulate the integrand: $\text{cum} \mathrel{+}= f(err_t) \cdot \rho_t \cdot dt$.

After $N_{\text{steps}}$ steps:

$$\text{realized}^{(j)} = \exp(\text{cum}^{(j)}) - 1$$

is the simulated realized RCR for path $j$.

### Ensemble

Repeat the path simulation $N_{\text{paths}}$ times with independent Brownian draws. The baseRate is the empirical mean:

$$\boxed{\text{baseRate} = \frac{1}{N_{\text{paths}}} \sum_{j=1}^{N_{\text{paths}}} \text{realized}^{(j)}}$$

The full distribution $\{\text{realized}^{(j)}\}_{j=1}^{N_{\text{paths}}}$ is retained for the risk premium computation.

### Why average realized values, not log-realized

The settlement target is the realized RCR, which is a multiplicative growth factor minus 1. Averaging the realized values across paths estimates $\mathbb{E}[\text{RCR}]$ directly. Averaging $\log(1 + \text{realized})$ would estimate $\mathbb{E}[\log(1 + \text{RCR})]$, which is smaller by the Jensen gap. The MC estimator captures the Jensen gap automatically by averaging in the right space.

### Variance reduction

Two techniques recommended at deployment:

**Antithetic variates**: for each path $j$ with Brownian sequence $\{dW_t^{(j)}\}$, simulate a paired path with $\{-dW_t^{(j)}\}$. The mean of each antithetic pair is closer to the true conditional mean than either path alone, halving variance for the same compute.

**Common random numbers**: cache the Brownian sequence per quote tenor and reuse across quotes within a short time window. This makes consecutive quotes consistent (no flicker from MC noise) and lets you back out marginal quote sensitivity to $(U_0, \rho_0)$ deterministically.

### Choosing $N_{\text{paths}}$

MC standard error scales as $\sigma_{\text{paths}} / \sqrt{N_{\text{paths}}}$. Choose $N_{\text{paths}}$ so the resulting standard error on the baseRate point estimate is small relative to the LP-acceptable quote granularity. Antithetic variates roughly halve the path count needed for a target standard error. Quantile estimation ($p_{05}, p_{95}$) has substantially higher variance than mean estimation and requires a larger path count for comparable precision. The exact $N_{\text{paths}}$ is a deployment-time decision driven by the path-to-path standard deviation observed on the target market and the available latency budget.

### Edge cases

**$err_0 = 0$**: dispatch is undefined at exactly zero. Use the $err \geq 0$ branch by convention. Either way, paths immediately diffuse into both regimes within the first step.

**$\rho_0$ near a clamp**: clamping at $\rho_{\min}$ or $\rho_{\max}$ truncates the realized rate distribution. The MC estimator handles this naturally — the truncation is applied per step. Closed-form estimators that ignore clamping will diverge from MC in these regimes; MC is the reference.

---

## Inputs at Inception

| Input | Source | Description |
|---|---|---|
| $U_0$ | Morpho API / `market()` | Utilization at inception |
| $\rho_0$ | Morpho API / `rateAtTarget[id]` | rateAtTarget at inception (WAD, per-second) |
| $T$ | Swap parameters | Tenor in seconds |
| $\kappa^+, \kappa^-$ | Calibrated from above/below-target windows | Sign-conditional OU mean-reversion rates |
| $\mu^+, \mu^-$ | Calibrated from above/below-target windows | Sign-conditional long-run means |
| $\sigma^+, \sigma^-$ | Calibrated from innovation residuals | Sign-conditional diffusion volatilities |
| $\lambda, C, U^*$ | `ConstantsLib` (hardcoded) | IRM constants — immutable, no fetch needed |

Six calibrated OU parameters total, calibrated once per refit cycle. Tenor-dependence is **not** baked into the OU parameters (unlike OU-err's $\kappa(T)$) — the SDE specification is global, and the simulation horizon $T$ is a per-quote input.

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

def f_curve(err: float) -> float:
    if err >= 0:
        return (C - 1) * err + 1
    else:
        return (1 - 1/C) * err + 1

def simulate_paths(U_0: float,
                   rho_0_ray: int,
                   T_seconds: int,
                   kappa_plus: float, kappa_minus: float,
                   mu_plus:    float, mu_minus:    float,
                   sigma_plus: float, sigma_minus: float,
                   n_paths: int = 10_000,
                   dt: int = 3600,
                   antithetic: bool = True,
                   seed: int = None) -> np.ndarray:
    """
    Simulate joint (rho, err) paths and return realized RCR per path.

    Returns
    -------
    realized : ndarray of shape (n_paths,) — realized APY per path
    """
    rho_0    = rho_0_ray / WAD
    err_norm = (1 - TARGET_UTIL) if U_0 > TARGET_UTIL else TARGET_UTIL
    err_0    = (U_0 - TARGET_UTIL) / err_norm

    n_steps = T_seconds // dt

    rng = np.random.default_rng(seed)
    if antithetic:
        n_half = n_paths // 2
        z      = rng.standard_normal(size=(n_steps, n_half))
        z      = np.concatenate([z, -z], axis=1)   # antithetic pairing
    else:
        z      = rng.standard_normal(size=(n_steps, n_paths))

    err = np.full(n_paths, err_0)
    rho = np.full(n_paths, rho_0)
    cum = np.zeros(n_paths)

    sqrt_dt = math.sqrt(dt)

    for i in range(n_steps):
        # Sign-conditional OU parameters (vectorized)
        above = err >= 0
        kappa = np.where(above, kappa_plus, kappa_minus)
        mu    = np.where(above, mu_plus,    mu_minus)
        sigma = np.where(above, sigma_plus, sigma_minus)

        # Curve multiplier — vectorized piecewise
        f_err = np.where(above,
                         (C - 1) * err + 1,
                         (1 - 1/C) * err + 1)

        # Accumulate integrand BEFORE the step (left-Riemann)
        cum += f_err * rho * dt

        # OU update for err with hard clamp at +/- 1
        err = err + kappa * (mu - err) * dt + sigma * sqrt_dt * z[i]
        err = np.clip(err, -1.0, 1.0)

        # Geometric update for rho with clamp at protocol bounds
        rho = rho * np.exp(ADJUSTMENT_SPEED * err * dt)
        rho = np.clip(rho, MIN_RATE_AT_TARGET, MAX_RATE_AT_TARGET)

    realized = np.exp(cum) - 1
    return realized


def compute_baseRate_mc(U_0: float,
                        rho_0_ray: int,
                        T_seconds: int,
                        kappa_plus: float, kappa_minus: float,
                        mu_plus:    float, mu_minus:    float,
                        sigma_plus: float, sigma_minus: float,
                        n_paths: int = 10_000) -> dict:
    """
    Compute Monte Carlo baseRate and risk premium from a single path simulation.

    Returns
    -------
    {
        "baseRate":          float — mean realized APY across paths
        "upper_premium_APR": float — q95 - mean (in continuous-APR space)
        "lower_premium_APR": float — mean - q05 (in continuous-APR space)
        "paths":             ndarray — full realized distribution (diagnostics)
    }
    """
    paths = simulate_paths(
        U_0, rho_0_ray, T_seconds,
        kappa_plus, kappa_minus,
        mu_plus, mu_minus,
        sigma_plus, sigma_minus,
        n_paths=n_paths,
    )

    baseRate = float(np.mean(paths))

    # Risk premium in continuous-APR space (consistent with rho-drift / OU-err)
    log_paths   = np.log1p(paths)
    log_mean    = math.log1p(baseRate)
    upper_apr   = max(0.0, float(np.quantile(log_paths, 0.95)) - log_mean)
    lower_apr   = max(0.0, log_mean - float(np.quantile(log_paths, 0.05)))

    return {
        "baseRate":          baseRate,
        "upper_premium_APR": upper_apr,
        "lower_premium_APR": lower_apr,
        "paths":             paths,
    }
```

---

## Calibration of OU Parameters

The OU parameters $(\kappa^\pm, \mu^\pm, \sigma^\pm)$ are calibrated from historical hourly $err_t$ via discrete-time AR(1) fits, separately on above- and below-target subsamples.

### Discrete OU $\Leftrightarrow$ AR(1) correspondence

The Euler discretization of $d(err) = -\kappa(err - \mu) dt + \sigma dW$ at step $\Delta t$:

$$err_{t+\Delta t} = err_t + \kappa(\mu - err_t) \Delta t + \sigma \sqrt{\Delta t}\, \varepsilon_t$$

This is an AR(1) with intercept:

$$err_{t+\Delta t} = (1 - \kappa \Delta t) \cdot err_t + \kappa \mu \Delta t + \sigma\sqrt{\Delta t}\, \varepsilon_t = \phi \cdot err_t + c + \eta_t$$

with $\phi = 1 - \kappa \Delta t$, $c = \kappa \mu \Delta t$, $\eta_t \sim \mathcal{N}(0, \sigma^2 \Delta t)$. Inverting:

$$\kappa = \frac{1 - \phi}{\Delta t}, \qquad \mu = \frac{c}{1 - \phi}, \qquad \sigma = \frac{\text{std}(\eta)}{\sqrt{\Delta t}}$$

### Implementation

```python
def calibrate_ou(df_hourly, above_target: bool, dt: int = 3600):
    """
    Sign-conditional OU calibration via AR(1) on err_t.

    Parameters
    ----------
    df_hourly    : DataFrame with 'utilization' column, hourly frequency
    above_target : if True, fit on err_t >= 0 subsample; else err_t < 0

    Returns
    -------
    (kappa, mu, sigma) — per-second OU parameters
    """
    def err_from_util(U):
        norm = (1 - TARGET_UTIL) if U > TARGET_UTIL else TARGET_UTIL
        return (U - TARGET_UTIL) / norm

    err = df_hourly["utilization"].apply(err_from_util).values

    # Lag the series. Gate by sign of err_t (the "from" state) so that
    # transitions starting in the relevant regime are included; the
    # destination err_{t+dt} can land anywhere.
    err_t   = err[:-1]
    err_tp1 = err[1:]

    mask = (err_t >= 0) if above_target else (err_t < 0)
    err_t, err_tp1 = err_t[mask], err_tp1[mask]

    if len(err_t) < 100:
        raise ValueError(f"Insufficient samples ({len(err_t)}) for OU fit")

    # AR(1) regression: err_tp1 = phi * err_t + c + eta
    X = np.column_stack([err_t, np.ones_like(err_t)])
    coefs, *_ = np.linalg.lstsq(X, err_tp1, rcond=None)
    phi, c    = float(coefs[0]), float(coefs[1])

    # Convert AR(1) parameters back to OU parameters
    kappa = (1 - phi) / dt
    mu    = c / (1 - phi) if abs(1 - phi) > 1e-12 else 0.0

    # Innovation std → diffusion vol
    eta   = err_tp1 - (phi * err_t + c)
    sigma = float(np.std(eta, ddof=1)) / math.sqrt(dt)

    return kappa, mu, sigma


# Calibrate the six parameters on a rolling trailing window
kappa_plus,  mu_plus,  sigma_plus  = calibrate_ou(df_trailing, above_target=True)
kappa_minus, mu_minus, sigma_minus = calibrate_ou(df_trailing, above_target=False)
```

### Walk-forward refit

Refit on a rolling trailing window. Hold parameters constant within each refit cycle. Refit cadence and window length are deployment-time decisions: balance responsiveness to regime drift against parameter churn, and verify on out-of-sample windows that more frequent refits yield measurable accuracy gains. Stress-period subsamples can be bolted on as a second calibration with explicit weighting if the trailing window does not include a representative stress regime.

**Before deployment**, verify: (1) $\kappa^+ > \kappa^-$ as the IRM asymmetry predicts; (2) $\mu^- \leq \mu^+$ is at least directionally consistent with the empirical median $err$; (3) the calibrated $\sigma^\pm$ produces simulated err paths whose unconditional histogram approximately matches the empirical err histogram on holdout data (Kolmogorov–Smirnov is a reasonable diagnostic).

---

## Risk Premium

Unlike the closed-form estimators, the Monte Carlo estimator produces the risk premium directly from the simulated path distribution. No separate historical bootstrap or bucketing is required — every quote gets its own conditional distribution computed from current $(U_0, \rho_0)$ at simulation time.

### Premium computation

In continuous-APR space (consistent with the ρ-drift, OU-err, and two-factor estimators):

$$\text{upper\_premium\_APR} = \max\!\big(0,\ \log(1 + p_{95}(\text{paths})) - \log(1 + \text{baseRate})\big)$$

$$\text{lower\_premium\_APR} = \max\!\big(0,\ \log(1 + \text{baseRate}) - \log(1 + p_{05}(\text{paths}))\big)$$

The `max(0, .)` gates ensure the upper premium is only charged when the $p_{95}$ tail genuinely exceeds the baseRate, and symmetrically for the lower.

### Quantile uncertainty

Quantile estimates from MC have standard error roughly $\sigma_{\text{paths}} / \sqrt{N_{\text{paths}} \cdot p (1-p)}$ — substantially worse at the tails than at the mean. If the resulting tail standard error is too large for the quote granularity required, either increase $N_{\text{paths}}$ or replace the empirical quantile with a kernel density estimate of the quantile.

### No bucketing required

Bucketing exists in the closed-form estimators because their residual distribution is not naturally conditional on $(U_0, \rho_0)$ — it has to be conditioned by binning. In the MC estimator the path distribution **is** the conditional distribution by construction. Bucketing-based historical bootstrap is therefore unnecessary, removing one source of calibration sparsity (the $\rho_0$-bucket viability concern in the other estimators does not apply here).

### Fixed Rate Quotes

$$\text{fixed\_rate\_offer} = \exp\!\Big(\log(1 + \text{baseRate}) + \text{upper\_premium\_APR}\Big) - 1$$

$$\text{fixed\_rate\_bid} = \exp\!\Big(\log(1 + \text{baseRate}) - \text{lower\_premium\_APR}\Big) - 1$$

$$\text{bid\_ask\_spread} = \text{fixed\_rate\_offer} - \text{fixed\_rate\_bid}$$

Guarantees $\text{fixed\_rate\_offer} \geq \text{baseRate} \geq \text{fixed\_rate\_bid}$ in every regime.

---

## Inputs Required for Calibration

Per historical hourly snapshot, from the Morpho API:

| Field | Used for |
|---|---|
| $U_t$ (full history) | derive $err_t$ for AR(1) fit of $\kappa^\pm, \mu^\pm, \sigma^\pm$ |
| $\rho_t$ (full history) | sanity-check that the IRM rule $d\log\rho = \lambda \cdot err\, dt$ matches realized $\rho$ on holdout windows |

The MC estimator does not require historical realized RCR for OU calibration — the OU process is fit on $err$ alone. RCR observations are used only for **out-of-sample validation**: simulate paths from each historical inception, check that the realized RCR falls within the predicted $[p_{05}, p_{95}]$ interval close to 90% of the time. Material miscalibration of the simulated distribution shows up as coverage drift.

---

## Why RMSE, Not Mean Error, Is the Acceptance Metric

Same logic as the two-factor estimator: ME is correctable post-hoc with a constant offset, RMSE is not. The MC estimator's mean-prediction RMSE should be no worse than the two-factor estimator's RMSE on the same market and tenor — if it is, the OU parameterization is likely misspecified (typically $\sigma^\pm$ over-estimating noise, washing out conditioning on $err_0$).

Additionally, the MC estimator requires a **coverage** check that the closed-form estimators do not: across walk-forward windows, the realized RCR should fall within the predicted $[p_{05}, p_{95}]$ band approximately 90% of the time. Coverage materially above 90% means premiums are over-charged; materially below means premiums are under-charged. This check is the MC-specific equivalent of the bootstrap quantile validation in the closed-form estimators.

**Acceptance criteria**:
- Walk-forward RMSE on baseRate within an LP-acceptable band per tenor
- $[p_{05}, p_{95}]$ coverage close to 90% on holdout windows
- Mean error bounded post-correction

Specific thresholds are set per market from holdout calibration data, not prescribed by the methodology.

---

## Known Limitations

**Computational cost**: cost scales as $N_{\text{paths}} \times T / dt$ per quote. Real-time quotes in tight latency budgets may need to reduce path count or coarsen the integration step. Validate that the resulting MC noise does not exceed acceptable quote flicker — measured as the standard deviation of successive baseRate quotes for the same $(U_0, \rho_0)$.

**No feedback from $\rho$ to err**: real borrowers respond to $\rho$, which feeds back into utilization. The model treats $err$ as exogenous OU, which underprices the negative correlation between $\rho$ shocks and subsequent utilization decay. Bias grows with tenor.

**OU is single-component**: the true err process has multi-scale dynamics (fast hourly noise, slow regime drift). Single-component OU averages these into one $\kappa$ that is correct for neither timescale. The result is path distributions whose short-horizon variance is too low and long-horizon variance is too high. A two-component OU (slow $\kappa_s$ + fast $\kappa_f$) is the natural v3 extension.

**Gaussian innovations**: the SDE uses Gaussian Brownian increments, which under-weight tail shocks (liquidation cascades, sudden rate spikes). Empirical err innovations on real markets typically have kurtosis above 3. For tail-risk pricing, replace $\mathcal{N}(0, dt)$ with Student-t or a jump-diffusion process.

**No regime switching within a tenor**: $\kappa^\pm, \mu^\pm, \sigma^\pm$ are constants over the simulation horizon. A tenor that spans a regime change (e.g., a stress period beginning mid-tenor) will be priced as if the stress regime did not exist. Walk-forward refit limits this to within-tenor mispricings, but cannot eliminate them at long tenors.

**Sign-dispatch discontinuity at $err = 0$**: the OU parameters jump as $err$ crosses zero. This produces a small artifact in the path distribution — paths that linger near $err = 0$ have parameter dispatches that flip rapidly between draws. Using a smooth blend (e.g., $\kappa = w(err) \cdot \kappa^+ + (1-w(err)) \cdot \kappa^-$ with $w$ a sigmoid centered at zero) is an option for v3.

**Clamping at $\rho_{\min}$ / $\rho_{\max}$ and $err = \pm 1$**: hard clamps truncate path distributions in extreme regimes. The truncation is faithful to the protocol (these are the actual on-chain bounds), but it interacts non-trivially with the OU mean-reversion — paths that hit the boundary lose Brownian variance until they bounce back. Validate that the empirical histogram of $err$ near the boundaries matches the simulated distribution before accepting the model in those regimes.

**MC standard error scales as $1/\sqrt{N}$**: doubling accuracy quadruples compute. Variance reduction (antithetic + common random numbers) is essential for production latency budgets.

**$\rho$-rule discretization**: the IRM applies $\rho$ updates on every interaction, not on a fixed clock. The Euler discretization of $d\log\rho = \lambda\, err\, dt$ is faithful to the continuous-time limit but glosses over within-step interactions. Bias is typically negligible at short tenors and step sizes on the order of an hour.

**Short data history**: on newly launched markets, the OU calibration window must exclude the bootstrapping period of low utilization, which is unrepresentative of steady-state dynamics.
