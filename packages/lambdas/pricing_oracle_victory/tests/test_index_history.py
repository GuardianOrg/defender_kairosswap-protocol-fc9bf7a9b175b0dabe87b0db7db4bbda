"""The long-window index walk and the three rates it reduces to.

The reduction is checked against SYNTHETIC index histories built from a known
rate path, so the expected answer is analytic rather than a previous run's
output. A golden vector would only prove the code still does what it did.
"""

from __future__ import annotations

import math

import pytest

from data.aave_live import SECONDS_IN_YEAR
from data.index_history import (
    AAVE_MAINNET_USDC_NIGHTLY as NIGHTLY,
    MEAN_HOURS,
    QUIET_HOURS,
    ROUTINES,
    SPAN_HOURS,
    SPOT_HOURS,
    STEP_HOURS,
    TWAR_HOURS,
    RateSignals,
    Routine,
    _grid_offsets_hours,
    calm_hours,
    decode_index_history,
    index_history_calls,
    rate_signals_from_history,
    calm_spot_start,
    routine_cut_times,
    routine_sample_times,
)

GRID_POINTS = len(_grid_offsets_hours())     # 33 on the 3h grid over 96h, plus the 2h spot point
CUT_POINTS = 3                               # the routine cut's two ends + the calm spot's start
MEAN_POINTS = len(range(0, MEAN_HOURS + 1, STEP_HOURS))
CALM_HOURS = calm_hours(NIGHTLY)             # 22: the USDC base window minus its cut

HOUR = 3600
RAY = 10**27
ANCHOR_TS = 1_800_000_000          # fixed: 08:00:00 UTC, so the cut sits 9h -> 7h back
ANCHOR_BLOCK = 21_000_000
BPH = 300                          # mainnet ~12s blocks


def _cut_offsets(anchor_ts, routine=NIGHTLY):
    """Hours back from the anchor of the routine's clock-placed points: the
    cut's two ends (23:00, then 01:00), then the calm spot's start."""
    return [(anchor_ts - t) / HOUR for t in routine_sample_times(anchor_ts, routine)]


def _history(rate_at_offset, *, anchor_ts=ANCHOR_TS, drift=True, routine=NIGHTLY):
    """Synthetic samples for the real walk, from a rate path: the grid points,
    then — for a market with a routine — the two routine-cut points and the
    calm spot's start.

    `rate_at_offset(h)` is the instantaneous CC rate `h` hours before the anchor.
    The index is integrated backwards from RAY at the anchor, so
    `ln(I(t2)/I(t1))/dt` recovers the path's average over [t1, t2] exactly.
    """
    offsets = list(_grid_offsets_hours())
    if routine is not None:
        offsets += _cut_offsets(anchor_ts, routine)
    # Integrate ln(index) backwards on a quarter-hour grid so a sub-hour
    # excursion (the nightly routine below is 30 minutes) is represented.
    fine = sorted({*offsets, *(k / 4.0 for k in range(0, SPAN_HOURS * 4 + 1))})
    ln_index = {0: 0.0}
    for a, b in zip(fine, fine[1:]):
        mid = rate_at_offset((a + b) / 2.0)
        ln_index[b] = ln_index[a] - mid * (b - a) * HOUR / SECONDS_IN_YEAR

    out = []
    for h in offsets:
        idx = int(RAY * math.exp(ln_index[h]))
        ts = int(anchor_ts - h * HOUR) if drift else anchor_ts
        out.append((ANCHOR_BLOCK - round(h * BPH), idx, idx, ts))
    return tuple(out)


def _flat(rate):
    return _history(lambda h: rate)


# ── grid geometry ─────────────────────────────────────────────────────

def test_the_grid_covers_the_span_the_mean_needs():
    """mean72h averages a TRAILING base window over 72h, so the oldest point is
    72 + TWAR_HOURS back — not 72."""
    assert SPAN_HOURS == MEAN_HOURS + TWAR_HOURS
    assert max(_grid_offsets_hours()) == SPAN_HOURS


def test_the_base_window_is_the_served_markets_ring_window():
    """The strike the 1-day market is struck at is a 24h TWAR (the `_24h` rings,
    PR #1280/#1281). The engine's own base must be the same window, or the
    momentum reference is measured against a strike the buyer does not get —
    see `test_contract_compat` for the pin against the deployment."""
    assert TWAR_HOURS == 24


