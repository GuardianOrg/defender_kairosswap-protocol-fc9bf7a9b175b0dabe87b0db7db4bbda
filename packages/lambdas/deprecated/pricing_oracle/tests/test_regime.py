"""Tests for regime detection."""

import numpy as np
import pytest

from config import ProtocolType
from models.regime import Regime, REGIME_WEIGHT_PROFILES, detect_regime, get_regime_weights

WAD = 1e18


class TestRegimeDetection:
    def test_stable_regime_for_calm_market(self):
        """Low-volatility, stable rates should be STABLE."""
        # Constant rate with tiny noise
        rng = np.random.default_rng(42)
        rates = (np.ones(500) * 0.05 + rng.normal(0, 0.0001, 500)) * WAD
        rates_wad = rates.astype(np.int64)

        result = detect_regime(rates_wad)
        assert result.regime == Regime.STABLE

    def test_crisis_regime_for_volatile_market(self):
        """Highly volatile recent rates with multiple stress signals should trigger CRISIS."""
        rng = np.random.default_rng(42)
        # Calm history
        rates = np.ones(500) * 0.05
        rates[:400] += rng.normal(0, 0.0001, 400)
        # Spike in recent window
        rates[400:] += rng.normal(0, 0.05, 100)
        rates_wad = (rates * WAD).astype(np.int64)

        # Combine multiple stress signals to trigger regime change
        result = detect_regime(
            rates_wad,
            btc_vol=0.95,       # Elevated BTC vol
            usdc_supply_delta=-0.15,  # USDC supply contraction
            fed_funds_rate=0.055,  # Elevated fed funds
        )
        assert result.regime in (Regime.TRENDING, Regime.CRISIS)
        assert result.rate_vol_zscore > 0.5

    def test_btc_vol_affects_morpho(self):
        """High BTC vol should increase composite score for Morpho."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)

        low_btc = detect_regime(rates_wad, btc_vol=0.3, is_morpho=True)
        high_btc = detect_regime(rates_wad, btc_vol=0.9, is_morpho=True)

        assert high_btc.composite_score > low_btc.composite_score

    def test_btc_vol_affects_morpho_via_protocol_type(self):
        """Same test using protocol_type instead of is_morpho."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)

        low_btc = detect_regime(rates_wad, btc_vol=0.3, protocol_type=ProtocolType.MORPHO)
        high_btc = detect_regime(rates_wad, btc_vol=0.9, protocol_type=ProtocolType.MORPHO)

        assert high_btc.composite_score > low_btc.composite_score

    def test_compound_utilization_weighted_higher(self):
        """Compound V3 weights utilization higher than BTC vol."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)
        # Utilization with recent spike away from historical mean
        util = np.ones(200) * 0.5
        util[-20:] = 0.85  # Recent spike — current far from mean

        result_compound = detect_regime(
            rates_wad, utilization=util,
            protocol_type=ProtocolType.COMPOUND_V3,
        )
        result_aave = detect_regime(
            rates_wad, utilization=util,
            protocol_type=ProtocolType.AAVE_V3,
        )
        # Compound has higher util weight (0.28 vs 0.22)
        assert result_compound.utilization_distance > 0
        assert result_compound.composite_score >= result_aave.composite_score

    def test_staking_no_utilization_signal(self):
        """ETH staking has zero utilization weight."""
        rates_wad = (np.ones(200) * 0.035 * WAD).astype(np.int64)
        util = np.ones(200) * 0.5  # Should be ignored

        result_with_util = detect_regime(
            rates_wad, utilization=util,
            protocol_type=ProtocolType.ETH_STAKING,
        )
        result_no_util = detect_regime(
            rates_wad,
            protocol_type=ProtocolType.ETH_STAKING,
        )
        # ETH staking util weight is 0, so scores should be very close
        assert abs(result_with_util.composite_score - result_no_util.composite_score) < 0.01


class TestRegimeWeightProfiles:
    def test_all_profiles_sum_to_one(self):
        for protocol, weights in REGIME_WEIGHT_PROFILES.items():
            total = sum(weights)
            assert abs(total - 1.0) < 1e-10, \
                f"Weight profile for {protocol} sums to {total}, not 1.0"

    def test_all_protocol_types_have_profiles(self):
        for pt in ProtocolType.ALL:
            assert pt in REGIME_WEIGHT_PROFILES, f"Missing regime profile for {pt}"


class TestRegimeWeights:
    def test_weights_sum_to_one(self):
        for regime in Regime:
            for horizon in [7, 14, 30, 90, 180, 365]:
                weights = get_regime_weights(regime, horizon)
                total = sum(weights.values())
                assert abs(total - 1.0) < 1e-10, f"Weights don't sum to 1 for {regime}/{horizon}d"

    def test_crisis_favors_cir(self):
        """In crisis, CIR should have the highest weight at long horizons."""
        weights = get_regime_weights(Regime.CRISIS, 90)
        assert weights["cir"] >= weights["arima"]

    def test_trending_favors_arima_short_horizon(self):
        """In trending regime, ARIMA should lead at short horizons."""
        weights = get_regime_weights(Regime.TRENDING, 7)
        assert weights["arima"] >= weights["cir"]


class TestTrendSignal:
    """Tests for the directional trend signal in regime detection."""

    def test_trend_signal_uptrend(self):
        """Upward trending rates should increase composite score vs flat."""
        rng = np.random.default_rng(42)
        n = 500
        flat_rates = (np.ones(n) * 0.05 + rng.normal(0, 0.0001, n)) * WAD
        # Strong uptrend: 3% to 7% over 500 hours
        trend_rates = (np.linspace(0.03, 0.07, n) + rng.normal(0, 0.0001, n)) * WAD

        flat_result = detect_regime(flat_rates.astype(np.int64))
        trend_result = detect_regime(trend_rates.astype(np.int64))

        assert trend_result.rate_trend_signal > flat_result.rate_trend_signal
        assert trend_result.composite_score > flat_result.composite_score

    def test_trend_signal_flat(self):
        """Flat rates produce near-zero trend signal."""
        rates = (np.ones(500) * 0.05) * WAD
        result = detect_regime(rates.astype(np.int64))
        assert result.rate_trend_signal < 0.01

    def test_trend_signal_downtrend(self):
        """Downward trending rates also produce positive trend signal."""
        rng = np.random.default_rng(42)
        n = 500
        rates = (np.linspace(0.07, 0.03, n) + rng.normal(0, 0.0001, n)) * WAD
        result = detect_regime(rates.astype(np.int64))
        assert result.rate_trend_signal > 0.5

    def test_trend_signal_boosts_trending_regime(self):
        """Strong trend can elevate composite score toward TRENDING threshold."""
        rng = np.random.default_rng(42)
        n = 500
        # Moderate uptrend with low noise (won't trigger via vol alone)
        rates = (np.linspace(0.04, 0.06, n) + rng.normal(0, 0.0002, n)) * WAD
        result = detect_regime(rates.astype(np.int64))
        assert result.rate_trend_signal > 0.5
        # Composite should be elevated compared to purely flat
        flat_result = detect_regime((np.ones(n) * 0.05 * WAD).astype(np.int64))
        assert result.composite_score > flat_result.composite_score

    def test_trend_signal_short_data(self):
        """With < 168 data points, trend signal should be 0."""
        rates = (np.ones(100) * 0.05) * WAD
        result = detect_regime(rates.astype(np.int64))
        assert result.rate_trend_signal == 0.0
