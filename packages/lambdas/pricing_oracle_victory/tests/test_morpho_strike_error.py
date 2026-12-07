"""The Morpho strike error: the known move of the blend strike between this post
and the next, charged as the `ring_error` part (the Aave term, #1446, on the
MorphoBaseRateV1 ring).

baseRate(T) = w(T)·TWAR + (1 − w(T))·rateAtTarget, so the strike moves for two
reasons the tick can see: the ring's interpolation error (the Aave reader on the
same ring shape) × w(T), and rateAtTarget's own drift at Λ·err over the heartbeat
× (1 − w(T)). Covers: the range helper's arithmetic and signs, the charge landing
in `ring_error` on the side a buyer would wait for, a clamped blend charging only
the anchor leg, the reader's cross-check against `blendedCcForTenor(1)` (match,
clamp, mismatch), the tick reading the ring at the pinned anchor and failing
closed, the heartbeat threading from the entry, and the clamped-charge page.
"""
from __future__ import annotations

import math
from dataclasses import replace

import pytest
from eth_abi import decode as abi_decode
from eth_abi import encode as abi_encode

import adapters.morpho.adapter as A
from adapters.morpho.adapter import (
    C_CURVE,
    HOURS_PER_YEAR,
    LAMBDA_IRM,
    MorphoAdapter,
    MorphoLiveState,
    _blend_strike_range,
    _cc_to_rate,
    _err_from_util,
    _w,
    compute_sided_premiums,
    load_premium_table,
)
from config import HEARTBEAT_HOURS
from data.morpho_reads import MarketTotals
from data.strike_error import (
    _SEL_BLENDED_CC,
    _SEL_REALIZED_TWAR,
    MORPHO_CLAMP_TOLERANCE_CC,
    StrikeError,
    StrikeErrorUnavailable,
    StrikeSample,
    read_strike_error,
    ring_twar_cc,
)
from data.tenor_oracle import BaseQuote
from tests.test_morpho_quote import _steady_base
from tests.test_strike_error import T0, WAD, _index, _ring, _synthetic_executor

TABLE = load_premium_table()
TENORS = (30, 60, 90, 180, 365)
TGT = 0.0474
BP = 1e-4


def _se(max_cc=0.0, min_cc=None, *, window_h=24, span_h=12, clamped=False):
    min_cc = max_cc if min_cc is None else min_cc
    return StrikeError(max_cc=max_cc, min_cc=min_cc, now_cc=max_cc, span_s=span_h * 3600,
                       window_s=window_h * 3600, ring="0x" + "4" * 40, ring_twar_cc=0.04,
                       oracle_twar_cc=0.04, samples=(), blend_clamped=clamped)


def _rows(u, se=None, *, heartbeat=2.0, base_mult=1.0, u_spot=None):
    """Spot utilization defaults to the 24h one: a steady state, where the two
    agree, unless a test sets them apart."""
    base = {d: _cc_to_rate(base_mult * TGT, d) for d in TENORS}
    return {r["tenor_days"]: r for r in compute_sided_premiums(
        u, TGT, base, TABLE, TENORS, base_compounded=True, min_width=0.0,
        strike_error=se, heartbeat_hours=heartbeat, u_spot=u if u_spot is None else u_spot)}


# ── the range ────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("err", [-0.5, -0.1, 0.0, 0.1, 0.5])
@pytest.mark.parametrize("tenor", TENORS)
def test_the_range_is_the_ring_leg_times_w_plus_the_anchor_drift(err, tenor):
    se = _se(10 * BP, -4 * BP)
    rng = _blend_strike_range(se, tenor, err, TGT, 2.0)
    w = _w(tenor * 24)
    drift = TGT * math.expm1(LAMBDA_IRM * err * 2.0 / HOURS_PER_YEAR)
    assert rng["blend_weight"] == w and rng["anchor_drift_cc"] == pytest.approx(drift)
    assert rng["max_cc"] == pytest.approx(w * 10 * BP + (1 - w) * max(0.0, drift), abs=1e-15)
    assert rng["min_cc"] == pytest.approx(w * -4 * BP + (1 - w) * min(0.0, drift), abs=1e-15)
    ring_cap = (C_CURVE - 1 / C_CURVE) * TGT * se.span_s / (4 * se.window_s)
    assert rng["cap_cc"] == pytest.approx(w * ring_cap + (1 - w) * TGT * math.expm1(LAMBDA_IRM * 2.0 / HOURS_PER_YEAR))
    assert rng["min_cc"] <= rng["max_cc"] and rng["cap_cc"] > 0


