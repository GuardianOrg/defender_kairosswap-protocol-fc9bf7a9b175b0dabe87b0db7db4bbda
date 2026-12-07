"""Settlement surcharge — the size gate.

Pins the three properties the shape is chosen for (zero while small, continuous,
saturating), the fail-closed behaviour on unreadable inputs, and the ratchet
direction on C_pool. The economic identity — that the charge is exactly enough to
zero an attacker's profit at the largest position the pool can back — is tested by
reconstructing that profit rather than by restating the formula.
"""

import math

import pytest

from models.settlement_gate import (
    cost_to_hold,
    worst_settlement_edge,
    MIN_RATE,
    YEAR_DAYS,
    breakeven_pool_collateral,
    effective_rate,
    pool_collateral_ratchet,
    surcharge,
)

# Morpho cbBTC/USDC 30d, ratchet-inclusive sweep, 2026-08-06
EDGE, COST, BASE = 0.0112, 4_000.0, 0.04166


def _attacker_profit(pool, p, edge=EDGE, cost=COST, base=BASE, tenor=30, mult=1.0):
    """Profit at the largest notional this pool can back — the quantity the
    surcharge exists to drive to zero."""
    notional = pool * mult * YEAR_DAYS / (base * tenor)
    return notional * (edge - p) * tenor / YEAR_DAYS - cost


# ── the economic identity ─────────────────────────────────────────────

def test_a_free_attack_makes_every_depth_unsafe_not_none():
    """Carry is a spread, so it genuinely reaches zero — an attacker whose outside
    yield matches the depressed supply rate crashes the pool for nothing. Break-even
    depth is then 0 (no depth is safe), the exact OPPOSITE of the inf returned when
    there is no edge at all. Collapsing the two would report 'never unsafe' for the
    one case where nothing is safe, and a launch decision reads this number."""
    assert breakeven_pool_collateral(EDGE, 0.0, BASE) == 0.0
    assert breakeven_pool_collateral(0.0, COST, BASE) == float("inf")
    # …and it agrees with what `surcharge` actually charges in that state.
    assert surcharge(EDGE, 0.0, 1e12, BASE) == pytest.approx(EDGE)


@pytest.mark.parametrize("pool", [1e3, 1e4, 1e5, 1e6, 1e7, 1e9])
def test_charge_zeroes_the_attacker_at_every_pool_size(pool):
    """Above the break-even depth the charge lands exactly on zero profit; below it
    the pool cannot back enough notional to pay for the attack in the first place."""
    p = surcharge(EDGE, COST, pool, BASE)
    profit = _attacker_profit(pool, p)
    assert profit <= 1e-6, (pool, p, profit)
    if p > 0.0:
        assert profit == pytest.approx(0.0, abs=1e-6), ("overcharging", pool, profit)


def test_undercharging_by_a_hair_lets_the_attack_pay():
    """Guards against the test above passing on a charge that is merely large."""
    pool = 1e6
    p = surcharge(EDGE, COST, pool, BASE)
    assert p > 0.0
    assert _attacker_profit(pool, p * 0.99) > 0.0


# ── the three shape properties ────────────────────────────────────────

def test_zero_while_the_market_is_small():
    be = breakeven_pool_collateral(EDGE, COST, BASE)
    assert surcharge(EDGE, COST, be * 0.5, BASE) == 0.0
    assert surcharge(EDGE, COST, be, BASE) == pytest.approx(0.0, abs=1e-12)
    assert surcharge(EDGE, COST, be * 1.5, BASE) > 0.0


def test_continuous_across_the_threshold():
    """No step for anyone to trade by nudging C_pool across a boundary."""
    be = breakeven_pool_collateral(EDGE, COST, BASE)
    for eps in (1e-3, 1e-6):
        lo = surcharge(EDGE, COST, be * (1 - eps), BASE)
        hi = surcharge(EDGE, COST, be * (1 + eps), BASE)
        assert hi - lo < EDGE * 1e-2, (eps, lo, hi)


