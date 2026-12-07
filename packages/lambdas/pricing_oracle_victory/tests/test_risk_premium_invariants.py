"""
Property tests for the V1 risk-premium engine invariants — the "assert, don't
ratchet" guards. Sweeps u_incept through the engine under a fixed live IRM and
checks the economic invariants that must hold for any premium table:

  * per-side A5 floor               (up, lo >= FLOOR_PREMIUM)
  * regime monotonicity             (regime⁺ non-decreasing, regime⁻ non-increasing in u)
  * lo continuity at the kink        (re-anchor at x=0 ≡ engine lo there)
  * offer monotone non-decreasing    (no informed-flow pickoff)
  * no band inversion                (offer >= bid)
  * bid monotone up to a documented kink-region notch (era-mix artifact, <= 5bp)
  * re-anchored lo above the kink: bid approximately flat (small upward slope) and
    monotone non-decreasing

Every invariant runs for BOTH engines: the borrow engine (`compute_risk_premium`)
and the supply engine (`compute_supply_risk_premium`, same table loaded with
`side="supply"`, live r0 and reserve factor). The supply map is level-dependent
and quadratic per piece, so none of these properties is inherited from borrow
by construction — each is a separate claim about the supply engine.

The baseRate (tenor bump) is reproduced locally — it is the contract's job, not
risk_premium's, but the quote-level invariants need it. Each side's baseRate is
its own rate: the borrow curve for borrow, `r_b·u·(1−RF)` for supply.
"""
from __future__ import annotations

import math
import sys
from pathlib import Path

import pytest

LAMBDA_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(LAMBDA_DIR))

from models.risk_premium import (  # noqa: E402
    CALIBRATED_TENORS_DAYS,
    FLOOR_PREMIUM,
    TENORS_DAYS,
    compute_risk_premium,
    compute_supply_risk_premium,
    load_premium_table,
    supply_rate,
)

# Fixed live IRM for the sweeps (Aave USDC: r0 = 0) and the reserve factor the
# supply engine consumes (10% since listing).
U_KINK, R0, R1, R2, RF = 0.92, 0.0, 0.04, 0.10, 0.10
YEAR_SEC = 365 * 86400
# Sweep exactly the posted/on-chain tenors so the invariants track production
# (and the 60d bucket can't regress untested). Universal safety invariants
# (floor, no inversion, offer monotone, regime monotone) run on ALL posted
# tenors incl. prior-priced 180/365; the re-anchoring DESIGN invariant
# (flat bid above the kink) runs only on the CALIBRATED tenors — for 180/365
# the larger tenor-bump convexity makes the bid slope up more, which is correct,
# not a violation (see the prior-pricing note in risk_premium.py).
TENORS = TENORS_DAYS
CALIB_TENORS = CALIBRATED_TENORS_DAYS
KINK_NOTCH_TOL = 0.0005   # 5bp — documented below-kink notch waiver
ABOVE_KINK_BAND = 0.007   # 0.7pp — re-anchored bid is ~flat (small bump-convexity slope)


@pytest.fixture(params=["borrow", "supply"], scope="module")
def side(request):
    return request.param


@pytest.fixture(scope="module")
def mu(side):
    return load_premium_table(side=side)


def _rate_cc(u: float, side: str) -> float:
    r_b = (R1 / U_KINK) * min(u, U_KINK) + (R2 / (1.0 - U_KINK)) * max(u - U_KINK, 0.0)
    return supply_rate(u, U_KINK, R0, R1, R2, RF) if side == "supply" else r_b


def _base_rate(u: float, tenor_days: int, side: str) -> float:
    """IndexBaseRateV1 tenor bump: (exp(r·T/YEAR)−1)·YEAR/T, over the side's own rate."""
    r = _rate_cc(u, side)
    if r <= 0.0:
        return r
    t = tenor_days * 86400
    return (math.exp(r * t / YEAR_SEC) - 1.0) * YEAR_SEC / t


