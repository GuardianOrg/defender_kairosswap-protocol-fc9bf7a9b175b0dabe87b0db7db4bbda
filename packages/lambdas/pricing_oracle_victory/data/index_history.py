"""Long-window cumulative-index walk — the inputs the signal engine prices on.

`models.signal_premium` needs six realized rates over six different windows:

    spot2h   — TWAR over the last 2h
    base     — TWAR over the last TWAR_HOURS (the window the base-rate oracle
               publishes — the rate the swap is struck at)
    mean72h  — the mean of `base` over the last 72h
    quiet    — the MEDIAN of the 3h TWARs over the last QUIET_HOURS (72h): the
               level the rate has typically sat at over three days
    calm     — the last TWAR_HOURS with the market's scheduled routine cut out
               by the clock (`Routine.cut_utc`; on Aave mainnet USDC 23:00 →
               01:00 UTC): the level the rate has held over the day, minus a
               scheduled spike. A market with no routine has `calm == base`.
    calm_spot — the TWAR over the last SPOT_HOURS of clock time OUTSIDE the
               routine's cut: where the rate is now, minus a scheduled spike.
               Equal to `spot2h` whenever the 2h window does not touch the cut
               (and always on a market with no routine); inside the routine's
               window it reaches back past the cut for the hours it skips.

All six are `ln(index ratio) * YEAR / elapsed` over the same cumulative index
the base-rate oracle is a view over, so they are one measurement read at five
scales rather than five estimates that could disagree.

THE ROUTINE IS A PROPERTY OF THE MARKET, not of the engine. A `Routine` says
when the scheduled flow happens (the hour cut out of the calm level), how long
the guards should treat a spike as expected (`models.signal_premium`'s window)
and how big an expected spike is (its allowance). Each signal model declares
its own in `models.registry`, or none: Aave mainnet USDT has no nightly
withdrawal, so its calm level is the plain base window and its guards fire on
every spike at every hour. The calibrator builds the panel's signals with the
same object, so a market is scored with the routine it is priced with.

WHY TWO REFERENCE LEVELS. The momentum signal asks whether spot has moved away
from the strike. Aave mainnet USDC carries a scheduled flow — a supplier
withdraws ~8% of the reserve for 20–50 minutes around midnight UTC every night,
pinning utilization at 100% — so the strike, which must contain that spike
(settlement does), sits ~20bp above the rate the market shows at every other
hour. Differenced against the strike, spot reads as "lagging" 22 hours a day,
and the bid carries a permanent charge for an edge the floating buyer does not
have (their settlement contains the same spike). Both `quiet` and `calm` are
spike-free, so `spot2h − reference` is zero on a quiet hour under the routine.
They differ on a genuine move, and the engine takes the HIGHER of the two:

  - On the way UP the calm level rises with the strike, hour for hour, so
    `spot2h − calm` is only the part of the move the strike has not yet
    absorbed — the buyer's actual edge. A median needs a day and a half at the
    new level before it moves, and priced a real 9-hour move (2026-09-22,
    utilization crossed the kink on borrow demand) as if the strike had not
    moved at all: three times the buyer's edge on BUY_FIXED.
  - On the way DOWN — after a large excursion — the decline persists for days
    (April 2026: 12% falling to 6% over a week), and a floating buyer keeps
    winning through it. The strike, and so the calm level, have already come
    down with the rate; only the 72h median still sits above it and charges the
    decline that is still in progress. The calibration panel is unambiguous:
    referenced to the calm level alone, chase-down harvests +33% ROC per trade
    in that span; referenced to the higher of the two, −3%.

That asymmetry is the curve's: above the kink the rate spikes fast and reverts,
so an up-move is bounded and the lag is the edge; a fall from an excursion is
slow and self-continuing, so the level three days back is the edge.

WHY THIS IS A SEPARATE MODULE. `aave_live.u_incept_calls` already walks hourly
over 12h and returns the indices for free. It is deliberately not extended:
that walk prices the production 30/60/90/180/365 markets, and lengthening it
would multiply their per-tick RPC cost for a read they never consume. This file
is reached only by a market that selects the signal engine.

WHY 96 HOURS. `mean72h` averages a TRAILING 24h window over 72h, so the oldest
point it needs is 72 + 24 hours back. Sampling on a 3h grid puts 24h at exactly
eight steps, so every `base(s_i)` term lands on the grid with no interpolation:
33 points cover the span, plus one extra at 2h for the spot window — 34 calls —
plus, on a market with a routine, two clock-aligned points at the ends of the
routine cut for `calm` and one at the start of the calm spot window — 37. The alternative, an hourly grid, is 97 points for
a sub-bp accuracy gain on a smooth log-index.

THE WINDOW MUST MATCH THE STRIKE. `TWAR_HOURS` is the base-rate oracle's
`twarWindowSec` for the market this engine serves, and the calm reference is
only correct against a strike that contains the routine exactly once. Against a
12h strike — which holds the nightly spike at double weight for half the day and
not at all for the other half — the floating buyer's post-spike edge is real,
and removing the momentum charge hands it to them (+21% mean ROC per trade on
the calibration panel). `tests/test_contract_compat.py` pins this constant to
the deployed ring's window; do not move one without the other.

FAILS CLOSED. Unlike the base-rate oracle read — a sub-bp composition refinement
the adapter is allowed to lose — these are the quote itself AND the spike guard's
anchor. A missing `mean72h` does not degrade the premium to something slightly
less exact; it removes the ratchet's reference level, which is what stops the bid
being sold cheap into a manufactured spike. So a short or unreadable window
raises rather than substituting a default.
"""

