"""Phase 2 tests: continuous horizon fading, GARCH forward-step, VAR integration."""

import numpy as np
import pytest

from models.arima import ARIMAResult, GARCHResult, VARResult, fit_garch, fit_var, simulate_arima_paths
from models.cir import CIRParams
from models.ensemble import TenorForecast, run_ensemble
from models.regime import Regime, get_regime_weights

WAD = 1e18


class TestContinuousHorizonFading:
    def test_weights_sum_to_one_all_regimes_horizons(self):
        """Weights must sum to 1.0 for all regimes and horizons."""
        for regime in Regime:
            for h in [1, 7, 14, 15, 30, 60, 90, 180, 365]:
                weights = get_regime_weights(regime, h)
                total = sum(weights.values())
                assert abs(total - 1.0) < 1e-10, (
                    f"Weights don't sum to 1 for {regime}/{h}d: {weights} (total={total})"
                )

    def test_cir_monotonically_increasing(self):
        """CIR weight should monotonically increase with horizon."""
        for regime in Regime:
            prev_cir = 0.0
            for h in [1, 7, 14, 30, 60, 90, 180, 365]:
                weights = get_regime_weights(regime, h)
                assert weights["cir"] >= prev_cir - 1e-10, (
                    f"CIR not monotonic for {regime}: h={h}, cir={weights['cir']:.4f} < prev={prev_cir:.4f}"
                )
                prev_cir = weights["cir"]

    def test_arima_monotonically_decreasing(self):
        """ARIMA weight should monotonically decrease with horizon."""
        for regime in Regime:
            prev_arima = 1.0
            for h in [1, 7, 14, 30, 60, 90, 180, 365]:
                weights = get_regime_weights(regime, h)
                assert weights["arima"] <= prev_arima + 1e-10, (
                    f"ARIMA not monotonic for {regime}: h={h}, arima={weights['arima']:.4f} > prev={prev_arima:.4f}"
                )
                prev_arima = weights["arima"]

    def test_no_discontinuity_at_day_boundary(self):
        """No large jump between day 14 and 15 (was a bucket boundary)."""
        for regime in Regime:
            w14 = get_regime_weights(regime, 14)
            w15 = get_regime_weights(regime, 15)
            for model in ["cir", "arima", "structural"]:
                jump = abs(w15[model] - w14[model])
                assert jump < 0.05, (
                    f"Discontinuity at day 14/15 for {regime}/{model}: jump={jump:.4f}"
                )

    def test_crisis_cir_dominates_at_90d(self):
        """In crisis, CIR should dominate at 90-day horizon."""
        weights = get_regime_weights(Regime.CRISIS, 90)
        assert weights["cir"] > weights["arima"]
        assert weights["cir"] > weights["structural"]

    def test_trending_arima_leads_at_7d(self):
        """In trending, ARIMA should lead at short horizons."""
        weights = get_regime_weights(Regime.TRENDING, 7)
        assert weights["arima"] > weights["cir"]

    def test_all_weights_non_negative(self):
        """All weights should be non-negative."""
        for regime in Regime:
            for h in [1, 7, 14, 30, 60, 90, 180, 365]:
                weights = get_regime_weights(regime, h)
                for model, w in weights.items():
                    assert w >= 0, f"Negative weight for {regime}/{h}d/{model}: {w}"

    def test_var_model_weights_when_has_var(self):
        """When has_var=True, a 'var' key should be present and weights still sum to 1."""
        for regime in Regime:
            weights = get_regime_weights(regime, 30, has_var=True)
            assert "var" in weights
            assert weights["var"] > 0
            total = sum(weights.values())
            assert abs(total - 1.0) < 1e-10

    def test_four_model_weights_sum_to_one(self):
        """With VAR enabled, all 4 model weights must sum to 1."""
        weights = get_regime_weights(Regime.STABLE, 30, has_var=True)
        assert len(weights) == 4
        assert abs(sum(weights.values()) - 1.0) < 1e-10


