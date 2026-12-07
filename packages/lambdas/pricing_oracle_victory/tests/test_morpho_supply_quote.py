"""Morpho cbBTC/USDC SUPPLY-side pricing — the mirror of tests/test_morpho_quote.py.

The supplier market settles on the #1310 interest-only supply index, i.e. on the
rate r_s = r_b·u·(1−fee). The engine is `compute_sided_premiums(side="supply")`:
the same band construction as borrow, in supply space (unit = tgt_cc·(1−fee),
center = unit·g(err) with g = f·u, kink reference g(0) = U*), read against the
supply band cut on supply-rate paths (schema kairos.premium_table.morpho.supply.v2).

Covers: the artifact (own schema, same panel vintage as the borrow table, loader
fails closed across sides), the CC invariants over a (u × tgt × base) grid, the
kink anchor in supply space, conditional homogeneity, continuity, the u = 1
identity with the borrow engine, the fee scaling, the utilization-collapse tail
(widens the bid, never the offer; no bid floor, the test is the guarantee), the
pin-up stress floor through the supply map, the adapter
plumbing (state from the borrow index, fee live, gate refused), the parked
registry entry, and a golden at the reference state.
"""

from __future__ import annotations

import json
import math
from pathlib import Path

import pytest

import adapters.morpho.adapter as A
from adapter import Quote
from adapters.morpho.adapter import (
    STRESS_ERR_ENGAGE,
    STRESS_HOLD_FRAC,
    STRESS_HOLD_MAX_DAYS,
    TARGET_UTIL,
    MorphoAdapter,
    MorphoLiveState,
    _cc_to_rate,
    _err_from_util,
    _f_curve,
    _g_curve,
    _interp_cell,
    _rate_to_cc,
    _util_from_err,
    _w,
    compute_sided_premiums,
    load_premium_table,
    released_avg_supply_cc,
)
from adapters.morpho.persistence import (
    LAMBDA_IRM,
    MAX_RATE_AT_TARGET,
    MIN_RATE_AT_TARGET,
    anchor_end,
    persistence_avg_cc,
    released_avg_cc,
)
from data.morpho_reads import MarketTotals
from data.tenor_oracle import BaseQuote

TABLE_S = load_premium_table(side="supply")
TABLE_B = load_premium_table()
TENORS = (1, 30, 60, 90, 180, 365)
TGT_CCS = (0.02, 0.0403, 0.07)
US = [i / 100 for i in range(2, 100)] + [0.999]
TOL = 1e-12
C_CURVE = 4.0
MARKET = "0x" + "ab" * 32


SUPPLY_RING_MIN_CC = 1e-4      # MorphoSupplyBaseRateV1.MIN_SUPPLY_CC_WAD


def _steady_base_supply(u, tgt_cc, fee=0.0):
    """The supply ring at steady state, built the way MorphoSupplyBaseRateV1
    (#1310) does: the borrow ring's blend, ccBlend = w(T)·spot + (1−w(T))·target
    with the SUPPLY target rateAtTarget·U*·(1−fee), clamped to
    [MIN_SUPPLY_CC, target·C/U*] (ceiling first), then the charged-basis bump.
    At steady state spot = r_s = tgt·g(err)·(1−fee)."""
    err = _err_from_util(u)
    spot = tgt_cc * (1.0 - fee) * _g_curve(err)
    target = tgt_cc * TARGET_UTIL * (1.0 - fee)
    out = {}
    for d in TENORS:
        w = _w(d * 24)
        cc = w * spot + (1 - w) * target
        cc = min(cc, target * C_CURVE / TARGET_UTIL)
        cc = max(cc, SUPPLY_RING_MIN_CC)
        out[d] = _cc_to_rate(cc, d)
    return out


def _steady_base_borrow(u, tgt_cc):
    err = _err_from_util(u)
    rc = tgt_cc * _f_curve(err)
    out = {}
    for d in TENORS:
        cc = _w(d * 24) * rc + (1 - _w(d * 24)) * tgt_cc
        cc = min(max(cc, tgt_cc / C_CURVE), tgt_cc * C_CURVE)
        out[d] = _cc_to_rate(cc, d)
    return out


def _rows(u, tgt_cc, base=None, fee=0.0, table=TABLE_S, tenors=TENORS):
    base = base if base is not None else _steady_base_supply(u, tgt_cc, fee)
    return {r["tenor_days"]: r for r in compute_sided_premiums(
        u, tgt_cc, base, table, tenors, base_compounded=True, side="supply", fee=fee, min_width=0.0)}


def _rows_borrow(u, tgt_cc, base=None, table=TABLE_B):
    base = base if base is not None else _steady_base_borrow(u, tgt_cc)
    return {r["tenor_days"]: r for r in compute_sided_premiums(
        u, tgt_cc, base, table, TENORS, base_compounded=True, min_width=0.0)}


def _no_floors(monkeypatch):
    """Push both stress gates out of reach (err is in [-1, 1])."""
    monkeypatch.setattr(A, "STRESS_ERR_ENGAGE", 10.0)
    monkeypatch.setattr(A, "STRESS_ERR_FULL", 11.0)


# ── the artifact ─────────────────────────────────────────────────────────────

