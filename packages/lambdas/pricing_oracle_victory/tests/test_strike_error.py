"""The base-rate ring's strike error (`data.strike_error`).

The pure half is checked against analytic rate paths; the read half is replayed
against eth_call responses recorded on Ethereum mainnet around the 2026-09-27
BUY_FLOATING entry the error was found on (00:47 UTC, +19.3bp), and the 23:37 UTC
tick before it, when the error was about to ramp.
"""

from __future__ import annotations

import json
import math
from pathlib import Path

import pytest
from eth_abi import decode as abi_decode
from eth_abi import encode as abi_encode

from data.aave_live import SECONDS_IN_YEAR
from data.strike_error import (
    HORIZON_AFTER_S,
    HORIZON_BEFORE_S,
    HORIZON_FINE_S,
    SAMPLE_OFFSETS_S,
    Observation,
    Ring,
    StrikeErrorUnavailable,
    _SEL_REALIZED_TWAR,
    error_at,
    find_bracket,
    ring_twar_cc,
    read_strike_error,
)
from models.risk_premium import strike_error_charge

RAY = 10**27
DAY = 86_400
W = DAY
T0 = 1_790_000_000
FIXTURE = Path(__file__).parent / "fixtures" / "strike_error" / "mainnet_usdc_24h.json"
USDC_WRAPPER = "0xd27840de3B55d0F6eAf9Ab983B69a2b0447A58ca"
BPH = 300


def _index(rate_at, t: int, step: int = 60) -> int:
    """RAY index at `t` for a CC rate path `rate_at(t)` (per-year), from T0."""
    ln = 0.0
    for s in range(T0, t, step):
        ln += rate_at(s) * min(step, t - s) / SECONDS_IN_YEAR
    return int(RAY * math.exp(ln))


def _ring(anchor_times, rate_at, head=None) -> Ring:
    obs = [Observation(t, _index(rate_at, t)) for t in anchor_times]
    slots = [Observation(0, 0)] * 8
    head = len(obs) - 1 if head is None else head
    # Newest at `head`, walking back — so a head in the middle exercises the wrap.
    for i, o in enumerate(reversed(obs)):
        slots[(head - i) % 8] = o
    return Ring(address="0x" + "4" * 40, window_s=W, source="0x" + "5" * 40,
                head=head, count=len(obs), observations=tuple(slots))


# ── the contract's bracket and interpolation ─────────────────────────

def test_the_bracket_is_the_contracts_youngest_left_and_oldest_right():
    ring = _ring([T0 + 12 * 3600 * k for k in range(6)], lambda t: 0.04, head=2)   # wraps
    left, right = find_bracket(ring, T0 + 30 * 3600)
    assert (left.timestamp, right.timestamp) == (T0 + 24 * 3600, T0 + 36 * 3600)
    left, right = find_bracket(ring, T0 + 24 * 3600)                              # on an anchor
    assert (left.timestamp, right.timestamp) == (T0 + 24 * 3600, T0 + 36 * 3600)
    left, right = find_bracket(ring, T0 - 1)
    assert left is None and right.timestamp == T0
    left, right = find_bracket(ring, T0 + 100 * 3600)
    assert left.timestamp == T0 + 60 * 3600 and right is None


def test_a_flat_rate_has_no_strike_error():
    """Geometric interpolation is exact for a constant CC rate — the contract's own
    claim, and the reason the error is zero on every quiet bracket."""
    rate = lambda t: 0.0437
    ring = _ring([T0 + 12 * 3600 * k for k in range(6)], rate)
    for b in (T0 + 13 * 3600, T0 + 18 * 3600, T0 + 35 * 3600):
        e, span = error_at(ring, b, _index(rate, b))
        assert e == pytest.approx(0.0, abs=1e-9)
        assert span == 12 * 3600


