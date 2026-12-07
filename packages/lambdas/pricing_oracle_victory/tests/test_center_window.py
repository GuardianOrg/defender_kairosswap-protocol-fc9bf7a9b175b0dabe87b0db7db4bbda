"""The posted premium's composition — widths, then center shifts, then the
clamp — and the first center shift: a tenor centered on the rate over another
window than the one its market strikes on (`centerWindowHours`).

Mainnet 30d strikes on the 12h ring. The whale's nightly supply pull sits
inside that window for half a day and outside it the other half, so the 30d
baseRate jumps at midnight and the 60d/90d rates (24h rings) barely move.
Centering 30d on the 24h rate posts its pair where a 24h-struck market would
sit: the premium carries `d = rate(24h) − rate(12h)` as `up + d`, `lo − d`.

Every posted side also comes back as named parts that add up to it exactly.
"""

import math
from pathlib import Path

import pytest

import handler
from adapters.aave.adapter import AaveAdapter
from data.aave_live import SECONDS_IN_YEAR, realized_cc_from_indices
from models.irm_transition import Curve, IrmTransition
from models.irm_transition import level_error
from models.risk_premium import (
    FLOOR_PREMIUM,
    compute_risk_premium,
    compute_risk_premiums,
    compute_supply_risk_premium,
    cc_to_rate,
    load_premium_table,
)
from tests.helpers import index_samples_for
from tests.test_base_window import (
    ALL_24H, POOL_CFG, R0, R1, R2, RF, SUPPLY_TENORS, TENORS, U_KINK, WINDOWS,
    _adapter, _engine, _far_end, _irm, _live, _quoted, _stub_reads,
)

TABLE_PATH = Path(__file__).resolve().parents[1] / "models" / "premium_table_aave_mainnet_usdc.json"
from models.risk_premium import SHIFT_PARTS, WIDTH_PARTS
STATES = (0.50, 0.85, 0.90, 0.92, 0.94, 0.97)


@pytest.fixture(scope="module")
def tables():
    return {s: load_premium_table(TABLE_PATH, side=s) for s in ("borrow", "supply")}


def _quote(side, table, u, tenor, **kw):
    if side == "supply":
        return compute_supply_risk_premium(u, U_KINK, R0, R1, R2, rf=RF, tenor_days=tenor,
                                           premium_table=table, **kw)
    return compute_risk_premium(u, U_KINK, R1, R2, tenor_days=tenor, premium_table=table, **kw)


def _steady_base(tenor, base_cc=0.04):
    return cc_to_rate(base_cc, tenor)


def _total(parts: dict) -> float:
    return sum(parts["width"].values()) + sum(parts["shift"].values()) + parts["clamp"]


# ── the breakdown ─────────────────────────────────────────────────────

@pytest.mark.parametrize("side", ["borrow", "supply"])
@pytest.mark.parametrize("u", STATES)
@pytest.mark.parametrize("tenor", TENORS)
@pytest.mark.parametrize("exact", [False, True])
def test_the_parts_add_up_to_the_posted_premium(tables, side, u, tenor, exact):
    """Every named part, in the posted basis, sums to the posted side — on both
    engines, both composition paths, with a curve change and a ring shift in."""
    tr = IrmTransition(old=Curve(u_kink=0.90, r0=R0, r1=0.05, r2=R2),
                       new=Curve(u_kink=U_KINK, r0=R0, r1=R1, r2=R2), w=0.5)
    kw = dict(transition=tr, ring_shift_cc=-0.0012)
    if exact:
        kw.update(base_rate=_steady_base(tenor), base_compounded=True)
    q = _quote(side, tables[side], u, tenor, **kw)
    for s in ("up", "lo"):
        parts = q["parts"][s]
        assert set(parts) == {"width", "shift", "clamp"}
        assert set(parts["width"]) == set(WIDTH_PARTS) and set(parts["shift"]) == set(SHIFT_PARTS)
        assert _total(parts) == pytest.approx(q[f"{s}_premium_apy"], abs=1e-15)
        assert parts["width"]["floor"] >= 0 and parts["width"]["markup"] >= 0 and parts["clamp"] >= 0
        assert parts["width"]["ring_error"] == 0.0          # cancelled, not charged
        assert parts["shift"]["ring"] != 0.0
    assert q["parts"]["up"]["width"]["kink_anchor"] >= 0          # the offer anchor is a max
    # the 180/365 markup default is 0 (the part is there, and zero on every tenor)
    assert q["parts"]["up"]["width"]["markup"] == 0.0 and q["parts"]["lo"]["width"]["markup"] == 0.0
    assert q["parts"]["up"]["shift"]["irm_transition"] == -q["parts"]["lo"]["shift"]["irm_transition"] or exact


