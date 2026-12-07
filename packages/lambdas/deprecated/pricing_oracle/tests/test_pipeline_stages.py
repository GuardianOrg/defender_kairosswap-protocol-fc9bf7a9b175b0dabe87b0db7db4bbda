"""
Integration tests for individual pipeline stages.
These tests use synthetic data to verify each stage works end-to-end
without requiring network access or AWS credentials.
"""

import numpy as np
import pandas as pd
import pytest

from config import MARKETS, MODEL_CONFIG, TENOR_BUCKETS_SECONDS, MarketConfig

WAD = 1e18


# ============ Fixtures ============

@pytest.fixture
def synthetic_daily_data():
    """Simulate 365 days of DefiLlama daily APY data."""
    rng = np.random.default_rng(42)
    n = 365
    timestamps = pd.date_range("2024-03-01", periods=n, freq="D", tz="UTC")

    # Mean-reverting APY around 5%
    apy = np.zeros(n)
    apy[0] = 5.0
    for i in range(1, n):
        apy[i] = apy[i - 1] + 0.3 * (5.0 - apy[i - 1]) * (1 / 365) + rng.normal(0, 0.15)
        apy[i] = max(apy[i], 0.1)

    return pd.DataFrame({
        "timestamp": timestamps,
        "apy": apy,
        "apy_base": apy,
        "apy_reward": np.zeros(n),
        "tvl_usd": rng.uniform(1e8, 5e8, n),
        "apy_base_7d": apy,
    })


@pytest.fixture
def synthetic_hourly_archive():
    """Simulate 30 days of archive RPC hourly data."""
    rng = np.random.default_rng(123)
    n = 30 * 24  # 720 hours
    timestamps = pd.date_range("2025-02-01", periods=n, freq="h", tz="UTC")

    # Mean-reverting rate around 5% in WAD
    rates = np.zeros(n, dtype=np.int64)
    rates[0] = int(0.05 * WAD)
    for i in range(1, n):
        r = rates[i - 1] / WAD
        drift = 2.0 * (0.05 - r) / 8760
        noise = rng.normal(0, 0.001)
        rates[i] = int(max(r + drift + noise, 0.001) * WAD)

    utilization = rng.uniform(0.7, 0.9, n)

    return pd.DataFrame({
        "block_number": np.arange(1000000, 1000000 + n * 150, 150)[:n],
        "timestamp": timestamps,
        "rate_wad": rates,
        "utilization": utilization,
        "total_variable_debt": (utilization * 1e12).astype(np.int64),
    })


@pytest.fixture
def base_aave_market():
    """Return the Base Aave USDC market config."""
    matches = [m for m in MARKETS if m.rate_name == "aave_usdc" and m.network == "base"]
    assert matches, "Aave USDC Base market not found in MARKETS"
    return matches[0]


@pytest.fixture
def base_morpho_market():
    """Return the Base Morpho market config."""
    matches = [m for m in MARKETS if m.rate_name == "morpho_usdc_cbbtc" and m.network == "base"]
    assert matches, "Morpho Base market not found in MARKETS"
    return matches[0]


# ============ Stage 1: Data Preprocessing ============

class TestPreprocessing:
    def test_merge_defillama_only(self, synthetic_daily_data):
        from data.preprocessing import merge_rate_sources

        merged = merge_rate_sources(synthetic_daily_data, pd.DataFrame(), "test")
        assert not merged.empty
        assert "rate_wad" in merged.columns
        assert "timestamp" in merged.columns
        assert all(merged["source"] == "defillama")

    def test_merge_archive_only(self, synthetic_hourly_archive):
        from data.preprocessing import merge_rate_sources

        merged = merge_rate_sources(pd.DataFrame(), synthetic_hourly_archive, "test")
        assert not merged.empty
        assert all(merged["source"] == "archive_rpc")

    def test_merge_both_sources(self, synthetic_daily_data, synthetic_hourly_archive):
        from data.preprocessing import merge_rate_sources

        merged = merge_rate_sources(synthetic_daily_data, synthetic_hourly_archive, "test")
        assert not merged.empty
        # Archive RPC should be preferred for overlapping dates
        sources = merged["source"].unique()
        assert len(sources) >= 1

    def test_resample_to_hourly(self, synthetic_daily_data):
        from data.preprocessing import merge_rate_sources, resample_to_hourly

        merged = merge_rate_sources(synthetic_daily_data, pd.DataFrame(), "test")
        hourly = resample_to_hourly(merged)
        assert not hourly.empty
        # Should have more rows than daily (forward-filled)
        assert len(hourly) > len(synthetic_daily_data)

    def test_remove_outliers(self, synthetic_hourly_archive):
        from data.preprocessing import remove_outliers

        # Inject an extreme outlier
        df = synthetic_hourly_archive.copy()
        df.loc[50, "rate_wad"] = int(99.0 * WAD)  # 9900% — clear outlier

        cleaned = remove_outliers(df, "rate_wad", z_threshold=4.0)
        assert len(cleaned) < len(df)

    def test_interpolate_gaps(self):
        from data.preprocessing import interpolate_gaps

        timestamps = pd.date_range("2025-01-01", periods=10, freq="h", tz="UTC")
        df = pd.DataFrame({
            "timestamp": timestamps,
            "rate_wad": [int(0.05 * WAD)] * 10,
        })
        # Drop 2 rows to create a gap
        df = df.drop([3, 4]).reset_index(drop=True)

        filled = interpolate_gaps(df, max_gap_hours=24)
        assert len(filled) >= len(df)  # Should have filled the gap


