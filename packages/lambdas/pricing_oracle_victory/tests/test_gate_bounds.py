"""The drift gate compares what WOULD be stored with what IS stored.

The oracle refuses a premium outside `[minRateBoundWad, maxRateBoundWad]`; the
poster lifts such a side to the bound. A gate that compared the raw model
target against the stored bound would read a fall every tick (22bp target vs
50bp stored = 28bp over the 15bp bar) and post every tick for as long as the
bound binds — mainnet gas and a page each time, for a number the contract never
holds. So the gate clips its targets to the bounds the same read returns.
"""

from __future__ import annotations

import pytest

import orchestrator
from adapter import ProtocolAdapter, Quote


class _UnderTheBound(ProtocolAdapter):
    """A term oracle whose 1d bucket prices under the 50bp minimum."""
    name = "fake-under-bound"

    def fetch_live_state(self, *, will_write=None):
        return {}

    def compute_quotes(self, live):
        return [Quote(1, 0.0059, 0.0022), Quote(30, 0.0078, 0.0046)]


def _adapter():
    return _UnderTheBound(network="mainnet", oracle="0x" + "ab" * 20, tenors_days=(1, 30))


STORED = {1: (0.0059, 0.0050, 990), 30: (0.0078, 0.0050, 990)}   # lifted to 50bp on chain
BOUNDS = (0.0050, 1.0)


def _quiet(monkeypatch, state):
    monkeypatch.setattr(orchestrator, "precheck_signer_balance", lambda **kw: None)
    monkeypatch.setattr(orchestrator, "read_oracle_state", lambda oracle, tenors, **kw: state)
    monkeypatch.setattr(orchestrator, "archive_run", lambda *a, **kw: None)
    posted = []
    monkeypatch.setattr(orchestrator, "post_premiums", lambda **kw: posted.append(kw) or _Res())
    return posted


class _Res:
    tx_hash, error_reason, ok, skipped = "0xbeef", None, True, False
    posted_up_wad = posted_lo_wad = None


def test_a_side_under_the_minimum_does_not_post_every_tick(monkeypatch):
    posted = _quiet(monkeypatch, (STORED, 1000, BOUNDS))
    res = orchestrator.run(_adapter(), dry_run=False, post_increase_threshold_bps=5,
                           heartbeat_sec=7200, post_decrease_threshold_bps=15)
    assert res["skipped"] is True and posted == []
    assert "no-op" in res["reason"]


def test_without_bounds_the_raw_target_still_drives_the_gate(monkeypatch):
    """An older two-tuple read (or unreadable bounds) keeps the pre-fix behaviour."""
    posted = _quiet(monkeypatch, (STORED, 1000))
    res = orchestrator.run(_adapter(), dry_run=False, post_increase_threshold_bps=5,
                           heartbeat_sec=7200, post_decrease_threshold_bps=15)
    assert "tx_hash" in res and len(posted) == 1


def test_the_heartbeat_and_a_real_move_still_post(monkeypatch):
    posted = _quiet(monkeypatch, (STORED, 990 + 7200, BOUNDS))
    orchestrator.run(_adapter(), dry_run=False, post_increase_threshold_bps=5,
                     heartbeat_sec=7200, post_decrease_threshold_bps=15)
    assert len(posted) == 1
    moved = {1: (0.0059, 0.0050, 990), 30: (0.0068, 0.0050, 990)}   # 30d up rose 10bp
    posted = _quiet(monkeypatch, (moved, 1000, BOUNDS))
    orchestrator.run(_adapter(), dry_run=False, post_increase_threshold_bps=5,
                     heartbeat_sec=7200, post_decrease_threshold_bps=15)
    assert len(posted) == 1


def test_the_posted_vector_is_the_model_target_not_the_clipped_one(monkeypatch):
    """Clipping is for the comparison only; the poster clamps the real vector."""
    posted = _quiet(monkeypatch, (STORED, 990 + 7200, BOUNDS))
    orchestrator.run(_adapter(), dry_run=False, post_increase_threshold_bps=5,
                     heartbeat_sec=7200, post_decrease_threshold_bps=15)
    assert posted[0]["lo_premiums_apy"] == [0.0022, 0.0046]


def test_a_bound_lift_is_not_a_clamped_card():
    quotes = [Quote(1, 0.0059, 0.0022)]

    class _R:
        posted_up_wad = [int(0.0059 * 1e18)]
        posted_lo_wad = [int(0.0050 * 1e18)]
    assert orchestrator._vector_was_clamped(_R(), quotes) is True
    assert orchestrator._vector_was_clamped(_R(), quotes, BOUNDS) is False
    _R.posted_lo_wad = [int(0.0060 * 1e18)]                       # a change-cap clamp
    assert orchestrator._vector_was_clamped(_R(), quotes, BOUNDS) is True


@pytest.mark.parametrize("x, want", [(0.0022, 0.005), (0.02, 0.02), (2.0, 1.0)])
def test_within(x, want):
    assert orchestrator._within(x, BOUNDS) == want
    assert orchestrator._within(x, None) == x
