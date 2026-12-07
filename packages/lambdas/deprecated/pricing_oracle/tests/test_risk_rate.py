"""Tests for risk rate computation and payload building."""

import numpy as np
import pytest

from config import MODEL_CONFIG
from models.cir import CIRParams
from models.ensemble import TenorForecast, apply_bias_correction, run_ensemble
from models.regime import Regime
from output.forecast import RiskRatePostPayload, build_risk_rate_payload

WAD = 1e18


class TestRiskRateComputation:
    def test_risk_rate_non_negative(self):
        """Risk rate should always be >= 0 regardless of distribution shape."""
        params = CIRParams(kappa=2.0, theta=0.05, sigma=0.1)
        forecasts = run_ensemble(
            r0_wad=int(0.05 * WAD),
            cir_params=params,
            arima_result=None,
            garch_result=None,
            structural_params=None,
            regime=Regime.STABLE,
            seed=42,
        )
        for f in forecasts:
            assert f.risk_rate_wad >= 0, f"risk_rate_wad={f.risk_rate_wad} < 0 at {f.tenor_seconds}s"

    def test_risk_rate_equals_ci_upper_minus_median(self):
        """When lp_win_rate_percentile == ci_upper_percentile, risk_rate ~ ci_upper - median."""
        params = CIRParams(kappa=2.0, theta=0.05, sigma=0.1)
        # Both default to 95.0
        assert MODEL_CONFIG.lp_win_rate_percentile == MODEL_CONFIG.ci_upper_percentile

        forecasts = run_ensemble(
            r0_wad=int(0.05 * WAD),
            cir_params=params,
            arima_result=None,
            garch_result=None,
            structural_params=None,
            regime=Regime.STABLE,
            seed=42,
        )
        for f in forecasts:
            expected = f.ci_upper_wad - f.base_rate_wad
            # Should match exactly since same percentile is computed
            assert abs(f.risk_rate_wad - expected) < int(0.0001 * WAD), \
                f"risk_rate={f.risk_rate_wad}, expected={expected}"

    def test_risk_rate_increases_with_volatility(self):
        """Higher sigma should produce higher risk rates (wider distribution)."""
        low_vol = run_ensemble(
            r0_wad=int(0.05 * WAD),
            cir_params=CIRParams(kappa=2.0, theta=0.05, sigma=0.05),
            arima_result=None, garch_result=None, structural_params=None,
            regime=Regime.STABLE, seed=42,
        )
        high_vol = run_ensemble(
            r0_wad=int(0.05 * WAD),
            cir_params=CIRParams(kappa=2.0, theta=0.05, sigma=0.20),
            arima_result=None, garch_result=None, structural_params=None,
            regime=Regime.STABLE, seed=42,
        )
        # Compare at same tenor (e.g., 90d)
        low_90d = next(f for f in low_vol if f.tenor_seconds == 90 * 86400)
        high_90d = next(f for f in high_vol if f.tenor_seconds == 90 * 86400)
        assert high_90d.risk_rate_wad > low_90d.risk_rate_wad

    def test_risk_rate_increases_with_tenor(self):
        """Longer tenors should generally have higher risk rates (more uncertainty)."""
        params = CIRParams(kappa=2.0, theta=0.05, sigma=0.1)
        forecasts = run_ensemble(
            r0_wad=int(0.05 * WAD),
            cir_params=params,
            arima_result=None, garch_result=None, structural_params=None,
            regime=Regime.STABLE, seed=42,
        )
        # 365d risk rate should be > 7d risk rate
        short = next(f for f in forecasts if f.tenor_seconds == 7 * 86400)
        long = next(f for f in forecasts if f.tenor_seconds == 365 * 86400)
        assert long.risk_rate_wad > short.risk_rate_wad

    def test_risk_rate_across_regimes(self):
        """Risk rate should be non-negative in all regimes."""
        params = CIRParams(kappa=2.0, theta=0.05, sigma=0.1)
        for regime in [Regime.STABLE, Regime.TRENDING, Regime.CRISIS]:
            forecasts = run_ensemble(
                r0_wad=int(0.05 * WAD),
                cir_params=params,
                arima_result=None, garch_result=None, structural_params=None,
                regime=regime, seed=42,
            )
            for f in forecasts:
                assert f.risk_rate_wad >= 0


class TestBiasCorrectionPreservesRiskRate:
    def test_risk_rate_unchanged_after_bias_correction(self):
        """Bias correction should not modify risk_rate_wad."""
        forecasts = [
            TenorForecast(
                tenor_seconds=7 * 86400,
                base_rate_wad=int(0.05 * WAD),
                ci_lower_wad=int(0.03 * WAD),
                ci_upper_wad=int(0.07 * WAD),
                std_dev_wad=int(0.01 * WAD),
                risk_rate_wad=int(0.02 * WAD),
            ),
            TenorForecast(
                tenor_seconds=90 * 86400,
                base_rate_wad=int(0.06 * WAD),
                ci_lower_wad=int(0.03 * WAD),
                ci_upper_wad=int(0.09 * WAD),
                std_dev_wad=int(0.015 * WAD),
                risk_rate_wad=int(0.03 * WAD),
            ),
        ]
        bias_history = [0.01, 0.02, -0.01, 0.005, 0.01, 0.008]
        corrected, applied, _ = apply_bias_correction(forecasts, bias_history)

        assert applied
        assert corrected[0].risk_rate_wad == int(0.02 * WAD)
        assert corrected[1].risk_rate_wad == int(0.03 * WAD)


class TestRiskRatePayload:
    def test_build_payload(self):
        """Payload builder should extract risk rates from forecasts."""
        forecasts = [
            TenorForecast(
                tenor_seconds=7 * 86400,
                base_rate_wad=int(0.05 * WAD),
                ci_lower_wad=int(0.03 * WAD),
                ci_upper_wad=int(0.07 * WAD),
                std_dev_wad=int(0.01 * WAD),
                risk_rate_wad=int(0.015 * WAD),
            ),
            TenorForecast(
                tenor_seconds=30 * 86400,
                base_rate_wad=int(0.05 * WAD),
                ci_lower_wad=int(0.02 * WAD),
                ci_upper_wad=int(0.08 * WAD),
                std_dev_wad=int(0.02 * WAD),
                risk_rate_wad=int(0.025 * WAD),
            ),
        ]

        payload = build_risk_rate_payload(forecasts, "0x1234567890abcdef", "test_market")

        assert isinstance(payload, RiskRatePostPayload)
        assert payload.oracle_address == "0x1234567890abcdef"
        assert payload.rate_name == "test_market"
        assert payload.tenors == [7 * 86400, 30 * 86400]
        assert payload.risk_rates == [int(0.015 * WAD), int(0.025 * WAD)]
        assert payload.timestamp  # non-empty

    def test_default_risk_rate_is_zero(self):
        """TenorForecast default risk_rate_wad should be 0."""
        f = TenorForecast(
            tenor_seconds=7 * 86400,
            base_rate_wad=int(0.05 * WAD),
            ci_lower_wad=int(0.03 * WAD),
            ci_upper_wad=int(0.07 * WAD),
            std_dev_wad=int(0.01 * WAD),
        )
        assert f.risk_rate_wad == 0