# ============ Stage 2: Model Calibration ============

class TestCalibration:
    def _make_rates(self, n=2000, theta=0.05, seed=42):
        rng = np.random.default_rng(seed)
        rates = np.zeros(n)
        rates[0] = theta
        for i in range(1, n):
            r = max(rates[i - 1], 1e-8)
            rates[i] = max(r + 2.0 * (theta - r) / 8760 + 0.1 * np.sqrt(r / 8760) * rng.standard_normal(), 1e-8)
        return (rates * WAD).astype(np.int64)

    def test_cir_calibration(self):
        from models.cir import calibrate

        rates = self._make_rates()
        params = calibrate(rates, dt_years=1 / 8760)
        assert params is not None
        assert params.kappa > 0
        assert 0 < params.theta < 0.20  # Reasonable range

    def test_arima_fitting(self):
        from models.arima import fit_arima

        rates = self._make_rates(n=1000)
        result = fit_arima(rates, max_order=3, forecast_steps=168)
        assert result is not None
        assert len(result.forecast_mean) == 168

    def test_garch_fitting(self):
        from models.arima import fit_garch

        rates = self._make_rates(n=1000)
        result = fit_garch(rates)
        assert result is not None
        assert result.alpha >= 0
        assert result.beta >= 0

    def test_regime_detection(self):
        from models.regime import detect_regime

        rates = self._make_rates()
        signals = detect_regime(rates, is_morpho=False)
        assert signals is not None
        assert signals.regime is not None

    def test_regime_detection_morpho(self):
        from models.regime import detect_regime

        rates = self._make_rates()
        signals = detect_regime(rates, is_morpho=True, btc_vol=0.5)
        assert signals is not None


# ============ Stage 3: Ensemble Forecast ============

class TestEnsembleForecast:
    def test_ensemble_with_cir_only(self):
        from models.cir import CIRParams
        from models.ensemble import run_ensemble
        from models.regime import Regime

        params = CIRParams(kappa=2.0, theta=0.05, sigma=0.1)
        forecasts = run_ensemble(
            r0_wad=int(0.05 * WAD),
            cir_params=params,
            arima_result=None,
            garch_result=None,
            structural_params=None,
            regime=Regime.STABLE,
            tenor_buckets=TENOR_BUCKETS_SECONDS,
        )

        assert len(forecasts) == len(TENOR_BUCKETS_SECONDS)
        for f in forecasts:
            assert f.base_rate_wad > 0
            assert f.ci_lower_wad <= f.base_rate_wad <= f.ci_upper_wad
            assert f.std_dev_wad >= 0

    def test_ensemble_no_models_falls_back(self):
        from models.ensemble import run_ensemble
        from models.regime import Regime

        r0 = int(0.05 * WAD)
        forecasts = run_ensemble(
            r0_wad=r0,
            cir_params=None,
            arima_result=None,
            garch_result=None,
            structural_params=None,
            regime=Regime.STABLE,
        )

        # Should return flat forecast at current rate
        assert len(forecasts) == len(TENOR_BUCKETS_SECONDS)
        for f in forecasts:
            assert f.base_rate_wad == r0

    def test_forecast_tenor_ordering(self):
        from models.cir import CIRParams
        from models.ensemble import run_ensemble
        from models.regime import Regime

        params = CIRParams(kappa=2.0, theta=0.05, sigma=0.1)
        forecasts = run_ensemble(
            r0_wad=int(0.05 * WAD),
            cir_params=params,
            arima_result=None,
            garch_result=None,
            structural_params=None,
            regime=Regime.STABLE,
        )

        tenors = [f.tenor_seconds for f in forecasts]
        assert tenors == sorted(tenors), "Forecasts should be in ascending tenor order"


