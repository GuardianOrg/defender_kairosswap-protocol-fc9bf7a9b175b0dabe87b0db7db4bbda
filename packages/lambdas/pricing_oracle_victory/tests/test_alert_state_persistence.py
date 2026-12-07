"""Alert dedup memory survives cold starts (monitoring/alert_state).

The in-memory `_paged_alerts` set forgets on every container recycle, so a
persistent condition (an IRM change awaiting its ACKNOWLEDGED_* bump) re-paged
on every cold start. These tests pin the persisted contract:

- a DELIVERED page of a durable-kind condition does not re-page after a restart;
- a NEW or CHANGED condition always pages;
- an UNDELIVERED page (Slack refused / notify raised) is never persisted —
  a transient Slack outage must not become permanent silence;
- a failed S3 load never latches: durable dedup stays off (no saves that could
  overwrite good state) until a load succeeds;
- episodic kinds (flat_extrapolation, persistence_drift) page once per
  EPISODE: durable across restarts, forgotten when the condition ends;
- entries expire after the TTL so identical genuine recurrences page again;
- with no RUN_ARCHIVE_BUCKET the behavior is exactly the old in-memory one.
"""

import io
import json

import pytest

import orchestrator
import output.archive as archive_mod
from adapter import Alert


class _ClientError(Exception):
    """Mimics botocore ClientError's shape: the code lives in e.response."""

    def __init__(self, code):
        super().__init__(code)
        self.response = {"Error": {"Code": code}}


class _FakeS3:
    """In-memory stand-in for the boto3 S3 client (get_object/put_object only)."""

    def __init__(self):
        self.store = {}
        self.fail_get = False
        self.fail_put = False
        self.missing_reads_as_access_denied = False  # the no-ListBucket posture

    def get_object(self, Bucket, Key):
        if self.fail_get:
            raise RuntimeError("s3 down")
        if (Bucket, Key) not in self.store:
            raise _ClientError(
                "AccessDenied" if self.missing_reads_as_access_denied else "NoSuchKey")
        return {"Body": io.BytesIO(self.store[(Bucket, Key)])}

    def put_object(self, Bucket, Key, Body, ContentType):
        if self.fail_put:
            raise RuntimeError("s3 down")
        self.store[(Bucket, Key)] = Body


class _Pager:
    """Just enough adapter for _page_new_alerts: a name and a recording pager."""

    name = "fake-market"
    delivers = True

    def __init__(self):
        self.paged = []

    def notify_alerts(self, alerts):
        self.paged.extend(alerts)
        return self.delivers


@pytest.fixture
def s3(monkeypatch):
    fake = _FakeS3()
    monkeypatch.setenv("RUN_ARCHIVE_BUCKET", "test-bucket")
    monkeypatch.setenv("ENVIRONMENT", "test")
    monkeypatch.setattr(archive_mod, "_s3_client", fake)
    _fresh_container(monkeypatch)
    return fake


def _fresh_container(monkeypatch):
    """Simulate a cold start: the in-memory layers are gone."""
    monkeypatch.setattr(orchestrator, "_paged_alerts", set())
    monkeypatch.setattr(orchestrator, "_delivered_alerts", set())
    monkeypatch.setattr(orchestrator, "_durable_paged", None)
    monkeypatch.setattr(orchestrator, "_baselines", {})
    monkeypatch.setattr(orchestrator, "_baselines_pending", {})
    monkeypatch.setattr(orchestrator, "_baselines_read_ok", set())


IRM_41 = Alert(kind="irm_change", message="Live Aave IRM differs from acknowledged",
               detail={"slope1": 0.041})
IRM_42 = Alert(kind="irm_change", message="Live Aave IRM differs from acknowledged",
               detail={"slope1": 0.042})


# ── the point of the feature ──────────────────────────────────────────

def test_paged_condition_stays_quiet_across_restart(monkeypatch, s3):
    a = _Pager()
    orchestrator._page_new_alerts(a, [IRM_41])
    assert len(a.paged) == 1

    _fresh_container(monkeypatch)
    b = _Pager()
    orchestrator._page_new_alerts(b, [IRM_41])
    assert b.paged == [], "restart re-paged a condition S3 already remembers"