def test_a_spike_inside_the_bracket_overstates_the_strike_after_it_passes():
    """Rate `hi` on [a, s], `lo` after, bracket [a, c], boundary b in (s, c): the
    interpolation spreads the spike across the bracket, so the index at b reads
    low and the strike high by exactly (b − a)(c − b)/(c − a)·(r̄_ab − r̄_bc)/W."""
    a, c = T0 + 12 * 3600, T0 + 24 * 3600
    s = a + 1800                                           # a 30-minute spike at the start
    rate = lambda t: 0.144 if a <= t < s else 0.043
    ring = _ring([T0, a, c, T0 + 36 * 3600], rate)
    b = s + 3600
    e, span = error_at(ring, b, _index(rate, b))
    r_ab = (0.144 * (s - a) + 0.043 * (b - s)) / (b - a)
    analytic = (b - a) * (c - b) / (c - a) * (r_ab - 0.043) / W
    assert span == c - a
    assert e == pytest.approx(analytic, rel=1e-6)
    # A routine-sized spike's share of a 24h rate (~21bp), times the part of the
    # bracket still ahead of the boundary.
    spike_share = (0.144 - 0.043) * (s - a) / W
    assert e == pytest.approx(spike_share * (c - b) / (c - a), rel=1e-6)

    # A boundary still AHEAD of a spike later in its bracket: the interpolation
    # has already spread part of the spike behind the boundary, so the window
    # reads short of it and the strike low — the offer's side.
    s2 = a + 6 * 3600
    rate2 = lambda t: 0.144 if s2 <= t < s2 + 1800 else 0.043
    ring2 = _ring([T0, a, c, T0 + 36 * 3600], rate2)
    e_before, _ = error_at(ring2, a + 2 * 3600, _index(rate2, a + 2 * 3600))
    assert e_before < 0


def test_a_future_strike_needs_a_stored_right_anchor():
    ring = _ring([T0, T0 + 12 * 3600], lambda t: 0.04)
    with pytest.raises(StrikeErrorUnavailable, match="live index not yet known"):
        error_at(ring, T0 + 13 * 3600, _index(lambda t: 0.04, T0 + 13 * 3600))
    with pytest.raises(StrikeErrorUnavailable, match="does not reach back"):
        error_at(ring, T0 - 60, RAY)


def test_the_rebuilt_twar_takes_the_live_index_as_right_anchor_when_none_is_stored():
    rate = lambda t: 0.05
    ring = _ring([T0, T0 + 12 * 3600], rate)
    at = T0 + 12 * 3600 + W - 600                   # boundary after the last stored anchor
    assert ring_twar_cc(ring, at, _index(rate, at)) == pytest.approx(0.05, abs=1e-9)


# ── the read, replayed from mainnet ─────────────────────────────────

def _replay(tamper=None):
    """Executor over the recorded responses; `tamper(key, bytes) -> bytes`."""
    rec = json.loads(FIXTURE.read_text())["responses"]
    calls = []

    def run(batch):
        out = []
        for c in batch:
            assert c.block is not None, "every strike-error read is pinned to a block"
            key = f"{c.to.lower()}|{c.data}|{c.block}"
            calls.append(key)
            resp = bytes.fromhex(rec[key])
            out.append(tamper(key, resp) if tamper else resp)
        return out

    return run, calls


def test_the_entry_the_error_was_found_on_reads_plus_nineteen_bp():
    run, _ = _replay()
    se = read_strike_error(run, USDC_WRAPPER, anchor_block=26_065_304, blocks_per_hour=BPH)
    assert se.now_cc * 1e4 == pytest.approx(19.31, abs=0.05)
    assert 17.0 < se.min_cc * 1e4 <= se.max_cc * 1e4 < 19.5          # decaying over the hour
    assert se.ring_twar_cc == pytest.approx(se.oracle_twar_cc, abs=1e-7)
    assert se.oracle_twar_cc == pytest.approx(0.047199, abs=1e-6)
    assert se.window_s == W and se.span_s > 12 * 3600
    assert se.ring.lower() == "0x67bc612cd72213afe63e84effb6fc7a2a72df872"
    # The samples cover the stretch the post stands for, out to the hour.
    assert len(se.samples) == len(SAMPLE_OFFSETS_S) == 17
    covered = se.samples[-1].boundary_ts - se.samples[0].boundary_ts
    assert covered >= HORIZON_BEFORE_S + HORIZON_AFTER_S - 2 * 12


