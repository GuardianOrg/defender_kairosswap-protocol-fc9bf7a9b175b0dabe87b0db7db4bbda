"""
Slack post card policy: a routine post is the lambda doing its job and is NOT
a Slack message. Only a NOTABLE post cards — first post, clamped, anomaly this
tick, recovery after a failed tick — and never on a dry run. The card itself
leads with env · market · why · util, and shows each tenor's move, not just
its level. The two per-tick alert kinds dedup on the CONDITION (which tenors /
which band), not on the float that changes every tick.
"""

import math

import pytest

import monitoring.slack as slack
import orchestrator
from adapter import Alert, ProtocolAdapter, Quote
from output.posting_policy import decide_post


# ── the policy, in isolation ──────────────────────────────────────────

BOOT = decide_post({30: (0.01, 0.008)}, {}, 1000, threshold_bps=5, heartbeat_sec=3600)
DRIFT = decide_post({30: (0.02, 0.008)}, {30: (0.01, 0.008, 900)}, 1000,
                    threshold_bps=5, heartbeat_sec=3600)
HEARTBEAT = decide_post({30: (0.01, 0.008)}, {30: (0.01, 0.008, 0 + 1)}, 100_000,
                        threshold_bps=5, heartbeat_sec=3600)


def test_decision_kinds():
    assert BOOT.kind == "bootstrap" and DRIFT.kind == "drift" and HEARTBEAT.kind == "heartbeat"
    assert decide_post({30: (0.01, 0.008)}, {30: (0.01, 0.008, 999)}, 1000,
                       threshold_bps=5, heartbeat_sec=3600).kind == ""


def test_routine_posts_have_no_reason():
    assert orchestrator._card_reasons(DRIFT, [], False, False) == []
    assert orchestrator._card_reasons(HEARTBEAT, [], False, False) == []


def test_each_notable_condition_names_itself():
    r = orchestrator._card_reasons
    assert r(BOOT, [], False, False) == ["first post"]
    assert r(DRIFT, [], True, False) == ["clamped"]
    assert r(DRIFT, [], False, True) == ["recovered after failed tick"]
    assert r(DRIFT, [Alert("irm_change", "x"), Alert("flat_extrapolation", "y")], False, False) \
        == ["anomaly: flat_extrapolation, irm_change"]
    # Stacked conditions all show, in a stable order.
    assert r(BOOT, [Alert("irm_change", "x")], True, True) == [
        "first post", "recovered after failed tick", "clamped", "anomaly: irm_change"]


@pytest.mark.parametrize("mode,dry_run,reasons,expected", [
    ("notable", False, ["first post"], True),
    ("notable", False, [], False),          # routine drift/heartbeat: silent
    ("notable", True, ["first post"], False),  # dev never cards
    ("all", False, [], True),
    ("all", True, [], True),                # the pre-09/2026 behavior, dry-run included
    ("off", False, ["first post"], False),
])
def test_should_card(mode, dry_run, reasons, expected):
    assert orchestrator._should_card(dry_run=dry_run, reasons=reasons, mode=mode) is expected


def test_mode_defaults_to_notable_from_config(monkeypatch):
    monkeypatch.setattr(orchestrator, "POST_CARD_MODE", "notable")
    assert orchestrator._should_card(dry_run=False, reasons=["clamped"]) is True
    assert orchestrator._should_card(dry_run=False, reasons=[]) is False
    monkeypatch.setattr(orchestrator, "POST_CARD_MODE", "all")
    assert orchestrator._should_card(dry_run=False, reasons=[]) is True


def test_config_rejects_unknown_mode(monkeypatch):
    import importlib
    import config
    monkeypatch.setenv("POST_CARD_MODE", "sometimes")
    with pytest.raises(ValueError, match="POST_CARD_MODE"):
        importlib.reload(config)
    monkeypatch.delenv("POST_CARD_MODE")
    importlib.reload(config)
    assert config.POST_CARD_MODE == "notable"