def test_changed_condition_pages_after_restart(monkeypatch, s3):
    orchestrator._page_new_alerts(_Pager(), [IRM_41])

    _fresh_container(monkeypatch)
    b = _Pager()
    orchestrator._page_new_alerts(b, [IRM_42])
    assert [x.detail["slope1"] for x in b.paged] == [0.042], \
        "a NEW condition must always get through"


def test_state_is_per_market(monkeypatch, s3):
    orchestrator._page_new_alerts(_Pager(), [IRM_41])

    _fresh_container(monkeypatch)

    class _Other(_Pager):
        name = "other-market"

    b = _Other()
    orchestrator._page_new_alerts(b, [IRM_41])
    assert len(b.paged) == 1, "another market's identical condition is a different key"


# ── delivery gating: a page that never landed is not "paged" ─────────

def test_undelivered_page_is_not_persisted(monkeypatch, s3):
    a = _Pager()
    a.delivers = False  # Slack refused (non-2xx / no webhook) without raising
    orchestrator._page_new_alerts(a, [IRM_41])
    assert len(a.paged) == 1
    assert s3.store == {}, "an undelivered alert must not be remembered as paged"

    # Warm container stays quiet (pre-persistence behavior) …
    orchestrator._page_new_alerts(a, [IRM_41])
    assert len(a.paged) == 1

    # … and the next cold start retries the page.
    _fresh_container(monkeypatch)
    b = _Pager()
    orchestrator._page_new_alerts(b, [IRM_41])
    assert len(b.paged) == 1
    assert s3.store != {}, "a delivered retry must persist"


def test_raising_pager_is_not_persisted(monkeypatch, s3):
    class _Broken(_Pager):
        def notify_alerts(self, alerts):
            raise RuntimeError("slack down")

    orchestrator._page_new_alerts(_Broken(), [IRM_41])
    assert s3.store == {}


# ── episodic kinds: one page per episode, across restarts ─────────────
#
# flat_extrapolation / persistence_drift describe a pool state that comes and
# goes. Their adapters key them on the condition's identity, they ARE durable,
# and the entry is dropped on the first tick the kind is absent — so a restart
# mid-episode is silent and a genuine new episode pages again.

def _extrap(*tenors):
    return Alert(kind="flat_extrapolation", message="outside calibrated support",
                 detail={"x_norm": 0.5123, "u_incept": 0.99, "tenors": list(tenors)},
                 key=tuple(tenors))


def _drift(band):
    return Alert(kind="persistence_drift", message="drift", detail={"drift_sc": 0.7},
                 key=(band,))


def test_episode_survives_restart_and_pages_again_after_it_ends(monkeypatch, s3):
    a = _Pager()
    orchestrator._page_new_alerts(a, [_extrap(30)])
    assert len(a.paged) == 1
    assert s3.store != {}, "an episodic page is remembered durably"

    _fresh_container(monkeypatch)
    b = _Pager()
    orchestrator._page_new_alerts(b, [_extrap(30)])
    assert b.paged == [], "restart mid-episode must not re-page"

    orchestrator._page_new_alerts(b, [])            # the episode ends
    body = json.loads(next(iter(s3.store.values())))
    assert body == [], "an ended episode is forgotten in S3"

    orchestrator._page_new_alerts(b, [_extrap(30)])  # …and starts again
    assert len(b.paged) == 1, "a new episode is news"


def test_cold_container_closes_an_episode_it_did_not_open(monkeypatch, s3):
    orchestrator._page_new_alerts(_Pager(), [_extrap(30)])

    _fresh_container(monkeypatch)
    b = _Pager()
    orchestrator._page_new_alerts(b, [])            # quiet tick on a fresh container
    assert json.loads(next(iter(s3.store.values()))) == []

    _fresh_container(monkeypatch)
    c = _Pager()
    orchestrator._page_new_alerts(c, [_extrap(30)])
    assert len(c.paged) == 1


def test_escalation_pages_fallback_is_silent_end_clears(monkeypatch, s3):
    a = _Pager()
    orchestrator._page_new_alerts(a, [_drift(0)])
    orchestrator._page_new_alerts(a, [_drift(1)])   # doubled → escalation
    assert [x.key for x in a.paged] == [(0,), (1,)]
    orchestrator._page_new_alerts(a, [_drift(0)])   # fell back a band: same episode
    orchestrator._page_new_alerts(a, [_drift(1)])   # re-crossed: still the same episode
    assert len(a.paged) == 2
    assert len(json.loads(next(iter(s3.store.values())))) == 2

    orchestrator._page_new_alerts(a, [])            # ends → both bands forgotten
    assert json.loads(next(iter(s3.store.values()))) == []
    orchestrator._page_new_alerts(a, [_drift(0)])
    assert len(a.paged) == 3


