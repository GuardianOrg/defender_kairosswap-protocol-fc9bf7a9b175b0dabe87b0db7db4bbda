"""A curve change inside the baseRate's averaging window.

Aave's baseRate is a trailing 12h TWAR, and the Risk Steward can move the IRM
with no vote and no timelock. For one window after a change the published quote
describes a mix of the old and new curves, and the lambda is wrong twice over:

  STATE  — inverting through the live curve returns the wrong utilization, so the
           premium is looked up in the wrong cell.
  LEVEL  — the baseRate itself is stale, and the contract reads it directly, so
           the only place to put the correction is the premium.

These pin both, and pin that they are separate: fixing one does not fix the other.
"""

import math

import pytest

from data.aave_live import IRMParams, _same_curve, _same_rate_state
from models.irm_transition import (
    Curve,
    IrmTransition,
    blended_borrow_rate,
    blended_supply_rate,
    elapsed_fraction,
    level_error,
    transition_widening,
    util_from_blended_rate,
    util_from_blended_supply_rate,
)
from models.risk_premium import (
    borrow_rate,
    util_from_borrow_rate,
    util_from_cc,
    util_from_supply_rate,
)

# Aave USDC regimes 32 → 33 in the calibration panel: slope1 cut 0.05 → 0.04.
OLD = Curve(u_kink=0.92, r0=0.0, r1=0.05, r2=0.10)
NEW = Curve(u_kink=0.92, r0=0.0, r1=0.04, r2=0.10)
# A hike, and one that also moves the kink — the messiest shape.
HIKE = Curve(u_kink=0.90, r0=0.01, r1=0.07, r2=0.30)

RF = 0.10
WS = 12 * 3600.0


# ── the blended inverse ───────────────────────────────────────────────

@pytest.mark.parametrize("w", [0.0, 0.01, 0.25, 0.5, 0.75, 0.99])
@pytest.mark.parametrize("u", [0.0, 0.05, 0.4, 0.85, 0.8999, 0.90, 0.92, 0.9201, 0.96, 1.0])
def test_blended_inverse_round_trips(u, w):
    """Exact, at every `w` and across both kinks — the blend is piecewise-linear
    and strictly increasing, so its inverse is closed-form, not a search."""
    tr = IrmTransition(old=OLD, new=HIKE, w=w)
    r = blended_borrow_rate(u, tr)
    assert util_from_blended_rate(r, tr) == pytest.approx(u, abs=1e-12)


def test_blend_collapses_to_each_curve_at_the_ends():
    """w=0 is the old curve alone; w→1 is the new one. The correction has to
    vanish at the end of the window or it would never stop being applied."""
    u = 0.95
    assert blended_borrow_rate(u, IrmTransition(OLD, HIKE, 0.0)) == pytest.approx(OLD.borrow(u))
    almost = blended_borrow_rate(u, IrmTransition(OLD, HIKE, 0.999999))
    assert almost == pytest.approx(HIKE.borrow(u), rel=1e-5)


def test_entry_time_curve_alone_is_wrong_for_most_of_the_window():
    """The reason we blend instead of just using the pre-change curve: it is
    right only at w=0 and drifts wrong for the rest of the window."""
    u_true = 0.95
    tr = IrmTransition(old=OLD, new=HIKE, w=0.5)
    published = blended_borrow_rate(u_true, tr)
    via_blend = util_from_blended_rate(published, tr)
    via_old = util_from_borrow_rate(published, OLD.u_kink, OLD.r0, OLD.r1, OLD.r2)
    via_new = util_from_borrow_rate(published, NEW.u_kink, NEW.r0, NEW.r1, NEW.r2)
    assert via_blend == pytest.approx(u_true, abs=1e-12)
    assert abs(via_old - u_true) > 1e-3, "entry-time curve should be materially off at w=0.5"
    assert abs(via_new - u_true) > 1e-3, "live curve should be materially off at w=0.5"


def test_inverse_saturates_rather_than_raising():
    tr = IrmTransition(old=OLD, new=HIKE, w=0.3)
    assert util_from_blended_rate(-1.0, tr) == 0.0
    assert util_from_blended_rate(99.0, tr) == 1.0


# ── the blended inverse, supply side ──────────────────────────────────
# Supply is quadratic where borrow is linear, which is why this inverse did not
# exist at first and the supply engine fell back to the live curve. On any
# segment between the two kinks the blend collapses to `A·u + B·u²`, so it is
# closed-form after all.

