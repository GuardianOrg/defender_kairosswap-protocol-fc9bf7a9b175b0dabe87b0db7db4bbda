"""
Durable memory for the alert dedup set — one small JSON object in S3 — plus
the acknowledged baselines of the acking-style alerts (bottom of this file).

The orchestrator pages a market alert once per distinct condition and remembers
what it paged in an in-memory set, which a cold start forgets: a persistent
condition (e.g. a governance IRM change) then re-pages on every container
recycle. This module backs that memory
with `s3://$RUN_ARCHIVE_BUCKET/victory_runs/<env>/alert_state.json` so such a
condition pages exactly once across restarts and redeploys.

The state lives under the run-archive prefix DELIBERATELY: the execution role's
existing policy grants s3:PutObject on `victory_runs/*`, so persisting needs only
the matching read grants (s3:GetObject + s3:ListBucket, see README — without
ListBucket, S3 reports a missing object as AccessDenied and a first deploy is
indistinguishable from broken permissions) rather than a new bucket or path.

Entries carry the time they were paged and expire after ALERT_STATE_TTL_DAYS
(default 30) so a genuine recurrence of an identical condition months later
pages again, and the object cannot grow without bound.

Failure direction is the same as the in-memory design ("better a duplicate than
a silence"), with one asymmetry that matters: a failed LOAD returns None — "not
loaded" — never an empty set, because the caller's next save would overwrite the
good state in S3 with that emptiness. The caller skips durable reads/writes
until a load succeeds. Disabled (no RUN_ARCHIVE_BUCKET) also returns None; a
missing object (first run) is a successful empty load. Nothing here ever raises
into the tick.
"""

from __future__ import annotations

import json
import logging
import os
import time
from typing import Dict, Optional, Tuple

# Same bucket, same prefix, same bounded client as the run archive: the
# role's existing PutObject grant covers writes, and there is one place
# (output/archive.py) where S3 timeouts and layout are decided.
from output.archive import (ARCHIVE_PREFIX, S3_MISSING_CODES, _bucket, _client,
                            _environment, s3_error_code)

logger = logging.getLogger(__name__)

DEFAULT_TTL_DAYS = 30.0

# One paged condition, as persisted: (market, kind, message, canonical detail).
AlertKey = Tuple[str, str, str, str]

_disabled_logged = False


def _key() -> str:
    return f"{ARCHIVE_PREFIX}/{_environment()}/alert_state.json"


def _ttl_sec() -> float:
    try:
        days = float(os.environ.get("ALERT_STATE_TTL_DAYS", "") or DEFAULT_TTL_DAYS)
    except ValueError:
        days = DEFAULT_TTL_DAYS
    return days * 86400.0


def load_paged_keys() -> Optional[Dict[AlertKey, float]]:
    """The paged conditions from previous containers, as {key: paged-at unix ts},
    with entries older than the TTL dropped.

    Returns None — "not loaded", the caller must not save — when persistence is
    disabled or S3 fails; a missing object is a successful EMPTY load ({}), the
    normal first run. Never raises.
    """
    global _disabled_logged
    bucket = _bucket()
    if not bucket:
        if not _disabled_logged:
            logger.info("RUN_ARCHIVE_BUCKET not set — alert-state persistence disabled")
            _disabled_logged = True
        return None

    try:
        obj = _client().get_object(Bucket=bucket, Key=_key())
        rows = json.loads(obj["Body"].read())
        cutoff = time.time() - _ttl_sec()
        keys: Dict[AlertKey, float] = {}
        expired = 0
        for row in rows:
            if not (isinstance(row, list) and len(row) == 2
                    and isinstance(row[0], list) and len(row[0]) == 4):
                continue
            key, ts = tuple(row[0]), float(row[1])
            if ts >= cutoff:
                keys[key] = ts
            else:
                expired += 1
    except Exception as e:  # noqa: BLE001 — a load failure or malformed state must re-page, not raise
        if s3_error_code(e) in S3_MISSING_CODES:
            return {}  # first run — nothing persisted yet
        logger.warning("alert-state load failed (durable dedup off until it succeeds): %s", e)
        return None

    logger.info("loaded %d paged-alert keys (%d expired) from s3://%s/%s",
                len(keys), expired, bucket, _key())
    return keys


