"""
Daily digest: one Slack message per env per day, built from the run archive,
covering the 24h that ended at the local digest time (08:30 New York by
default). Claimed once via an S3 marker so concurrent per-chain invocations
don't duplicate it. Prod-only by default; never raises; bails on a thin budget.
"""

import io
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

import monitoring.digest as digest
import monitoring.slack as slack
import output.archive as archive_mod
import schedules
from output.poster import apy_float_to_wad

NY = ZoneInfo("America/New_York")


class _ClientError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.response = {"Error": {"Code": code}}


class _FakeS3:
    """list_objects_v2 (Prefix, Delimiter, pagination) / get_object / put_object
    with IfNoneMatch — the subset the digest uses."""

    def __init__(self):
        self.store: dict[str, bytes] = {}
        self.etags: dict[str, str] = {}
        self.fail_put = False
        self.fail_get_keys: set = set()      # transport failure on these keys
        self.page_size = 1000
        self._version = 0

    def put_object(self, *, Bucket, Key, Body, ContentType, IfNoneMatch=None, IfMatch=None):
        if self.fail_put:
            raise RuntimeError("s3 down")
        if IfNoneMatch == "*" and Key in self.store:
            raise _ClientError("PreconditionFailed")
        if IfMatch is not None and self.etags.get(Key) != IfMatch:
            raise _ClientError("PreconditionFailed")
        self._version += 1
        self.store[Key] = Body
        self.etags[Key] = f'"v{self._version}"'

    def get_object(self, *, Bucket, Key):
        if Key in self.fail_get_keys:
            raise _ClientError("RequestTimeout")
        if Key not in self.store:
            raise _ClientError("NoSuchKey")
        return {"Body": io.BytesIO(self.store[Key]), "ETag": self.etags.get(Key)}

    def list_objects_v2(self, *, Bucket, Prefix, Delimiter=None, ContinuationToken=None):
        keys = sorted(k for k in self.store if k.startswith(Prefix))
        if Delimiter:
            cps = sorted({Prefix + k[len(Prefix):].split(Delimiter, 1)[0] + Delimiter
                          for k in keys if Delimiter in k[len(Prefix):]})
            return {"CommonPrefixes": [{"Prefix": p} for p in cps], "Contents": []}
        start = int(ContinuationToken or 0)
        chunk = keys[start:start + self.page_size]
        more = start + self.page_size < len(keys)
        out = {"Contents": [{"Key": k} for k in chunk], "IsTruncated": more}
        if more:
            out["NextContinuationToken"] = str(start + self.page_size)
        return out


@pytest.fixture
def s3(monkeypatch, schedule_file):
    fake = _FakeS3()
    monkeypatch.setenv("RUN_ARCHIVE_BUCKET", "b")
    monkeypatch.setenv("ENVIRONMENT", "prod")
    for v in ("DIGEST_ENABLED", "DIGEST_AT", "DIGEST_TZ"):
        monkeypatch.delenv(v, raising=False)
    monkeypatch.setattr(archive_mod, "_s3_client", fake)
    monkeypatch.setattr(digest, "_done_labels", set())
    return fake


SCHEDULE = {
    "defaults": {"schedule": "rate(15 minutes)"},
    "chains": {
        "mainnet": {"oracles": [
            {"riskPremiumContract": "0x" + "9d" * 20, "modelKey": "aaveUsdcBorrow", "tenors": [30]},
            {"enabled": False, "riskPremiumContract": "0x" + "47" * 20, "modelKey": "aaveUsdtBorrow",
             "tenors": [30], "_note": "parked"},
        ]},
        "base": {"oracles": [
            {"riskPremiumContract": "0x" + "34" * 20, "modelKey": "aaveUsdcBorrow", "tenors": [30]},
        ]},
    },
}


