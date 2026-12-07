"""
Multi-oracle framework tests: entry resolution and adapter build, the adapter
registry, and the generic orchestrator loop (via a fake adapter, no RPC).

These cover the parts the Aave model tests don't: the fan-out wiring. The
event-contract tests (tests/test_event_contract.py) cover the handler's parsing.
"""

import json

import pytest

import handler
import orchestrator
from adapter import ProtocolAdapter, Quote
from handler import _build_adapter, _parse_tenors, _resolve_entry

MAINNET_USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"


def _entry(network="mainnet", **raw):
    raw.setdefault("modelKey", "aaveUsdcBorrow")
    raw.setdefault("tenors", [1, 30, 90])
    raw.setdefault("riskPremiumContract", "0x" + "2" * 40)
    return _resolve_entry(network, raw)


# ── tenors / resolution ──────────────────────────────────────────────

def test_parse_tenors_accepts_list_and_csv():
    assert _parse_tenors([1, 30, 90]) == [1, 30, 90]
    assert _parse_tenors("1,30,90") == [1, 30, 90]
    assert _parse_tenors("1, 30 ,90") == [1, 30, 90]


def test_the_label_is_network_dash_model_key():
    e = _entry()
    assert e["key"] == "mainnet-aaveUsdcBorrow"
    assert e["market"] == "aave" and e["side"] == "borrow" and e["engine"] == "util_bucket"
    assert e["marketId"] == MAINNET_USDC          # from config.json networks.mainnet.assets


def test_build_aave_adapter_is_network_aware_and_labelled():
    a = _build_adapter(_entry())
    assert a.name == "mainnet-aaveUsdcBorrow"    # named from the label
    assert a.network == "mainnet" and a.tenors_days == (1, 30, 90)
    assert a.asset == MAINNET_USDC


def test_build_on_a_chain_without_the_reserve_raises():
    with pytest.raises(ValueError, match="no reserve id for asset"):
        _entry(network="arbitrum")


def test_resolve_rejects_malformed_tenors():
    with pytest.raises(ValueError, match="positive, unique, ascending"):
        _entry(tenors=[30, 30, 10])              # dup + descending


def test_resolve_rejects_tenors_outside_the_models_support():
    with pytest.raises(ValueError, match="prices tenors"):
        _entry(modelKey="aaveUsdcBorrow1d", tenors=[1, 30])


def test_build_aave_supply_side():
    ad = _build_adapter(_entry(modelKey="aaveUsdcSupply", tenors=[30]))
    assert ad.side == "supply"
    assert ad.name == "mainnet-aaveUsdcSupply"


def test_resolve_unknown_model_key_lists_the_registry():
    with pytest.raises(ValueError, match="unknown modelKey.*aaveUsdcBorrow"):
        _entry(modelKey="aaveUsdcStaking")


def test_tenor_and_oracle_are_per_entry():
    e = _entry(network="base", riskPremiumContract="0x" + "1" * 40, tenors="1,30")
    assert e["oracle"] == "0x" + "1" * 40
    assert e["tenors"] == [1, 30]
    assert e["network"] == "base"


# ── adapter registry / build ─────────────────────────────────────────

def test_registry_has_aave_and_morpho():
    assert "aave" in handler.ADAPTERS
    assert "morpho" in handler.ADAPTERS


def test_build_unregistered_protocol_raises(monkeypatch):
    """A model whose protocol has no adapter fails at build, naming the
    protocol and the known ones."""
    monkeypatch.setattr(handler, "ADAPTERS", {k: v for k, v in handler.ADAPTERS.items() if k != "morpho"})
    e = _entry(modelKey="morphoCbbtcUsdcBorrow", tenors=[30])
    with pytest.raises(ValueError, match="no adapter registered for protocol 'morpho'"):
        _build_adapter(e)


def test_resolve_missing_tenors_raises():
    with pytest.raises(ValueError, match="needs 'tenors'"):
        _resolve_entry("mainnet", {"modelKey": "aaveUsdcBorrow"})


# ── per-oracle IRM-change alert baseline ─────────────────────────────

def _aave_with_acked(acked):
    return _build_adapter(_entry(acknowledgedIrm=acked))