def test_ending_one_kind_leaves_the_others(monkeypatch, s3):
    a = _Pager()
    orchestrator._page_new_alerts(a, [IRM_41, _extrap(30), _drift(0)])
    assert len(a.paged) == 3
    orchestrator._page_new_alerts(a, [IRM_41, _drift(0)])   # extrapolation ended
    kinds = sorted(k[1] for k, _ in json.loads(next(iter(s3.store.values()))))
    assert kinds == ["irm_change", "persistence_drift"]
    orchestrator._page_new_alerts(a, [IRM_41, _drift(0)])
    assert len(a.paged) == 3, "the surviving conditions stay deduplicated"


def test_acking_kinds_are_not_cleared_by_absence(monkeypatch, s3):
    a = _Pager()
    orchestrator._page_new_alerts(a, [IRM_41])
    orchestrator._page_new_alerts(a, [])
    assert len(json.loads(next(iter(s3.store.values())))) == 1
    orchestrator._page_new_alerts(a, [IRM_41])
    assert len(a.paged) == 1


def test_quiet_tick_on_a_fresh_container_reads_s3_once(monkeypatch, s3):
    reads = []
    real = s3.get_object
    s3.get_object = lambda **kw: reads.append(1) or real(**kw)
    a = _Pager()
    for _ in range(5):
        orchestrator._page_new_alerts(a, [])
    assert len(reads) == 1, "one load per container, not one per tick"
    assert s3.store == {}, "nothing to close → nothing written"


# ── expiry ────────────────────────────────────────────────────────────

def test_expired_entries_page_again(monkeypatch, s3):
    orchestrator._page_new_alerts(_Pager(), [IRM_41])
    (bk, key), body = next(iter(s3.store.items()))
    rows = json.loads(body)
    rows = [[k, ts - 31 * 86400] for k, ts in rows]  # age past the 30d default
    s3.store[(bk, key)] = json.dumps(rows).encode()

    _fresh_container(monkeypatch)
    b = _Pager()
    orchestrator._page_new_alerts(b, [IRM_41])
    assert len(b.paged) == 1, "an identical condition recurring after the TTL " \
                              "is news again"


# ── disabled = exactly the old behavior ───────────────────────────────

def test_disabled_bucket_behaves_like_before(monkeypatch):
    monkeypatch.delenv("RUN_ARCHIVE_BUCKET", raising=False)
    _fresh_container(monkeypatch)
    a = _Pager()
    orchestrator._page_new_alerts(a, [IRM_41])
    orchestrator._page_new_alerts(a, [IRM_41])
    assert len(a.paged) == 1  # warm dedup still works

    _fresh_container(monkeypatch)  # cold start forgets — old behavior
    b = _Pager()
    orchestrator._page_new_alerts(b, [IRM_41])
    assert len(b.paged) == 1


def test_persisted_object_is_replayable_json(monkeypatch, s3):
    orchestrator._page_new_alerts(_Pager(), [IRM_41, IRM_42])
    (_, key), body = next(iter(s3.store.items()))
    assert key == "victory_runs/test/alert_state.json"
    rows = json.loads(body)
    assert len(rows) == 2
    assert all(len(k) == 4 and isinstance(ts, float) for k, ts in rows)


# ── the slack layer actually reports delivery ─────────────────────────
#
# The gating above is only as good as _post's return value: it used to swallow
# all errors and return None, so a dead webhook read as "delivered".

def _slack_post(monkeypatch, response):
    from monitoring import slack

    monkeypatch.setattr(slack, "_get_webhook_url", lambda: "https://hooks.example/x")

    class _Resp:
        ok = response is True
        status_code = 200 if response is True else 500
        text = ""

    def post(*a, **kw):
        if response == "raise":
            raise OSError("network down")
        return _Resp()

    monkeypatch.setattr(slack.requests, "post", post)
    return slack


def test_slack_post_reports_delivery(monkeypatch):
    slack = _slack_post(monkeypatch, True)
    assert slack._post([]) is True
    assert slack.notify_irm_change({"u_kink": 0.92, "slope1": 0.041, "slope2": 0.1,
                                    "base_rate": 0.0},
                                   {"u_kink": 0.92, "slope1": 0.04, "slope2": 0.1,
                                    "base_rate": 0.0}) is True