@pytest.fixture
def schedule_file(tmp_path, monkeypatch):
    """The deployed schedule file the digest takes its market list from: two
    enabled oracles (mainnet + base USDC) and one parked."""
    path = tmp_path / "schedules.prod.json"
    path.write_text(json.dumps(SCHEDULE))
    monkeypatch.setattr(schedules, "deployed_file", lambda env: tmp_path / f"schedules.{env}.json")
    return path


@pytest.fixture
def posted(monkeypatch):
    calls = []
    monkeypatch.setattr(slack, "_post", lambda blocks: calls.append(blocks) or True)
    return calls


NOW = datetime(2026, 9, 11, 8, 37, tzinfo=NY)            # first tick after 08:30 NY
START = datetime(2026, 9, 10, 8, 30, tzinfo=NY)          # window: yesterday 08:30 →
END = datetime(2026, 9, 11, 8, 30, tzinfo=NY)            #         this morning 08:30
T0 = int(START.timestamp())
LABEL = "2026-09-11"


def _tick(s3, market, ts, *, up=0.012, lo=0.009, u=0.88, tx=None, kind="", age=3600,
          error=None, alerts=(), clamp_up=None):
    """One archive record at unix `ts`, filed under its UTC date like archive_run does."""
    quotes = [{"tenor_days": 30, "up_premium_apy": up, "lo_premium_apy": lo}]
    payload = {
        "market": market, "u_incept": u, "quotes": quotes,
        "decision": {"should_post": bool(tx), "reason": "", "kind": kind,
                     "max_delta_bps": 0.0, "age_sec": age},
        "tx_hash": tx, "error_reason": error, "alerts": list(alerts),
        "posted_up_wad": [clamp_up if clamp_up is not None else apy_float_to_wad(up)] if tx else None,
        "posted_lo_wad": [apy_float_to_wad(lo)] if tx else None,
    }
    day = datetime.fromtimestamp(ts, timezone.utc).date().isoformat()
    s3.store[f"victory_runs/prod/{market}/{day}/{ts}_100.json"] = json.dumps(payload).encode()


def _text(calls):
    return "\n".join(b["text"]["text"] for b in calls[-1])


# ── when it runs ──────────────────────────────────────────────────────

def test_window_ends_at_the_local_digest_time(monkeypatch):
    assert digest.digest_window(NOW) == (START, END)
    before = datetime(2026, 9, 11, 8, 12, tzinfo=NY)         # not yet 08:30 → yesterday's window
    assert digest.digest_window(before) == (START - timedelta(days=1), START)
    monkeypatch.setenv("DIGEST_AT", "06:00")
    s, e = digest.digest_window(NOW)
    assert (e.hour, e.minute, e.date().isoformat()) == (6, 0, "2026-09-11")
    assert s == e - timedelta(days=1)


def test_window_is_contiguous_across_dst():
    # DST ends Sun 2026-11-01 02:00 in New York: the window ending that morning
    # is 25h long, so no tick falls between two digests.
    s, e = digest.digest_window(datetime(2026, 11, 1, 9, 0, tzinfo=NY))
    assert e.strftime("%Y-%m-%d %H:%M %Z") == "2026-11-01 08:30 EST"
    assert s.strftime("%Y-%m-%d %H:%M %Z") == "2026-10-31 08:30 EDT"
    # Same-zone datetime subtraction is wall-clock in Python; elapsed time is
    # what the archive filter uses (timestamps), and that is the 25h.
    assert e.timestamp() - s.timestamp() == 25 * 3600


def test_bad_schedule_values_fall_back_not_silence(monkeypatch):
    monkeypatch.setenv("DIGEST_AT", "half past eight")
    monkeypatch.setenv("DIGEST_TZ", "Mars/Olympus_Mons")
    hh, mm, tz = digest.digest_schedule()
    assert (hh, mm) == (8, 30) and tz == timezone.utc