def test_the_twar_window_lands_exactly_on_the_grid():
    """Every base term needs its own lagged point sampled, or the reduction
    would have to interpolate."""
    assert TWAR_HOURS % STEP_HOURS == 0
    grid = set(_grid_offsets_hours())
    for off in range(0, MEAN_HOURS + 1, STEP_HOURS):
        assert off in grid and off + TWAR_HOURS in grid


def test_the_usdc_routine_is_the_hour_the_whale_withdraws_in():
    """23:00 -> 01:00 UTC: the withdrawal has started anywhere from 23:20 to
    23:50 and lasted up to ~50 min across the months it has run, so the cut
    holds it with margin either side. Two hours out of the base window. The
    guards' window runs on to 03:00 (the 2h spot carries the spike for two
    hours after it ends) and allows a 60-minute spike."""
    assert NIGHTLY.cut_utc == (23 * 60, 1 * 60)
    assert NIGHTLY.window_utc == (23 * 60, 3 * 60)
    assert NIGHTLY.max_minutes == 60
    assert NIGHTLY.cut_hours == 2 and CALM_HOURS == TWAR_HOURS - 2
    assert ROUTINES["aave-mainnet-usdc-nightly"] is NIGHTLY and ROUTINES["none"] is None


def test_a_market_with_no_routine_keeps_the_whole_base_window():
    assert calm_hours(None) == TWAR_HOURS


@pytest.mark.parametrize("bad, match", [
    (dict(cut_utc=(23 * 60, 23 * 60)), "distinct"),
    (dict(cut_utc=(23 * 60, 24 * 60)), "minutes past midnight"),
    (dict(window_utc=(-1, 60)), "minutes past midnight"),
    (dict(max_minutes=0), "max_minutes"),
    (dict(max_minutes=121), "max_minutes"),
    (dict(cut_utc=(60, 59)), "most of the base window"),        # a 23h59m "slot"
    (dict(cut_utc=(0, 13 * 60)), "most of the base window"),
])
def test_a_routine_is_validated_at_construction(bad, match):
    base = dict(cut_utc=(23 * 60, 60), window_utc=(23 * 60, 180), max_minutes=60)
    with pytest.raises(ValueError, match=match):
        Routine(**{**base, **bad})


def test_the_cut_ends_are_the_last_clock_times_before_the_anchor():
    """Whichever side of midnight the anchor sits, the cut is the most recent
    23:00 and the most recent 01:00 - and their order says which case it is."""
    day = ANCHOR_TS - ANCHOR_TS % 86400                     # 00:00 UTC
    # 08:00: the hour sits whole inside the window (23:00 yesterday -> 01:00 today).
    assert routine_cut_times(day + 8 * HOUR, NIGHTLY) == (day - HOUR, day + HOUR)
    # 00:30: inside the hour; the 23:00 an hour ago is the later of the two.
    t_start, t_end = routine_cut_times(day + 30 * 60, NIGHTLY)
    assert (t_start, t_end) == (day - HOUR, day - 23 * HOUR) and t_start > t_end
    # 23:30: also inside the hour, from its front.
    t_start, t_end = routine_cut_times(day + 23 * HOUR + 30 * 60, NIGHTLY)
    assert (t_start, t_end) == (day + 23 * HOUR, day + HOUR) and t_start > t_end
    # Exactly on an edge counts as reached.
    assert routine_cut_times(day + HOUR, NIGHTLY) == (day - HOUR, day + HOUR)


def test_the_calm_spot_window_is_the_last_two_hours_outside_the_cut():
    """Its start, by where the anchor sits: the plain spot window once the
    cut is 2h behind; the hours since the cut plus the rest from before it in
    the 2h after; the 2h before the cut inside it."""
    day = ANCHOR_TS - ANCHOR_TS % 86400                     # 00:00 UTC
    assert calm_spot_start(day + 8 * HOUR, NIGHTLY) == day + 6 * HOUR
    assert calm_spot_start(day + 3 * HOUR, NIGHTLY) == day + HOUR          # meets the plain window
    assert calm_spot_start(day + HOUR + 16 * 60, NIGHTLY) == day - 3 * HOUR + 16 * 60   # 21:16
    assert calm_spot_start(day + 30 * 60, NIGHTLY) == day - 3 * HOUR                    # 21:00
    assert calm_spot_start(day + 23 * HOUR, NIGHTLY) == day + 21 * HOUR    # meets it at the start


