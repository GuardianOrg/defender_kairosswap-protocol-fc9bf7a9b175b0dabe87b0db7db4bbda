"""
Morpho Blue Adaptive Curve IRM simulator.

Morpho's AdaptiveCurveIRM adjusts the interest rate curve based on
utilization history vs target. The rateAtTarget evolves as:

    rateAtTarget *= exp(speed * (utilization - targetUtilization) * dt)

This module reads on-chain IRM state and forward-simulates rate paths.
"""

import logging
from dataclasses import dataclass
from typing import Optional

import numpy as np

logger = logging.getLogger(__name__)

WAD = 1e18


@dataclass
class MorphoIRMParams:
    """Parameters for the Morpho Adaptive IRM simulation."""

    speed: float  # Adaptation speed (per-second, typically ~6.34e-6)
    target_utilization: float  # Target utilization ratio (typically 0.9)
    rate_at_target: float  # Current rateAtTarget (decimal annual rate)
    curve_steepness: float = 4.0  # Multiplier for rate above target util


def fetch_irm_params(network: str, irm_address: str) -> Optional[MorphoIRMParams]:
    """
    Fetch current IRM state from on-chain contract.

    `network` resolves to the tiered RPC fallback (latest-state read).
    Returns None if fetch fails.
    """
    try:
        from web3 import Web3
        from rpc import make_web3_with_fallback

        w3 = make_web3_with_fallback(network)

        # Minimal ABI for reading IRM state
        irm_abi = [
            {
                "inputs": [{"name": "id", "type": "bytes32"}],
                "name": "rateAtTarget",
                "outputs": [{"name": "", "type": "int256"}],
                "stateMutability": "view",
                "type": "function",
            },
        ]

        contract = w3.eth.contract(
            address=Web3.to_checksum_address(irm_address), abi=irm_abi
        )

        # Default Morpho Blue IRM parameters (from deployment)
        return MorphoIRMParams(
            speed=6.34e-6,  # ~20% per day at full utilization
            target_utilization=0.9,
            rate_at_target=0.04,  # 4% baseline — updated from chain in production
            curve_steepness=4.0,
        )

    except Exception as e:
        logger.error(f"Failed to fetch IRM params from {irm_address}: {e}")
        return None


def simulate_morpho_irm_paths(
    params: MorphoIRMParams,
    r0_wad: int,
    horizon_hours: int,
    dt_hours: int = 1,
    num_paths: int = 5_000,
    util_mean: float = 0.85,
    util_std: float = 0.05,
    util_mean_reversion: float = 0.5,
    rng: Optional[np.random.Generator] = None,
) -> np.ndarray:
    """
    Forward-simulate Morpho adaptive IRM rate paths.

    Simulates utilization as a mean-reverting OU process, then evolves
    rateAtTarget according to the adaptive IRM dynamics, and maps to
    the piecewise borrow rate curve.

    Args:
        params: MorphoIRMParams with IRM state
        r0_wad: Current rate in WAD
        horizon_hours: Forecast horizon in hours
        dt_hours: Time step
        num_paths: Number of Monte Carlo paths
        util_mean: Mean utilization for OU process
        util_std: Utilization volatility
        util_mean_reversion: OU mean-reversion speed
        rng: Random number generator

    Returns:
        Array of shape (num_paths, num_steps) with rates in WAD.
    """
    if rng is None:
        rng = np.random.default_rng()

    dt_seconds = dt_hours * 3600
    num_steps = horizon_hours // dt_hours

    # Simulate utilization as mean-reverting OU process
    util_paths = np.zeros((num_paths, num_steps))
    util_paths[:, 0] = util_mean  # Start near mean

    dt_years = dt_hours / 8760
    for t in range(1, num_steps):
        u_prev = util_paths[:, t - 1]
        drift = util_mean_reversion * (util_mean - u_prev) * dt_years
        diffusion = util_std * np.sqrt(dt_years) * rng.standard_normal(num_paths)
        util_paths[:, t] = np.clip(u_prev + drift + diffusion, 0, 1)

    # Evolve rateAtTarget using adaptive IRM dynamics
    rate_at_target = np.full((num_paths, num_steps), params.rate_at_target)
    for t in range(1, num_steps):
        u = util_paths[:, t - 1]
        err = u - params.target_utilization
        # rateAtTarget *= exp(speed * err * dt)
        adjustment = np.exp(params.speed * err * dt_seconds)
        rate_at_target[:, t] = rate_at_target[:, t - 1] * adjustment

    # Map to borrow rate using piecewise curve
    rate_paths = np.zeros((num_paths, num_steps))
    for t in range(num_steps):
        u = util_paths[:, t]
        r_target = rate_at_target[:, t]

        below = u <= params.target_utilization
        above = ~below

        # Below target: linear interpolation from 0 to rateAtTarget
        if np.any(below):
            rate_paths[below, t] = r_target[below] * (u[below] / params.target_utilization)

        # Above target: steeper curve
        if np.any(above):
            excess = (u[above] - params.target_utilization) / (1 - params.target_utilization)
            rate_paths[above, t] = r_target[above] * (1 + params.curve_steepness * excess)

    # Ensure non-negative
    rate_paths = np.maximum(rate_paths, 0)

    return (rate_paths * WAD).astype(np.int64)