def test_the_anchor_leg_is_half_a_basis_point_over_two_hours_at_err_point_one():
    """The number the design was decided on: ~6bp/day at err 0.1 on a 4.74%
    anchor, so ~0.5bp over a 2h heartbeat; 2.5bp at err 0.5; sign follows err;
    it reaches the strike × (1 − w), which does not shrink with tenor."""
    for err, bp in ((0.1, 0.54), (0.5, 2.7), (-0.1, -0.54)):
        rng = _blend_strike_range(_se(0.0), 365, err, TGT, 2.0)
        assert rng["anchor_drift_cc"] == pytest.approx(bp * BP, rel=0.03), err
    long = _blend_strike_range(_se(0.0), 365, 0.1, TGT, 2.0)
    short = _blend_strike_range(_se(0.0), 30, 0.1, TGT, 2.0)
    assert long["max_cc"] > short["max_cc"] > 0           # (1 − w) grows with tenor
    assert long["min_cc"] == 0.0 == short["min_cc"]        # a rising strike only widens the bid


def test_the_horizon_is_the_heartbeat():
    a = _blend_strike_range(_se(0.0), 90, 0.2, TGT, 2.0)
    b = _blend_strike_range(_se(0.0), 90, 0.2, TGT, 6.0)
    assert b["anchor_drift_cc"] == pytest.approx(TGT * math.expm1(LAMBDA_IRM * 0.2 * 6 / HOURS_PER_YEAR))
    assert b["anchor_drift_cc"] > 2.9 * a["anchor_drift_cc"]
    with pytest.raises(ValueError, match="heartbeat_hours"):
        _blend_strike_range(_se(0.0), 90, 0.2, TGT, 0.0)


def test_a_clamped_probe_does_not_switch_the_ring_leg_off():
    """The contract clamps per tenor after blending, so the one-second probe
    sitting at a bound says nothing about the 30d blend (TWAR 4.3%, target 30%:
    the probe clamps at 7.5%, the 30d blend is 23.85% and still moves with the
    ring). The ring leg is charged regardless; the probe's state is reported
    only. Over-charging by w·e in the rare clamped state is the safe side."""
    live = _blend_strike_range(_se(10 * BP, -4 * BP), 30, 0.1, TGT, 2.0)
    pinned = _blend_strike_range(_se(10 * BP, -4 * BP, clamped=True), 30, 0.1, TGT, 2.0)
    assert pinned["ring_clamped"] and not live["ring_clamped"]
    for k in ("max_cc", "min_cc", "cap_cc"):
        assert pinned[k] == live[k]


# ── the charge in the quote ──────────────────────────────────────────────────

@pytest.mark.parametrize("u", [0.86, 0.90, 0.9039, 0.93])
def test_the_charge_lands_in_ring_error_on_the_side_a_buyer_would_wait_for(u):
    """With a strike error the CC quote (offer_cc, bid_cc) is untouched; the
    posted sides gain exactly the `ring_error` part: the range's positive end
    on the bid (a strike that will rise is one the floating buyer waits for),
    the negative end on the offer. Without one the part is zero and the quote
    carries no strike keys at all."""
    se = _se(6 * BP, -3 * BP)
    with_, without = _rows(u, se), _rows(u)
    err = _err_from_util(u)
    for d in TENORS:
        m, m0 = with_[d]["meta"], without[d]["meta"]
        assert m["offer_cc"] == m0["offer_cc"] and m["bid_cc"] == m0["bid_cc"]
        rng = _blend_strike_range(se, d, err, TGT, 2.0)
        assert m["strike_lo_cc"] == pytest.approx(max(rng["max_cc"], 0.0), abs=1e-15)
        assert m["strike_up_cc"] == pytest.approx(max(-rng["min_cc"], 0.0), abs=1e-15)
        assert m["strike_lo_cc"] > 0 and m["strike_up_cc"] > 0
        assert m["strike_blend_weight"] == _w(d * 24) and m["strike_horizon_hours"] == 2.0
        assert m["strike_ring"] == se.ring and not m["strike_error_clamped"]
        for s in ("up", "lo"):
            p, p0 = m["parts"][s], m0["parts"][s]
            assert p0["width"]["ring_error"] == 0.0 and p["width"]["ring_error"] > 0.0
            for k in ("util_tail", "kink_anchor", "stress_floor"):
                # the up side's parts are shares of a bumped width, so adding a
                # part re-scales the others by the bump's curvature (~1e-6)
                assert p["width"][k] == pytest.approx(p0["width"][k], rel=1e-4)
        # The lo side is raw CC: the part IS the charge. The up side is bumped:
        # the part is the charge's share of the bumped width.
        assert with_[d]["meta"]["parts"]["lo"]["width"]["ring_error"] == pytest.approx(m["strike_lo_cc"], abs=1e-15)
        assert with_[d]["lo"] == pytest.approx(without[d]["lo"] + m["strike_lo_cc"], abs=1e-15)
        assert with_[d]["up"] > without[d]["up"]
        assert "strike_error_cc" not in m0


