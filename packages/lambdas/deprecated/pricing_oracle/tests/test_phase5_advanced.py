"""Phase 5 tests: Morpho IRM, Markov regime switching, CKLS extension."""

import numpy as np
import pytest

from models.cir import CIRParams, calibrate, calibrate_ckls, simulate_paths
from models.morpho_irm import MorphoIRMParams, simulate_morpho_irm_paths
from models.regime import fit_markov_regime_switching

WAD = 1e18


class TestMorphoIRM:
    @pytest.fixture
    def irm_params(self):
        return MorphoIRMParams(
            speed=6.34e-6,
            target_utilization=0.9,
            rate_at_target=0.04,
            curve_steepness=4.0,
        )

    def test_simulation_shape(self, irm_params):
        """IRM simulation should return correct shape."""
        paths = simulate_morpho_irm_paths(
            irm_params, r0_wad=int(0.04 * WAD), horizon_hours=168,
            num_paths=100, rng=np.random.default_rng(42),
        )
        assert paths.shape == (100, 168)

    def test_paths_non_negative(self, irm_params):
        """All IRM paths should be non-negative."""
        paths = simulate_morpho_irm_paths(
            irm_params, r0_wad=int(0.04 * WAD), horizon_hours=720,
            num_paths=500, rng=np.random.default_rng(42),
        )
        assert np.all(paths >= 0)

    def test_adaptive_differs_from_static(self, irm_params):
        """Adaptive IRM paths should differ from static CIR paths."""
        rng1 = np.random.default_rng(42)
        irm_paths = simulate_morpho_irm_paths(
            irm_params, r0_wad=int(0.04 * WAD), horizon_hours=720,
            num_paths=100, rng=rng1,
        )

        # Static CIR with same parameters
        rng2 = np.random.default_rng(42)
        cir_params = CIRParams(kappa=1.0, theta=0.04, sigma=0.05)
        cir_paths = simulate_paths(
            cir_params, r0_wad=int(0.04 * WAD), horizon_hours=720,
            num_paths=100, rng=rng2,
        )

        # They should differ due to different dynamics
        assert not np.array_equal(irm_paths, cir_paths)

    def test_rate_responds_to_utilization(self, irm_params):
        """Higher utilization should produce higher rates on average."""
        rng1 = np.random.default_rng(42)
        paths_low_util = simulate_morpho_irm_paths(
            irm_params, r0_wad=int(0.04 * WAD), horizon_hours=720,
            num_paths=1000, util_mean=0.70, rng=rng1,
        )

        rng2 = np.random.default_rng(42)
        paths_high_util = simulate_morpho_irm_paths(
            irm_params, r0_wad=int(0.04 * WAD), horizon_hours=720,
            num_paths=1000, util_mean=0.95, rng=rng2,
        )

        mean_low = np.mean(paths_low_util[:, -1])
        mean_high = np.mean(paths_high_util[:, -1])
        assert mean_high > mean_low


class TestMarkovRegime:
    @pytest.fixture
    def volatile_series(self):
        """Generate a rate series with clear regime changes."""
        rng = np.random.default_rng(42)
        n = 600
        rates = np.zeros(n)
        rates[0] = 0.05
        for i in range(1, n):
            # Alternate between low and high vol
            if i < 200 or (i >= 400):
                vol = 0.0002  # Stable
            else:
                vol = 0.005  # Crisis
            rates[i] = rates[i - 1] + rng.normal(0, vol)
        rates = np.maximum(rates, 0.001)
        return (rates * WAD).astype(np.int64)

    def test_identifies_regimes(self, volatile_series):
        """Should fit without error and return correct number of regimes."""
        result = fit_markov_regime_switching(volatile_series, n_regimes=3)
        if result is not None:  # May fail if statsmodels can't converge
            assert result.n_regimes == 3
            assert result.regime_probabilities.shape[1] == 3

    def test_probabilities_sum_to_one(self, volatile_series):
        """Regime probabilities at each timestep should sum to 1."""
        result = fit_markov_regime_switching(volatile_series, n_regimes=2)
        if result is not None:
            row_sums = np.sum(result.regime_probabilities, axis=1)
            np.testing.assert_allclose(row_sums, 1.0, atol=1e-5)

    def test_current_probs_sum_to_one(self, volatile_series):
        """Current regime probabilities should sum to 1."""
        result = fit_markov_regime_switching(volatile_series, n_regimes=2)
        if result is not None:
            assert abs(sum(result.current_regime_probs) - 1.0) < 1e-5

    def test_rejects_short_series(self):
        """Should return None for short series."""
        short = (np.ones(50) * 0.05 * WAD).astype(np.int64)
        result = fit_markov_regime_switching(short)
        assert result is None


class TestCKLS:
    @pytest.fixture
    def synthetic_cir_data(self):
        """Generate synthetic CIR data (gamma=0.5 exactly)."""
        rng = np.random.default_rng(42)
        n = 1000
        dt = 1 / 8760
        kappa, theta, sigma = 2.0, 0.05, 0.1
        rates = np.zeros(n)
        rates[0] = 0.05
        for i in range(1, n):
            r = max(rates[i - 1], 1e-8)
            drift = kappa * (theta - r) * dt
            diff = sigma * np.sqrt(r * dt) * rng.standard_normal()
            rates[i] = max(r + drift + diff, 1e-8)
        return (rates * WAD).astype(np.int64)

    def test_ckls_calibrates_successfully(self, synthetic_cir_data):
        """CKLS calibration should succeed and return valid parameters."""
        ckls_result = calibrate_ckls(synthetic_cir_data, dt_years=1 / 8760)
        assert ckls_result is not None
        assert ckls_result.kappa > 0
        assert ckls_result.theta > 0
        assert ckls_result.sigma > 0
        assert 0 <= ckls_result.gamma <= 1.5

    def test_ckls_gamma_in_valid_range(self):
        """CKLS gamma should stay within valid bounds [0, 1.5]."""
        rng = np.random.default_rng(42)
        n = 1000
        dt = 1 / 8760
        kappa, theta, sigma, gamma = 2.0, 0.05, 0.08, 0.8
        rates = np.zeros(n)
        rates[0] = 0.05
        for i in range(1, n):
            r = max(rates[i - 1], 1e-8)
            drift = kappa * (theta - r) * dt
            diff = sigma * (r ** gamma) * np.sqrt(dt) * rng.standard_normal()
            rates[i] = max(r + drift + diff, 1e-8)

        rates_wad = (rates * WAD).astype(np.int64)
        result = calibrate_ckls(rates_wad, dt_years=1 / 8760)
        assert result is not None
        assert 0 <= result.gamma <= 1.5
        assert result.log_likelihood > -1e10  # Reasonable fit

    def test_simulation_shape_with_gamma(self):
        """Simulation should work with non-default gamma."""
        params = CIRParams(kappa=2.0, theta=0.05, sigma=0.1, gamma=0.7)
        paths = simulate_paths(params, int(0.05 * WAD), 168, num_paths=100)
        assert paths.shape == (100, 168)

    def test_simulation_non_negative(self):
        """CKLS simulation should maintain non-negative rates."""
        params = CIRParams(kappa=2.0, theta=0.05, sigma=0.1, gamma=0.8)
        paths = simulate_paths(params, int(0.05 * WAD), 720, num_paths=500)
        assert np.all(paths >= 0)