def test_prod_only_by_default(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "prod")
    assert digest.digest_enabled() is True
    monkeypatch.setenv("ENVIRONMENT", "dev")
    assert digest.digest_enabled() is False
    monkeypatch.setenv("DIGEST_ENABLED", "true")
    assert digest.digest_enabled() is True
    monkeypatch.setenv("ENVIRONMENT", "prod")
    monkeypatch.setenv("DIGEST_ENABLED", "false")
    assert digest.digest_enabled() is False


def test_no_bucket_or_disabled_is_a_noop(monkeypatch, posted):
    monkeypatch.setenv("ENVIRONMENT", "prod")
    monkeypatch.delenv("RUN_ARCHIVE_BUCKET", raising=False)
    assert digest.maybe_post_daily_digest(NOW) is None
    monkeypatch.setenv("RUN_ARCHIVE_BUCKET", "b")
    monkeypatch.setenv("ENVIRONMENT", "dev")
    assert digest.maybe_post_daily_digest(NOW) is None
    assert posted == []


def test_thin_budget_defers_without_claiming(s3, posted):
    assert digest.maybe_post_daily_digest(NOW, budget_sec=10) is None
    assert posted == [] and not any("digest" in k for k in s3.store)


# ── claim: once per env per window, across invocations and containers ─

def test_posts_once_and_marks_the_window(s3, posted):
    _tick(s3, "mainnet-aaveUsdcBorrow", T0 + 60, tx="0x1", kind="heartbeat")
    assert digest.maybe_post_daily_digest(NOW) == LABEL
    assert len(posted) == 1
    assert f"victory_runs/prod/digest/{LABEL}.json" in s3.store
    # Same container, next tick: nothing.
    assert digest.maybe_post_daily_digest(NOW + timedelta(minutes=15)) is None
    # Another container (cold memory), same window: the marker wins.
    digest._done_labels.clear()
    assert digest.maybe_post_daily_digest(NOW + timedelta(minutes=15)) is None
    assert len(posted) == 1


def test_claim_failure_does_not_post_or_raise(s3, posted):
    s3.fail_put = True
    assert digest.maybe_post_daily_digest(NOW) is None
    assert posted == []


# ── the claim is a lease: only Slack's acceptance makes it a receipt ──

def _marker(s3):
    return json.loads(s3.store[f"victory_runs/prod/digest/{LABEL}.json"])


def test_slack_refusal_leaves_the_lease_and_a_later_tick_retries(s3, monkeypatch):
    _tick(s3, "mainnet-aaveUsdcBorrow", T0 + 60, tx="0x1", kind="heartbeat")
    calls = []
    monkeypatch.setattr(slack, "_post", lambda blocks: calls.append(blocks) or False)   # Slack says no
    assert digest.maybe_post_daily_digest(NOW) is None
    assert len(calls) == 1 and not _marker(s3).get("delivered")

    # Within the lease nobody else takes it (even a cold container).
    digest._done_labels.clear()
    assert digest.maybe_post_daily_digest(NOW + timedelta(minutes=5)) is None
    assert len(calls) == 1

    # Past the lease, the next tick takes it over; Slack is back → receipt.
    monkeypatch.setattr(slack, "_post", lambda blocks: calls.append(blocks) or True)
    assert digest.maybe_post_daily_digest(NOW + timedelta(minutes=25)) == LABEL
    assert len(calls) == 2 and _marker(s3)["delivered"] is True

    # And a receipt is final, for every container.
    digest._done_labels.clear()
    assert digest.maybe_post_daily_digest(NOW + timedelta(hours=3)) is None
    assert len(calls) == 2