def test_supply_table_is_its_own_artifact_from_the_same_panel():
    """Own schema and side, same cell layout, and cut from the SAME panel vintage
    as the shipped borrow table (the two bands must describe one history)."""
    assert TABLE_S["schema"] == "kairos.premium_table.morpho.supply.v2"
    assert TABLE_S["side"] == "supply" and TABLE_S["_side"] == "supply"
    assert "side" not in TABLE_B and TABLE_B["_side"] == "borrow"
    assert TABLE_S["source"]["manifest"]["sha256"] == TABLE_B["source"]["manifest"]["sha256"]
    assert TABLE_S["regime_window"] == TABLE_B["regime_window"]
    assert len(TABLE_S["cells"]) == len(TABLE_B["cells"]) == 32    # 4 tenors × 8 buckets
    assert [(c["tenor"], c["bucket"]) for c in TABLE_S["cells"]] == \
        [(c["tenor"], c["bucket"]) for c in TABLE_B["cells"]]
    assert TABLE_S["content_hash"] != TABLE_B["content_hash"]
    for c in TABLE_S["cells"]:
        assert c["total_move_lo"] <= c["total_move_p50"] <= c["total_move_hi"], c


def test_supply_band_is_not_a_rescaled_borrow_band():
    """The reason the supply side needed its own cut: the quantiles the engine
    reads (hi for the offer, lo for the bid) are not a common multiple of the
    borrow ones. The supply map weights the two utilization channels differently
    (~2× the borrow slope below the kink, ~0.94× above), so the band is SHIFTED
    — upward reversion from below the kink is larger in supply space — even
    though its overall width tracks the borrow band's (~0.93× at a common
    level; the above-kink channel dominates the dispersion). Pinned on the
    populated 30d cells. The two shipped tables are now cut at different
    levels (borrow 0.90 with the anchor factor off, supply still 0.95 with the
    factor at 0.5, pending its own scorecard), so only the shape check — the
    spread of the per-cell ratios — survives here; the width comparison needs
    a common level and is not made."""
    hi, lo = [], []
    for cs, cb in zip(TABLE_S["cells"], TABLE_B["cells"]):
        if cs["tenor"] != "30d" or cs["n_episodes"] < 40:
            continue
        hi.append(cs["total_move_hi"] / cb["total_move_hi"])
        lo.append(cs["total_move_lo"] / cb["total_move_lo"])
    assert len(hi) >= 4
    # no common multiple: the ratios spread by more than 30 points (a cell whose
    # borrow quantile sits near zero can flip a ratio's sign, so a spread, not a
    # max/min quotient)
    assert max(hi) - min(hi) > 0.3, hi        # offer-side quantile
    assert max(lo) - min(lo) > 0.3, lo        # bid-side quantile


def test_shipped_tables_carry_their_level_and_anchor_factor():
    """The cbBTC/USDC borrow table is cut at level 0.80 (the 60% two-sided
    interval, the same cut as the Aave tables; 2026-11) with the anchor factor
    retired (k = 0). The supply table keeps 0.95 / k 0.5 until it has its own
    scorecard; the numbers are the pre-reduction ones under the new cell names.
    Every shipped Morpho table carries its level: the cut is a CLI decision
    recorded on the table, the calibrator's default stays the 0.90 scorecard
    value."""
    from models.calibrate_morpho import DEFAULT_LEVEL, K_CONS, TABLE_TENORS
    assert DEFAULT_LEVEL == 0.90 and K_CONS == 0.0
    assert TABLE_B["level"] == 0.80 and TABLE_B["quantiles"] == [0.2, 0.8]
    assert TABLE_B["anchor_conservatism"]["k_cons"] == 0.0
    assert all(f == 1.0 for f in TABLE_B["anchor_conservatism"]["factors"].values())
    assert TABLE_S["level"] == 0.95 and TABLE_S["quantiles"] == [0.05, 0.95]
    assert TABLE_S["anchor_conservatism"]["k_cons"] == 0.5
    for t in (TABLE_B, TABLE_S):
        assert t["tenors"] == list(TABLE_TENORS) == ["1d", "30d", "60d", "90d"]
        assert sorted(t["_by_tenor"]) == ["1d", "30d", "60d", "90d"]


@pytest.mark.parametrize("bad", [None, 0.5, 1.0, 0.05, "0.9", True, float("nan")])
def test_loader_rejects_a_table_without_a_valid_level(tmp_path, bad):
    t = json.loads(json.dumps(TABLE_S))
    if bad is None:
        del t["level"]
    else:
        t["level"] = bad
    p = tmp_path / "t.json"
    p.write_text(json.dumps(t))
    with pytest.raises(ValueError, match="`level` must be a number"):
        load_premium_table(p, side="supply")


def test_loader_fails_closed_across_sides(tmp_path):
    """The borrow loader refuses the supply table and vice versa, and the engine
    refuses a table loaded for the other side."""
    with pytest.raises(ValueError, match="supply"):
        load_premium_table(A._DEFAULT_TABLE_PATH, side="supply")
    with pytest.raises(ValueError, match="borrow"):
        load_premium_table(A._DEFAULT_SUPPLY_TABLE_PATH, side="borrow")
    with pytest.raises(ValueError, match="side must be"):
        load_premium_table(side="staking")
    with pytest.raises(ValueError, match="supply-side table"):
        compute_sided_premiums(0.9, 0.04, _steady_base_supply(0.9, 0.04), TABLE_B, (30,),
                               base_compounded=True, side="supply")
    with pytest.raises(ValueError, match="borrow-side table"):
        compute_sided_premiums(0.9, 0.04, _steady_base_borrow(0.9, 0.04), TABLE_S, (30,),
                               base_compounded=True)
    with pytest.raises(ValueError, match="fee"):
        compute_sided_premiums(0.9, 0.04, _steady_base_supply(0.9, 0.04), TABLE_S, (30,),
                               base_compounded=True, side="supply", fee=1.0)


