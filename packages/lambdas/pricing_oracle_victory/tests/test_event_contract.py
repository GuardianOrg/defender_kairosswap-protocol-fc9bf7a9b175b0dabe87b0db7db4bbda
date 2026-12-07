"""The handler's event contract: one chain per invocation, oracles in order.

    {"network": "base", "oracles": [{"riskPremiumContract", "modelKey", "tenors", …}, …]}

Everything here runs through the REAL entry resolution (registry, reserve
lookup, knob validation) with the adapter build and the pipeline faked, so what
is pinned is the parsing, the per-entry isolation and the envelope — not pricing.
"""

from __future__ import annotations

import json

import pytest

import handler
from adapter import ProtocolAdapter, Quote

ORACLE_A = "0x" + "a" * 40
ORACLE_B = "0x" + "b" * 40


class _Fake(ProtocolAdapter):
    def fetch_live_state(self, *, will_write=None):
        return {}

    def compute_quotes(self, live):
        return [Quote(t, 0.01, 0.008) for t in self.tenors_days]


@pytest.fixture
def harness(monkeypatch):
    """Fake the build + pipeline; record what ran, what paged, what ticked."""
    ran, paged, ticked = [], [], []

    monkeypatch.setattr(handler, "_build_adapter",
                        lambda e: _Fake(network=e["network"], oracle=e["oracle"],
                                        tenors_days=tuple(e["tenors"]), key=e["key"]))
    monkeypatch.setattr(handler.orchestrator, "run",
                        lambda a, **kw: ran.append(a.name) or {"market": a.name, "tx_hash": "0x1"})
    monkeypatch.setattr(handler, "notify_error", lambda e, context="": paged.append(context))
    monkeypatch.setattr(handler, "emit_market_tick", lambda m: ticked.append(m))
    monkeypatch.setattr(handler.watchdog, "arm", lambda *a, **kw: (lambda: None))
    return {"ran": ran, "paged": paged, "ticked": ticked}


def _event(network="base", *oracles, **top):
    return {"network": network, "oracles": list(oracles), "dry_run": True, **top}


def _entry(model="aaveUsdcBorrow", tenors=(1, 30, 60, 90, 180, 365), oracle=ORACLE_A, **kw):
    return {"riskPremiumContract": oracle, "modelKey": model, "tenors": list(tenors), **kw}


# ── happy paths ───────────────────────────────────────────────────────

def test_multi_oracle_event_runs_entries_in_order(harness):
    out = handler.lambda_handler(_event("mainnet",
                                        _entry("aaveUsdcBorrow1d", (1,), ORACLE_B,
                                               baseRateOracle="0xd27840de3B55d0F6eAf9Ab983B69a2b0447A58ca"),
                                        _entry("aaveUsdcBorrow", oracle=ORACLE_A)))
    assert harness["ran"] == ["mainnet-aaveUsdcBorrow1d", "mainnet-aaveUsdcBorrow"]
    body = json.loads(out["body"])
    assert body["network"] == "mainnet"
    assert [r["market"] for r in body["results"]] == harness["ran"]


def test_single_entry_form_is_lifted(harness):
    handler.lambda_handler({"network": "base", "modelKey": "aaveUsdcBorrow",
                            "tenors": [1, 30], "riskPremiumContract": ORACLE_A, "dry_run": True})
    assert harness["ran"] == ["base-aaveUsdcBorrow"]


def test_single_form_accepts_csv_tenors(harness):
    handler.lambda_handler({"network": "base", "modelKey": "aaveUsdcBorrow",
                            "tenors": "1,30", "dry_run": True})
    assert harness["ran"] == ["base-aaveUsdcBorrow"]


def test_dry_run_model_only_needs_no_oracle(harness):
    handler.lambda_handler(_event("base", {"modelKey": "aaveUsdcBorrow", "tenors": [1]}))
    assert harness["ran"] == ["base-aaveUsdcBorrow"]


def test_a_disabled_entry_is_skipped_without_a_tick(harness):
    handler.lambda_handler(_event("base", _entry(), {**_entry("aaveUsdcSupply"), "enabled": False}))
    assert harness["ran"] == ["base-aaveUsdcBorrow"]
    assert harness["ticked"] == ["base-aaveUsdcBorrow"]


@pytest.mark.parametrize("flag", ["false", "true", 0, 1, None])
def test_a_non_boolean_enabled_never_runs_the_entry(harness, flag):
    """Fail closed: `"enabled": "false"` is a typo, not permission to post."""
    with pytest.raises(RuntimeError, match="1 oracle\\(s\\) failed"):
        handler.lambda_handler(_event("base", {**_entry(), "enabled": flag},
                                      _entry("aaveUsdcSupply", oracle=ORACLE_B)))
    assert harness["ran"] == ["base-aaveUsdcSupply"]
    assert harness["paged"] == ["base-aaveUsdcBorrow: config/build error"]


def test_comment_keys_are_ignored(harness):
    handler.lambda_handler(_event("base", {**_entry(), "_note": "why this exists"}))
    assert harness["ran"] == ["base-aaveUsdcBorrow"]


# ── event-level errors: page, raise, run nothing ──────────────────────

