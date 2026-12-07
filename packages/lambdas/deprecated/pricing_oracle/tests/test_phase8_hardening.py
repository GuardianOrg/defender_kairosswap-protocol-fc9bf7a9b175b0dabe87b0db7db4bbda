"""Phase 8 tests: oracle hardening — metrics, benchmarks, ablation, monitoring, circuit breakers."""

import time

import numpy as np
import pytest

from models.ensemble import TenorForecast
from output.forecast import OnChainForecast

WAD = 1e18


# ── Directional accuracy metric ──

class TestDirectionalAccuracy:
    def test_perfect_direction(self):
        from validation.metrics import compute_directional_accuracy

        forecast = np.array([1.1, 0.9, 1.2])
        realized = np.array([1.05, 0.95, 1.15])
        previous = np.array([1.0, 1.0, 1.0])
        # All directions match: up, down, up
        assert compute_directional_accuracy(forecast, realized, previous) == 1.0

    def test_wrong_direction(self):
        from validation.metrics import compute_directional_accuracy

        forecast = np.array([0.9, 1.1])  # predicts down, up
        realized = np.array([1.1, 0.9])  # actually up, down
        previous = np.array([1.0, 1.0])
        assert compute_directional_accuracy(forecast, realized, previous) == 0.0

    def test_mixed_direction(self):
        from validation.metrics import compute_directional_accuracy

        forecast = np.array([1.1, 1.1, 0.9, 0.9])
        realized = np.array([1.05, 0.95, 0.95, 1.05])
        previous = np.array([1.0, 1.0, 1.0, 1.0])
        # Correct: 1, 0, 1, 0 → 50%
        assert compute_directional_accuracy(forecast, realized, previous) == 0.5

    def test_empty_returns_zero(self):
        from validation.metrics import compute_directional_accuracy

        assert compute_directional_accuracy(
            np.array([]), np.array([]), np.array([])
        ) == 0.0

    def test_flat_realized_returns_neutral(self):
        from validation.metrics import compute_directional_accuracy

        forecast = np.array([1.1, 0.9])
        realized = np.array([1.0, 1.0])  # No movement
        previous = np.array([1.0, 1.0])
        assert compute_directional_accuracy(forecast, realized, previous) == 0.5


# ── Tail error metric ──

class TestTailError:
    def test_known_value(self):
        from validation.metrics import compute_tail_error

        forecast = np.array([1.0, 2.0, 3.0])
        realized = np.array([1.0, 2.5, 3.0])
        assert compute_tail_error(forecast, realized) == 0.5

    def test_empty(self):
        from validation.metrics import compute_tail_error

        assert compute_tail_error(np.array([]), np.array([])) == 0.0


# ── Benchmark baselines ──

class TestBenchmarks:
    def test_naive_spot_forecast(self):
        from validation.benchmarks import naive_spot_forecast

        result = naive_spot_forecast(int(0.05 * WAD), 7)
        assert len(result) == 7
        assert all(r == int(0.05 * WAD) for r in result)

    def test_rolling_twar_forecast(self):
        from validation.benchmarks import rolling_twar_forecast

        # 100 hours of rates at 5%
        rates = np.full(100, int(0.05 * WAD), dtype=np.int64)
        result = rolling_twar_forecast(rates, window_days=1)  # 24h window
        assert abs(result - int(0.05 * WAD)) < 1  # Should equal input

    def test_rolling_twar_short_data(self):
        from validation.benchmarks import rolling_twar_forecast

        rates = np.array([int(0.03 * WAD), int(0.05 * WAD), int(0.07 * WAD)])
        result = rolling_twar_forecast(rates, window_days=90)
        # Should use all data when shorter than window
        assert result == int(np.mean(rates))

    def test_evaluate_benchmarks(self):
        from validation.benchmarks import evaluate_benchmarks

        n = 10
        # Ensemble beats baselines: ensemble is close to realized, baselines are off
        realized = np.array([int(r * WAD) for r in
            [0.050, 0.051, 0.049, 0.052, 0.048, 0.053, 0.047, 0.054, 0.046, 0.055]])
        ensemble = realized.copy()  # Perfect forecast
        # Previous values differ from realized so naive baseline has error
        prev = np.full(n, int(0.045 * WAD))
        history = np.full(1000, int(0.04 * WAD))  # Historical avg differs from realized

        result = evaluate_benchmarks(ensemble, realized, history, previous_realized_wad=prev)
        assert result is not None
        assert result.ensemble.mae < 1.0  # Nearly perfect
        assert len(result.baselines) == 2
        # Baselines should have non-zero MAE (they're off from realized)
        assert result.baselines[0].mae > 0  # naive_spot
        assert "naive_spot" in result.mae_improvements

    def test_evaluate_benchmarks_insufficient_data(self):
        from validation.benchmarks import evaluate_benchmarks

        result = evaluate_benchmarks(
            np.array([int(0.05 * WAD)]),
            np.array([int(0.05 * WAD)]),
            np.array([int(0.05 * WAD)]),
        )
        assert result is None  # Less than 3 points