# ── clamp detection off the FINAL posted vector ───────────────────────

class _Res:
    def __init__(self, up=None, lo=None, tx="0xdead"):
        self.tx_hash, self.error_reason, self.ok = tx, None, True
        self.posted_up_wad, self.posted_lo_wad = up, lo


def test_clamp_is_read_off_the_posted_vector():
    from output.poster import apy_float_to_wad
    quotes = [Quote(30, 0.01, 0.008), Quote(90, 0.02, 0.015)]
    exact = _Res([apy_float_to_wad(0.01), apy_float_to_wad(0.02)],
                 [apy_float_to_wad(0.008), apy_float_to_wad(0.015)])
    assert orchestrator._vector_was_clamped(exact, quotes) is False
    clipped = _Res([apy_float_to_wad(0.01), apy_float_to_wad(0.019)],   # 90d offer clipped
                   [apy_float_to_wad(0.008), apy_float_to_wad(0.015)])
    assert orchestrator._vector_was_clamped(clipped, quotes) is True
    # A stub / an attempt that never assembled vectors is not a clamp.
    assert orchestrator._vector_was_clamped(_Res(), quotes) is False


# ── the orchestrator honours it ───────────────────────────────────────

class _FakeAdapter(ProtocolAdapter):
    name = "fake"
    carded: list

    def fetch_live_state(self, *, will_write=None):
        return {"ok": True}

    def compute_quotes(self, live):
        return [Quote(30, 0.01, 0.008)]

    def notify_complete(self, **kw):
        self.carded.append(kw)


def _adapter():
    a = _FakeAdapter(network="base", oracle="0x" + "0" * 40, tenors_days=(30,))
    a.carded = []
    return a


@pytest.fixture
def quiet_pipeline(monkeypatch):
    monkeypatch.setattr(orchestrator, "POST_CARD_MODE", "notable")
    monkeypatch.setattr(orchestrator, "precheck_signer_balance", lambda **kw: None)
    monkeypatch.setattr(orchestrator, "post_premiums", lambda **kw: _Res())
    monkeypatch.setattr(orchestrator, "archive_run", lambda market, payload: None)
    monkeypatch.setattr(orchestrator, "notify_error", lambda e, **kw: None)
    monkeypatch.setattr(orchestrator, "_paged_alerts", set())
    monkeypatch.setattr(orchestrator, "_delivered_alerts", set())
    monkeypatch.setattr(orchestrator, "_failed_last_tick", set())


def _run(a, *, dry_run=False):
    return orchestrator.run(a, dry_run=dry_run, post_increase_threshold_bps=5, heartbeat_sec=3600)


def test_heartbeat_post_is_silent(monkeypatch, quiet_pipeline):
    # Fresh on-chain values, 2h old → heartbeat post; posts but does not card.
    monkeypatch.setattr(orchestrator, "read_oracle_state",
                        lambda oracle, tenors, **kw: ({30: (0.01, 0.008, 1000)}, 1000 + 7200))
    a = _adapter()
    res = _run(a)
    assert res["tx_hash"] == "0xdead" and a.carded == []


def test_first_post_cards_with_reason_and_prev(monkeypatch, quiet_pipeline):
    monkeypatch.setattr(orchestrator, "read_oracle_state", lambda oracle, tenors, **kw: ({}, 1000))
    a = _adapter()
    _run(a)
    assert len(a.carded) == 1
    kw = a.carded[0]
    assert kw["reasons"] == ["first post"]
    assert kw["prev"] == {} and kw["trigger"].startswith("bootstrap")


def test_first_post_on_dry_run_is_silent(monkeypatch, quiet_pipeline):
    monkeypatch.setattr(orchestrator, "read_oracle_state", lambda oracle, tenors, **kw: ({}, 1000))
    a = _adapter()
    _run(a, dry_run=True)
    assert a.carded == []