def _quote(side: str, u: float, tenor: int, mu: dict, **kw) -> dict:
    """The side's engine at `u` — the one dispatch point for the whole module."""
    if side == "supply":
        return compute_supply_risk_premium(u, U_KINK, R0, R1, R2, RF, tenor, mu, **kw)
    return compute_risk_premium(u, U_KINK, R1, R2, tenor, mu, **kw)


def _grid(lo, hi, step):
    out, u = [], lo
    while u <= hi + 1e-12:
        out.append(u)
        u += step
    return out


def _sweep(side, mu, tenor, lo=0.02, hi=1.0, step=0.0025):
    us, quotes = [], []
    u = lo
    while u <= hi + 1e-9:
        quotes.append(_quote(side, u, tenor, mu))
        us.append(u)
        u += step
    return us, quotes


def _offer_bid(side, us, quotes, tenor):
    offer = [_base_rate(u, tenor, side) + q["up_premium_apy"] for u, q in zip(us, quotes)]
    bid = [max(_base_rate(u, tenor, side) - q["lo_premium_apy"], 0.0) for u, q in zip(us, quotes)]
    return offer, bid


@pytest.mark.parametrize("tenor", TENORS)
def test_per_side_floor(side, mu, tenor):
    _, quotes = _sweep(side, mu, tenor)
    for q in quotes:
        assert q["up_premium_apy"] >= FLOOR_PREMIUM - 1e-12
        assert q["lo_premium_apy"] >= FLOOR_PREMIUM - 1e-12


@pytest.mark.parametrize("tenor", TENORS)
def test_regime_monotone_in_u(side, mu, tenor):
    _, quotes = _sweep(side, mu, tenor)
    pos = [q["regime_pos_apy"] for q in quotes]
    neg = [q["regime_neg_apy"] for q in quotes]
    assert all(b >= a - 1e-12 for a, b in zip(pos, pos[1:])), "regime⁺ must be non-decreasing in u"
    assert all(b <= a + 1e-12 for a, b in zip(neg, neg[1:])), "regime⁻ must be non-increasing in u"


@pytest.mark.parametrize("tenor", TENORS)
def test_lo_continuous_at_kink(side, mu, tenor):
    eps = 1e-5
    lo_below = _quote(side, U_KINK - eps, tenor, mu)["lo_premium_apy"]
    lo_above = _quote(side, U_KINK + eps, tenor, mu)["lo_premium_apy"]
    assert abs(lo_above - lo_below) < 1e-4, f"lo jumps {abs(lo_above-lo_below)*1e4:.1f}bp at U*"


@pytest.mark.parametrize("tenor", TENORS)
def test_offer_monotone_and_no_inversion(side, mu, tenor):
    us, quotes = _sweep(side, mu, tenor)
    offer, bid = _offer_bid(side, us, quotes, tenor)
    assert all(o >= b - 1e-12 for o, b in zip(offer, bid)), "band inverted (offer < bid)"
    assert all(b >= a - 1e-9 for a, b in zip(offer, offer[1:])), "offer must be monotone non-decreasing"


@pytest.mark.parametrize("tenor", TENORS)
def test_bid_monotone_within_kink_notch(side, mu, tenor):
    us, quotes = _sweep(side, mu, tenor)
    _, bid = _offer_bid(side, us, quotes, tenor)
    max_drop = max((a - b for a, b in zip(bid, bid[1:])), default=0.0)
    assert max_drop <= KINK_NOTCH_TOL, f"bid drop {max_drop*1e4:.1f}bp exceeds {KINK_NOTCH_TOL*1e4:.0f}bp waiver"


@pytest.mark.parametrize("tenor", CALIB_TENORS)
def test_bid_approximately_flat_above_kink(side, mu, tenor):
    us, quotes = _sweep(side, mu, tenor)
    _, bid = _offer_bid(side, us, quotes, tenor)
    above = [b for u, b in zip(us, bid) if u > U_KINK + 1e-9]
    assert max(above) - min(above) <= ABOVE_KINK_BAND, "bid above kink not approximately flat"
    assert all(b >= a - 1e-9 for a, b in zip(above, above[1:])), "bid above kink must be non-decreasing"