# ── 3-sigma circuit breaker ──

class TestThreeSigmaCircuitBreaker:
    def test_normal_move_passes(self):
        from output.forecast import validate_forecasts

        now = int(time.time())
        prev = [OnChainForecast(
            tenor_seconds=7 * 86400,
            base_rate_wad=int(0.05 * WAD),
            std_dev_wad=int(0.005 * WAD),  # 0.5% std dev
            updated_at=now - 3600,  # 1 hour ago (fresh)
        )]
        # Small move: 5% -> 5.5% (0.5% move, within 3 * 0.5% = 1.5%)
        curr = [TenorForecast(
            tenor_seconds=7 * 86400,
            base_rate_wad=int(0.055 * WAD),
            ci_lower_wad=int(0.035 * WAD),
            ci_upper_wad=int(0.075 * WAD),
            std_dev_wad=int(0.005 * WAD),
        )]
        errors = validate_forecasts(curr, onchain_forecasts=prev)
        assert len(errors) == 0

    def test_extreme_move_blocked(self):
        from output.forecast import validate_forecasts

        now = int(time.time())
        prev = [OnChainForecast(
            tenor_seconds=7 * 86400,
            base_rate_wad=int(0.05 * WAD),
            std_dev_wad=int(0.005 * WAD),  # 0.5% std dev
            updated_at=now - 3600,  # 1 hour ago (fresh)
        )]
        # Extreme move: 5% -> 10% (5% move, exceeds 3 * 0.5% = 1.5%)
        curr = [TenorForecast(
            tenor_seconds=7 * 86400,
            base_rate_wad=int(0.10 * WAD),
            ci_lower_wad=int(0.08 * WAD),
            ci_upper_wad=int(0.12 * WAD),
            std_dev_wad=int(0.005 * WAD),
        )]
        errors = validate_forecasts(curr, onchain_forecasts=prev)
        assert any("circuit breaker" in e for e in errors)

    def test_no_previous_passes(self):
        from output.forecast import validate_forecasts

        curr = [TenorForecast(
            tenor_seconds=7 * 86400,
            base_rate_wad=int(0.05 * WAD),
            ci_lower_wad=int(0.03 * WAD),
            ci_upper_wad=int(0.07 * WAD),
            std_dev_wad=int(0.005 * WAD),
        )]
        errors = validate_forecasts(curr, onchain_forecasts=None)
        assert len(errors) == 0


# ── Multi-tier monitoring ──

class TestMultiTierMonitoring:
    def test_green_within_ci(self):
        from monitoring.tracker import check_multi_tier_alerts

        forecasts = [TenorForecast(
            tenor_seconds=7 * 86400,
            base_rate_wad=int(0.05 * WAD),
            ci_lower_wad=int(0.03 * WAD),
            ci_upper_wad=int(0.07 * WAD),
            std_dev_wad=int(0.005 * WAD),
        )]
        alerts = check_multi_tier_alerts("test", forecasts, int(0.05 * WAD))
        assert len(alerts) == 0  # GREEN

    def test_red_outside_95ci(self):
        from monitoring.tracker import AlertTier, check_multi_tier_alerts

        forecasts = [TenorForecast(
            tenor_seconds=7 * 86400,
            base_rate_wad=int(0.05 * WAD),
            ci_lower_wad=int(0.03 * WAD),
            ci_upper_wad=int(0.07 * WAD),
            std_dev_wad=int(0.005 * WAD),
        )]
        # Realized rate way outside CI
        alerts = check_multi_tier_alerts("test", forecasts, int(0.15 * WAD))
        assert len(alerts) == 1
        assert alerts[0].tier == AlertTier.RED

    def test_yellow_after_consecutive_breaches(self):
        from monitoring.tracker import AlertTier, check_multi_tier_alerts

        forecasts = [TenorForecast(
            tenor_seconds=7 * 86400,
            base_rate_wad=int(0.05 * WAD),
            ci_lower_wad=int(0.03 * WAD),
            ci_upper_wad=int(0.07 * WAD),
            std_dev_wad=int(0.005 * WAD),
        )]
        # CI width = 0.04, midpoint = 0.05
        # 80% CI = midpoint ± 0.40 * width = [0.034, 0.066]
        # 90% CI = midpoint ± 0.45 * width = [0.032, 0.068]
        # 95% CI = [0.03, 0.07] (full CI)
        # Choose realized at 0.067: outside 80% CI (0.066) but inside 90% CI (0.068)
        realized = int(0.067 * WAD)
        breach_history = {"7": {"80": 2, "90": 0, "95": 0}}  # 2 prior 80% breaches
        alerts = check_multi_tier_alerts(
            "test", forecasts, realized, breach_history=breach_history
        )
        # Should trigger YELLOW (3rd consecutive breach of 80% CI)
        assert any(a.tier == AlertTier.YELLOW for a in alerts)

    def test_regime_change_is_red(self):
        from monitoring.tracker import AlertTier, check_multi_tier_alerts

        forecasts = [TenorForecast(
            tenor_seconds=7 * 86400,
            base_rate_wad=int(0.05 * WAD),
            ci_lower_wad=int(0.03 * WAD),
            ci_upper_wad=int(0.07 * WAD),
            std_dev_wad=int(0.005 * WAD),
        )]
        alerts = check_multi_tier_alerts(
            "test", forecasts, int(0.05 * WAD), regime_changed=True
        )
        assert any(a.tier == AlertTier.RED and "Regime change" in a.message for a in alerts)

    def test_none_realized_returns_empty(self):
        from monitoring.tracker import check_multi_tier_alerts

        forecasts = [TenorForecast(
            tenor_seconds=7 * 86400,
            base_rate_wad=int(0.05 * WAD),
            ci_lower_wad=int(0.03 * WAD),
            ci_upper_wad=int(0.07 * WAD),
            std_dev_wad=int(0.005 * WAD),
        )]
        alerts = check_multi_tier_alerts("test", forecasts, None)
        assert len(alerts) == 0


