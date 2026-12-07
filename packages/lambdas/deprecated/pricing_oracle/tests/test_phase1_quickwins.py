"""Phase 1 tests: USDC supply delta, forecast serialization, drift detection, circuit breakers."""

import numpy as np
import pytest

from config import ORACLE_MAX_RATE_WAD, ORACLE_MIN_RATE_WAD
from models.ensemble import TenorForecast
from models.regime import Regime, detect_regime
from monitoring.tracker import (
    check_forecast_drift,
    deserialize_forecasts,
    serialize_forecasts,
)
from output.forecast import validate_forecasts

WAD = 1e18


def _make_forecast(tenor_days, base_pct, ci_lower_pct=None, ci_upper_pct=None, std_pct=0.5):
    """Helper to create a TenorForecast from percentages."""
    base = int(base_pct / 100 * WAD)
    ci_lower = int((ci_lower_pct or base_pct - 1) / 100 * WAD)
    ci_upper = int((ci_upper_pct or base_pct + 1) / 100 * WAD)
    std = int(std_pct / 100 * WAD)
    return TenorForecast(
        tenor_seconds=tenor_days * 86400,
        base_rate_wad=base,
        ci_lower_wad=ci_lower,
        ci_upper_wad=ci_upper,
        std_dev_wad=std,
    )


class TestUsdcSupplyDelta:
    def test_negative_delta_increases_composite(self):
        """A large USDC supply decrease should increase the composite score."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)

        no_delta = detect_regime(rates_wad, usdc_supply_delta=None)
        negative_delta = detect_regime(rates_wad, usdc_supply_delta=-0.10)

        assert negative_delta.composite_score > no_delta.composite_score

    def test_positive_delta_no_signal(self):
        """Positive USDC supply change (growth) should add zero signal."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)

        no_delta = detect_regime(rates_wad, usdc_supply_delta=None)
        positive_delta = detect_regime(rates_wad, usdc_supply_delta=0.05)

        # Positive delta should add no signal (signal floors at 0)
        assert abs(positive_delta.composite_score - no_delta.composite_score) < 1e-10

    def test_zero_prev_supply_no_crash(self):
        """With usdc_supply_delta=0, no signal should be added."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)
        result = detect_regime(rates_wad, usdc_supply_delta=0.0)
        assert result.usdc_supply_delta == 0.0

    def test_delta_stored_in_signals(self):
        """The usdc_supply_delta should be stored in RegimeSignals."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)
        result = detect_regime(rates_wad, usdc_supply_delta=-0.05)
        assert result.usdc_supply_delta == -0.05


class TestForecastSerialization:
    def test_round_trip_identity(self):
        """Serializing then deserializing should return equivalent forecasts."""
        forecasts = [
            _make_forecast(7, 5.0),
            _make_forecast(30, 6.0),
            _make_forecast(90, 7.0),
        ]

        serialized = serialize_forecasts(forecasts)
        deserialized = deserialize_forecasts(serialized)

        assert deserialized is not None
        assert len(deserialized) == len(forecasts)
        for orig, restored in zip(forecasts, deserialized):
            assert orig.tenor_seconds == restored.tenor_seconds
            assert orig.base_rate_wad == restored.base_rate_wad
            assert orig.ci_lower_wad == restored.ci_lower_wad
            assert orig.ci_upper_wad == restored.ci_upper_wad
            assert orig.std_dev_wad == restored.std_dev_wad

    def test_wad_values_stored_as_strings(self):
        """WAD values should be stored as strings to avoid JSON precision loss."""
        forecasts = [_make_forecast(30, 5.0)]
        serialized = serialize_forecasts(forecasts)

        f = serialized["forecasts"][0]
        assert isinstance(f["base_rate_wad"], str)
        assert isinstance(f["ci_lower_wad"], str)
        assert isinstance(f["ci_upper_wad"], str)
        assert isinstance(f["std_dev_wad"], str)

    def test_empty_input_returns_none(self):
        """Deserializing None or empty dict should return None."""
        assert deserialize_forecasts(None) is None
        assert deserialize_forecasts({}) is None

    def test_invalid_data_returns_none(self):
        """Deserializing malformed data should return None, not crash."""
        assert deserialize_forecasts({"forecasts": [{"bad": "data"}]}) is None


