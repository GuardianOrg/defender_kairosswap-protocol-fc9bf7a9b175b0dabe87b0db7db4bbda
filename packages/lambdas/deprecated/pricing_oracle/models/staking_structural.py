"""
Staking structural model: gas price regression.

ETH staking yield ≈ α + β·log(gas_price) + ε

Gas prices (MEV/tips) are the volatile driver of execution-layer rewards.
Validator count changes ~0.5%/month — nearly constant over forecast horizons,
so it's dropped in favor of a simpler single-factor model.
ARIMA/CIR already capture time-series dynamics.

This module calibrates the regression and simulates yield paths by
forward-simulating gas prices as an OU process.
"""

import logging
from dataclasses import dataclass
from typing import Optional

import numpy as np

logger = logging.getLogger(__name__)

WAD = 1e18


@dataclass
class StakingStructuralParams:
    """Calibrated parameters for the staking structural model."""

    alpha: float                    # Intercept
    beta_gas: float                 # Coefficient on log(gas_price)
    residual_std: float             # Standard deviation of residuals
    gas_mean_reversion: float       # OU kappa for gas prices
    gas_mean: float                 # Long-run mean of log(gas_price)
    gas_vol: float                  # Volatility of log(gas_price) changes


def calibrate_staking_structural(
    yield_series: np.ndarray,
    gas_series: np.ndarray,
) -> Optional[StakingStructuralParams]:
    """
    Calibrate the staking structural model via OLS regression.

    yield = α + β·log(gas_price) + ε

    Then calibrate OU dynamics for gas prices.

    Args:
        yield_series: Historical staking yields (decimal, e.g. 0.035 = 3.5%)
        gas_series: Historical gas prices (gwei)

    Returns StakingStructuralParams or None if calibration fails.
    """
    # Align series lengths
    min_len = min(len(yield_series), len(gas_series))
    if min_len < 30:
        logger.warning(f"Insufficient data for staking structural model ({min_len} points)")
        return None

    y = yield_series[-min_len:]
    gas = gas_series[-min_len:]

    # Filter out zeros/negatives before taking log
    valid = (gas > 0) & np.isfinite(y)
    y = y[valid]
    gas = gas[valid]

    if len(y) < 20:
        logger.warning("Too few valid data points for staking structural regression")
        return None

    log_gas = np.log(gas)

    # OLS: y = α + β·log(gas)
    X = np.column_stack([np.ones(len(y)), log_gas])
    try:
        coeffs, residuals, _, _ = np.linalg.lstsq(X, y, rcond=None)
    except np.linalg.LinAlgError:
        logger.error("OLS regression failed for staking structural model")
        return None

    alpha, beta_gas = coeffs
    y_hat = X @ coeffs
    residual_std = float(np.std(y - y_hat))

    # Calibrate OU dynamics for log(gas_price)
    gas_mr, gas_mean, gas_vol = _calibrate_ou(log_gas)

    params = StakingStructuralParams(
        alpha=float(alpha),
        beta_gas=float(beta_gas),
        residual_std=residual_std,
        gas_mean_reversion=gas_mr,
        gas_mean=gas_mean,
        gas_vol=gas_vol,
    )

    logger.info(
        f"Staking structural calibrated: α={alpha:.4f}, "
        f"β_gas={beta_gas:.4f}, resid_std={residual_std:.5f}"
    )

    return params


def _calibrate_ou(log_series: np.ndarray) -> tuple:
    """
    Calibrate OU process parameters from a log-transformed series.

    Returns (mean_reversion, long_run_mean, volatility).
    """
    mean = float(np.mean(log_series))
    changes = np.diff(log_series)
    centered = log_series[:-1] - mean

    vol = float(np.std(changes)) if len(changes) > 1 else 0.01

    # AR(1) estimate: Δx ≈ -κ(x - μ)
    if len(changes) > 5 and np.var(centered) > 0:
        mr = -float(np.corrcoef(changes, centered)[0, 1])
        mr = max(0.01, min(mr, 5.0))
    else:
        mr = 0.1

    return mr, mean, vol


def simulate_staking_paths(
    params: StakingStructuralParams,
    r0_wad: int,
    num_paths: int,
    num_steps: int,
    dt_hours: int = 1,
    rng: Optional[np.random.Generator] = None,
) -> np.ndarray:
    """
    Simulate staking yield paths via OU gas price dynamics.

    1. Simulate log(gas_price) as an OU process
    2. Map through structural equation: yield = α + β·log(gas) + ε

    Args:
        params: Calibrated StakingStructuralParams
        r0_wad: Current rate in WAD
        num_paths: Number of Monte Carlo paths
        num_steps: Number of time steps (hours)
        dt_hours: Time step size
        rng: Random number generator

    Returns array of shape (num_paths, num_steps) with rates in WAD.
    """
    if rng is None:
        rng = np.random.default_rng()

    dt_years = dt_hours / 8760

    # Back out implied current gas price from observed rate:
    # r0 = α + β·log(gas)  →  log(gas) = (r0 - α) / β
    r0 = r0_wad / WAD
    if abs(params.beta_gas) > 1e-12:
        log_gas_0 = (r0 - params.alpha) / params.beta_gas
    else:
        log_gas_0 = params.gas_mean

    # Initialize gas at current implied level, not long-run mean
    log_gas = np.full((num_paths, num_steps), log_gas_0)

    # Generate noise
    z = rng.standard_normal((num_paths, num_steps))

    # Simulate OU process for log(gas_price)
    for t in range(1, num_steps):
        drift_gas = params.gas_mean_reversion * (params.gas_mean - log_gas[:, t - 1]) * dt_years
        diffusion_gas = params.gas_vol * np.sqrt(dt_years) * z[:, t]
        log_gas[:, t] = log_gas[:, t - 1] + drift_gas + diffusion_gas

    # Map through structural equation + noise
    noise = rng.standard_normal((num_paths, num_steps)) * params.residual_std * np.sqrt(dt_years)
    yield_paths = params.alpha + params.beta_gas * log_gas + noise

    # Ensure non-negative (staking yields can't go negative)
    yield_paths = np.maximum(yield_paths, 0)

    return (yield_paths * WAD).astype(np.int64)