@pytest.mark.parametrize("hh,mm", [(1, 16), (0, 30), (2, 59), (23, 0), (3, 0), (8, 0)])
def test_the_calm_spot_skips_the_routine_slot_whole(hh, mm):
    """A rate path with a different level on each side of the cut and a spike
    inside it. The calm spot is the average over the 2h of clock time outside
    the slot, and it never sees the spike."""
    day = ANCHOR_TS - ANCHOR_TS % 86400
    anchor = day + hh * HOUR + mm * 60
    if hh >= 23:
        anchor -= 86400
    t_start, t_end = routine_cut_times(anchor, NIGHTLY)
    if t_start > t_end:                                  # inside the slot: the last one began at t_start
        t_end = t_start + 2 * HOUR
    since, before = (anchor - t_end) / HOUR, (anchor - t_start) / HOUR   # hours back to the cut's ends
    after_rate, spike, before_rate = 0.04, 0.14, 0.05

    def path(h):
        if h < since:
            return after_rate
        return spike if h < before else before_rate

    sig = _reduce(_history(path, anchor_ts=anchor), anchor_ts=anchor)
    after_h = min(max(since, 0.0), SPOT_HOURS)
    expect = (after_rate * after_h + before_rate * (SPOT_HOURS - after_h)) / SPOT_HOURS
    assert sig.calm_spot_cc == pytest.approx(expect, rel=1e-6)
    if since >= SPOT_HOURS or anchor - t_start == 0:
        assert sig.calm_spot_cc == pytest.approx(sig.spot_cc, rel=1e-9)   # continuous at the edges
    else:
        assert sig.spot_cc > sig.calm_spot_cc                              # the spike is in the spot


def test_without_a_routine_the_calm_spot_is_the_spot():
    sig = rate_signals_from_history(_history(lambda h: 0.07 if h < 1 else 0.04, routine=None))
    assert sig.calm_spot_cc == sig.spot_cc


def test_the_spot_window_has_its_own_point():
    """2h is not on a 3h grid, so it is carried as an extra sample rather than
    by shrinking the whole grid to 1h."""
    assert SPOT_HOURS not in range(0, SPAN_HOURS + 1, STEP_HOURS)
    assert SPOT_HOURS in _grid_offsets_hours()


def test_the_walk_is_thirty_seven_calls_on_a_market_with_a_routine():
    """33 grid points plus the spot extra, plus the two ends of the routine cut
    and the start of the calm spot window.
    The cost of the read, stated, so a change to the geometry has to notice it."""
    calls, blocks = index_history_calls("0xdp", "0x" + "a" * 40, ANCHOR_BLOCK, BPH, ANCHOR_TS,
                                        routine=NIGHTLY)
    assert GRID_POINTS == 34
    assert len(calls) == len(blocks) == GRID_POINTS + CUT_POINTS == 37
    # A cut end can coincide with a grid point (9h back is one); the walk still
    # issues it - one call per reduction slot, never a lookup into the grid.
    assert len(set(blocks)) >= 35


def test_the_walk_is_thirty_four_calls_on_a_market_without_one():
    """No routine, no cut, no clock-aligned points: the grid alone. The two
    calls a market pays for its routine are not charged to one that has none."""
    calls, blocks = index_history_calls("0xdp", "0x" + "a" * 40, ANCHOR_BLOCK, BPH, ANCHOR_TS)
    assert len(calls) == len(blocks) == GRID_POINTS == 34
    with_routine = index_history_calls("0xdp", "0x" + "a" * 40, ANCHOR_BLOCK, BPH, ANCHOR_TS,
                                       routine=NIGHTLY)[1]
    assert with_routine[:GRID_POINTS] == blocks


