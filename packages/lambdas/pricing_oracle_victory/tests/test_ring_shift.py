"""The base-rate ring's lag, cancelled by the utilization engine (the `ring` shift).

The 30/60/90d premiums are added to a ring quote that interpolates its far
boundary between stored samples spaced up to the window apart; a spike inside
that bracket is spread over it and the ring's reading sits off the clean
trailing rate for hours (up to 40 bp on the 12h ring after the nightly supply
pull, 247 bp for a 6h excursion to the curve's top in the auditors'
`ZZInterpSpanLeakLive.t.sol`). The quote is centered on the clean rate over the
strike window, so the premium carries clean minus the ring's own reading at
the anchor block as a center shift (`up + d`, `lo − d`, next to the window
shift): ring plus premium then lands on the center plus the width whatever the
ring's lag at the post, and on a quiet day the shift is zero.

This replaces the one-sided strike error CHARGE the engine carried before,
which guarded the gap as a width on one side and left the all-in rate moving
with the ring. The signal engine and the Morpho engine keep their charge
(`models.signal_premium`, `adapters.morpho`).

One RiskRateOracle serves markets on different rings, so the entry maps each
tenor to its market's base-rate wrapper (`strikeErrorOracles`); the adapter
reads each distinct ring once at the pinned anchor and refuses the tick if any
read fails.
"""
from __future__ import annotations

from pathlib import Path

import pytest
from eth_abi import encode as abi_encode

from adapters.aave.adapter import AaveAdapter, AaveLiveState, validate_strike_error_oracles
from data.aave_live import AavePoolConfig, IRMParams, realized_cc_from_indices
from data.strike_error import (
    RingReading,
    StrikeErrorUnavailable,
    _SEL_BASE_RATE_RING,
    _SEL_DOWNSTREAM,
    _SEL_REALIZED_TWAR,
    _SEL_TWAR_WINDOW,
    read_ring_twar,
)
from data.tenor_oracle import BaseQuote
from handler import _build_adapter, _resolve_entry
from models.risk_premium import (
    SHIFT_PARTS,
    borrow_rate,
    cc_to_rate,
    compute_risk_premium,
    compute_risk_premiums,
    compute_supply_risk_premium,
    load_premium_table,
    norm_util_error,
)
from tests.helpers import index_samples_for
from tests.test_base_window import _far_end

TABLE_PATH = Path(__file__).resolve().parents[1] / "models" / "premium_table_aave_mainnet_usdc.json"
U_KINK, R0, R1, R2 = 0.92, 0.0, 0.04, 0.10
RF = 0.10
TENORS = (1, 30, 60, 90, 180, 365)
BP = 1e-4
WAD = 10**18
# The mainnet USDC wrappers: 30d on the 12h ring, 60d/90d on the 24h ring.
W12 = "0xA02eF38209FDd5AcC6e1e2A35eeEC7FeC98b9a06"
W24 = "0xd27840de3B55d0F6eAf9Ab983B69a2b0447A58ca"
MAP = {30: W12, 60: W24, 90: W24}
WINDOWS = {60: 24, 90: 24}          # the mainnet entry's strike windows …
CENTER = {30: 24}                   # … and its 30d center
POOL_CFG = AavePoolConfig(pool_revision=11, premium_to_protocol=10000,
                          premium_total=5, reserve_factor=int(RF * 10_000))
IRM = IRMParams(u_kink=U_KINK, slope1=R1, slope2=R2, base_rate=R0, irm_address="0x0")
RING12, RING24 = "0x" + "4" * 40, "0x" + "6" * 40


@pytest.fixture(scope="module")
def table():
    return load_premium_table(TABLE_PATH)


def _rr(twar_cc, *, window_h=12, ring=RING12):
    """A RingReading as `read_ring_twar` returns it."""
    return RingReading(ring=ring, window_s=window_h * 3600, twar_cc=twar_cc)


def _adapter(oracles=MAP, tenors=TENORS, **kw):
    return AaveAdapter(network="mainnet", oracle="0x0", market_id="0x" + "ab" * 20,
                       tenors_days=list(tenors), strike_error_oracles=oracles, **kw)