def _live(u_kink=0.92, slope1=0.04, slope2=0.10, base_rate=0.0):
    from types import SimpleNamespace
    from adapters.aave.adapter import AaveLiveState
    irm = SimpleNamespace(u_kink=u_kink, slope1=slope1, slope2=slope2,
                          base_rate=base_rate, irm_address="0x" + "a" * 40)
    return AaveLiveState(irm=irm, u_incept=0.90)


def test_irm_alert_uses_per_market_baseline():
    a = _aave_with_acked({"u_kink": 0.92, "slope1": 0.04, "slope2": 0.10, "base_rate": 0.0})
    # live == baseline → no irm_change alert
    assert not any(x.kind == "irm_change" for x in a.detect_anomalies(_live(), []))
    # live kink drifted off the baseline → fires
    assert any(x.kind == "irm_change" for x in a.detect_anomalies(_live(u_kink=0.90), []))


def test_irm_alert_disabled_without_baseline():
    a = _aave_with_acked(None)  # no baseline for this market → alert disarmed
    assert not any(x.kind == "irm_change" for x in a.detect_anomalies(_live(u_kink=0.50), []))


def test_acknowledged_irm_block_needs_all_four_fields():
    import config
    with pytest.raises(ValueError, match="missing"):
        config.acknowledged_irm_from({"u_kink": 0.92})
    with pytest.raises(ValueError, match="unknown"):
        config.acknowledged_irm_from({"u_kink": 0.92, "slope1": 0.04, "slope2": 0.1,
                                      "base_rate": 0, "slope3": 1})
    assert config.acknowledged_irm_from(None) is None
    assert config.acknowledged_irm_from(
        {"u_kink": 0.90, "slope1": 0.06, "slope2": 0.40, "base_rate": 0.0}
    ) == {"u_kink": 0.90, "slope1": 0.06, "slope2": 0.40, "base_rate": 0.0}


def test_morpho_seat_is_inert():
    # The model (compute_quotes) is now implemented, but the live READ is not wired
    # (needs the Morpho Blue read + PR#830 baseRate oracle), so the seat still can't
    # post: fetch_live_state raises and the config row stays inactive.
    from adapters.morpho.adapter import MorphoAdapter
    a = MorphoAdapter(network="mainnet", oracle="0x" + "0" * 40,
                      market_id="0x" + "ab" * 32, tenors_days=(30,))
    with pytest.raises(NotImplementedError):
        a.fetch_live_state()


# ── orchestrator loop (fake adapter, no RPC) ─────────────────────────

class _FakeAdapter(ProtocolAdapter):
    name = "fake"

    def fetch_live_state(self, *, will_write=None):
        return {"ok": True}

    def compute_quotes(self, live):
        return [Quote(30, 0.01, 0.008), Quote(90, 0.02, 0.015)]


def _fake(**kw):
    return _FakeAdapter(network="base", oracle="0x" + "0" * 40, tenors_days=(30, 90), **kw)


def test_orchestrator_posts_on_bootstrap(monkeypatch):
    monkeypatch.setattr(orchestrator, "precheck_signer_balance", lambda **kw: None)
    monkeypatch.setattr(orchestrator, "read_oracle_state", lambda oracle, tenors, **kw: ({}, 1000))

    class _Res:
        tx_hash, error_reason, ok = "0xdead", None, True
    posted = {}

    def _post(*, contract_address, tenors, up_premiums_apy, lo_premiums_apy,
              dry_run, network=None, chain_id=None, heartbeat_sec=None):
        posted.update(contract_address=contract_address, tenors=tenors,
                      dry_run=dry_run, network=network, chain_id=chain_id)
        return _Res()

    monkeypatch.setattr(orchestrator, "post_premiums", _post)

    res = orchestrator.run(_fake(), dry_run=True, post_increase_threshold_bps=5, heartbeat_sec=3600)
    assert res["market"] == "fake"
    assert res["tx_hash"] == "0xdead"
    assert res["tenors"] == [30, 90]
    assert posted["tenors"] == [30 * 86400, 90 * 86400]  # seconds at the contract boundary
    assert posted["network"] == "base" and posted["chain_id"] == 8453  # per-market chain resolved


def test_slack_footer_tags_current_market():
    import monitoring.slack as slack
    try:
        slack.set_service("mainnet-aaveUsdcBorrow")
        footer = slack._context_block()["elements"][0]["text"]
        assert footer.startswith("*mainnet-aaveUsdcBorrow*")
        slack.set_service("")  # empty falls back to the default label
        assert slack._context_block()["elements"][0]["text"].startswith(f"*{slack.SERVICE_NAME}*")
    finally:
        slack.set_service(slack.SERVICE_NAME)