def test_the_cut_points_are_placed_by_the_clock_not_the_grid():
    """The last three blocks are the cut's ends and the calm spot's start,
    hours-back x blocks_per_hour from the anchor's timestamp: at an 08:00
    anchor that is 9h and 7h back, neither of which is a grid point, and the
    plain spot window's 2h."""
    _, blocks = index_history_calls("0xdp", "0x" + "a" * 40, ANCHOR_BLOCK, BPH, ANCHOR_TS,
                                    routine=NIGHTLY)
    assert blocks[-3:] == [ANCHOR_BLOCK - 9 * BPH, ANCHOR_BLOCK - 7 * BPH, ANCHOR_BLOCK - 2 * BPH]
    # At 00:30 the last 23:00 is 1.5h back, the last 01:00 is 23.5h back, and
    # the calm spot starts at 21:00, 3.5h back.
    _, blocks = index_history_calls("0xdp", "0x" + "a" * 40, ANCHOR_BLOCK, BPH,
                                    ANCHOR_TS - 8 * HOUR + 30 * 60, routine=NIGHTLY)
    assert blocks[-3:] == [ANCHOR_BLOCK - round(1.5 * BPH), ANCHOR_BLOCK - round(23.5 * BPH),
                           ANCHOR_BLOCK - round(3.5 * BPH)]


def test_every_call_is_pinned_to_its_own_historical_block():
    calls, blocks = index_history_calls("0xdp", "0x" + "a" * 40, ANCHOR_BLOCK, BPH, ANCHOR_TS,
                                        routine=NIGHTLY)
    assert [c.block for c in calls] == blocks
    assert blocks[0] == ANCHOR_BLOCK
    assert min(blocks) == ANCHOR_BLOCK - SPAN_HOURS * BPH
    assert all(b <= ANCHOR_BLOCK for b in blocks)


def test_a_window_reaching_below_genesis_raises():
    with pytest.raises(ValueError, match="genesis"):
        index_history_calls("0xdp", "0x" + "a" * 40, 100, BPH, ANCHOR_TS)


def test_a_nonsense_block_rate_raises():
    with pytest.raises(ValueError, match="blocks_per_hour"):
        index_history_calls("0xdp", "0x" + "a" * 40, ANCHOR_BLOCK, 0, ANCHOR_TS)


def test_the_walk_refuses_to_place_the_cut_without_a_clock():
    with pytest.raises(ValueError, match="anchor_ts"):
        index_history_calls("0xdp", "0x" + "a" * 40, ANCHOR_BLOCK, BPH, None, routine=NIGHTLY)
    with pytest.raises(ValueError, match="anchor_ts"):
        rate_signals_from_history(_flat(0.04), routine=NIGHTLY)


def test_a_market_without_a_routine_needs_no_clock():
    """Nothing is placed by the clock, so nothing to refuse over."""
    calls, _ = index_history_calls("0xdp", "0x" + "a" * 40, ANCHOR_BLOCK, BPH, None)
    assert len(calls) == GRID_POINTS
    sig = rate_signals_from_history(_history(lambda h: 0.04, routine=None))
    assert sig.calm_cc == pytest.approx(0.04, rel=1e-9)


# ── the reduction, against analytic answers ───────────────────────────

def _reduce(samples, **kw):
    kw.setdefault("anchor_ts", ANCHOR_TS)
    kw.setdefault("routine", NIGHTLY)
    return rate_signals_from_history(samples, **kw)


def test_a_flat_rate_reduces_to_that_rate_on_every_window():
    sig = _reduce(_flat(0.0396))
    assert sig.spot_cc == pytest.approx(0.0396, rel=1e-9)
    assert sig.base_cc == pytest.approx(0.0396, rel=1e-9)
    assert sig.mean_cc == pytest.approx(0.0396, rel=1e-9)
    assert sig.quiet_cc == pytest.approx(0.0396, rel=1e-9)
    assert sig.calm_cc == pytest.approx(0.0396, rel=1e-9)
    assert sig.used_points == sig.total_points == MEAN_POINTS == 25


