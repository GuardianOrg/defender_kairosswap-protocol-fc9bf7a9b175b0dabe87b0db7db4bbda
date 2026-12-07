"""
Benchmark baselines for forecast evaluation.

Implements naive and rolling-TWAR baselines to verify the ensemble
achieves meaningful improvement (spec requires >= 20% MAE reduction).
"""

import logging
from dataclasses import dataclass
from typing import Dict, List, Optional

import numpy as np

from validation.metrics import compute_directional_accuracy, compute_mae, compute_rmse

logger = logging.getLogger(__name__)

WAD = 1e18


@dataclass
class BenchmarkResult:
    """Result of a single benchmark evaluation."""

    name: str
    mae: float
    rmse: float
    directional_accuracy: float


@dataclass
class BenchmarkComparison:
    """Comparison of ensemble forecast against baselines."""

    ensemble: BenchmarkResult
    baselines: List[BenchmarkResult]
    mae_improvements: Dict[str, float]  # baseline_name -> % MAE improvement


def naive_spot_forecast(
    current_rate_wad: int,
    num_horizons: int,
) -> np.ndarray:
    """
    Naive baseline: forecast = current spot rate held flat for all horizons.

    This is the simplest possible forecast — just assume rates don't change.
    Any useful model should beat this significantly.

    Args:
        current_rate_wad: Current rate in WAD
        num_horizons: Number of forecast horizons to produce

    Returns array of shape (num_horizons,) with constant rate in WAD.
    """
    return np.full(num_horizons, current_rate_wad, dtype=np.int64)


def rolling_twar_forecast(
    rates_wad: np.ndarray,
    window_days: int = 90,
    hours_per_day: int = 24,
) -> int:
    """
    Rolling TWAR baseline: forecast = time-weighted average of the last N days.

    A simple historical-average baseline. Uses a 90-day rolling window by default.

    Args:
        rates_wad: Historical hourly rate series in WAD
        window_days: Number of days for the rolling window
        hours_per_day: Hours per day (for hourly data = 24)

    Returns the rolling TWAR value in WAD.
    """
    window_hours = window_days * hours_per_day
    if len(rates_wad) < window_hours:
        # Use all available data if less than window
        return int(np.mean(rates_wad))

    return int(np.mean(rates_wad[-window_hours:]))


def evaluate_benchmarks(
    ensemble_forecasts_wad: np.ndarray,
    realized_wad: np.ndarray,
    rates_history_wad: np.ndarray,
    previous_realized_wad: Optional[np.ndarray] = None,
) -> Optional[BenchmarkComparison]:
    """
    Evaluate ensemble forecasts against naive and rolling-TWAR baselines.

    Args:
        ensemble_forecasts_wad: Ensemble forecast values in WAD (one per eval point)
        realized_wad: Realized rate values in WAD (one per eval point)
        rates_history_wad: Full historical rate series for computing rolling TWAR
        previous_realized_wad: Realized rates at forecast origins (for directional accuracy)

    Returns BenchmarkComparison or None if insufficient data.
    """
    n = min(len(ensemble_forecasts_wad), len(realized_wad))
    if n < 3:
        logger.warning(f"Insufficient data for benchmark comparison ({n} points)")
        return None

    ensemble_fc = ensemble_forecasts_wad[:n].astype(float)
    realized = realized_wad[:n].astype(float)

    if previous_realized_wad is None:
        previous_realized_wad = realized  # fallback — directional accuracy will be ~0.5

    prev = previous_realized_wad[:n].astype(float)

    # Ensemble metrics
    ensemble_result = BenchmarkResult(
        name="ensemble",
        mae=compute_mae(ensemble_fc, realized),
        rmse=compute_rmse(ensemble_fc, realized),
        directional_accuracy=compute_directional_accuracy(ensemble_fc, realized, prev),
    )

    baselines = []
    mae_improvements = {}

    # Naive spot baseline: use last known rate before each forecast
    naive_fc = prev.copy()  # "just hold current rate"
    naive_result = BenchmarkResult(
        name="naive_spot",
        mae=compute_mae(naive_fc, realized),
        rmse=compute_rmse(naive_fc, realized),
        directional_accuracy=compute_directional_accuracy(naive_fc, realized, prev),
    )
    baselines.append(naive_result)
    if naive_result.mae > 0:
        mae_improvements["naive_spot"] = (
            (naive_result.mae - ensemble_result.mae) / naive_result.mae * 100
        )

    # Rolling 90d TWAR baseline
    twar_90d = rolling_twar_forecast(rates_history_wad, window_days=90)
    twar_fc = np.full(n, float(twar_90d))
    twar_result = BenchmarkResult(
        name="rolling_90d_twar",
        mae=compute_mae(twar_fc, realized),
        rmse=compute_rmse(twar_fc, realized),
        directional_accuracy=compute_directional_accuracy(twar_fc, realized, prev),
    )
    baselines.append(twar_result)
    if twar_result.mae > 0:
        mae_improvements["rolling_90d_twar"] = (
            (twar_result.mae - ensemble_result.mae) / twar_result.mae * 100
        )

    logger.info(
        f"Benchmark comparison: ensemble MAE={ensemble_result.mae:.6f}, "
        f"naive MAE={naive_result.mae:.6f} ({mae_improvements.get('naive_spot', 0):.1f}% improvement), "
        f"TWAR-90d MAE={twar_result.mae:.6f} ({mae_improvements.get('rolling_90d_twar', 0):.1f}% improvement)"
    )

    return BenchmarkComparison(
        ensemble=ensemble_result,
        baselines=baselines,
        mae_improvements=mae_improvements,
    )