def test_orchestrator_tags_slack_with_market(monkeypatch):
    seen = []
    monkeypatch.setattr(orchestrator, "set_service", lambda n: seen.append(n))
    monkeypatch.setattr(orchestrator, "precheck_signer_balance", lambda **kw: None)
    monkeypatch.setattr(orchestrator, "read_oracle_state", lambda oracle, tenors, **kw: ({}, 1000))

    class _Res:
        tx_hash, error_reason, ok = "0x", None, True

    monkeypatch.setattr(orchestrator, "post_premiums", lambda **kw: _Res())
    orchestrator.run(_fake(), dry_run=True, post_increase_threshold_bps=5, heartbeat_sec=3600)
    assert seen == ["fake"]  # tagged with the adapter's name


def test_orchestrator_raises_and_pages_on_failed_post(monkeypatch):
    # ok=False (reverted) → raise (handler marks failed) AND a guaranteed page via
    # run()'s notify_error — NOT the optional notify_complete card.
    monkeypatch.setattr(orchestrator, "precheck_signer_balance", lambda **kw: None)
    monkeypatch.setattr(orchestrator, "read_oracle_state", lambda oracle, tenors, **kw: ({}, 1000))

    class _Fail:
        tx_hash, error_reason, ok = None, "RateExceedsBounds(...)", False

    monkeypatch.setattr(orchestrator, "post_premiums", lambda **kw: _Fail())
    paged = []
    monkeypatch.setattr(orchestrator, "notify_error", lambda e, **kw: paged.append(str(e)))

    carded = []

    class _A(_FakeAdapter):
        def notify_complete(self, **kw):
            carded.append(1)

    a = _A(network="base", oracle="0x" + "0" * 40, tenors_days=(30,))
    with pytest.raises(RuntimeError, match="on-chain post failed"):
        orchestrator.run(a, dry_run=False, post_increase_threshold_bps=5, heartbeat_sec=3600)
    assert paged and "on-chain post failed" in paged[0]  # guaranteed page via notify_error
    assert carded == []                                  # no success card on a failure


def test_orchestrator_treats_cadence_skip_as_benign(monkeypatch):
    # An `UpdateTooFrequent` bounce resolves to a skip result (the chain already
    # holds a post younger than minUpdateIntervalSec) — the orchestrator must
    # return the skip shape like the drift gate does: no raise, no crash page,
    # no success card. Regression for the 2026-08-26 23:51Z triple-alert.
    from output.poster import PostResult

    monkeypatch.setattr(orchestrator, "precheck_signer_balance", lambda **kw: None)
    monkeypatch.setattr(orchestrator, "read_oracle_state", lambda oracle, tenors, **kw: ({}, 1000))
    skip = PostResult(
        skipped_reason="Contract reverted: UpdateTooFrequent(1787787916, 600) — superseded"
    )
    monkeypatch.setattr(orchestrator, "post_premiums", lambda **kw: skip)
    paged, carded, archived = [], [], []
    monkeypatch.setattr(orchestrator, "notify_error", lambda e, **kw: paged.append(str(e)))
    monkeypatch.setattr(orchestrator, "archive_run", lambda market, payload: archived.append(payload))

    class _A(_FakeAdapter):
        def notify_complete(self, **kw):
            carded.append(1)

    a = _A(network="base", oracle="0x" + "0" * 40, tenors_days=(30,))
    res = orchestrator.run(a, dry_run=False, post_increase_threshold_bps=5, heartbeat_sec=3600)
    assert res["skipped"] is True
    assert "UpdateTooFrequent" in res["reason"]
    assert paged == [] and carded == []
    # The forensic record must say WHY no post landed — a skip archived with
    # tx_hash=None, error_reason=None and no reason is unreadable weeks later.
    assert archived and "UpdateTooFrequent" in archived[0]["skipped_reason"]
    assert archived[0]["tx_hash"] is None and archived[0]["error_reason"] is None