def test_the_mean_is_the_average_of_trailing_twars_not_a_single_long_twar():
    """The distinction that sets the span at 96h. On a ramp the two differ, and
    only the first is what `sigRev` is defined against.

    Rate ramps linearly from `lo` (96h ago) to `hi` (now). base(s) is the path
    average over [s-24h, s]; averaging that over the last 72h weights the recent
    end more than one flat 72h TWAR does.
    """
    lo, hi = 0.02, 0.06
    slope = (hi - lo) / SPAN_HOURS                     # per hour, older -> newer
    sig = _reduce(_history(lambda h: hi - slope * h))

    # base12h(s) on a linear path is the midpoint of its window.
    expected_mean = sum(
        hi - slope * (o + TWAR_HOURS / 2.0)
        for o in range(0, MEAN_HOURS + 1, STEP_HOURS)
    ) / len(range(0, MEAN_HOURS + 1, STEP_HOURS))
    assert sig.mean_cc == pytest.approx(expected_mean, rel=1e-6)

    # A single 72h TWAR is a different number — the thing we are NOT computing.
    single_72h_twar = hi - slope * (MEAN_HOURS / 2.0)
    assert abs(sig.mean_cc - single_72h_twar) > 1e-4


def test_a_recent_spike_moves_spot_far_more_than_the_mean():
    """The shape the whole model runs on: the 2h window sees a jump, the base
    window sees it diluted, the 72h mean barely moves."""
    calm, spike = 0.04, 0.14
    sig = _reduce(_history(lambda h: spike if h <= SPOT_HOURS else calm))
    assert sig.spot_cc == pytest.approx(spike, rel=1e-6)
    assert calm < sig.base_cc < spike            # diluted over the base window
    assert sig.mean_cc == pytest.approx(calm, abs=0.005)
    assert sig.spot_cc - sig.mean_cc > 0.09      # what the ratchet keys on


def test_a_sustained_elevation_carries_the_mean_up_with_it():
    """The regime the ratchet must stay inert in: the rate has been high for
    days, so spot, base and mean all agree and no gap exists to defend."""
    sig = _reduce(_flat(0.067))
    assert sig.spot_cc == pytest.approx(sig.mean_cc, rel=1e-9)
    assert sig.base_cc == pytest.approx(sig.mean_cc, rel=1e-9)
    assert sig.quiet_cc == pytest.approx(sig.mean_cc, rel=1e-9)
    assert sig.calm_cc == pytest.approx(sig.mean_cc, rel=1e-9)


# ── the two reference levels, against the routine they exist for ─────
# The anchor is 08:00 UTC, so "h hours ago" is 08:00 - h on the clock: the cut
# (23:00 -> 01:00) is h in (7, 9], and a spike at 23:18-23:48 is h in [8.2, 8.7).

def _nightly_routine(calm=0.0432, spike=0.144, spike_h=0.5, first_at=8.2):
    """The Aave mainnet USDC routine: ~30 minutes at ~14% once a night inside
    the cut, the rate otherwise flat. `first_at` is how many hours ago the most
    recent spike ENDED."""
    starts = [first_at + 24 * k for k in range(5)]
    return lambda h: spike if any(s <= h < s + spike_h for s in starts) else calm


def test_the_calm_level_drops_the_nightly_spike_the_base_contains():
    """The whole reason for the reference: the strike (base) must contain the
    spike - settlement does - while the level the market shows at every other
    hour does not. `spot2h - calm` must read zero on a quiet hour."""
    calm, spike, spike_h = 0.0432, 0.144, 0.5
    sig = _reduce(_history(_nightly_routine(calm, spike, spike_h)))
    share = (spike - calm) * spike_h / TWAR_HOURS           # ~21bp on a 24h window
    assert sig.base_cc == pytest.approx(calm + share, rel=1e-3)
    assert sig.mean_cc == pytest.approx(calm + share, rel=1e-2)   # every 24h window holds one
    assert sig.calm_cc == pytest.approx(calm, rel=1e-9)           # the cut removes it whole
    assert sig.quiet_cc == pytest.approx(calm, rel=1e-9)          # the median never sees it
    assert sig.spot_cc == pytest.approx(calm, rel=1e-9)
    assert sig.spot_cc - sig.calm_cc == pytest.approx(0.0, abs=1e-12)
    assert sig.spot_cc - sig.base_cc == pytest.approx(-share, rel=1e-3)