def test_the_tick_before_the_ramp_already_charges_it():
    """23:37 UTC: the error now is slightly negative, but the boundary crosses the
    previous night's routine within the stretch this post covers — the range's top
    is what the bid must carry."""
    run, _ = _replay()
    se = read_strike_error(run, USDC_WRAPPER, anchor_block=26_064_958, blocks_per_hour=BPH)
    assert se.now_cc < 0
    assert se.min_cc * 1e4 < -2.5
    # The crossing peaks ~40 minutes out, past the next tick: the hour's tail
    # carries it, so this post errs high even if every tick until then fails.
    fine = se.samples[:SAMPLE_OFFSETS_S.index(HORIZON_FINE_S) + 1]
    assert max(s.error_cc for s in fine) * 1e4 < 13.0
    assert se.max_cc * 1e4 > 20.0
    peak = max(se.samples, key=lambda s: s.error_cc)
    assert peak not in fine


def test_the_read_costs_a_fixed_number_of_calls():
    run, calls = _replay()
    read_strike_error(run, USDC_WRAPPER, anchor_block=26_065_304, blocks_per_hour=BPH)
    n = len(SAMPLE_OFFSETS_S)
    # downstream, baseRateRing, 4 ring scalars + 8 observations, the tick's
    # (timestamp, index, realizedTwar), one probe, two per sample.
    assert len(calls) == 1 + 1 + 12 + 3 + 1 + 2 * n == 52, (
        "the signal market's per-tick read cost changed — state it deliberately"
    )


def test_a_ring_that_no_longer_matches_the_model_fails_closed():
    """A retarget to a contract this module does not model, or a binding minimum,
    shows up as the rebuilt TWAR missing realizedTwar() — the error computed from
    it would be wrong in an unknown direction, so no quote."""
    sel = "0x" + _SEL_REALIZED_TWAR.hex()

    def bump(key, resp):
        if f"|{sel}|" in key:
            return abi_encode(["int256", "bool"], [47_199_000_000_000_000 + 10**14, True])
        return resp

    run, _ = _replay(bump)
    with pytest.raises(StrikeErrorUnavailable, match="no longer behaves as modelled"):
        read_strike_error(run, USDC_WRAPPER, anchor_block=26_065_304, blocks_per_hour=BPH)


def test_an_invalid_ring_reading_fails_closed():
    sel = "0x" + _SEL_REALIZED_TWAR.hex()
    run, _ = _replay(lambda k, r: abi_encode(["int256", "bool"], [0, False])
                     if f"|{sel}|" in k else r)
    with pytest.raises(StrikeErrorUnavailable, match="invalid"):
        read_strike_error(run, USDC_WRAPPER, anchor_block=26_065_304, blocks_per_hour=BPH)


def test_the_raw_wrapper_resolves_to_the_same_ring():
    """BUY_FLOATING strikes on the raw wrapper; its downstream is a
    RawIndexBaseRateV1 view whose baseRateRing() is the shared ring — so both
    sides of the pair price the same error."""
    raw = json.loads(FIXTURE.read_text())["raw_wrapper"]
    run, calls = _replay()
    fixed = read_strike_error(run, USDC_WRAPPER, anchor_block=26_065_304, blocks_per_hour=BPH)
    floating = read_strike_error(run, raw, anchor_block=26_065_304, blocks_per_hour=BPH)
    assert floating.ring == fixed.ring
    assert (floating.max_cc, floating.min_cc, floating.now_cc) == (fixed.max_cc, fixed.min_cc, fixed.now_cc)
    # The raw wrapper's downstream is NOT the ring: the view was followed.
    from eth_abi import decode as abi_decode
    rec = json.loads(FIXTURE.read_text())["responses"]
    (key,) = [k for k in calls if k.startswith(raw.lower() + "|")]
    (downstream,) = abi_decode(["address"], bytes.fromhex(rec[key]))
    assert downstream.lower() != fixed.ring.lower()
    assert any(k.startswith(downstream.lower() + "|") for k in calls)