def test_model_only_dry_run_needs_no_oracle(monkeypatch):
    # dry run with no oracle → compute, but skip the oracle read + post entirely.
    called = []
    monkeypatch.setattr(orchestrator, "read_oracle_state",
                        lambda *a, **kw: called.append("read") or ({}, 0))
    monkeypatch.setattr(orchestrator, "post_premiums", lambda **kw: called.append("post"))
    a = _FakeAdapter(network="base", oracle="", tenors_days=(30,))
    res = orchestrator.run(a, dry_run=True, post_increase_threshold_bps=5, heartbeat_sec=3600)
    assert called == []                       # no oracle read, no post attempt
    assert res["tx_hash"] == "DRY_RUN_SKIPPED"


def test_live_run_requires_oracle(monkeypatch):
    monkeypatch.setattr(orchestrator, "precheck_signer_balance", lambda **kw: None)
    a = _FakeAdapter(network="base", oracle="", tenors_days=(30,))
    with pytest.raises(ValueError, match="oracle address required"):
        orchestrator.run(a, dry_run=False, post_increase_threshold_bps=5, heartbeat_sec=3600)


def test_orchestrator_skips_when_no_drift(monkeypatch):
    monkeypatch.setattr(orchestrator, "precheck_signer_balance", lambda **kw: None)
    # Stored == targets, fresh timestamp → no drift, within heartbeat → SKIP.
    stored = {30: (0.01, 0.008, 990), 90: (0.02, 0.015, 990)}
    monkeypatch.setattr(orchestrator, "read_oracle_state", lambda oracle, tenors, **kw: (stored, 1000))

    def _post(**kw):
        raise AssertionError("must not post on a no-drift skip")

    monkeypatch.setattr(orchestrator, "post_premiums", _post)

    res = orchestrator.run(_fake(), dry_run=False, post_increase_threshold_bps=5, heartbeat_sec=3600)
    assert res["skipped"] is True


def _fake_resolve(network, raw):
    """A resolved entry for the fake protocol, bypassing the registry."""
    return {"key": f"{network}-{raw['modelKey']}", "network": network, "market": "fake",
            "modelKey": raw["modelKey"], "side": "borrow", "engine": "util_bucket",
            "marketId": "0x" + "ab" * 20, "tenors": list(raw["tenors"]),
            "oracle": raw.get("riskPremiumContract", ""), "base_rate_oracle": None,
            "acknowledged_irm": None, "leverage": None, "signal_params": None,
            "settlement_gate": None, "posting": handler.posting_policy_for(None),
            "table_path": None, "signal_params_path": None}


def _fake_build(entry):
    return _FakeAdapter(network=entry["network"], oracle=entry["oracle"],
                        tenors_days=tuple(entry["tenors"]), key=entry["key"])


def test_handler_returns_results_envelope(monkeypatch):
    # End-to-end through lambda_handler with a fake adapter.
    monkeypatch.setattr(handler, "_resolve_entry", _fake_resolve)
    monkeypatch.setattr(handler, "_build_adapter", _fake_build)
    monkeypatch.setattr(orchestrator, "precheck_signer_balance", lambda **kw: None)
    monkeypatch.setattr(orchestrator, "read_oracle_state", lambda oracle, tenors, **kw: ({}, 1000))

    class _Res:
        tx_hash, error_reason, ok = "0xbeef", None, True
    monkeypatch.setattr(orchestrator, "post_premiums", lambda **kw: _Res())

    out = handler.lambda_handler({"dry_run": True, "network": "base",
                                  "oracles": [{"modelKey": "fake", "tenors": [30, 90],
                                               "riskPremiumContract": "0x" + "0" * 40}]})
    body = json.loads(out["body"])
    assert out["statusCode"] == 200
    assert body["network"] == "base"
    assert body["results"][0]["market"] == "base-fake"
    assert body["results"][0]["tx_hash"] == "0xbeef"


def test_event_error_pages_and_raises(monkeypatch):
    calls = []
    monkeypatch.setattr(handler, "notify_error", lambda *a, **kw: calls.append(kw.get("context")))
    with pytest.raises(ValueError, match="network"):
        handler.lambda_handler({"dry_run": True})            # no chain → fails closed
    assert calls == ["event/config error"]                    # paged before the tick crashes


def test_handler_raises_and_pages_on_build_error(monkeypatch):
    calls = []
    monkeypatch.setattr(handler, "notify_error", lambda *a, **kw: calls.append("h"))
    with pytest.raises(RuntimeError, match="oracle\\(s\\) failed"):
        handler.lambda_handler({"dry_run": True, "network": "base",
                                "oracles": [{"modelKey": "nope", "tenors": [30]}]})
    assert calls == ["h"]  # config error is paged here (not yet reported elsewhere)