@pytest.mark.parametrize("tenor", TENORS)
def test_re_anchored_lo_carries_reversion_drift(side, mu, tenor):
    """Above the kink the lo grows with x via the reversion drift (r2·x_norm for
    borrow, g(u) − g(u_kink) for supply), so the lo at u=1 strictly exceeds the
    lo just above the kink (the dispersion floor)."""
    lo_near = _quote(side, U_KINK + 0.005, tenor, mu)["lo_premium_apy"]
    lo_top = _quote(side, 1.0, tenor, mu)["lo_premium_apy"]
    assert lo_top > lo_near, "re-anchored lo should increase with distance above the kink"


# ── below-kink offer re-anchor (crash-side manipulation guard) ────────
# Mirror of the above-kink bid re-anchor. Without it the offer tracks baseRate
# down without limit, so a few hours of supplying into the pool buys a fixed
# rate cheaper than the honest one (+56bp for ~$1k at 90.3% → 85%). The supply
# side is MORE exposed to that crash (the map falls twice), so the guard matters
# more there, not less.
#
# Flatness is EXACT on the production (exact-CC) path. On the fail-open
# apy-approx path the drift is added outside the exp while baseRate is
# tenor-bumped, so a small convexity residual remains that grows with tenor —
# the same effect ABOVE_KINK_BAND already tolerates (at 70bp) for the bid.
BELOW_KINK_BUMP_BAND = 0.0010   # 10bp — covers 7.9bp at 365d on the approx path


def _offer_at(side, mu, u, tenor, exact=True):
    base = _base_rate(u, tenor, side)
    q = _quote(side, u, tenor, mu,
               base_rate=base if exact else None,
               base_compounded=True)
    return base + q["up_premium_apy"]


@pytest.mark.parametrize("tenor", TENORS)
def test_offer_exactly_flat_below_kink(side, mu, tenor):
    """The guard's whole purpose: crashing utilization must not move the offer."""
    offers = [_offer_at(side, mu, u, tenor) for u in _grid(0.05, U_KINK - 1e-9, 0.01)]
    assert max(offers) - min(offers) <= 1e-12, (
        f"offer below the kink spans {(max(offers)-min(offers))*1e4:.4f}bp — not flat"
    )


@pytest.mark.parametrize("tenor", TENORS)
def test_offer_flat_below_kink_on_failopen_path(side, mu, tenor):
    offers = [_offer_at(side, mu, u, tenor, exact=False)
              for u in _grid(0.05, U_KINK - 1e-9, 0.01)]
    assert max(offers) - min(offers) <= BELOW_KINK_BUMP_BAND


@pytest.mark.parametrize("tenor", TENORS)
def test_no_crash_edge_from_any_below_kink_state(side, mu, tenor):
    """Stated as the attacker sees it: from any at/below-kink honest state, no
    crash to any lower state may lower the offer."""
    us = _grid(0.05, U_KINK, 0.01)
    offers = [_offer_at(side, mu, u, tenor) for u in us]
    worst, pair = 0.0, (None, None)
    for h in range(len(us)):
        for m in range(h):
            if offers[h] - offers[m] > worst:
                worst, pair = offers[h] - offers[m], (us[h], us[m])
    assert worst <= 1e-12, (
        f"crash from {pair[0]:.1%} to {pair[1]:.1%} yields {worst*1e4:.2f}bp of edge"
    )


@pytest.mark.parametrize("tenor", TENORS)
def test_up_continuous_at_kink(side, mu, tenor):
    """Drift is zero and dispersion is the engine value at x = 0, so the branches
    must meet — a cliff at U* would itself be manipulable."""
    below = _quote(side, U_KINK - 1e-9, tenor, mu)["up_premium_apy"]
    above = _quote(side, U_KINK + 1e-9, tenor, mu)["up_premium_apy"]
    assert below == pytest.approx(above, abs=1e-8)


