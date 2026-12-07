"""
Best-effort per-run archive to S3 — the permanent record of what fed each post.

CloudWatch keeps the lambda's logs for ~14 days; this module writes one small
JSON object per market tick so the exact inputs behind any post (pinned block,
raw provider samples, computed quotes, decision, tx hash) remain replayable
indefinitely. Since reads are pinned to an anchor block, any archived run can
be re-verified later against any archive node.

Disabled unless the RUN_ARCHIVE_BUCKET env var names a bucket (the lambda's
execution role then needs s3:PutObject on it — see README). Every failure
path logs and returns None: archival is a forensic record, never a gate on
the post path.

This module is also the package's single point of S3 access: the alert dedup
memory (monitoring/alert_state) and the daily digest (monitoring/digest) live
under the same prefix in the same bucket and share `_bucket()`,
`_environment()` and the one bounded `_client()` below, so there is exactly
one place where timeouts, retries and the bucket/env layout are decided.
"""

from __future__ import annotations

import json
import logging
import os
import time
from datetime import datetime, timezone
from typing import Optional

logger = logging.getLogger(__name__)

ARCHIVE_PREFIX = "victory_runs"

# S3 error codes that mean "the object simply isn't there" — a normal first
# run for a state file or marker, not a failure. Everything else (AccessDenied,
# timeouts, 5xx) is a failure and callers must not mistake it for "empty".
S3_MISSING_CODES = frozenset({"NoSuchKey", "404", "NoSuchBucket"})

_s3_client = None
_disabled_logged = False


def s3_error_code(e: Exception) -> str:
    """The S3 error code, tolerating both botocore ClientError (which carries
    e.response["Error"]["Code"]) and simpler exception shapes."""
    response = getattr(e, "response", None)
    if isinstance(response, dict):
        code = response.get("Error", {}).get("Code", "")
        if code:
            return str(code)
    return e.__class__.__name__


def _bucket() -> str:
    return os.environ.get("RUN_ARCHIVE_BUCKET", "").strip()


def _environment() -> str:
    """Key segment isolating environments that share one bucket: dev and prod
    both archive to kairos-victory-runs, and interleaved dev dry-run records
    would pollute the prod forensic trail. ENVIRONMENT is set by deploy.sh;
    a context without it (run_local.py) archives under `local`."""
    return os.environ.get("ENVIRONMENT", "").strip() or "local"


def _client():
    """The package's one boto3 S3 client, cached across warm invocations.
    Imported lazily so test contexts without boto3 can still import this
    module; tests inject a fake by setting `_s3_client`."""
    global _s3_client
    if _s3_client is None:
        import boto3
        from botocore.config import Config

        # Everything through this client is best-effort observability that
        # runs inside the tick's Lambda budget (archive writes, alert-state
        # load/save, the digest's marker and ~hundreds of small reads): bound
        # each call so a slow S3 costs seconds, never the post. Defaults would
        # be 60s per attempt with 5 retries — one stall could eat the invocation.
        _s3_client = boto3.client(
            "s3",
            region_name=os.environ.get("AWS_REGION", "us-east-1"),
            config=Config(connect_timeout=3, read_timeout=5, retries={"max_attempts": 2}),
        )
    return _s3_client


def archive_run(market_key: str, payload: dict) -> Optional[str]:
    """Write one run's payload to
    `s3://$RUN_ARCHIVE_BUCKET/victory_runs/<env>/<market>/<YYYY-MM-DD>/<ts>_<anchor>.json`.

    Returns the object key, or None when archival is disabled or failed.
    Never raises.
    """
    global _disabled_logged
    bucket = _bucket()
    if not bucket:
        if not _disabled_logged:
            logger.info("RUN_ARCHIVE_BUCKET not set — run archival disabled")
            _disabled_logged = True
        return None

    try:
        now = datetime.now(timezone.utc)
        anchor = payload.get("anchor_block") or 0
        key = (
            f"{ARCHIVE_PREFIX}/{_environment()}/{market_key}/{now.strftime('%Y-%m-%d')}/"
            f"{int(time.time())}_{anchor}.json"
        )
        # default=str catches anything non-JSON-native (HexBytes, dataclasses,
        # Decimals) rather than dropping the whole record over one field.
        body = json.dumps(payload, default=str, separators=(",", ":"))
        _client().put_object(
            Bucket=bucket,
            Key=key,
            Body=body.encode("utf-8"),
            ContentType="application/json",
        )
        logger.info("archived run to s3://%s/%s (%d bytes)", bucket, key, len(body))
        return key
    except Exception as e:  # noqa: BLE001 — archival must never block the tick
        logger.warning("run archival failed (non-blocking): %s", e)
        return None