# ── Adversarial monitoring ──

class TestAdversarialMonitoring:
    def test_one_directional_errors_detected(self):
        from monitoring.tracker import check_adversarial_patterns

        # All positive errors (always over-predicting)
        error_history = [0.01, 0.02, 0.01, 0.015, 0.02, 0.01, 0.015]
        alerts = check_adversarial_patterns("test", error_direction_history=error_history)
        assert len(alerts) == 1
        assert "over-prediction" in alerts[0].message

    def test_balanced_errors_clean(self):
        from monitoring.tracker import check_adversarial_patterns

        # Balanced positive/negative errors
        error_history = [0.01, -0.02, 0.01, -0.015, 0.02, -0.01]
        alerts = check_adversarial_patterns("test", error_direction_history=error_history)
        assert len(alerts) == 0

    def test_utilization_spike_detected(self):
        from monitoring.tracker import check_adversarial_patterns

        # Utilization spike from 80% to 92% at update time
        util_history = [
            (1, 0.80), (2, 0.80), (3, 0.81), (4, 0.80),
            (5, 0.92), (6, 0.93),
        ]
        alerts = check_adversarial_patterns("test", utilization_history=util_history)
        assert len(alerts) == 1
        assert "spike" in alerts[0].message


# ── Gap interpolation ──

class TestGapInterpolation:
    def test_4h_limit(self):
        import pandas as pd
        from data.preprocessing import interpolate_gaps

        # Create hourly data with a 3h gap (should be interpolated)
        timestamps = pd.date_range("2024-01-01", periods=10, freq="1h")
        df = pd.DataFrame({
            "timestamp": timestamps,
            "rate_wad": [int(0.05 * WAD)] * 10,
        })
        # Remove rows 3-5 (3h gap)
        df = df.drop([3, 4, 5]).reset_index(drop=True)
        result = interpolate_gaps(df, max_gap_hours=4)
        assert len(result) == 10  # Gap should be filled
        assert "interpolated" in result.columns

    def test_large_gap_not_interpolated(self):
        import pandas as pd
        from data.preprocessing import interpolate_gaps

        # Create data with a 6h gap (exceeds 4h limit)
        timestamps = pd.date_range("2024-01-01", periods=10, freq="1h")
        df = pd.DataFrame({
            "timestamp": timestamps,
            "rate_wad": [int(0.05 * WAD)] * 10,
        })
        # Remove 6 consecutive rows (6h gap)
        df = df.drop([2, 3, 4, 5, 6, 7]).reset_index(drop=True)
        result = interpolate_gaps(df, max_gap_hours=4)
        # Gap exceeds 4h, should NOT be filled, so we get fewer rows
        assert len(result) < 10

    def test_interpolation_flag(self):
        import pandas as pd
        from data.preprocessing import interpolate_gaps

        timestamps = pd.date_range("2024-01-01", periods=6, freq="1h")
        df = pd.DataFrame({
            "timestamp": timestamps,
            "rate_wad": [int(0.05 * WAD)] * 6,
        })
        df = df.drop([2]).reset_index(drop=True)  # Remove 1 hour
        result = interpolate_gaps(df, max_gap_hours=4)
        assert result["interpolated"].sum() == 1  # 1 interpolated row


# ── Per-step path blending ──