def test_a_charge_beyond_the_physical_bound_is_clamped_and_says_so():
    huge = _se(1.0, -1.0)                       # 10 000bp either way
    r = _rows(0.90, huge)[30]["meta"]
    assert r["strike_error_clamped"]
    assert r["strike_error_cc"] == r["strike_error_cap_cc"] and r["strike_error_min_cc"] == -r["strike_error_cap_cc"]
    assert r["strike_lo_cc"] == r["strike_error_cap_cc"] and r["strike_up_cc"] == r["strike_error_cap_cc"]


# ── the reader on a blend ring ───────────────────────────────────────────────

def _blend_executor(ring, rate_at, *, tgt_cc, anchor_block, anchor_ts, answer=None):
    """`test_strike_error._synthetic_executor` with `blendedCcForTenor(1)`
    answered the MorphoBaseRateV1 way (the ring's own TWAR clamped to
    rateAtTarget·[1/C, C]) — or with `answer`, to fake a ring that no longer
    behaves."""
    inner, wrapper = _synthetic_executor(ring, rate_at, anchor_block=anchor_block, anchor_ts=anchor_ts)
    seen = []

    def run(batch):
        out, pending = [], []
        for c in batch:
            data = bytes.fromhex(c.data[2:])
            if data[:4] == _SEL_BLENDED_CC:
                (tenor_s,) = abi_decode(["uint256"], data[4:])
                seen.append(tenor_s)
                if answer is not None:
                    out.append(abi_encode(["uint256", "bool"], [int(answer * WAD), True]))
                    continue
                t = anchor_ts + 12 * (c.block - anchor_block)
                twar = ring_twar_cc(ring, t, _index(rate_at, t))
                cc = min(max(twar, tgt_cc / C_CURVE), tgt_cc * C_CURVE)
                out.append(abi_encode(["uint256", "bool"], [int(cc * WAD), True]))
            elif data[:4] == _SEL_REALIZED_TWAR:
                raise AssertionError("a blend ring has no realizedTwar(); the reader must not ask")
            else:
                pending.append((len(out), c))
                out.append(None)
        if pending:
            answers = inner([c for _, c in pending])
            for (i, _), a in zip(pending, answers):
                out[i] = a
        return out

    return run, wrapper, seen


def test_the_reader_cross_checks_the_blend_at_a_one_second_tenor():
    """A flat 4.3% rate on a 24h ring, anchor 4.74%: the blend is unclamped,
    `blendedCcForTenor(1)` matches the rebuilt TWAR, the read succeeds with no
    error anywhere and `blend_clamped` off."""
    rate = lambda t: 0.043
    anchor_ts = T0 + 72 * 3600
    ring = _ring([anchor_ts - k * 6 * 3600 for k in range(7, -1, -1)], rate)
    run, wrapper, seen = _blend_executor(ring, rate, tgt_cc=TGT, anchor_block=26_000_000, anchor_ts=anchor_ts)
    se = read_strike_error(run, wrapper, anchor_block=26_000_000, blocks_per_hour=300,
                           max_rate_cc=C_CURVE * TGT, ring_kind="morpho_blend", tgt_cc=TGT)
    assert seen == [1] and not se.blend_clamped
    assert abs(se.max_cc) < 1e-6 and abs(se.min_cc) < 1e-6
    assert se.oracle_twar_cc == pytest.approx(0.043, abs=1e-6) and se.window_s == 24 * 3600