@pytest.mark.parametrize("first_at", [8.5, 8.2, 7.1])     # 23:00-23:30, 23:18-23:48, 00:24-00:54
def test_a_spike_anywhere_in_the_cut_is_removed_whole(first_at):
    """The routine has drifted across the months (23:20 -> 23:50 starts, 20-50
    minute lengths); wherever it lands inside the two hours, the calm level
    never sees it."""
    sig = _reduce(_history(_nightly_routine(first_at=first_at)))
    assert sig.calm_cc == pytest.approx(0.0432, rel=1e-9)


def test_a_spike_outside_the_cut_is_not_the_routine_and_stays_in():
    """The cut is by the clock, on purpose: a spike at 17:00 is not the
    scheduled withdrawal, so the calm level carries it like the base does and
    the guards see it as the excursion it is."""
    sig = _reduce(_history(_nightly_routine(first_at=15.0)))   # 16:30-17:00 UTC
    assert sig.calm_cc > 0.0432 + 1e-4
    assert sig.calm_cc == pytest.approx(sig.base_cc * TWAR_HOURS / CALM_HOURS
                                        - 0.0432 * 2 / CALM_HOURS, rel=1e-6)


def test_an_anchor_inside_the_routine_hour_still_cuts_it_whole():
    """At 00:30 UTC the spike is live in the spot window and the cut is split
    across both ends of the base window; the calm level is still spike-free."""
    anchor = ANCHOR_TS - 8 * HOUR + 30 * 60                 # 00:30 UTC
    path = _nightly_routine(first_at=0.67)                   # 23:18-23:48, live 42 min ago
    sig = _reduce(_history(path, anchor_ts=anchor), anchor_ts=anchor)
    assert sig.calm_cc == pytest.approx(0.0432, rel=1e-9)
    assert sig.spot_cc > 0.06                                # the spike is in the spot window
    assert sig.base_cc > sig.calm_cc


def test_without_a_routine_the_calm_level_is_the_base_window_spike_and_all():
    """A market with no scheduled flow has nothing to cut: a spike in the
    23:00 hour is an excursion like any other, the calm level carries it
    exactly as the strike does, and the guards see it. Same path, two
    markets: only the one with the routine reads it as expected."""
    path = _nightly_routine()
    usdc = _reduce(_history(path))
    plain = _reduce(_history(path, routine=None), routine=None)
    for name in ("spot_cc", "base_cc", "mean_cc", "quiet_cc"):
        assert getattr(plain, name) == pytest.approx(getattr(usdc, name), rel=1e-9), name
    assert plain.calm_cc == plain.base_cc
    assert usdc.calm_cc < usdc.base_cc
    assert plain.spot_cc - plain.calm_cc == pytest.approx(plain.spot_cc - plain.base_cc)
    assert len(plain.samples) == GRID_POINTS


def test_a_genuine_level_shift_moves_both_references_with_it():
    """A level the rate actually holds is not an excursion. Spot, base, quiet
    and calm must agree on it, or the momentum term would charge a lag that
    isn't there."""
    sig = _reduce(_history(lambda h: 0.067))
    assert sig.calm_cc == pytest.approx(sig.spot_cc, rel=1e-9)
    assert sig.quiet_cc == pytest.approx(sig.spot_cc, rel=1e-9)


def test_the_quiet_median_is_three_days_and_a_fifteen_hour_pin_does_not_move_it():
    """The median's job is the way DOWN: after an excursion it still sits at the
    level of the last three days while the strike and the calm level have come
    down with the rate. Its window is fixed at 72h because a 24h median is
    moved by a 15h pin (the calibration found it unsafe); the calm level, being
    the strike's own window, moves with such a pin — that is its job."""
    assert QUIET_HOURS == 72
    calm, pinned, pin_h = 0.04, 0.10, 15.0
    sig = _reduce(_history(lambda h: pinned if h < pin_h else calm))
    assert sig.quiet_cc == pytest.approx(calm, rel=1e-9)
    assert calm < sig.calm_cc < pinned and calm < sig.base_cc < pinned


