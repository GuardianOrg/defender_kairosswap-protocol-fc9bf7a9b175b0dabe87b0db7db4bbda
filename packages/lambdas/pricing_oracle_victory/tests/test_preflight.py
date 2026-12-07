"""Deployment readiness, as code rather than as a checklist.

`review/TODO.md` carried a dozen deployment prerequisites in prose. Prose does not
fail. `scripts/preflight.py` runs them; this pins the two that are judgement calls
rather than lookups, plus the runtime guard that catches the one thing a preflight
cannot see — a parameter changed AFTER deployment.
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import preflight  # noqa: E402


def _report(fn, *a, **kw):
    rep = preflight.Report()
    fn(rep, *a, **kw)
    return rep


def _levels(rep, needle):
    return [lvl for lvl, check, _ in rep.rows if needle in check]


def _markets(**raw):
    """One resolved entry, built AFTER any monkeypatching of the config globals."""
    from handler import _resolve_entry

    raw.setdefault("modelKey", "aaveUsdcBorrow")
    raw.setdefault("tenors", [1, 30, 90])
    return [_resolve_entry("mainnet", raw)]


SCHEDULE = str(Path(__file__).resolve().parent.parent / "deploy" / "schedules.prod.json")


# ── the cadence check ─────────────────────────────────────────────────
#
# The failure this exists for is silent: if the oracle's `maxAgeSec` is shorter than
# our posting heartbeat, a quiet market drifts past it between posts and every
# consumer rejects the quote — while the lambda logs nothing wrong, because nothing
# IS wrong on its side. There was no drift, so it correctly chose not to post.

def test_a_heartbeat_longer_than_the_staleness_window_blocks(monkeypatch):
    monkeypatch.setenv("ORACLE_MAX_AGE_SEC", str(4 * 3600))    # 4h window
    monkeypatch.setattr(preflight, "__name__", preflight.__name__)
    import config as cfg
    monkeypatch.setattr(cfg, "HEARTBEAT_HOURS", 6.0)           # 6h cadence
    rep = _report(preflight.check_posting_cadence, _markets())
    assert preflight.BLOCK in _levels(rep, "heartbeat vs maxAgeSec")


def test_a_heartbeat_past_half_the_window_warns(monkeypatch):
    """One missed tick should not be able to expire the quote."""
    monkeypatch.setenv("ORACLE_MAX_AGE_SEC", str(10 * 3600))
    import config as cfg
    monkeypatch.setattr(cfg, "HEARTBEAT_HOURS", 6.0)
    rep = _report(preflight.check_posting_cadence, _markets())
    assert preflight.WARN in _levels(rep, "heartbeat vs maxAgeSec")


def test_the_shipped_cadence_passes(monkeypatch):
    """6h against the documented 24h window — the configuration we intend to ship."""
    monkeypatch.delenv("ORACLE_MAX_AGE_SEC", raising=False)
    import config as cfg
    monkeypatch.setattr(cfg, "HEARTBEAT_HOURS", 6.0)
    rep = _report(preflight.check_posting_cadence, _markets())
    assert _levels(rep, "heartbeat vs maxAgeSec") == ["OK"]


def test_an_inverted_drift_asymmetry_warns(monkeypatch):
    """Premiums are meant to rise readily and fall slowly. Swapping the two bars
    inverts that silently — the quote would narrow faster than it widens."""
    import config as cfg
    monkeypatch.setattr(cfg, "POST_INCREASE_THRESHOLD_BPS", 15.0)
    monkeypatch.setattr(cfg, "POST_DECREASE_THRESHOLD_BPS", 5.0)
    rep = _report(preflight.check_posting_cadence, _markets())
    assert preflight.WARN in _levels(rep, "drift thresholds")


# ── the posted floor vs the oracle's lower bound ──────────────────────
#
# The poster lifts a side under `minRateBoundWad` to the bound, so a bound above
# what the lambda can post prices that side by the parameter. The utilization
# engines can post a center-shifted side down to 0, so their bound must be 0.

def test_a_bound_above_zero_warns_but_does_not_block(monkeypatch):
    """Posts still land with the bound above the zero clamp — the lifted side is
    just the parameter's number — so a deploy before the bound change is not
    stopped, only told."""
    for bp in ("20", "50"):
        monkeypatch.setenv("ORACLE_MIN_RATE_BOUND_BP", bp)
        levels = _levels(_report(preflight.check_premium_floor, _markets()), "posted floor")
        assert preflight.WARN in levels and preflight.BLOCK not in levels
    monkeypatch.delenv("ORACLE_MIN_RATE_BOUND_BP", raising=False)      # the constructor's 50bp
    levels = _levels(_report(preflight.check_premium_floor, _markets()), "posted floor")
    assert preflight.WARN in levels and preflight.BLOCK not in levels


def test_a_zero_bound_passes_whatever_the_width_floor_is(monkeypatch):
    monkeypatch.setenv("ORACLE_MIN_RATE_BOUND_BP", "0")
    levels = _levels(_report(preflight.check_premium_floor, _markets()), "posted floor")
    assert levels and preflight.WARN not in levels and preflight.BLOCK not in levels


# ── the gate check ────────────────────────────────────────────────────

def test_enforce_mode_is_flagged_against_the_launch_decision(monkeypatch):
    """GATE.md §0 ships the gate watching. A row set to `enforce` is not an error —
    it may be deliberate later — but it must never pass a preflight silently."""
    m = {"key": "k", "network": "mainnet", "settlement_gate": {
        "mode": "enforce", "swap_core": "0x" + "33" * 20,
        "kairos_markets": {"fixed": {30: "0x" + "11" * 32}},
        "group_markets": {"fixed": ["0x" + "22" * 32], "floating": []}}}
    rep = _report(preflight.check_gate, [m])
    assert preflight.WARN in _levels(rep, "settlement gate")


def test_blank_kairos_ids_block(monkeypatch):
    m = {"key": "k", "network": "mainnet", "settlement_gate": {
        "mode": "observe", "swap_core": "0x" + "33" * 20,
        "kairos_markets": {"fixed": {30: ""}},
        "group_markets": {"fixed": ["0x" + "22" * 32], "floating": ["0x" + "44" * 32]}}}
    rep = _report(preflight.check_gate, [m])
    assert preflight.BLOCK in _levels(rep, "kairos market ids")


def test_the_shipped_config_reaches_preflight_without_crashing():
    """The whole point is that it RUNS. A preflight that throws is worse than none."""
    rep = preflight.Report()
    markets = preflight.check_config(rep, SCHEDULE, None)
    assert markets, rep.render()
    preflight.check_posting_cadence(rep, markets)
    preflight.check_premium_floor(rep, markets)
    preflight.check_addresses(rep, markets)
    preflight.check_gate(rep, markets)
    preflight.check_ops(rep)
    assert rep.render()


# ── the runtime guard ─────────────────────────────────────────────────
#
# The preflight compares against a DECLARED maxAgeSec. This catches the parameter
# being changed after deployment, using the on-chain value the clamp already reads.

def test_the_runtime_guard_pages_when_the_window_is_too_short(monkeypatch):
    from output import poster

    seen = []
    monkeypatch.setattr(poster, "notify_error", lambda e, context=None: seen.append(str(e)))
    monkeypatch.setattr(poster, "_heartbeat_warned", set())
    import config as cfg
    monkeypatch.setattr(cfg, "HEARTBEAT_HOURS", 6.0)

    poster._warn_if_heartbeat_outlives_the_quote(4 * 3600, "mainnet")
    assert seen and "maxAgeSec" in seen[0]


def test_the_runtime_guard_is_quiet_when_the_window_is_comfortable(monkeypatch):
    from output import poster

    seen = []
    monkeypatch.setattr(poster, "notify_error", lambda e, context=None: seen.append(e))
    monkeypatch.setattr(poster, "_heartbeat_warned", set())
    import config as cfg
    monkeypatch.setattr(cfg, "HEARTBEAT_HOURS", 6.0)

    poster._warn_if_heartbeat_outlives_the_quote(24 * 3600, "mainnet")
    assert not seen


def test_the_runtime_guard_pages_once_per_network(monkeypatch):
    """It runs on every post. Paging every 15 minutes forever trains people to
    ignore it, which is the same as not having it."""
    from output import poster

    seen = []
    monkeypatch.setattr(poster, "notify_error", lambda e, context=None: seen.append(e))
    monkeypatch.setattr(poster, "_heartbeat_warned", set())
    import config as cfg
    monkeypatch.setattr(cfg, "HEARTBEAT_HOURS", 6.0)

    for _ in range(5):
        poster._warn_if_heartbeat_outlives_the_quote(4 * 3600, "mainnet")
    assert len(seen) == 1


def test_a_paging_failure_never_blocks_the_post(monkeypatch):
    from output import poster

    def boom(*a, **kw):
        raise RuntimeError("slack down")

    monkeypatch.setattr(poster, "notify_error", boom)
    monkeypatch.setattr(poster, "_heartbeat_warned", set())
    import config as cfg
    monkeypatch.setattr(cfg, "HEARTBEAT_HOURS", 6.0)

    poster._warn_if_heartbeat_outlives_the_quote(4 * 3600, "mainnet")   # must not raise