def test_handler_does_not_double_notify_on_pipeline_failure(monkeypatch):
    calls = []
    monkeypatch.setattr(handler, "notify_error", lambda *a, **kw: calls.append("h"))
    monkeypatch.setattr(handler, "_resolve_entry", _fake_resolve)
    monkeypatch.setattr(handler, "_build_adapter", _fake_build)
    monkeypatch.setattr(orchestrator, "precheck_signer_balance", lambda **kw: None)
    monkeypatch.setattr(orchestrator, "read_oracle_state", lambda *a, **kw: ({}, 1000))
    monkeypatch.setattr(orchestrator, "notify_error", lambda *a, **kw: None)  # orchestrator's own page

    def boom(**kw):
        raise RuntimeError("post failed")

    monkeypatch.setattr(orchestrator, "post_premiums", boom)
    with pytest.raises(RuntimeError, match="oracle\\(s\\) failed"):
        handler.lambda_handler({"network": "base", "modelKey": "fake", "tenors": [30],
                                "riskPremiumContract": "0x" + "0" * 40})   # not dry-run → pipeline runs
    assert calls == []  # handler must NOT re-page; orchestrator already did


# ── alerting is not coupled to the post decision ──────────────────────
#
# Anomalies used to page only on a POST tick, which tied "is this quote worth gas?"
# to "does someone need to know about this?". Unrelated questions, and the coupling
# failed the wrong way: a market too quiet to clear the drift bar is exactly the one
# nobody is watching, so a live IRM change could sit unpaged for a whole heartbeat.
# Nothing pinned the wiring, which is why it stayed wrong and green.

from adapter import Alert  # noqa: E402


class _AlertingAdapter(_FakeAdapter):
    name = "alerting"

    def __init__(self, alerts, **kw):
        super().__init__(**kw)
        self._alerts = alerts
        self.paged = []

    def detect_anomalies(self, live, quotes):
        return self._alerts

    def notify_alerts(self, alerts):
        self.paged.extend(alerts)


def _skip_tick(monkeypatch, adapter):
    """A tick the drift gate declines to post: stored already equals the target."""
    monkeypatch.setattr(orchestrator, "precheck_signer_balance", lambda **kw: None)
    monkeypatch.setattr(orchestrator, "_paged_alerts", set())
    monkeypatch.setattr(orchestrator, "_delivered_alerts", set())
    monkeypatch.setattr(orchestrator, "archive_run", lambda *a, **kw: None)
    monkeypatch.setattr(
        orchestrator, "read_oracle_state",
        lambda oracle, tenors, **kw: ({30: (0.01, 0.008, 900), 90: (0.02, 0.015, 900)}, 1000))
    monkeypatch.setattr(orchestrator, "post_premiums",
                        lambda **kw: pytest.fail("a skip tick must not post"))
    return orchestrator.run(adapter, dry_run=True, post_increase_threshold_bps=5,
                            heartbeat_sec=10_000)


def test_a_skipped_tick_still_pages_its_alerts(monkeypatch):
    a = _AlertingAdapter([Alert(kind="irm_change", message="kink 0.92 -> 0.90")],
                         network="base", oracle="0x" + "0" * 40, tenors_days=(30, 90))
    res = _skip_tick(monkeypatch, a)
    assert res["skipped"] is True
    assert [x.kind for x in a.paged] == ["irm_change"], "a quiet market went unpaged"


def test_a_persistent_condition_pages_once_not_every_tick(monkeypatch):
    """It fires every 15 minutes while it lasts. Paging every time trains people to
    ignore it, which is the same as not having it."""
    alert = Alert(kind="irm_change", message="kink 0.92 -> 0.90")
    a = _AlertingAdapter([alert], network="base", oracle="0x" + "0" * 40,
                         tenors_days=(30, 90))
    monkeypatch.setattr(orchestrator, "_paged_alerts", set())
    monkeypatch.setattr(orchestrator, "_delivered_alerts", set())
    for _ in range(4):
        _skip_tick_no_reset(monkeypatch, a)
    assert len(a.paged) == 1