def test_a_move_the_base_has_partly_absorbed_reads_as_only_the_remaining_lag():
    """The 2026-09-22 case: the rate stepped from 4.4% to 5.2% nine hours ago
    on genuine borrow demand. The strike (24h) has absorbed 9/24 of it and the
    calm level 9/22 (the cut took two of the old hours), so `spot - calm` is
    the lag the strike has not yet caught up with, to within a tenth - not the
    whole move, which is what a 72h median (still at 4.4%) read here."""
    old, new, since_h = 0.044, 0.052, 9.0
    sig = _reduce(_history(lambda h: new if h < since_h else old))
    assert sig.spot_cc == pytest.approx(new, rel=1e-9)
    assert sig.base_cc == pytest.approx((since_h * new + (24 - since_h) * old) / 24, rel=1e-6)
    lag = sig.spot_cc - sig.base_cc
    assert sig.spot_cc - sig.calm_cc == pytest.approx(lag * TWAR_HOURS / CALM_HOURS, rel=1e-6)
    assert sig.spot_cc - sig.calm_cc == pytest.approx(lag, rel=0.1)
    assert sig.spot_cc - sig.calm_cc < 0.75 * (new - old)      # the median read all of it


def test_the_borrow_and_supply_indices_are_read_from_different_slots():
    offsets = list(_grid_offsets_hours()) + _cut_offsets(ANCHOR_TS)
    samples = tuple(
        (ANCHOR_BLOCK - round(h * BPH),
         int(RAY * math.exp(-0.01 * h * HOUR / SECONDS_IN_YEAR)),   # liquidity
         int(RAY * math.exp(-0.05 * h * HOUR / SECONDS_IN_YEAR)),   # variable borrow
         int(ANCHOR_TS - h * HOUR))
        for h in offsets
    )
    assert _reduce(samples, side="borrow").base_cc == pytest.approx(0.05, rel=1e-6)
    assert _reduce(samples, side="supply").base_cc == pytest.approx(0.01, rel=1e-6)


def test_an_unknown_side_raises():
    with pytest.raises(ValueError, match="side"):
        _reduce(_flat(0.04), side="sideways")


# ── failing closed ────────────────────────────────────────────────────

def test_a_frozen_reserve_raises_rather_than_returning_a_default():
    """No accrual anywhere: `lastUpdateTimestamp` identical across the window.
    There is no rate to measure, and substituting one would silently set both
    the quote and the spike guard's anchor."""
    with pytest.raises(ValueError, match="spot or base window"):
        _reduce(_history(lambda h: 0.04, drift=False))


def test_a_non_increasing_index_raises():
    samples = list(_flat(0.04))
    samples[0] = (samples[0][0], samples[1][1] - 1, samples[1][2] - 1, samples[0][3])
    with pytest.raises(ValueError, match="spot or base window"):
        _reduce(tuple(samples))