from __future__ import annotations

import logging
import math
from dataclasses import dataclass
from functools import partial
from typing import Callable, Optional, Sequence

from eth_abi import decode as abi_decode
from web3 import Web3

from data.aave_live import (
    SECONDS_IN_YEAR,
    _DP_RESERVE_DATA_TYPES,
    _LAST_UPDATE_TS_IDX,
    _LIQUIDITY_INDEX_IDX,
    _SEL_GET_RESERVE_DATA,
    _VARIABLE_BORROW_INDEX_IDX,
    _calldata,
)
from data.quorum import QuorumCall, execute_calls

logger = logging.getLogger(__name__)

Executor = Callable[[Sequence[QuorumCall]], Sequence[bytes]]

# Window geometry. TWAR_HOURS must divide STEP_HOURS evenly into the grid so the
# lagged term of every base(s_i) is itself a sampled point.
STEP_HOURS = 3
TWAR_HOURS = 24          # == the served market's base-rate ring `twarWindowSec`
MEAN_HOURS = 72
SPAN_HOURS = MEAN_HOURS + TWAR_HOURS
SPOT_HOURS = 2

# The quiet median's window, in hours: a multiple of STEP_HOURS and at most
# MEAN_HOURS, so its 3h windows all lie on the grid. Fixed at three days — the
# calibration found one day unsafe (a 15h pin moves it) — not a parameter.
QUIET_HOURS = 72

_MINUTES_IN_DAY = 24 * 60


@dataclass(frozen=True)
class Routine:
    """A scheduled flow a market carries at the same clock time every day.

    Times are minutes past midnight UTC as (start, end); a window wraps
    midnight when start > end. `cut_utc` is the slot cut out of the calm
    reference — it needs to hold only the spike itself, because the calm level
    averages the index. `window_utc` is the wider slot inside which the guards
    in `models.signal_premium` see a routine-sized spike as expected; it also
    covers the hours the spike lingers in the 2h spot average. `max_minutes`
    is how long a spike the guards allow for: the allowance is the lift a pin
    of that length at the curve's top rate puts on the 2h spot.
    """

    cut_utc: tuple[int, int]
    window_utc: tuple[int, int]
    max_minutes: int

    def __post_init__(self):
        for name in ("cut_utc", "window_utc"):
            v = tuple(int(x) for x in getattr(self, name))
            if len(v) != 2 or not all(0 <= m < _MINUTES_IN_DAY for m in v) or v[0] == v[1]:
                raise ValueError(f"routine {name}={getattr(self, name)!r}: expected two distinct "
                                 f"minutes past midnight UTC in [0, {_MINUTES_IN_DAY})")
            object.__setattr__(self, name, v)
        if not (0 < int(self.max_minutes) <= SPOT_HOURS * 60):
            raise ValueError(f"routine max_minutes={self.max_minutes!r}: expected 1..{SPOT_HOURS * 60} "
                             "(the allowance is measured on the 2h spot)")
        object.__setattr__(self, "max_minutes", int(self.max_minutes))
        if self.cut_hours > TWAR_HOURS / 2:
            raise ValueError(
                f"routine cut of {self.cut_hours:g}h: a slot cut out of a {TWAR_HOURS}h "
                "window must leave most of the base window in the calm level"
            )

    @property
    def cut_hours(self) -> float:
        start, end = self.cut_utc
        return ((end - start) % _MINUTES_IN_DAY) / 60.0