def test_the_floor_part_is_what_the_floor_added(tables):
    """Deep below the kink the bid's widths are tiny: the floor part is the lift
    to 50bp. (The offer there is held up by the kink anchor, not the floor.)"""
    q = _quote("borrow", tables["borrow"], 0.50, 30)
    w = q["parts"]["lo"]["width"]
    width = sum(w[k] for k in ("util_tail", "irm_regime", "kink_anchor", "ring_error"))
    assert width < FLOOR_PREMIUM
    assert w["floor"] == pytest.approx(FLOOR_PREMIUM - width)
    assert q["lo_premium_apy"] == FLOOR_PREMIUM
    assert q["parts"]["up"]["width"]["floor"] == 0.0 and q["parts"]["up"]["width"]["kink_anchor"] > 0


def test_the_kink_anchor_part_is_the_anchors_contribution(tables):
    """Below the kink the offer anchor binds (flag set) and its part is the gap
    between the state value and the anchored one; above the kink the bid is a
    replacement, so its part is signed."""
    below = _quote("borrow", tables["borrow"], 0.85, 30)
    assert below["offer_reanchored"] and below["parts"]["up"]["width"]["kink_anchor"] > 0
    assert below["parts"]["lo"]["width"]["kink_anchor"] == 0.0
    above = _quote("borrow", tables["borrow"], 0.95, 30)
    assert not above["offer_reanchored"] and above["parts"]["up"]["width"]["kink_anchor"] == 0.0
    assert above["parts"]["lo"]["width"]["kink_anchor"] != 0.0


def test_the_breakdown_does_not_move_the_posted_number(tables):
    """The refactor is composition-only: with no shift the posted numbers equal
    the original formula's, and every shift and clamp part reads zero."""
    for u in STATES:
        for tenor in TENORS:
            q = _quote("borrow", tables["borrow"], u, tenor)
            assert q["window_shift_cc"] == 0.0 and q["irm_transition_shift_cc"] == 0.0
            for s in ("up", "lo"):
                assert all(v == 0.0 for v in q["parts"][s]["shift"].values())
                assert q["parts"][s]["clamp"] == 0.0
            assert q["up_premium_apy"] >= FLOOR_PREMIUM and q["lo_premium_apy"] >= FLOOR_PREMIUM


def test_a_curve_change_shifts_the_center_by_the_unabsorbed_step(tables):
    """A hike moves both sides up by (1 − w)·step, a cut moves both down; the
    part carries the sign, and the window shift adds to it."""
    old = Curve(u_kink=U_KINK, r0=R0, r1=R1, r2=R2)
    # a 0.5pp slope move: big enough to see, small enough that the bid's discount
    # does not reach the zero clamp (a 2pp hike would, and the bid would stop at 0)
    for new in (Curve(u_kink=U_KINK, r0=R0, r1=0.045, r2=R2), Curve(u_kink=U_KINK, r0=R0, r1=0.035, r2=R2)):
        tr = IrmTransition(old=old, new=new, w=0.25)
        s = level_error(0.90, tr)
        plain = _quote("borrow", tables["borrow"], 0.90, 60)
        moved = _quote("borrow", tables["borrow"], 0.90, 60, transition=tr)
        both = _quote("borrow", tables["borrow"], 0.90, 60, transition=tr, window_shift_cc=0.001)
        assert (s > 0) == (new.r1 > old.r1)
        assert moved["up_premium_apy"] - plain["up_premium_apy"] == pytest.approx(s, abs=1e-15)
        assert plain["lo_premium_apy"] - moved["lo_premium_apy"] == pytest.approx(s, abs=1e-15)
        assert moved["parts"]["up"]["shift"] == {"center": 0.0, "window": 0.0, "ring": 0.0, "irm_transition": s}
        assert both["parts"]["up"]["shift"] == pytest.approx({"center": 0.0, "window": 0.001, "ring": 0.0, "irm_transition": s})
        assert both["up_premium_apy"] - plain["up_premium_apy"] == pytest.approx(s + 0.001, abs=1e-15)


# ── a curve change inside a window must not leak into the shift ───────

