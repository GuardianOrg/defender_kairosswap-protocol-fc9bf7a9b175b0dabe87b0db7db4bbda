"""Tests for `config.rpc_quorum_mode` — how the read-integrity strictness
default is derived, and specifically that a tick's write intent (`live`) governs
it so a forced-live tick can never read in a laxer mode than it posts in.

The regression these lock in: a tick can be forced live per-invocation (the
handler's `enable_writes`/`dry_run` event override) on a deployment whose
CONTRACT_WRITES_ENABLED is unset. Before the fix the quorum default keyed off
that env var alone, so such a tick signed and posted while accepting a single
un-cross-checked provider (`warn`). The write decision and the read-integrity
decision were keyed off different signals; now `live` ties them together.
"""

import pytest

from config import rpc_quorum_mode


@pytest.fixture(autouse=True)
def _clear_env(monkeypatch):
    """Start every case from a deployment with neither knob set — the normal
    dev/dry-run posture where the finding bites."""
    monkeypatch.delenv("RPC_QUORUM_MODE", raising=False)
    monkeypatch.delenv("CONTRACT_WRITES_ENABLED", raising=False)


# ── The regression: write intent drives the default when no env is set ──

def test_forced_live_tick_requires_quorum_without_env():
    # env unset + this tick will post → must cross-check at `require`.
    assert rpc_quorum_mode(live=True) == "require"


def test_dry_run_tick_warns_without_env():
    # env unset + this tick will NOT post → single provider tolerated.
    assert rpc_quorum_mode(live=False) == "warn"


# ── Explicit RPC_QUORUM_MODE always wins over the derivation ──

@pytest.mark.parametrize("mode", ["require", "warn", "off"])
def test_explicit_mode_overrides_write_intent(monkeypatch, mode):
    monkeypatch.setenv("RPC_QUORUM_MODE", mode)
    assert rpc_quorum_mode(live=True) == mode
    assert rpc_quorum_mode(live=False) == mode
    assert rpc_quorum_mode() == mode


def test_bad_explicit_mode_ignored_falls_to_write_intent(monkeypatch):
    monkeypatch.setenv("RPC_QUORUM_MODE", "loud")  # not a valid mode
    assert rpc_quorum_mode(live=True) == "require"
    assert rpc_quorum_mode(live=False) == "warn"


# ── live omitted → fall back to the deployment's standing posture ──

def test_no_write_intent_falls_back_to_env_posture(monkeypatch):
    assert rpc_quorum_mode() == "warn"  # nothing set → dry-run posture
    monkeypatch.setenv("CONTRACT_WRITES_ENABLED", "true")
    assert rpc_quorum_mode() == "require"
    monkeypatch.setenv("CONTRACT_WRITES_ENABLED", "false")
    assert rpc_quorum_mode() == "warn"


def test_write_intent_ignores_contract_writes_env(monkeypatch):
    # `live` is the per-tick truth; it does not consult CONTRACT_WRITES_ENABLED.
    monkeypatch.setenv("CONTRACT_WRITES_ENABLED", "false")
    assert rpc_quorum_mode(live=True) == "require"
    monkeypatch.setenv("CONTRACT_WRITES_ENABLED", "true")
    assert rpc_quorum_mode(live=False) == "warn"
