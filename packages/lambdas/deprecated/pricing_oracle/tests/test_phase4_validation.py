"""Phase 4 tests: validation metrics, inverse-variance weighting, walk-forward backtest."""

import numpy as np
import pytest

from validation.metrics import (
    compute_ci_coverage,
    compute_mae,
    compute_model_weights_inverse_variance,
    compute_rmse,
)
from models.regime import Regime, get_regime_weights


class TestRMSE:
    def test_perfect_forecast(self):
        """RMSE should be 0 for perfect forecasts."""
        forecast = np.array([1.0, 2.0, 3.0])
        realized = np.array([1.0, 2.0, 3.0])
        assert compute_rmse(forecast, realized) == 0.0

    def test_known_value(self):
        """RMSE should match a known computation."""
        forecast = np.array([1.0, 2.0, 3.0])
        realized = np.array([1.1, 2.2, 2.7])
        # errors: 0.1, 0.2, -0.3; squared: 0.01, 0.04, 0.09; mean: 0.0467; sqrt: 0.216
        expected = np.sqrt(np.mean([0.01, 0.04, 0.09]))
        assert abs(compute_rmse(forecast, realized) - expected) < 1e-10

    def test_empty_returns_zero(self):
        """Empty arrays should return 0."""
        assert compute_rmse(np.array([]), np.array([])) == 0.0
        assert compute_rmse(np.array([1.0]), np.array([])) == 0.0

    def test_different_lengths(self):
        """Should handle arrays of different lengths by truncating."""
        forecast = np.array([1.0, 2.0, 3.0])
        realized = np.array([1.0, 2.0])
        # Only first 2 elements compared
        assert compute_rmse(forecast, realized) == 0.0


class TestMAE:
    def test_perfect_forecast(self):
        """MAE should be 0 for perfect forecasts."""
        forecast = np.array([1.0, 2.0, 3.0])
        realized = np.array([1.0, 2.0, 3.0])
        assert compute_mae(forecast, realized) == 0.0

    def test_known_value(self):
        """MAE should match known computation."""
        forecast = np.array([1.0, 2.0, 3.0])
        realized = np.array([1.1, 2.2, 2.7])
        expected = np.mean([0.1, 0.2, 0.3])
        assert abs(compute_mae(forecast, realized) - expected) < 1e-10

    def test_empty_returns_zero(self):
        """Empty arrays should return 0."""
        assert compute_mae(np.array([]), np.array([])) == 0.0


class TestCICoverage:
    def test_full_coverage(self):
        """100% coverage when all realized values within CI."""
        ci_lower = np.array([0.0, 0.0, 0.0])
        ci_upper = np.array([10.0, 10.0, 10.0])
        realized = np.array([5.0, 3.0, 7.0])
        assert compute_ci_coverage(ci_lower, ci_upper, realized) == 1.0

    def test_zero_coverage(self):
        """0% coverage when no realized values within CI."""
        ci_lower = np.array([5.0, 5.0, 5.0])
        ci_upper = np.array([6.0, 6.0, 6.0])
        realized = np.array([1.0, 2.0, 3.0])
        assert compute_ci_coverage(ci_lower, ci_upper, realized) == 0.0

    def test_partial_coverage(self):
        """Should compute correct partial coverage."""
        ci_lower = np.array([4.0, 4.0, 4.0, 4.0])
        ci_upper = np.array([6.0, 6.0, 6.0, 6.0])
        realized = np.array([5.0, 3.0, 5.5, 7.0])  # 2 of 4 within
        assert compute_ci_coverage(ci_lower, ci_upper, realized) == 0.5

    def test_empty_returns_zero(self):
        """Empty realized array should return 0."""
        assert compute_ci_coverage(np.array([1.0]), np.array([2.0]), np.array([])) == 0.0


class TestInverseVariance:
    def test_equal_errors_equal_weights(self):
        """Equal errors should produce equal weights."""
        errors = {"cir": 0.5, "arima": 0.5, "structural": 0.5}
        weights = compute_model_weights_inverse_variance(errors)
        for w in weights.values():
            assert abs(w - 1.0 / 3) < 1e-10

    def test_lower_error_higher_weight(self):
        """Model with lower error should get higher weight."""
        errors = {"cir": 0.1, "arima": 1.0, "structural": 0.5}
        weights = compute_model_weights_inverse_variance(errors)
        assert weights["cir"] > weights["structural"] > weights["arima"]

    def test_single_model_full_weight(self):
        """Single model should get weight 1.0."""
        errors = {"cir": 0.5}
        weights = compute_model_weights_inverse_variance(errors)
        assert weights["cir"] == 1.0

    def test_weights_sum_to_one(self):
        """Weights should sum to 1.0."""
        errors = {"cir": 0.2, "arima": 0.5, "structural": 0.3}
        weights = compute_model_weights_inverse_variance(errors)
        assert abs(sum(weights.values()) - 1.0) < 1e-10

    def test_empty_errors(self):
        """Empty error dict should return empty weights."""
        assert compute_model_weights_inverse_variance({}) == {}

    def test_zero_errors_filtered(self):
        """Zero or negative errors should be filtered out."""
        errors = {"cir": 0.5, "arima": 0.0, "structural": -0.1}
        weights = compute_model_weights_inverse_variance(errors)
        assert "arima" not in weights
        assert "structural" not in weights
        assert weights["cir"] == 1.0


class TestInverseVarianceBlending:
    def test_blended_weights_sum_to_one(self):
        """Regime weights with model errors blended should still sum to 1.0."""
        errors = {"cir": 0.1, "arima": 0.5, "structural": 0.3}
        weights = get_regime_weights(Regime.STABLE, 30, model_errors=errors)
        assert abs(sum(weights.values()) - 1.0) < 1e-10

    def test_blending_shifts_toward_best_model(self):
        """Blending should shift weight toward the model with lowest error."""
        errors = {"cir": 0.01, "arima": 1.0, "structural": 1.0}
        blended = get_regime_weights(Regime.STABLE, 30, model_errors=errors)
        unblended = get_regime_weights(Regime.STABLE, 30)
        # CIR should gain weight, ARIMA should lose weight
        assert blended["cir"] > unblended["cir"]

    def test_no_errors_unchanged(self):
        """Without model_errors, weights should be identical to unblended."""
        blended = get_regime_weights(Regime.STABLE, 30, model_errors=None)
        unblended = get_regime_weights(Regime.STABLE, 30)
        for k in unblended:
            assert abs(blended[k] - unblended[k]) < 1e-10
