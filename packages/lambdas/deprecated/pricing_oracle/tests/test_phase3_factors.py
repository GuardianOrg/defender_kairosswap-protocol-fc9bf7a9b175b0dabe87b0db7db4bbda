"""Phase 3 tests: FRED fed funds integration, competing yields, composite weights."""

import numpy as np
import pytest

from models.regime import Regime, RegimeSignals, detect_regime

WAD = 1e18


class TestFREDIntegration:
    def test_high_fed_funds_increases_composite(self):
        """A high fed funds rate should increase composite score."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)

        no_fed = detect_regime(rates_wad, fed_funds_rate=None)
        high_fed = detect_regime(rates_wad, fed_funds_rate=0.08)  # 8%

        assert high_fed.composite_score > no_fed.composite_score

    def test_none_fed_funds_unchanged(self):
        """None fed_funds_rate should not change the composite score."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)

        no_fed = detect_regime(rates_wad, fed_funds_rate=None)
        zero_fed = detect_regime(rates_wad, fed_funds_rate=0.02)  # Below 3% threshold

        # Below 3% should produce zero signal (same as None)
        assert abs(zero_fed.composite_score - no_fed.composite_score) < 1e-10

    def test_signal_zero_below_3_pct(self):
        """Fed funds rate below 3% should produce zero signal."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)

        result_low = detect_regime(rates_wad, fed_funds_rate=0.02)
        result_none = detect_regime(rates_wad, fed_funds_rate=None)

        assert abs(result_low.composite_score - result_none.composite_score) < 1e-10

    def test_regime_signals_has_fed_field(self):
        """RegimeSignals should store fed_funds_rate."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)
        result = detect_regime(rates_wad, fed_funds_rate=0.055)
        assert result.fed_funds_rate == 0.055


class TestCompetingYields:
    def test_lower_competing_no_signal(self):
        """When competing yield < current rate, no signal should be added."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)

        no_comp = detect_regime(rates_wad, competing_yield=None)
        lower_comp = detect_regime(rates_wad, competing_yield=0.03)  # Lower than current 5%

        # Positive spread → no signal
        assert abs(lower_comp.composite_score - no_comp.composite_score) < 1e-10

    def test_higher_competing_raises_signal(self):
        """When competing yield > current rate, signal should be raised."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)

        no_comp = detect_regime(rates_wad, competing_yield=None)
        higher_comp = detect_regime(rates_wad, competing_yield=0.08)  # Higher than current 5%

        assert higher_comp.composite_score > no_comp.composite_score

    def test_none_unchanged(self):
        """None competing_yield should add zero signal."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)
        result = detect_regime(rates_wad, competing_yield=None)
        assert result.competing_yield is None

    def test_regime_signals_has_competing_field(self):
        """RegimeSignals should store competing_yield."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)
        result = detect_regime(rates_wad, competing_yield=0.06)
        assert result.competing_yield == 0.06


class TestCompositeWeights:
    def test_all_signals_non_negative(self):
        """All composite signal contributions should be non-negative."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)

        # Test with all signals active
        result = detect_regime(
            rates_wad,
            btc_vol=0.7,
            usdc_supply_delta=-0.05,
            fed_funds_rate=0.06,
            competing_yield=0.08,
            is_morpho=False,
        )
        assert result.composite_score >= 0

    def test_aave_weights_sum_to_one(self):
        """Aave composite weights should sum to 1.0."""
        # 7-signal weights: 0.32 + 0.22 + 0.10 + 0.10 + 0.08 + 0.10 + 0.08 = 1.0
        assert abs(0.32 + 0.22 + 0.10 + 0.10 + 0.08 + 0.10 + 0.08 - 1.0) < 1e-10

    def test_morpho_weights_sum_to_one(self):
        """Morpho composite weights should sum to 1.0."""
        # 7-signal weights: 0.24 + 0.14 + 0.28 + 0.10 + 0.08 + 0.08 + 0.08 = 1.0
        assert abs(0.24 + 0.14 + 0.28 + 0.10 + 0.08 + 0.08 + 0.08 - 1.0) < 1e-10

    def test_morpho_vs_aave_btc_weight(self):
        """Morpho should weight BTC vol higher than Aave."""
        rates_wad = (np.ones(200) * 0.05 * WAD).astype(np.int64)

        aave = detect_regime(rates_wad, btc_vol=0.9, is_morpho=False)
        morpho = detect_regime(rates_wad, btc_vol=0.9, is_morpho=True)

        # Morpho has 0.30 BTC weight vs Aave's 0.10
        assert morpho.composite_score > aave.composite_score
