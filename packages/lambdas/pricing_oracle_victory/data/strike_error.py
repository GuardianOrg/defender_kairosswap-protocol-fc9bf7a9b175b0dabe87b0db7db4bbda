"""Strike error — how far the base-rate ring's strike sits from the true TWAR.

`models.signal_premium` prices against `base_cc`, the exact trailing TWAR
reconstructed by `data.index_history`. The swap is struck at the base-rate
oracle's number instead, and the two differ in one place: `IndexBaseRateV1`
reads the live source index at the window's head but INTERPOLATES the index at
its far boundary, geometrically, between two ring anchors that sit up to half
the window apart. Where the rate was flat across that bracket the interpolation
is exact; where a spike sits inside it (the nightly routine on Aave mainnet
USDC, ~23:50 UTC) it spreads the spike over the bracket, and for hours after the
boundary passes it the strike carries part of a spike the window no longer
holds. Measured on mainnet 2026-09-27: +19.3bp at 00:47 UTC, +11bp four hours on.

THE ERROR IS KNOWN IN ADVANCE. Both the strike and the true TWAR end on the same
live index at the head, which cancels:

    e(t) = (ln I_true(b) − ln I_interp(b)) · YEAR / W,     b = t − W

so `e` depends only on the boundary, which is history — the ring's anchors are
on-chain and the source's index at `b` is an archive read. A post stands until
the next one, so this module evaluates `e` over the stretch the post will be in
force for (`HORIZON_BEFORE_S` … `HORIZON_FINE_S` past the tick every
`SAMPLE_STEP_S`) and reports its range. Ticks fail closed, which leaves the last
post standing, so the range reaches on to `HORIZON_AFTER_S` (an hour, every
`COARSE_STEP_S`): a post outlived by up to about four failed ticks still carries
the peak the boundary crosses in that hour, and so errs high. The price is that
every post charges that peak up to an hour before it arrives. Each sample is read at a real block,
with that block's own timestamp, and the interpolation is evaluated at exactly
that timestamp — so a sample carries no window-alignment error, only the
coverage between samples (at the steepest part of a routine spike's crossing,
~1.7bp per 2-minute step).

The read path mirrors the contract. `find_bracket` is `_findBracket`;
`interp_ln_index` is `_realizedTwar`'s geometric interpolation. A future sample
whose boundary lies past the newest STORED observation is the one place the
contract's input is not yet knowable: at that strike time the ring interpolates
to the live index of that moment. With a ring spaced well under its window the
case never arises; on a ring spaced AT its window (the 12h Aave rings:
minSpacingSec = twarWindowSec) it arises for the last hour before every poke,
so refusing it would skip a healthy tick twice a day. Instead the unknown is
bounded: the source grows at a CC rate between 0 and the curve's top
(`max_rate_cc`), so the live index then lies in a known interval, and the
sample carries the error at both ends (`error_range_at`). Growth lowers the
error, so the bid's end (the maximum) is the zero-growth value — not an
overcharge — and the offer's end takes the curve's top; the unknown enters
diluted by (boundary − anchor)/(strike − anchor) · (strike − now)/W, a few bp
at most. Without `max_rate_cc` the read keeps the old rule and fails.

CROSS-CHECK. The same reconstruction, evaluated at the tick's own block, must
reproduce the ring's `realizedTwar()`. It will not if the ring has been
retargeted to a contract this module does not model, or if the ring's minimum
floor binds (the rate is then the floor, not the TWAR). Either way the error
computed here would be wrong in an unknown direction, so the read fails and the
tick is skipped rather than priced.

Every read goes through the executor `run` (the quorum reader in production),
each pinned to an explicit block. Block timestamps come from Multicall3's
`getCurrentBlockTimestamp()` — an eth_call like any other, so it is cross-checked
across providers the same way.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Callable, Sequence

from eth_abi import decode as abi_decode
from eth_abi import encode as abi_encode
from web3 import Web3

from data.aave_live import SECONDS_IN_YEAR
from data.multicall import MULTICALL3
from data.quorum import QuorumCall

WAD = 10**18

Executor = Callable[[Sequence[QuorumCall]], Sequence[bytes]]

# `IndexBaseRateV1.N` — the ring length, fixed at compile time.
RING_SLOTS = 8

# The stretch a post covers, relative to the tick: a little before (a tick that
# lands late), finely past the next 15-minute tick with margin, then coarsely to
# an hour so a post outlived by failed ticks is too high rather than too low.
# Coarse steps are safe for the range: the error drifts slowly except while the
# boundary crosses a spike, where it runs from its minimum at the spike's start
# to its maximum at its end, so a coarse sample just past either extreme reads
# it to within that slow drift.
SAMPLE_STEP_S = 120
HORIZON_BEFORE_S = 120
HORIZON_FINE_S = 22 * 60
COARSE_STEP_S = 600
HORIZON_AFTER_S = 60 * 60
SAMPLE_OFFSETS_S = (
    tuple(range(-HORIZON_BEFORE_S, HORIZON_FINE_S + 1, SAMPLE_STEP_S))
    + tuple(range(HORIZON_FINE_S + COARSE_STEP_S - HORIZON_FINE_S % COARSE_STEP_S,
                  HORIZON_AFTER_S + 1, COARSE_STEP_S))
)

# How far the reconstruction may sit from `realizedTwar()` before the read is
# refused. The contract debits a wei from each transcendental and truncates its
# ratio; that is orders of magnitude inside this.
CROSS_CHECK_TOLERANCE_CC = 0.00005        # 0.5bp


def _sel(sig: str) -> bytes:
    return bytes(Web3.keccak(text=sig)[:4])


_SEL_DOWNSTREAM = _sel("downstream()")
_SEL_BASE_RATE_RING = _sel("baseRateRing()")
_SEL_TWAR_WINDOW = _sel("twarWindowSec()")
_SEL_SOURCE = _sel("source()")
_SEL_HEAD = _sel("head()")
_SEL_COUNT = _sel("count()")
_SEL_OBSERVATIONS = _sel("observations(uint256)")
_SEL_REALIZED_TWAR = _sel("realizedTwar()")
_SEL_BLENDED_CC = _sel("blendedCcForTenor(uint256)")   # MorphoBaseRateV1: the blend, CC
# MorphoBaseRateV1 clamps its blend to rateAtTarget·[1/C, C] (Morpho's own IRM
# bound). Inside that range the ring's error passes through the blend weight;
# at a bound the strike is pinned and the ring's error does not reach it.
MORPHO_CURVE_STEEPNESS = 4.0
MORPHO_CLAMP_TOLERANCE_CC = 0.0001        # 1bp: the caller reproduces the contract's
                                          # projected rateAtTarget in floats; the
                                          # residual is expWad vs math.exp and the
                                          # contract's integer truncation
_SEL_CUMULATIVE_INDEX = _sel("getCumulativeIndex()")
_SEL_BLOCK_TIMESTAMP = _sel("getCurrentBlockTimestamp()")


class StrikeErrorUnavailable(RuntimeError):
    """The strike error could not be established this tick — refuse to price."""


@dataclass(frozen=True)
class Observation:
    timestamp: int
    ray_index: int


@dataclass(frozen=True)
class Ring:
    """An `IndexBaseRateV1` observation ring, as read at one block."""

    address: str
    window_s: int
    source: str
    head: int
    count: int
    observations: tuple[Observation, ...]


@dataclass(frozen=True)
class StrikeSample:
    block: int
    boundary_ts: int     # the sampled block's timestamp: the boundary b
    error_cc: float      # e(b + W): the range's maximum (exact when the right anchor is stored)
    span_s: int          # the bracket's anchor gap at b
    error_min_cc: float = math.nan   # the range's minimum; == error_cc unless the
                                     # right anchor is a live index not yet reached

    def __post_init__(self):
        if math.isnan(self.error_min_cc):
            object.__setattr__(self, "error_min_cc", self.error_cc)


@dataclass(frozen=True)
class StrikeError:
    """The strike error's range over the stretch a post covers.

    `max_cc` is charged to the bid, `min_cc` to the offer. `now_cc` is the
    sample nearest the tick itself, for the divergence alert. `span_s` is the
    widest bracket among the samples, which sets the physical bound on `e`.
    """

    max_cc: float
    min_cc: float
    now_cc: float
    span_s: int
    window_s: int
    ring: str
    ring_twar_cc: float
    oracle_twar_cc: float
    samples: tuple[StrikeSample, ...]
    # Morpho blend rings only: the blend sits at one of its clamp bounds, so the
    # ring's error does not reach the strike (the caller charges none of it).
    blend_clamped: bool = False


@dataclass(frozen=True)
class RingReading:
    """A base-rate ring's own reading at one block: what a market struck on
    this ring strikes at, before the wrapper's tenor conversion.

    `twar_cc` is `realizedTwar()`, CC per year — the index at the head over the
    ring's INTERPOLATED index at the far boundary, so after a spike inside the
    boundary's bracket it sits off the clean trailing rate by the interpolation
    gap (the module note). The utilization engine cancels that gap: its quote
    is centered on the clean rate, and the premium carries clean minus
    `twar_cc` as the `ring` shift (`adapters.aave.adapter._ring_shifts`), so
    ring plus premium lands on the center whatever the ring's lag at the post.
    """

    ring: str
    window_s: int
    twar_cc: float


# ── pure: the contract's bracket and interpolation ─────────────────────

def find_bracket(ring: Ring, target: int) -> tuple[Observation | None, Observation | None]:
    """`IndexBaseRateV1._findBracket`: the youngest observation at or before
    `target` (left) and the oldest strictly after it (right), scanning from the
    head toward older slots. Either may be None."""
    right = None
    for i in range(ring.count):
        obs = ring.observations[(ring.head + RING_SLOTS - i) % RING_SLOTS]
        if obs.timestamp <= target:
            return obs, right
        right = obs
    return None, right


def interp_ln_index(left: Observation, right_ts: int, right_ray: int, target: int) -> float:
    """ln of the ring's historical index at `target`: the geometric interpolation
    `lRay · exp((offset/span) · ln(rRay/lRay))`, taken in log space."""
    return _interp_ln(left, right_ts, math.log(right_ray), target)


def _interp_ln(left: Observation, right_ts: int, ln_right: float, target: int) -> float:
    span = right_ts - left.timestamp
    ln_l = math.log(left.ray_index)
    if span <= 0:
        return ln_l
    return ln_l + ((target - left.timestamp) / span) * (ln_right - ln_l)


def error_at(ring: Ring, boundary_ts: int, true_index: int) -> tuple[float, int]:
    """`e` for the strike whose window starts at `boundary_ts`, given the source's
    true index there. Needs a stored right anchor — see the module docstring."""
    left, right = find_bracket(ring, boundary_ts)
    if left is None:
        raise StrikeErrorUnavailable(
            f"ring {ring.address}: no anchor at or before {boundary_ts} — the ring "
            "does not reach back a full window"
        )
    if right is None:
        raise StrikeErrorUnavailable(
            f"ring {ring.address}: no stored anchor after {boundary_ts} — the strike "
            "there interpolates to a live index not yet known"
        )
    ln_interp = interp_ln_index(left, right.timestamp, right.ray_index, boundary_ts)
    e = (math.log(true_index) - ln_interp) * SECONDS_IN_YEAR / ring.window_s
    return e, right.timestamp - left.timestamp


def error_range_at(ring: Ring, boundary_ts: int, true_index: int, *,
                   live_ts: int, live_index: int,
                   max_rate_cc: float | None) -> tuple[float, float, int]:
    """`(e_min, e_max, span)` for the strike whose window starts at `boundary_ts`.

    With a stored right anchor this is `error_at` twice over. Without one the
    ring, at the strike time `t = boundary + W`, interpolates from the newest
    stored anchor to the live index AT `t`. For `t` at or before `live_ts` that
    is the index just read (the stretch between is minutes on a 12h span and is
    taken as flat). For a future `t` only its interval is known — the source
    compounds at a CC rate in `[0, max_rate_cc]` — so the error is evaluated at
    both ends. Growth raises the interpolated index and lowers `e`, hence
    `e_max` is the zero-growth value and `e_min` the curve-top one. Needs
    `max_rate_cc` for that case; None keeps `error_at`'s refusal.
    """
    left, right = find_bracket(ring, boundary_ts)
    if right is not None or max_rate_cc is None:
        e, span = error_at(ring, boundary_ts, true_index)
        return e, e, span
    if left is None:
        raise StrikeErrorUnavailable(
            f"ring {ring.address}: no anchor at or before {boundary_ts} — the ring "
            "does not reach back a full window"
        )
    if not (math.isfinite(max_rate_cc) and max_rate_cc >= 0.0):
        raise ValueError(f"max_rate_cc must be a finite non-negative rate, got {max_rate_cc!r}")
    strike_ts = boundary_ts + ring.window_s
    ln_live = math.log(live_index)
    growth = max_rate_cc * max(strike_ts - live_ts, 0) / SECONDS_IN_YEAR
    ln_true = math.log(true_index)
    scale = SECONDS_IN_YEAR / ring.window_s
    e_zero = (ln_true - _interp_ln(left, strike_ts, ln_live, boundary_ts)) * scale
    e_fast = (ln_true - _interp_ln(left, strike_ts, ln_live + growth, boundary_ts)) * scale
    return min(e_zero, e_fast), max(e_zero, e_fast), strike_ts - left.timestamp


def ring_twar_cc(ring: Ring, at_ts: int, live_index: int) -> float:
    """The ring's `_realizedTwar` at `at_ts`, rebuilt: live head over the
    interpolated boundary (the live index is the right anchor when no stored
    observation sits after the boundary)."""
    target = at_ts - ring.window_s
    left, right = find_bracket(ring, target)
    if left is None:
        raise StrikeErrorUnavailable(f"ring {ring.address}: no left anchor at {target}")
    right_ts, right_ray = ((right.timestamp, right.ray_index) if right is not None
                           else (at_ts, live_index))
    ln_hist = interp_ln_index(left, right_ts, right_ray, target)
    return (math.log(live_index) - ln_hist) * SECONDS_IN_YEAR / ring.window_s


# ── reads ──────────────────────────────────────────────────────────────

def _call(to: str, data: bytes, block: int) -> QuorumCall:
    return QuorumCall(to=Web3.to_checksum_address(to), data="0x" + data.hex(), block=block)


def _address(resp: bytes) -> str:
    (a,) = abi_decode(["address"], resp)
    return Web3.to_checksum_address(a)


def _uint(resp: bytes) -> int:
    (v,) = abi_decode(["uint256"], resp)
    return int(v)


def _timestamp_call(block: int) -> QuorumCall:
    return _call(MULTICALL3, _SEL_BLOCK_TIMESTAMP, block)


def _index_call(source: str, block: int) -> QuorumCall:
    return _call(source, _SEL_CUMULATIVE_INDEX, block)


def _decode_index(resp: bytes, where: str) -> int:
    idx, ok = abi_decode(["uint256", "bool"], resp)
    if not ok or idx <= 0:
        raise StrikeErrorUnavailable(f"source index invalid at {where}")
    return int(idx)


def read_ring(run: Executor, wrapper: str, block: int) -> Ring:
    """The ring behind a base-rate wrapper: `downstream()`, then its
    `baseRateRing()` — the ring returns itself, a raw view returns its ring —
    then the ring's window, source and observations."""
    (downstream,) = run([_call(wrapper, _SEL_DOWNSTREAM, block)])
    (ring_resp,) = run([_call(_address(downstream), _SEL_BASE_RATE_RING, block)])
    ring = _address(ring_resp)
    resp = run([
        _call(ring, _SEL_TWAR_WINDOW, block),
        _call(ring, _SEL_SOURCE, block),
        _call(ring, _SEL_HEAD, block),
        _call(ring, _SEL_COUNT, block),
        *(_call(ring, _SEL_OBSERVATIONS + abi_encode(["uint256"], [i]), block)
          for i in range(RING_SLOTS)),
    ])
    observations = []
    for r in resp[4:]:
        ts, ray = abi_decode(["uint64", "uint192"], r)
        observations.append(Observation(int(ts), int(ray)))
    return Ring(
        address=ring,
        window_s=_uint(resp[0]),
        source=_address(resp[1]),
        head=_uint(resp[2]),
        count=_uint(resp[3]),
        observations=tuple(observations),
    )