# ── the map ──────────────────────────────────────────────────────────────────

def test_supply_map_identities():
    """g = f·u: 0 at u=0, U* at the kink, and EQUAL to the borrow curve at u=1
    (every supplied token is borrowed, so supplier income is the borrow rate)."""
    assert _g_curve(_err_from_util(0.0)) == 0.0
    assert _g_curve(0.0) == pytest.approx(TARGET_UTIL, abs=TOL)
    assert _g_curve(_err_from_util(1.0)) == pytest.approx(_f_curve(_err_from_util(1.0)), abs=TOL)
    prev = -1.0
    for u in US:
        g = _g_curve(_err_from_util(u))
        assert g > prev and g <= _f_curve(_err_from_util(u)) + TOL
        prev = g


def test_supply_at_full_utilization_equals_borrow(monkeypatch):
    """At u = 1 the supply rate IS the borrow rate. With the two engines fed the
    same cells (the borrow table relabelled as supply) and the same base, the
    un-floored supply quote equals the borrow quote at u = 1: the center, the
    band and the offer exactly; the bid up to the one term struck at the ANCHOR
    state, where supply is g(0) = U* of borrow's f(0) = 1 — the kink anchor
    references that state, so where it binds the bid differs by exactly
    (1 − U*)·tgt, and where the band alone sets the bid the two are equal. The
    floors carry the same difference: the held segment is identical at u = 1
    and the released segment sits at U*."""
    _no_floors(monkeypatch)
    relabelled = dict(TABLE_B, _side="supply")
    u = 1.0
    for tgt in TGT_CCS:
        base = _steady_base_borrow(u, tgt)          # same base on both sides
        rb = _rows_borrow(u, tgt, base)
        rs = _rows(u, tgt, base, table=relabelled)
        for d in TENORS:
            mb, ms = rb[d]["meta"], rs[d]["meta"]
            assert ms["rate_cc"] == pytest.approx(mb["rate_cc"], abs=TOL)
            assert ms["offer_cc"] == pytest.approx(mb["offer_cc"], abs=TOL), (tgt, d)
            assert rs[d]["up"] == pytest.approx(rb[d]["up"], abs=TOL)
            if ms["bid_cc"] > 0.0:
                gap = mb["bid_cc"] - ms["bid_cc"]
                want = (1.0 - TARGET_UTIL) * tgt if ms["kink_anchor_bound"] else 0.0
                assert gap == pytest.approx(want, abs=TOL), (tgt, d, ms["kink_anchor_bound"])
    monkeypatch.undo()
    # The floors: held segment identical at u = 1, release segment ×U*.
    err1 = _err_from_util(1.0)
    for tgt in TGT_CCS:
        for d in TENORS:
            h = min(STRESS_HOLD_FRAC * d, STRESS_HOLD_MAX_DAYS) / 365.0
            t = d / 365.0
            s, b = released_avg_supply_cc(tgt, err1, h, t), released_avg_cc(tgt, err1, 0.0, h, t)
            assert s <= b + TOL
            if h >= t:
                assert s == pytest.approx(b, abs=TOL)


def test_fee_scales_the_whole_supply_space():
    """A live market fee scales r_s, the band, the kink anchor and the floors
    by (1−fee) together: with the base scaled the same way every CC quote is
    exactly (1−fee) × the fee-0 quote. (fee = 0 on cbBTC/USDC today; this is
    what a governance switch-on does to the quote.)"""
    fee = 0.15
    for tgt in TGT_CCS:
        for u in US[::5]:
            base0 = _steady_base_supply(u, tgt)
            base1 = {d: _cc_to_rate((1 - fee) * _rate_to_cc(b, d), d) for d, b in base0.items()}
            r0, r1 = _rows(u, tgt, base0), _rows(u, tgt, base1, fee=fee)
            for d in TENORS:
                for col in ("rate_cc", "offer_cc", "bid_cc"):
                    assert r1[d]["meta"][col] == pytest.approx((1 - fee) * r0[d]["meta"][col], abs=1e-12)
                assert r1[d]["meta"]["fee"] == fee and r0[d]["meta"]["fee"] == 0.0


# ── invariants over the grid (the borrow suite, in supply space) ─────────────

def test_band_ordering_and_nonneg():
    """offer ≥ baseRate ≥ bid, bid ≥ 0, up/lo ≥ 0 — CC and charged, steady and
    off-steady, with and without a fee."""
    for tgt in TGT_CCS:
        for u in US:
            for mult in (None, 0.3, 1.0, 3.0):
                for fee in (0.0, 0.1):
                    base = None if mult is None else {d: _cc_to_rate(mult * tgt, d) for d in TENORS}
                    for d, r in _rows(u, tgt, base, fee=fee).items():
                        m = r["meta"]
                        assert m["offer_cc"] >= m["base_cc"] - TOL, (u, tgt, mult, fee, d)
                        assert m["base_cc"] >= m["bid_cc"] - TOL, (u, tgt, mult, fee, d)
                        assert m["bid_cc"] >= -TOL
                        assert m["offer"] >= m["baseRate"] - TOL and m["baseRate"] >= m["bid"] - TOL
                        assert r["up"] >= -TOL and r["lo"] >= -TOL
                        assert m["side"] == "supply"