def test_a_blend_at_its_clamp_bound_reads_as_clamped_not_as_a_mismatch():
    """Anchor 30%: the 4.3% TWAR sits under rateAtTarget/C = 7.5%, so the
    contract answers the bound; the read succeeds with `blend_clamped`."""
    rate = lambda t: 0.043
    anchor_ts = T0 + 72 * 3600
    ring = _ring([anchor_ts - k * 6 * 3600 for k in range(7, -1, -1)], rate)
    run, wrapper, _ = _blend_executor(ring, rate, tgt_cc=0.30, anchor_block=26_000_000, anchor_ts=anchor_ts)
    se = read_strike_error(run, wrapper, anchor_block=26_000_000, blocks_per_hour=300,
                           max_rate_cc=C_CURVE * 0.30, ring_kind="morpho_blend", tgt_cc=0.30)
    assert se.blend_clamped and se.oracle_twar_cc == pytest.approx(0.075, abs=1e-9)
    # ... and a bound answered a little off (the contract projects rateAtTarget
    # to the block) still reads as the clamp, within the tolerance.
    run, wrapper, _ = _blend_executor(ring, rate, tgt_cc=0.30, anchor_block=26_000_000, anchor_ts=anchor_ts,
                                      answer=0.075 + 0.5 * MORPHO_CLAMP_TOLERANCE_CC)
    assert read_strike_error(run, wrapper, anchor_block=26_000_000, blocks_per_hour=300,
                             max_rate_cc=C_CURVE * 0.30, ring_kind="morpho_blend", tgt_cc=0.30).blend_clamped


def test_the_clamp_band_is_the_projected_anchors_not_the_stored_ones():
    """Stored anchor 30%, the market idle an hour at full utilization (err 1):
    the contract projects the anchor to 30%·e^{50/8760} ≈ 30.17% and clamps
    the 4.3% TWAR to 7.543%, 4bp over the stored bound of 7.5% — past the 1bp
    tolerance. Cross-checked against the stored anchor the read refused a
    valid oracle; against the projected one it reads as the clamp (review on
    #1486)."""
    rate = lambda t: 0.043
    anchor_ts = T0 + 72 * 3600
    ring = _ring([anchor_ts - k * 6 * 3600 for k in range(7, -1, -1)], rate)
    projected = 0.30 * math.exp(LAMBDA_IRM * 1.0 / HOURS_PER_YEAR)
    assert projected / C_CURVE - 0.075 > 3 * MORPHO_CLAMP_TOLERANCE_CC
    run, wrapper, _ = _blend_executor(ring, rate, tgt_cc=projected, anchor_block=26_000_000, anchor_ts=anchor_ts)
    with pytest.raises(StrikeErrorUnavailable, match="no longer behaves"):
        read_strike_error(run, wrapper, anchor_block=26_000_000, blocks_per_hour=300,
                          max_rate_cc=C_CURVE * 0.30, ring_kind="morpho_blend", tgt_cc=0.30)
    se = read_strike_error(run, wrapper, anchor_block=26_000_000, blocks_per_hour=300,
                           max_rate_cc=C_CURVE * projected, ring_kind="morpho_blend", tgt_cc=projected)
    assert se.blend_clamped and se.oracle_twar_cc == pytest.approx(projected / C_CURVE, abs=1e-9)


