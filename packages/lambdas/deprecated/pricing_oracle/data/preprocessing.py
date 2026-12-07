"""
Data preprocessing: merge DefiLlama daily + archive RPC hourly,
gap interpolation, outlier removal, resampling.
"""

import logging
from typing import Optional

import numpy as np
import pandas as pd

from config import MODEL_CONFIG
from data.defillama import apy_to_apr_wad

logger = logging.getLogger(__name__)


def merge_rate_sources(
    defillama_daily: pd.DataFrame,
    archive_hourly: pd.DataFrame,
    rate_name: str = "",
) -> pd.DataFrame:
    """
    Merge DefiLlama daily data with archive RPC hourly data.

    Strategy:
    1. Use DefiLlama for dates where archive RPC is not available (>30 days ago)
    2. Use archive RPC for recent 30 days (higher granularity)
    3. Cross-validate where both sources overlap — alert if >50bp divergence

    Both inputs must have 'timestamp' and rate columns.
    DefiLlama has 'apy_base' (percent); archive has 'rate_wad' (WAD int).

    Returns DataFrame with columns: timestamp, rate_wad (int), source (str)
    """
    merged_parts = []

    # Convert DefiLlama APY% to WAD
    if not defillama_daily.empty and "apy_base" in defillama_daily.columns:
        dl = defillama_daily[["timestamp", "apy_base"]].copy()
        dl = dl.dropna(subset=["apy_base"])
        dl["rate_wad"] = dl["apy_base"].apply(apy_to_apr_wad)
        dl["source"] = "defillama"
        dl = dl[["timestamp", "rate_wad", "source"]]
        merged_parts.append(dl)

    if not archive_hourly.empty and "rate_wad" in archive_hourly.columns:
        rpc = archive_hourly[["timestamp", "rate_wad"]].copy()
        rpc["source"] = "archive_rpc"
        merged_parts.append(rpc)

    if not merged_parts:
        logger.warning(f"No rate data available for {rate_name}")
        return pd.DataFrame()

    merged = pd.concat(merged_parts, ignore_index=True)
    merged = merged.sort_values("timestamp").reset_index(drop=True)

    # Cross-validate where both sources overlap
    if not defillama_daily.empty and not archive_hourly.empty:
        _cross_validate(defillama_daily, archive_hourly, rate_name)

    # Where archive RPC data exists, prefer it (higher granularity)
    if not archive_hourly.empty:
        rpc_start = archive_hourly["timestamp"].min()
        # Keep DefiLlama only for dates before archive RPC coverage
        dl_only = merged[(merged["source"] == "defillama") & (merged["timestamp"] < rpc_start)]
        rpc_all = merged[merged["source"] == "archive_rpc"]
        merged = pd.concat([dl_only, rpc_all], ignore_index=True)
        merged = merged.sort_values("timestamp").reset_index(drop=True)

    logger.info(
        f"Merged {rate_name}: {len(merged)} total points, "
        f"DL: {len(merged[merged['source'] == 'defillama'])}, "
        f"RPC: {len(merged[merged['source'] == 'archive_rpc'])}"
    )

    return merged