def test_neither_side_bets_on_reversion():
    """offer_cc ≥ r_s ≥ bid_cc in every state: the fixed quote never crosses the
    floating supply rate the LP is currently paying or receiving (M-05, supply)."""
    for tgt in TGT_CCS:
        for u in US:
            rs = tgt * _g_curve(_err_from_util(u))
            for mult in (None, 0.3, 3.0):
                base = None if mult is None else {d: _cc_to_rate(mult * tgt, d) for d in TENORS}
                for d, r in _rows(u, tgt, base).items():
                    m = r["meta"]
                    assert m["rate_cc"] == pytest.approx(rs, abs=TOL)
                    assert m["offer_cc"] >= rs - TOL, ("offer below the held supply rate", u, tgt, mult, d)
                    assert m["bid_cc"] <= rs + TOL, ("bid above the held supply rate", u, tgt, mult, d)


def test_kink_anchor():
    """Walking the pool to the anchor must never hand back a better quote, in
    supply space. Supply flow and borrow flow both move u; the anchor (rateAtTarget)
    is not movable in a block, so the kink anchor is the quote at the anchor
    state, struck at unit·g(0). Same real-quote reference as the borrow test."""
    for tgt in TGT_CCS:
        for mult in (None, 0.3, 3.0):
            base = None if mult is None else {d: _cc_to_rate(mult * tgt, d) for d in TENORS}
            anchor = _rows(TARGET_UTIL, tgt, base)
            for d, ar in anchor.items():
                am = ar["meta"]
                assert am["bid_cc"] < tgt * TARGET_UTIL < am["offer_cc"], (tgt, d)
            for u in US:
                err = _err_from_util(u)
                for d, r in _rows(u, tgt, base).items():
                    m, a = r["meta"], anchor[d]["meta"]
                    if err > 0:
                        assert m["bid_cc"] <= a["bid_cc"] + TOL, ("bid>anchor", u, tgt, mult, d)
                    elif err < 0:
                        assert m["offer_cc"] >= a["offer_cc"] - TOL, ("offer<anchor", u, tgt, mult, d)


def test_cc_homogeneity_conditional():
    """Degree-1 homogeneity in (tgt_cc, base_cc) while the IRM clamp does not
    bind on either scale, for both floors' paths; sub-homogeneous upward once
    it does (the cap is the IRM's own)."""
    for u in US[::4]:
        err = _err_from_util(u)
        for tgt in (0.02, 0.0403):
            for base_mult in (None, 1.6):
                base_ccs = {d: (tgt * _g_curve(err) if base_mult is None else base_mult * tgt)
                            for d in TENORS}
                a = _rows(u, tgt, {d: _cc_to_rate(cc, d) for d, cc in base_ccs.items()})
                for k in (0.5, 1.7, 3.0, 50.0):
                    b = _rows(u, k * tgt, {d: _cc_to_rate(k * cc, d) for d, cc in base_ccs.items()})
                    for d in TENORS:
                        grow = math.exp(LAMBDA_IRM * abs(err) * d / 365.0)
                        ends = (tgt * grow, k * tgt * grow, tgt / grow, k * tgt / grow, tgt, k * tgt)
                        unclamped = (min(ends) >= MIN_RATE_AT_TARGET
                                     and max(ends) <= MAX_RATE_AT_TARGET)
                        if unclamped:
                            for col in ("offer_cc", "bid_cc"):
                                assert abs(b[d]["meta"][col] - k * a[d]["meta"][col]) \
                                    < 1e-9 * max(1.0, k), (u, tgt, k, d, col)
                        elif k >= 1.0:
                            assert b[d]["meta"]["offer_cc"] <= k * a[d]["meta"]["offer_cc"] + 1e-9 * k


def test_continuity():
    """No jump discontinuities in u: |Δquote_cc| ≤ 0.02 + 1.3·|Δrate_cc| + |Δbase_cc|
    on a fine grid, both floors included (their gates ramp from zero)."""
    tgt = math.log1p(0.0403)
    grid = [0.02 + i * (0.979 / 600) for i in range(601)]
    prev = None
    for u in grid:
        cur = _rows(u, tgt)
        if prev:
            for d in TENORS:
                mc, mp = cur[d]["meta"], prev[d]["meta"]
                allowed = (0.02 + 1.3 * abs(mc["rate_cc"] - mp["rate_cc"])
                           + abs(mc["base_cc"] - mp["base_cc"]))
                for col in ("offer_cc", "bid_cc"):
                    step = abs(mc[col] - mp[col])
                    assert step <= allowed, f"{d}d {col} discontinuity at u={u:.4f}: {step:.4f} > {allowed:.4f}"
        prev = cur


def test_borrow_engine_unchanged_by_the_supply_branch():
    """The borrow path multiplies by 1.0 where supply substitutes; every borrow
    meta field is the same object as before and the new fields are inert."""
    tgt = math.log1p(0.0403)
    for u in (0.5, 0.86, 0.9039, 0.96):
        for d, r in _rows_borrow(u, tgt).items():
            m = r["meta"]
            assert m["side"] == "borrow" and m["fee"] == 0.0
            assert m["borrow_cc"] == m["rate_cc"]


# ── the utilization-collapse tail ────────────────────────────────────────────