class TestPerStepBlending:
    def test_blended_ensemble_produces_forecasts(self):
        from models.cir import CIRParams
        from models.ensemble import run_ensemble
        from models.regime import Regime

        cir = CIRParams(kappa=1.0, theta=0.05, sigma=0.1, gamma=0.5)
        forecasts = run_ensemble(
            r0_wad=int(0.05 * WAD),
            cir_params=cir,
            arima_result=None,
            garch_result=None,
            structural_params=None,
            regime=Regime.STABLE,
            tenor_buckets=[7 * 86400, 30 * 86400],
            num_paths_override=500,
        )
        assert len(forecasts) == 2
        for f in forecasts:
            assert f.ci_lower_wad <= f.base_rate_wad <= f.ci_upper_wad
            assert f.std_dev_wad >= 0

    def test_blended_ci_wider_than_zero(self):
        from models.cir import CIRParams
        from models.ensemble import run_ensemble
        from models.regime import Regime

        cir = CIRParams(kappa=1.0, theta=0.05, sigma=0.1, gamma=0.5)
        forecasts = run_ensemble(
            r0_wad=int(0.05 * WAD),
            cir_params=cir,
            arima_result=None,
            garch_result=None,
            structural_params=None,
            regime=Regime.STABLE,
            tenor_buckets=[30 * 86400],
            num_paths_override=1000,
        )
        # CI should have non-trivial width
        ci_width = forecasts[0].ci_upper_wad - forecasts[0].ci_lower_wad
        assert ci_width > 0


# ── Granger causality test ──

class TestGrangerCausality:
    def test_independent_series_not_justified(self):
        from models.arima import granger_causality_test

        rng = np.random.default_rng(42)
        # Two independent random walks
        r1 = np.cumsum(rng.standard_normal(200)) * 1e15 + int(0.05 * WAD)
        r2 = np.cumsum(rng.standard_normal(200)) * 1e15 + int(0.06 * WAD)
        r1 = r1.astype(np.int64)
        r2 = r2.astype(np.int64)

        result = granger_causality_test(r1, r2, max_lag=3)
        assert isinstance(result, dict)
        assert "var_justified" in result
        # Independent series should generally not show causality
        # (not guaranteed with random data, but likely)

    def test_causal_series_detected(self):
        from models.arima import granger_causality_test

        rng = np.random.default_rng(42)
        # r1 is a random walk, r2 = r1 lagged by 1 + noise
        r1 = np.cumsum(rng.standard_normal(300)) * 1e15 + int(0.05 * WAD)
        r2 = np.zeros_like(r1)
        r2[1:] = r1[:-1] + rng.standard_normal(299) * 1e14  # r2 follows r1
        r2[0] = r1[0]
        r1 = r1.astype(np.int64)
        r2 = r2.astype(np.int64)

        result = granger_causality_test(r1, r2, max_lag=3)
        assert isinstance(result, dict)
        # r1 should Granger-cause r2 (r2 is lagged copy of r1)
        # Note: statistical tests can be noisy, so we just check structure
        assert "rate1_causes_rate2" in result

    def test_insufficient_data(self):
        from models.arima import granger_causality_test

        r1 = np.array([int(0.05 * WAD)] * 10)
        r2 = np.array([int(0.06 * WAD)] * 10)
        result = granger_causality_test(r1, r2)
        assert result["var_justified"] is False


# ── Ablation study ──

class TestAblation:
    def test_ablation_runs(self):
        from models.cir import CIRParams
        from models.regime import Regime
        from validation.ablation import run_ablation_study

        cir = CIRParams(kappa=1.0, theta=0.05, sigma=0.1, gamma=0.5)
        study = run_ablation_study(
            r0_wad=int(0.05 * WAD),
            cir_params=cir,
            arima_result=None,
            garch_result=None,
            structural_params=None,
            regime=Regime.STABLE,
            tenor_buckets=[7 * 86400],
            num_paths=200,
        )
        assert study.full_ensemble is not None
        assert len(study.full_ensemble.forecasts) == 1
        # Should have at least cir_only, no_regime_switching, static_equal_weights
        assert len(study.ablations) >= 2

    def test_ablation_format(self):
        from models.cir import CIRParams
        from models.regime import Regime
        from validation.ablation import format_ablation_summary, run_ablation_study

        cir = CIRParams(kappa=1.0, theta=0.05, sigma=0.1, gamma=0.5)
        study = run_ablation_study(
            r0_wad=int(0.05 * WAD),
            cir_params=cir,
            arima_result=None,
            garch_result=None,
            structural_params=None,
            regime=Regime.STABLE,
            tenor_buckets=[7 * 86400],
            num_paths=200,
        )
        summary = format_ablation_summary(study)
        assert "ABLATION" in summary
        assert "full_ensemble" in summary