def _far_end_at_rates(samples, r_b, r_s, hours):
    """The index sample `hours` before the newest of `samples`, grown at the
    given borrow / supply rates (a window whose average sits partly on an old
    curve has a rate no single utilization produces)."""
    block, liq, var, ts = max(samples, key=lambda s: s[0])
    dt = hours * 3600
    return (block - hours * 300,
            int(liq / math.exp(r_s * dt / SECONDS_IN_YEAR)),
            int(var / math.exp(r_b * dt / SECONDS_IN_YEAR)),
            ts - dt)


def _hike(hours_ago: int, u: float):
    """The live state `hours_ago` after a 0.5pp slope hike at constant
    utilization `u`: the newest samples and the 12h far end sit on the new
    curve (the walk is on it entirely once the hike is 12h old), each window's
    far end carries the blend of old and new its average has absorbed, and
    each window inside which the hike falls carries its transition."""
    old = Curve(u_kink=U_KINK, r0=R0, r1=R1 - 0.005, r2=R2)
    new = Curve(u_kink=U_KINK, r0=R0, r1=R1, r2=R2)           # the live curve
    samples = index_samples_for(u, _irm(), rf=RF)
    ends, transitions = {}, {}
    for hours in (12, 24):
        if hours_ago < hours:
            w = hours_ago / hours                              # fraction absorbed
            transitions[hours] = IrmTransition(old=old, new=new, w=w)
            r_b = w * new.borrow(u) + (1 - w) * old.borrow(u)
            r_s = w * new.supply(u, RF) + (1 - w) * old.supply(u, RF)
            ends[hours] = _far_end_at_rates(samples, r_b, r_s, hours)
        else:
            ends[hours] = _far_end(samples, u, hours)
    live = _live(u, transition=transitions.get(12),
                 transitions={h: tr for h, tr in transitions.items() if h != 12})
    live.index_ends.update(ends)
    return live, new, old


@pytest.mark.parametrize("side", ["borrow", "supply"])
def test_a_curve_change_inside_the_center_window_alone_does_not_shift(side):
    """18h after a hike at constant utilization the 12h strike window is fully
    on the new curve while the 24h center window still holds six hours of the
    old one. The raw window gap reads −(1−w)·step; the 30d quote is priced at
    the 24h state WITH that window's curve correction, +(1−w)·step, so the
    two cancel and the 30d quote is the quiet one — the offer is never
    discounted against an already-correct strike."""
    a = _adapter(windows=WINDOWS, side=side, center_window_hours={30: 24})
    live, new, old = _hike(18, 0.90)
    assert live.transition is None and 24 in live.transitions
    d = a._window_shifts(live)[30]
    if side == "borrow":
        assert d == pytest.approx(-0.25 * (new.borrow(0.90) - old.borrow(0.90)), rel=1e-3)
    q30 = next(q for q in a.compute_quotes(live) if q.tenor_days == 30)
    sh = q30.meta["parts"]["up"]["shift"]
    assert sh["window"] == pytest.approx(d, abs=1e-12)
    assert sh["window"] + sh["irm_transition"] == pytest.approx(0.0, abs=1e-9)
    quiet = _quoted(a, _live2(0.90, 0.90))
    moved = _quoted(a, live)
    for s in ("up", "lo"):
        assert moved[30, s] == pytest.approx(quiet[30, s], abs=1e-9)


@pytest.mark.parametrize("side", ["borrow", "supply"])
def test_a_curve_change_inside_both_windows_centers_on_the_current_curve(side):
    """6h after a hike both windows are stale by different amounts. The 30d
    quote is priced at the 24h state with the 24h correction and translated by
    the raw gap, which lands it exactly where the strike window's own
    correction would: the posted shift total is the 12h window's level error,
    so the 30d center sits on the new curve's rate."""
    a = _adapter(windows=WINDOWS, side=side, center_window_hours={30: 24})
    live, new, old = _hike(6, 0.90)
    assert live.transition is not None and 24 in live.transitions
    q30 = next(q for q in a.compute_quotes(live) if q.tenor_days == 30)
    sh = q30.meta["parts"]["up"]["shift"]
    assert sh["irm_transition"] == pytest.approx(level_error(0.90, live.transitions[24], side=side, rf=RF), abs=1e-12)
    expected = level_error(0.90, live.transition, side=side, rf=RF)
    assert expected > 0
    assert sh["window"] + sh["irm_transition"] == pytest.approx(expected, abs=1e-9)