def _mainnet_shape(**kw):
    """The mainnet entry's shape: 60d/90d on 24h, 30d on 12h centered on 24h."""
    return _adapter(base_window_hours=WINDOWS, center_window_hours=CENTER, **kw)


def _live(u=0.90, readings=None, *, u24=None, **kw):
    """A live state with its 12h (and, given `u24`, 24h) window far ends, as a
    utilization entry reads them, at the same utilization as the walk."""
    samples = index_samples_for(u, IRM, rf=RF)
    ends = {12: _far_end(samples, u, 12)}
    if u24 is not None:
        ends[24] = _far_end(samples, u24, 24)
    return AaveLiveState(irm=IRM, u_incept=u, index_samples=samples, index_ends=ends,
                         pool_cfg=POOL_CFG, ring_readings=dict(readings or {}), **kw)


def _clean(live, hours, side="borrow"):
    newest = max(live.index_samples, key=lambda x: x[0])
    return realized_cc_from_indices((live.index_ends[hours], newest), side=side)


def _by_tenor(quotes):
    return {q.tenor_days: q for q in quotes}


# ── in the model: one more center shift ───────────────────────────────

@pytest.mark.parametrize("u", [0.80, 0.90, 0.92, 0.95])
@pytest.mark.parametrize("tenor", [30, 60, 90])
def test_the_model_moves_both_sides_by_the_ring_gap(table, u, tenor):
    """A center shift like the window's: both sides move the same way by exactly
    the gap, after every width and the floor, so no guard absorbs it."""
    plain = compute_risk_premium(u, U_KINK, R1, R2, tenor, premium_table=table)
    shifted = compute_risk_premium(u, U_KINK, R1, R2, tenor, premium_table=table,
                                   ring_shift_cc=25 * BP)
    assert shifted["up_premium_apy"] - plain["up_premium_apy"] == pytest.approx(25 * BP, abs=1e-12)
    assert shifted["lo_premium_apy"] - plain["lo_premium_apy"] == pytest.approx(-25 * BP, abs=1e-12)
    assert shifted["ring_shift_cc"] == 25 * BP
    assert shifted["parts"]["up"]["shift"]["ring"] == pytest.approx(25 * BP)
    assert shifted["parts"]["lo"]["shift"]["ring"] == pytest.approx(-25 * BP)
    for k in ("x_norm", "bucket", "regime_pos_apy", "regime_neg_apy", "offer_reanchored",
              "window_shift_cc", "irm_transition_shift_cc"):
        assert shifted[k] == plain[k]
    assert shifted["parts"]["up"]["width"] == plain["parts"]["up"]["width"]


def test_a_zero_ring_shift_is_the_default_and_bit_identical(table):
    q = compute_risk_premium(0.9, U_KINK, R1, R2, 60, premium_table=table)
    q0 = compute_risk_premium(0.9, U_KINK, R1, R2, 60, premium_table=table, ring_shift_cc=0.0)
    assert q == q0 and q["ring_shift_cc"] == 0.0
    assert "ring" in SHIFT_PARTS and q["parts"]["up"]["shift"]["ring"] == 0.0


def test_the_term_engine_no_longer_charges_a_strike_error(table):
    """The charge is gone from the utilization engine: no argument, no keys, and
    the `ring_error` width is zero on every quote."""
    q = compute_risk_premium(0.9, U_KINK, R1, R2, 60, premium_table=table, ring_shift_cc=30 * BP)
    assert not {k for k in q if k.startswith("strike")}
    assert q["parts"]["up"]["width"]["ring_error"] == q["parts"]["lo"]["width"]["ring_error"] == 0.0
    with pytest.raises(TypeError):
        compute_risk_premium(0.9, U_KINK, R1, R2, 60, premium_table=table, strike_error=None)


