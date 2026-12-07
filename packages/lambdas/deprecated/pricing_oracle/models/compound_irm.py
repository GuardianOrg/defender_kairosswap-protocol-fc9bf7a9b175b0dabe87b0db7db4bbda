"""
Compound V3 on-chain kink IRM parameter reader and structural model conversion.

Compound V3 uses a deterministic piecewise-linear interest rate model:
    if utilization <= kink:
        rate = base + slope_low * utilization
    else:
        rate = base + slope_low * kink + slope_high * (utilization - kink)

All rate volatility comes from utilization changes, not from adaptive curve dynamics.
This module reads the exact on-chain kink parameters and converts them into
UtilizationModelParams for the existing structural model simulator.
"""

import logging
from dataclasses import dataclass
from typing import Optional

import numpy as np
from web3 import Web3

from rpc import make_web3_with_fallback

from data.compound_rpc import COMET_ABI

logger = logging.getLogger(__name__)

SECONDS_PER_YEAR = 365 * 86400


@dataclass
class CompoundIRMParams:
    """On-chain Compound V3 kink IRM parameters (annualized)."""

    base_rate: float        # borrowPerSecondInterestRateBase (annualized decimal)
    slope_low: float        # borrowPerSecondInterestRateSlopeLow (annualized decimal)
    slope_high: float       # borrowPerSecondInterestRateSlopeHigh (annualized decimal)
    kink: float             # borrowKink (0-1 decimal)


def fetch_compound_irm_params(network: str, comet_address: str) -> Optional[CompoundIRMParams]:
    """
    Read on-chain kink parameters from the Comet contract.

    `network` resolves to the tiered RPC fallback (latest-state read).
    Returns CompoundIRMParams with annualized rates, or None if fetch fails.
    """
    try:
        w3 = make_web3_with_fallback(network)
        comet = w3.eth.contract(
            address=Web3.to_checksum_address(comet_address),
            abi=COMET_ABI,
        )

        base_per_sec = comet.functions.borrowPerSecondInterestRateBase().call()
        slope_low_per_sec = comet.functions.borrowPerSecondInterestRateSlopeLow().call()
        slope_high_per_sec = comet.functions.borrowPerSecondInterestRateSlopeHigh().call()
        kink_raw = comet.functions.borrowKink().call()

        # Convert per-second rates (scaled 1e18) to annualized decimals
        params = CompoundIRMParams(
            base_rate=base_per_sec * SECONDS_PER_YEAR / 1e18,
            slope_low=slope_low_per_sec * SECONDS_PER_YEAR / 1e18,
            slope_high=slope_high_per_sec * SECONDS_PER_YEAR / 1e18,
            kink=kink_raw / 1e18,
        )

        logger.info(
            f"Compound IRM params: base={params.base_rate:.4f}, "
            f"slope_low={params.slope_low:.4f}, slope_high={params.slope_high:.4f}, "
            f"kink={params.kink:.3f}"
        )

        return params

    except Exception as e:
        logger.error(f"Failed to fetch Compound IRM params from {comet_address}: {e}")
        return None


def compound_to_structural_params(
    irm: CompoundIRMParams,
    util_series: np.ndarray,
) -> "UtilizationModelParams":
    """
    Convert on-chain kink params into UtilizationModelParams for the existing
    structural model simulator.

    Key insight: instead of inferring slopes via regression (noisy), we know the
    exact rate function. Feed precise slopes to UtilizationModelParams, only
    calibrate utilization dynamics (OU mean-reversion) from data.
    """
    from models.structural import UtilizationModelParams

    util_mean = float(np.mean(util_series))
    util_std = float(np.std(util_series))

    # Estimate utilization mean reversion from autocorrelation
    util_mr = 0.5  # Default
    if len(util_series) > 10:
        util_changes = np.diff(util_series)
        util_centered = util_series[:-1] - util_mean
        if np.var(util_centered) > 0:
            util_mr = -float(np.corrcoef(util_changes, util_centered)[0, 1])
            util_mr = max(0.01, min(util_mr, 2.0))

    # Compute rate at kink point using exact IRM formula
    rate_at_kink = irm.base_rate + irm.slope_low * irm.kink

    params = UtilizationModelParams(
        util_mean=util_mean,
        util_std=util_std,
        util_mean_reversion=util_mr,
        rate_at_optimal=rate_at_kink,
        rate_slope_below=irm.slope_low,
        rate_slope_above=irm.slope_high,
        optimal_utilization=irm.kink,
    )

    logger.info(
        f"Compound → structural params: kink={irm.kink:.3f}, "
        f"rate_at_kink={rate_at_kink:.4f}, "
        f"slopes=[{irm.slope_low:.4f}, {irm.slope_high:.4f}], "
        f"util_mr={util_mr:.3f}"
    )

    return params