@pytest.mark.parametrize("side", ["borrow", "supply"])
def test_a_centered_quote_is_the_center_windows_quote_not_a_shifted_strike_quote(side):
    """Below the kink the offer is anchored. Priced at the 12h state and shifted
    by a negative gap, that anchored offer would sit below its anchor. Priced at
    the 24h state the 30d quote (base + premium) is exactly what the 24h-ring
    market quotes, and the strike-side base plus the posted premium lands there."""
    u12, u24 = 0.90, 0.85
    live = _live2(u12, u24)
    a = _adapter(WINDOWS, side=side, center_window_hours=CENTER)
    got = _quoted(a, live)
    on24 = _quoted(_adapter(ALL_24H, side=side), live)
    d = _cc(live, 24, side) - _cc(live, 12, side)
    assert d < 0
    for s_ in ("up", "lo"):
        sign = 1 if s_ == "up" else -1
        assert got[30, s_] == pytest.approx(on24[30, s_] + sign * d, abs=1e-15)
    # the quote in absolute terms equals the 24h-ring quote on both sides
    base12, base24 = _cc(live, 12, side), _cc(live, 24, side)
    assert base12 + got[30, "up"] == pytest.approx(base24 + on24[30, "up"], abs=1e-12)
    assert base12 - got[30, "lo"] == pytest.approx(base24 - on24[30, "lo"], abs=1e-12)
    q30 = next(q for q in a.compute_quotes(live) if q.tenor_days == 30)
    assert q30.meta["base_window_hours"] == 12 and q30.meta["center_window_hours"] == 24


# ── the center shift ──────────────────────────────────────────────────

@pytest.mark.parametrize("side", ["borrow", "supply"])
@pytest.mark.parametrize("u", STATES)
@pytest.mark.parametrize("d", [-0.0030, -0.0005, 0.0005, 0.0030])
def test_a_shift_moves_both_sides_the_same_way(tables, side, u, d):
    """up + d, lo − d, after the floor: a width-only quote and a shifted one
    differ by exactly the shift on each side (raw basis), and nothing else."""
    plain = _quote(side, tables[side], u, 30)
    moved = _quote(side, tables[side], u, 30, window_shift_cc=d)
    assert moved["up_premium_apy"] == pytest.approx(plain["up_premium_apy"] + d, abs=1e-15)
    assert moved["lo_premium_apy"] == pytest.approx(plain["lo_premium_apy"] - d, abs=1e-15)
    assert moved["parts"]["up"]["shift"]["window"] == d and moved["parts"]["lo"]["shift"]["window"] == -d
    for s in ("up", "lo"):
        assert moved["parts"][s]["width"] == plain["parts"][s]["width"]
    assert moved["window_shift_cc"] == d


def test_on_a_bumped_offer_the_shift_is_the_bump_of_the_shifted_delta(tables):
    """Exact path, compounded quote: the offer's shift is bump(cc + d) − bump(cc),
    a hair more than d at long tenors; the bid is raw and moves by exactly d."""
    d = 0.0030
    for tenor in (30, 365):
        kw = dict(base_rate=_steady_base(tenor), base_compounded=True)
        plain = _quote("borrow", tables["borrow"], 0.90, tenor, **kw)
        moved = _quote("borrow", tables["borrow"], 0.90, tenor, window_shift_cc=d, **kw)
        up_shift = moved["up_premium_apy"] - plain["up_premium_apy"]
        assert d < up_shift < d * 1.08                 # ≈ d · e^((base + width) · t)
        assert moved["parts"]["up"]["shift"]["window"] == pytest.approx(up_shift, abs=1e-15)
        assert moved["lo_premium_apy"] - plain["lo_premium_apy"] == pytest.approx(-d, abs=1e-15)
    assert (_quote("borrow", tables["borrow"], 0.90, 365, window_shift_cc=d, base_rate=_steady_base(365), base_compounded=True)["parts"]["up"]["shift"]["window"]
            > _quote("borrow", tables["borrow"], 0.90, 30, window_shift_cc=d, base_rate=_steady_base(30), base_compounded=True)["parts"]["up"]["shift"]["window"])