def calm_hours(routine: Routine | None) -> float:
    """What is left of the base window once the routine's slot is cut out —
    the whole window when the market has no routine."""
    return TWAR_HOURS - (routine.cut_hours if routine is not None else 0.0)


# Aave mainnet USDC's nightly withdrawal. It has started anywhere from 23:20 to
# 23:50 UTC across months and lasted up to ~50 min, so the 23:00 → 01:00 cut
# holds it with margin either side; the guards' window runs to 03:00 because
# the 2h spot average carries the spike for two hours after it ends; 60 min of
# allowance leaves margin over the longest spike seen.
AAVE_MAINNET_USDC_NIGHTLY = Routine(
    cut_utc=(23 * 60, 1 * 60), window_utc=(23 * 60, 3 * 60), max_minutes=60,
)

# The routines known by name — what a signal model in `models.registry` declares
# and what `models.calibrate_signal --routine` accepts. "none" is a market with
# no scheduled flow.
ROUTINES: dict[str, Routine | None] = {
    "aave-mainnet-usdc-nightly": AAVE_MAINNET_USDC_NIGHTLY,
    "none": None,
}

# Fraction of the mean window's points that must yield a usable rate. Aave USDC
# updates its reserve on essentially every block, so a gap means the read is
# wrong rather than the market being quiet — but one stale grid point should not
# fail a tick either.
MIN_USABLE_FRACTION = 0.8


@dataclass(frozen=True)
class RateSignals:
    """The six realized rates, plus what they were computed from."""

    spot_cc: float
    base_cc: float
    mean_cc: float
    quiet_cc: float
    calm_cc: float
    calm_spot_cc: float
    samples: tuple[tuple[int, int, int, int], ...]   # (block, liq, var, lastUpdateTs)
    used_points: int
    total_points: int


def routine_cut_times(anchor_ts: int, routine: Routine) -> tuple[int, int]:
    """(last cut start, last cut end) at or before `anchor_ts`, unix seconds —
    for the USDC routine the last 23:00 UTC and the last 01:00 UTC.

    Whichever is later marks which side of midnight the anchor sits on:
    start later → the anchor is inside the routine's slot, and the slot's two
    halves sit at both ends of the base window; end later → the slot sits
    whole inside the window. Either way exactly `routine.cut_hours` are cut."""
    day = int(anchor_ts) - int(anchor_ts) % 86400
    start, end = routine.cut_utc
    t_start, t_end = day + start * 60, day + end * 60
    if t_start > anchor_ts:
        t_start -= 86400
    if t_end > anchor_ts:
        t_end -= 86400
    return t_start, t_end


def calm_spot_start(anchor_ts: int, routine: Routine) -> int:
    """Start of the calm spot window, unix seconds: the point at which the
    last `SPOT_HOURS` of clock time outside the routine's cut begin.

    Three cases, by where the anchor sits (`routine_cut_times`):
      - the 2h window ends at least 2h after the cut: the plain spot window,
        `anchor - 2h`, and the calm spot IS the spot;
      - the anchor is less than 2h past the cut's end: the hours since the cut
        plus the rest from just before it, `cut_start - (2h - since_cut)`;
      - the anchor is inside the cut: the 2h before it, `cut_start - 2h`.
    The first case meets the second at the cut's end + 2h and the third at the
    cut's start, so the calm spot is continuous in time."""
    t_start, t_end = routine_cut_times(anchor_ts, routine)
    spot_s = SPOT_HOURS * 3600
    if t_end > t_start:
        since_cut = int(anchor_ts) - t_end
        return int(anchor_ts) - spot_s if since_cut >= spot_s else t_start - (spot_s - since_cut)
    return t_start - spot_s


def routine_sample_times(anchor_ts: int, routine: Routine) -> list[int]:
    """The clock-placed points a market with a routine adds to the grid, in
    the order the walk requests them: cut start, cut end, calm spot start."""
    return [*routine_cut_times(anchor_ts, routine), calm_spot_start(anchor_ts, routine)]


def _grid_offsets_hours() -> list[int]:
    """Hour offsets back from the anchor, ascending. The 3h grid plus the extra
    point the 2h spot window needs."""
    grid = list(range(0, SPAN_HOURS + 1, STEP_HOURS))
    return sorted(set(grid) | {SPOT_HOURS})


