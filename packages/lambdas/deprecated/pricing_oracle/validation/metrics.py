"""
Forecast validation metrics: RMSE, MAE, CI coverage, inverse-variance weighting.

Used by the backtesting module to evaluate model accuracy and compute
data-driven ensemble weights.
"""

import logging
from typing import Dict, List, Optional

import numpy as np

logger = logging.getLogger(__name__)


def compute_rmse(forecast: np.ndarray, realized: np.ndarray) -> float:
    """
    Root Mean Squared Error between forecast and realized values.

    Args:
        forecast: Predicted values
        realized: Actual observed values

    Returns RMSE (0 = perfect forecast).
    """
    if len(forecast) == 0 or len(realized) == 0:
        return 0.0
    n = min(len(forecast), len(realized))
    errors = forecast[:n] - realized[:n]
    return float(np.sqrt(np.mean(errors ** 2)))


def compute_mae(forecast: np.ndarray, realized: np.ndarray) -> float:
    """
    Mean Absolute Error between forecast and realized values.

    Args:
        forecast: Predicted values
        realized: Actual observed values

    Returns MAE (0 = perfect forecast).
    """
    if len(forecast) == 0 or len(realized) == 0:
        return 0.0
    n = min(len(forecast), len(realized))
    return float(np.mean(np.abs(forecast[:n] - realized[:n])))


def compute_ci_coverage(
    ci_lower: np.ndarray,
    ci_upper: np.ndarray,
    realized: np.ndarray,
) -> float:
    """
    Compute the fraction of realized values that fall within the confidence interval.

    Args:
        ci_lower: Lower bound of CI
        ci_upper: Upper bound of CI
        realized: Actual observed values

    Returns coverage ratio (0.0 to 1.0).
    """
    if len(realized) == 0:
        return 0.0
    n = min(len(ci_lower), len(ci_upper), len(realized))
    within = (realized[:n] >= ci_lower[:n]) & (realized[:n] <= ci_upper[:n])
    return float(np.mean(within))


def compute_directional_accuracy(
    forecast: np.ndarray,
    realized: np.ndarray,
    previous_realized: np.ndarray,
) -> float:
    """
    Compute directional accuracy: fraction of times the forecast correctly
    predicts whether the rate will go up or down relative to the previous value.

    Args:
        forecast: Predicted values at each evaluation point
        realized: Actual observed values at each evaluation point
        previous_realized: The realized value at forecast origin (before forecast horizon)

    Returns directional accuracy (0.0 to 1.0). 0.5 = random.
    """
    n = min(len(forecast), len(realized), len(previous_realized))
    if n == 0:
        return 0.0

    forecast_direction = np.sign(forecast[:n] - previous_realized[:n])
    realized_direction = np.sign(realized[:n] - previous_realized[:n])

    # Exclude flat periods (direction = 0) from accuracy calculation
    non_flat = realized_direction != 0
    if non_flat.sum() == 0:
        return 0.5  # No directional movement — undefined, return neutral

    correct = (forecast_direction[non_flat] == realized_direction[non_flat])
    return float(np.mean(correct))


def compute_tail_error(forecast: np.ndarray, realized: np.ndarray) -> float:
    """
    Compute the maximum single-window absolute error (tail error).

    Useful for identifying worst-case forecast failures.

    Args:
        forecast: Predicted values
        realized: Actual observed values

    Returns the maximum absolute error across all windows.
    """
    if len(forecast) == 0 or len(realized) == 0:
        return 0.0
    n = min(len(forecast), len(realized))
    return float(np.max(np.abs(forecast[:n] - realized[:n])))


def compute_model_weights_inverse_variance(
    model_errors: Dict[str, float],
) -> Dict[str, float]:
    """
    Compute inverse-variance ensemble weights from per-model RMSE values.

    Models with lower error get higher weight. Weight = (1/error^2) / sum(1/error^2).

    Args:
        model_errors: Dict mapping model name to RMSE (or other error metric).
                      Values must be positive.

    Returns dict of model_name -> weight (sums to 1.0).
    """
    # Filter to positive errors only
    valid = {k: v for k, v in model_errors.items() if v > 0}

    if not valid:
        return {}

    if len(valid) == 1:
        return {k: 1.0 for k in valid}

    inv_var = {k: 1.0 / (v ** 2) for k, v in valid.items()}
    total = sum(inv_var.values())
    return {k: v / total for k, v in inv_var.items()}