def _skip_tick_no_reset(monkeypatch, adapter):
    monkeypatch.setattr(orchestrator, "precheck_signer_balance", lambda **kw: None)
    monkeypatch.setattr(orchestrator, "archive_run", lambda *a, **kw: None)
    monkeypatch.setattr(
        orchestrator, "read_oracle_state",
        lambda oracle, tenors, **kw: ({30: (0.01, 0.008, 900), 90: (0.02, 0.015, 900)}, 1000))
    return orchestrator.run(adapter, dry_run=True, post_increase_threshold_bps=5,
                            heartbeat_sec=10_000)


def test_a_changed_condition_pages_again(monkeypatch):
    """Dedup is on the MESSAGE, not the kind — the same alert type about a different
    parameter is news, not a repeat.

    Note the shape: this test varies the MESSAGE, and the two Aave alerts that
    matter most do not. See the test below, which is the one that was failing in
    production while this one passed."""
    a = _AlertingAdapter([Alert(kind="irm_change", message="kink 0.92 -> 0.90")],
                         network="base", oracle="0x" + "0" * 40, tenors_days=(30, 90))
    monkeypatch.setattr(orchestrator, "_paged_alerts", set())
    monkeypatch.setattr(orchestrator, "_delivered_alerts", set())
    _skip_tick_no_reset(monkeypatch, a)
    a._alerts = [Alert(kind="irm_change", message="slope2 0.10 -> 0.60")]
    _skip_tick_no_reset(monkeypatch, a)
    assert len(a.paged) == 2


def test_a_paging_failure_does_not_fail_the_tick(monkeypatch):
    class _Boom(_AlertingAdapter):
        def notify_alerts(self, alerts):
            raise RuntimeError("slack down")

    a = _Boom([Alert(kind="irm_change", message="x")], network="base",
              oracle="0x" + "0" * 40, tenors_days=(30, 90))
    res = _skip_tick(monkeypatch, a)
    assert res["skipped"] is True


def test_a_changed_condition_pages_again_when_only_the_detail_moved(monkeypatch):
    """The real shape of the two alerts that matter, and the hole a reviewer found.

    `irm_change` and `aave_pool_change` carry a CONSTANT message — "Live Aave IRM
    differs from acknowledged" — with the parameter that actually moved living in
    `detail`. Keyed on the message, the first IRM change pages and every LATER,
    DIFFERENT one is suppressed for the life of the warm container: governance moves
    `slope1`, we hear about it; governance later moves `u_kink`, and nobody does.

    The test above varies the message and passed throughout. This one does not, and
    that difference is the whole bug."""
    const = "Live Aave IRM differs from acknowledged"
    a = _AlertingAdapter([Alert(kind="irm_change", message=const,
                                detail={"live": {"slope1": 0.05}, "acked": {"slope1": 0.04}})],
                         network="base", oracle="0x" + "0" * 40, tenors_days=(30, 90))
    monkeypatch.setattr(orchestrator, "_paged_alerts", set())
    monkeypatch.setattr(orchestrator, "_delivered_alerts", set())
    _skip_tick_no_reset(monkeypatch, a)

    # A DIFFERENT parameter now differs. Same kind, same message, new condition.
    a._alerts = [Alert(kind="irm_change", message=const,
                       detail={"live": {"u_kink": 0.90}, "acked": {"u_kink": 0.92}})]
    _skip_tick_no_reset(monkeypatch, a)
    assert len(a.paged) == 2, "a second, different IRM change was swallowed"


def test_the_same_condition_still_pages_once_when_the_detail_is_reordered(monkeypatch):
    """The dedup key renders `detail` canonically, so dict ordering — which carries no
    meaning — must not read as a new condition and re-page every tick."""
    const = "Live Aave IRM differs from acknowledged"
    a = _AlertingAdapter([Alert(kind="irm_change", message=const,
                                detail={"live": {"slope1": 0.05}, "acked": {"slope1": 0.04}})],
                         network="base", oracle="0x" + "0" * 40, tenors_days=(30, 90))
    monkeypatch.setattr(orchestrator, "_paged_alerts", set())
    monkeypatch.setattr(orchestrator, "_delivered_alerts", set())
    _skip_tick_no_reset(monkeypatch, a)
    a._alerts = [Alert(kind="irm_change", message=const,
                       detail={"acked": {"slope1": 0.04}, "live": {"slope1": 0.05}})]
    _skip_tick_no_reset(monkeypatch, a)
    assert len(a.paged) == 1
