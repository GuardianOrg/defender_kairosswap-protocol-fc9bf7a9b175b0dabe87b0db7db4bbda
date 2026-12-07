"""Tests for CIR model calibration and simulation."""

import numpy as np
import pytest

from config import MODEL_CONFIG
from models.cir import CIRParams, calibrate, simulate_paths

WAD = 1e18


class TestCIRCalibration:
    def _generate_cir_data(self, kappa=2.0, theta=0.05, sigma=0.1, n=2000, dt=1 / 8760):
        """Generate synthetic CIR process data for testing."""
        rng = np.random.default_rng(42)
        rates = np.zeros(n)
        rates[0] = theta  # Start at long-run mean

        for i in range(1, n):
            r = rates[i - 1]
            r = max(r, 1e-8)
            drift = kappa * (theta - r) * dt
            diffusion = sigma * np.sqrt(r * dt) * rng.standard_normal()
            rates[i] = max(r + drift + diffusion, 1e-8)

        return (rates * WAD).astype(np.int64)

    def test_calibrate_returns_params(self):
        rates_wad = self._generate_cir_data()
        params = calibrate(rates_wad)

        assert params is not None
        assert params.kappa > 0
        assert params.theta > 0
        assert params.sigma > 0

    def test_calibrate_theta_close_to_true(self):
        true_theta = 0.05
        rates_wad = self._generate_cir_data(theta=true_theta, n=5000)
        params = calibrate(rates_wad)

        assert params is not None
        # Theta should be within 50% of true value (CIR MLE on synthetic data is noisy)
        assert abs(params.theta - true_theta) / true_theta < 0.50

    def test_calibrate_rejects_short_series(self):
        rates_wad = np.array([int(0.05 * WAD)] * 10, dtype=np.int64)
        params = calibrate(rates_wad)
        assert params is None

    def test_calibrate_rejects_all_negative(self):
        rates_wad = np.array([int(-0.01 * WAD)] * 100, dtype=np.int64)
        params = calibrate(rates_wad)
        assert params is None


class TestCIRSimulation:
    def test_simulate_shape(self):
        params = CIRParams(kappa=2.0, theta=0.05, sigma=0.1)
        paths = simulate_paths(params, int(0.05 * WAD), horizon_hours=720, num_paths=100)

        assert paths.shape == (100, 720)

    def test_simulate_non_negative(self):
        params = CIRParams(kappa=2.0, theta=0.05, sigma=0.1)
        paths = simulate_paths(params, int(0.05 * WAD), horizon_hours=720, num_paths=1000)

        assert np.all(paths >= 0)

    def test_simulate_mean_reverts(self):
        params = CIRParams(kappa=5.0, theta=0.05, sigma=0.05)
        # Start far from theta
        paths = simulate_paths(
            params, int(0.10 * WAD), horizon_hours=8760, num_paths=5000
        )

        # Terminal mean should be close to theta
        terminal_mean = np.mean(paths[:, -1]) / WAD
        assert abs(terminal_mean - 0.05) < 0.02

    def test_simulate_reproducible_with_seed(self):
        params = CIRParams(kappa=2.0, theta=0.05, sigma=0.1)
        rng1 = np.random.default_rng(123)
        rng2 = np.random.default_rng(123)

        paths1 = simulate_paths(params, int(0.05 * WAD), 100, num_paths=10, rng=rng1)
        paths2 = simulate_paths(params, int(0.05 * WAD), 100, num_paths=10, rng=rng2)

        np.testing.assert_array_equal(paths1, paths2)


class TestEWTheta:
    """Tests for exponentially-weighted theta initial guess."""

    def test_ew_theta_tracks_recent_rates(self):
        """For declining rates, EW theta should be lower than simple mean."""
        rng = np.random.default_rng(42)
        n = 2000
        # Rates declining from 8% to 3%
        rates = np.zeros(n)
        rates[0] = 0.08
        for i in range(1, n):
            rates[i] = max(rates[i - 1] - 0.000025 + rng.normal(0, 0.0003), 0.001)

        simple_mean = np.mean(rates)

        half_life = MODEL_CONFIG.cir_theta_ew_halflife_hours
        ew = np.exp(-np.arange(len(rates))[::-1] / half_life)
        ew /= ew.sum()
        ew_mean = float(np.average(rates, weights=ew))

        # EW mean should be lower since recent rates are lower
        assert ew_mean < simple_mean
        # And closer to the final rate than the simple mean
        assert abs(ew_mean - rates[-1]) < abs(simple_mean - rates[-1])

    def test_ew_theta_equals_mean_for_flat(self):
        """For flat rates, EW mean should approximately equal simple mean."""
        rng = np.random.default_rng(42)
        rates = np.ones(2000) * 0.05 + rng.normal(0, 0.0001, 2000)
        rates = np.maximum(rates, 0.001)

        simple_mean = np.mean(rates)

        half_life = MODEL_CONFIG.cir_theta_ew_halflife_hours
        ew = np.exp(-np.arange(len(rates))[::-1] / half_life)
        ew /= ew.sum()
        ew_mean = float(np.average(rates, weights=ew))

        np.testing.assert_allclose(ew_mean, simple_mean, rtol=0.05)

    def test_calibrate_with_ew_theta_on_declining_rates(self):
        """CIR calibration on declining rates should produce theta below simple mean."""
        rng = np.random.default_rng(42)
        n = 3000
        rates = np.zeros(n)
        rates[0] = 0.08
        for i in range(1, n):
            rates[i] = max(rates[i - 1] - 0.000015 + rng.normal(0, 0.0003), 0.001)
        rates_wad = (rates * WAD).astype(np.int64)

        params = calibrate(rates_wad)
        assert params is not None

        simple_mean = np.mean(rates[rates > 0])
        # Calibrated theta should be pulled toward recent lower rates
        assert params.theta < simple_mean