def test_collapse_tail_widens_the_bid_not_the_offer():
    """The supplier's tail is utilization DOWN: income falls faster than the
    borrow rate below the kink. Against the anchor-state quote (same base, same
    anchor), a collapse state lowers the bid and never lowers the offer — the
    below-kink kink anchor pins the offer at the anchor-state offer while the
    band pulls the bid down, monotonically in the collapse."""
    tgt = math.log1p(0.0438)
    for base_mult in (0.9 * 1.0, 0.7):
        base = {d: _cc_to_rate(base_mult * tgt, d) for d in TENORS}
        anchor = _rows(TARGET_UTIL, tgt, base)
        prev_bid = {d: anchor[d]["meta"]["bid_cc"] for d in TENORS}
        for u in (0.80, 0.72, 0.62, 0.55, 0.50, 0.40, 0.25):
            rows = _rows(u, tgt, base)
            for d in TENORS:
                m, a = rows[d]["meta"], anchor[d]["meta"]
                assert m["offer_cc"] >= a["offer_cc"] - TOL, ("offer narrowed", u, d)
                assert m["bid_cc"] <= a["bid_cc"] + TOL, ("bid not widened", u, d)
                assert m["bid_cc"] <= prev_bid[d] + TOL, ("bid not monotone in the collapse", u, d)
                prev_bid[d] = m["bid_cc"]
                assert m["stress_gate"] == 0.0            # the pin-UP floor is inert here


def test_collapse_tail_bid_sits_below_a_held_collapse():
    """There is no bid floor: this test IS the guarantee that at every state
    past where a mirrored floor would engage (err ≤ −0.35) the bid already sits
    at or below a collapse HELD for min(0.4T, 14d) with the anchor decaying at
    Λ·err, then released to the kink. It held with the bid ramp and it holds
    without it: the supply band's lower quantile in the collapse buckets is
    wide enough on its own. A recut that narrows it surfaces here, not in a
    quote."""
    tgt = math.log1p(0.0438)
    for base_mult in (0.9 * 1.0, 0.7):
        base = {d: _cc_to_rate(base_mult * tgt, d) for d in TENORS}
        for u in (0.55, 0.50, 0.40, 0.25):
            err = _err_from_util(u)
            assert err <= -STRESS_ERR_ENGAGE
            rows = _rows(u, tgt, base)
            for d in TENORS:
                hold = min(STRESS_HOLD_FRAC * d, STRESS_HOLD_MAX_DAYS) / 365.0
                insured = released_avg_supply_cc(tgt, err, hold, d / 365.0)
                assert rows[d]["meta"]["bid_cc"] <= insured + TOL, ("bid above a held collapse", u, d)


def test_offer_floor_covers_a_held_pin_up():
    """The pin-UP floor carries over through the map: for a 10-day pin at 94/96/99%
    on a 30d swap the posted offer covers the model's own realized SUPPLY leg
    (held then released), with the supply ring at the spot supply rate."""
    tgt0 = 0.0759
    for u in (0.94, 0.96, 0.99):
        err = _err_from_util(u)
        base = {30: _cc_to_rate(tgt0 * _g_curve(err), 30)}
        r = compute_sided_premiums(u, tgt0, base, TABLE_S, (30,), base_compounded=True, side="supply")[0]
        realized = _cc_to_rate(released_avg_supply_cc(tgt0, err, 10 / 365, 30 / 365), 30)
        assert r["meta"]["offer"] >= realized - 1e-9, (u, r["meta"]["offer"], realized)
        assert r["meta"]["stress_gate"] > 0.0
    # and inert on the 2025+ history's range (err ≤ 0.35)
    for u in (0.86, 0.90, 0.92, 0.93):
        r = compute_sided_premiums(u, tgt0, {30: _cc_to_rate(tgt0 * _g_curve(_err_from_util(u)), 30)},
                                   TABLE_S, (30,), base_compounded=True, side="supply")[0]
        assert r["meta"]["stress_gate"] == 0.0


def test_released_avg_supply_closed_form_vs_numeric():
    """Held segment yr(s)·f(err)·u_hold, released segment yr_end·U*: closed form
    vs a trapezoid over the same path, incl. clamp crossings."""
    def numeric(yr0, err, h, t, n=20000):
        k = LAMBDA_IRM * err
        u_hold = _util_from_err(err)
        tot = 0.0
        for i in range(n + 1):
            s = t * i / n
            if s <= h:
                v = min(max(yr0 * math.exp(k * s), MIN_RATE_AT_TARGET), MAX_RATE_AT_TARGET) * _f_curve(err) * u_hold
            else:
                v = anchor_end(yr0, err, h) * TARGET_UTIL
            tot += v if 0 < i < n else v / 2.0
        return tot / n
    for yr0 in (0.001, 0.0403, 0.5, 2.0):
        for err in (-1.0, -0.5, -0.35, -0.01, 0.0, 0.01, 0.35, 0.75, 1.0):
            for h, t in ((0.0, 30 / 365), (12 / 365, 30 / 365), (14 / 365, 1.0), (1.0, 1.0)):
                a, num = released_avg_supply_cc(yr0, err, h, t), numeric(yr0, err, h, t)
                assert abs(a - num) <= 2e-4 * max(num, 1e-6), (yr0, err, h, t, a, num)
    # scale-free while unclamped (the supply table's units transfer)
    d1 = released_avg_supply_cc(0.01, 0.4, 12 / 365, 30 / 365) / 0.01
    d2 = released_avg_supply_cc(0.04, 0.4, 12 / 365, 30 / 365) / 0.04
    assert abs(d1 - d2) < 1e-12