def read_ring_twar(run: Executor, wrapper: str, *, block: int) -> RingReading:
    """The ring behind `wrapper` and its `realizedTwar()` at `block`, as a
    `RingReading`. Raises `StrikeErrorUnavailable` when the ring reports its
    reading invalid (cold, or its minimum binding) — the caller must not price
    a shift off it. Four calls, no observations: this is the strike's own
    number, not a reconstruction of it."""
    (downstream,) = run([_call(wrapper, _SEL_DOWNSTREAM, block)])
    (ring_resp,) = run([_call(_address(downstream), _SEL_BASE_RATE_RING, block)])
    ring = _address(ring_resp)
    window_resp, twar_resp = run([
        _call(ring, _SEL_TWAR_WINDOW, block),
        _call(ring, _SEL_REALIZED_TWAR, block),
    ])
    window_s = _uint(window_resp)
    if window_s <= 0:
        raise StrikeErrorUnavailable(f"ring {ring}: twarWindowSec is 0")
    twar_wad, twar_ok = abi_decode(["int256", "bool"], twar_resp)
    if not twar_ok:
        raise StrikeErrorUnavailable(f"ring {ring}: realizedTwar() is invalid")
    twar_cc = int(twar_wad) / WAD
    if not math.isfinite(twar_cc):
        raise StrikeErrorUnavailable(f"ring {ring}: realizedTwar() is not finite")
    return RingReading(ring=ring, window_s=window_s, twar_cc=twar_cc)