@pytest.mark.parametrize("tenor", TENORS)
def test_offer_anchor_only_widens(side, mu, tenor):
    """A manipulation guard must never narrow the spread. `up` is a MAX against
    the engine value, so below the kink it can only grow as baseRate falls —
    which, with a flat offer, means `up` is non-increasing in u."""
    us = _grid(0.05, U_KINK - 1e-9, 0.01)
    ups = [_quote(side, u, tenor, mu,
                  base_rate=_base_rate(u, tenor, side),
                  base_compounded=True)["up_premium_apy"]
           for u in us]
    assert all(b <= a + 1e-12 for a, b in zip(ups, ups[1:])), (
        "up must be non-increasing in u below the kink"
    )
    assert min(ups) >= FLOOR_PREMIUM - 1e-12


@pytest.mark.parametrize("tenor", TENORS)
def test_offer_anchor_flag_matches_behaviour(side, mu, tenor):
    """`offer_reanchored` is the instrumentation hook — it must be true exactly
    when the guard is what set `up`."""
    assert _quote(side, 0.60, tenor, mu)["offer_reanchored"]
    assert not _quote(side, 0.96, tenor, mu)["offer_reanchored"]


# ── reachable-range bound at the kink ─────────────────────────────────
# An inception AT the kink has no excess to lose, so the above-kink channel
# cannot contribute to `lo` there — whatever the blend of the two kink-side
# buckets says. The engine's lo at U* must therefore be exactly the
# below-channel lo quantile plus regime⁻ (then floored), on both engines, and it must
# not exceed what the unbounded blend would have charged.


def _kink_cell(mu, tenor):
    from models.risk_premium import _interp_cell, _monotone_regime, _populated_anchors
    block = mu["buckets"][tenor]
    anchors = _populated_anchors(block, mu["n_min"])
    cell = _interp_cell(0.0, anchors)
    _, regime_neg = _monotone_regime(cell, anchors, 0.0)
    return cell, regime_neg


def _lo_slope_below_at_kink(side):
    s_below = R1 / U_KINK
    if side == "supply":
        return (1.0 - RF) * ((R0 + R1) + U_KINK * s_below)
    return s_below


@pytest.mark.parametrize("tenor", CALIB_TENORS)
def test_lo_at_kink_is_below_channel_only(side, mu, tenor):
    cell, regime_neg = _kink_cell(mu, tenor)
    expected_cc = _lo_slope_below_at_kink(side) * max(0.0, -cell["d_util_below_lo"]) + regime_neg
    expected = max(math.exp(expected_cc) - 1.0, FLOOR_PREMIUM)
    got = _quote(side, U_KINK, tenor, mu)["lo_premium_apy"]
    assert got == pytest.approx(expected, abs=1e-12)


@pytest.mark.parametrize("tenor", CALIB_TENORS)
def test_bound_never_widens_the_kink_bid(side, mu, tenor):
    """The shipped USDC table blends a negative above-channel p05 onto the kink;
    the bound removes it (30/60/90d) and can never add to lo."""
    from models.risk_premium import _sided_dispersion
    cell, regime_neg = _kink_cell(mu, tenor)
    s_below = _lo_slope_below_at_kink(side)
    s_above = (R2 / (1.0 - U_KINK)) if side == "borrow" else (1.0 - RF) * ((R0 + R1) + U_KINK * R2 / (1.0 - U_KINK))
    unbounded = max(math.exp(_sided_dispersion(cell, s_below, s_above, regime_neg, "lo")) - 1.0, FLOOR_PREMIUM)
    got = _quote(side, U_KINK, tenor, mu)["lo_premium_apy"]
    assert got <= unbounded + 1e-12
    if tenor in (30, 60, 90):
        # The blend at x = 0 carries the first above-kink bucket's negative
        # above-channel lo quantile; the bound removes it (the posted lo may
        # still sit on the floor at 30d, so compare the widths, not the quote).
        assert cell["d_util_above_lo"] < 0.0
        bounded_cc = _lo_slope_below_at_kink(side) * max(0.0, -cell["d_util_below_lo"]) + regime_neg
        assert bounded_cc < _sided_dispersion(cell, s_below, s_above, regime_neg, "lo")


