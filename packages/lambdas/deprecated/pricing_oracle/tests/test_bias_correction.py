"""Tests for empirical bias correction on ensemble forecasts."""

import math

import numpy as np
import pytest

from models.ensemble import TenorForecast, apply_bias_correction

WAD = 1e18


def _make_forecast(tenor_days: int, rate_pct: float = 5.0) -> TenorForecast:
    """Helper to create a TenorForecast at a given rate."""
    rate = int(rate_pct / 100 * WAD)
    return TenorForecast(
        tenor_seconds=tenor_days * 86400,
        base_rate_wad=rate,
        ci_lower_wad=int((rate_pct - 1.0) / 100 * WAD),
        ci_upper_wad=int((rate_pct + 1.0) / 100 * WAD),
        std_dev_wad=int(0.005 * WAD),
    )


class TestBiasCorrection:
    def test_positive_bias_lowers_forecast(self):
        """Positive bias history (over-prediction) should lower forecasts."""
        forecasts = [_make_forecast(7)]
        bias_history = [0.005] * 10  # 0.5% mean over-prediction

        corrected, applied, mean_bias = apply_bias_correction(forecasts, bias_history)

        assert applied
        assert mean_bias == pytest.approx(0.005)
        assert corrected[0].base_rate_wad < forecasts[0].base_rate_wad
        assert corrected[0].ci_lower_wad < forecasts[0].ci_lower_wad
        assert corrected[0].ci_upper_wad < forecasts[0].ci_upper_wad

    def test_negative_bias_raises_forecast(self):
        """Negative bias history (under-prediction) should raise forecasts."""
        forecasts = [_make_forecast(7)]
        bias_history = [-0.005] * 10  # 0.5% mean under-prediction

        corrected, applied, _ = apply_bias_correction(forecasts, bias_history)

        assert applied
        assert corrected[0].base_rate_wad > forecasts[0].base_rate_wad

    def test_insufficient_data_no_correction(self):
        """Fewer than min_observations should skip correction."""
        forecasts = [_make_forecast(7)]
        bias_history = [0.005] * 3

        corrected, applied, mean_bias = apply_bias_correction(
            forecasts, bias_history, min_observations=5,
        )

        assert not applied
        assert mean_bias == 0.0
        assert corrected[0].base_rate_wad == forecasts[0].base_rate_wad

    def test_empty_history_no_correction(self):
        """Empty bias history should skip correction."""
        forecasts = [_make_forecast(7)]
        corrected, applied, _ = apply_bias_correction(forecasts, [])
        assert not applied

    def test_correction_decays_with_tenor(self):
        """Shorter tenors should receive larger corrections than longer tenors."""
        bias_history = [0.01] * 10
        f_7d = [_make_forecast(7)]
        f_365d = [_make_forecast(365)]

        corr_7d, _, _ = apply_bias_correction(f_7d, bias_history)
        corr_365d, _, _ = apply_bias_correction(f_365d, bias_history)

        shift_7d = abs(f_7d[0].base_rate_wad - corr_7d[0].base_rate_wad)
        shift_365d = abs(f_365d[0].base_rate_wad - corr_365d[0].base_rate_wad)

        assert shift_7d > shift_365d

    def test_dampening_limits_correction(self):
        """Correction should be less than the full mean bias."""
        forecasts = [_make_forecast(7)]
        bias_history = [0.01] * 10  # 1% mean bias

        corrected, _, mean_bias = apply_bias_correction(
            forecasts, bias_history, dampening=0.5,
        )

        actual_shift = abs(forecasts[0].base_rate_wad - corrected[0].base_rate_wad)
        full_shift = abs(int(mean_bias * WAD))  # Undampened, no decay

        assert actual_shift < full_shift

    def test_std_dev_unchanged(self):
        """Bias correction should not alter std_dev_wad."""
        forecasts = [_make_forecast(7), _make_forecast(30), _make_forecast(90)]
        bias_history = [0.005] * 10

        corrected, _, _ = apply_bias_correction(forecasts, bias_history)

        for orig, corr in zip(forecasts, corrected):
            assert corr.std_dev_wad == orig.std_dev_wad

    def test_ci_width_preserved(self):
        """CI band width should be unchanged (shift is uniform)."""
        forecasts = [_make_forecast(30)]
        bias_history = [0.008] * 10

        corrected, _, _ = apply_bias_correction(forecasts, bias_history)

        orig_width = forecasts[0].ci_upper_wad - forecasts[0].ci_lower_wad
        corr_width = corrected[0].ci_upper_wad - corrected[0].ci_lower_wad

        assert corr_width == orig_width

    def test_all_tenors_corrected(self):
        """All tenor forecasts should be corrected when bias exists."""
        forecasts = [_make_forecast(d) for d in [7, 14, 30, 60, 90, 180, 365]]
        bias_history = [0.003] * 10

        corrected, applied, _ = apply_bias_correction(forecasts, bias_history)

        assert applied
        assert len(corrected) == len(forecasts)
        for orig, corr in zip(forecasts, corrected):
            assert corr.base_rate_wad < orig.base_rate_wad