def test_expired_lease_takeover_is_won_by_exactly_one_invocation(s3, posted, monkeypatch):
    _tick(s3, "mainnet-aaveUsdcBorrow", T0 + 60, tx="0x1")
    monkeypatch.setattr(slack, "_post", lambda blocks: False)        # first attempt: Slack refuses
    assert digest.maybe_post_daily_digest(NOW) is None
    stale = _marker(s3)

    # Two chains' invocations both read the same expired lease before either
    # writes: simulate by having the second one read a marker that the first
    # already replaced.
    later = NOW + timedelta(minutes=25)
    real_read = digest._read_marker
    seen = []

    def read_then_race(label):
        marker, etag = real_read(label)
        seen.append(etag)
        if len(seen) == 1:                        # the other invocation wins the PUT first
            s3.put_object(Bucket="b", Key=f"victory_runs/prod/digest/{LABEL}.json",
                          Body=json.dumps({"claimed_at": later.isoformat()}).encode(),
                          ContentType="application/json")
        return marker, etag

    monkeypatch.setattr(digest, "_read_marker", read_then_race)
    digest._done_labels.clear()
    assert digest._claim(LABEL, later) is False, "stale ETag → the takeover PUT must fail"
    assert _marker(s3)["claimed_at"] == later.isoformat() and "takeover_of" not in _marker(s3)
    assert _marker(s3) != stale


def test_archive_read_failure_leaves_the_lease(s3, posted, monkeypatch):
    _tick(s3, "mainnet-aaveUsdcBorrow", T0 + 60, tx="0x1")
    real_markets = digest._markets
    monkeypatch.setattr(digest, "_markets", lambda: (_ for _ in ()).throw(RuntimeError("s3 listing down")))
    assert digest.maybe_post_daily_digest(NOW) is None
    assert posted == [] and not _marker(s3).get("delivered")

    monkeypatch.setattr(digest, "_markets", real_markets)   # listing works again
    digest._done_labels.clear()
    assert digest.maybe_post_daily_digest(NOW + timedelta(minutes=25)) == LABEL
    assert len(posted) == 1


def test_receipt_write_failure_is_a_duplicate_not_a_silence(s3, posted, monkeypatch):
    _tick(s3, "mainnet-aaveUsdcBorrow", T0 + 60, tx="0x1")
    real_put = s3.put_object

    def flaky_put(*, Body, **kw):
        if b'"delivered"' in Body:
            raise RuntimeError("s3 blip")
        real_put(Body=Body, **kw)

    s3.put_object = flaky_put
    assert digest.maybe_post_daily_digest(NOW) == LABEL       # posted; receipt lost
    assert len(posted) == 1
    assert digest.maybe_post_daily_digest(NOW + timedelta(minutes=25)) is None   # same container remembers
    digest._done_labels.clear()
    s3.put_object = real_put
    assert digest.maybe_post_daily_digest(NOW + timedelta(minutes=25)) == LABEL  # a cold one re-posts
    assert len(posted) == 2


# ── content ───────────────────────────────────────────────────────────

def test_digest_summarises_each_market(s3, posted):
    m = "mainnet-aaveUsdcBorrow"
    _tick(s3, m, T0 + 0, u=0.87, up=0.010, lo=0.008, tx="0x1", kind="bootstrap", age=0)
    _tick(s3, m, T0 + 900, u=0.88, up=0.011, lo=0.008)                    # skip
    _tick(s3, m, T0 + 1800, u=0.89, up=0.013, lo=0.009, tx="0x2", kind="drift",
          clamp_up=apy_float_to_wad(0.0125))                                # clamped
    _tick(s3, m, T0 + 2700, u=0.885, up=0.012, lo=0.009, error="RateChangeTooLarge(...)")
    _tick(s3, m, T0 + 20 * 3600, u=0.88, up=0.012, lo=0.009, age=5400,     # next UTC folder
          alerts=["irm_change", "flat_extrapolation"])
    _tick(s3, m, int(END.timestamp()), u=0.99, up=0.05, lo=0.04, tx="0x9")  # AT the end: excluded
    _tick(s3, "base-aaveUsdcBorrow", T0 + 60, u=0.9, tx="0x3", kind="heartbeat")

    s = digest.summarise(m, digest._read_window(m, START, END))
    assert s["ticks"] == 5 and s["posts"] == 2 and s["failed"] == 1 and s["clamped"] == 1
    assert s["post_kinds"] == {"bootstrap": 1, "drift": 1}
    assert s["util"] == (0.87, 0.89)
    assert s["tenors"][30]["up"] == 0.012 and s["tenors"][30]["up_min"] == 0.010
    assert s["tenors"][30]["up_max"] == 0.013
    assert s["last_post_ts"] == T0 + 1800
    assert s["alert_ticks"] == {"irm_change": 1, "flat_extrapolation": 1}

    assert digest.maybe_post_daily_digest(NOW) == LABEL
    text = _text(posted)
    assert "prod daily digest" in text and "Sep 11 08:30 EDT" in text
    assert "mainnet-aaveUsdcBorrow — 5 ticks · 2 posts (1 bootstrap, 1 drift) · 1 failed · 1 clamped" in text
    assert "base-aaveUsdcBorrow — 1 ticks · 1 posts (1 heartbeat)" in text
    assert "irm_change ×1" in text
    assert "flat_extrapolation ×1" in text
    assert "last post 09:00 EDT" in text                     # rendered in the digest tz
    assert len(posted[-1]) == 3, "header + one block per market"