def test_the_supply_engine_carries_the_same_shift(table):
    sup = load_premium_table(TABLE_PATH, side="supply")
    plain = compute_supply_risk_premium(0.9, U_KINK, R0, R1, R2, RF, 60, premium_table=sup)
    shifted = compute_supply_risk_premium(0.9, U_KINK, R0, R1, R2, RF, 60, premium_table=sup,
                                          ring_shift_cc=-12 * BP)
    assert shifted["up_premium_apy"] - plain["up_premium_apy"] == pytest.approx(-12 * BP, abs=1e-12)
    assert shifted["lo_premium_apy"] - plain["lo_premium_apy"] == pytest.approx(12 * BP, abs=1e-12)
    assert shifted["ring_shift_cc"] == -12 * BP


def test_the_ring_and_window_shifts_are_one_center_move(table):
    """The two shifts add: the window shift carries the quote from the center
    window's rate to the clean strike-window rate, the ring shift from there to
    the ring's reading. Each is named in the breakdown."""
    plain = compute_risk_premium(0.9, U_KINK, R1, R2, 30, premium_table=table)
    both = compute_risk_premium(0.9, U_KINK, R1, R2, 30, premium_table=table,
                                window_shift_cc=10 * BP, ring_shift_cc=-4 * BP)
    assert both["up_premium_apy"] - plain["up_premium_apy"] == pytest.approx(6 * BP, abs=1e-12)
    assert both["lo_premium_apy"] - plain["lo_premium_apy"] == pytest.approx(-6 * BP, abs=1e-12)
    assert both["parts"]["up"]["shift"] == pytest.approx(
        {"center": 0.0, "window": 10 * BP, "ring": -4 * BP, "irm_transition": 0.0})


def test_the_multi_tenor_wrapper_shifts_only_the_tenors_it_is_given(table):
    qs = {q["tenor_days"]: q for q in compute_risk_premiums(
        0.9, U_KINK, R1, R2, premium_table=table, tenors_days=TENORS, ring_shifts={60: 20 * BP})}
    assert qs[60]["ring_shift_cc"] == 20 * BP
    assert all(qs[t]["ring_shift_cc"] == 0.0 for t in (1, 30, 90, 180, 365))


# ── through the adapter: one ring per tenor ───────────────────────────

def test_each_tenor_is_shifted_by_the_lag_of_the_ring_its_market_strikes_on(table):
    """30d against the 12h ring, 60d/90d against the 24h ring, 180d/365d with
    their 90d anchor, 1d (no live market on this oracle) untouched."""
    live = _live(0.90, u24=0.905)
    c12, c24 = _clean(live, 12), _clean(live, 24)
    readings = {W12.lower(): _rr(c12 + 20 * BP), W24.lower(): _rr(c24 - 5 * BP, window_h=24, ring=RING24)}
    live.ring_readings.update(readings)
    shifted = _by_tenor(_mainnet_shape().compute_quotes(live))
    plain = _by_tenor(_mainnet_shape(oracles=None).compute_quotes(live))
    d = {t: (shifted[t].up_premium_apy - plain[t].up_premium_apy,
             shifted[t].lo_premium_apy - plain[t].lo_premium_apy) for t in TENORS}
    assert d[30] == (pytest.approx(-20 * BP, abs=1e-12), pytest.approx(20 * BP, abs=1e-12))
    assert d[60] == (pytest.approx(5 * BP, abs=1e-12), pytest.approx(-5 * BP, abs=1e-12))
    assert d[90] == pytest.approx(d[60], abs=1e-12)
    assert d[180] == pytest.approx(d[90], abs=1e-12) and d[365] == pytest.approx(d[90], abs=1e-12)
    assert d[1] == (0.0, 0.0) and "ring_twar_cc" not in shifted[1].meta
    m = shifted[30].meta
    assert m["ring_shift_cc"] == pytest.approx(-20 * BP)
    assert m["ring"] == RING12 and m["ring_twar_cc"] == c12 + 20 * BP
    assert m["strike_window_cc"] == pytest.approx(c12)
    assert shifted[60].meta["ring"] == RING24 and shifted[60].meta["strike_window_cc"] == pytest.approx(c24)