# ── the floor follows the kink anchors ────────────────────────────────
# The anchors pin the POSTED side at the kink's posted side. When the floor
# binds at the kink, that side is kinkRate ± floor, so inside the anchor the
# floor itself must carry the base's shortfall — otherwise the posted side
# tracks the base again and the crash (push) edge returns, floor-sized.
# A wide floor makes it bind at the kink on every tenor of either engine.
WIDE_FLOOR = 0.03


@pytest.mark.parametrize("tenor", TENORS)
def test_offer_flat_below_kink_when_floor_binds_at_kink(side, mu, tenor):
    kink_offer = _offer_at(side, mu, U_KINK, tenor)
    at_kink = _quote(side, U_KINK, tenor, mu, min_width=WIDE_FLOOR)
    assert at_kink["up_premium_apy"] == pytest.approx(WIDE_FLOOR, abs=1e-12), "floor must bind at U*"
    for u in _grid(0.05, U_KINK - 1e-9, 0.01):
        q = _quote(side, u, tenor, mu, min_width=WIDE_FLOOR,
                   base_rate=_base_rate(u, tenor, side), base_compounded=True)
        offer = _base_rate(u, tenor, side) + q["up_premium_apy"]
        assert offer == pytest.approx(_base_rate(U_KINK, tenor, side) + WIDE_FLOOR, abs=1e-12), (
            f"offer at u={u:.2f} left the floored kink offer by {(offer - kink_offer)*1e4:.3f}bp"
        )
        assert q["parts"]["up"]["width"]["floor"] > 0.0


@pytest.mark.parametrize("tenor", CALIB_TENORS)
def test_bid_flat_above_kink_when_floor_binds_at_kink(side, mu, tenor):
    """The bid's base is raw, so the pinned bid is kinkRate − floor exactly."""
    at_kink = _quote(side, U_KINK, tenor, mu, min_width=WIDE_FLOOR)
    assert at_kink["lo_premium_apy"] == pytest.approx(WIDE_FLOOR, abs=1e-12), "floor must bind at U*"
    for u in _grid(U_KINK, 1.0, 0.005):
        q = _quote(side, u, tenor, mu, min_width=WIDE_FLOOR,
                   base_rate=_base_rate(u, tenor, side), base_compounded=True)
        bid = _rate_cc(u, side) - q["lo_premium_apy"]
        assert bid == pytest.approx(_rate_cc(U_KINK, side) - WIDE_FLOOR, abs=1e-12), (
            f"bid at u={u:.3f} off the floored kink bid"
        )


@pytest.mark.parametrize("tenor", TENORS)
def test_floor_shortfall_is_zero_where_no_anchor_engages(side, mu, tenor):
    """Below the kink only the offer carries a shortfall, above it only the bid,
    and the posted widths are unchanged wherever the engine clears the floor."""
    below = _quote(side, 0.80, tenor, mu, base_rate=_base_rate(0.80, tenor, side), base_compounded=True)
    above = _quote(side, 0.96, tenor, mu, base_rate=_base_rate(0.96, tenor, side), base_compounded=True)
    assert below["parts"]["lo"]["width"]["floor"] >= 0.0
    assert above["parts"]["up"]["width"]["floor"] >= 0.0
    # Where the engine clears the floor at the kink, the anchored offer clears
    # it everywhere below: the floor part is exactly zero there even though a
    # shortfall exists. (Supply 1d sits under the default floor at the kink.)
    at_kink = _quote(side, U_KINK, tenor, mu)
    if at_kink["parts"]["up"]["width"]["floor"] == 0.0:
        assert below["parts"]["up"]["width"]["floor"] == 0.0
    else:
        assert below["parts"]["up"]["width"]["floor"] > 0.0