def test_a_ring_with_no_anchor_after_the_boundary_fails_the_read():
    """A keeper a day behind: no stored anchor after the sampled boundaries, so
    the strike there interpolates to a live index the read cannot know. The ring
    is made consistent with its own realizedTwar() so the cross-check passes and
    it is the missing anchor that refuses."""
    from data.strike_error import (
        _SEL_COUNT, _SEL_HEAD, _index_call, _timestamp_call, read_ring,
    )

    B = 26_065_304
    rec = json.loads(FIXTURE.read_text())["responses"]
    key = lambda c: f"{c.to.lower()}|{c.data}|{c.block}"
    ring = read_ring(_replay()[0], USDC_WRAPPER, B)
    # Drop the youngest anchors: head back by two, count down by two.
    stale_head, stale_count = (ring.head - 2) % 8, ring.count - 2
    stale = type(ring)(**{**ring.__dict__, "head": stale_head, "count": stale_count})
    anchor_ts = int(rec[key(_timestamp_call(B))], 16)
    live = int(rec[key(_index_call(ring.source, B))][:64], 16)
    rebuilt = ring_twar_cc(stale, anchor_ts, live)
    head_sel, count_sel, twar_sel = ("0x" + x.hex() for x in (_SEL_HEAD, _SEL_COUNT, _SEL_REALIZED_TWAR))

    def tamper(k, resp):
        if k.endswith(f"|{B}") and f"|{head_sel}|" in k:
            return abi_encode(["uint8"], [stale_head])
        if k.endswith(f"|{B}") and f"|{count_sel}|" in k:
            return abi_encode(["uint8"], [stale_count])
        if f"|{twar_sel}|" in k:
            return abi_encode(["int256", "bool"], [round(rebuilt * 1e18), True])
        return resp

    run, _ = _replay(tamper)
    with pytest.raises(StrikeErrorUnavailable, match="no stored anchor after"):
        read_strike_error(run, USDC_WRAPPER, anchor_block=B, blocks_per_hour=BPH)


# ── a ring spaced AT its window: the last hour before a poke ─────────

from data.strike_error import (  # noqa: E402
    _SEL_BASE_RATE_RING, _SEL_BLOCK_TIMESTAMP, _SEL_COUNT, _SEL_CUMULATIVE_INDEX,
    _SEL_DOWNSTREAM, _SEL_HEAD, _SEL_OBSERVATIONS, _SEL_SOURCE, _SEL_TWAR_WINDOW,
    WAD, error_range_at,
)

R_TOP = 0.14          # the curve at full utilization: r0 + r1 + r2


def test_a_future_strike_past_the_newest_anchor_is_bounded_not_refused():
    """12h ring, 12h spacing, newest anchor 11.5h old: a strike 1h out has its
    boundary past that anchor, where the ring will interpolate to a live index
    not yet reached. The index then lies between no growth and growth at the
    curve's top, and the error is reported at both ends."""
    W12 = 12 * 3600
    rate = lambda t: 0.043
    now = T0 + 48 * 3600
    newest = now - int(11.5 * 3600)
    ring = _ring([newest - 36 * 3600, newest - 24 * 3600, newest - 12 * 3600, newest], rate)
    ring = Ring(**{**ring.__dict__, "window_s": W12})
    live = _index(rate, now)

    # Stored right anchor → exactly error_at, both ends.
    b_ok = now + 600 - W12                                   # 10 min out: boundary before `newest`
    e, span = error_at(ring, b_ok, _index(rate, b_ok))
    assert error_range_at(ring, b_ok, _index(rate, b_ok), live_ts=now, live_index=live,
                          max_rate_cc=R_TOP) == (e, e, span)

    # No stored right anchor: refused without a bound, bounded with one.
    b = now + 3600 - W12                                     # 1h out: boundary 30 min past `newest`
    with pytest.raises(StrikeErrorUnavailable, match="not yet known"):
        error_range_at(ring, b, _index(rate, b), live_ts=now, live_index=live, max_rate_cc=None)
    e_min, e_max, span = error_range_at(ring, b, _index(rate, b), live_ts=now, live_index=live,
                                        max_rate_cc=R_TOP)
    strike = b + W12
    assert span == strike - newest
    # Zero growth over the unknown hour on a flat 4.3% path: the line from the
    # anchor to the live index is too flat by that hour, so the strike reads
    # slightly HIGH — the bid's end, e_max, is positive and small.
    assert 0.0 < e_max < 0.043 * 3600 / (strike - newest) * (b - newest) / W12 * 1.01
    # The unknown enters diluted: (b − P)/(t − P) · r_top · (t − now) / W.
    dilution = (b - newest) / (strike - newest) * (strike - now) / W12
    assert e_max - e_min == pytest.approx(R_TOP * dilution, rel=1e-6)   # the index helper steps by 60s
    assert e_max - e_min < 0.0015                            # under 15bp at the hour mark
    # A strike at or before the read: the live index just read IS the right anchor.
    b_now = now - W12
    lo, hi, _ = error_range_at(ring, b_now, _index(rate, b_now), live_ts=now, live_index=live,
                               max_rate_cc=R_TOP)
    assert lo == hi
    with pytest.raises(StrikeErrorUnavailable, match="does not reach back"):
        error_range_at(ring, T0 - 1, RAY, live_ts=now, live_index=live, max_rate_cc=R_TOP)