@pytest.mark.parametrize("lag_bp", [-10, 0, 15, 40])
def test_ring_plus_premium_lands_on_the_center_whatever_the_lag(table, lag_bp):
    """THE property: the buyer's all-in rate (the ring's quote plus the posted
    premium) is the same number at every lag, and it is the number a market
    struck on a clean ring would get — on the 30d (12h ring, centered on 24h)
    and on 60d/90d (24h ring). Exact composition, as the mainnet entry runs."""
    def quote(lag12, lag24):
        probe = _live(0.90, u24=0.905)
        c12, c24 = _clean(probe, 12), _clean(probe, 24)
        twar = {W12.lower(): c12 + lag12, W24.lower(): c24 + lag24}
        a = _mainnet_shape()
        # The wrappers' own baseRate(T): the ring's reading bumped to the tenor.
        live = _live(0.90, u24=0.905, readings={
            W12.lower(): _rr(twar[W12.lower()]),
            W24.lower(): _rr(twar[W24.lower()], window_h=24, ring=RING24),
        }, base_by_tenor={t: cc_to_rate(twar[a.strike_error_oracle(t).lower()], t)
                          for t in TENORS if a.strike_error_oracle(t)},
           base_compounded=True)
        out = {}
        for q in a.compute_quotes(live):
            if q.tenor_days in live.base_by_tenor:
                # BUY_FIXED adds to the bumped tenor quote; BUY_FLOATING's base is
                # the raw ring rate on every convention (`compose_lo`).
                bumped = live.base_by_tenor[q.tenor_days]
                raw = twar[a.strike_error_oracle(q.tenor_days).lower()]
                out[q.tenor_days] = (bumped + q.up_premium_apy, raw - q.lo_premium_apy)
        return out

    clean = quote(0.0, 0.0)
    lagged = quote(lag_bp * BP, lag_bp * BP / 2)
    for t in (30, 60, 90, 180, 365):
        assert lagged[t][0] == pytest.approx(clean[t][0], abs=1e-12), f"{t}d offer"
        assert lagged[t][1] == pytest.approx(clean[t][1], abs=1e-12), f"{t}d bid"


def test_the_state_follows_the_clean_rate_not_the_rings_reading(table):
    """A mapped window takes its utilization from the index reconstruction, so
    a lagging ring moves the center shift and nothing else; an entry with a
    single baseRateOracle and no map still inverts the oracle's own quote."""
    live = _live(0.90, u24=0.905)
    c12 = _clean(live, 12)
    a = _mainnet_shape()
    lagged = _live(0.90, u24=0.905, readings={
        W12.lower(): _rr(c12 + 40 * BP), W24.lower(): _rr(_clean(live, 24), window_h=24, ring=RING24)},
        base_by_tenor={30: cc_to_rate(c12 + 40 * BP, 30)}, base_compounded=True)
    assert a._pricing_util(lagged, window_hours=12) == pytest.approx(0.90, abs=1e-6)
    single = _adapter(oracles=None, base_rate_oracle="0x" + "ee" * 20)
    assert single._pricing_util(lagged, window_hours=12) > 0.91


def test_a_lag_moves_neither_the_widths_nor_the_window_shift(table):
    live = _live(0.90, u24=0.905)
    c12, c24 = _clean(live, 12), _clean(live, 24)
    a = _mainnet_shape()
    quiet = _by_tenor(a.compute_quotes(_live(0.90, u24=0.905, readings={
        W12.lower(): _rr(c12), W24.lower(): _rr(c24, window_h=24, ring=RING24)})))
    spiked = _by_tenor(a.compute_quotes(_live(0.90, u24=0.905, readings={
        W12.lower(): _rr(c12 + 40 * BP), W24.lower(): _rr(c24, window_h=24, ring=RING24)})))
    assert quiet[30].meta["ring_shift_cc"] == pytest.approx(0.0, abs=1e-12)
    assert spiked[30].meta["ring_shift_cc"] == pytest.approx(-40 * BP)
    for side in ("up", "lo"):
        assert spiked[30].meta["parts"][side]["width"] == quiet[30].meta["parts"][side]["width"]
        assert spiked[30].meta["parts"][side]["shift"]["window"] == quiet[30].meta["parts"][side]["shift"]["window"]
        assert spiked[30].meta["parts"][side]["width"]["ring_error"] == 0.0
    assert not {k for k in spiked[30].meta if k.startswith("strike_error")}
    assert not [x for x in a.detect_anomalies(live, list(spiked.values()))
                if x.kind == "strike_error_clamped"]


