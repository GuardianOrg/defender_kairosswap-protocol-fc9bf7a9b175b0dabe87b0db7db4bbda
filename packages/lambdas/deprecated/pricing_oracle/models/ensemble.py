"""
Ensemble model: combines CIR, ARIMA, and structural model paths
using regime-adaptive weights. Runs Monte Carlo simulation and
computes TWAR forecasts per tenor bucket.
"""

import logging
import math
from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple

import numpy as np

from config import MODEL_CONFIG, TENOR_BUCKETS_SECONDS, ProtocolType
from models.arima import ARIMAResult, GARCHResult, simulate_arima_paths
from models.cir import CIRParams, simulate_paths as cir_simulate
from models.morpho_irm import MorphoIRMParams, simulate_morpho_irm_paths
from models.regime import Regime, get_regime_weights
from models.staking_structural import StakingStructuralParams, simulate_staking_paths
from models.structural import UtilizationModelParams, simulate_paths as structural_simulate

logger = logging.getLogger(__name__)

WAD = 1e18
HOURS_PER_DAY = 24


@dataclass
class TenorForecast:
    """Forecast output for a single tenor bucket."""

    tenor_seconds: int
    base_rate_wad: int  # Median TWAR (WAD int256)
    ci_lower_wad: int  # 5th percentile (WAD int256)
    ci_upper_wad: int  # 95th percentile (WAD int256)
    std_dev_wad: int  # Standard deviation (WAD uint256)
    risk_rate_wad: int = 0  # LP risk premium spread (WAD uint256)


def compute_twar(paths_wad: np.ndarray, horizon_hours: int) -> np.ndarray:
    """
    Compute Time-Weighted Average Rate for each path over the horizon.

    TWAR = (1/T) * ∫₀ᵀ r(t) dt ≈ mean of hourly rates over [0, T]

    Args:
        paths_wad: (num_paths, num_steps) array of rates in WAD
        horizon_hours: Number of hours in the TWAR window

    Returns:
        Array of shape (num_paths,) with TWAR for each path in WAD
    """
    steps = min(horizon_hours, paths_wad.shape[1])
    return np.mean(paths_wad[:, :steps], axis=1).astype(np.int64)