def test_the_shift_is_applied_after_the_floor_not_absorbed_by_it(tables):
    """At a floored state the discounted side goes BELOW the floor: the floor is
    a width around the shifted center, not a bound on the shift."""
    d = 0.0020
    q = _quote("borrow", tables["borrow"], 0.50, 30, window_shift_cc=d)
    assert q["parts"]["lo"]["width"]["floor"] > 0
    assert q["lo_premium_apy"] == pytest.approx(FLOOR_PREMIUM - d)
    assert q["up_premium_apy"] == pytest.approx(
        _quote("borrow", tables["borrow"], 0.50, 30)["up_premium_apy"] + d)


def test_a_discount_past_zero_is_clamped_and_the_clamp_part_says_so(tables):
    """The oracle refuses a negative premium, so the discounted side stops at
    zero and the clamp part records what was cut; the other side is untouched."""
    d = 0.05
    q = _quote("borrow", tables["borrow"], 0.90, 30, window_shift_cc=d)
    assert q["lo_premium_apy"] == 0.0 and q["parts"]["lo"]["clamp"] > 0
    assert q["parts"]["lo"]["clamp"] == pytest.approx(
        -(sum(q["parts"]["lo"]["width"].values()) + sum(q["parts"]["lo"]["shift"].values())))
    assert q["parts"]["up"]["clamp"] == 0.0
    r = _quote("borrow", tables["borrow"], 0.90, 30, window_shift_cc=-d)
    assert r["up_premium_apy"] == 0.0 and r["parts"]["up"]["clamp"] > 0


def test_a_zero_shift_is_the_default_and_bit_identical(tables):
    for u in STATES:
        a = _quote("borrow", tables["borrow"], u, 60)
        b = _quote("borrow", tables["borrow"], u, 60, window_shift_cc=0.0)
        assert a == b


@pytest.mark.parametrize("bad", [float("nan"), float("inf")])
def test_a_non_finite_shift_is_refused(tables, bad):
    with pytest.raises(ValueError, match="shift 'window' must be finite"):
        _quote("borrow", tables["borrow"], 0.90, 30, window_shift_cc=bad)


def test_the_multi_tenor_wrapper_shifts_only_the_tenors_it_is_given(tables):
    qs = compute_risk_premiums(0.90, U_KINK, R1, R2, premium_table=tables["borrow"],
                               window_shifts={30: 0.001})
    by = {q["tenor_days"]: q for q in qs}
    assert by[30]["window_shift_cc"] == 0.001
    assert all(by[t]["window_shift_cc"] == 0.0 for t in TENORS if t != 30)


# ── the adapter: 30d centered on the 24h rate ──────────────────────────

CENTER = {30: 24}


def _cc(live, hours, side):
    newest = max(live.index_samples, key=lambda s: s[0])
    return realized_cc_from_indices((live.index_ends[hours], newest), side=side)


def _live2(u12, u24=None, **kw):
    """A live state whose 12h window has its own far-end sample, as a shifted
    entry reads it, at the same utilization as the walk's samples."""
    live = _live(u12, u24, **kw)
    samples = live.index_samples
    live.index_ends[12] = _far_end(samples, u12, 12)
    return live


@pytest.mark.parametrize("side", ["borrow", "supply"])
def test_the_declared_tenor_is_shifted_by_the_two_windows_rate_gap(tables, side):
    """30d is priced at the 24h state — the quote a market striking on the 24h
    ring would get — and translated onto the 12h ring by rate(24h) − rate(12h);
    60d/90d (already on 24h) and 1d/180d/365d are what they were."""
    u12, u24 = 0.88, 0.885
    live = _live2(u12, u24)
    a = _adapter(WINDOWS, side=side, center_window_hours=CENTER)
    got = _quoted(a, live)
    plain = _quoted(_adapter(WINDOWS, side=side), live)
    on24 = _quoted(_adapter(ALL_24H, side=side), live)     # 30d struck on the 24h ring
    d = _cc(live, 24, side) - _cc(live, 12, side)
    assert d > 0                                   # the 24h window holds the high hour
    assert got[30, "up"] == pytest.approx(on24[30, "up"] + d, abs=1e-15)
    assert got[30, "lo"] == pytest.approx(on24[30, "lo"] - d, abs=1e-15)
    assert got[30, "up"] != pytest.approx(plain[30, "up"] + d, abs=1e-9)   # not the 12h widths
    for t in TENORS:
        if t != 30:
            assert got[t, "up"] == plain[t, "up"] and got[t, "lo"] == plain[t, "lo"]
    metas = {q.tenor_days: q.meta for q in a.compute_quotes(live)}
    assert metas[30]["center_window_hours"] == 24 and metas[30]["window_shift_cc"] == pytest.approx(d)
    assert all("center_window_hours" not in metas[t] for t in TENORS if t != 30)


