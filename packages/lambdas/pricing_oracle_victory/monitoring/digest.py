"""
Daily digest — one Slack message per environment summarising the last 24h of
ticks for every market, built from the S3 run archive.

Routine posts no longer card (config.POST_CARD_MODE), so this is where "does
it look normal" lives: per market, how many ticks ran and how many posted (and
why), failures and clamps, the utilization range, each tenor's current quote
with its day range, the time of the last post, and the alert kinds seen (an
acking-style condition — IRM / pool-config drift — appears on the tick that
paged it; paging is the acknowledgement). The markets are the ENABLED
entries of the deployed schedule file, not the archive's folders, and an
enabled oracle with NO archived ticks is called out — a schedule that stopped
firing is exactly the failure no in-run alert can raise.

WHEN: at DIGEST_AT local time in DIGEST_TZ (default 08:30 America/New_York),
covering the 24h that ended then — "the day up to this morning" for whoever
reads it, not a UTC day that ended at 8pm the evening before. Runs inside the
ordinary tick: the first invocation after the digest time leases the day by
writing a marker object `victory_runs/<env>/digest/<local date>.json` with
`IfNoneMatch="*"`, so of the per-chain invocations that fire together only
one posts; the marker becomes a receipt only once Slack accepts the message,
and a lease that never turned into a receipt is taken over after LEASE_SEC.
Self-healing: a missed tick at the digest time is caught by the next one,
and the window is always exactly the previous one, so nothing is back-filled
twice. Windows are contiguous across DST changes (each ends at
the local digest time, so one is 23h and one 25h a year).

Enabled by default in prod only (DIGEST_ENABLED overrides). Best-effort like
the rest of monitoring/: never raises into the handler, and bails when the
Lambda budget is nearly spent.
"""

from __future__ import annotations

import json
import logging
import os
import time
from collections import Counter
from datetime import datetime, timedelta, timezone, tzinfo
from typing import Optional

import schedules
from monitoring.watchdog import GRACE_SEC
from output.archive import (ARCHIVE_PREFIX, S3_MISSING_CODES, _bucket, _client,
                            _environment, s3_error_code)
from output.poster import apy_float_to_wad

logger = logging.getLogger(__name__)

DEFAULT_DIGEST_AT = "08:30"
DEFAULT_DIGEST_TZ = "America/New_York"

# Never start a digest with less than this much Lambda budget left: a 3-market
# day is ~300 small S3 GETs, and the marker is already claimed by then.
MIN_BUDGET_SEC = 60.0
# …and stop when this much is left: the watchdog pages GRACE_SEC before the
# runtime deadline (a digest still reading then would raise a timeout alert
# for a run whose posts all succeeded), and the Slack post (5s timeout) plus
# the receipt PUT (bounded S3 client) must still fit before that. Stopping
# leaves the lease undelivered; the next tick past LEASE_SEC finishes the job.
READ_RESERVE_SEC = GRACE_SEC + 15.0

_now_mono = time.monotonic   # patched in tests


class OutOfBudget(RuntimeError):
    """The digest's share of the Lambda budget ran out mid-read."""

_done_labels: set = set()   # this container's memory — the cheap warm-path check


def digest_enabled() -> bool:
    raw = os.environ.get("DIGEST_ENABLED", "").strip().lower()
    if raw in ("true", "1", "yes"):
        return True
    if raw in ("false", "0", "no"):
        return False
    return _environment() == "prod"


def digest_schedule() -> tuple[int, int, tzinfo]:
    """(hour, minute, tz) the digest is due at. A malformed value falls back
    to the default with a warning rather than silencing the digest."""
    raw = os.environ.get("DIGEST_AT", "").strip() or DEFAULT_DIGEST_AT
    try:
        hh, mm = (int(x) for x in raw.split(":"))
        if not (0 <= hh < 24 and 0 <= mm < 60):
            raise ValueError(raw)
    except ValueError:
        logger.warning("DIGEST_AT=%r is not HH:MM — using %s", raw, DEFAULT_DIGEST_AT)
        hh, mm = (int(x) for x in DEFAULT_DIGEST_AT.split(":"))
    name = os.environ.get("DIGEST_TZ", "").strip() or DEFAULT_DIGEST_TZ
    try:
        from zoneinfo import ZoneInfo   # tzdata is in requirements.txt: the Lambda
        tz: tzinfo = ZoneInfo(name)     # image does not ship a system tz database
    except Exception as e:  # noqa: BLE001
        logger.warning("DIGEST_TZ=%r unavailable (%s) — using UTC", name, e)
        tz = timezone.utc
    return hh, mm, tz