def run_ensemble(
    r0_wad: int,
    cir_params: Optional[CIRParams],
    arima_result: Optional[ARIMAResult],
    garch_result: Optional[GARCHResult],
    structural_params: Optional[UtilizationModelParams],
    regime: Regime,
    tenor_buckets: List[int] = None,
    seed: int = 42,
    var_point_forecast: Optional[np.ndarray] = None,
    var_residuals: Optional[np.ndarray] = None,
    morpho_irm_params: Optional[MorphoIRMParams] = None,
    utilization: Optional[np.ndarray] = None,
    model_errors: Optional[Dict[str, float]] = None,
    protocol_type: str = ProtocolType.AAVE_V3,
    staking_structural_params: Optional[StakingStructuralParams] = None,
    num_paths_override: Optional[int] = None,
) -> List[TenorForecast]:
    """
    Run the full ensemble Monte Carlo simulation and compute TWAR per tenor.

    Steps:
    1. Generate paths from each model
    2. Weight-average paths based on regime
    3. Compute TWAR for each tenor bucket
    4. Extract statistics (median, CI, stddev)

    Args:
        r0_wad: Current rate in WAD
        cir_params: Calibrated CIR parameters (or None)
        arima_result: Fitted ARIMA result (or None)
        garch_result: Fitted GARCH result (or None)
        structural_params: Calibrated structural model (or None)
        regime: Current market regime
        tenor_buckets: List of tenor durations in seconds
        seed: Random seed for reproducibility
        protocol_type: Protocol type for model selection
        staking_structural_params: Calibrated staking model (ETH staking only)
        num_paths_override: Override MC path count (e.g. for staking)
    """
    if tenor_buckets is None:
        tenor_buckets = TENOR_BUCKETS_SECONDS

    config = MODEL_CONFIG
    rng = np.random.default_rng(seed)
    num_paths = num_paths_override if num_paths_override is not None else config.mc_num_paths

    # Determine max horizon needed
    max_tenor_hours = max(tenor_buckets) // 3600
    horizon_hours = max_tenor_hours

    logger.info(
        f"Running ensemble: {num_paths} paths, {horizon_hours}h horizon, "
        f"regime={regime.value}, r0={r0_wad/WAD*100:.2f}%"
    )

    # Generate paths from each available model
    model_paths: Dict[str, np.ndarray] = {}

    if cir_params is not None:
        try:
            cir_paths = cir_simulate(
                cir_params, r0_wad, horizon_hours,
                dt_hours=config.mc_dt_hours, num_paths=num_paths, rng=rng,
            )
            model_paths["cir"] = cir_paths
            logger.info(f"  CIR: {cir_paths.shape} paths generated")
        except Exception as e:
            logger.error(f"  CIR simulation failed: {e}")

    if arima_result is not None:
        try:
            arima_paths = simulate_arima_paths(
                arima_result, garch_result, r0_wad, horizon_hours,
                num_paths=num_paths, rng=rng,
            )
            model_paths["arima"] = arima_paths
            logger.info(f"  ARIMA: {arima_paths.shape} paths generated")
        except Exception as e:
            logger.error(f"  ARIMA simulation failed: {e}")

    if staking_structural_params is not None:
        try:
            staking_paths = simulate_staking_paths(
                staking_structural_params, r0_wad, num_paths, horizon_hours,
                dt_hours=config.mc_dt_hours, rng=rng,
            )
            model_paths["structural"] = staking_paths  # Uses structural slot
            logger.info(f"  Staking structural: {staking_paths.shape} paths generated (as structural)")
        except Exception as e:
            logger.error(f"  Staking structural simulation failed: {e}")
    elif morpho_irm_params is not None:
        try:
            util_mean = float(np.mean(utilization)) if utilization is not None and len(utilization) > 10 else 0.85
            util_std = float(np.std(utilization)) if utilization is not None and len(utilization) > 10 else 0.05
            irm_paths = simulate_morpho_irm_paths(
                morpho_irm_params, r0_wad, horizon_hours,
                dt_hours=config.mc_dt_hours, num_paths=num_paths,
                util_mean=util_mean, util_std=util_std, rng=rng,
            )
            model_paths["structural"] = irm_paths  # Replaces structural slot
            logger.info(f"  Morpho IRM: {irm_paths.shape} paths generated (as structural)")
        except Exception as e:
            logger.error(f"  Morpho IRM simulation failed: {e}")
    elif structural_params is not None:
        try:
            struct_paths = structural_simulate(
                structural_params, r0_wad, horizon_hours,
                dt_hours=config.mc_dt_hours, num_paths=num_paths, rng=rng,
            )
            model_paths["structural"] = struct_paths
            logger.info(f"  Structural: {struct_paths.shape} paths generated")
        except Exception as e:
            logger.error(f"  Structural simulation failed: {e}")

    if var_point_forecast is not None:
        try:
            var_steps = min(len(var_point_forecast), horizon_hours)
            var_mean = var_point_forecast[:var_steps]

            # Residual bootstrap when available, Gaussian fallback otherwise
            if var_residuals is not None and len(var_residuals) > 10:
                bootstrap_idx = rng.integers(0, len(var_residuals), size=(num_paths, var_steps))
                var_noise = var_residuals[bootstrap_idx]
                noise_label = "residual bootstrap"
            else:
                var_vol = max(np.std(np.diff(var_mean)) if len(var_mean) > 1 else 0.001, 1e-6)
                var_noise = rng.standard_normal((num_paths, var_steps)) * var_vol
                noise_label = "Gaussian"

            var_paths = var_mean[np.newaxis, :] + var_noise
            var_paths = np.maximum(var_paths, 0)

            # Pad to full horizon if needed
            if var_steps < horizon_hours:
                last_val = var_mean[-1]
                pad_vol = max(np.std(np.diff(var_mean)) if len(var_mean) > 1 else 0.001, 1e-6)
                pad = np.full((num_paths, horizon_hours - var_steps), last_val)
                pad += rng.standard_normal(pad.shape) * pad_vol
                pad = np.maximum(pad, 0)
                var_paths = np.concatenate([var_paths, pad], axis=1)

            var_paths_wad = (var_paths * WAD).astype(np.int64)
            model_paths["var"] = var_paths_wad
            logger.info(f"  VAR: {var_paths_wad.shape} paths generated ({noise_label})")
        except Exception as e:
            logger.error(f"  VAR path expansion failed: {e}")

    if not model_paths:
        logger.error("No model paths generated — falling back to flat forecast")
        return [
            TenorForecast(
                tenor_seconds=t,
                base_rate_wad=r0_wad,
                ci_lower_wad=r0_wad,
                ci_upper_wad=r0_wad,
                std_dev_wad=0,
            )
            for t in tenor_buckets
        ]

    # Per-step path blending: blend model paths at each timestep before computing TWAR.
    # This produces wider, more accurate CIs than per-model-TWAR blending because
    # it preserves cross-model variance within each path.
    max_steps = max(t // 3600 for t in tenor_buckets)
    blended_paths = np.zeros((num_paths, max_steps), dtype=np.float64)

    # Compute per-step blended paths using horizon-dependent weights
    # For efficiency, compute weights at a few representative horizons and interpolate
    weight_cache = {}
    for step in range(max_steps):
        horizon_days = max((step + 1) // HOURS_PER_DAY, 1)
        if horizon_days not in weight_cache:
            weight_cache[horizon_days] = get_regime_weights(
                regime, horizon_days, model_errors=model_errors, has_var="var" in model_paths,
            )
        weights = weight_cache[horizon_days]

        # Normalize to available models
        available_weight_sum = sum(weights.get(m, 0) for m in model_paths)
        if available_weight_sum == 0:
            available_weight_sum = 1.0

        for model_name, paths in model_paths.items():
            w = weights.get(model_name, 0) / available_weight_sum
            if w > 0 and step < paths.shape[1]:
                blended_paths[:, step] += w * paths[:, step].astype(np.float64)

    # Compute TWAR forecasts per tenor from blended paths
    forecasts = []
    for tenor_sec in tenor_buckets:
        tenor_hours = tenor_sec // 3600
        tenor_days = tenor_sec // 86400

        # TWAR from blended paths
        steps = min(tenor_hours, blended_paths.shape[1])
        twar_values = np.mean(blended_paths[:, :steps], axis=1)

        # Extract statistics
        median_twar = int(np.median(twar_values))
        ci_lower = int(np.percentile(twar_values, config.ci_lower_percentile))
        ci_upper = int(np.percentile(twar_values, config.ci_upper_percentile))
        std_dev = int(np.std(twar_values))

        # Risk rate: spread between LP win-rate percentile and median
        # Ensures LPs win the trade in X% of MC scenarios
        risk_percentile = int(np.percentile(twar_values, config.lp_win_rate_percentile))
        risk_rate = max(risk_percentile - median_twar, 0)

        forecast = TenorForecast(
            tenor_seconds=tenor_sec,
            base_rate_wad=median_twar,
            ci_lower_wad=ci_lower,
            ci_upper_wad=ci_upper,
            std_dev_wad=std_dev,
            risk_rate_wad=risk_rate,
        )

        forecasts.append(forecast)

        logger.info(
            f"  Tenor {tenor_days}d: rate={median_twar/WAD*100:.2f}%, "
            f"CI=[{ci_lower/WAD*100:.2f}%, {ci_upper/WAD*100:.2f}%], "
            f"std={std_dev/WAD*100:.3f}%, risk={risk_rate/WAD*100:.3f}%"
        )

    return forecasts


def apply_bias_correction(
    forecasts: List[TenorForecast],
    bias_history: List[float],
    min_observations: int = 5,
    dampening: float = 0.5,
    decay_days: float = 90.0,
) -> Tuple[List[TenorForecast], bool, float]:
    """
    Apply empirical bias correction to ensemble forecasts.

    Uses the historical signed error direction (predicted - actual) to shift
    forecasts in the opposite direction. Correction decays with tenor length
    and is dampened to prevent overcorrection oscillation.

    Args:
        forecasts: Raw ensemble forecasts
        bias_history: List of signed errors (positive = over-predicted)
        min_observations: Minimum history length to apply correction
        dampening: Correction strength multiplier (0-1)
        decay_days: Exponential time constant for tenor-dependent correction
            (at decay_days the correction is reduced to ~37% of its short-tenor value)

    Returns:
        (corrected_forecasts, was_applied, mean_bias)
    """
    if not bias_history or len(bias_history) < min_observations:
        return forecasts, False, 0.0

    # Recency-weighted mean: recent errors count more than older ones.
    # History is already capped to 20 entries (~10 days at 12h cadence).
    n = len(bias_history)
    rw = [math.exp(-i / 10) for i in range(n - 1, -1, -1)]  # newest = weight 1.0
    rw_sum = sum(rw)
    mean_bias = sum(h * w for h, w in zip(bias_history, rw)) / rw_sum

    corrected = []
    for f in forecasts:
        tenor_days = f.tenor_seconds / 86400
        decay = math.exp(-tenor_days / decay_days)
        correction_wad = int(mean_bias * WAD * dampening * decay)

        base = max(f.base_rate_wad - correction_wad, 0)
        ci_lo = max(f.ci_lower_wad - correction_wad, 0)
        ci_hi = max(f.ci_upper_wad - correction_wad, 0)
        # Preserve CI ordering after clamp
        ci_lo = min(ci_lo, base)
        ci_hi = max(ci_hi, base)

        corrected.append(TenorForecast(
            tenor_seconds=f.tenor_seconds,
            base_rate_wad=base,
            ci_lower_wad=ci_lo,
            ci_upper_wad=ci_hi,
            std_dev_wad=f.std_dev_wad,
            risk_rate_wad=f.risk_rate_wad,
        ))

    logger.info(
        f"Bias correction applied: mean_bias={mean_bias:.6f}, "
        f"dampened 7d correction={mean_bias * dampening * math.exp(-7 / decay_days) * 100:.4f}%"
    )

    return corrected, True, mean_bias