def test_a_mapped_tenor_without_its_ring_reading_refuses_to_price():
    live = _live(0.90, u24=0.905, readings={W24.lower(): _rr(0.04, window_h=24, ring=RING24)})
    with pytest.raises(ValueError, match="refusing to price"):
        _mainnet_shape().compute_quotes(live)
    # An entry without the map has nothing to read and prices as before.
    assert _mainnet_shape(oracles=None).compute_quotes(_live(0.90, u24=0.905))


def test_the_archive_keeps_the_ring_reading_and_the_shift_per_quote():
    """The on-chain number is the sum only; the run archive carries each ring's
    reading and, per quote, both center shifts and what the ring shift was
    measured from, so the shift replays from the archive without the chain."""
    import orchestrator
    from output.posting_policy import PostDecision
    live = _live(0.90, u24=0.905)
    c12, c24 = _clean(live, 12), _clean(live, 24)
    live = _live(0.90, u24=0.905, readings={
        W12.lower(): _rr(c12 + 30 * BP), W24.lower(): _rr(c24, window_h=24, ring=RING24)})
    a = _mainnet_shape()
    quotes = a.compute_quotes(live)
    rec = orchestrator._archive_payload(a, live, quotes, PostDecision(False, "no-op", 0.0, 0.0),
                                        dry_run=True, post_network="mainnet")
    assert rec["ring_readings"] == {
        W12.lower(): {"ring": RING12, "window_s": 43_200, "twar_cc": c12 + 30 * BP},
        W24.lower(): {"ring": RING24, "window_s": 86_400, "twar_cc": c24},
    }
    assert "strike_errors" not in rec and rec["strike_error"] is None
    by = {q["tenor_days"]: q for q in rec["quotes"]}
    assert by[30]["ring"] == RING12 and by[30]["ring_twar_cc"] == c12 + 30 * BP
    assert by[30]["strike_window_cc"] == pytest.approx(c12)
    assert by[30]["ring_shift_cc"] == pytest.approx(-30 * BP)
    assert by[30]["window_shift_cc"] == pytest.approx(c24 - c12)
    assert by[30]["parts"]["lo"]["shift"]["ring"] == pytest.approx(30 * BP)
    assert by[60]["ring"] == RING24 and by[60]["ring_shift_cc"] == pytest.approx(0.0, abs=1e-12)
    assert "ring" not in by[1] and by[1]["window_shift_cc"] == 0.0


# ── the read: one per distinct ring, part of the quote ────────────────

def _fetch_harness(monkeypatch, ring_reads):
    """Stub every chain read a utilization market makes except the ring reading,
    which `ring_reads(wrapper)` answers; returns the list of wrappers asked."""
    asked = []

    class _Anchor:
        number, block_hash, timestamp = 21_000_000, "0xabc", 1_800_000_000

    class _Reader:
        label, anchor = "2-of-2", _Anchor()

        def __init__(self, *a, **kw):
            pass

        def run(self, calls):
            return [b""] * len(calls)

    class _U:
        u_incept, samples = 0.90, ((21_000_000, 10**18, 10**17),)
        index_samples = index_samples_for(0.90, IRM, rf=RF)

    def _read(run, wrapper, *, block):
        asked.append((wrapper, block))
        return ring_reads(wrapper)

    monkeypatch.setenv("RPC_QUORUM_MODE", "require")
    monkeypatch.setattr("adapters.aave.adapter.QuorumReader", _Reader)
    monkeypatch.setattr("adapters.aave.adapter.read_ring_twar", _read)
    for name, ret in (("read_irm_params", IRM), ("read_pool_config", POOL_CFG),
                      ("read_u_incept", _U())):
        monkeypatch.setattr(f"adapters.aave.adapter.{name}", lambda *a, _r=ret, **kw: _r)
    monkeypatch.setattr(AaveAdapter, "_detect_transition", lambda self, *a, **kw: None)
    # The far-end index reads (test_base_window owns them).
    monkeypatch.setattr("adapters.aave.adapter.read_index_sample",
                        lambda run, dp, asset, far, *a, **kw: _far_end(
                            _U.index_samples, 0.90, round((21_000_000 - far) / 300)))
    return asked