def digest_window(now: Optional[datetime] = None) -> tuple[datetime, datetime]:
    """The most recent window that has closed: (start, end), tz-aware in the
    digest tz, each boundary at the local digest time. `end` is today's digest
    time if it has passed, else yesterday's; `start` is the digest time the
    day before `end` (contiguous across DST, hence not a flat 24h)."""
    hh, mm, tz = digest_schedule()
    local = (now or datetime.now(timezone.utc)).astimezone(tz)
    end = local.replace(hour=hh, minute=mm, second=0, microsecond=0)
    if end > local:
        end -= timedelta(days=1)
    return end - timedelta(days=1), end


def _label(end: datetime) -> str:
    return end.date().isoformat()


def _marker_key(label: str) -> str:
    return f"{ARCHIVE_PREFIX}/{_environment()}/digest/{label}.json"


# A claim is a LEASE, not a receipt. The marker is written before the archive
# reads and the Slack post; if either fails (S3 listing, Slack non-2xx, a
# timeout) the marker stays claimed-but-undelivered and a later invocation may
# take it over once the lease has aged past this. Long enough that a slow but
# healthy digest is never duplicated by the next tick.
LEASE_SEC = 20 * 60


def _read_marker(label: str) -> tuple[Optional[dict], Optional[str]]:
    """(marker, etag), or (None, None) when there is no marker yet."""
    try:
        resp = _client().get_object(Bucket=_bucket(), Key=_marker_key(label))
        return json.loads(resp["Body"].read()), resp.get("ETag")
    except Exception as e:  # noqa: BLE001
        if s3_error_code(e) in S3_MISSING_CODES:
            return None, None
        raise


def _claim(label: str, now: Optional[datetime] = None) -> bool:
    """Take the window's lease. True → this invocation builds and posts.

    First claimant writes the marker with `IfNoneMatch="*"`, so of the
    per-chain invocations that fire together exactly one proceeds. A marker
    that says `delivered` ends it for good; one that is merely claimed can be
    taken over after LEASE_SEC (the earlier attempt died or Slack refused) —
    conditionally on the ETag that was read (`IfMatch`), so two invocations
    that both see the same expired lease cannot both win it. Any S3 error →
    False: the next invocation retries; nobody double-posts."""
    if label in _done_labels:
        return False
    key = _marker_key(label)
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    try:
        marker, etag = _read_marker(label)
        if marker is None:
            _client().put_object(Bucket=_bucket(), Key=key, ContentType="application/json",
                                 Body=json.dumps({"claimed_at": now.isoformat()}).encode(),
                                 IfNoneMatch="*")
            return True
        if marker.get("delivered"):
            _done_labels.add(label)
            return False
        claimed_at = datetime.fromisoformat(marker["claimed_at"])
        if (now - claimed_at).total_seconds() < LEASE_SEC:
            return False                       # someone else is on it
        if not etag:
            logger.warning("digest %s: expired lease but no ETag to take it over safely", label)
            return False
        logger.warning("digest %s: taking over a lease claimed at %s and never delivered",
                       label, marker["claimed_at"])
        _client().put_object(Bucket=_bucket(), Key=key, ContentType="application/json",
                             Body=json.dumps({"claimed_at": now.isoformat(),
                                              "takeover_of": marker["claimed_at"]}).encode(),
                             IfMatch=etag)
        return True
    except Exception as e:  # noqa: BLE001
        if s3_error_code(e) not in ("PreconditionFailed", "412"):
            logger.warning("digest claim failed for %s: %s", label, e)
        return False