def index_history_calls(
    data_provider_address: str,
    asset: str,
    anchor_block: int,
    blocks_per_hour: int,
    anchor_ts: int | None,
    routine: Routine | None = None,
) -> tuple[list[QuorumCall], list[int]]:
    """One `getReserveData` per grid point, each pinned to its own block, then —
    on a market with a routine — the two clock-aligned points at the ends of
    the routine cut and the start of the calm spot window. A market without
    one issues the grid alone.

    Only the DataProvider call — the utilization walk's second call
    (`getVirtualUnderlyingBalance`) exists to build a utilization, and nothing
    here consumes one. Returns (calls, blocks) with one call per block, in order.

    `anchor_ts` is the anchor block's timestamp: the cut's ends are clock times,
    and the walk places them by hours-back × blocks_per_hour like every other
    point. That estimate can miss by a few minutes; the cut's margins absorb it,
    and the rate math uses each sample's own `lastUpdateTimestamp`, so the
    average is exact over whatever interval was actually cut.
    """
    if blocks_per_hour <= 0:
        raise ValueError(f"blocks_per_hour must be positive, got {blocks_per_hour}")
    if routine is not None and (anchor_ts is None or int(anchor_ts) <= 0):
        raise ValueError(
            f"anchor_ts={anchor_ts!r}: the calm reference cuts the routine's slot by "
            "the clock, so the walk needs the anchor block's timestamp"
        )
    data = _calldata(_SEL_GET_RESERVE_DATA, ["address"], [Web3.to_checksum_address(asset)])

    hours_back = list(_grid_offsets_hours())
    if routine is not None:
        hours_back += [(int(anchor_ts) - t) / 3600.0 for t in routine_sample_times(anchor_ts, routine)]
    blocks: list[int] = []
    for h in hours_back:
        block = anchor_block - round(h * blocks_per_hour)
        if block < 0:
            raise ValueError(
                f"index history window extends below genesis (anchor={anchor_block}, "
                f"{h}h back at {blocks_per_hour} blocks/h)"
            )
        blocks.append(int(block))

    calls = [
        QuorumCall(to=data_provider_address, data=data, block=b) for b in blocks
    ]
    return calls, blocks


def decode_index_history(
    responses: Sequence[bytes], blocks: Sequence[int]
) -> tuple[tuple[int, int, int, int], ...]:
    """`(block, liquidityIndex, variableBorrowIndex, lastUpdateTimestamp)` per
    sampled block, in the order requested."""
    out = []
    for i, block in enumerate(blocks):
        rd = abi_decode(_DP_RESERVE_DATA_TYPES, responses[i])
        out.append((
            int(block),
            int(rd[_LIQUIDITY_INDEX_IDX]),
            int(rd[_VARIABLE_BORROW_INDEX_IDX]),
            int(rd[_LAST_UPDATE_TS_IDX]),
        ))
    return tuple(out)


_TS = 3                                   # position of lastUpdateTimestamp


def _cc_between(old: tuple, new: tuple, idx: int) -> Optional[float]:
    """Realized CC rate between two samples, or None if the pair cannot measure
    one. Same formula and the same `lastUpdateTimestamp` time base as
    `aave_live.realized_cc_from_indices`."""
    dt = new[_TS] - old[_TS]
    if dt <= 0:
        return None
    i_old, i_new = old[idx], new[idx]
    if i_old <= 0 or i_new <= i_old:
        return None
    return math.log(i_new / i_old) * SECONDS_IN_YEAR / dt