def test_slack_post_reports_refusal_and_exception(monkeypatch):
    assert _slack_post(monkeypatch, False)._post([]) is False
    assert _slack_post(monkeypatch, "raise")._post([]) is False


def test_slack_post_without_webhook_is_not_delivery(monkeypatch):
    from monitoring import slack

    monkeypatch.setattr(slack, "_get_webhook_url", lambda: None)
    assert slack._post([]) is False


# ── paging is the acknowledgement: the baseline follows the page ──────

IRM_40 = {"u_kink": 0.92, "slope1": 0.040, "slope2": 0.10, "base_rate": 0.0}
IRM_41_LIVE = {**IRM_40, "slope1": 0.041}
IRM_42_LIVE = {**IRM_40, "slope1": 0.042}


class _AaveLike(_Pager):
    """A pager with an acking-style baseline, the way AaveAdapter exposes it."""

    BASELINE_KINDS = {"irm_change": "acknowledged_irm"}

    def __init__(self, seed=IRM_40):
        super().__init__()
        self.acknowledged_irm = dict(seed)

    def detect(self, live):
        """What AaveAdapter.detect_anomalies emits for `live` vs the baseline."""
        if live == self.acknowledged_irm:
            return []
        return [Alert("irm_change", "Live Aave IRM differs from acknowledged",
                      {"live": live, "acked": self.acknowledged_irm})]

    def tick(self, live):
        orchestrator._apply_baselines(self)
        return orchestrator._page_new_alerts(self, self.detect(live))


def test_second_change_pages_previous_to_new_not_seed_to_new(monkeypatch, s3):
    a = _AaveLike()
    a.tick(IRM_41_LIVE)
    assert a.paged[-1].detail == {"live": IRM_41_LIVE, "acked": IRM_40}
    assert a.acknowledged_irm == IRM_41_LIVE          # the page moved the baseline

    fresh, live = a.tick(IRM_41_LIVE)                  # same state next tick: nothing
    assert fresh == [] and live == []

    a.tick(IRM_42_LIVE)
    assert a.paged[-1].detail == {"live": IRM_42_LIVE, "acked": IRM_41_LIVE}


def test_baseline_survives_a_cold_start_and_a_stale_schedule_seed(monkeypatch, s3):
    _AaveLike().tick(IRM_41_LIVE)                      # paged and stored

    _fresh_container(monkeypatch)
    b = _AaveLike(seed=IRM_40)                         # schedule entry never bumped
    fresh, live = b.tick(IRM_41_LIVE)
    assert fresh == [] and live == [] and b.paged == []
    assert b.acknowledged_irm == IRM_41_LIVE
    stored = json.loads(s3.store[("test-bucket", "victory_runs/test/alert_baselines/fake-market.json")])
    assert stored["irm_change"]["values"] == IRM_41_LIVE and stored["irm_change"]["acked_at"] > 0


def test_stored_baseline_never_arms_a_disarmed_alert(monkeypatch, s3):
    _AaveLike().tick(IRM_41_LIVE)
    _fresh_container(monkeypatch)
    c = _AaveLike()
    c.acknowledged_irm = None                          # entry without a block
    orchestrator._apply_baselines(c)
    assert c.acknowledged_irm is None


def test_undelivered_page_leaves_the_baseline_alone(monkeypatch, s3):
    a = _AaveLike()
    a.delivers = False
    a.tick(IRM_41_LIVE)
    assert a.acknowledged_irm == IRM_40
    assert ("test-bucket", "victory_runs/test/alert_baselines/fake-market.json") not in s3.store


def test_failed_baseline_load_falls_back_to_the_seed(monkeypatch, s3):
    _AaveLike().tick(IRM_41_LIVE)
    _fresh_container(monkeypatch)
    s3.fail_get = True
    d = _AaveLike()
    d.tick(IRM_42_LIVE)                                # duplicate-not-silence: pages vs the seed
    assert d.paged[-1].detail["acked"] == IRM_40
    assert d.acknowledged_irm == IRM_42_LIVE           # this container still moves on


