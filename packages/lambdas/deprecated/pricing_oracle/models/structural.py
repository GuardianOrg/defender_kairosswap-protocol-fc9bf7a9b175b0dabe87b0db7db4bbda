"""
Structural supply/demand utilization model.

Models the relationship between lending pool utilization and borrow rates.
For Aave: uses the known interest rate curve parameters.
For Morpho: simulates the adaptive IRM based on utilization dynamics.

Provides paths that incorporate utilization mean-reversion.
"""

import logging
from dataclasses import dataclass
from typing import Optional

import numpy as np

from config import MODEL_CONFIG

logger = logging.getLogger(__name__)

WAD = 1e18


@dataclass
class UtilizationModelParams:
    """Parameters for the utilization-based rate model."""

    util_mean: float  # Historical mean utilization (0-1)
    util_std: float  # Historical utilization std
    util_mean_reversion: float  # Mean reversion speed for utilization
    rate_at_optimal: float  # Rate at optimal utilization (decimal)
    rate_slope_below: float  # Rate slope below optimal util
    rate_slope_above: float  # Rate slope above optimal util (much steeper)
    optimal_utilization: float  # Optimal utilization point


def calibrate_utilization_model(
    rates_wad: np.ndarray,
    utilization: np.ndarray,
) -> Optional[UtilizationModelParams]:
    """
    Calibrate a simple utilization → rate mapping from historical data.

    Args:
        rates_wad: Historical rates in WAD
        utilization: Historical utilization ratios (0-1)
    """
    if len(rates_wad) < 50 or len(utilization) < 50:
        logger.warning("Insufficient data for structural model calibration")
        return None

    min_len = min(len(rates_wad), len(utilization))
    rates = rates_wad[-min_len:].astype(float) / WAD
    util = utilization[-min_len:]

    # Estimate optimal utilization as the median
    util_mean = float(np.mean(util))
    util_std = float(np.std(util))
    optimal_util = float(np.median(util))

    # Fit piecewise linear rate model
    below_mask = util <= optimal_util
    above_mask = util > optimal_util

    if below_mask.sum() > 5 and above_mask.sum() > 5:
        # Simple linear regression for each segment
        rate_at_optimal = float(np.mean(rates[below_mask]))

        util_below = util[below_mask]
        rates_below = rates[below_mask]
        if np.std(util_below) > 0:
            slope_below = float(np.polyfit(util_below, rates_below, 1)[0])
        else:
            slope_below = 0.0

        util_above = util[above_mask]
        rates_above = rates[above_mask]
        if np.std(util_above) > 0:
            slope_above = float(np.polyfit(util_above, rates_above, 1)[0])
        else:
            slope_above = slope_below * 5  # Default steep slope

        # Estimate utilization mean reversion from autocorrelation
        util_changes = np.diff(util)
        if len(util_changes) > 10:
            # Simple AR(1) estimate: Δu ≈ -κ(u - ū)
            util_centered = util[:-1] - util_mean
            if np.var(util_centered) > 0:
                util_mr = -float(np.corrcoef(util_changes, util_centered)[0, 1])
                util_mr = max(0.01, min(util_mr, 2.0))
            else:
                util_mr = 0.5
        else:
            util_mr = 0.5
    else:
        rate_at_optimal = float(np.mean(rates))
        slope_below = 0.1
        slope_above = 0.5
        util_mr = 0.5

    params = UtilizationModelParams(
        util_mean=util_mean,
        util_std=util_std,
        util_mean_reversion=util_mr,
        rate_at_optimal=rate_at_optimal,
        rate_slope_below=abs(slope_below),
        rate_slope_above=abs(slope_above),
        optimal_utilization=optimal_util,
    )

    logger.info(
        f"Structural model calibrated: optimal_util={optimal_util:.3f}, "
        f"rate_at_optimal={rate_at_optimal:.4f}, "
        f"slopes=[{params.rate_slope_below:.4f}, {params.rate_slope_above:.4f}]"
    )

    return params


def simulate_paths(
    params: UtilizationModelParams,
    r0_wad: int,
    horizon_hours: int,
    dt_hours: int = 1,
    num_paths: int = 10_000,
    rng: Optional[np.random.Generator] = None,
) -> np.ndarray:
    """
    Simulate rate paths via utilization dynamics.

    1. Simulate utilization using mean-reverting process
    2. Map utilization → rate using calibrated piecewise linear model

    Returns array of shape (num_paths, horizon_hours) with rates in WAD.
    """
    if rng is None:
        rng = np.random.default_rng()

    dt_years = dt_hours / 8760
    num_steps = horizon_hours // dt_hours

    # Back out current utilization from the observed rate via the piecewise model
    r0 = r0_wad / WAD
    if r0 >= params.rate_at_optimal and params.rate_slope_above > 0:
        u0 = params.optimal_utilization + (r0 - params.rate_at_optimal) / params.rate_slope_above
    elif params.rate_slope_below != 0:
        u0 = params.optimal_utilization + (r0 - params.rate_at_optimal) / params.rate_slope_below
    else:
        u0 = params.optimal_utilization
    u0 = np.clip(u0, 0, 1)

    # Simulate utilization: du = κ(ū - u)dt + σ_u dW
    util_paths = np.zeros((num_paths, num_steps))
    util_paths[:, 0] = u0

    for t in range(1, num_steps):
        u_prev = util_paths[:, t - 1]
        drift = params.util_mean_reversion * (params.util_mean - u_prev) * dt_years
        diffusion = params.util_std * np.sqrt(dt_years) * rng.standard_normal(num_paths)
        util_paths[:, t] = np.clip(u_prev + drift + diffusion, 0, 1)

    # Map utilization → rate
    rate_paths = np.zeros_like(util_paths)
    for t in range(num_steps):
        u = util_paths[:, t]
        below = u <= params.optimal_utilization
        above = ~below

        rate_paths[below, t] = (
            params.rate_at_optimal
            + params.rate_slope_below * (u[below] - params.optimal_utilization)
        )
        rate_paths[above, t] = (
            params.rate_at_optimal
            + params.rate_slope_above * (u[above] - params.optimal_utilization)
        )

    # Ensure non-negative
    rate_paths = np.maximum(rate_paths, 0)

    return (rate_paths * WAD).astype(np.int64)