def read_strike_error(run: Executor, wrapper: str, *, anchor_block: int,
                      blocks_per_hour: float,
                      max_rate_cc: float | None = None,
                      ring_kind: str = "index", tgt_cc: float | None = None) -> StrikeError:
    """The strike error's range over the stretch a post made at `anchor_block`
    stands for. Raises `StrikeErrorUnavailable` (or the executor's own error)
    whenever it cannot be established — the caller must not price without it.

    `max_rate_cc` is the curve's top CC rate: with it, a future sample whose
    right anchor is a live index not yet reached is bounded rather than refused
    (see the module note); without it such a sample fails the read.

    `ring_kind` names the contract behind the wrapper, which decides the
    cross-check of the rebuilt TWAR against the ring's own reading:
      "index"         IndexBaseRateV1 — `realizedTwar()`.
      "morpho_blend"  MorphoBaseRateV1 — the same ring (same bracket, same
                      geometric interpolation) but no public TWAR; its
                      `blendedCcForTenor(1)` is the blend at a one-second tenor,
                      where the blend weight is 1 − 4e-7, i.e. the TWAR itself,
                      clamped to rateAtTarget·[1/C, C]. Needs `tgt_cc` — the
                      anchor AS THE CONTRACT CLAMPS WITH, i.e. the stored
                      rateAtTarget projected to `anchor_block` over the market's
                      idle interval (`_targetCc()`), not the stored value — to
                      tell a clamp from a mismatch; at a clamp bound the read
                      succeeds with
                      `blend_clamped=True`, since the strike then does not move
                      with the ring at all."""
    if ring_kind not in ("index", "morpho_blend"):
        raise ValueError(f"ring_kind must be 'index' or 'morpho_blend', got {ring_kind!r}")
    if ring_kind == "morpho_blend" and not (tgt_cc is not None and math.isfinite(tgt_cc) and tgt_cc > 0.0):
        raise ValueError(f"a Morpho blend ring needs the anchor rate tgt_cc, got {tgt_cc!r}")
    ring = read_ring(run, wrapper, anchor_block)
    if ring.window_s <= 0:
        raise StrikeErrorUnavailable(f"ring {ring.address}: twarWindowSec is 0")
    sec_per_block = 3600.0 / blocks_per_hour

    # The tick's own block: its time, the live index, and the ring's reading.
    own_call = (_call(ring.address, _SEL_REALIZED_TWAR, anchor_block) if ring_kind == "index"
                else _call(ring.address, _SEL_BLENDED_CC + abi_encode(["uint256"], [1]), anchor_block))
    ts_resp, live_resp, twar_resp = run([
        _timestamp_call(anchor_block),
        _index_call(ring.source, anchor_block),
        own_call,
    ])
    anchor_ts = _uint(ts_resp)
    live_index = _decode_index(live_resp, f"block {anchor_block}")
    rebuilt = ring_twar_cc(ring, anchor_ts, live_index)
    blend_clamped = False
    if ring_kind == "index":
        twar_wad, twar_ok = abi_decode(["int256", "bool"], twar_resp)
        if not twar_ok:
            raise StrikeErrorUnavailable(f"ring {ring.address}: realizedTwar() is invalid")
        oracle_twar = int(twar_wad) / WAD
        if abs(rebuilt - oracle_twar) > CROSS_CHECK_TOLERANCE_CC:
            raise StrikeErrorUnavailable(
                f"ring {ring.address}: rebuilt TWAR {rebuilt * 100:.4f}% vs realizedTwar "
                f"{oracle_twar * 100:.4f}% — the ring no longer behaves as modelled "
                "(retarget or a binding minimum); refusing to price its strike error"
            )
    else:
        cc_wad, cc_ok = abi_decode(["uint256", "bool"], twar_resp)
        if not cc_ok:
            raise StrikeErrorUnavailable(f"ring {ring.address}: blendedCcForTenor(1) is invalid")
        oracle_twar = int(cc_wad) / WAD
        lo_bound, hi_bound = tgt_cc / MORPHO_CURVE_STEEPNESS, tgt_cc * MORPHO_CURVE_STEEPNESS
        if abs(rebuilt - oracle_twar) <= CROSS_CHECK_TOLERANCE_CC:
            pass
        elif (rebuilt <= lo_bound and abs(oracle_twar - lo_bound) <= MORPHO_CLAMP_TOLERANCE_CC) \
                or (rebuilt >= hi_bound and abs(oracle_twar - hi_bound) <= MORPHO_CLAMP_TOLERANCE_CC):
            blend_clamped = True
        else:
            raise StrikeErrorUnavailable(
                f"ring {ring.address}: rebuilt TWAR {rebuilt * 100:.4f}% vs blendedCcForTenor(1) "
                f"{oracle_twar * 100:.4f}% (anchor {tgt_cc * 100:.4f}%, clamp "
                f"[{lo_bound * 100:.4f}%, {hi_bound * 100:.4f}%]) — the ring no longer behaves "
                "as modelled; refusing to price its strike error"
            )

    # One probe a window back measures how far `blocks_per_hour` has drifted over
    # it; the samples are then placed from the probe, a few minutes apart.
    boundary = anchor_ts - ring.window_s
    probe = anchor_block - round(ring.window_s / sec_per_block)
    (probe_resp,) = run([_timestamp_call(probe)])
    probe_ts = _uint(probe_resp)

    blocks = sorted({probe + round((boundary + d - probe_ts) / sec_per_block)
                     for d in SAMPLE_OFFSETS_S})
    resp = run([c for b in blocks for c in (_timestamp_call(b), _index_call(ring.source, b))])

    samples = []
    for i, b in enumerate(blocks):
        ts = _uint(resp[2 * i])
        e_min, e_max, span = error_range_at(
            ring, ts, _decode_index(resp[2 * i + 1], f"block {b}"),
            live_ts=anchor_ts, live_index=live_index, max_rate_cc=max_rate_cc,
        )
        samples.append(StrikeSample(block=b, boundary_ts=ts, error_cc=e_max, span_s=span,
                                    error_min_cc=e_min))

    now = min(samples, key=lambda s: abs(s.boundary_ts - boundary))
    return StrikeError(
        max_cc=max(s.error_cc for s in samples),
        min_cc=min(s.error_min_cc for s in samples),
        now_cc=now.error_cc,
        span_s=max(s.span_s for s in samples),
        window_s=ring.window_s,
        ring=ring.address,
        ring_twar_cc=rebuilt,
        oracle_twar_cc=oracle_twar,
        samples=tuple(samples),
        blend_clamped=blend_clamped,
    )
