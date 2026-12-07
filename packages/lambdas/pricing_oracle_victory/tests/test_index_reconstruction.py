"""The base-rate oracle's stand-in: a TWAR rebuilt from Aave's own indices.

Removing fallback B left the oracle as the only route to the pricing state,
which would make an oracle outage a guaranteed skipped tick. This is the second
route — deliberately NOT a weaker estimate but the same
`ln(index ratio)·YEAR/elapsed` the oracle contract applies, read off the pool
directly. These pin that identity, the fields it reads, and every way it
declines to answer (each of which sends the caller to a skipped tick, never to
the sampled mean).
"""

import math

import pytest

from data.aave_live import (
    SECONDS_IN_YEAR,
    _LAST_UPDATE_TS_IDX,
    _LIQUIDITY_INDEX_IDX,
    _VARIABLE_BORROW_INDEX_IDX,
    realized_cc_from_indices,
)
from models.risk_premium import borrow_rate, supply_rate, util_from_cc
from tests.helpers import RAY, index_samples_for

U_KINK, R0, R1, R2, RF = 0.92, 0.0, 0.04, 0.10, 0.10


class _IRM:
    u_kink, base_rate, slope1, slope2 = U_KINK, R0, R1, R2


IRM = _IRM()


def _pair(i_old, i_new, *, dt=43200, which="borrow", t0=1_700_000_000):
    """Two raw samples, moving only the requested index."""
    liq_old = var_old = i_old
    liq_new = i_new if which == "supply" else i_old
    var_new = i_new if which == "borrow" else i_old
    return ((100, liq_old, var_old, t0),
            (200, liq_new, var_new, t0 + dt))


# ── it is the oracle's formula, not an approximation of it ────────────

@pytest.mark.parametrize("side", ["borrow", "supply"])
@pytest.mark.parametrize("u", [0.30, 0.70, 0.88, 0.915, 0.94, 0.99])
def test_reconstruction_recovers_the_rate_that_produced_the_index(side, u):
    """Grow an index at a known rate; the reconstruction must return that rate."""
    want = (supply_rate(u, U_KINK, R0, R1, R2, RF) if side == "supply"
            else borrow_rate(u, U_KINK, R0, R1, R2))
    got = realized_cc_from_indices(index_samples_for(u, IRM, rf=RF), side=side)
    assert got == pytest.approx(want, rel=1e-9)


@pytest.mark.parametrize("side", ["borrow", "supply"])
@pytest.mark.parametrize("u", [0.60, 0.88, 0.94])
def test_reconstruction_inverts_back_to_the_state_it_came_from(side, u):
    """End to end: index → rate → utilization must close the loop, because that
    is exactly what the adapter does with it."""
    cc = realized_cc_from_indices(index_samples_for(u, IRM, rf=RF), side=side)
    back = util_from_cc(cc, U_KINK, R0, R1, R2, side=side, rf=RF)
    assert back == pytest.approx(u, abs=1e-9)


def test_matches_the_contract_formula_literally():
    """`r = ln(new/old) · YEAR / elapsed` — IndexBaseRateV1's own expression."""
    i_new = int(RAY * 1.000073)
    got = realized_cc_from_indices(_pair(RAY, i_new, dt=43200), side="borrow")
    assert got == pytest.approx(
        math.log(i_new / RAY) * SECONDS_IN_YEAR / 43200, rel=1e-15)


# ── elapsed time comes from the reserve's clock, not from blocks ──────

def test_elapsed_uses_lastupdatetimestamp_not_the_block_gap():
    """The two samples are 100 blocks apart either way; only the timestamps
    differ. If block counting ever crept back in, both would return the same
    rate. Half the elapsed time must double the rate."""
    fast = realized_cc_from_indices(_pair(RAY, int(RAY * 1.00007), dt=43200))
    slow = realized_cc_from_indices(_pair(RAY, int(RAY * 1.00007), dt=21600))
    assert slow == pytest.approx(2.0 * fast, rel=1e-9)


def test_sample_order_does_not_matter():
    """Ends are chosen by block number, not list position — the walk builds its
    samples newest-first and nothing should depend on that."""
    s = index_samples_for(0.88, IRM)
    assert (realized_cc_from_indices(tuple(reversed(s)))
            == pytest.approx(realized_cc_from_indices(s), rel=1e-15))


# ── the two sides read different fields ───────────────────────────────

def test_borrow_and_supply_read_their_own_index():
    """One tuple, two answers. Reading the wrong slot would place the premium
    at a materially different state — supply is `r_b(u)·u·(1−RF)` of borrow."""
    only_borrow_moved = _pair(RAY, int(RAY * 1.00007), which="borrow")
    assert realized_cc_from_indices(only_borrow_moved, side="borrow") > 0
    assert realized_cc_from_indices(only_borrow_moved, side="supply") is None


def test_field_offsets_match_the_decoder():
    """Guards the reconstruction against a getReserveData layout change: these
    are the positions `decode_u_incept` writes, and the tuple is built there."""
    assert (_LIQUIDITY_INDEX_IDX, _VARIABLE_BORROW_INDEX_IDX,
            _LAST_UPDATE_TS_IDX) == (9, 10, 11)


# ── every way it declines (all of which mean: skip the tick) ──────────

@pytest.mark.parametrize("samples", [(), ((100, RAY, RAY, 1),)])
def test_needs_two_samples(samples):
    assert realized_cc_from_indices(samples) is None


def test_no_reserve_update_in_the_window_returns_none():
    """Identical `lastUpdateTimestamp` means nothing accrued that we can
    measure — dividing by zero elapsed would manufacture a rate."""
    assert realized_cc_from_indices(_pair(RAY, RAY, dt=0)) is None


def test_non_increasing_index_returns_none():
    """A cumulative index must not go backwards; if it appears to, the read is
    wrong and a negative log would post a negative rate."""
    assert realized_cc_from_indices(_pair(RAY, RAY - 1)) is None
    assert realized_cc_from_indices(_pair(RAY, RAY)) is None


def test_zero_old_index_returns_none():
    assert realized_cc_from_indices(_pair(0, RAY)) is None


def test_unknown_side_raises():
    with pytest.raises(ValueError, match="side must be"):
        realized_cc_from_indices(index_samples_for(0.9, IRM), side="staking")