def test_a_reverted_then_repeated_change_pages_every_time(monkeypatch, s3):
    """A → B → A → B: the third step's dedup key equals the first's. Moving the
    baseline must retire the keys it makes obsolete, or the repeat is silent
    and the baseline sticks at A (Neo, #1298)."""
    a = _AaveLike()
    a.tick(IRM_41_LIVE)
    a.tick(IRM_40)
    a.tick(IRM_41_LIVE)
    assert [p.detail["live"]["slope1"] for p in a.paged] == [0.041, 0.040, 0.041]
    assert a.acknowledged_irm == IRM_41_LIVE

    _fresh_container(monkeypatch)                      # and the same across a restart
    b = _AaveLike()
    b.tick(IRM_40)
    assert [p.detail["acked"]["slope1"] for p in b.paged] == [0.041]
    assert b.acknowledged_irm == IRM_40


def test_a_page_delivered_before_the_baseline_store_existed_is_honoured(monkeypatch, s3):
    """Deploy migration (Neo, #1298): alert_state.json already holds the A → B
    page from before this change, no baseline object exists. The condition is
    deduped, so it must not page again — but the baseline must move to B, or a
    later B → A is invisible and B → C reports A → C."""
    a = _AaveLike()
    a.tick(IRM_41_LIVE)                                # the old-code page, recorded in S3
    s3.store.pop(("test-bucket", "victory_runs/test/alert_baselines/fake-market.json"))

    _fresh_container(monkeypatch)
    b = _AaveLike()
    fresh, live = b.tick(IRM_41_LIVE)
    assert fresh == [] and live == [] and b.paged == []
    assert b.acknowledged_irm == IRM_41_LIVE
    assert ("test-bucket", "victory_runs/test/alert_baselines/fake-market.json") in s3.store
    b.tick(IRM_40)                                     # the reversal is visible
    assert b.paged[-1].detail == {"live": IRM_40, "acked": IRM_41_LIVE}


def test_markets_in_different_containers_do_not_clobber_each_other(monkeypatch, s3):
    class _Other(_AaveLike):
        name = "other-market"

    a = _AaveLike()
    a.tick(IRM_41_LIVE)                                # container 1, market A
    _fresh_container(monkeypatch)
    o = _Other()
    o.tick(IRM_42_LIVE)                                # container 2, market B
    _fresh_container(monkeypatch)
    a2, o2 = _AaveLike(), _Other()
    orchestrator._apply_baselines(a2)
    orchestrator._apply_baselines(o2)
    assert a2.acknowledged_irm == IRM_41_LIVE and o2.acknowledged_irm == IRM_42_LIVE


def test_a_page_slack_rejected_is_never_acknowledged_on_sight(monkeypatch, s3):
    """Neo, #1298: an undelivered page sits in this container's memory (so the
    tick does not retry Slack every 15 min) but not in S3. The on-sight rule
    must not treat it as delivered, or a Slack outage silences the alert for
    good — the baseline would move and the condition vanish."""
    a = _AaveLike()
    a.delivers = False
    a.tick(IRM_41_LIVE)                                # attempted, Slack refused
    fresh, live = a.tick(IRM_41_LIVE)                  # warm tick: deduped in memory only
    assert fresh == [] and a.acknowledged_irm == IRM_40
    assert [x.kind for x in live] == ["irm_change"]    # …but still on the tick (log/archive/digest)
    assert ("test-bucket", "victory_runs/test/alert_baselines/fake-market.json") not in s3.store

    _fresh_container(monkeypatch)                      # cold start retries the page
    b = _AaveLike()
    b.tick(IRM_41_LIVE)
    assert b.paged[-1].detail == {"live": IRM_41_LIVE, "acked": IRM_40}
    assert b.acknowledged_irm == IRM_41_LIVE


def test_delivered_baseline_is_kept_in_memory_when_s3_is_down(monkeypatch, s3):
    """Neo, #1298: adapters are rebuilt every tick, so a container whose S3 is
    unreachable must still remember what it paged, or the next tick is back on
    the schedule seed (B → A invisible, B → C reported as A → C)."""
    s3.fail_get = True
    a = _AaveLike()
    a.tick(IRM_41_LIVE)
    b = _AaveLike()                                    # same container, rebuilt adapter
    fresh, live = b.tick(IRM_41_LIVE)
    assert fresh == [] and b.acknowledged_irm == IRM_41_LIVE
    c = _AaveLike()
    c.tick(IRM_40)                                     # the reversal is visible, from B
    assert c.paged[-1].detail == {"live": IRM_40, "acked": IRM_41_LIVE}
    assert not [k for k in s3.store if "alert_baselines" in k[1]]   # nothing written blind

    s3.fail_get = False                                # S3 back: memory wins, and is now saved
    d = _AaveLike()
    d.tick(IRM_40)
    assert d.paged == [] and d.acknowledged_irm == IRM_40
    assert json.loads(s3.store[("test-bucket", "victory_runs/test/alert_baselines/fake-market.json")])[
        "irm_change"]["values"] == IRM_40