def test_both_sides_are_one_mirrored_expression():
    """The supply quote written out: band around unit·g(err) clamped against
    base_cc, the kink anchor at unit·g(0), the pin-up floor on the offer and
    the pin-down mirror on the bid LAST; 180/365 read the 90d cells."""
    from adapters.morpho.adapter import STRESS_ERR_FULL, _cell_tenor_days
    for tgt in (0.02, 0.0403, 0.13):
        for u in US[::3]:
            err = _err_from_util(u)
            unit, kink = tgt, TARGET_UTIL
            rs = unit * _g_curve(err)
            for d, r in _rows(u, tgt).items():
                m = r["meta"]
                cell = _interp_cell(TABLE_S["_by_tenor"], f"{_cell_tenor_days(d)}d", err)
                cell0 = _interp_cell(TABLE_S["_by_tenor"], f"{_cell_tenor_days(d)}d", 0.0)
                hold = min(STRESS_HOLD_FRAC * d, STRESS_HOLD_MAX_DAYS) / 365
                want_offer = max(m["base_cc"], rs + unit * max(0.0, cell["total_move_hi"]))
                if err < 0:
                    want_offer = max(want_offer, unit * (kink + max(0.0, cell0["total_move_hi"])))
                g = min(1.0, max(0.0, (err - STRESS_ERR_ENGAGE) / (STRESS_ERR_FULL - STRESS_ERR_ENGAGE)))
                if g > 0.0:
                    floor = released_avg_supply_cc(tgt, err, hold, d / 365)
                    want_offer += g * max(0.0, floor - want_offer)
                assert abs(m["offer_cc"] - want_offer) < TOL, ("offer", u, tgt, d)

                want_bid = min(m["base_cc"], rs + unit * min(0.0, cell["total_move_lo"]))
                if err > 0:
                    want_bid = min(want_bid, unit * (kink - max(0.0, -cell0["total_move_lo"])))
                want_bid = max(0.0, want_bid)
                g_lo = min(1.0, max(0.0, (-err - STRESS_ERR_ENGAGE) / (STRESS_ERR_FULL - STRESS_ERR_ENGAGE)))
                if g_lo > 0.0:
                    floor_lo = released_avg_supply_cc(tgt, err, hold, d / 365)
                    want_bid -= g_lo * max(0.0, want_bid - floor_lo)
                want_bid = max(0.0, want_bid)
                assert abs(m["bid_cc"] - want_bid) < TOL, ("bid", u, tgt, d)


# ── adapter plumbing ─────────────────────────────────────────────────────────

def _supply_adapter(**kw):
    return MorphoAdapter(network="mainnet", oracle="0x0", market_id=MARKET, side="supply",
                         key="mainnet-morphoCbbtcUsdcSupply", **kw)


def _live_supply(u, tgt, fee=0.0, implied=True, base=None):
    return MorphoLiveState(
        u_incept=u, tgt_cc=tgt, base_by_tenor=base or _steady_base_supply(u, tgt, fee),
        base_compounded=True, implied_u=u if implied else None, fee=fee, twar=(tgt, 86400))


def test_adapter_supply_side_construction():
    ad = _supply_adapter()
    assert ad.side == "supply" and ad.name == "mainnet-morphoCbbtcUsdcSupply"
    assert ad._table["_side"] == "supply"
    with pytest.raises(NotImplementedError, match="'borrow' or 'supply'"):
        MorphoAdapter(network="mainnet", oracle="0x0", market_id=MARKET, side="staking")
    with pytest.raises(ValueError, match="supply"):
        _supply_adapter(table_path=A._DEFAULT_TABLE_PATH)       # wrong side's table
    with pytest.raises(NotImplementedError, match="settlement gate"):
        _supply_adapter(settlement_gate={"token_decimals": 6})
    with pytest.raises(NotImplementedError):
        _supply_adapter().fetch_live_state()                      # no ring yet → fail closed
    borrow = MorphoAdapter(network="mainnet", oracle="0x0", market_id=MARKET)
    assert borrow.side == "borrow" and borrow._table["_side"] == "borrow"


def test_adapter_supply_quotes_use_the_borrow_implied_state_and_the_live_fee():
    ad = _supply_adapter()
    tgt = math.log1p(0.0403)
    quotes = ad.compute_quotes(_live_supply(0.9039, tgt))
    assert [q.tenor_days for q in quotes] == list(TENORS)
    for q in quotes:
        assert isinstance(q, Quote) and q.up_premium_apy >= 0 and q.lo_premium_apy >= 0
        assert q.meta["side"] == "supply" and q.meta["fee"] == 0.0
    want = _rows(0.9039, tgt)
    for q in quotes:
        assert q.up_premium_apy == pytest.approx(want[q.tenor_days]["up"], abs=TOL)
        assert q.lo_premium_apy == pytest.approx(want[q.tenor_days]["lo"], abs=TOL)
    # the fee on the live state reaches the engine
    fee_q = ad.compute_quotes(_live_supply(0.9039, tgt, fee=0.1))
    assert all(q.meta["fee"] == 0.1 for q in fee_q)
    # the sampled mean is a diagnostic only: implied_u is what prices
    shaped = ad.compute_quotes(MorphoLiveState(
        u_incept=0.80, tgt_cc=tgt, base_by_tenor=_steady_base_supply(0.9039, tgt),
        base_compounded=True, implied_u=0.9039))
    for q, w in zip(shaped, quotes):
        assert q.up_premium_apy == w.up_premium_apy and q.lo_premium_apy == w.lo_premium_apy
    # and without it the tick is refused — never the sampled mean, never the ring
    with pytest.raises(ValueError, match="borrow-implied"):
        ad.compute_quotes(_live_supply(0.9039, tgt, implied=False))


class _Anchor:
    number, timestamp = 777, 1_800_000_000


class _FakeReader:
    def __init__(self, *a, **k):
        self.anchor, self.label = None, ""

    def run(self, calls):
        raise AssertionError("read_* are stubbed; run() not expected")


