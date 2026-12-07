"""
Cox-Ingersoll-Ross (CIR) mean-reversion model.

Calibrated via Maximum Likelihood Estimation on historical rate data.
The CIR model is: dr = κ(θ - r)dt + σ√r dW

Parameters:
    κ (kappa): Speed of mean reversion
    θ (theta): Long-run equilibrium rate
    σ (sigma): Volatility coefficient

Used for long-horizon forecasting where mean-reversion dominates.
"""

import logging
from dataclasses import dataclass
from typing import Optional, Tuple

import numpy as np
from scipy.optimize import minimize

from config import MODEL_CONFIG
from scipy.stats import ncx2

logger = logging.getLogger(__name__)

WAD = 1e18


@dataclass
class CIRParams:
    """Calibrated CIR model parameters."""

    kappa: float  # Mean reversion speed
    theta: float  # Long-run mean (as decimal, e.g., 0.05 = 5%)
    sigma: float  # Volatility coefficient
    log_likelihood: float = 0.0
    gamma: float = 0.5  # CKLS volatility elasticity (0.5 = standard CIR)


def calibrate(
    rates_wad: np.ndarray,
    dt_years: float = 1 / 8760,  # Hourly time step (1/8760 year)
    initial_guess: Optional[Tuple[float, float, float]] = None,
) -> Optional[CIRParams]:
    """
    Calibrate CIR model via MLE on observed rate time series.

    Args:
        rates_wad: Array of rates in WAD format (int256 values)
        dt_years: Time step between observations in years
        initial_guess: Optional (kappa, theta, sigma) starting point

    Returns CIRParams or None if calibration fails.
    """
    # Convert WAD to decimal rates
    rates = rates_wad.astype(float) / WAD

    # Filter out non-positive rates (CIR requires r > 0)
    rates = rates[rates > 0]
    if len(rates) < 50:
        logger.warning(f"Insufficient positive rate observations ({len(rates)}) for CIR calibration")
        return None

    r_prev = rates[:-1]
    r_next = rates[1:]

    if initial_guess is None:
        # EW mean: per-index decay assumes hourly data (consistent with dt_years=1/8760).
        # Pipeline always resamples to hourly before calling calibrate().
        half_life = MODEL_CONFIG.cir_theta_ew_halflife_hours
        ew = np.exp(-np.arange(len(rates))[::-1] / half_life)
        ew /= ew.sum()
        mean_r = float(np.average(rates, weights=ew))
        var_r = np.var(rates)
        initial_guess = (
            1.0,  # kappa: moderate mean reversion
            max(mean_r, 0.001),  # theta: EW mean (tracks recent rates)
            max(np.sqrt(var_r / max(mean_r, 0.001)), 0.001),  # sigma
        )

    def neg_log_likelihood(params):
        kappa, theta, sigma = params

        # Enforce Feller condition: 2κθ > σ² (ensures rate stays positive)
        if kappa <= 0 or theta <= 0 or sigma <= 0:
            return 1e12
        if 2 * kappa * theta <= sigma**2:
            return 1e12

        try:
            # CIR transition density uses non-central chi-squared
            c = (2 * kappa) / (sigma**2 * (1 - np.exp(-kappa * dt_years)))
            df = 4 * kappa * theta / sigma**2  # degrees of freedom
            nc = 2 * c * r_prev * np.exp(-kappa * dt_years)  # non-centrality
            x = 2 * c * r_next  # scaled observation

            # Log-likelihood of non-central chi-squared
            log_pdf = ncx2.logpdf(x, df, nc)

            # Filter invalid values
            valid = np.isfinite(log_pdf)
            if valid.sum() < len(log_pdf) * 0.5:
                return 1e12

            # Add the Jacobian: log(2c) for the change of variable
            ll = np.sum(log_pdf[valid]) + valid.sum() * np.log(2 * c)
            return -ll

        except Exception:
            return 1e12

    # Optimize with bounds
    bounds = [(0.01, 50), (0.0001, 1.0), (0.0001, 5.0)]

    try:
        result = minimize(
            neg_log_likelihood,
            initial_guess,
            method="L-BFGS-B",
            bounds=bounds,
            options={"maxiter": 1000, "ftol": 1e-10},
        )

        if not result.success:
            logger.warning(f"CIR optimization did not converge: {result.message}")

        kappa, theta, sigma = result.x
        params = CIRParams(
            kappa=kappa,
            theta=theta,
            sigma=sigma,
            log_likelihood=-result.fun,
        )

        logger.info(
            f"CIR calibrated: κ={kappa:.4f}, θ={theta:.4f} ({theta*100:.2f}%), "
            f"σ={sigma:.4f}, LL={params.log_likelihood:.2f}"
        )

        # Validate Feller condition
        feller = 2 * kappa * theta / sigma**2
        if feller <= 1:
            logger.warning(f"Feller condition marginal: 2κθ/σ² = {feller:.2f}")

        return params

    except Exception as e:
        logger.error(f"CIR calibration failed: {e}")
        return None