def test_monotone_and_saturating_at_the_edge():
    prev = -1.0
    for pool in (1e3, 1e4, 1e5, 1e6, 1e8, 1e12):
        p = surcharge(EDGE, COST, pool, BASE)
        assert p >= prev, "must not fall as the pool grows"
        assert p <= EDGE, "must never charge more than the move it defends"
        prev = p
    assert surcharge(EDGE, COST, 1e18, BASE) == pytest.approx(EDGE, rel=1e-6)


def test_no_edge_means_no_charge():
    for e in (0.0, -0.01):
        assert surcharge(e, COST, 1e12, BASE) == 0.0


# ── fail-closed ───────────────────────────────────────────────────────

@pytest.mark.parametrize("pool", [None, 0.0, -1.0, float("nan"), float("inf")])
def test_unreadable_pool_charges_the_full_edge(pool):
    """An unreadable pool size must not read as 'small pool, charge nothing'."""
    assert surcharge(EDGE, COST, pool, BASE) == EDGE


@pytest.mark.parametrize("bad", [{"base_rate": None}, {"base_rate": float("nan")},
                                 {"base_rate": float("inf")},
                                 {"leverage_multiplier": 0.0}])
def test_degenerate_pricing_inputs_charge_the_full_edge(bad):
    """UNREADABLE inputs only. A rate of zero or below is readable — see below."""
    kw = {"base_rate": BASE, **bad}
    assert surcharge(EDGE, COST, 1e6, **kw) == EDGE


def test_zero_cost_charges_the_full_edge():
    """cost=0 means the attack is free — no depth is safe, so charge everything."""
    assert surcharge(EDGE, 0.0, 1e6, BASE) == EDGE


# ── the base rate is signed, and floored, exactly as the contract's is ─
#
# `SwapFormulas.effectiveRate` = max(|rate|, MIN_RATE), applied to EVERY
# collateral↔notional conversion the contract makes. A base at or below zero is a
# real state, not bad input: supply rate is borrow×u×(1−rf), so a quiet market walks
# it toward zero on its own. Charging the full edge there was maximum protection
# against a threat the contract had already bounded.

def test_a_negative_base_prices_like_its_magnitude():
    """The contract sizes LP collateral off |baseRate|, so the notional at risk is
    the same either way and the charge must be too."""
    assert surcharge(EDGE, COST, 1e6, -BASE) == surcharge(EDGE, COST, 1e6, BASE)
    assert breakeven_pool_collateral(EDGE, COST, -BASE) == \
        breakeven_pool_collateral(EDGE, COST, BASE)


@pytest.mark.parametrize("base", [0.0, 1e-9, -1e-9, MIN_RATE / 2])
def test_a_near_zero_base_is_floored_not_failed(base):
    """Below the floor everything prices at the floor — a finite, very large notional
    rather than an infinite one. Still nearly the full edge, but by the contract's
    arithmetic instead of via an error path."""
    assert surcharge(EDGE, COST, 1e6, base) == surcharge(EDGE, COST, 1e6, MIN_RATE)
    assert surcharge(EDGE, COST, 1e6, base) < EDGE


def test_the_floor_is_the_contracts_floor():
    """1e14 WAD. If SwapFormulas.MIN_RATE moves, this is where it is noticed."""
    assert MIN_RATE == 1e14 / 1e18
    assert effective_rate(-0.04) == 0.04
    assert effective_rate(0.0) == MIN_RATE


# ── the C_pool ratchet ────────────────────────────────────────────────

def test_ratchet_takes_the_larger_so_a_withdrawal_cannot_cheapen_the_quote():
    assert pool_collateral_ratchet(500_000.0, 10_000.0) == 500_000.0   # LP fled; EMA holds
    assert pool_collateral_ratchet(10_000.0, 500_000.0) == 500_000.0   # deposit bites now


@pytest.mark.parametrize("ema,spot,want", [
    (None, 5.0, 5.0), (5.0, None, 5.0), (None, None, 0.0),
    (float("nan"), 5.0, 5.0), (0.0, 0.0, 0.0),
])
def test_ratchet_handles_unreadable_sides(ema, spot, want):
    assert pool_collateral_ratchet(ema, spot) == want