def _mark_delivered(label: str) -> None:
    """Turn the lease into a receipt. If this write fails the lease simply
    expires and a later invocation re-posts — a duplicate, never a silence."""
    _done_labels.add(label)
    try:
        _client().put_object(Bucket=_bucket(), Key=_marker_key(label), ContentType="application/json",
                             Body=json.dumps({"delivered": True,
                                              "delivered_at": datetime.now(timezone.utc).isoformat()}).encode())
    except Exception as e:  # noqa: BLE001
        logger.warning("digest %s posted but the receipt did not save: %s", label, e)


def _list_keys(prefix: str) -> list[str]:
    s3, bucket, keys, token = _client(), _bucket(), [], None
    while True:
        kw = {"Bucket": bucket, "Prefix": prefix}
        if token:
            kw["ContinuationToken"] = token
        page = s3.list_objects_v2(**kw)
        keys.extend(o["Key"] for o in page.get("Contents", []))
        if not page.get("IsTruncated"):
            return keys
        token = page.get("NextContinuationToken")


def _markets() -> list[str]:
    """The oracles the digest expects a tick from: every ENABLED entry of the
    deployed schedule file, by label. Deliberately NOT a listing of the
    archive's folders — a folder outlives its oracle (a label renamed, a market
    retired) and the prefix also holds non-market objects (alert_baselines/),
    each of which would then read as a market whose schedule stopped firing.
    The file ships in the image (exempted in .dockerignore) and deploy.sh
    creates the EventBridge schedules from the same checkout, so this is what
    SHOULD be firing; a missing file raises and the lease is left to retry."""
    return schedules.enabled_labels(schedules.deployed_file(_environment()))


def _read_window(market: str, start: datetime, end: datetime,
                 deadline: Optional[float] = None) -> list[tuple[int, dict]]:
    """[(unix_ts, payload)] for `market` with start <= ts < end, in time order.
    Archive folders are UTC dates and the ts is the key's own `<ts>_<anchor>`
    stamp, so the window spans one or two folders and is filtered by ts.

    Two failure classes, deliberately kept apart: a record that cannot be
    PARSED (unexpected key shape, bad JSON) is skipped — one bad record must
    not sink the day. A record that cannot be FETCHED (timeout, AccessDenied,
    5xx) RAISES — an incomplete summary would be delivered and receipted as
    the day's digest, undercounting failures or hiding a standing alert;
    raising leaves the lease for a later tick to retry. `deadline` (a
    monotonic timestamp) is checked before every fetch for the same reason."""
    lo, hi = int(start.timestamp()), int(end.timestamp())
    day = start.astimezone(timezone.utc).date()
    last = end.astimezone(timezone.utc).date()
    out = []
    while day <= last:
        prefix = f"{ARCHIVE_PREFIX}/{_environment()}/{market}/{day.isoformat()}/"
        for key in _list_keys(prefix):
            try:
                ts = int(key.rsplit("/", 1)[1].split("_", 1)[0])
            except ValueError:
                logger.warning("digest: skipping %s: unexpected key shape", key)
                continue
            if not (lo <= ts < hi):
                continue
            if deadline is not None and _now_mono() > deadline:
                raise OutOfBudget(f"{market}: budget exhausted after {len(out)} records")
            body = _client().get_object(Bucket=_bucket(), Key=key)["Body"].read()
            try:
                out.append((ts, json.loads(body)))
            except ValueError as e:
                logger.warning("digest: skipping %s: %s", key, e)
        day += timedelta(days=1)
    out.sort(key=lambda x: x[0])
    return out