def simulate_paths(
    params: CIRParams,
    r0_wad: int,
    horizon_hours: int,
    dt_hours: int = 1,
    num_paths: int = 10_000,
    rng: Optional[np.random.Generator] = None,
) -> np.ndarray:
    """
    Simulate CKLS paths using the Euler-Maruyama scheme.

    Generalizes CIR: dr = κ(θ - r)dt + σ * r^γ * dW
    When gamma=0.5, this is the standard CIR model.

    Args:
        params: Calibrated CIR/CKLS parameters (includes gamma)
        r0_wad: Starting rate in WAD format
        horizon_hours: Forecast horizon in hours
        dt_hours: Time step in hours
        num_paths: Number of Monte Carlo paths

    Returns:
        Array of shape (num_paths, num_steps) with rates in WAD format
    """
    if rng is None:
        rng = np.random.default_rng()

    r0 = r0_wad / WAD
    dt_years = dt_hours / 8760
    num_steps = horizon_hours // dt_hours

    paths = np.zeros((num_paths, num_steps))
    paths[:, 0] = r0

    kappa, theta, sigma, gamma = params.kappa, params.theta, params.sigma, params.gamma

    for t in range(1, num_steps):
        r_prev = paths[:, t - 1]
        # Reflect at zero to maintain positivity
        r_prev = np.maximum(r_prev, 1e-8)

        drift = kappa * (theta - r_prev) * dt_years
        # CKLS: σ * r^γ instead of σ * √r
        diffusion = sigma * np.power(r_prev, gamma) * np.sqrt(dt_years) * rng.standard_normal(num_paths)

        paths[:, t] = np.maximum(r_prev + drift + diffusion, 0)

    # Convert to WAD
    return (paths * WAD).astype(np.int64)


def calibrate_ckls(
    rates_wad: np.ndarray,
    dt_years: float = 1 / 8760,
    initial_guess: Optional[Tuple[float, float, float, float]] = None,
) -> Optional[CIRParams]:
    """
    Calibrate CKLS model via Euler approximate MLE.

    CKLS: dr = κ(θ - r)dt + σ * r^γ * dW

    Estimates kappa, theta, sigma, and gamma jointly using the Euler
    discretization log-likelihood (approximate for gamma != 0.5).

    Args:
        rates_wad: Array of rates in WAD format
        dt_years: Time step between observations in years
        initial_guess: Optional (kappa, theta, sigma, gamma) starting point

    Returns CIRParams with fitted gamma, or None if calibration fails.
    """
    rates = rates_wad.astype(float) / WAD
    rates = rates[rates > 0]

    if len(rates) < 50:
        logger.warning(f"Insufficient positive rate observations ({len(rates)}) for CKLS calibration")
        return None

    r_prev = rates[:-1]
    r_next = rates[1:]

    if initial_guess is None:
        # EW mean: per-index decay assumes hourly data (consistent with dt_years=1/8760).
        half_life = MODEL_CONFIG.cir_theta_ew_halflife_hours
        ew = np.exp(-np.arange(len(rates))[::-1] / half_life)
        ew /= ew.sum()
        mean_r = float(np.average(rates, weights=ew))
        var_r = np.var(rates)
        initial_guess = (
            1.0,
            max(mean_r, 0.001),  # theta: EW mean (tracks recent rates)
            max(np.sqrt(var_r / max(mean_r, 0.001)), 0.001),
            0.5,  # Start at CIR (gamma=0.5)
        )

    def neg_log_likelihood(params):
        kappa, theta, sigma, gamma = params
        if kappa <= 0 or theta <= 0 or sigma <= 0 or gamma < 0 or gamma > 1.5:
            return 1e12

        try:
            # Euler discretization: r_{t+1} = r_t + κ(θ - r_t)dt + σ * r_t^γ * √dt * ε
            # where ε ~ N(0, 1)
            mean_next = r_prev + kappa * (theta - r_prev) * dt_years
            vol = sigma * np.power(np.maximum(r_prev, 1e-10), gamma) * np.sqrt(dt_years)
            vol = np.maximum(vol, 1e-15)

            # Log-likelihood of Normal(mean_next, vol^2)
            residuals = (r_next - mean_next) / vol
            ll = -0.5 * np.sum(residuals ** 2) - np.sum(np.log(vol)) - 0.5 * len(r_next) * np.log(2 * np.pi)

            if not np.isfinite(ll):
                return 1e12
            return -ll

        except Exception:
            return 1e12

    # Optimize with bounds
    bounds = [(0.01, 50), (0.0001, 1.0), (0.0001, 5.0), (0.0, 1.5)]

    try:
        result = minimize(
            neg_log_likelihood,
            initial_guess,
            method="L-BFGS-B",
            bounds=bounds,
            options={"maxiter": 1000, "ftol": 1e-10},
        )

        kappa, theta, sigma, gamma = result.x
        params = CIRParams(
            kappa=kappa,
            theta=theta,
            sigma=sigma,
            log_likelihood=-result.fun,
            gamma=gamma,
        )

        logger.info(
            f"CKLS calibrated: κ={kappa:.4f}, θ={theta:.4f} ({theta*100:.2f}%), "
            f"σ={sigma:.4f}, γ={gamma:.3f}, LL={params.log_likelihood:.2f}"
        )

        return params

    except Exception as e:
        logger.error(f"CKLS calibration failed: {e}")
        return None