def test_the_shift_is_a_measured_number_from_the_indices(tables):
    """Same utilization over both windows → no shift; the 24h window a notch
    higher → a shift of exactly the rate gap, in the same CC unit the strike
    error uses."""
    live = _live2(0.90, 0.90)
    a = _adapter(WINDOWS, center_window_hours=CENTER)
    assert a._window_shifts(live)[30] == pytest.approx(0.0, abs=1e-12)
    live = _live2(0.90, 0.91)
    d = a._window_shifts(live)[30]
    assert d == pytest.approx(_cc(live, 24, "borrow") - _cc(live, 12, "borrow"))
    assert 0 < d < 0.01


def test_a_supply_entry_can_center_on_the_shorter_window(tables):
    """Every supply tenor strikes on 24h; a 30d centered on 12h shifts by the
    opposite gap. The default window needs no extra read."""
    live = _live2(0.88, 0.93)
    a = _adapter(ALL_24H, side="supply", tenors=SUPPLY_TENORS, center_window_hours={30: 12})
    d = _cc(live, 12, "supply") - _cc(live, 24, "supply")
    assert a._window_shifts(live) == pytest.approx({30: d})
    assert d < 0


def test_an_undeclared_entry_is_untouched(tables):
    a = _adapter(WINDOWS)
    live = _live(0.88, 0.93)
    assert a._windows_to_read() == [12, 24]
    assert a._window_shifts(live) == {}
    assert all("center_window_hours" not in q.meta for q in a.compute_quotes(live))
    assert all(q.meta["window_shift_cc"] == 0.0 for q in a.compute_quotes(live))


def test_a_center_window_without_its_far_end_refuses_to_quote():
    """The shift is part of the quote: no 24h sample, no post."""
    a = _adapter(center_window_hours=CENTER)        # 30d on 12h, centered on 24h, nothing else on 24h
    with pytest.raises(ValueError, match="24h rate could not be measured"):
        a.compute_quotes(_live2(0.88))


def test_the_strike_window_takes_its_own_far_end_not_the_walks_oldest_sample():
    """The utilization walk samples hourly from the anchor back 11 hours, so its
    oldest sample is one hour short of the 12h window. A shift must measure the
    12h rate over the full 12h, from its own far-end sample."""
    live = _live(0.88, 0.885)                       # no 12h far end
    a = _adapter(WINDOWS, center_window_hours=CENTER)
    with pytest.raises(ValueError, match="12h rate could not be measured"):
        a._window_shifts(live)
    walk_span = (max(s[3] for s in live.index_samples) - min(s[3] for s in live.index_samples)) / 3600
    assert walk_span == 12                          # the test fixture spans a full 12h; live it is 11
    live.index_ends[12] = _far_end(live.index_samples, 0.87, 12)
    bph = a._dep["blocks_per_hour"]
    assert live.index_ends[12][0] == max(s[0] for s in live.index_samples) - 12 * bph
    d = a._window_shifts(live)[30]
    assert d == pytest.approx(_cc(live, 24, "borrow") - _cc(live, 12, "borrow"))
    assert d != pytest.approx(_cc(live, 24, "borrow") - realized_cc_from_indices(live.index_samples))


def test_a_center_window_nobody_strikes_on_costs_one_extra_read(monkeypatch):
    """30d on 12h centered on 24h, nothing else declared: the default window's
    far end (read by every entry) plus the 24h far end; the curve-change check
    runs for 24h only (the 12h one is the entry's default check)."""
    far_reads, checked = [], []
    anchor = _stub_reads(monkeypatch, far_reads, checked)
    a = _adapter(center_window_hours=CENTER)
    live = a.fetch_live_state(will_write=True)
    bph = a._dep["blocks_per_hour"]
    assert far_reads == [anchor - 12 * bph, anchor - 24 * bph]
    assert set(live.index_ends) == {12, 24}
    assert sorted(checked) == [12, 24] and set(live.transitions) == {24}


def test_a_center_window_another_tenor_strikes_on_costs_nothing_extra(monkeypatch):
    """With 60d/90d already on 24h, the shift adds no read at all."""
    far_reads, checked = [], []
    anchor = _stub_reads(monkeypatch, far_reads, checked)
    a = _adapter(WINDOWS, center_window_hours=CENTER)
    a.fetch_live_state(will_write=True)
    bph = a._dep["blocks_per_hour"]
    assert far_reads == [anchor - 12 * bph, anchor - 24 * bph]