def test_all_mode_cards_every_post(monkeypatch, quiet_pipeline):
    monkeypatch.setattr(orchestrator, "POST_CARD_MODE", "all")
    monkeypatch.setattr(orchestrator, "read_oracle_state",
                        lambda oracle, tenors, **kw: ({30: (0.01, 0.008, 1000)}, 1000 + 7200))
    a = _adapter()
    _run(a)
    assert len(a.carded) == 1 and a.carded[0]["reasons"] == []
    assert a.carded[0]["prev"] == {30: (0.01, 0.008, 1000)}   # the card gets the deltas anyway


def test_anomaly_this_tick_makes_the_post_notable(monkeypatch, quiet_pipeline):
    monkeypatch.setattr(orchestrator, "read_oracle_state",
                        lambda oracle, tenors, **kw: ({30: (0.01, 0.008, 1000)}, 1000 + 7200))

    class _Anom(_FakeAdapter):
        def detect_anomalies(self, live, quotes):
            return [Alert("irm_change", "Live Aave IRM differs from acknowledged", {"slope1": 0.041})]

        def notify_alerts(self, alerts):
            return True

    a = _Anom(network="base", oracle="0x" + "0" * 40, tenors_days=(30,))
    a.carded = []
    _run(a)
    assert a.carded[0]["reasons"] == ["anomaly: irm_change"]


def test_a_standing_irm_change_cards_once_not_on_every_post(monkeypatch, quiet_pipeline):
    """The 2026-09-18 prod noise: the IRM change had paged once (dedup), but
    every heartbeat post after it still carded as `anomaly: irm_change`
    because the card looked at what was PRESENT, not what was PAGED. Paging
    is the acknowledgement — later posts are routine."""
    monkeypatch.setattr(orchestrator, "read_oracle_state",
                        lambda oracle, tenors, **kw: ({30: (0.01, 0.008, 1000)}, 1000 + 7200))
    archived = []
    monkeypatch.setattr(orchestrator, "archive_run", lambda market, payload: archived.append(payload))

    class _Anom(_FakeAdapter):
        def detect_anomalies(self, live, quotes):
            return [Alert("irm_change", "Live Aave IRM differs from acknowledged",
                          {"live": {"slope1": 0.044}, "acked": {"slope1": 0.041}})]

        def notify_alerts(self, alerts):
            return True

    a = _Anom(network="base", oracle="0x" + "0" * 40, tenors_days=(30,))
    a.carded = []
    _run(a)
    _run(a)
    _run(a)
    assert [c["reasons"] for c in a.carded] == [["anomaly: irm_change"]]
    assert [p["alerts"] for p in archived] == [["irm_change"], [], []]


def test_an_episodic_condition_stays_on_the_tick_but_cards_once(monkeypatch, quiet_pipeline):
    monkeypatch.setattr(orchestrator, "read_oracle_state",
                        lambda oracle, tenors, **kw: ({30: (0.01, 0.008, 1000)}, 1000 + 7200))
    archived = []
    monkeypatch.setattr(orchestrator, "archive_run", lambda market, payload: archived.append(payload))

    class _Anom(_FakeAdapter):
        def detect_anomalies(self, live, quotes):
            return [Alert("flat_extrapolation", "x_norm outside support for (30,)",
                          {"tenors": (30,)}, key=(30,))]

        def notify_alerts(self, alerts):
            return True

    a = _Anom(network="base", oracle="0x" + "0" * 40, tenors_days=(30,))
    a.carded = []
    _run(a)
    _run(a)
    assert [c["reasons"] for c in a.carded] == [["anomaly: flat_extrapolation"]]
    assert [p["alerts"] for p in archived] == [["flat_extrapolation"], ["flat_extrapolation"]]