def _stub_supply_reads(monkeypatch, *, u=0.93, tgt=0.045, fee=0.0, mode="require"):
    """Stub every chain read the supply tick makes; return the recorded calls."""
    monkeypatch.setattr(A, "rpc_quorum_mode", lambda *a, **k: mode)
    monkeypatch.setattr(A, "QuorumReader", _FakeReader)
    seen = {}

    def irm(run, morpho, mid, expected_irm=""):
        if isinstance(getattr(run, "__self__", None), _FakeReader):
            run.__self__.anchor, run.__self__.label = _Anchor(), "2-of-2"
        seen["irm"] = (morpho, mid, expected_irm)
        return "0xIRM"

    def twar(run, morpho, mid, anchor_block, anchor_ts, blocks_per_hour=300):
        assert anchor_block == 777 and anchor_ts == _Anchor.timestamp
        e = _err_from_util(u)
        seen["twar"] = True
        return tgt * _f_curve(e) * A._anchor_mean_factor(e, 24.0), 24 * 3600

    monkeypatch.setattr(A, "read_irm", irm)
    monkeypatch.setattr(A, "read_target_cc", lambda run, irm_addr, mid: tgt)
    monkeypatch.setattr(A, "read_twar_cc", twar)
    monkeypatch.setattr(A, "read_u_incept", lambda run, morpho, mid, anchor_block, hours, blocks_per_hour: 0.80)
    monkeypatch.setattr(A, "read_market_totals",
                        lambda run, morpho, mid, dec: MarketTotals(1e8, 0.9e8, 0.1e8, fee))
    monkeypatch.setattr(A, "read_base_rates",
                        lambda run, oracle, tenors: (seen.__setitem__("ring", oracle) or
                                                     BaseQuote(by_tenor={d: 0.0389 for d in tenors},
                                                               compounded=True)))
    return seen


def test_fetch_supply_state_reads_the_borrow_index_for_the_state(monkeypatch):
    """The supply tick: state = borrow-index TWAR inverted with the runtime's
    `_solve_err` (the calibration coordinate), fee read live, the ring read is
    the SUPPLY ring, sampled utilization kept only as the diagnostic."""
    seen = _stub_supply_reads(monkeypatch, u=0.93, tgt=0.045, fee=0.05)
    ad = _supply_adapter(base_rate_oracle="0x" + "cd" * 20)
    live = ad.fetch_live_state(will_write=True)
    assert live.quorum == "2-of-2" and live.anchor_block == 777
    assert seen["ring"] == "0x" + "cd" * 20 and seen["twar"]
    assert live.implied_u == pytest.approx(0.93, abs=1e-9)   # the TWAR implied exactly this state
    assert live.u_incept == 0.80                              # sampled: diagnostic, not the state
    assert live.fee == 0.05 and live.twar[1] == 86400
    assert live.base_by_tenor == {d: 0.0389 for d in TENORS} and live.base_compounded
    q = ad.compute_quotes(live)
    assert all(m.meta["u_incept"] == pytest.approx(0.93, abs=1e-9) and m.meta["fee"] == 0.05 for m in q)


def test_fetch_supply_state_off_mode_pins_the_head(monkeypatch):
    _stub_supply_reads(monkeypatch, mode="off")

    class _W3:
        class eth:
            @staticmethod
            def get_block(_):
                return {"number": 777, "timestamp": _Anchor.timestamp}
    monkeypatch.setattr(A, "make_web3_with_fallback", lambda *a, **k: _W3())
    live = _supply_adapter(base_rate_oracle="0x" + "cd" * 20).fetch_live_state()
    assert live.quorum == "off" and live.anchor_block == 777 and live.implied_u is not None


def test_detect_anomalies_supply_uses_the_borrow_drift():
    """The persistence-drift page is about the borrow anchor path, so on the
    supply side it reads `borrow_cc`, not the supply rate; the extrapolation page
    reads the supply cell. Deep stress pages both, a calm state pages nothing."""
    ad = _supply_adapter()
    tgt = math.log1p(0.0403)
    hi = _live_supply(0.99, tgt)
    kinds = {a.kind for a in ad.detect_anomalies(hi, ad.compute_quotes(hi))}
    assert kinds == {"flat_extrapolation", "persistence_drift"}
    calm = _live_supply(0.88, tgt)
    assert ad.detect_anomalies(calm, ad.compute_quotes(calm)) == []


# ── the parked entry ─────────────────────────────────────────────────────────

def _parked_entry():
    root = Path(__file__).resolve().parents[1] / "deploy"
    out = {}
    for f in ("schedules.dev.json", "schedules.prod.json"):
        doc = json.loads((root / f).read_text())
        rows = [o for o in doc["chains"]["mainnet"]["oracles"] if o.get("modelKey") == "morphoCbbtcUsdcSupply"]
        assert len(rows) == 1, f
        out[f] = rows[0]
    assert out["schedules.dev.json"] == out["schedules.prod.json"]
    return out["schedules.prod.json"]


def test_parked_supply_entry_resolves_and_stays_off():
    """Both schedule files carry the same disabled entry with empty addresses
    and no gate; it resolves through the handler to the supply model and builds
    a supply-side adapter, whose live read fails closed until the entry names
    its baseRate ring (the borrow row is parked the same way)."""
    from handler import _build_adapter, _resolve_entry
    raw = _parked_entry()
    assert raw["enabled"] is False and raw["riskPremiumContract"] == "" and raw["baseRateOracle"] == ""
    assert "settlementGate" not in raw
    entry = _resolve_entry("mainnet", {k: v for k, v in raw.items() if k not in ("enabled", "_note")})
    assert entry["side"] == "supply" and entry["market"] == "morpho" and entry["engine"] == "morpho"
    assert entry["marketId"].startswith("0x64d65c9a")
    assert Path(entry["table_path"]).name == "premium_table_morpho_mainnet_cbbtc_usdc_supply.json"
    assert entry["tenors"] == list(TENORS)
    ad = _build_adapter(entry)
    assert isinstance(ad, MorphoAdapter) and ad.side == "supply" and ad.base_rate_oracle is None
    with pytest.raises(NotImplementedError, match="base_rate_oracle"):
        ad.fetch_live_state()