def _cross_validate(
    defillama_daily: pd.DataFrame,
    archive_hourly: pd.DataFrame,
    rate_name: str,
) -> None:
    """
    Cross-validate DefiLlama vs archive RPC data where they overlap.
    Log warnings if divergence exceeds threshold.
    """
    max_divergence_bps = MODEL_CONFIG.cross_validation_max_divergence_bps

    # Aggregate archive RPC to daily for comparison
    rpc = archive_hourly[["timestamp", "rate_wad"]].copy()
    rpc["date"] = rpc["timestamp"].dt.date
    rpc_daily = rpc.groupby("date")["rate_wad"].mean().reset_index()
    rpc_daily.columns = ["date", "rpc_rate_wad"]

    dl = defillama_daily[["timestamp", "apy_base"]].copy()
    dl["date"] = dl["timestamp"].dt.date
    dl["dl_rate_wad"] = dl["apy_base"].apply(apy_to_apr_wad)
    dl = dl[["date", "dl_rate_wad"]]

    # Inner join on date
    comparison = pd.merge(dl, rpc_daily, on="date", how="inner")
    if comparison.empty:
        return

    comparison["divergence_bps"] = (
        abs(comparison["dl_rate_wad"] - comparison["rpc_rate_wad"]) / 1e14  # WAD to bps
    )

    max_div = comparison["divergence_bps"].max()
    avg_div = comparison["divergence_bps"].mean()

    logger.info(
        f"Cross-validation {rate_name}: {len(comparison)} overlapping days, "
        f"avg divergence: {avg_div:.1f}bp, max: {max_div:.1f}bp"
    )

    if max_div > max_divergence_bps:
        logger.warning(
            f"ALERT: {rate_name} data source divergence {max_div:.1f}bp "
            f"exceeds threshold {max_divergence_bps}bp"
        )


def resample_to_hourly(df: pd.DataFrame) -> pd.DataFrame:
    """
    Resample rate data to hourly frequency.
    Forward-fills DefiLlama daily data into hourly.
    """
    if df.empty:
        return df

    df = df.set_index("timestamp")
    # Resample to hourly, forward fill
    hourly = df[["rate_wad"]].resample("1h").ffill()
    hourly = hourly.dropna().reset_index()
    return hourly


def remove_outliers(df: pd.DataFrame, column: str = "rate_wad", z_threshold: float = 4.0) -> pd.DataFrame:
    """Remove extreme outliers using z-score filtering."""
    if df.empty or column not in df.columns:
        return df

    values = df[column].astype(float)
    mean = values.mean()
    std = values.std()

    if std == 0:
        return df

    z_scores = abs((values - mean) / std)
    mask = z_scores < z_threshold
    removed = (~mask).sum()

    if removed > 0:
        logger.info(f"Removed {removed} outliers (z > {z_threshold})")

    return df[mask].reset_index(drop=True)


def interpolate_gaps(df: pd.DataFrame, max_gap_hours: int = 4) -> pd.DataFrame:
    """
    Fill gaps in hourly data using linear interpolation.
    Gaps larger than max_gap_hours are left as NaN (data quality issue).

    Also flags interpolated periods in a boolean 'interpolated' column
    for downstream confidence tracking.

    Args:
        df: DataFrame with timestamp and rate_wad columns
        max_gap_hours: Maximum gap size to interpolate (default: 4h per spec)

    Returns DataFrame with rate_wad filled and 'interpolated' flag column.
    """
    if df.empty or "rate_wad" not in df.columns:
        return df

    df = df.set_index("timestamp")
    df = df.resample("1h").asfreq()

    # Track which rows are gaps (NaN before interpolation)
    was_missing = df["rate_wad"].isna()

    # Only interpolate gaps up to max_gap_hours
    df["rate_wad"] = df["rate_wad"].interpolate(
        method="linear", limit=max_gap_hours
    )

    # Flag interpolated rows (were NaN, now filled)
    df["interpolated"] = was_missing & df["rate_wad"].notna()

    # Count and log interpolated periods
    n_interpolated = df["interpolated"].sum()
    n_remaining_gaps = df["rate_wad"].isna().sum()
    if n_interpolated > 0:
        logger.info(
            f"Interpolated {n_interpolated} hourly gaps (max {max_gap_hours}h). "
            f"{n_remaining_gaps} gaps remain (exceeded {max_gap_hours}h limit)."
        )
    if n_remaining_gaps > 0:
        logger.warning(
            f"{n_remaining_gaps} gaps exceed {max_gap_hours}h interpolation limit "
            f"— flagged as low-confidence periods"
        )

    df = df.dropna(subset=["rate_wad"]).reset_index()
    return df