class TestGARCHForwardStep:
    @pytest.fixture
    def synthetic_garch_data(self):
        """Generate synthetic rate data with volatility clustering."""
        rng = np.random.default_rng(42)
        n = 500
        rates = np.ones(n) * 0.05
        vol = 0.001
        for i in range(1, n):
            shock = rng.normal(0, vol)
            rates[i] = rates[i - 1] + shock
            vol = max(0.0005, 0.0001 + 0.3 * abs(shock) + 0.6 * vol)
        rates = np.maximum(rates, 0.001)
        return (rates * WAD).astype(np.int64)

    def test_scale_stored_and_positive(self, synthetic_garch_data):
        """fit_garch should store a positive scale value."""
        result = fit_garch(synthetic_garch_data)
        assert result is not None
        assert result.scale > 0

    def test_forward_stepped_paths_differ_from_constant(self, synthetic_garch_data):
        """Forward-stepped GARCH vol should produce different paths than constant vol."""
        garch_result = fit_garch(synthetic_garch_data)
        assert garch_result is not None

        arima_result = ARIMAResult(
            order=(1, 0, 0),
            aic=0.0,
            forecast_mean=np.ones(200) * 0.05,
            forecast_std=0.001,
        )

        rng1 = np.random.default_rng(123)
        paths_garch = simulate_arima_paths(arima_result, garch_result, int(0.05 * WAD), 200, 100, rng1)

        # Constant vol (no GARCH)
        rng2 = np.random.default_rng(123)
        paths_const = simulate_arima_paths(arima_result, None, int(0.05 * WAD), 200, 100, rng2)

        # Paths should differ due to different vol structure
        assert not np.array_equal(paths_garch, paths_const)

    def test_paths_non_negative(self, synthetic_garch_data):
        """All simulated paths should be non-negative."""
        garch_result = fit_garch(synthetic_garch_data)
        arima_result = ARIMAResult(
            order=(1, 0, 0), aic=0.0,
            forecast_mean=np.ones(100) * 0.05, forecast_std=0.001,
        )
        paths = simulate_arima_paths(arima_result, garch_result, int(0.05 * WAD), 100, 500)
        assert np.all(paths >= 0)

    def test_vol_converges_to_unconditional(self, synthetic_garch_data):
        """Forward GARCH variance should converge to unconditional variance."""
        result = fit_garch(synthetic_garch_data)
        assert result is not None

        persistence = result.alpha + result.beta
        if persistence < 1.0:
            scale = result.scale
            omega_raw = result.omega * (scale / 100) ** 2
            unconditional_var = omega_raw / (1 - persistence)

            # Forward-step 10000 steps
            h = float(result.conditional_vol[-1]) ** 2
            for _ in range(10000):
                h = omega_raw + persistence * h
            assert abs(h - unconditional_var) / max(unconditional_var, 1e-20) < 0.01


class TestVARIntegration:
    @pytest.fixture
    def correlated_rates(self):
        """Generate two correlated rate series."""
        rng = np.random.default_rng(42)
        n = 300
        r1 = np.cumsum(rng.normal(0, 0.001, n)) + 0.05
        r2 = 0.7 * r1 + 0.3 * (np.cumsum(rng.normal(0, 0.001, n)) + 0.04)
        r1 = np.maximum(r1, 0.001)
        r2 = np.maximum(r2, 0.001)
        return (r1 * WAD).astype(np.int64), (r2 * WAD).astype(np.int64)

    def test_fit_var_returns_var_result(self, correlated_rates):
        """fit_var should return VARResult with correct forecast shape."""
        r1, r2 = correlated_rates
        result = fit_var(r1, r2, forecast_steps=100)
        assert result is not None
        assert isinstance(result, VARResult)
        assert result.point_forecast.shape == (100, 2)
        assert result.residuals.shape[1] == 2
        assert len(result.residuals) > 0
        assert result.selected_lag >= 1

    def test_fit_var_rejects_short_series(self):
        """fit_var should return None for <50 points."""
        r1 = (np.ones(30) * 0.05 * WAD).astype(np.int64)
        r2 = (np.ones(30) * 0.04 * WAD).astype(np.int64)
        result = fit_var(r1, r2)
        assert result is None

    def test_ensemble_with_var_forecast(self, correlated_rates):
        """Ensemble should work with var_point_forecast provided."""
        r1, r2 = correlated_rates
        var_result = fit_var(r1, r2, forecast_steps=720)
        assert var_result is not None

        params = CIRParams(kappa=2.0, theta=0.05, sigma=0.1)
        forecasts = run_ensemble(
            r0_wad=int(0.05 * WAD),
            cir_params=params,
            arima_result=None,
            garch_result=None,
            structural_params=None,
            regime=Regime.STABLE,
            tenor_buckets=[30 * 86400],
            var_point_forecast=var_result.point_forecast[:, 0],
            var_residuals=var_result.residuals[:, 0],
        )
        assert len(forecasts) == 1
        assert forecasts[0].base_rate_wad > 0

    def test_var_path_expansion_shape(self, correlated_rates):
        """VARResult should contain valid forecast and residuals."""
        r1, r2 = correlated_rates
        var_result = fit_var(r1, r2, forecast_steps=720)
        assert var_result is not None

        assert var_result.point_forecast.shape[1] == 2
        assert np.all(np.isfinite(var_result.point_forecast))
        assert var_result.residuals.shape[1] == 2
        assert np.all(np.isfinite(var_result.residuals))