def test_golden_tick_for_the_parked_entry():
    """Golden: the parked entry's adapter (built directly from the resolved
    entry, as handler would once "morpho" is registered) at the reference state
    u=0.9039, tgt_cc=log1p(4.03%), fee 0, the supply ring built the
    MorphoSupplyBaseRateV1 way (blend toward rateAtTarget·U*, bumped per tenor).
    Pins the port; a recalibration of the supply band is expected to move it.
    RE-BASELINED 2026-10 with the premium reduction: the supply band itself is
    unchanged (still level 0.95, anchor factor 0.5, pending its own scorecard),
    so every move here is the engine's: 180/365 read the 90d cells at markup
    0, and 1–90d do not move at all — the bid ramp's retirement is invisible at
    this state because the kink anchor binds the bid. Against the shipped values, bp
    (up / lo): 1d +0.0 / +0.0, 30d +0.0 / +0.0, 60d +0.0 / +0.0,
    90d +0.0 / +0.0, 180d -26.2 / -22.7, 365d -62.7 / -59.4."""
    from handler import _resolve_entry
    raw = _parked_entry()
    entry = _resolve_entry("mainnet", {k: v for k, v in raw.items() if k not in ("enabled", "_note")})
    ad = MorphoAdapter(network=entry["network"], oracle=entry["oracle"], tenors_days=entry["tenors"],
                       market_id=entry["marketId"], key=entry["key"], side=entry["side"],
                       table_path=entry["table_path"], base_rate_oracle=entry["base_rate_oracle"])
    tgt = math.log1p(0.0403)
    quotes = ad.compute_quotes(_live_supply(0.9039, tgt))
    golden = {
        1:   (0.0078023242, 0.0093722179),
        30:  (0.0085301659, 0.0078490501),
        60:  (0.0119219356, 0.0103682513),
        90:  (0.0144632640, 0.0122194103),
        180: (0.0147965204, 0.0120437080),
        365: (0.0152147584, 0.0119546526),
    }
    got = {q.tenor_days: (round(q.up_premium_apy, 10), round(q.lo_premium_apy, 10)) for q in quotes}
    for d, (up, lo) in golden.items():
        assert math.isclose(got[d][0], up, abs_tol=1e-9), (d, got[d])
        assert math.isclose(got[d][1], lo, abs_tol=1e-9), (d, got[d])


# ── calibrator ───────────────────────────────────────────────────────────────

def test_calibrator_supply_decomposition_is_exact_and_refuses_a_fee():
    """`decompose(side="supply")`: realized = window-mean of yr·f·u, the IRM
    identity realized − r_s(inception) = path + anchor holds to machine precision,
    and a panel with a non-zero fee is refused (the band is cut at fee 0)."""
    pd = pytest.importorskip("pandas")
    import numpy as np

    from models.calibrate_morpho import build_table
    from models.calibrate_morpho_panel import _err_from_util as err_v, _f_curve as f_v, decompose

    hours = 24 * 40
    rng = np.random.default_rng(7)
    util = np.clip(0.86 + 0.05 * np.cumsum(rng.normal(size=hours)) / 20, 0.3, 0.995)
    yr = 0.05 * np.exp(0.02 * np.cumsum(rng.normal(size=hours)) / 20)
    df = pd.DataFrame({
        "timestamp": pd.date_range("2025-06-01", periods=hours, freq="h", tz="UTC"),
        "utilization": util, "apyAtTarget": np.expm1(yr), "fee": 0.0, "split": "calib",
    })
    out = decompose(df=df, smooth_hours=24, side="supply")
    assert set(out["side"]) == {"supply"}
    lhs = out["realized_cc"] - out["rate_cc_incept"]
    rhs = out["path_response"] + out["anchor_drift"]
    assert float((lhs - rhs).abs().max()) < 1e-12
    row = out[out["tenor"] == "1d"].iloc[0]
    t0 = int(row["t0_idx"])
    want = float((yr * f_v(err_v(util)) * util)[t0 + 1:t0 + 25].mean())
    assert row["realized_cc"] == pytest.approx(want, abs=1e-12)
    # a borrow decomposition of the same panel is the plain rate (u not applied)
    outb = decompose(df=df, smooth_hours=24, side="borrow")
    rowb = outb[outb["tenor"] == "1d"].iloc[0]
    assert rowb["realized_cc"] == pytest.approx(float((yr * f_v(err_v(util)))[t0 + 1:t0 + 25].mean()), abs=1e-12)
    # side mismatch between panel and table build is refused
    with pytest.raises(ValueError, match="decomposed for side"):
        build_table(out, side="borrow")
    with pytest.raises(ValueError, match="non-zero market fee"):
        decompose(df=df.assign(fee=0.1), smooth_hours=24, side="supply")
    with pytest.raises(ValueError, match="side must be"):
        decompose(df=df, smooth_hours=24, side="staking")


if __name__ == "__main__":
    fns = [v for k, v in sorted(globals().items()) if k.startswith("test_")]
    for fn in fns:
        fn()
        print(f"  ok  {fn.__name__}")
