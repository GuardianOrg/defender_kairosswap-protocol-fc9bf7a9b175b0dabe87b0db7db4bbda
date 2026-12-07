"""
Walk-forward backtesting for forecast validation.

Loads historical forecasts from S3, compares against realized rates,
computes per-model error metrics for inverse-variance weight calibration.

Can be run as a CLI tool for offline validation.
"""

import json
import logging
from datetime import datetime, timedelta, timezone
from typing import Dict, List, Optional

import numpy as np
import pandas as pd

logger = logging.getLogger(__name__)

WAD = 1e18


def load_forecast_history(
    s3_client,
    s3_bucket: str,
    prefix: str,
    start_date: str,
    end_date: str,
) -> List[dict]:
    """
    Load historical forecast records from S3.

    Args:
        s3_client: boto3 S3 client
        s3_bucket: S3 bucket name
        prefix: S3 key prefix (e.g., "forecasts/")
        start_date: Start date (YYYY-MM-DD)
        end_date: End date (YYYY-MM-DD)

    Returns list of forecast record dicts.
    """
    records = []
    start = datetime.strptime(start_date, "%Y-%m-%d")
    end = datetime.strptime(end_date, "%Y-%m-%d")

    current = start
    while current <= end:
        date_prefix = f"{prefix}{current.strftime('%Y-%m-%d')}/"
        try:
            response = s3_client.list_objects_v2(
                Bucket=s3_bucket, Prefix=date_prefix
            )
            for obj in response.get("Contents", []):
                try:
                    data = s3_client.get_object(Bucket=s3_bucket, Key=obj["Key"])
                    record = json.loads(data["Body"].read().decode("utf-8"))
                    records.append(record)
                except Exception as e:
                    logger.warning(f"Failed to load {obj['Key']}: {e}")
        except Exception as e:
            logger.warning(f"Failed to list S3 objects for {date_prefix}: {e}")

        current += timedelta(days=1)

    logger.info(f"Loaded {len(records)} forecast records from {start_date} to {end_date}")
    return records


def fetch_realized_rates(
    pool_id: str,
    start_date: str,
    end_date: str,
) -> pd.DataFrame:
    """
    Fetch realized rates for backtesting comparison.

    Args:
        pool_id: DefiLlama pool ID
        start_date: Start date (YYYY-MM-DD)
        end_date: End date (YYYY-MM-DD)

    Returns DataFrame with columns: timestamp, rate (decimal).
    """
    from data.defillama import fetch_pool_history

    df = fetch_pool_history(pool_id, f"backtest_{pool_id}")
    if df.empty:
        return df

    # Convert APY to decimal rate
    if "apy_base" in df.columns:
        df["rate"] = df["apy_base"] / 100.0
    elif "apy" in df.columns:
        df["rate"] = df["apy"] / 100.0
    else:
        return pd.DataFrame()

    # Filter date range
    df["timestamp"] = pd.to_datetime(df["timestamp"])
    mask = (df["timestamp"] >= start_date) & (df["timestamp"] <= end_date)
    return df.loc[mask, ["timestamp", "rate"]].reset_index(drop=True)


def run_walk_forward(
    forecast_records: List[dict],
    realized_rates: pd.DataFrame,
    tenors: List[int],
) -> dict:
    """
    Run walk-forward validation: compare forecasts to realized rates.

    For each forecast record, check if the realized rate at the forecast horizon
    matches the prediction. Computes RMSE, MAE, and CI coverage per tenor.

    Args:
        forecast_records: List of forecast dicts from S3
        realized_rates: DataFrame with timestamp and rate columns
        tenors: Tenor durations in seconds to evaluate

    Returns dict with per-tenor metrics:
        {
            tenor_days: {
                "rmse": float,
                "mae": float,
                "ci_coverage": float,
                "n_samples": int,
            }
        }
    """
    from validation.metrics import compute_ci_coverage, compute_mae, compute_rmse

    if realized_rates.empty or not forecast_records:
        return {}

    realized_rates = realized_rates.sort_values("timestamp").reset_index(drop=True)

    results = {}
    for tenor_sec in tenors:
        tenor_days = tenor_sec // 86400

        forecasted = []
        ci_lowers = []
        ci_uppers = []
        realized = []

        for record in forecast_records:
            try:
                fc_time = pd.to_datetime(record["timestamp"])
                target_time = fc_time + timedelta(seconds=tenor_sec)

                # Find the closest realized rate to the target time
                time_diffs = abs(realized_rates["timestamp"] - target_time)
                closest_idx = time_diffs.idxmin()
                if time_diffs.iloc[closest_idx] > timedelta(days=2):
                    continue  # No realized data close enough

                realized_rate = realized_rates.loc[closest_idx, "rate"]

                # Find the matching tenor forecast
                for fc in record.get("forecasts", []):
                    if fc.get("tenor_seconds") == tenor_sec or fc.get("tenor_days") == tenor_days:
                        fc_rate = fc.get("base_rate_pct", 0) / 100.0
                        fc_ci_lower = fc.get("ci_lower_pct", 0) / 100.0
                        fc_ci_upper = fc.get("ci_upper_pct", 0) / 100.0

                        forecasted.append(fc_rate)
                        ci_lowers.append(fc_ci_lower)
                        ci_uppers.append(fc_ci_upper)
                        realized.append(realized_rate)
                        break
            except Exception:
                continue

        if forecasted:
            fc_arr = np.array(forecasted)
            real_arr = np.array(realized)

            results[tenor_days] = {
                "rmse": compute_rmse(fc_arr, real_arr),
                "mae": compute_mae(fc_arr, real_arr),
                "ci_coverage": compute_ci_coverage(
                    np.array(ci_lowers), np.array(ci_uppers), real_arr
                ),
                "n_samples": len(forecasted),
            }

    return results


if __name__ == "__main__":
    import argparse
    import sys

    logging.basicConfig(level=logging.INFO, handlers=[logging.StreamHandler(sys.stdout)])

    parser = argparse.ArgumentParser(description="Run walk-forward backtest")
    parser.add_argument("--pool-id", required=True, help="DefiLlama pool ID")
    parser.add_argument("--start", required=True, help="Start date (YYYY-MM-DD)")
    parser.add_argument("--end", required=True, help="End date (YYYY-MM-DD)")
    parser.add_argument("--bucket", default="kairos-pricing-oracle", help="S3 bucket")
    parser.add_argument("--prefix", default="forecasts/", help="S3 prefix")
    args = parser.parse_args()

    import boto3
    from config import AWS_REGION, TENOR_BUCKETS_SECONDS

    s3 = boto3.client("s3", region_name=AWS_REGION)
    records = load_forecast_history(s3, args.bucket, args.prefix, args.start, args.end)
    realized = fetch_realized_rates(args.pool_id, args.start, args.end)
    results = run_walk_forward(records, realized, TENOR_BUCKETS_SECONDS)

    for tenor_days, metrics in sorted(results.items()):
        print(
            f"  {tenor_days}d: RMSE={metrics['rmse']:.4f}, "
            f"MAE={metrics['mae']:.4f}, CI={metrics['ci_coverage']:.1%}, "
            f"n={metrics['n_samples']}"
        )