def summarise(market: str, ticks: list[tuple[int, dict]]) -> dict:
    """Reduce a market's window to the numbers the digest prints. Pure."""
    if not ticks:
        return {"market": market, "ticks": 0}
    kinds: Counter = Counter()
    failed = clamped = dry = 0
    last_post_ts = None
    utils: list[float] = []
    per_tenor: dict[int, dict] = {}
    alert_ticks: Counter = Counter()
    for ts, p in ticks:
        u = p.get("u_incept")
        if isinstance(u, (int, float)):
            utils.append(float(u))
        for k in p.get("alerts") or []:
            alert_ticks[k] += 1
        for q in p.get("quotes") or []:
            t = int(q["tenor_days"])
            slot = per_tenor.setdefault(t, {"up": [], "lo": []})
            slot["up"].append(float(q["up_premium_apy"]))
            slot["lo"].append(float(q["lo_premium_apy"]))
            il = q.get("inventory_lean")
            if isinstance(il, dict) and "state" in il:
                slot.setdefault("lean", []).append(
                    (float(il["state"]), float(il.get("lean", 0.0)), il.get("mode")))
            fd = q.get("fee_discount")
            if isinstance(fd, dict) and isinstance(fd.get("up"), dict) and isinstance(fd.get("lo"), dict):
                slot.setdefault("fee_discount", []).append(
                    (float(fd["up"].get("discount", 0.0)), float(fd["lo"].get("discount", 0.0)),
                     fd.get("mode")))
        tx = p.get("tx_hash")
        if p.get("error_reason"):
            failed += 1
        elif tx == "DRY_RUN_SKIPPED":
            dry += 1
        elif tx:
            kinds[(p.get("decision") or {}).get("kind") or "post"] += 1
            last_post_ts = ts
            quotes = p.get("quotes") or []
            up, lo = p.get("posted_up_wad"), p.get("posted_lo_wad")
            if up and lo and quotes and (
                [int(x) for x in up] != [apy_float_to_wad(q["up_premium_apy"]) for q in quotes]
                or [int(x) for x in lo] != [apy_float_to_wad(q["lo_premium_apy"]) for q in quotes]
            ):
                clamped += 1
    return {
        "market": market,
        "ticks": len(ticks),
        "posts": sum(kinds.values()),
        "post_kinds": dict(kinds),
        "dry": dry,
        "failed": failed,
        "clamped": clamped,
        "util": (min(utils), max(utils)) if utils else None,
        "tenors": {t: {"up": s["up"][-1], "up_min": min(s["up"]), "up_max": max(s["up"]),
                       "lo": s["lo"][-1], "lo_min": min(s["lo"]), "lo_max": max(s["lo"]),
                       # Inventory lean, when the market has one: the last tick's
                       # book state and lean, the day's largest |state|, the mode.
                       **({"lean": {"state": s["lean"][-1][0],
                                    "state_abs_max": max(abs(x[0]) for x in s["lean"]),
                                    "lean": s["lean"][-1][1],
                                    "mode": s["lean"][-1][2]}}
                          if s.get("lean") else {}),
                       # Utilization-fee discount, when the market has one: the
                       # last tick's discount per side and the mode.
                       **({"fee_discount": {"up": s["fee_discount"][-1][0],
                                            "lo": s["fee_discount"][-1][1],
                                            "mode": s["fee_discount"][-1][2]}}
                          if s.get("fee_discount") else {})}
                   for t, s in sorted(per_tenor.items())},
        "last_post_ts": last_post_ts,
        "alert_ticks": dict(alert_ticks),
    }