class TestForecastDriftDetection:
    def test_no_drift_within_threshold(self):
        """Less than 100bp change should produce no warnings."""
        prev = [_make_forecast(30, 5.0)]
        new = [_make_forecast(30, 5.5)]  # +50bp

        warnings = check_forecast_drift("test", new, prev)
        assert len(warnings) == 0

    def test_drift_detected_above_threshold(self):
        """More than 100bp change should produce a warning."""
        prev = [_make_forecast(30, 5.0)]
        new = [_make_forecast(30, 7.0)]  # +200bp

        warnings = check_forecast_drift("test", new, prev)
        assert len(warnings) == 1

    def test_no_previous_returns_empty(self):
        """If no previous forecast exists, no drift should be reported."""
        new = [_make_forecast(30, 5.0)]
        warnings = check_forecast_drift("test", new, None)
        assert warnings == []

    def test_warning_contains_tenor(self):
        """Drift warning message should include tenor information."""
        prev = [_make_forecast(90, 5.0)]
        new = [_make_forecast(90, 8.0)]  # +300bp

        warnings = check_forecast_drift("test", new, prev)
        assert len(warnings) == 1
        assert "90d" in warnings[0]


class TestForecastValidation:
    def test_valid_forecasts_pass(self):
        """Well-formed forecasts should produce no errors."""
        forecasts = [_make_forecast(30, 5.0), _make_forecast(90, 6.0)]
        errors = validate_forecasts(forecasts)
        assert errors == []

    def test_inverted_ci_fails(self):
        """ci_lower > base_rate should fail validation."""
        f = TenorForecast(
            tenor_seconds=30 * 86400,
            base_rate_wad=int(0.05 * WAD),
            ci_lower_wad=int(0.06 * WAD),  # higher than base
            ci_upper_wad=int(0.07 * WAD),
            std_dev_wad=int(0.01 * WAD),
        )
        errors = validate_forecasts([f])
        assert len(errors) >= 1
        assert "ci_lower" in errors[0]

    def test_negative_stddev_fails(self):
        """Negative std_dev should fail validation."""
        f = TenorForecast(
            tenor_seconds=30 * 86400,
            base_rate_wad=int(0.05 * WAD),
            ci_lower_wad=int(0.04 * WAD),
            ci_upper_wad=int(0.06 * WAD),
            std_dev_wad=-1,
        )
        errors = validate_forecasts([f])
        assert any("std_dev" in e for e in errors)

    def test_rate_below_min_fails(self):
        """Rate below ORACLE_MIN_RATE_WAD should fail."""
        f = TenorForecast(
            tenor_seconds=30 * 86400,
            base_rate_wad=ORACLE_MIN_RATE_WAD - 1,
            ci_lower_wad=ORACLE_MIN_RATE_WAD - 2,
            ci_upper_wad=int(0.05 * WAD),
            std_dev_wad=int(0.01 * WAD),
        )
        errors = validate_forecasts([f])
        assert any("below min" in e for e in errors)

    def test_rate_above_max_fails(self):
        """Rate above ORACLE_MAX_RATE_WAD should fail."""
        f = TenorForecast(
            tenor_seconds=30 * 86400,
            base_rate_wad=ORACLE_MAX_RATE_WAD + 1,
            ci_lower_wad=int(0.05 * WAD),
            ci_upper_wad=ORACLE_MAX_RATE_WAD + 2,
            std_dev_wad=int(0.01 * WAD),
        )
        errors = validate_forecasts([f])
        assert any("above max" in e for e in errors)

    def test_empty_list_passes(self):
        """Empty forecast list should pass validation."""
        errors = validate_forecasts([])
        assert errors == []