def rate_signals_from_history(
    samples: Sequence[tuple[int, int, int, int]],
    side: str = "borrow",
    anchor_ts: int | None = None,
    routine: Routine | None = None,
) -> RateSignals:
    """Reduce the sampled index history to the six signal rates.

    ALL FOUR COME FROM THIS ONE RECONSTRUCTION, including `base`, even though
    the base-rate oracle publishes its own TWAR that the adapter already reads.
    That read stays useful as a cross-check, but it must not be the term
    differenced against `mean72h` here: the oracle's window boundaries do not
    align with this grid, so mixing the two sources puts a constant offset into
    `sigRev = base - mean72h`. A constant offset in a mean-reversion signal is
    a permanent tilt in the quote — a small one, and one that would never look
    like a bug.

    `samples` are the grid points in `_grid_offsets_hours()` order followed, on
    a market with a `routine`, by the two routine-cut points (cut start, then
    cut end) and the calm spot's start — exactly what `index_history_calls`
    requested. `anchor_ts` says
    which side of midnight the anchor sits on, which decides how the cut splits
    the base window. Without a routine the calm level IS the base window.
    """
    if side not in ("borrow", "supply"):
        raise ValueError(f"side must be 'borrow' or 'supply', got {side!r}")
    if routine is not None and anchor_ts is None:
        raise ValueError(
            "anchor_ts is required: the calm reference cuts the routine's slot by the "
            "clock, so the reduction must know when the anchor block was"
        )
    idx = 2 if side == "borrow" else 1

    by_offset = {}                       # hour offset -> sample
    offsets = _grid_offsets_hours()
    n_cut = 3 if routine is not None else 0
    if len(samples) != len(offsets) + n_cut:
        raise ValueError(
            f"index history has {len(samples)} samples but the grid needs "
            f"{len(offsets) + n_cut} — the walk and the reduction disagree"
        )
    for off, s in zip(offsets, samples):
        by_offset[off] = s

    def twar_ending_at(off: int) -> Optional[float]:
        """The TWAR_HOURS window ending `off` hours back from the anchor."""
        old = by_offset.get(off + TWAR_HOURS)
        new = by_offset.get(off)
        return None if old is None or new is None else _cc_between(old, new, idx)

    spot = _cc_between(by_offset[SPOT_HOURS], by_offset[0], idx)
    base = twar_ending_at(0)

    # The mean's own points: every grid step inside the trailing MEAN_HOURS.
    mean_offsets = [o for o in range(0, MEAN_HOURS + 1, STEP_HOURS)]
    per_point = [twar_ending_at(o) for o in mean_offsets]
    usable = [v for v in per_point if v is not None]

    # The quiet level: the median of the STEP_HOURS-long windows tiling the last
    # QUIET_HOURS. A 30-minute excursion lands in at most two of them, so the
    # median never sees it; a level the rate holds for days moves every window
    # and the median with them.
    quiet_offsets = [o for o in range(0, QUIET_HOURS, STEP_HOURS)]
    quiet_points = [
        _cc_between(by_offset[o + STEP_HOURS], by_offset[o], idx) for o in quiet_offsets
    ]
    quiet_usable = sorted(v for v in quiet_points if v is not None)

    # The calm level: the base window minus the routine's slot. Which pieces of
    # the window survive depends on where the anchor sits relative to the cut
    # (see `routine_cut_times`); their growth and duration are summed so the
    # result is the exact average over the hours kept. No routine, nothing
    # cut: the calm level is the base window itself.
    # The calm spot: the same cut applied to the spot window, which then reaches
    # back past the cut for the hours it skips (`calm_spot_start`).
    if routine is not None:
        cut_start, cut_end, spot_start = samples[-3], samples[-2], samples[-1]
        t_start, t_end = routine_cut_times(anchor_ts, routine)
        if t_end > t_start:                                # slot whole inside the window
            kept = [(by_offset[TWAR_HOURS], cut_start), (cut_end, by_offset[0])]
        else:                                              # anchor inside the slot
            kept = [(cut_end, cut_start)]
        calm = _cc_over(kept, idx, calm_hours(routine))
        if t_end <= t_start:                               # anchor inside the slot
            spot_kept = [(spot_start, cut_start)]
        elif int(anchor_ts) - t_end < SPOT_HOURS * 3600:   # less than 2h past the slot
            spot_kept = [(spot_start, cut_start), (cut_end, by_offset[0])]
        else:                                              # the spot window misses the slot
            spot_kept = [(spot_start, by_offset[0])]
        calm_spot = _cc_over(spot_kept, idx, SPOT_HOURS)
    else:
        calm = base
        calm_spot = spot

    if spot is None or base is None:
        raise ValueError(
            "index history cannot measure the spot or base window — the reserve "
            "did not accrue across it, or the indices did not increase. Refusing "
            "to price: these are the quote, not a refinement of it."
        )
    if len(usable) < math.ceil(MIN_USABLE_FRACTION * len(mean_offsets)):
        raise ValueError(
            f"index history yielded {len(usable)}/{len(mean_offsets)} usable points "
            f"for the {MEAN_HOURS}h mean (need "
            f"{math.ceil(MIN_USABLE_FRACTION * len(mean_offsets))}). A short window "
            "biases the mean toward whichever part of the history survived, which "
            "moves the reversion signal and the spike guard's anchor together."
        )
    if len(quiet_usable) < math.ceil(MIN_USABLE_FRACTION * len(quiet_offsets)):
        raise ValueError(
            f"index history yielded {len(quiet_usable)}/{len(quiet_offsets)} usable "
            f"points for the {QUIET_HOURS}h quiet median (need "
            f"{math.ceil(MIN_USABLE_FRACTION * len(quiet_offsets))}). A median over "
            "a partial window is the level of whichever part survived, which is one "
            "of the momentum signal's references."
        )
    if calm is None:
        raise ValueError(
            "index history cannot measure the calm reference — the reserve did not "
            "accrue across the hours kept once the routine's slot is cut, or the cut "
            "points did not land inside the base window. It is the momentum "
            "signal's reference, so refusing to price rather than substituting."
        )
    if calm_spot is None:
        raise ValueError(
            "index history cannot measure the calm spot — the reserve did not "
            "accrue across the 2h kept outside the routine's slot. It is what "
            "momentum reads inside the routine's window, so refusing to price "
            "rather than substituting."
        )
    if len(usable) < len(mean_offsets) or len(quiet_usable) < len(quiet_offsets):
        logger.warning(
            "index history: %d/%d mean points and %d/%d quiet points usable — some "
            "grid blocks carried no reserve update",
            len(usable), len(mean_offsets), len(quiet_usable), len(quiet_offsets),
        )

    return RateSignals(
        spot_cc=spot,
        base_cc=base,
        mean_cc=sum(usable) / len(usable),
        quiet_cc=_median(quiet_usable),
        calm_cc=calm,
        calm_spot_cc=calm_spot,
        samples=tuple(samples),
        used_points=len(usable),
        total_points=len(mean_offsets),
    )