def _render_market(s: dict, tz: tzinfo) -> str:
    if s["ticks"] == 0:
        return f"{s['market']} — NO TICKS ARCHIVED — is the schedule firing?"
    kinds = ", ".join(f"{n} {k}" for k, n in sorted(s["post_kinds"].items()))
    head = (f"{s['market']} — {s['ticks']} ticks · {s['posts']} posts"
            + (f" ({kinds})" if kinds else "")
            + (f" · {s['dry']} dry" if s["dry"] else "")
            + f" · {s['failed']} failed · {s['clamped']} clamped")
    bits = []
    if s["util"]:
        lo, hi = s["util"]
        bits.append(f"util {lo * 100:.1f}–{hi * 100:.1f}%")
    if s["last_post_ts"]:
        bits.append("last post " + datetime.fromtimestamp(s["last_post_ts"], tz).strftime("%H:%M %Z"))
    lines = [head, "  " + " · ".join(bits) if bits else ""]
    lines.append(f"  {'tenor':>5}  {'offer':>6} {'(day range)':>13}   {'bid':>6} {'(day range)':>13}")
    for t, v in s["tenors"].items():
        lines.append(
            f"  {str(t) + 'd':>5}  {v['up'] * 100:>5.2f}% {v['up_min'] * 100:>5.2f}–{v['up_max'] * 100:<5.2f}%  "
            f"  {v['lo'] * 100:>5.2f}% {v['lo_min'] * 100:>5.2f}–{v['lo_max'] * 100:<5.2f}%"
        )
    leans = [(t, v["lean"]) for t, v in s["tenors"].items() if "lean" in v]
    if leans:
        lines.append("  lean: " + " · ".join(
            f"{t}d {l['state']:+.2f} (|max| {l['state_abs_max']:.2f}) {l['lean'] * 1e4:.1f}bp"
            + (" observe" if l["mode"] == "observe" else "")
            for t, l in leans))
    discounts = [(t, v["fee_discount"]) for t, v in s["tenors"].items() if "fee_discount" in v]
    if discounts:
        lines.append("  fee discount: " + " · ".join(
            f"{t}d up {d['up'] * 1e4:.1f}bp lo {d['lo'] * 1e4:.1f}bp"
            + (" observe" if d["mode"] == "observe" else "")
            for t, d in discounts))
    if s["alert_ticks"]:
        parts = []
        for k, n in sorted(s["alert_ticks"].items()):
            parts.append(f"{k} ×{n}")
        lines.append("  alerts: " + "; ".join(parts))
    return "\n".join(l for l in lines if l)


def build_blocks(start: datetime, end: datetime, summaries: list[dict]) -> list:
    header = (f":clipboard: {_environment()} daily digest · "
              f"{start:%a %H:%M} → {end:%a %b %-d %H:%M %Z}")
    blocks: list = [{"type": "header", "text": {"type": "plain_text", "text": header, "emoji": True}}]
    if not summaries:
        blocks.append({"type": "section", "text": {"type": "mrkdwn",
                       "text": "No enabled oracles in the deployed schedule file."}})
    for s in summaries:   # one block per market: Slack caps a section at 3000 chars
        blocks.append({"type": "section",
                       "text": {"type": "mrkdwn", "text": "```" + _render_market(s, end.tzinfo) + "```"}})
    return blocks


def maybe_post_daily_digest(now: Optional[datetime] = None,
                            budget_sec: Optional[float] = None) -> Optional[str]:
    """Post the most recent closed window's digest if unclaimed. Returns the
    window label (local date it ended on) when this invocation posted, else
    None. Never raises."""
    # Absolute deadline fixed on ENTRY, before the claim's own S3 round-trips,
    # so nothing this function does can stretch the budget it was given.
    deadline = None if budget_sec is None else _now_mono() + budget_sec - READ_RESERVE_SEC
    try:
        if not digest_enabled() or not _bucket():
            return None
        if budget_sec is not None and budget_sec < MIN_BUDGET_SEC:
            logger.info("digest deferred: %.0fs of Lambda budget left", budget_sec)
            return None
        start, end = digest_window(now)
        label = _label(end)
        if not _claim(label, now):
            return None
        summaries = [summarise(m, _read_window(m, start, end, deadline)) for m in _markets()]
        if deadline is not None and _now_mono() > deadline:
            raise OutOfBudget("no time left to post")
        from monitoring.slack import _post, set_service   # late: keeps import graph acyclic
        set_service("risk-premium-oracle")
        if not _post(build_blocks(start, end, summaries)):
            logger.warning("digest %s built but Slack did not accept it — lease left to expire", label)
            return None
        _mark_delivered(label)
        return label
    except Exception as e:  # noqa: BLE001 — observability never breaks the tick
        logger.warning("daily digest failed (non-blocking) — lease left to expire: %s", e,
                       exc_info=not isinstance(e, OutOfBudget))
        return None