@pytest.mark.parametrize("w", [0.0, 0.01, 0.25, 0.5, 0.75, 0.99])
@pytest.mark.parametrize("u", [0.05, 0.4, 0.85, 0.8999, 0.90, 0.92, 0.9201, 0.96, 1.0])
@pytest.mark.parametrize("rfs", [(0.10, 0.10), (0.10, 0.30), (0.30, 0.05)])
def test_blended_supply_inverse_round_trips(u, w, rfs):
    """Exact at every `w`, across both kinks, and with the reserve factor moving
    on either side of the change."""
    old_rf, new_rf = rfs
    tr = IrmTransition(old=OLD, new=HIKE, w=w, old_rf=old_rf, new_rf=new_rf)
    r = blended_supply_rate(u, tr, RF)
    assert util_from_blended_supply_rate(r, tr, RF) == pytest.approx(u, abs=1e-12)


def test_supply_blend_collapses_to_each_curve_at_the_ends():
    u = 0.95
    assert blended_supply_rate(u, IrmTransition(OLD, HIKE, 0.0), RF) == pytest.approx(
        OLD.supply(u, RF))
    almost = blended_supply_rate(u, IrmTransition(OLD, HIKE, 0.999999), RF)
    assert almost == pytest.approx(HIKE.supply(u, RF), rel=1e-5)


def test_live_supply_curve_alone_is_materially_wrong_mid_window():
    """The defect this closes. Inverting the live curve put the supply engine
    13pp below the true state just after a change, worth ~80bp on the offer.
    Borrow had been blending since session 5; supply had not."""
    u_true = 0.88
    tr = IrmTransition(old=OLD, new=HIKE, w=0.25)
    published = blended_supply_rate(u_true, tr, RF)
    via_blend = util_from_blended_supply_rate(published, tr, RF)
    via_live = util_from_supply_rate(published, HIKE.u_kink, HIKE.r0, HIKE.r1,
                                     HIKE.r2, RF)
    assert via_blend == pytest.approx(u_true, abs=1e-12)
    assert u_true - via_live > 0.05, "live-curve inversion should sit well below truth"


def test_supply_inverse_saturates_rather_than_raising():
    tr = IrmTransition(old=OLD, new=HIKE, w=0.3)
    assert util_from_blended_supply_rate(-1.0, tr, RF) == 0.0
    assert util_from_blended_supply_rate(99.0, tr, RF) == 1.0


def test_both_sides_of_a_transition_recover_the_same_true_state():
    """One pool, one utilization. The two sides invert different published
    quantities through different maps and must still agree — this is the
    property that was broken while only borrow blended."""
    u_true = 0.935
    tr = IrmTransition(old=OLD, new=HIKE, w=0.4)
    ub = util_from_cc(blended_borrow_rate(u_true, tr), HIKE.u_kink, HIKE.r0,
                      HIKE.r1, HIKE.r2, side="borrow", transition=tr)
    us = util_from_cc(blended_supply_rate(u_true, tr, RF), HIKE.u_kink, HIKE.r0,
                      HIKE.r1, HIKE.r2, side="supply", rf=RF, transition=tr)
    assert ub == pytest.approx(u_true, abs=1e-12)
    assert us == pytest.approx(u_true, abs=1e-12)


# ── the whole governance surface, both sides ──────────────────────────
# Five things governance can move, and they compose. A blend that handled the
# slopes but not the kink (or not RF) would look correct in every hand-picked
# example and be wrong exactly when two parameters move together — which is what
# a real Risk Steward action tends to look like.

_LIVE = Curve(u_kink=0.92, r0=0.0, r1=0.04, r2=0.10)
_CHANGES = [
    ("r0", Curve(u_kink=0.92, r0=0.02, r1=0.04, r2=0.10), 0.10),
    ("r1 hike", Curve(u_kink=0.92, r0=0.0, r1=0.055, r2=0.10), 0.10),
    ("r1 cut", Curve(u_kink=0.92, r0=0.0, r1=0.025, r2=0.10), 0.10),
    ("r2", Curve(u_kink=0.92, r0=0.0, r1=0.04, r2=0.30), 0.10),
    ("kink down", Curve(u_kink=0.90, r0=0.0, r1=0.04, r2=0.10), 0.10),
    ("kink up", Curve(u_kink=0.95, r0=0.0, r1=0.04, r2=0.10), 0.10),
    ("RF only, hike", _LIVE, 0.25),
    ("RF only, cut", _LIVE, 0.02),
    ("r1 + kink + RF", Curve(u_kink=0.88, r0=0.0, r1=0.06, r2=0.10), 0.20),
    ("all four, downward", Curve(u_kink=0.95, r0=0.0, r1=0.02, r2=0.05), 0.02),
]