def _synthetic_executor(ring: Ring, rate_at, *, anchor_block: int, anchor_ts: int,
                        sec_per_block: int = 12):
    """An executor over a synthetic chain: block timestamps linear in height,
    the source's index following `rate_at`, the ring as given, and a wrapper
    whose downstream is the ring itself."""
    wrapper = "0x" + "7" * 40

    def ts_of(block):
        return anchor_ts + sec_per_block * (block - anchor_block)

    def run(batch):
        out = []
        for c in batch:
            data = bytes.fromhex(c.data[2:])
            sel, args = data[:4], data[4:]
            if sel == _SEL_DOWNSTREAM or sel == _SEL_BASE_RATE_RING:
                out.append(abi_encode(["address"], [ring.address]))
            elif sel == _SEL_TWAR_WINDOW:
                out.append(abi_encode(["uint256"], [ring.window_s]))
            elif sel == _SEL_SOURCE:
                out.append(abi_encode(["address"], [ring.source]))
            elif sel == _SEL_HEAD:
                out.append(abi_encode(["uint256"], [ring.head]))
            elif sel == _SEL_COUNT:
                out.append(abi_encode(["uint256"], [ring.count]))
            elif sel == _SEL_OBSERVATIONS:
                (i,) = abi_decode(["uint256"], args)
                o = ring.observations[i]
                out.append(abi_encode(["uint64", "uint192"], [o.timestamp, o.ray_index]))
            elif sel == _SEL_REALIZED_TWAR:
                t = ts_of(c.block)
                out.append(abi_encode(["int256", "bool"],
                                      [int(ring_twar_cc(ring, t, _index(rate_at, t)) * WAD), True]))
            elif sel == _SEL_CUMULATIVE_INDEX:
                out.append(abi_encode(["uint256", "bool"], [_index(rate_at, ts_of(c.block)), True]))
            elif sel == _SEL_BLOCK_TIMESTAMP:
                out.append(abi_encode(["uint256"], [ts_of(c.block)]))
            else:
                raise AssertionError(f"unexpected call {sel.hex()}")
        return out

    return run, wrapper