def test_a_warm_container_sees_what_another_container_acknowledged(monkeypatch, s3):
    """Neo, #1298: Lambda may run a market's next tick in any warm container.
    A copy read once per container would miss the other container's
    acknowledgement and stay silent on the reversal."""
    a = _AaveLike()
    a.tick(IRM_40)                                     # container 1 warms up on the seed
    _fresh_container(monkeypatch)
    b = _AaveLike()
    b.tick(IRM_41_LIVE)                                # container 2 pages A → B, saves B
    saved_paged = dict(orchestrator._durable_paged)
    monkeypatch.setattr(orchestrator, "_paged_alerts", set())     # back to container 1's memory…
    monkeypatch.setattr(orchestrator, "_delivered_alerts", set())
    monkeypatch.setattr(orchestrator, "_durable_paged", saved_paged)
    c = _AaveLike()
    c.tick(IRM_40)                                     # …which sees the reversal, from B
    assert c.paged[-1].detail == {"live": IRM_40, "acked": IRM_41_LIVE}


def test_a_stale_delivery_record_cannot_acknowledge_a_later_recurrence(monkeypatch, s3):
    """Neo, #1298: container 1 pages A → B; container 2 pages B → A; container 1
    runs again with live B. Its cached A → B record must not silently move the
    baseline to B — the baseline moved under it, so the record is stale."""
    def container(state):
        monkeypatch.setattr(orchestrator, "_paged_alerts", state["paged"])
        monkeypatch.setattr(orchestrator, "_delivered_alerts", state["delivered"])
        monkeypatch.setattr(orchestrator, "_durable_paged", state["durable"])
        monkeypatch.setattr(orchestrator, "_baselines", state["baselines"])
        monkeypatch.setattr(orchestrator, "_baselines_pending", {})
        monkeypatch.setattr(orchestrator, "_baselines_read_ok", set())

    def snapshot():
        return {"paged": orchestrator._paged_alerts, "delivered": orchestrator._delivered_alerts,
                "durable": orchestrator._durable_paged, "baselines": orchestrator._baselines}

    c1 = {"paged": set(), "delivered": set(), "durable": None, "baselines": {}}
    container(c1)
    a = _AaveLike(); a.tick(IRM_41_LIVE)               # container 1: A → B
    c1 = snapshot()

    container({"paged": set(), "delivered": set(), "durable": None, "baselines": {}})
    b = _AaveLike(); b.tick(IRM_40)                    # container 2: B → A
    assert b.paged[-1].detail == {"live": IRM_40, "acked": IRM_41_LIVE}

    container(c1)                                      # container 1 again, live B
    c = _AaveLike()
    fresh, live = c.tick(IRM_41_LIVE)
    assert c.paged[-1].detail == {"live": IRM_41_LIVE, "acked": IRM_40}   # paged, not swallowed
    assert [x.kind for x in live] == ["irm_change"]