def test_ratchet_of_nothing_feeds_a_full_edge_charge():
    """End-to-end fail-closed: both reads dead -> 0.0 -> full-edge surcharge."""
    assert surcharge(EDGE, COST, pool_collateral_ratchet(None, None), BASE) == EDGE


# ── break-even depth ──────────────────────────────────────────────────

def test_breakeven_matches_the_measured_thresholds():
    """Morpho 30d: the sweep put the break-even LP collateral at ~$16k."""
    assert breakeven_pool_collateral(EDGE, COST, BASE) == pytest.approx(1.49e4, rel=0.05)


def test_breakeven_is_where_the_charge_turns_on():
    be = breakeven_pool_collateral(EDGE, COST, BASE)
    assert surcharge(EDGE, COST, be * (1 - 1e-9), BASE) == 0.0
    assert surcharge(EDGE, COST, be * 1.01, BASE) > 0.0


def test_breakeven_infinite_when_there_is_nothing_to_defend():
    """No edge ⇒ no depth is ever unsafe. The zero-COST case is the opposite
    answer and lives in test_a_free_attack_makes_every_depth_unsafe_not_none —
    this test asserted inf for both until the sensitivity sweep printed 'never'
    for a free attack."""
    assert math.isinf(breakeven_pool_collateral(0.0, COST, BASE))
    assert math.isinf(breakeven_pool_collateral(-0.01, COST, BASE))


def test_leverage_scales_the_threshold_down():
    """More leverage = more notional per dollar of pool = the attack pays sooner."""
    a = breakeven_pool_collateral(EDGE, COST, BASE, leverage_multiplier=1.0)
    b = breakeven_pool_collateral(EDGE, COST, BASE, leverage_multiplier=4.0)
    assert b == pytest.approx(a / 4.0, rel=1e-12)


# ── the threat model: cost_to_hold ────────────────────────────────────

# A pool at u = 80% with a fixed linear curve, so every expectation below is
# hand-checkable: rate = 10%*u, supply = rate*u.
S, B, AL = 1_000_000.0, 800_000.0, 200_000.0
U0 = B / S                      # the PRE-attack level a withdrawal is priced against
# The hold argument is accepted and IGNORED, which is what a fixed curve means: the
# rate at a level does not depend on how long you stand there. Morpho's does.
def _rate(u, _hold_years=None): return 0.10 * u
def _supply(u, _hold_years=None): return _rate(u) * u


def _hold(u, days=30, mult=1.0):
    return cost_to_hold(S, B, AL, u, days, _rate, _supply, mult)


def test_only_two_levers_can_move_the_rate():
    """You cannot withdraw what you never supplied, or repay what you never borrowed
    — and supplying LOWERS u while borrowing RAISES it, so each exit lever can only
    undo the move its own build phase created. Neither reaches past u0 on capital the
    attacker brought, so only borrow (spike) and supply (crash) survive."""
    assert _hold(0.90)["lever"] == "borrow"
    assert _hold(0.70)["lever"] == "supply"
    for u in (0.82, 0.85, 0.90, 0.95, 1.0):
        assert _hold(u)["lever"] == "borrow", u
    for u in (0.20, 0.50, 0.79):
        assert _hold(u)["lever"] == "supply", u


def test_cost_is_price_impact_the_yield_your_own_size_destroys():
    """Not an opportunity-cost spread against an unobservable outside yield — the
    borrow lever pays the rate its own borrowing created, versus what a price-taker
    would have paid. Hand-checkable on this fixture: rate = 10%·u."""
    u = 0.90
    x = S * (u - U0)                                   # $100k of borrowing
    assert _hold(u)["capital"] == pytest.approx(x)
    assert _hold(u)["cost"] == pytest.approx(x * (_rate(u) - _rate(U0)) * 30 / 365,
                                             rel=1e-12)


def test_the_crash_lever_pays_the_yield_it_gives_up_by_depressing_the_rate():
    u = 0.70
    x = B / u - S                                      # supply needed to reach u
    assert _hold(u)["capital"] == pytest.approx(x)
    assert _hold(u)["cost"] == pytest.approx(x * (_supply(U0) - _supply(u)) * 30 / 365,
                                             rel=1e-12)