@pytest.mark.parametrize("age_h", [11.2, 11.5, 11.9])
def test_the_12h_rings_last_hour_before_a_poke_reads_instead_of_skipping(age_h):
    """The case the review raised: both mainnet 12h rings have minSpacingSec =
    twarWindowSec, so for the hour before each poke the samples an hour out have
    no stored right anchor. With the curve's top supplied the read succeeds with
    a bounded range; without it (the old rule) it fails."""
    W12 = 12 * 3600
    rate = lambda t: 0.043
    anchor_ts = T0 + 72 * 3600
    newest = anchor_ts - int(age_h * 3600)
    ring = _ring([newest - 36 * 3600, newest - 24 * 3600, newest - 12 * 3600, newest], rate)
    ring = Ring(**{**ring.__dict__, "window_s": W12})
    run, wrapper = _synthetic_executor(ring, rate, anchor_block=26_000_000, anchor_ts=anchor_ts)

    with pytest.raises(StrikeErrorUnavailable, match="not yet known"):
        read_strike_error(run, wrapper, anchor_block=26_000_000, blocks_per_hour=BPH)

    se = read_strike_error(run, wrapper, anchor_block=26_000_000, blocks_per_hour=BPH,
                           max_rate_cc=R_TOP)
    assert se.window_s == W12 and se.ring == ring.address
    # Flat path: the stored-anchor samples read zero; the bounded tail reads a
    # small positive maximum (zero growth) and a small negative minimum (curve top).
    assert se.max_cc >= 0.0 and se.min_cc <= 0.0
    assert se.max_cc - se.min_cc < 0.0015
    bounded = [s for s in se.samples if s.error_min_cc != s.error_cc]
    assert bounded, "the hour's tail reached past the newest anchor"
    assert all(s.boundary_ts > newest for s in bounded)
    assert all(s.error_min_cc == s.error_cc for s in se.samples if s.boundary_ts <= newest)
    # The bracket of a bounded sample runs from the newest anchor to its strike.
    assert se.span_s == max(s.boundary_ts + W12 - newest for s in bounded)


def test_a_24h_ring_never_needs_the_bound():
    """Spacing half the window: every boundary in the hour ahead has a stored
    right anchor, so the bound is never used and the result does not depend on it."""
    rate = lambda t: 0.043
    anchor_ts = T0 + 72 * 3600
    newest = anchor_ts - int(11.9 * 3600)
    ring = _ring([newest - 12 * 3600 * k for k in range(5, -1, -1)], rate)
    run, wrapper = _synthetic_executor(ring, rate, anchor_block=26_000_000, anchor_ts=anchor_ts)
    a = read_strike_error(run, wrapper, anchor_block=26_000_000, blocks_per_hour=BPH)
    b = read_strike_error(run, wrapper, anchor_block=26_000_000, blocks_per_hour=BPH,
                          max_rate_cc=R_TOP)
    assert a == b
    assert all(s.error_min_cc == s.error_cc for s in a.samples)


# ── the charge the signal and Morpho engines add from a read ──────────

BP = 1e-4


def test_the_charge_is_each_sides_part_of_the_range_beyond_the_tolerance():
    c = strike_error_charge(30 * BP, 10 * BP, cap_cc=0.03)
    assert (c["lo"], c["up"], c["clamped"]) == (pytest.approx(30 * BP), 0.0, False)
    c = strike_error_charge(-10 * BP, -30 * BP, cap_cc=0.03)
    assert (c["lo"], c["up"]) == (0.0, pytest.approx(30 * BP))
    c = strike_error_charge(20 * BP, -10 * BP, cap_cc=0.03)          # the range straddles zero
    assert (c["lo"], c["up"]) == (pytest.approx(20 * BP), pytest.approx(10 * BP))
    c = strike_error_charge(30 * BP, 10 * BP, cap_cc=0.03, tolerance=10 * BP)
    assert c["lo"] == pytest.approx(20 * BP)


def test_the_charge_is_clamped_to_the_physical_bound_and_says_so():
    c = strike_error_charge(300 * BP, -300 * BP, cap_cc=5 * BP)
    assert (c["lo"], c["up"], c["clamped"]) == (pytest.approx(5 * BP), pytest.approx(5 * BP), True)
    assert (c["max_cc"], c["min_cc"]) == (pytest.approx(5 * BP), pytest.approx(-5 * BP))


@pytest.mark.parametrize("args,match", [
    ((math.nan, 0.0, 0.01), "finite"),
    ((0.001, 0.002, 0.01), "exceeds"),
    ((0.001, 0.001, None), "strike_error_cap_cc"),
    ((0.001, 0.001, -1.0), "strike_error_cap_cc"),
])
def test_a_malformed_range_raises(args, match):
    with pytest.raises(ValueError, match=match):
        strike_error_charge(*args)
    with pytest.raises(ValueError, match="strike_error_tolerance"):
        strike_error_charge(0.001, 0.001, 0.01, tolerance=-1.0)