def test_too_few_usable_mean_points_raises():
    """A window that has partly survived biases the mean toward whichever part
    did — which moves the reversion signal and the guard's anchor together."""
    samples = list(_flat(0.04))
    for i in range(len(samples) // 2):                  # freeze the older half
        b, liq, var, _ = samples[-(i + 1)]
        samples[-(i + 1)] = (b, liq, var, ANCHOR_TS)
    with pytest.raises(ValueError, match="usable points"):
        _reduce(tuple(samples))


def test_a_few_stale_points_are_tolerated_with_a_warning(caplog):
    """One stale grid block must not fail a tick — only a materially short
    window does."""
    samples = list(_flat(0.04))
    # Oldest grid point (96h) is the lagged term of exactly one mean point, the
    # one at 72h. Pushing its timestamp forward past that point's makes the pair
    # unmeasurable, dropping 1 of 25 — inside the tolerance. (It is the last
    # GRID sample; the routine's three points follow it.)
    b, liq, var, _ = samples[GRID_POINTS - 1]
    samples[GRID_POINTS - 1] = (b, liq, var, ANCHOR_TS)
    with caplog.at_level("WARNING"):
        sig = _reduce(tuple(samples))
    assert sig.used_points < sig.total_points
    assert sig.mean_cc == pytest.approx(0.04, rel=1e-3)


def test_a_cut_point_that_cannot_measure_a_rate_raises():
    """The calm level has its own guard: if a cut point's sample is frozen (no
    reserve update, so no elapsed time against its neighbour) the kept hours
    cannot be measured, and that is the momentum reference."""
    samples = list(_flat(0.04))
    b, liq, var, _ = samples[-2]                              # the 01:00 point
    samples[-2] = (b, liq, var, ANCHOR_TS)                    # no time elapsed to the anchor
    with pytest.raises(ValueError, match="calm reference"):
        _reduce(tuple(samples))


def test_a_cut_point_on_the_anchors_block_contributes_nothing_and_is_fine():
    """Just after 01:00 the near end of the cut can land on the anchor's own
    block: zero time, zero growth, and the other kept piece carries the level."""
    anchor = ANCHOR_TS - 7 * HOUR + 60                        # 01:01 UTC
    samples = list(_history(lambda h: 0.05, anchor_ts=anchor))
    samples[-2] = samples[0]                                  # 01:00 point == anchor sample
    sig = _reduce(tuple(samples), anchor_ts=anchor)
    assert sig.calm_cc == pytest.approx(0.05, rel=1e-9)


def test_a_sample_count_mismatch_raises():
    """The walk and the reduction share one grid definition; if they ever stop
    agreeing, every offset lookup after the gap is silently wrong."""
    with pytest.raises(ValueError, match="grid needs"):
        _reduce(_flat(0.04)[:-1])
    # The count is the routine's too: a walk that fetched the cut points for a
    # market that has none, or the reverse, is the same disagreement.
    with pytest.raises(ValueError, match="grid needs 34"):
        _reduce(_flat(0.04), routine=None)
    with pytest.raises(ValueError, match="grid needs 37"):
        _reduce(_history(lambda h: 0.04, routine=None))


# ── decode ────────────────────────────────────────────────────────────

def test_decode_preserves_block_order_and_reads_the_right_fields():
    from eth_abi import encode as abi_encode
    from data.aave_live import (
        _DP_RESERVE_DATA_TYPES,
        _LAST_UPDATE_TS_IDX,
        _LIQUIDITY_INDEX_IDX,
        _VARIABLE_BORROW_INDEX_IDX,
    )

    blocks = [ANCHOR_BLOCK, ANCHOR_BLOCK - BPH]
    responses = []
    for n, b in enumerate(blocks):
        vals = [0] * len(_DP_RESERVE_DATA_TYPES)
        vals[_LIQUIDITY_INDEX_IDX] = RAY + n
        vals[_VARIABLE_BORROW_INDEX_IDX] = 2 * RAY + n
        vals[_LAST_UPDATE_TS_IDX] = ANCHOR_TS - n
        responses.append(abi_encode(_DP_RESERVE_DATA_TYPES, vals))

    assert decode_index_history(responses, blocks) == (
        (blocks[0], RAY, 2 * RAY, ANCHOR_TS),
        (blocks[1], RAY + 1, 2 * RAY + 1, ANCHOR_TS - 1),
    )


def test_the_walk_and_reduction_compose_through_an_executor():
    """End to end against a stub executor: the call order the walk emits is the
    order the reduction expects."""
    from eth_abi import encode as abi_encode
    from data.aave_live import _DP_RESERVE_DATA_TYPES
    from data.index_history import read_rate_signals

    by_block = {s[0]: s for s in _flat(0.0396)}

    def run(calls):
        out = []
        for c in calls:
            _b, liq, var, ts = by_block[c.block]
            vals = [0] * len(_DP_RESERVE_DATA_TYPES)
            vals[9], vals[10], vals[11] = liq, var, ts
            out.append(abi_encode(_DP_RESERVE_DATA_TYPES, vals))
        return out

    sig = read_rate_signals(run, "0xdp", "0x" + "a" * 40, ANCHOR_BLOCK, BPH, anchor_ts=ANCHOR_TS,
                            routine=NIGHTLY)
    assert isinstance(sig, RateSignals)
    assert sig.base_cc == pytest.approx(0.0396, rel=1e-9)
    assert sig.calm_cc == pytest.approx(0.0396, rel=1e-9)
    assert len(sig.samples) == GRID_POINTS + CUT_POINTS
    # And the same executor serves a market with no routine: 34 calls, no cut.
    plain = read_rate_signals(run, "0xdp", "0x" + "a" * 40, ANCHOR_BLOCK, BPH, anchor_ts=ANCHOR_TS)
    assert plain.calm_cc == pytest.approx(0.0396, rel=1e-9)
    assert len(plain.samples) == GRID_POINTS