def test_an_older_pending_acknowledgement_never_overrides_a_newer_stored_one(monkeypatch, s3):
    """Neo, #1298: container 1 pages A → B, save fails; container 2 pages A → C
    and saves; container 1 resumes with live B. Its pending B is OLDER than the
    stored C and must lose — the tick then sees the real C → B change."""
    IRM_43 = {**IRM_40, "slope1": 0.043}
    import itertools
    clock = itertools.count(100.0, 1.0)                # strictly increasing, whoever asks
    monkeypatch.setattr(orchestrator.time, "time", lambda: next(clock))

    c1 = {"paged": set(), "delivered": set(), "durable": None, "baselines": {}, "pending": {}}
    def container(state):
        for attr, key in (("_paged_alerts", "paged"), ("_delivered_alerts", "delivered"),
                          ("_durable_paged", "durable"), ("_baselines", "baselines"),
                          ("_baselines_pending", "pending")):
            monkeypatch.setattr(orchestrator, attr, state[key])
        monkeypatch.setattr(orchestrator, "_baselines_read_ok", set())
    def snapshot():
        return {"paged": orchestrator._paged_alerts, "delivered": orchestrator._delivered_alerts,
                "durable": orchestrator._durable_paged, "baselines": orchestrator._baselines,
                "pending": orchestrator._baselines_pending}

    container(c1)
    s3.fail_put = True
    a = _AaveLike(); a.tick(IRM_41_LIVE)               # container 1: A → B at t=100, save fails
    s3.fail_put = False
    assert orchestrator._baselines_pending["fake-market"]["irm_change"]["values"] == IRM_41_LIVE
    c1 = snapshot()
    t_pending = c1["pending"]["fake-market"]["irm_change"]["acked_at"]

    container({"paged": set(), "delivered": set(), "durable": None, "baselines": {}, "pending": {}})
    b = _AaveLike(); b.tick(IRM_43)                    # container 2: A → C at t=200, saved

    container(c1)
    c = _AaveLike()
    c.tick(IRM_41_LIVE)                                # container 1 resumes, live B
    assert c.paged[-1].detail == {"live": IRM_41_LIVE, "acked": IRM_43}   # C → B, seen
    stored = json.loads(s3.store[("test-bucket", "victory_runs/test/alert_baselines/fake-market.json")])
    assert stored["irm_change"]["values"] == IRM_41_LIVE
    assert stored["irm_change"]["acked_at"] > t_pending


def test_a_transition_record_older_than_the_baseline_cannot_acknowledge(monkeypatch, s3):
    """Neo, #1298: A → B pages and saves both files; B → A saves its baseline
    but the dedup save fails, so S3 still holds the A → B record. After a cold
    start another A → B must page — the record predates the baseline."""
    import itertools
    clock = itertools.count(100.0, 1.0)
    monkeypatch.setattr(orchestrator.time, "time", lambda: next(clock))
    _AaveLike().tick(IRM_41_LIVE)                      # A → B, both files saved
    _fresh_container(monkeypatch)
    good_state = s3.store[("test-bucket", "victory_runs/test/alert_state.json")]
    b = _AaveLike(); b.tick(IRM_40)                    # B → A: baseline saved…
    s3.store[("test-bucket", "victory_runs/test/alert_state.json")] = good_state   # …dedup save "failed"

    _fresh_container(monkeypatch)
    c = _AaveLike()
    fresh, live = c.tick(IRM_41_LIVE)                  # A → B again
    assert c.paged[-1].detail == {"live": IRM_41_LIVE, "acked": IRM_40}
    assert [x.kind for x in live] == ["irm_change"]


def test_recovering_an_acknowledgement_keeps_the_original_delivery_time(monkeypatch, s3):
    import itertools
    clock = itertools.count(100.0, 1.0)
    monkeypatch.setattr(orchestrator.time, "time", lambda: next(clock))
    a = _AaveLike(); a.tick(IRM_41_LIVE)               # delivered at ~t=100
    key = orchestrator._alert_key("fake-market", a.paged[-1])
    delivered_at = orchestrator._durable_paged[key]
    s3.store.pop(("test-bucket", "victory_runs/test/alert_baselines/fake-market.json"))
    _fresh_container(monkeypatch)
    b = _AaveLike(); b.tick(IRM_41_LIVE)               # recovered on sight, much later
    assert orchestrator._baselines["fake-market"]["irm_change"]["acked_at"] == delivered_at


def _skipped(night):
    return Alert(kind="routine_skipped", message="skipped", detail={"lift_bp": 1.0, "night": night},
                 key=(night,))


def test_a_skipped_night_pages_once_even_if_the_lift_wobbles_across_the_threshold(monkeypatch, s3):
    a = _Pager()
    orchestrator._page_new_alerts(a, [_skipped("2026-10-10")])
    orchestrator._page_new_alerts(a, [])                       # lift back above 5bp for a tick
    orchestrator._page_new_alerts(a, [_skipped("2026-10-10")])  # …and under again, same night
    assert len(a.paged) == 1
    _fresh_container(monkeypatch)
    b = _Pager()
    orchestrator._page_new_alerts(b, [_skipped("2026-10-10")])
    assert b.paged == [], "another container must not re-page the same night"
    orchestrator._page_new_alerts(b, [_skipped("2026-10-11")])
    assert len(b.paged) == 1, "the next skipped night is news"