def test_the_tick_reads_each_distinct_ring_once_at_the_pinned_anchor(monkeypatch):
    asked = _fetch_harness(monkeypatch, lambda w: _rr(0.04, window_h=12))
    live = _adapter().fetch_live_state(will_write=True)
    assert [w for w, _ in asked] == sorted({W12.lower(), W24.lower()})
    assert {b for _, b in asked} == {21_000_000}
    assert set(live.ring_readings) == {W12.lower(), W24.lower()}
    assert live.strike_error is None                              # the signal engine's slot


def test_an_entry_without_the_map_issues_no_ring_read(monkeypatch):
    def _boom(w):
        raise AssertionError("a market with no strikeErrorOracles read a ring")
    asked = _fetch_harness(monkeypatch, _boom)
    live = _adapter(oracles=None).fetch_live_state(will_write=True)
    assert asked == [] and live.ring_readings == {}


def test_an_unreadable_ring_fails_the_tick_closed(monkeypatch):
    def _flaky(w):
        if w == W24.lower():
            raise StrikeErrorUnavailable("ring 0x…: realizedTwar() is invalid")
        return _rr(0.04)
    _fetch_harness(monkeypatch, _flaky)
    with pytest.raises(StrikeErrorUnavailable):
        _adapter().fetch_live_state(will_write=True)


def test_a_ring_on_another_window_than_the_tenors_state_fails_the_tick(monkeypatch):
    """The map and `baseWindowHours` must agree: a 60d priced off a 12h state
    (no declaration) but mapped to a 24h ring would cancel one market's lag
    against another's rate."""
    _fetch_harness(monkeypatch, lambda w: _rr(0.04, window_h=24 if w == W24.lower() else 12))
    with pytest.raises(RuntimeError, match="disagree"):
        _adapter().fetch_live_state(will_write=True)
    ok = _adapter(base_window_hours=WINDOWS)
    assert set(ok.fetch_live_state(will_write=True).ring_readings) == {W12.lower(), W24.lower()}


def test_the_fetched_state_prices_the_shift_off_the_reads(monkeypatch):
    """End to end through fetch_live_state: the shift is the clean strike-window
    rate from the far-end samples minus the ring's reading."""
    _fetch_harness(monkeypatch, lambda w: _rr(0.05, window_h=24 if w == W24.lower() else 12))
    a = _mainnet_shape()
    live = a.fetch_live_state(will_write=True)
    by = _by_tenor(a.compute_quotes(live))
    assert by[30].meta["ring_shift_cc"] == pytest.approx(_clean(live, 12) - 0.05)
    assert by[60].meta["ring_shift_cc"] == pytest.approx(_clean(live, 24) - 0.05)


def _sel_of(call) -> bytes:
    return bytes.fromhex(call.data[2:10])


def test_the_reader_takes_the_rings_own_number_in_four_calls():
    """downstream → baseRateRing → (twarWindowSec, realizedTwar): no observations,
    no reconstruction — the strike's own number, decoded as the contract returns it."""
    ring, raw = "0x" + "7" * 40, "0x" + "8" * 40
    seen = []

    def run(calls):
        seen.append([(c.to.lower(), _sel_of(c)) for c in calls])
        out = []
        for c in calls:
            if _sel_of(c) == _SEL_DOWNSTREAM:
                out.append(abi_encode(["address"], [raw]))
            elif _sel_of(c) == _SEL_BASE_RATE_RING:
                out.append(abi_encode(["address"], [ring]))
            elif _sel_of(c) == _SEL_TWAR_WINDOW:
                out.append(abi_encode(["uint256"], [43_200]))
            elif _sel_of(c) == _SEL_REALIZED_TWAR:
                out.append(abi_encode(["int256", "bool"], [int(0.0489 * WAD), True]))
            else:
                raise AssertionError(c.data)
        return out

    rr = read_ring_twar(run, W12, block=26_000_000)
    assert rr == RingReading(ring=ring, window_s=43_200, twar_cc=pytest.approx(0.0489))
    assert [[d for _, d in batch] for batch in seen] == [
        [_SEL_DOWNSTREAM], [_SEL_BASE_RATE_RING], [_SEL_TWAR_WINDOW, _SEL_REALIZED_TWAR]]
    assert seen[0][0][0] == W12.lower() and seen[1][0][0] == raw.lower() and seen[2][0][0] == ring.lower()