def test_recovery_after_failed_tick_cards_once(monkeypatch, quiet_pipeline):
    monkeypatch.setattr(orchestrator, "read_oracle_state",
                        lambda oracle, tenors, **kw: ({30: (0.01, 0.008, 1000)}, 1000 + 7200))
    a = _adapter()

    class _Fail:
        tx_hash, error_reason, ok = None, "RateExceedsBounds(...)", False
        posted_up_wad = posted_lo_wad = None

    monkeypatch.setattr(orchestrator, "post_premiums", lambda **kw: _Fail())
    with pytest.raises(RuntimeError):
        _run(a)
    assert a.carded == [] and "fake" in orchestrator._failed_last_tick

    monkeypatch.setattr(orchestrator, "post_premiums", lambda **kw: _Res())
    _run(a)
    assert a.carded[-1]["reasons"] == ["recovered after failed tick"]
    _run(a)
    assert len(a.carded) == 1, "the recovery cards once; the next routine post is silent"


def test_clamped_card_shows_the_posted_vector_not_the_target(monkeypatch, quiet_pipeline):
    from output.poster import apy_float_to_wad
    monkeypatch.setattr(orchestrator, "read_oracle_state",
                        lambda oracle, tenors, **kw: ({30: (0.01, 0.008, 1000)}, 1000 + 7200))
    # Model wants 3% / 0.8%; the oracle guardrail clipped the offer to 1.5%.
    monkeypatch.setattr(orchestrator, "post_premiums",
                        lambda **kw: _Res([apy_float_to_wad(0.015)], [apy_float_to_wad(0.008)]))

    class _Hot(_FakeAdapter):
        def compute_quotes(self, live):
            return [Quote(30, 0.03, 0.008, meta={"tenor_days": 30, "up_premium_apy": 0.03,
                                                 "lo_premium_apy": 0.008, "bucket": "hot"})]

    a = _Hot(network="base", oracle="0x" + "0" * 40, tenors_days=(30,))
    a.carded = []
    _run(a)
    assert a.carded[0]["reasons"] == ["clamped"]
    q = a.carded[0]["quotes"][0]
    assert q.up_premium_apy == pytest.approx(0.015) and q.lo_premium_apy == pytest.approx(0.008)
    assert q.meta["up_premium_apy"] == pytest.approx(0.015), "Aave's card reads meta"
    assert q.meta["bucket"] == "hot", "other meta survives"


def test_crash_before_the_post_is_archived_as_a_failed_tick(monkeypatch, quiet_pipeline):
    archived = []
    monkeypatch.setattr(orchestrator, "archive_run", lambda market, payload: archived.append(payload))

    class _Dead(_FakeAdapter):
        def fetch_live_state(self, *, will_write=None):
            raise ConnectionError("rpc quorum lost")

    a = _Dead(network="base", oracle="0x" + "0" * 40, tenors_days=(30,))
    a.carded = []
    with pytest.raises(ConnectionError):
        _run(a)
    assert len(archived) == 1
    assert archived[0]["market"] == "fake"
    assert archived[0]["error_reason"] == "ConnectionError: rpc quorum lost"
    assert archived[0]["quotes"] == []


def test_reverted_post_is_archived_exactly_once(monkeypatch, quiet_pipeline):
    archived = []
    monkeypatch.setattr(orchestrator, "archive_run", lambda market, payload: archived.append(payload))
    monkeypatch.setattr(orchestrator, "read_oracle_state",
                        lambda oracle, tenors, **kw: ({30: (0.01, 0.008, 1000)}, 1000 + 7200))

    class _Fail:
        tx_hash, error_reason, ok = None, "RateExceedsBounds(...)", False
        posted_up_wad = posted_lo_wad = None

    monkeypatch.setattr(orchestrator, "post_premiums", lambda **kw: _Fail())
    with pytest.raises(RuntimeError):
        _run(_adapter())
    assert len(archived) == 1, "the full pre-raise record counts; no second minimal one"
    assert archived[0]["error_reason"] == "RateExceedsBounds(...)"
    assert archived[0]["quotes"], "the full record keeps the quotes"