def save_paged_keys(keys: Dict[AlertKey, float]) -> None:
    """Persist the full paged-condition map. No-op when disabled; never raises."""
    bucket = _bucket()
    if not bucket:
        return
    try:
        body = json.dumps(sorted([list(k), ts] for k, ts in keys.items()),
                          separators=(",", ":"))
        _client().put_object(
            Bucket=bucket,
            Key=_key(),
            Body=body.encode("utf-8"),
            ContentType="application/json",
        )
    except Exception as e:  # noqa: BLE001 — persistence is never load-bearing
        logger.warning("alert-state save failed (non-blocking): %s", e)


# ── Acking-style baselines ────────────────────────────────────────────
#
# For the alerts that compare a live value against an acknowledged baseline
# (Aave IRM params, pool config), paging IS the acknowledgement: the values
# just paged become the baseline the next comparison is made against, so a
# second change reports the true previous values (4.1% → 4.2%, not the
# schedule's 4.0% → 4.2%) and nobody has to bump the schedule entry, which
# only seeds the very first comparison. Persisted next to the dedup memory,
# ONE OBJECT PER MARKET — `victory_runs/<env>/alert_baselines/<market>.json`
# as {alert kind: {"values": …, "acked_at": delivery unix ts}} — so a write
# only ever carries one market's values, and copies merge by `acked_at`.
# Read EVERY TICK, not once per container: chain invocations never overlap for
# a market, but Lambda may run them in any warm container, so a container's
# copy can be stale the moment another one acknowledges. Same failure
# contract as the paged keys: None = not loaded (the caller falls back to what
# it last knew, then the schedule seed), never raises.

def _baseline_key(market: str) -> str:
    return f"{ARCHIVE_PREFIX}/{_environment()}/alert_baselines/{market}.json"


def load_baseline(market: str) -> Optional[Dict[str, dict]]:
    """{kind: baseline} for `market` from previous containers; None when
    disabled or the load failed; {} on the first run. Never raises."""
    bucket = _bucket()
    if not bucket:
        return None
    try:
        obj = _client().get_object(Bucket=bucket, Key=_baseline_key(market))
        raw = json.loads(obj["Body"].read())
        out = ({str(k): {"values": v["values"], "acked_at": float(v["acked_at"])}
                for k, v in raw.items()
                if isinstance(v, dict) and isinstance(v.get("values"), dict)
                and isinstance(v.get("acked_at"), (int, float))}
               if isinstance(raw, dict) else {})
    except Exception as e:  # noqa: BLE001 — fall back to the schedule seed, never raise
        if s3_error_code(e) in S3_MISSING_CODES:
            return {}
        logger.warning("[%s] alert-baseline load failed (schedule seed in use until it succeeds): %s",
                       market, e)
        return None
    logger.info("[%s] loaded acknowledged baselines %s from s3://%s/%s",
                market, sorted(out), bucket, _baseline_key(market))
    return out


def save_baseline(market: str, baseline: Dict[str, dict]) -> bool:
    """Persist one market's {kind: baseline}. Returns whether S3 accepted it
    (False when disabled or failed — the caller keeps the values pending).
    Never raises."""
    bucket = _bucket()
    if not bucket:
        return False
    try:
        _client().put_object(
            Bucket=bucket,
            Key=_baseline_key(market),
            Body=json.dumps(baseline, sort_keys=True, separators=(",", ":")).encode("utf-8"),
            ContentType="application/json",
        )
        return True
    except Exception as e:  # noqa: BLE001 — persistence is never load-bearing
        logger.warning("[%s] alert-baseline save failed (non-blocking): %s", market, e)
        return False