def test_market_silent_in_the_window_is_called_out(s3, posted):
    _tick(s3, "base-aaveUsdcBorrow", T0 - 3 * 86400, tx="0x")   # known market, old record only
    digest.maybe_post_daily_digest(NOW)
    assert "base-aaveUsdcBorrow — NO TICKS ARCHIVED" in _text(posted)


def test_markets_are_the_enabled_schedule_entries_not_the_archive_folders(s3, posted):
    """Folders outlive their oracles and the prefix holds non-market objects;
    listing them flagged `aave-mainnet-usdc-borrow` (pre-#1220 label),
    `aave-base-usdc-borrow` and `alert_baselines` as dead markets every day."""
    s3.store["victory_runs/prod/digest/2026-09-10.json"] = b"{}"
    s3.store["victory_runs/prod/alert_baselines/mainnet-aaveUsdcBorrow.json"] = b"{}"
    s3.store["victory_runs/prod/alert_state.json"] = b"{}"
    _tick(s3, "aave-mainnet-usdc-borrow", T0 - 30 * 86400, tx="0x")   # retired label
    _tick(s3, "mainnet-aaveUsdcBorrow", T0 + 60, tx="0x")
    assert digest._markets() == ["base-aaveUsdcBorrow", "mainnet-aaveUsdcBorrow"]

    assert digest.maybe_post_daily_digest(NOW) == LABEL
    text = _text(posted)
    assert "mainnet-aaveUsdcBorrow — 1 ticks" in text
    assert "base-aaveUsdcBorrow — NO TICKS ARCHIVED" in text        # enabled, silent: flagged
    assert "aave-mainnet-usdc-borrow" not in text                    # retired folder: not a market
    assert "alert_baselines" not in text and "alert_state" not in text
    assert "aaveUsdtBorrow" not in text                              # parked entry: not expected
    assert len(posted[-1]) == 3, "header + one block per enabled oracle"


def test_the_shipped_schedule_files_resolve_from_the_package():
    """No fixture: the real deploy/schedules.<env>.json beside the package, the
    way the image lays it out."""
    for env in ("dev", "prod"):
        labels = schedules.enabled_labels(schedules.deployed_file(env))
        assert "mainnet-aaveUsdcBorrow" in labels and labels == sorted(labels)


def test_missing_schedule_file_fails_the_digest_loudly_not_silently(s3, posted, monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "prod")
    monkeypatch.setattr(schedules, "deployed_file", lambda env: Path("/nonexistent") / "x.json")
    _tick(s3, "mainnet-aaveUsdcBorrow", T0 + 60, tx="0x")
    assert digest.maybe_post_daily_digest(NOW) is None      # logged, lease left to retry, no raise
    assert posted == []