def test_no_move_is_ever_free():
    """The free-attack degeneracy is GONE — not clamped, absent. Both curves are
    strictly increasing in u, so any actual move costs something. This is what
    removed `outside_yield` from the model: the input that could zero the cost is no
    longer consulted."""
    for u in (0.05, 0.20, 0.50, 0.79, 0.81, 0.90, 0.99, 1.0):
        c = _hold(u)
        assert c is not None and c["cost"] > 0.0, u


def test_the_spike_lever_is_capped_by_available_liquidity():
    """You cannot borrow what is not there. u = 100% is exactly 'borrow all of it'."""
    assert _hold(1.0)["capital"] == pytest.approx(AL)     # X = S(1-u0) = 200k == AL
    assert cost_to_hold(S, B, 1_000.0, 0.90, 30, _rate, _supply) is None
    assert cost_to_hold(S, B, 0.0, 0.90, 30, _rate, _supply) is None


def test_crash_is_not_capped_by_liquidity():
    """Supplying is bounded only by the attacker's own capital — the structural
    asymmetry behind crash thresholds differing from spike ones. The capital it takes
    is the crash side's real defence: far more than the carry."""
    c = cost_to_hold(S, B, 0.0, 0.20, 30, _rate, _supply)
    assert c is not None and c["lever"] == "supply"
    assert c["capital"] == pytest.approx(B / 0.20 - S)   # $3M, 15x available liquidity
    assert c["capital"] > _hold(1.0)["capital"] * 10     # …vs the whole spike side


def test_cost_scales_with_time_and_with_the_reaction_bracket():
    base = _hold(0.90, days=30)["cost"]
    assert _hold(0.90, days=60)["cost"] == pytest.approx(base * 2, rel=1e-12)
    assert _hold(0.90, days=30, mult=4.0)["cost"] == pytest.approx(base * 4, rel=1e-12)


def test_holding_the_current_level_costs_nothing_to_reach():
    assert _hold(B / S) is None


# ── partial holds: a full-term hold is the attacker's OPTIMUM ─────────
#
# `cost_to_hold` is always called with days = the whole tenor. These pin that this
# is the worst case rather than a convenient assumption — see the module docstring
# for the derivation. Everything here reconstructs attacker profit from first
# principles and calls the real `cost_to_hold`; nothing restates the formula.

TENOR = 30
U_ATK = 0.90                     # the level held
OFFER = 0.085                    # between r(U0)=0.080 and r(U_ATK)=0.090
DELTA = _rate(U_ATK) - _rate(U0)          # 0.010 — the move they engineer
PREMIUM = OFFER - _rate(U0)               # 0.005 — what they pay for the whole term


def _breakeven_notional(hold_days, offer=OFFER, tenor=TENOR, u=U_ATK):
    """Notional at which a hold of `hold_days` within `tenor` breaks even.

    Settlement is against the AVERAGE rate, so a partial hold moves it by
    hold/tenor of the full deviation — while the premium is paid over the whole
    tenor regardless. inf when no notional can pay.
    """
    cost = cost_to_hold(S, B, AL, u, hold_days, _rate, _supply)["cost"]
    gain_per_notional = (hold_days * (_rate(u) - _rate(U0))
                         - tenor * (offer - _rate(U0))) / YEAR_DAYS
    if gain_per_notional <= 0.0:
        return float("inf")
    return cost / gain_per_notional


def test_shorter_holds_need_strictly_more_notional():
    """The attacker cannot escape by manipulating briefly. Holding for less of the
    term shrinks what they collect but not what they pay for the swap, so the
    position they need GROWS as the hold shortens — monotonically, with no interior
    sweet spot to find."""
    prev = None
    for h in (16, 18, 20, 25, 30):
        n = _breakeven_notional(h)
        assert math.isfinite(n)
        if prev is not None:
            assert n < prev, f"hold {h}d should need less notional than {prev}"
        prev = n