@pytest.mark.parametrize("center, kw, match", [
    ({30: 12}, {}, "already strikes on the 12h window"),
    ({60: 24}, {"windows": WINDOWS}, "already strikes on the 24h window"),
    ({180: 24}, {}, "90d anchor"),
    ({7: 24}, {}, "not one of this entry's tenors"),
    ({30: 48}, {}, "expected one of"),
])
def test_a_bad_declaration_fails_the_entry_at_build(center, kw, match):
    with pytest.raises(ValueError, match=match):
        _adapter(center_window_hours=center, **kw)


def test_the_signal_engine_takes_no_center_declaration():
    with pytest.raises(ValueError, match="utilization engine only"):
        AaveAdapter(network="mainnet", oracle="0x0", market_id="0x" + "ab" * 20,
                    tenors_days=[1], engine="signal", base_rate_oracle="0x" + "cd" * 20,
                    center_window_hours={1: 24})


def test_a_prior_priced_tenor_follows_its_anchors_center():
    a = _adapter(center_window_hours={90: 24})
    assert a.center_hours(180) == a.center_hours(365) == 24
    assert a.center_hours(30) is None


# ── the handler ───────────────────────────────────────────────────────

def _entry(**kw):
    return {"riskPremiumContract": "0x" + "12" * 20, "modelKey": "aaveUsdcBorrow",
            "tenors": list(TENORS), **kw}


def test_the_handler_reads_json_string_keys_into_the_adapter():
    resolved = handler._resolve_entry(
        "mainnet", _entry(baseWindowHours={"60": 24, "90": 24}, centerWindowHours={"30": 24}))
    assert resolved["center_window_hours"] == CENTER
    assert handler._build_adapter(resolved).center_hours(30) == 24


def test_an_entry_without_the_field_resolves_to_no_center():
    assert handler._resolve_entry("mainnet", _entry())["center_window_hours"] == {}


@pytest.mark.parametrize("value, match", [
    ([30], "must be an object"),
    ({"thirty": 24}, "not a tenor in days"),
    ({"30": 24.0}, "whole number of hours"),
    ({"30": 12}, "already strikes on the 12h window"),
    ({"60": 24}, "already strikes on the 24h window"),
    ({"180": 24}, "90d anchor"),
])
def test_a_malformed_field_fails_validation_before_any_rpc(value, match):
    with pytest.raises(ValueError, match=match):
        handler._resolve_entry(
            "mainnet", _entry(baseWindowHours={"60": 24, "90": 24}, centerWindowHours=value))


def test_the_mainnet_usdc_entry_centers_30d_on_the_24h_rate():
    """The shipped schedule: 30d strikes on the 12h ring and is centered on 24h."""
    import json
    for f in ("schedules.prod.json", "schedules.dev.json"):
        doc = json.loads((Path(__file__).resolve().parents[1] / "deploy" / f).read_text())
        entry = next(o for o in doc["chains"]["mainnet"]["oracles"] if o["modelKey"] == "aaveUsdcBorrow")
        assert entry["centerWindowHours"] == {"30": 24}
        assert entry["baseWindowHours"] == {"60": 24, "90": 24}
        # the measured floor (research/imbalance_center floor_edge*): 20 bp on
        # both mainnet 6-bucket borrow entries; needs the oracle bound at 0
        for key in ("aaveUsdcBorrow", "aaveUsdtBorrow"):
            e = next(o for o in doc["chains"]["mainnet"]["oracles"] if o["modelKey"] == key)
            assert e["minWidthBps"] == 20


# ── the floor as a per-entry knob ─────────────────────────────────────

def test_the_default_floor_is_the_module_constant(tables):
    q = _quote("borrow", tables["borrow"], 0.50, 30)
    assert q["min_width"] == FLOOR_PREMIUM
    assert q == _quote("borrow", tables["borrow"], 0.50, 30, min_width=None)