def test_a_ring_that_no_longer_behaves_as_modelled_refuses():
    rate = lambda t: 0.043
    anchor_ts = T0 + 72 * 3600
    ring = _ring([anchor_ts - k * 6 * 3600 for k in range(7, -1, -1)], rate)
    run, wrapper, _ = _blend_executor(ring, rate, tgt_cc=TGT, anchor_block=26_000_000, anchor_ts=anchor_ts,
                                      answer=0.043 + 5 * BP)     # 5bp off, unclamped
    with pytest.raises(StrikeErrorUnavailable, match="no longer behaves"):
        read_strike_error(run, wrapper, anchor_block=26_000_000, blocks_per_hour=300,
                          max_rate_cc=C_CURVE * TGT, ring_kind="morpho_blend", tgt_cc=TGT)
    with pytest.raises(ValueError, match="tgt_cc"):
        read_strike_error(run, wrapper, anchor_block=26_000_000, blocks_per_hour=300,
                          max_rate_cc=C_CURVE * TGT, ring_kind="morpho_blend")
    with pytest.raises(ValueError, match="ring_kind"):
        read_strike_error(run, wrapper, anchor_block=26_000_000, blocks_per_hour=300, ring_kind="blend")


# ── the tick ─────────────────────────────────────────────────────────────────

def _tick_harness(monkeypatch, strike_read):
    """Stub every chain read a Morpho borrow tick makes except the strike
    error, which `strike_read(wrapper, block, tgt_cc)` answers."""
    asked = []

    class _Anchor:
        number, block_hash, timestamp = 21_000_000, "0xabc", 1_800_000_000

    class _Reader:
        label, anchor = "2-of-2", _Anchor()

        def __init__(self, *a, **kw):
            pass

        def run(self, calls):
            return [b""] * len(calls)

    def _read(run, wrapper, *, anchor_block, blocks_per_hour, max_rate_cc, ring_kind, tgt_cc):
        asked.append((wrapper, anchor_block, ring_kind, tgt_cc, max_rate_cc))
        return strike_read(wrapper, anchor_block, tgt_cc)

    monkeypatch.setenv("RPC_QUORUM_MODE", "require")
    monkeypatch.setattr(A, "QuorumReader", _Reader)
    monkeypatch.setattr(A, "read_strike_error", _read)
    monkeypatch.setattr(A, "read_irm", lambda *a, **kw: "0x" + "11" * 20)
    monkeypatch.setattr(A, "read_target_cc", lambda *a, **kw: TGT)
    monkeypatch.setattr(A, "read_u_incept", lambda *a, **kw: 0.9039)
    # the borrow index at the anchor: the 24h TWAR of a pool held at the sampled
    # 0.9039, so the index state is the one `read_u_incept` reports
    monkeypatch.setattr(A, "read_twar_cc", lambda *a, **kw: (TGT * A._f_curve(A._err_from_util(0.9039)), 86_400))
    monkeypatch.setattr(A, "read_base_rates", lambda *a, **kw: BaseQuote(
        by_tenor={d: _cc_to_rate(TGT, d) for d in TENORS}, compounded=True))
    monkeypatch.setattr(MorphoAdapter, "_read_gate_inputs", lambda self, *a, **kw: (None, {}))
    monkeypatch.setattr(A, "read_market_totals", lambda *a, **kw: MarketTotals(
        total_supply=1e8, total_borrow=8.5e7, available_liquidity=1.5e7, fee=0.0,
        last_update=_Anchor.timestamp))        # accrued this block: the anchor is the stored one
    return asked


def _adapter(**kw):
    return MorphoAdapter(network="mainnet", oracle="0x0", market_id="0x" + "ab" * 32,
                         base_rate_oracle="0x" + "cd" * 20, tenors_days=TENORS, **kw)


def test_the_tick_reads_the_blend_ring_at_the_pinned_anchor_and_prices_the_charge(monkeypatch):
    asked = _tick_harness(monkeypatch, lambda w, b, t: _se(6 * BP, -3 * BP))
    ad = _adapter(heartbeat_hours=2.0)
    live = ad.fetch_live_state()
    assert asked == [("0x" + "cd" * 20, 21_000_000, "morpho_blend", TGT, C_CURVE * TGT)]
    assert live.strike_error is not None and live.anchor_block == 21_000_000
    quotes = ad.compute_quotes(live)
    assert all(q.meta["strike_ring"] == live.strike_error.ring for q in quotes)
    assert all(q.meta["parts"]["lo"]["width"]["ring_error"] > 0 for q in quotes)