# ── the card ──────────────────────────────────────────────────────────

@pytest.fixture
def captured(monkeypatch):
    calls = []
    monkeypatch.setattr(slack, "_post", lambda blocks: calls.append(blocks) or True)
    monkeypatch.setattr(slack, "ENVIRONMENT", "prod")
    slack.set_service("mainnet-aaveUsdcBorrow")
    yield calls
    slack.set_service(slack.SERVICE_NAME)


def _card(calls):
    blocks = calls[-1]
    header = blocks[0]["text"]["text"]
    table = next(b["text"]["text"] for b in blocks if b.get("text", {}).get("text", "").startswith("```"))
    return header, table


def test_card_header_carries_env_market_why_and_util(captured):
    slack.notify_complete(
        quotes=[{"tenor_days": 30, "up_premium_apy": 0.0123, "lo_premium_apy": 0.0098}],
        u_incept=0.881, u_kink=0.92, elapsed=1.2, contract="0x" + "9D2AB2720A" + "0" * 30,
        tx_hash="0xabc", trigger="bootstrap · first post for 30d",
        prev={}, reasons=["first post"],
    )
    header, table = _card(captured)
    assert header.startswith(":white_check_mark: prod · mainnet-aaveUsdcBorrow · first post ·")
    assert "util 88.1%" in header and "kink 92%" in header
    assert len(header) <= 150
    assert "Δ" not in table and "new" not in table   # nothing to move from → levels only
    assert "1.23%" in table and "0.98%" in table


def test_card_links_the_dashboard_for_this_oracle(captured, monkeypatch):
    monkeypatch.setattr(slack, "APP_URL", "https://dev.kairosswap.com")
    slack.notify_complete(
        quotes=[{"tenor_days": 30, "up_premium_apy": 0.0123, "lo_premium_apy": 0.0098}],
        u_incept=0.881, u_kink=0.92, elapsed=1.2, contract="0x9D2AB2720A374399AE922AFFBC075F6D0CEAB945",
        tx_hash="0xabc", trigger="bootstrap", prev={}, reasons=["first post"], network="mainnet",
    )
    trail = captured[0][-2]["text"]["text"]
    assert ("<https://dev.kairosswap.com/tools/risk-premium?chain=mainnet"
            "&oracle=0x9d2ab2720a374399ae922affbc075f6d0ceab945|Dashboard>") in trail

    captured.clear()
    slack.notify_complete(
        quotes=[{"tenor_days": 30, "up_premium_apy": 0.0123, "lo_premium_apy": 0.0098}],
        u_incept=0.881, u_kink=0.92, elapsed=1.2, contract="", tx_hash="0xabc",
    )
    assert "Dashboard" not in captured[0][-2]["text"]["text"]   # no oracle → no link


def test_card_table_shows_the_move_per_tenor(captured):
    slack.notify_complete(
        quotes=[{"tenor_days": 30, "up_premium_apy": 0.0123, "lo_premium_apy": 0.0098},
                {"tenor_days": 90, "up_premium_apy": 0.0200, "lo_premium_apy": 0.0150}],
        u_incept=0.881, u_kink=0.92, elapsed=1.2, tx_hash="0xabc",
        trigger="drift · 30d offer +12.0bp",
        prev={30: (0.0111, 0.0101, 1000), 90: (0.0200, 0.0150, 1000)},
        reasons=["clamped"],
    )
    header, table = _card(captured)
    assert "clamped" in header
    rows = table.strip("`").split("\n")
    assert "+12bp" in rows[1] and "-3bp" in rows[1]          # 30d: offer up, bid down
    assert rows[2].count("+0bp") == 2                          # 90d unchanged