@pytest.mark.parametrize("side", ["borrow", "supply"])
@pytest.mark.parametrize("floor", [0.0, 0.0020, 0.0050, 0.0100])
def test_a_lower_floor_lifts_the_bid_less_and_nothing_else(tables, side, floor):
    """Deep below the kink only the bid is floored: its posted width is
    max(engine width, floor). The offer is held by the anchor at the kink's
    posted offer, so it does not move while the floor sits under the kink's
    engine width, and follows the floor (kinkRate + floor, flat) once the
    floor binds at the kink — the 1% row here."""
    plain = _quote(side, tables[side], 0.50, 30, min_width=0.0)
    q = _quote(side, tables[side], 0.50, 30, min_width=floor)
    assert q["min_width"] == floor
    assert q["lo_premium_apy"] == pytest.approx(max(plain["lo_premium_apy"], floor))
    assert q["parts"]["lo"]["width"]["floor"] == pytest.approx(max(0.0, floor - plain["lo_premium_apy"]))
    at_kink = _quote(side, tables[side], U_KINK, 30, min_width=floor)
    if at_kink["parts"]["up"]["width"]["floor"] == 0.0:
        assert q["up_premium_apy"] == plain["up_premium_apy"]
    else:
        # standalone path: the base is the CC rate itself, so the pinned offer
        # is exactly rate(U*) + floor from any below-kink state
        shortfall = _rate_cc_side(side, U_KINK) - _rate_cc_side(side, 0.50)
        assert q["up_premium_apy"] == pytest.approx(floor + shortfall, abs=1e-12)
        assert q["up_premium_apy"] > plain["up_premium_apy"]


def _rate_cc_side(side, u):
    from models.risk_premium import borrow_rate, supply_rate
    if side == "supply":
        return supply_rate(u, U_KINK, R0, R1, R2, RF)
    return borrow_rate(u, U_KINK, R0, R1, R2)


def test_a_zero_floor_posts_the_bare_width(tables):
    q = _quote("borrow", tables["borrow"], 0.50, 30, min_width=0.0)
    w = q["parts"]["lo"]["width"]
    assert w["floor"] == 0.0 and q["lo_premium_apy"] == pytest.approx(sum(w.values()))
    assert 0 < q["lo_premium_apy"] < FLOOR_PREMIUM


@pytest.mark.parametrize("bad", [-0.0001, 1.0, float("nan"), float("inf")])
def test_a_bad_floor_is_refused(tables, bad):
    with pytest.raises(ValueError, match="min_width"):
        _quote("borrow", tables["borrow"], 0.90, 30, min_width=bad)


def test_the_multi_tenor_wrapper_threads_the_floor(tables):
    qs = compute_risk_premiums(0.50, U_KINK, R1, R2, premium_table=tables["borrow"], min_width=0.002)
    assert all(q["min_width"] == 0.002 for q in qs)
    assert all(q["lo_premium_apy"] >= 0.002 for q in qs)


def test_the_adapter_prices_with_its_floor(tables):
    live = _live(0.50)
    low = _quoted(_adapter(min_width=0.002), live)
    default = _quoted(_adapter(), live)
    assert low[30, "lo"] < default[30, "lo"] == FLOOR_PREMIUM
    assert low[30, "up"] == default[30, "up"]


def test_the_signal_engine_takes_no_floor():
    with pytest.raises(ValueError, match="utilization engine only"):
        AaveAdapter(network="mainnet", oracle="0x0", market_id="0x" + "ab" * 20,
                    tenors_days=[1], engine="signal", base_rate_oracle="0x" + "cd" * 20,
                    min_width=0.002)


def test_the_handler_reads_floor_bps():
    resolved = handler._resolve_entry("mainnet", _entry(minWidthBps=20))
    assert resolved["min_width"] == 0.0020
    assert handler._build_adapter(resolved).min_width == 0.0020
    assert handler._resolve_entry("mainnet", _entry())["min_width"] is None
    assert handler._build_adapter(handler._resolve_entry("mainnet", _entry())).min_width == FLOOR_PREMIUM


@pytest.mark.parametrize("value, match", [
    (-1, "basis points"),
    (10_000, "basis points"),
    ("20", "basis points"),
    (True, "basis points"),
])
def test_a_malformed_floor_fails_validation_before_any_rpc(value, match):
    with pytest.raises(ValueError, match=match):
        handler._resolve_entry("mainnet", _entry(minWidthBps=value))


def test_the_one_day_signal_entry_rejects_the_floor():
    with pytest.raises(ValueError, match="utilization engine only"):
        handler._resolve_entry("mainnet", {
            "riskPremiumContract": "0x" + "12" * 20, "modelKey": "aaveUsdcBorrow1d",
            "tenors": [1], "baseRateOracle": "0x" + "cd" * 20, "minWidthBps": 20})