def test_the_tick_projects_the_anchor_over_the_markets_idle_interval(monkeypatch):
    """Totals at the anchor: utilization 100% (err 1), last accrual an hour
    before the block. The quote and the ring cross-check key on the anchor
    the contract blends and clamps with — stored · e^{Λ·1·1h} — and the
    curve's top off it; the stored value travels for the archive (review on
    #1486)."""
    asked = _tick_harness(monkeypatch, lambda w, b, t: _se(0.0))
    monkeypatch.setattr(A, "read_market_totals", lambda *a, **kw: MarketTotals(
        total_supply=1e8, total_borrow=1e8, available_liquidity=0.0, fee=0.0,
        last_update=1_800_000_000 - 3600))
    live = _adapter().fetch_live_state()
    projected = TGT * math.exp(LAMBDA_IRM * 1.0 / HOURS_PER_YEAR)
    assert asked == [("0x" + "cd" * 20, 21_000_000, "morpho_blend", pytest.approx(projected),
                      pytest.approx(C_CURVE * projected))]
    assert projected - TGT > 2 * BP
    assert live.tgt_cc == pytest.approx(projected) and live.tgt_cc_stored == TGT
    assert live.u_spot == pytest.approx(1.0)
    # The center follows: the offer composed off the same baseRate sits above
    # one quoted off the stored anchor, by the projection gap.
    stale = replace(live, tgt_cc=TGT)
    for q, s in zip(_adapter().compute_quotes(live), _adapter().compute_quotes(stale)):
        assert q.meta["tgt_cc"] == pytest.approx(projected)
        assert q.meta["offer_cc"] > s.meta["offer_cc"] and q.up_premium_apy > s.up_premium_apy
    # ... and the archive keeps the stored anchor next to the projected one in the quotes.
    import orchestrator
    from output.posting_policy import PostDecision
    rec = orchestrator._archive_payload(_adapter(), live, [], PostDecision(False, "no-op", 0.0, 0.0),
                                        dry_run=True, post_network="mainnet")
    assert rec["tgt_cc_stored"] == TGT


def test_the_archive_keeps_each_quotes_breakdown():
    """The chain gets the sum; the archive keeps the named parts that add up
    to it, the composition mode and the baseRate the premium sits on, per
    tenor, so a breakdown page can show why a side posted what it did."""
    import orchestrator
    from output.posting_policy import PostDecision
    ad = _adapter()
    live = MorphoLiveState(u_incept=0.9039, tgt_cc=TGT,
                           base_by_tenor={d: _cc_to_rate(TGT, d) for d in TENORS}, base_compounded=True,
                           strike_error=_se(6 * BP, -3 * BP), u_spot=0.9)
    quotes = ad.compute_quotes(live)
    rec = orchestrator._archive_payload(ad, live, quotes, PostDecision(False, "no-op", 0.0, 0.0),
                                        dry_run=True, post_network="mainnet")
    assert [q["tenor_days"] for q in rec["quotes"]] == list(TENORS)
    for q, archived in zip(quotes, rec["quotes"]):
        assert archived["composition"] == "exact-cc"
        assert archived["base_rate"] == q.meta["baseRate"]
        for side, posted in (("up", q.up_premium_apy), ("lo", q.lo_premium_apy)):
            p = archived["parts"][side]
            assert set(p) == {"width", "shift", "clamp"}
            assert sum(p["width"].values()) + sum(p["shift"].values()) + p["clamp"] == pytest.approx(posted, abs=1e-12)
        assert archived["parts"]["up"]["width"]["ring_error"] > 0.0
    import json
    json.dumps(rec)      # the record must serialise as the S3 writer sends it


def test_totals_without_the_last_accrual_fail_the_tick_closed(monkeypatch):
    """No lastUpdate (or one after the block) → the anchor cannot be
    projected; the tick refuses rather than cross-checking a stored anchor."""
    asked = _tick_harness(monkeypatch, lambda w, b, t: _se(0.0))
    for bad in (0, 1_800_000_000 + 1):
        monkeypatch.setattr(A, "read_market_totals", lambda *a, _lu=bad, **kw: MarketTotals(
            total_supply=1e8, total_borrow=8.5e7, available_liquidity=1.5e7, fee=0.0, last_update=_lu))
        with pytest.raises(StrikeErrorUnavailable, match="stored anchor"):
            _adapter().fetch_live_state()
    assert asked == []