def test_card_without_reasons_falls_back_to_the_trigger(captured):
    slack.notify_complete(
        quotes=[{"tenor_days": 30, "up_premium_apy": 0.01, "lo_premium_apy": 0.008}],
        u_incept=0.9, u_kink=0.92, elapsed=0.5, tx_hash="0xabc",
        trigger="heartbeat · 6h since last post", prev={30: (0.01, 0.008, 1)}, reasons=[],
    )
    header, _ = _card(captured)
    assert "heartbeat · 6h since last post" in header


def test_dry_run_and_failed_are_marked_in_the_header(captured):
    q = [{"tenor_days": 30, "up_premium_apy": 0.01, "lo_premium_apy": 0.008}]
    slack.notify_complete(quotes=q, u_incept=0.9, u_kink=0.92, elapsed=0.5,
                          tx_hash="DRY_RUN_SKIPPED", dry_run=True, reasons=["first post"])
    assert "Dry Run" in _card(captured)[0]
    slack.notify_complete(quotes=q, u_incept=0.9, u_kink=0.92, elapsed=0.5,
                          tx_hash=None, error_reason="UpdateTooFrequent(1, 600)")
    header = _card(captured)[0]
    assert header.startswith(":x:") and "Failed" in header
    assert any("UpdateTooFrequent" in b.get("text", {}).get("text", "") for b in captured[-1])


# ── per-tick alert kinds dedup on the condition, not the float ────────

def test_flat_extrapolation_dedups_on_the_tenor_set():
    a1 = Alert("flat_extrapolation", "x_norm=0.5123 …", {"x_norm": 0.5123, "tenors": [30, 60]},
               key=(30, 60))
    a2 = Alert("flat_extrapolation", "x_norm=0.5301 …", {"x_norm": 0.5301, "tenors": [30, 60]},
               key=(30, 60))
    a3 = Alert("flat_extrapolation", "x_norm=0.5500 …", {"x_norm": 0.55, "tenors": [30, 60, 90]},
               key=(30, 60, 90))
    k = orchestrator._alert_key
    assert k("m", a1) == k("m", a2), "a new float on the same tenor set is the same condition"
    assert k("m", a1) != k("m", a3), "a wider tenor set is a new condition"


def test_adapters_key_their_per_tick_alerts():
    from adapters.morpho.adapter import MorphoAdapter, MorphoLiveState
    from tests.test_morpho_quote import _steady_base
    ad = MorphoAdapter(network="mainnet", oracle="0x0", market_id="0x" + "ab" * 32)
    tgt = math.log1p(0.0403)
    live = MorphoLiveState(0.99, tgt, _steady_base(0.99, tgt), base_compounded=True)
    alerts = {a.kind: a for a in ad.detect_anomalies(live, ad.compute_quotes(live))}
    ext, drift = alerts["flat_extrapolation"], alerts["persistence_drift"]
    assert ext.key == tuple(sorted(ext.detail["tenors"]))
    from adapters.morpho.adapter import _doubling_band
    assert drift.key == (_doubling_band(drift.detail["drift_sc"], ad.drift_alert_sc),)
    assert _doubling_band(0.5, 0.5) == 0 and _doubling_band(0.99, 0.5) == 0
    assert _doubling_band(1.0, 0.5) == 1 and _doubling_band(3.9, 0.5) == 2
    assert _doubling_band(1.0, 0.0) == 0
    # Two ticks in near-identical states (a fresh x_norm / drift float each) page once.
    orchestrator._paged_alerts.clear()
    paged = []

    class _P:
        name = "m"

        def notify_alerts(self, xs):
            paged.extend(xs)
            return True

    orchestrator._page_new_alerts(_P(), [ext, drift])
    live2 = MorphoLiveState(0.99001, tgt, _steady_base(0.99001, tgt), base_compounded=True)
    orchestrator._page_new_alerts(_P(), ad.detect_anomalies(live2, ad.compute_quotes(live2)))
    assert len(paged) == 2
    orchestrator._paged_alerts.clear()