@pytest.mark.parametrize("side", ["borrow", "supply"])
@pytest.mark.parametrize("name,new,new_rf", _CHANGES)
@pytest.mark.parametrize("u", [0.55, 0.80, 0.88, 0.915, 0.92, 0.94, 0.97, 0.995])
@pytest.mark.parametrize("w", [0.0, 0.1, 0.5, 0.9, 0.99])
def test_every_governance_parameter_inverts_exactly(side, name, new, new_rf, u, w):
    """WIDTH, exhaustively. Whatever moved, whichever side, at any point in the
    window, the published average must invert back to the state that produced
    it."""
    tr = IrmTransition(old=_LIVE, new=new, w=w, old_rf=0.10, new_rf=new_rf)
    published = (blended_supply_rate(u, tr, new_rf) if side == "supply"
                 else blended_borrow_rate(u, tr))
    got = util_from_cc(published, new.u_kink, new.r0, new.r1, new.r2,
                       side=side, rf=new_rf, transition=tr)
    assert got == pytest.approx(u, abs=1e-12)


@pytest.mark.parametrize("side", ["borrow", "supply"])
@pytest.mark.parametrize("name,new,new_rf", _CHANGES)
@pytest.mark.parametrize("u", [0.55, 0.88, 0.94, 0.97])
@pytest.mark.parametrize("w", [0.0, 0.25, 0.5, 0.9])
def test_widening_restores_the_live_rate_for_every_parameter(side, name, new,
                                                             new_rf, u, w):
    """LEVEL, exhaustively. The stale published rate plus the one-sided widening
    must land exactly on the rate the pool is actually paying now."""
    tr = IrmTransition(old=_LIVE, new=new, w=w, old_rf=0.10, new_rf=new_rf)
    add_up, add_lo = transition_widening(u, tr, side=side, rf=new_rf)
    assert add_up == 0.0 or add_lo == 0.0, "the stale quote is generous on ONE side"
    if side == "supply":
        published, live = blended_supply_rate(u, tr, new_rf), new.supply(u, new_rf)
    else:
        published, live = blended_borrow_rate(u, tr), new.borrow(u)
    assert published + add_up - add_lo == pytest.approx(live, abs=1e-15)


def test_a_reserve_factor_move_reaches_supply_and_leaves_borrow_alone():
    """RF is not an IRM parameter and does not touch the borrow rate, so an
    RF-only change must widen supply and do nothing at all to borrow."""
    tr = IrmTransition(old=_LIVE, new=_LIVE, w=0.0, old_rf=0.10, new_rf=0.25)
    assert transition_widening(0.94, tr, side="borrow") == (0.0, 0.0)
    su, sl = transition_widening(0.94, tr, side="supply", rf=0.25)
    assert sl > 0.0 and su == 0.0, "an RF HIKE cuts supply, so the BID is the stale side"


def test_the_two_sides_can_end_up_widening_opposite_sides():
    """A slope hike raises borrow while a simultaneous RF hike cuts supply. The
    correction is computed per side, so borrow widens its offer and supply widens
    its bid in the same tick. A shared sign would be wrong on one of them."""
    hike_and_rf = Curve(u_kink=0.92, r0=0.0, r1=0.055, r2=0.10)
    tr = IrmTransition(old=_LIVE, new=hike_and_rf, w=0.0, old_rf=0.10, new_rf=0.40)
    b_up, b_lo = transition_widening(0.94, tr, side="borrow")
    s_up, s_lo = transition_widening(0.94, tr, side="supply", rf=0.40)
    assert b_up > 0.0 and b_lo == 0.0, "borrow rate rose → its OFFER is stale-cheap"
    assert s_lo > 0.0 and s_up == 0.0, "supply rate fell → its BID is stale-rich"


@pytest.mark.parametrize("u", [0.80, 0.88, 0.915, 0.94, 0.97])
@pytest.mark.parametrize("w", [0.0, 0.5, 0.9])
def test_supply_quote_no_longer_moves_with_the_transition_state(u, w):
    """The quote a correct state produces, versus the quote the shipped path
    produces. Before the blend these differed by up to 76bp on the offer and
    131bp on the bid at w=0; now they are the same number."""
    from models.risk_premium import compute_supply_risk_premiums, load_premium_table
    table = load_premium_table(side="supply")
    tr = IrmTransition(old=OLD, new=HIKE, w=w)
    published = blended_supply_rate(u, tr, RF)
    implied = util_from_cc(published, HIKE.u_kink, HIKE.r0, HIKE.r1, HIKE.r2,
                           side="supply", rf=RF, transition=tr)

    def quote(state):
        q = compute_supply_risk_premiums(
            state, HIKE.u_kink, HIKE.r0, HIKE.r1, HIKE.r2, RF,
            premium_table=table, tenors_days=[90], transition=tr)[0]
        return published + q["up_premium_apy"], published - q["lo_premium_apy"]

    assert quote(implied) == pytest.approx(quote(u), abs=1e-12)


