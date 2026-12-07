"""Per-market liveness metric (monitoring/metrics).

The alarm this feeds is the only one that can see a market whose schedule
stopped — `Errors` and `Duration` emit no datapoint when there is no
invocation, and every Slack alert is raised from inside a run. So the tests
that matter here are about the metric arriving AT ALL, in a form CloudWatch
will parse, on the tick of a market that is otherwise failing.
"""

from __future__ import annotations

import json

import pytest

from monitoring.metrics import NAMESPACE, TICK_METRIC, emit_market_tick

MARKET = "mainnet-aaveUsdcBorrow1d"


def _emitted(capsys) -> list[dict]:
    """Every stdout line that parses as JSON, as CloudWatch Logs would read it."""
    out = []
    for line in capsys.readouterr().out.splitlines():
        try:
            out.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return out


# ── the wire format ───────────────────────────────────────────────────

def test_the_line_is_bare_json_on_its_own(capsys):
    """The load-bearing property. EMF requires the JSON to be the ENTIRE log
    line, so this cannot go through `logger` — the Lambda formatter prefixes
    level, timestamp and request id, and CloudWatch then extracts nothing. The
    metric would silently never exist, and the alarm would sit at
    INSUFFICIENT_DATA rather than failing loudly."""
    emit_market_tick(MARKET)
    raw = capsys.readouterr().out.strip()
    assert raw.startswith("{") and raw.endswith("}")
    json.loads(raw)                                  # parses whole, unprefixed


def test_the_envelope_is_what_cloudwatch_extracts(capsys):
    emit_market_tick(MARKET)
    (doc,) = _emitted(capsys)

    directive = doc["_aws"]["CloudWatchMetrics"][0]
    assert directive["Namespace"] == NAMESPACE
    assert directive["Dimensions"] == [["Market", "Environment"]]
    assert directive["Metrics"] == [{"Name": TICK_METRIC, "Unit": "Count"}]

    # Every name the directive references must exist as a top-level member, or
    # CloudWatch drops the datapoint without complaint.
    for name in ("Market", "Environment", TICK_METRIC):
        assert name in doc
    assert doc["Market"] == MARKET
    assert doc[TICK_METRIC] == 1
    assert isinstance(doc["_aws"]["Timestamp"], int)


def test_the_environment_dimension_separates_deployments(capsys, monkeypatch):
    """dev and prod publish to one namespace; without this dimension a dev tick
    would keep a prod market's alarm green."""
    monkeypatch.setenv("ENVIRONMENT", "prod")
    emit_market_tick(MARKET)
    assert _emitted(capsys)[0]["Environment"] == "prod"


def test_markets_are_separable(capsys):
    """The entire point: two markets on one function must be distinguishable."""
    emit_market_tick("mainnet-aaveUsdcBorrow")
    emit_market_tick(MARKET)
    assert [d["Market"] for d in _emitted(capsys)] == [
        "mainnet-aaveUsdcBorrow", MARKET]


# ── it must never be able to break a tick ─────────────────────────────

def test_a_broken_emit_does_not_raise(monkeypatch, capsys):
    """Telemetry sits in the hot path of a function that signs transactions. It
    is allowed to lose a datapoint; it is not allowed to lose a post."""
    monkeypatch.setattr("monitoring.metrics._emf",
                        lambda *a, **kw: (_ for _ in ()).throw(RuntimeError("boom")))
    emit_market_tick(MARKET)                          # must not raise
    assert not _emitted(capsys)


# ── the handler emits before anything can fail ────────────────────────

def test_the_tick_is_emitted_even_when_the_market_cannot_be_built(monkeypatch, capsys):
    """A market whose config is broken still proves its schedule fired.

    This ordering is the whole design: the alarm asks "did this market run at
    all", which is a different question from "did it succeed" (Errors) and from
    "was it slow" (Duration). Emitting after the build would conflate a dead
    schedule with a bad config — and the bad config already pages.
    """
    import handler

    label = "mainnet-aaveUsdcBorrow1d"

    def _explode(_e):
        raise ValueError("no adapter for you")

    monkeypatch.setattr(handler, "_build_adapter", _explode)
    monkeypatch.setattr(handler, "notify_error", lambda *a, **kw: True)
    monkeypatch.setattr(handler.watchdog, "arm", lambda *a, **kw: (lambda: None))
    with pytest.raises(RuntimeError, match="1 oracle"):
        handler.lambda_handler({"dry_run": True, "network": "mainnet",
                                "modelKey": "aaveUsdcBorrow1d", "tenors": [1]}, None)

    assert [d["Market"] for d in _emitted(capsys)] == [label], (
        "a market that failed to build emitted no liveness tick — its alarm "
        "would read as a dead schedule"
    )