def test_holds_below_the_premium_threshold_cannot_pay_at_any_size():
    """Below H = T·P/Δ the premium paid over the full term exceeds everything the
    manipulation can collect, so the attack is impossible rather than expensive.
    Here that threshold is 30·0.005/0.010 = 15 days.

    It is a POLE, not a step: approaching from above the required notional diverges
    smoothly. Asserting `inf` exactly at 15 would be asserting a float coincidence —
    the denominator is zero there in exact arithmetic — so the boundary is pinned by
    divergence instead."""
    assert TENOR * PREMIUM / DELTA == pytest.approx(15.0)
    for h in (1, 5, 10, 14):
        assert _breakeven_notional(h) == float("inf"), h
    assert _breakeven_notional(15.0) > 1e18, "the threshold must diverge"
    assert math.isfinite(_breakeven_notional(15.1))


def test_full_term_reconstruction_matches_the_model():
    """At H = T the hand-built identity and what the model actually computes must be
    the same number — otherwise the two tests above are pinning a private fiction."""
    reconstructed = _breakeven_notional(TENOR)
    cost = cost_to_hold(S, B, AL, U_ATK, TENOR, _rate, _supply)["cost"]
    model = cost / ((_rate(U_ATK) - OFFER) * TENOR / YEAR_DAYS)
    assert reconstructed == pytest.approx(model, rel=1e-12)


def test_without_a_premium_the_hold_length_stops_mattering():
    """The mechanism, isolated: quote at the honest rate and the H's cancel exactly,
    so every hold is equally good. It is the premium — paid over the whole term
    while the manipulation only runs for part of it — that makes duration work for
    us. Not a live configuration; it is the control that identifies the cause."""
    flat = [_breakeven_notional(h, offer=_rate(U0)) for h in (5, 10, 20, 30)]
    for n in flat[1:]:
        assert n == pytest.approx(flat[0], rel=1e-12)


# ── the threat model: worst_settlement_edge ───────────────────────────

def _fixed_curve_settle(tenor):
    """A fixed curve's settlement average: the rate snaps back on release, so a hold
    of H moves the term average by exactly H/T of the deviation."""
    T = tenor / YEAR_DAYS

    def settle(u, hold_years, u_honest):
        h = min(max(hold_years, 0.0), T)
        return (h * _rate(u) + (T - h) * _rate(u_honest)) / T
    return settle


def _worst(offer, bid, tenor=30, mult=1.0):
    return worst_settlement_edge(
        S, B, AL, tenor, offer, bid,
        _fixed_curve_settle(tenor), _rate, _supply, lambda cc: cc, mult)


def test_directions_are_assigned_to_the_side_that_profits():
    """A spike pays BUY_FIXED (receives floating); a crash pays BUY_FLOATING."""
    r = _worst(offer=_rate(0.85), bid=_rate(0.75))
    assert r["spike"]["u"] > B / S, "a spike must raise utilization"
    assert r["crash"]["u"] < B / S, "a crash must lower it"


def test_the_scan_can_no_longer_produce_a_free_attack():
    """Under price impact both curves are strictly increasing in u, so every level
    that moves the rate costs something. The zero-cost branches downstream are now
    unreachable defensive handling rather than a live case — but they must STAY, for
    an unreadable pool.  (This test replaced one asserting the opposite: with an
    opportunity-cost spread, an attacker whose outside yield matched the depressed
    supply rate crashed the pool for nothing.)"""
    r = _worst(offer=_rate(0.85), bid=_rate(0.75))
    for side in ("spike", "crash"):
        assert r[side]["cost"] > 0.0, side
        assert r[side]["breakeven_notional"] > 0.0, side
    # the defensive path is still wired
    assert surcharge(EDGE, 0.0, 1e9, BASE) == EDGE


def test_no_edge_when_the_quote_already_covers_every_level():
    r = _worst(offer=1.0, bid=-1.0)      # unreachably wide
    assert r["spike"] is None and r["crash"] is None


def test_refinement_beats_the_coarse_grid():
    """The optimum sits inside one grid step, so a coarse-only scan reads high. Pins
    that the refinement pass is doing work — on BOTH directions now, since neither
    optimises to a boundary any more."""
    from models.settlement_gate import _LEVELS
    r = _worst(offer=_rate(0.81), bid=_rate(0.79))
    for side in ("spike", "crash"):
        assert r[side]["u"] not in _LEVELS, f"{side} winner should be off-grid"