# ── the level correction ──────────────────────────────────────────────

def test_widening_is_one_sided_and_follows_the_direction():
    """A stale baseRate can only be generous on ONE side at a time. Widening the
    other side would overcharge a counterparty the pool is already winning against."""
    u = 0.95
    hike = IrmTransition(old=OLD, new=HIKE, w=0.25)      # HIKE quotes higher at u
    cut = IrmTransition(old=HIKE, new=OLD, w=0.25)
    assert HIKE.borrow(u) > OLD.borrow(u)

    up_h, lo_h = transition_widening(u, hike)
    assert up_h > 0 and lo_h == 0.0, "hike ⇒ baseRate stale-LOW ⇒ widen the offer only"

    up_c, lo_c = transition_widening(u, cut)
    assert lo_c > 0 and up_c == 0.0, "cut ⇒ baseRate stale-HIGH ⇒ widen the bid only"

    assert up_h == pytest.approx(lo_c), "same step, mirrored — same magnitude"


def test_widening_is_exactly_the_unabsorbed_part_of_the_step():
    """`(1-w)·Δ` — not a tuned number. It is what the published average is short by."""
    u = 0.95
    step = HIKE.borrow(u) - OLD.borrow(u)
    for w in (0.0, 0.1, 0.5, 0.9, 0.99):
        tr = IrmTransition(old=OLD, new=HIKE, w=w)
        up, _ = transition_widening(u, tr)
        assert up == pytest.approx((1.0 - w) * step)


def test_widening_decays_to_zero_as_the_window_absorbs_the_change():
    u = 0.95
    ws = [transition_widening(u, IrmTransition(OLD, HIKE, w))[0]
          for w in (0.0, 0.25, 0.5, 0.75, 0.99)]
    assert ws == sorted(ws, reverse=True), "must be monotonically decaying"
    assert ws[-1] == pytest.approx(0.0, abs=2e-3)


def test_widening_restores_the_true_current_rate():
    """The point of the correction: baseRate + widening == the rate that is
    actually live, so a swap entered mid-transition is not priced off stale state."""
    u = 0.95
    for w in (0.0, 0.3, 0.7):
        tr = IrmTransition(old=OLD, new=HIKE, w=w)
        published = blended_borrow_rate(u, tr)
        up, _ = transition_widening(u, tr)
        assert published + up == pytest.approx(HIKE.borrow(u))


def test_supply_side_is_scaled_by_the_map_not_one_for_one():
    """The same curve change lands on the supply rate through u·(1-RF), so the
    supply widening must be smaller than the borrow one — never a copy."""
    u, rf = 0.95, 0.10
    tr = IrmTransition(old=OLD, new=HIKE, w=0.2)
    up_b, _ = transition_widening(u, tr, side="borrow")
    up_s, _ = transition_widening(u, tr, side="supply", rf=rf)
    assert 0 < up_s < up_b
    assert up_s == pytest.approx(up_b * u * (1.0 - rf))


def test_no_transition_is_a_no_op():
    assert transition_widening(0.95, None) == (0.0, 0.0)


# ── elapsed fraction ──────────────────────────────────────────────────