def test_an_unreadable_ring_fails_the_tick_closed(monkeypatch):
    def boom(w, b, t):
        raise StrikeErrorUnavailable("no anchor")
    _tick_harness(monkeypatch, boom)
    with pytest.raises(StrikeErrorUnavailable):
        _adapter().fetch_live_state()


def test_the_anchor_drift_leg_runs_at_the_spot_utilization_not_the_24h_state():
    """The contract projects rateAtTarget with the market's totals at the
    block, so the drift leg follows the spot utilization. Utilization held at
    95% all day and dropped to 80% an hour ago: the 24h state says the anchor
    is rising (a bid charge), the spot state says it is now decaying — the
    strike will fall, and the OFFER is the side that needs the protection
    (review on #1486). The band stays on the 24h state."""
    se = _se(0.0)
    steady = _rows(0.95, se)                    # the two states agree: a bid charge
    reversed_ = _rows(0.95, se, u_spot=0.80)    # spot below target: an offer charge
    for d in TENORS:
        w = _w(d * 24)
        drift_spot = TGT * math.expm1(LAMBDA_IRM * _err_from_util(0.80) * 2.0 / HOURS_PER_YEAR)
        assert steady[d]["meta"]["strike_anchor_drift_cc"] > 0.0
        assert steady[d]["meta"]["strike_lo_cc"] > 0.0 and steady[d]["meta"]["strike_up_cc"] == 0.0
        m = reversed_[d]["meta"]
        assert m["strike_u_spot"] == 0.80 and m["strike_x_norm_spot"] == pytest.approx(_err_from_util(0.80))
        assert m["strike_anchor_drift_cc"] == pytest.approx(drift_spot) and drift_spot < 0.0
        assert m["strike_up_cc"] == pytest.approx(-(1.0 - w) * drift_spot) and m["strike_lo_cc"] == 0.0
        # The band and the center are the 24h state's, unchanged by the spot read.
        assert m["x_norm"] == steady[d]["meta"]["x_norm"]
        assert m["parts"]["up"]["width"]["util_tail"] == steady[d]["meta"]["parts"]["up"]["width"]["util_tail"]
        assert m["center_shift_cc"] == steady[d]["meta"]["center_shift_cc"]
    # A strike error without the spot utilization is refused rather than
    # silently keyed on the 24h state.
    base = {d: _cc_to_rate(TGT, d) for d in TENORS}
    for bad in (None, -0.1, 1.5):
        with pytest.raises(ValueError, match="spot utilization"):
            compute_sided_premiums(0.95, TGT, base, TABLE, TENORS, base_compounded=True,
                                   min_width=0.0, strike_error=se, u_spot=bad)


def test_the_tick_reads_the_spot_totals_at_the_anchor_for_the_drift_leg(monkeypatch):
    """One `market()` read at the pinned anchor, in both quorum modes; the
    utilization it carries is the contract's projection input."""
    _tick_harness(monkeypatch, lambda w, b, t: _se(0.0))
    live = _adapter().fetch_live_state()
    assert live.u_spot == pytest.approx(0.85) and live.totals is None     # no gate declared: size not kept
    q = {q.tenor_days: q for q in _adapter().compute_quotes(live)}[30]
    assert q.meta["strike_u_spot"] == pytest.approx(0.85)
    assert q.meta["strike_anchor_drift_cc"] == pytest.approx(
        TGT * math.expm1(LAMBDA_IRM * _err_from_util(0.85) * HEARTBEAT_HOURS / HOURS_PER_YEAR))


def test_a_model_only_live_state_quotes_without_the_term():
    """A live state built without a ring read (tests, replay) carries no
    strike error and prices with the part at zero — no key, no charge."""
    ad = _adapter()
    live = MorphoLiveState(u_incept=0.9039, tgt_cc=TGT,
                           base_by_tenor={d: _cc_to_rate(TGT, d) for d in TENORS}, base_compounded=True)
    for q in ad.compute_quotes(live):
        assert "strike_error_cc" not in q.meta and q.meta["parts"]["up"]["width"]["ring_error"] == 0.0