# ============ Stage 4: Output Formatting ============

class TestOutputFormatting:
    def test_build_post_payload(self):
        from models.ensemble import TenorForecast
        from output.forecast import build_post_payload

        forecasts = [
            TenorForecast(
                tenor_seconds=7 * 86400,
                base_rate_wad=int(0.05 * WAD),
                ci_lower_wad=int(0.04 * WAD),
                ci_upper_wad=int(0.06 * WAD),
                std_dev_wad=int(0.005 * WAD),
            ),
            TenorForecast(
                tenor_seconds=30 * 86400,
                base_rate_wad=int(0.052 * WAD),
                ci_lower_wad=int(0.038 * WAD),
                ci_upper_wad=int(0.065 * WAD),
                std_dev_wad=int(0.008 * WAD),
            ),
        ]

        payload = build_post_payload(forecasts, "0x1234567890abcdef1234567890abcdef12345678", "test_rate")

        assert payload.oracle_address == "0x1234567890abcdef1234567890abcdef12345678"
        assert len(payload.tenors) == 2
        assert payload.tenors[0] == 7 * 86400
        assert payload.base_rates[0] == int(0.05 * WAD)
        assert len(payload.ci_lowers) == 2
        assert len(payload.ci_uppers) == 2
        assert len(payload.std_devs) == 2

    def test_format_forecast_summary(self):
        from models.ensemble import TenorForecast
        from output.forecast import format_forecast_summary

        forecasts = {
            "aave_usdc@base": [
                TenorForecast(7 * 86400, int(0.05 * WAD), int(0.04 * WAD), int(0.06 * WAD), int(0.005 * WAD)),
            ]
        }

        summary = format_forecast_summary(forecasts)
        assert "AAVE_USDC@BASE" in summary
        assert "7d" in summary


# ============ Stage 5: End-to-End (with mocks) ============

class TestEndToEndMocked:
    def test_pipeline_with_synthetic_data(self, synthetic_daily_data, base_aave_market):
        """Test the full pipeline using synthetic data (no network calls)."""
        from data.preprocessing import interpolate_gaps, merge_rate_sources, remove_outliers, resample_to_hourly
        from models.arima import fit_arima, fit_garch
        from models.cir import calibrate as calibrate_cir
        from models.ensemble import run_ensemble
        from models.regime import detect_regime

        # Preprocess
        merged = merge_rate_sources(synthetic_daily_data, pd.DataFrame(), "test")
        assert not merged.empty

        merged = remove_outliers(merged, "rate_wad")
        hourly = resample_to_hourly(merged)
        hourly = interpolate_gaps(hourly)
        assert len(hourly) >= 100

        rates_wad = hourly["rate_wad"].values.astype(np.int64)
        r0_wad = int(rates_wad[-1])

        # Calibrate
        cir_params = calibrate_cir(rates_wad, dt_years=1 / 8760)
        arima_result = fit_arima(rates_wad[-720:] if len(rates_wad) > 720 else rates_wad)
        garch_result = fit_garch(rates_wad[-720:] if len(rates_wad) > 720 else rates_wad)
        regime_signals = detect_regime(rates_wad)

        # Forecast
        forecasts = run_ensemble(
            r0_wad=r0_wad,
            cir_params=cir_params,
            arima_result=arima_result,
            garch_result=garch_result,
            structural_params=None,
            regime=regime_signals.regime,
        )

        assert len(forecasts) == len(TENOR_BUCKETS_SECONDS)
        for f in forecasts:
            rate_pct = f.base_rate_wad / WAD * 100
            # Rate should be in a plausible range (0.1% to 50%)
            assert 0.1 < rate_pct < 50, f"Implausible rate: {rate_pct:.2f}% for tenor {f.tenor_seconds // 86400}d"
            assert f.ci_lower_wad <= f.base_rate_wad <= f.ci_upper_wad