@pytest.mark.parametrize("window,ok,match", [
    (43_200, False, "invalid"),
    (0, True, "twarWindowSec"),
])
def test_an_invalid_or_windowless_ring_refuses(window, ok, match):
    def run(calls):
        out = []
        for c in calls:
            if _sel_of(c) in (_SEL_DOWNSTREAM, _SEL_BASE_RATE_RING):
                out.append(abi_encode(["address"], ["0x" + "7" * 40]))
            elif _sel_of(c) == _SEL_TWAR_WINDOW:
                out.append(abi_encode(["uint256"], [window]))
            else:
                out.append(abi_encode(["int256", "bool"], [int(0.04 * WAD), ok]))
        return out
    with pytest.raises(StrikeErrorUnavailable, match=match):
        read_ring_twar(run, W12, block=26_000_000)


# ── the wrappers also serve each tenor's baseRate ─────────────────────
#
# An entry with `baseWindowHours` cannot name a single `baseRateOracle` (one
# address is one window), so without this the term entries composed on the
# standalone approximation for good. Each tenor's base comes from the wrapper
# its market strikes on; a tenor with no wrapper (the 1d bucket) keeps the
# standalone path, and any failure degrades the whole read, fail-open.

def _quote_at(u, *, compounded=True):
    cc = borrow_rate(u, U_KINK, R0, R1, R2)
    return lambda tenors: BaseQuote(
        by_tenor={d: (cc_to_rate(cc, d) if compounded else cc) for d in tenors},
        compounded=compounded)


def _base_reads(monkeypatch, by_wrapper):
    asked = []

    def _read(run, wrapper, tenors):
        asked.append((wrapper, tuple(tenors)))
        return by_wrapper[wrapper](tenors)
    monkeypatch.setattr("adapters.aave.adapter.read_base_rates", _read)
    return asked


def test_each_tenor_composes_on_the_base_its_own_wrapper_serves(monkeypatch):
    _fetch_harness(monkeypatch, lambda w: _rr(0.04, window_h=24 if w == W24.lower() else 12))
    asked = _base_reads(monkeypatch, {W12: _quote_at(0.91), W24: _quote_at(0.93)})
    a = _adapter(base_window_hours=WINDOWS)
    live = a.fetch_live_state(will_write=True)
    assert sorted(asked) == [(W12, (30,)), (W24, (60, 90, 180, 365))]   # one read per wrapper
    assert set(live.base_by_tenor) == {30, 60, 90, 180, 365} and live.base_compounded is True
    by = _by_tenor(a.compute_quotes(live))
    assert by[1].meta["composition"] == "apy-approx"                   # no wrapper → standalone
    assert all(by[d].meta["composition"] == "exact-cc" for d in (30, 60, 90, 180, 365))
    # …while each window's state is the CLEAN rate's (0.90 in this harness),
    # not the ring quote's (0.91 / 0.93): the quote is centered on the clean
    # rate and the ring's lag is cancelled, so the width is keyed off the same
    # state the center describes. The ring's quote serves the composition only.
    assert by[30].meta["x_norm"] == pytest.approx(norm_util_error(0.90, U_KINK), abs=1e-6)
    assert by[60].meta["x_norm"] == pytest.approx(norm_util_error(0.90, U_KINK), abs=1e-6)