def test_read_window_paginates_and_skips_bad_records(s3):
    m = "mainnet-aaveUsdcBorrow"
    for i in range(5):
        _tick(s3, m, T0 + i)
    s3.store[f"victory_runs/prod/{m}/2026-09-10/{T0 + 999}_0.json"] = b"not json"
    s3.page_size = 2
    ticks = digest._read_window(m, START, END)
    assert [t for t, _ in ticks] == [T0 + i for i in range(5)]


def test_record_fetch_failure_is_not_a_bad_record(s3, posted, monkeypatch):
    # A record that cannot be FETCHED must not be silently dropped: the
    # summary would be incomplete and then receipted as the day's digest.
    m = "mainnet-aaveUsdcBorrow"
    _tick(s3, m, T0 + 60, tx="0x1")
    _tick(s3, m, T0 + 120, error="boom")
    s3.fail_get_keys = {k for k in s3.store if k.endswith(f"{T0 + 120}_100.json")}
    with pytest.raises(_ClientError):
        digest._read_window(m, START, END)
    assert digest.maybe_post_daily_digest(NOW) is None
    assert posted == [] and not _marker(s3).get("delivered")

    s3.fail_get_keys = set()                      # S3 recovers; a later tick retries
    digest._done_labels.clear()
    assert digest.maybe_post_daily_digest(NOW + timedelta(minutes=25)) == LABEL
    assert "1 failed" in _text(posted)


def test_reads_stop_when_the_budget_runs_out_and_leave_the_lease(s3, posted, monkeypatch):
    m = "mainnet-aaveUsdcBorrow"
    for i in range(10):
        _tick(s3, m, T0 + i)
    clock = [1000.0]
    monkeypatch.setattr(digest, "_now_mono", lambda: clock[0])
    real_get = s3.get_object

    def slow_get(**kw):
        clock[0] += 20.0                          # each read burns 20s of budget
        return real_get(**kw)

    s3.get_object = slow_get
    # 100s budget − reserve (watchdog grace + post) → a few reads, then bail
    # with the reserve untouched.
    assert digest.maybe_post_daily_digest(NOW, budget_sec=100) is None
    assert posted == [] and not _marker(s3).get("delivered")
    assert clock[0] - 1000.0 <= 100 - digest.READ_RESERVE_SEC + 20.0, \
        "reads stopped at the deadline (one read may straddle it)"

    s3.get_object = real_get                      # a later, fast tick finishes it
    digest._done_labels.clear()
    assert digest.maybe_post_daily_digest(NOW + timedelta(minutes=25), budget_sec=100) == LABEL
    assert "10 ticks" in _text(posted)


def test_deadline_is_fixed_on_entry_not_after_the_claim(s3, posted, monkeypatch):
    m = "mainnet-aaveUsdcBorrow"
    for i in range(3):
        _tick(s3, m, T0 + i)
    clock = [1000.0]
    monkeypatch.setattr(digest, "_now_mono", lambda: clock[0])
    real_put = s3.put_object

    def slow_put(**kw):                           # the claim's marker PUT stalls
        clock[0] += 50.0
        real_put(**kw)

    s3.put_object = slow_put
    # Budget 70s: the claim alone burns 50s, leaving less than the reserve →
    # no reads, no post, lease left. A deadline set after the claim would have
    # allowed 70 − reserve seconds of reads on top of the stall.
    assert digest.maybe_post_daily_digest(NOW, budget_sec=70) is None
    assert posted == [] and not _marker(s3).get("delivered")


def test_digest_survives_a_broken_archive_read(s3, posted, monkeypatch):
    _tick(s3, "mainnet-aaveUsdcBorrow", T0 + 60, tx="0x")
    monkeypatch.setattr(digest, "_markets", lambda: (_ for _ in ()).throw(RuntimeError("boom")))
    assert digest.maybe_post_daily_digest(NOW) is None     # claimed, failed, logged — no raise