def test_elapsed_fraction_clamps_both_ends():
    assert elapsed_fraction(1000, 1000, WS) == 0.0
    assert elapsed_fraction(1000 + int(WS) // 2, 1000, WS) == pytest.approx(0.5)
    assert elapsed_fraction(1000 + int(WS) * 3, 1000, WS) == 1.0
    assert elapsed_fraction(900, 1000, WS) == 0.0          # clock skew, not a negative w


def test_transition_rejects_a_fully_absorbed_window():
    """w >= 1 means there is nothing left to correct; constructing one would keep
    a dead correction alive forever."""
    with pytest.raises(ValueError):
        IrmTransition(old=OLD, new=NEW, w=1.0)


# ── change detection ──────────────────────────────────────────────────

def _p(uk, r0, r1, r2, addr="0xabc"):
    return IRMParams(u_kink=uk, slope1=r1, slope2=r2, base_rate=r0, irm_address=addr)


def test_curve_identity_ignores_the_strategy_address():
    """Aave has redeployed the strategy contract without changing the numbers.
    A repointing that moves no rate needs no transition handling."""
    a = _p(0.92, 0.0, 0.04, 0.10, "0xAAA")
    b = _p(0.92, 0.0, 0.04, 0.10, "0xBBB")
    assert _same_curve(a, b)
    assert not _same_curve(a, _p(0.92, 0.0, 0.05, 0.10, "0xAAA"))


def test_reserve_factor_counts_as_a_rate_change():
    """RF is not an IRM parameter, so a curve comparison alone is blind to it —
    yet it moves the supply rate. The detection state must include it."""
    curve = _p(0.92, 0.0, 0.04, 0.10)
    assert _same_rate_state((curve, 1000), (curve, 1000))
    assert not _same_rate_state((curve, 1000), (curve, 1500))


@pytest.mark.parametrize("changed", ["curve", "reserve_factor"])
def test_binary_search_finds_the_first_changed_block(changed, monkeypatch):
    from data import aave_live

    CHANGE = 1_000_450
    BEFORE = (_p(0.92, 0.0, 0.04, 0.10), 1000)
    AFTER = ((_p(0.92, 0.0, 0.05, 0.10), 1000) if changed == "curve"
             else (_p(0.92, 0.0, 0.04, 0.10), 1500))

    monkeypatch.setattr(aave_live, "rate_state_at",
                        lambda run, p, dp, a, block: BEFORE if block < CHANGE else AFTER)
    assert aave_live.find_rate_change_block(
        None, "0xpool", "0xdp", "0xasset", 1_000_000, 1_001_000) == CHANGE

    monkeypatch.setattr(aave_live, "rate_state_at", lambda *a, **k: BEFORE)
    assert aave_live.find_rate_change_block(
        None, "0xpool", "0xdp", "0xasset", 1_000_000, 1_001_000) is None


def test_reserve_factor_change_widens_supply_only():
    """An RF hike cuts the supply rate, so the published supply TWAR is stale-HIGH:
    a BUY_FLOATING buyer would be paid too much. Borrow must not move at all."""
    u = 0.95
    same = Curve(u_kink=0.92, r0=0.0, r1=0.04, r2=0.10)
    tr = IrmTransition(old=same, new=same, w=0.25, old_rf=0.10, new_rf=0.25)

    assert transition_widening(u, tr, side="borrow") == (0.0, 0.0)

    up_s, lo_s = transition_widening(u, tr, side="supply", rf=0.25)
    assert up_s == 0.0 and lo_s > 0.0
    expected = 0.75 * (same.supply(u, 0.10) - same.supply(u, 0.25))
    assert lo_s == pytest.approx(expected)


def test_rf_defaults_to_the_live_value_when_it_did_not_move():
    """A transition built without RF fields must price exactly as before."""
    u, rf = 0.95, 0.10
    tr = IrmTransition(old=OLD, new=HIKE, w=0.3)
    explicit = IrmTransition(old=OLD, new=HIKE, w=0.3, old_rf=rf, new_rf=rf)
    assert (transition_widening(u, tr, side="supply", rf=rf)
            == transition_widening(u, explicit, side="supply", rf=rf))


# ── end to end through the engine ─────────────────────────────────────

def test_engine_prices_higher_on_the_stale_side_during_a_hike():
    """The whole point, end to end: mid-transition after a hike the quote's
    center moves up by the un-absorbed step — the offer by that much, and the
    bid down by the same amount (the stale-low baseRate under-pays a
    BUY_FLOATING buyer by exactly that)."""
    from pathlib import Path

    from models.risk_premium import compute_risk_premium, load_premium_table

    T = load_premium_table(Path(__file__).resolve().parents[1] / "models" / "premium_table_aave_mainnet_usdc.json",
                      side="borrow")
    u, tr = 0.95, IrmTransition(old=OLD, new=HIKE, w=0.25)
    kw = dict(u_incept=u, u_kink=HIKE.u_kink, r1=HIKE.r1, r2=HIKE.r2,
              tenor_days=90, premium_table=T)
    plain = compute_risk_premium(**kw)
    corrected = compute_risk_premium(**kw, transition=tr)
    expected_add, _ = transition_widening(u, tr)

    assert corrected["up_premium_apy"] > plain["up_premium_apy"]
    assert corrected["up_premium_apy"] - plain["up_premium_apy"] == pytest.approx(
        expected_add, rel=1e-9)
    assert plain["lo_premium_apy"] - corrected["lo_premium_apy"] == pytest.approx(
        expected_add, rel=1e-9)
    assert corrected["parts"]["up"]["shift"]["irm_transition"] == pytest.approx(expected_add, rel=1e-9)
    assert corrected["irm_transition_shift_cc"] == pytest.approx(expected_add, rel=1e-9)