def test_the_heartbeat_threads_from_the_entry_to_the_horizon():
    from handler import _resolve_entry
    raw = {"modelKey": "morphoCbbtcUsdcBorrow", "tenors": [30, 60], "baseRateOracle": "0x" + "cd" * 20,
           "posting": {"heartbeat_hours": 3}}
    entry = _resolve_entry("mainnet", raw)
    assert entry["posting"].heartbeat_hours == 3
    ad = _adapter(heartbeat_hours=entry["posting"].heartbeat_hours)
    assert ad.heartbeat_hours == 3.0 and _adapter().heartbeat_hours == HEARTBEAT_HOURS
    # The adapter prices off the state the base rates imply, so the base must
    # carry the state (steady at u = 0.92), not sit at the anchor.
    live = MorphoLiveState(u_incept=0.92, tgt_cc=TGT, base_by_tenor=_steady_base(0.92, TGT),
                           base_compounded=True, strike_error=_se(0.0), u_spot=0.92)
    q = {q.tenor_days: q for q in ad.compute_quotes(live)}[90]
    assert q.meta["strike_horizon_hours"] == 3.0
    assert q.meta["strike_anchor_drift_cc"] == pytest.approx(
        TGT * math.expm1(LAMBDA_IRM * q.meta["strike_x_norm_spot"] * 3 / HOURS_PER_YEAR))
    assert q.meta["x_norm"] == pytest.approx(_err_from_util(0.92), abs=0.02)   # implied, drift-corrected
    for bad in (0, -1, float("nan")):
        with pytest.raises(ValueError, match="heartbeat_hours"):
            _adapter(heartbeat_hours=bad)


def test_a_clamped_charge_pages_once_per_ring():
    ad = _adapter()
    live = MorphoLiveState(u_incept=0.9039, tgt_cc=TGT,
                           base_by_tenor={d: _cc_to_rate(TGT, d) for d in TENORS}, base_compounded=True,
                           strike_error=_se(1.0, -1.0), u_spot=0.9)
    quotes = ad.compute_quotes(live)
    assert all(q.meta["strike_error_clamped"] for q in quotes)
    alerts = [a for a in ad.detect_anomalies(live, quotes) if a.kind == "strike_error_clamped"]
    assert len(alerts) == 1 and alerts[0].detail["tenors"] == list(TENORS)
    calm = replace(live, strike_error=_se(2 * BP, -1 * BP))
    assert not [a for a in ad.detect_anomalies(calm, ad.compute_quotes(calm)) if a.kind == "strike_error_clamped"]



# ── the clamp page is sent, and the archive can replay the drift leg ──────────

def test_the_strike_error_clamped_page_is_sent_through_the_generic_channel(monkeypatch):
    """The Morpho sender knew two alert kinds and reported every other kind as
    delivered without sending it — the orchestrator then deduped it for good."""
    from adapter import Alert
    sent = []
    monkeypatch.setattr("adapters.morpho.adapter.notify_error",
                        lambda err, context="": sent.append((str(err), context)) or True)
    ad = A.MorphoAdapter(network="mainnet", oracle="0x0", market_id="0xabc",
                         base_rate_oracle="0x" + "cd" * 20)
    alert = Alert("strike_error_clamped", "range exceeds bound", {"tenors": [30], "ring": "0xr"}, key=("0xr",))
    assert ad.notify_alerts([alert]) is True
    assert sent == [("range exceeds bound", f"{ad.name}: strike_error_clamped")]
    monkeypatch.setattr("adapters.morpho.adapter.notify_error", lambda err, context="": False)
    assert ad.notify_alerts([alert]) is False


def test_the_archive_records_the_spot_utilization_and_the_blend_clamp():
    import orchestrator
    from output.posting_policy import PostDecision
    se = _se(clamped=True)
    live = A.MorphoLiveState(u_incept=0.90, tgt_cc=0.047, u_spot=0.87, strike_error=se)
    ad = A.MorphoAdapter(network="mainnet", oracle="0x0", market_id="0xabc",
                         base_rate_oracle="0x" + "cd" * 20)
    rec = orchestrator._archive_payload(ad, live, [], PostDecision(False, "no-op", 0.0, 0.0),
                                        dry_run=True, post_network="mainnet")
    assert rec["u_spot"] == 0.87
    assert rec["strike_error"]["blend_clamped"] is True