@pytest.mark.parametrize("u_offer", [0.85, 0.81, 0.88])
def test_the_spike_optimum_is_interior_and_lands_on_the_closed_form(u_offer):
    """The attacker minimises break-even NOTIONAL, and on this linear fixture that
    has an exact answer. Borrowing to u costs `S(u-u0)` capital at a rate gap that
    also grows with (u-u0), so cost goes as (u-u0)^2 while edge goes as (u-u_offer):

        minimise (u-u0)^2 / (u-u_offer)   ->   u* = 2*u_offer - u0

    This REPLACES a test asserting the spike pinned at the liquidity boundary. That
    was true only of the withdraw lever, whose carry was flat in u so pushing further
    cost the same per dollar while the payoff kept growing. Borrowing pays the
    escalation it creates, so there is a shoulder and the optimum is interior."""
    r = _worst(offer=_rate(u_offer), bid=-1.0)["spike"]
    assert r["lever"] == "borrow"
    assert r["u"] == pytest.approx(2 * u_offer - U0, abs=1e-4)
    assert U0 < r["u"] < 1.0, "must be interior, not a boundary pin"


# ── the hold is scanned, and on a fixed curve the scan reproduces the proof ──
#
# §4 proves a full-term hold is the attacker's optimum GIVEN flat carry. The gate no
# longer assumes it: it scans (u, H) and has to arrive there. Morpho's ratchet breaks
# the premise, which is why the assumption had to go — see GATE.md §4a.

@pytest.mark.parametrize("tenor", [1, 30, 90, 365])
def test_a_fixed_curve_scan_lands_on_the_full_term_hold_by_itself(tenor):
    """The proof, run as a measurement. Nothing here tells the scan to pick H = T."""
    r = _worst(offer=_rate(0.85), bid=_rate(0.75), tenor=tenor)
    for side in ("spike", "crash"):
        assert r[side]["hold_fraction"] == pytest.approx(1.0), side


def test_the_scanned_optimum_reproduces_the_closed_form_partial_hold():
    """The scan's winner must equal the hand-built N*(H) at the same H — otherwise the
    two-dimensional search is optimising something other than the derivation."""
    r = _worst(offer=OFFER, bid=-1.0)["spike"]
    hold_days = TENOR * r["hold_fraction"]
    assert r["breakeven_notional"] == pytest.approx(
        _breakeven_notional(hold_days, u=r["u"]), rel=1e-9)


def test_shortening_the_hold_is_never_an_improvement_on_a_fixed_curve():
    """Directly: the scan's best is at least as good as every shorter hold at the same
    level. This is the property Morpho violates."""
    best = _worst(offer=OFFER, bid=-1.0)["spike"]
    for frac in (0.6, 0.75, 0.9, 0.99):
        assert _breakeven_notional(TENOR * frac, u=best["u"]) >= \
            best["breakeven_notional"] * (1 - 1e-9), frac


def test_crash_optimum_is_interior_because_its_capital_stays_in_the_pool():
    """The mirror: capital SUPPLIED to crash the pool earns the depressed rate it
    creates, so the carry widens the harder they push — cost outruns payoff past the
    shoulder and the worst level sits strictly inside the range."""
    r = _worst(offer=1.0, bid=_rate(0.75))["crash"]
    assert r["lever"] == "supply"
    assert 0.60 < r["u"] < U0, f"picked an endpoint ({r['u']:.3f}) over the interior"


def test_the_bracket_raises_break_even_proportionally():
    """cost_multiplier is the reaction dial: 4x the cost, 4x the notional needed."""
    a = _worst(offer=_rate(0.81), bid=_rate(0.79), mult=1.0)["spike"]
    b = _worst(offer=_rate(0.81), bid=_rate(0.79), mult=4.0)["spike"]
    assert b["breakeven_notional"] == pytest.approx(a["breakeven_notional"] * 4, rel=1e-9)
    assert b["u"] == pytest.approx(a["u"], rel=1e-12), "the optimum level is unchanged"
