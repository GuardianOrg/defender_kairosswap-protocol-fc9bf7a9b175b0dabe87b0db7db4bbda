"""Tests for data preprocessing."""

import numpy as np
import pandas as pd
import pytest

from data.preprocessing import merge_rate_sources, remove_outliers, resample_to_hourly

WAD = 1e18


class TestMergeRateSources:
    def test_defillama_only(self):
        """Should work with only DefiLlama data."""
        dl = pd.DataFrame(
            {
                "timestamp": pd.date_range("2024-01-01", periods=30, freq="D"),
                "apy_base": [5.0] * 30,
            }
        )
        result = merge_rate_sources(dl, pd.DataFrame(), "test")

        assert not result.empty
        assert "rate_wad" in result.columns
        assert all(result["source"] == "defillama")

    def test_rpc_only(self):
        """Should work with only archive RPC data."""
        rpc = pd.DataFrame(
            {
                "timestamp": pd.date_range("2024-01-01", periods=100, freq="h"),
                "rate_wad": [int(0.05 * WAD)] * 100,
            }
        )
        result = merge_rate_sources(pd.DataFrame(), rpc, "test")

        assert not result.empty
        assert all(result["source"] == "archive_rpc")

    def test_rpc_preferred_for_overlap(self):
        """Where both sources exist, RPC data should be preferred."""
        dl = pd.DataFrame(
            {
                "timestamp": pd.date_range("2024-01-01", periods=60, freq="D"),
                "apy_base": [5.0] * 60,
            }
        )
        rpc = pd.DataFrame(
            {
                "timestamp": pd.date_range("2024-02-01", periods=720, freq="h"),
                "rate_wad": [int(0.06 * WAD)] * 720,
            }
        )

        result = merge_rate_sources(dl, rpc, "test")

        # RPC starts Feb 1; DL data before Feb 1 should be kept
        dl_only = result[result["source"] == "defillama"]
        rpc_only = result[result["source"] == "archive_rpc"]

        assert len(dl_only) > 0
        assert len(rpc_only) == 720
        # DL data should be before RPC start date
        assert dl_only["timestamp"].max() < rpc_only["timestamp"].min()


class TestRemoveOutliers:
    def test_removes_extreme_values(self):
        df = pd.DataFrame(
            {
                "rate_wad": [int(0.05 * WAD)] * 100
                + [int(10.0 * WAD)]  # extreme outlier
            }
        )
        result = remove_outliers(df)
        assert len(result) == 100  # outlier removed

    def test_keeps_normal_values(self):
        rng = np.random.default_rng(42)
        values = (0.05 + rng.normal(0, 0.001, 100)) * WAD
        df = pd.DataFrame({"rate_wad": values.astype(int)})
        result = remove_outliers(df)
        assert len(result) == 100  # nothing removed


class TestResampleToHourly:
    def test_daily_to_hourly(self):
        df = pd.DataFrame(
            {
                "timestamp": pd.date_range("2024-01-01", periods=3, freq="D"),
                "rate_wad": [int(0.05 * WAD), int(0.06 * WAD), int(0.07 * WAD)],
            }
        )
        result = resample_to_hourly(df)

        # 3 days = 48 hours between first and last + 1
        assert len(result) >= 48
        assert result["rate_wad"].iloc[0] == int(0.05 * WAD)