@pytest.mark.parametrize("event", [
    {},
    {"dry_run": True},
    {"network": "does-not-exist", "oracles": [_entry()]},
    {"network": "base"},
    {"network": "base", "oracles": []},
    {"network": "base", "oracles": "nope"},
    {"network": "base", "oracles": [_entry()], "modelKey": "aaveUsdcBorrow"},      # mixed forms
    {"network": "base", "oracles": [_entry()], "market": "aave"},                  # old selector
    {"network": "base", "oracles": [{**_entry(), "enabled": False}]},              # nothing enabled
    {"network": "base", "oracles": [_entry(), _entry()]},                          # duplicate label
    {"network": "base", "oracles": [_entry(), _entry("aaveUsdcSupply", oracle=ORACLE_A)]},  # same oracle
])
def test_event_level_errors_page_and_raise(harness, event):
    with pytest.raises(ValueError):
        handler.lambda_handler(event)
    assert harness["paged"] == ["event/config error"]
    assert harness["ran"] == [] and harness["ticked"] == []


# ── entry-level errors: tick, page, continue, then fail the tick ──────

@pytest.mark.parametrize("bad", [
    {"modelKey": "aaveUsdcStaking", "tenors": [1]},                        # unknown model
    {"modelKey": "aaveUsdcBorrow", "tenors": [1, 30], "wat": 1},           # unknown field
    {"modelKey": "aaveUsdcBorrow", "tenors": [30, 1]},                     # descending
    {"modelKey": "aaveUsdcBorrow1d", "tenors": [1, 30]},                   # outside support
    {"modelKey": "aaveUsdcBorrow", "tenors": [1], "riskPremiumContract": "0xabc"},
    {"modelKey": "aaveUsdcBorrow", "tenors": [1], "baseRateOracle": "nope"},
    {"modelKey": "aaveUsdcBorrow", "tenors": [1], "leverage": -2},
    {"modelKey": "aaveUsdcBorrow", "tenors": [1], "signal": {"k_mom": 0.4}},   # knob for another engine
    {"modelKey": "aaveUsdcBorrow1d", "tenors": [1], "signal": {"k_mom": -1},
     "baseRateOracle": "0xd27840de3B55d0F6eAf9Ab983B69a2b0447A58ca"},
    {"modelKey": "aaveUsdcBorrow", "tenors": [1], "posting": {"increase_bps": "abc"}},
    {"modelKey": "aaveUsdcBorrow", "tenors": [1], "acknowledgedIrm": {"u_kink": 0.9}},
    {"modelKey": "aaveUsdcBorrow"},                                        # no tenors
])
def test_a_bad_entry_fails_alone_and_the_rest_still_run(harness, bad):
    good = _entry("aaveUsdcSupply", oracle=ORACLE_B)
    with pytest.raises(RuntimeError, match="1 oracle\\(s\\) failed"):
        handler.lambda_handler(_event("mainnet", bad, good))
    assert harness["ran"] == ["mainnet-aaveUsdcSupply"]
    # the broken entry still proves its schedule fired…
    assert harness["ticked"][0].startswith("mainnet-")
    assert len(harness["ticked"]) == 2
    # …and pages as a config error naming its label
    assert len(harness["paged"]) == 1 and harness["paged"][0].endswith("config/build error")


def test_a_missing_reserve_on_that_chain_fails_the_entry(harness):
    with pytest.raises(RuntimeError, match="arbitrum-aaveUsdcBorrow"):
        handler.lambda_handler(_event("arbitrum", _entry()))
    assert harness["paged"] == ["arbitrum-aaveUsdcBorrow: config/build error"]


# ── write-mode precedence (unchanged from the old handler) ────────────

def test_dry_run_and_enable_writes_precedence(harness, monkeypatch):
    seen = []
    monkeypatch.setattr(handler.orchestrator, "run",
                        lambda a, **kw: seen.append(kw["dry_run"]) or {"market": a.name})
    monkeypatch.setenv("CONTRACT_WRITES_ENABLED", "true")
    handler.lambda_handler({"network": "base", "oracles": [_entry()]})
    handler.lambda_handler({"network": "base", "oracles": [_entry()], "dry_run": True})
    handler.lambda_handler({"network": "base", "oracles": [_entry()], "enable_writes": False})
    handler.lambda_handler({"network": "base", "oracles": [_entry()], "dry_run": "false"})   # non-bool → env
    monkeypatch.setenv("CONTRACT_WRITES_ENABLED", "false")
    handler.lambda_handler({"network": "base", "oracles": [_entry()]})
    handler.lambda_handler({"network": "base", "oracles": [_entry()], "enable_writes": True})
    assert seen == [False, True, True, False, True, False]


# ── knob resolution reaches the adapter ───────────────────────────────

def test_knobs_resolve_entry_over_model_over_globals():
    e = handler._resolve_entry("mainnet", {"modelKey": "aaveUsdcBorrow1d", "tenors": [1],
                                           "baseRateOracle": "0xd27840de3B55d0F6eAf9Ab983B69a2b0447A58ca",
                                           "posting": {"heartbeat_hours": 1.5},
                                           "leverage": 4,
                                           "signal": {"k_mom": 0.3},
                                           "acknowledgedIrm": {"u_kink": 0.92, "slope1": 0.041,
                                                               "slope2": 0.10, "base_rate": 0}})
    assert e["posting"] == (2.0, 2.0, 1.5)            # increase/decrease from the model default
    assert e["leverage"] == 4.0
    assert e["signal_params"].k_mom == 0.3 and e["signal_params"].anchor == 0.0002
    assert e["acknowledged_irm"]["slope1"] == 0.041
    assert e["marketId"] == "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"
    plain = handler._resolve_entry("mainnet", {"modelKey": "aaveUsdcBorrow", "tenors": [1]})
    assert plain["posting"] == (5.0, 15.0, 2.0)        # deployment globals
    assert plain["signal_params"] is None and plain["leverage"] is None