def test_a_failed_or_inconsistent_wrapper_read_falls_open_to_the_approximation(monkeypatch):
    _fetch_harness(monkeypatch, lambda w: _rr(0.04, window_h=24 if w == W24.lower() else 12))

    def _boom(tenors):
        raise RuntimeError("tenor baseRate oracle returned isValid=false (stale/cold)")
    _base_reads(monkeypatch, {W12: _quote_at(0.91), W24: _boom})
    a = _adapter(base_window_hours=WINDOWS)
    live = a.fetch_live_state(will_write=True)
    assert live.base_by_tenor is None and live.base_compounded is False
    assert all(q.meta["composition"] == "apy-approx" for q in a.compute_quotes(live))
    # two wrappers in two bases cannot be composed as one vector
    _base_reads(monkeypatch, {W12: _quote_at(0.91), W24: _quote_at(0.93, compounded=False)})
    assert a.fetch_live_state(will_write=True).base_by_tenor is None


def test_a_single_base_rate_oracle_still_wins_and_an_unmapped_entry_reads_none(monkeypatch):
    _fetch_harness(monkeypatch, lambda w: _rr(0.04, window_h=12))

    def _never(tenors):
        raise AssertionError("read a wrapper it should not have")
    asked = _base_reads(monkeypatch, {W12: _never, W24: _never, "0x" + "ee" * 20: _quote_at(0.91)})
    live = _adapter(base_rate_oracle="0x" + "ee" * 20).fetch_live_state(will_write=True)
    assert asked == [("0x" + "ee" * 20, TENORS)]
    assert set(live.base_by_tenor) == set(TENORS)
    asked.clear()
    assert _adapter(oracles=None).fetch_live_state(will_write=True).base_by_tenor is None
    assert asked == []


# ── the entry ─────────────────────────────────────────────────────────

def _entry(**over):
    raw = {"modelKey": "aaveUsdcBorrow", "tenors": list(TENORS),
           "strikeErrorOracles": {"30": W12, "60": W24, "90": W24}}
    raw.update(over)
    return raw


def test_the_entry_maps_each_tenor_to_its_wrapper_and_the_anchors_follow():
    e = _resolve_entry("mainnet", _entry(baseWindowHours={"60": 24, "90": 24}))
    assert e["strike_error_oracles"] == MAP
    a = _build_adapter(e)
    assert a.strike_error_oracle(30) == W12 and a.strike_error_oracle(60) == W24
    assert a.strike_error_oracle(180) == a.strike_error_oracle(365) == W24
    assert a.strike_error_oracle(1) is None
    # Absent → nothing shifted, nothing read: an entry without the map exactly.
    assert _build_adapter(_resolve_entry("mainnet", {"modelKey": "aaveUsdcBorrow",
                                                      "tenors": list(TENORS)})).strike_error_oracles == {}


@pytest.mark.parametrize("over,match", [
    ({"strikeErrorOracles": {"7": W12}}, "not one of this entry's tenors"),
    ({"strikeErrorOracles": {"180": W24}}, "90d anchor"),
    ({"strikeErrorOracles": {"30": "0x123"}}, "not a 0x address"),
    ({"strikeErrorOracles": {"thirty": W12}}, "not a tenor"),
    ({"strikeErrorOracles": [W12]}, "must be an object"),
    ({"modelKey": "aaveUsdcBorrow1d", "tenors": [1], "baseRateOracle": W24,
      "strikeErrorOracles": {"1": W24}}, "baseRateOracle"),
])
def test_a_malformed_map_fails_the_entry_before_any_rpc(over, match):
    with pytest.raises(ValueError, match=match):
        _resolve_entry("mainnet", _entry(**over))


def test_the_validator_is_pure_and_shared_with_the_adapter():
    assert validate_strike_error_oracles(None, TENORS, engine="util_bucket") == {}
    with pytest.raises(ValueError, match="signal"):
        validate_strike_error_oracles({30: W12}, TENORS, engine="signal")
    with pytest.raises(ValueError, match="anchor"):
        AaveAdapter(network="mainnet", oracle="0x0", tenors_days=list(TENORS),
                    strike_error_oracles={365: W24})