def _cc_over(intervals: Sequence[tuple[tuple, tuple]], idx: int,
             kept_hours: float) -> Optional[float]:
    """Realized CC rate over a set of (old, new) sample pairs taken together:
    total log growth over total elapsed time. A pair with no elapsed time and no
    growth contributes nothing (a clock point landing on the anchor's block);
    any other unmeasurable pair, or too little of the `kept_hours` measured
    overall, is None."""
    growth, elapsed = 0.0, 0
    for old, new in intervals:
        dt = new[_TS] - old[_TS]
        i_old, i_new = old[idx], new[idx]
        if dt == 0 and i_old == i_new:
            continue
        if dt <= 0 or i_old <= 0 or i_new < i_old:
            return None
        growth += math.log(i_new / i_old)
        elapsed += dt
    if elapsed < MIN_USABLE_FRACTION * kept_hours * 3600 or growth <= 0.0:
        return None
    return growth * SECONDS_IN_YEAR / elapsed


def _median(sorted_values: Sequence[float]) -> float:
    n = len(sorted_values)
    mid = n // 2
    return sorted_values[mid] if n % 2 else 0.5 * (sorted_values[mid - 1] + sorted_values[mid])


def read_rate_signals(
    run: Executor,
    data_provider_address: str,
    asset: str,
    anchor_block: int,
    blocks_per_hour: int,
    side: str = "borrow",
    anchor_ts: int | None = None,
    routine: Routine | None = None,
) -> RateSignals:
    """Walk the index history through `run` and reduce it to the signal rates.

    `run` is the quorum executor in normal operation, so every point is
    cross-checked across providers at the tick's pinned anchor — the same standard
    as the IRM and utilization reads, because this feeds the same post.
    `anchor_ts` is the anchor block's timestamp (required on a market with a
    `routine`: it places the cut).
    """
    calls, blocks = index_history_calls(
        data_provider_address, asset, anchor_block, blocks_per_hour, anchor_ts,
        routine=routine,
    )
    return rate_signals_from_history(
        decode_index_history(run(calls), blocks), side=side, anchor_ts=anchor_ts,
        routine=routine,
    )


def fetch_rate_signals(
    w3,
    data_provider_address: str,
    asset: str,
    anchor_block: int,
    blocks_per_hour: int,
    side: str = "borrow",
    anchor_ts: int | None = None,
    routine: Routine | None = None,
) -> RateSignals:
    """Single-provider convenience over `read_rate_signals`, for RPC_QUORUM_MODE=off
    and ad-hoc scripts. Reads the anchor block's timestamp itself when not given."""
    if anchor_ts is None:
        anchor_ts = int(w3.eth.get_block(anchor_block)["timestamp"])
    return read_rate_signals(
        partial(execute_calls, w3), data_provider_address, asset,
        anchor_block, blocks_per_hour, side=side, anchor_ts=anchor_ts, routine=routine,
    )
