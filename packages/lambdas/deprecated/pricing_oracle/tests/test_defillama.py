"""Tests for DefiLlama data client."""

import pytest

from data.defillama import apy_to_apr_wad

WAD = 1e18


class TestApyToAprWad:
    def test_five_percent(self):
        """5% APY should convert to ~0.05e18 WAD."""
        result = apy_to_apr_wad(5.0)
        assert result == int(0.05 * WAD)

    def test_zero(self):
        result = apy_to_apr_wad(0.0)
        assert result == 0

    def test_small_rate(self):
        """0.1% should convert correctly."""
        result = apy_to_apr_wad(0.1)
        assert result == int(0.001 * WAD)

    def test_large_rate(self):
        """25% should convert correctly."""
        result = apy_to_apr_wad(25.0)
        assert result == int(0.25 * WAD)

    def test_fractional_precision(self):
        """5.23% should preserve precision."""
        result = apy_to_apr_wad(5.23)
        expected = int(0.0523 * WAD)
        # Allow for floating point imprecision
        assert abs(result - expected) < 1e6  # Within 1e6 wei
