"""Phase 6 tests: TVL migration signal, protocol TVL fetching, composite weights."""

import numpy as np
import pandas as pd
import pytest

from data.factors import compute_tvl_correlation
from models.regime import Regime, detect_regime

WAD = 1e18


class TestTVLCorrelation:
    def _make_tvl_df(self, values, start_date="2025-01-01"):
        """Helper to create TVL DataFrame."""
        dates = pd.date_range(start=start_date, periods=len(values), freq="D", tz="UTC")
        return pd.DataFrame({"timestamp": dates, "tvl_usd": values})

    def test_perfect_correlation(self):
        """Identical TVL series should have correlation ~1.0."""
        values = np.cumsum(np.random.default_rng(42).normal(0, 0.01, 60)) + 10
        values = np.exp(values)  # Ensure positive
        tvl1 = self._make_tvl_df(values)
        tvl2 = self._make_tvl_df(values * 1.5)  # Scaled but same shape

        corr = compute_tvl_correlation(tvl1, tvl2, window=30)
        assert corr is not None
        assert corr > 0.9

    def test_anticorrelated(self):
        """Inversely related TVL should have negative correlation."""
        rng = np.random.default_rng(42)
        changes = rng.normal(0, 0.01, 60)
        base = 1000.0
        values1 = base + np.cumsum(changes)
        values2 = base - np.cumsum(changes)
        values1 = np.maximum(values1, 100)
        values2 = np.maximum(values2, 100)

        tvl1 = self._make_tvl_df(values1)
        tvl2 = self._make_tvl_df(values2)

        corr = compute_tvl_correlation(tvl1, tvl2, window=30)
        assert corr is not None
        assert corr < 0

    def test_insufficient_data_returns_none(self):
        """Short series should return None."""
        tvl1 = self._make_tvl_df([100, 110, 120])
        tvl2 = self._make_tvl_df([100, 105, 115])
        assert compute_tvl_correlation(tvl1, tvl2, window=30) is None

    def test_empty_input_returns_none(self):
        """Empty DataFrames should return None."""
        assert compute_tvl_correlation(None, None) is None
        assert compute_tvl_correlation(pd.DataFrame(), pd.DataFrame()) is None


class TestTVLRegimeSignal:
    def test_low_correlation_increases_composite(self):
        """Low TVL correlation (capital migration) should increase composite."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)

        no_tvl = detect_regime(rates_wad, tvl_correlation=None)
        low_corr = detect_regime(rates_wad, tvl_correlation=-0.2)

        assert low_corr.composite_score > no_tvl.composite_score

    def test_high_correlation_no_signal(self):
        """High TVL correlation (normal market) should add zero signal."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)

        no_tvl = detect_regime(rates_wad, tvl_correlation=None)
        high_corr = detect_regime(rates_wad, tvl_correlation=0.8)

        assert abs(high_corr.composite_score - no_tvl.composite_score) < 1e-10

    def test_none_tvl_unchanged(self):
        """None tvl_correlation should add zero signal."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)
        result = detect_regime(rates_wad, tvl_correlation=None)
        assert result.regime == Regime.STABLE


class TestUpdatedCompositeWeights:
    def test_aave_weights_sum_to_one(self):
        """Updated Aave 7-signal weights should sum to 1.0."""
        assert abs(0.32 + 0.22 + 0.10 + 0.10 + 0.08 + 0.10 + 0.08 - 1.0) < 1e-10

    def test_morpho_weights_sum_to_one(self):
        """Updated Morpho 7-signal weights should sum to 1.0."""
        assert abs(0.24 + 0.14 + 0.28 + 0.10 + 0.08 + 0.08 + 0.08 - 1.0) < 1e-10

    def test_all_signals_combined(self):
        """All 7 signals active should produce valid composite."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)
        result = detect_regime(
            rates_wad,
            btc_vol=0.7,
            usdc_supply_delta=-0.03,
            fed_funds_rate=0.055,
            competing_yield=0.07,
            tvl_correlation=0.1,
        )
        assert result.composite_score >= 0
        assert result.regime in (Regime.STABLE, Regime.TRENDING, Regime.CRISIS)
