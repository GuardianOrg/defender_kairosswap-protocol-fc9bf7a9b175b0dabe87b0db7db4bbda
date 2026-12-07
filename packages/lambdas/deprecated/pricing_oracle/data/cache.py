"""
S3 cache for historical rate data between Lambda invocations.
Avoids re-fetching the full 365-day DefiLlama history each run.
"""

import io
import json
import logging
from datetime import datetime, timezone
from typing import Optional

import boto3
import pandas as pd

from config import AWS_REGION, S3_BUCKET, S3_CACHE_PREFIX

logger = logging.getLogger(__name__)


def _get_s3_client():
    return boto3.client("s3", region_name=AWS_REGION)


def save_dataframe(df: pd.DataFrame, key_name: str) -> bool:
    """
    Save a DataFrame to S3 as Parquet.

    Args:
        df: DataFrame to save
        key_name: S3 key suffix (e.g., "aave_usdc_base_daily")
    """
    if df.empty:
        return False

    s3_key = f"{S3_CACHE_PREFIX}{key_name}.parquet"

    try:
        buffer = io.BytesIO()
        df.to_parquet(buffer, index=False, engine="pyarrow")
        buffer.seek(0)

        s3 = _get_s3_client()
        s3.put_object(Bucket=S3_BUCKET, Key=s3_key, Body=buffer.getvalue())
        logger.info(f"Saved {len(df)} rows to s3://{S3_BUCKET}/{s3_key}")
        return True

    except Exception as e:
        logger.error(f"Failed to save cache to S3: {e}")
        return False


def load_dataframe(key_name: str) -> Optional[pd.DataFrame]:
    """
    Load a DataFrame from S3 Parquet cache.

    Args:
        key_name: S3 key suffix (e.g., "aave_usdc_base_daily")

    Returns DataFrame or None if not found.
    """
    s3_key = f"{S3_CACHE_PREFIX}{key_name}.parquet"

    try:
        s3 = _get_s3_client()
        response = s3.get_object(Bucket=S3_BUCKET, Key=s3_key)
        buffer = io.BytesIO(response["Body"].read())
        df = pd.read_parquet(buffer, engine="pyarrow")
        logger.info(f"Loaded {len(df)} rows from s3://{S3_BUCKET}/{s3_key}")
        return df

    except s3.exceptions.NoSuchKey:
        logger.info(f"No cache found at s3://{S3_BUCKET}/{s3_key}")
        return None
    except Exception as e:
        logger.warning(f"Failed to load cache from S3: {e}")
        return None


def save_json(data: dict, key_name: str) -> bool:
    """Save a JSON object to S3."""
    s3_key = f"{S3_CACHE_PREFIX}{key_name}.json"

    try:
        s3 = _get_s3_client()
        s3.put_object(
            Bucket=S3_BUCKET,
            Key=s3_key,
            Body=json.dumps(data, default=str).encode("utf-8"),
            ContentType="application/json",
        )
        return True
    except Exception as e:
        logger.error(f"Failed to save JSON to S3: {e}")
        return False


def load_json(key_name: str) -> Optional[dict]:
    """Load a JSON object from S3."""
    s3_key = f"{S3_CACHE_PREFIX}{key_name}.json"

    try:
        s3 = _get_s3_client()
        response = s3.get_object(Bucket=S3_BUCKET, Key=s3_key)
        return json.loads(response["Body"].read().decode("utf-8"))
    except Exception:
        return None
