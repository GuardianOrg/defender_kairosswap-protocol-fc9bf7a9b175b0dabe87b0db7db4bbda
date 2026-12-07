"""Properties of the signal-keyed engine (models/signal_premium.py).

The utilization engine is gated by ~145 tests it accumulated over many sessions.
This one is new, prices a market where the premium is the DOMINANT term in the
trade (a 10bp quote is ~20% of buyer collateral per day at 8x), and has no
production history. So the invariants it must hold are asserted directly rather
than inferred from a golden vector.
"""

from __future__ import annotations

import math

import pytest

from data.index_history import AAVE_MAINNET_USDC_NIGHTLY as NIGHTLY
from models.risk_premium import rate_to_cc
from models.signal_premium import (
    DEFAULT_PARAMS,
    SignalParams,
    compute_signal_premium,
    in_routine_window,
    offer_floor,
    params_with_overrides,
    reversion_floor,
    routine_allowance_cc,
    routine_strike_lift_cc,
)

# Live-ish Aave USDC mainnet state: base 3.96%, r0=0, slope1=4%, slope2=10%.
BASE = 0.0396
IRM = dict(r0=0.0, r1=0.04, r2=0.10)
KINK_RATE = IRM["r0"] + IRM["r1"]          # 4% — where the offer floor starts to bite

# Leverage and base rate the 1-day market is sized at, for the drag law below.
M = 8.0


def q(base12h=BASE, mean72h=BASE, spot2h=BASE, params=None, **kw):
    """`base12h` is kept as this file's local name for the strike (`base_cc`):
    the engine's argument is window-agnostic, the tests below are not. The
    market is Aave mainnet USDC unless a test says otherwise, so its routine
    rides along; the window still needs `at_ts` to open."""
    kw.setdefault("routine", NIGHTLY)
    return compute_signal_premium(
        base12h, mean72h, spot2h, params=params or DEFAULT_PARAMS, **{**IRM, **kw}
    )


def drag(fees: float, base: float = BASE, m: float = M) -> float:
    """Fraction of buyer collateral consumed over one term by `fees` of annual
    rate — the identity that forces this engine's anchor to be small."""
    return m * fees / (base + fees)


# ── the rotation identity ─────────────────────────────────────────────

@pytest.mark.parametrize("base12h,mean72h,spot2h", [
    (BASE, BASE, BASE),                      # calm: both signals zero
    (BASE + 0.005, BASE, BASE),              # quote above its trailing mean
    (BASE - 0.005, BASE, BASE),              # below
    (BASE, BASE, BASE + 0.010),              # spot leading the quote
    (BASE, BASE, BASE - 0.010),              # spot lagging
    (BASE + 0.004, BASE - 0.002, BASE + 0.009),   # both signals firing
])
def test_the_signal_rotates_the_spread_it_does_not_widen_it(base12h, mean72h, spot2h):
    """`up + lo == 2*anchor` identically before ratchet and floor.

    This is the property that makes the model honest: the signal decides WHICH
    side pays, never how much the pair pays in total. If it ever fails, the
    engine has started charging for direction, and LP income would grow with
    signal strength rather than with risk.
    """
    r = q(base12h, mean72h, spot2h)
    assert r["up_cc_signal"] + r["lo_cc_signal"] == pytest.approx(
        2 * DEFAULT_PARAMS.anchor, abs=1e-15
    )


def test_calm_state_quotes_the_anchor_on_both_sides():
    r = q()
    assert r["up_cc_signal"] == pytest.approx(DEFAULT_PARAMS.anchor)
    assert r["lo_cc_signal"] == pytest.approx(DEFAULT_PARAMS.anchor)
    assert not r["ratchet_bound"] and not r["offer_floor_bound"]


# ── signal directions ─────────────────────────────────────────────────

def test_a_quote_above_its_trailing_mean_makes_the_reversion_side_pay():
    """sigRev > 0 means the rate is high vs its own recent history, so reversion
    DOWN is the likelier move — BUY_FLOATING (which wins when rates fall) is the
    favoured entry and must be charged more, BUY_FIXED less."""
    hi = q(base12h=BASE + 0.006, mean72h=BASE)
    assert hi["lo_cc_signal"] > DEFAULT_PARAMS.anchor > hi["up_cc_signal"]


def test_spot_running_ahead_of_the_quote_makes_the_momentum_side_pay():
    """sigMom > 0 means spot has moved up but the 12h quote has not caught up,
    so buying fixed at the stale quote is the favoured entry."""
    lead = q(spot2h=BASE + 0.008)
    assert lead["up_cc_signal"] > DEFAULT_PARAMS.anchor > lead["lo_cc_signal"]


def test_each_side_is_monotone_in_each_signal():
    ups, los = [], []
    for d in (-0.006, -0.002, 0.0, 0.002, 0.006):
        r = q(base12h=BASE + d, mean72h=BASE)
        ups.append(r["up_cc_signal"])
        los.append(r["lo_cc_signal"])
    assert ups == sorted(ups, reverse=True)     # up falls as sigRev rises
    assert los == sorted(los)                   # lo rises with it


# ── the momentum reference ────────────────────────────────────────────
#
# sigMom = spot2h − max(quiet, calm): `calm` is the strike's own 24h window with
# the routine's hour (23:00 → 01:00 UTC) cut out, `quiet` the 72h median of 3h
# windows. Under the Aave mainnet USDC nightly routine (~30 minutes at ~14% once
# a day) the strike must hold the spike — settlement does — so it sits ~21bp
# above the rate at every other hour. Referenced to the strike, spot read as
# "lagging" 22 hours a day and the bid carried ~10bp for an edge the floating
# buyer does not have. Referenced to either spike-free level it reads zero. On
# the way up the calm level rises with the strike, so only the strike's lag is
# charged (the median alone charged ~3x the real edge on the 2026-09-22 move);
# on the way down after an excursion the median still sits above the falling
# rate and charges the decline in progress (the calm level alone let chase-down
# harvest +33% on the whale span). Hence the higher of the two.

ROUTINE = dict(calm=BASE, share=0.0021)          # ~30 min at 14% in a 24h window


def _routine_state(spot_delta=0.0):
    """A quiet hour under the routine: strike and mean both hold one spike, the
    calm level and spot do not."""
    calm, share = ROUTINE["calm"], ROUTINE["share"]
    return dict(base12h=calm + share, mean72h=calm + share,
                spot2h=calm + spot_delta, calm_cc=calm, calm_spot_cc=calm)


def test_omitting_the_calm_level_references_momentum_to_the_strike():
    """The pre-routine definition, bit-identical, so every caller and test that
    never passed `calm_cc` measures exactly what it measured before."""
    for state in (dict(), dict(spot2h=BASE + 0.008), dict(base12h=BASE + 0.004, spot2h=BASE - 0.002)):
        plain = q(**state)
        explicit = q(**state, calm_cc=state.get("base12h", BASE))
        assert plain["calm_cc"] is None and plain["mom_ref_cc"] == plain["base_cc"]
        for k in ("sig_mom", "up_cc", "lo_cc", "up_premium_apy", "lo_premium_apy"):
            assert plain[k] == explicit[k]


def test_a_quiet_hour_under_the_routine_quotes_the_anchor_on_both_sides():
    """The change this reference exists for. With no excursion in the last two
    hours the floating buyer has no edge (their settlement holds the same spike
    the strike does), so neither side may carry a momentum charge."""
    r = q(**_routine_state())
    assert r["sig_mom"] == pytest.approx(0.0, abs=1e-15)
    assert r["sig_rev"] == pytest.approx(0.0, abs=1e-15)
    assert r["lo_cc_signal"] == pytest.approx(DEFAULT_PARAMS.anchor, abs=1e-15)
    assert r["up_cc_signal"] == pytest.approx(DEFAULT_PARAMS.anchor, abs=1e-15)


def test_referenced_to_the_strike_the_same_hour_taxes_the_floating_buyer():
    """The behaviour being retired, kept as the negative control: the strike
    reference reads the routine's share as spot lag and charges the bid ~10bp,
    which is ~20% of a day's collateral at 8x for a buyer with no edge."""
    state = _routine_state(); state.pop("calm_cc")
    r = q(**state)
    assert r["sig_mom"] == pytest.approx(-ROUTINE["share"], abs=1e-15)
    assert r["lo_cc_signal"] == pytest.approx(
        DEFAULT_PARAMS.anchor + DEFAULT_PARAMS.k_mom * ROUTINE["share"], abs=1e-15)
    assert drag(r["lo_cc_signal"]) > 0.15


def test_the_spike_itself_still_reads_as_momentum():
    """During the excursion spot is far above BOTH references, so the offer is
    charged exactly as before. The bid floor reads the strike, which has not
    moved yet, so it holds the bid at the quiet-day bid rather than below it."""
    live = q(**_routine_state(spot_delta=0.025))          # spot2h ~6.8% mid-spike
    assert live["sig_mom"] == pytest.approx(0.025, abs=1e-15)
    assert live["up_cc_signal"] > DEFAULT_PARAMS.anchor
    assert live["ratchet_cc"] == 0.0 and not live["ratchet_bound"]
    assert live["lo_cc"] == pytest.approx(DEFAULT_PARAMS.anchor, abs=1e-15)


# ── the routine window ────────────────────────────────────────────────
# Unix times on 2026-09-19 UTC. The routine starts ~23:20–23:50 and the 2h spot
# carries it for two hours after, so the window runs 23:00 → 03:00.
def _utc(h, m):
    return 1_789_776_000 + h * 3600 + m * 60          # 2026-09-19 00:00:00 UTC


TOP_RATE = IRM["r0"] + IRM["r1"] + IRM["r2"]        # the curve at 100% utilization


def test_the_window_covers_the_routine_and_its_two_hour_tail_only():
    assert NIGHTLY.window_utc == (23 * 60, 3 * 60)
    for h, m in ((23, 0), (23, 50), (0, 0), (1, 30), (2, 59)):
        assert in_routine_window(_utc(h, m), NIGHTLY), (h, m)
    for h, m in ((22, 59), (3, 0), (12, 0), (20, 42)):
        assert not in_routine_window(_utc(h, m), NIGHTLY), (h, m)
    assert in_routine_window(_utc(0, 0) + 86400 * 30, NIGHTLY)   # any day, same clock


def test_the_allowance_is_a_routine_length_spike_at_the_curves_top():
    """The lift a `max_minutes` pin at 100% utilization puts on a 2h average,
    measured from the calm level; never negative."""
    assert NIGHTLY.max_minutes == 60
    expect = (TOP_RATE - BASE) * 60 / 120
    assert routine_allowance_cc(BASE, **IRM, routine=NIGHTLY) == pytest.approx(expect)
    assert routine_allowance_cc(TOP_RATE + 0.01, **IRM, routine=NIGHTLY) == 0.0


def test_inside_the_window_a_routine_sized_spike_prices_at_the_anchor():
    """The change the window exists for: the whale's nightly spike, seen at
    01:00 UTC with the 2h spot ~6.8%, no longer shuts either side."""
    r = q(**_routine_state(spot_delta=0.025), at_ts=_utc(1, 0))
    assert r["routine_active"]
    assert r["guard_spot_cc"] == pytest.approx(BASE)          # spot net of the routine
    assert r["sig_mom"] == pytest.approx(0.0, abs=1e-15)
    assert r["ratchet_cc"] == 0.0 and not r["ratchet_bound"]
    assert r["up_premium_apy"] == pytest.approx(math.expm1(DEFAULT_PARAMS.anchor), rel=1e-6)
    assert r["lo_premium_apy"] == pytest.approx(math.expm1(DEFAULT_PARAMS.anchor), rel=1e-6)


def test_the_same_spike_outside_the_window_is_charged_as_before():
    """Negative control — and the whole safety argument: a spike at any other
    hour is not the routine, so momentum fires exactly as it always did."""
    live = q(**_routine_state(spot_delta=0.025), at_ts=_utc(14, 0))
    plain = q(**_routine_state(spot_delta=0.025))
    assert not live["routine_active"] and live["guard_spot_cc"] == live["spot2h_cc"]
    for k in ("sig_mom", "ratchet_cc", "up_premium_apy", "lo_premium_apy"):
        assert live[k] == plain[k]
    assert live["up_cc"] > DEFAULT_PARAMS.anchor


def test_inside_the_window_only_the_excess_over_the_routine_is_charged():
    """A spike deeper or longer than the routine (someone piggybacking, or the
    routine running long) is charged for what exceeds the allowance, not from
    the calm level."""
    allowance = routine_allowance_cc(BASE, **IRM, routine=NIGHTLY)
    excess = 0.015
    r = q(**_routine_state(spot_delta=allowance + excess), at_ts=_utc(0, 30))
    assert r["routine_active"]
    assert r["guard_spot_cc"] == pytest.approx(BASE + excess)
    assert r["sig_mom"] == pytest.approx(excess)
    assert r["up_cc_signal"] == pytest.approx(DEFAULT_PARAMS.anchor + DEFAULT_PARAMS.k_mom * excess)
    assert r["ratchet_cc"] == 0.0            # the bid floor reads the strike, which has not moved


def test_the_window_touches_nothing_but_the_two_spot_keyed_guards():
    """Reversion and the offer floor read base and mean, not spot, and the
    calm level itself is untouched. In a quiet hour inside the window the
    quote is bit-identical to the same hour outside it."""
    for state in (_routine_state(), dict(base12h=BASE + 0.004, mean72h=BASE - 0.002,
                                         spot2h=BASE, calm_cc=BASE, calm_spot_cc=BASE)):
        inside, outside = q(**state, at_ts=_utc(0, 15)), q(**state, at_ts=_utc(9, 0))
        assert inside["routine_active"] and not outside["routine_active"]
        for k in ("sig_rev", "offer_floor_cc", "calm_cc", "up_premium_apy", "lo_premium_apy"):
            assert inside[k] == outside[k]


def test_inside_the_window_a_downward_move_is_charged_exactly_as_outside():
    """The allowance shaves upward excursions only. A spot below the quiet
    level inside the window must read the same negative momentum, and the same
    bid charge, as at any other hour (review finding on the first cut)."""
    down = dict(base12h=BASE, mean72h=BASE, spot2h=BASE - 0.01, calm_cc=BASE,
                calm_spot_cc=BASE - 0.01)
    inside, outside = q(**down, at_ts=_utc(1, 0)), q(**down, at_ts=_utc(13, 0))
    assert inside["routine_active"] and not outside["routine_active"]
    assert inside["guard_spot_cc"] == inside["spot2h_cc"]
    assert inside["sig_mom"] == outside["sig_mom"] == pytest.approx(-0.01)
    for k in ("up_premium_apy", "lo_premium_apy", "ratchet_cc"):
        assert inside[k] == outside[k]
    # And a small upward move inside the allowance is shaved to zero, not below.
    small = q(**_routine_state(spot_delta=0.005), at_ts=_utc(1, 0))
    assert small["guard_spot_cc"] == pytest.approx(BASE) and small["sig_mom"] == pytest.approx(0.0, abs=1e-15)


def test_no_clock_or_no_calm_level_means_the_window_is_off():
    """Both are the safe direction: momentum fires on the routine as before."""
    spike = _routine_state(spot_delta=0.025)
    assert not q(**spike)["routine_active"]
    no_calm = dict(spike); no_calm.pop("calm_cc")
    r = q(**no_calm, at_ts=_utc(1, 0))
    assert not r["routine_active"] and r["sig_mom"] == pytest.approx(0.025 - ROUTINE["share"])
    assert "routine_active" in q()                       # always reported


def test_no_calm_spot_means_the_window_is_off():
    """The shave needs to know where the rate sits under the spike. Without
    the calm spot there is nothing to shave down to, and the window stays shut
    rather than falling back to the reference."""
    spike = _routine_state(spot_delta=0.025)
    no_spot = dict(spike); no_spot.pop("calm_spot_cc")
    r = q(**no_spot, at_ts=_utc(1, 0))
    assert not r["routine_active"] and r["guard_spot_cc"] == r["spot2h_cc"]
    assert r["sig_mom"] == pytest.approx(0.025)


# ── the routine window shaves to the rate under the spike ─────────────
#
# Aave mainnet USDC, block 26094116, 2026-10-01 01:15:59 UTC: the bid the
# buyer behind the Sep 30 episode entered at. The strike still held that
# daytime episode, so the calm level (the reference) was 5.11%; the 2h spot
# held the nightly spike (7.16%); the rate outside the routine's slot over the
# last 2h of clock time was 4.38%. Read from chain with this branch's walk.

OCT1 = dict(base12h=0.05280974537549191, mean72h=0.047198851658997294,
            spot2h=0.0716430462677751, quiet_cc=0.0434790558258762,
            calm_cc=0.0511123510835892, calm_spot_cc=0.04377658888343751,
            r0=0.0, r1=0.044, r2=0.1,
            strike_error_cc=0.00122906709467685, strike_error_min_cc=0.000725020047838143,
            strike_error_cap_cc=0.018375)
OCT1_TS = 1_790_817_359


# ── the quiet level is capped at the kink rate ───────────────────────
#
# Aave mainnet USDT, block 26144060, 2026-10-08 00:21:23 UTC: a BUY_FLOATING
# entry. Two withdrawals a day apart (150M at 01:33 on 10-06, 120M at 03:01 on
# 10-07) held the rate above 6.3% for 41 of the last 72h; it was back at 4.87%.
# The strike still held both (7.53%), and so did the 72h median: quiet read
# 6.53% against a 4.40% kink rate. Read from chain with the deployed walk.

OCT8_USDT = dict(base_cc=0.07527060080867667, mean72h_cc=0.06302946615671769,
                 spot2h_cc=0.04870324538989239, quiet_cc=0.06525004738756443,
                 calm_cc=0.07527060080867667, calm_spot_cc=0.04870324538989239,
                 r0=0.0, r1=0.044, r2=0.1,
                 strike_error_cc=0.00017676987706494174, strike_error_min_cc=-0.00010847091839849554,
                 strike_error_cap_cc=0.018375)
OCT8_USDT_PARAMS = SignalParams(anchor=0.0002, k_rev=0.3, k_mom=0.8, floor_min=0.0001,
                                strike_error_tolerance=0.0004)


def test_oct8_usdt_a_median_held_up_by_two_spikes_does_not_weaken_the_bid_floor():
    """Uncapped, the reference was the contaminated 6.53% median: floor 100bp,
    the kappa terms (251bp) set the bid and the buyer received 5.01% against a
    ~4.5% settlement. Capped at the 4.40% kink rate the floor is 313bp and binds:
    the buyer receives the kink rate less the anchor."""
    r = compute_signal_premium(**OCT8_USDT, params=OCT8_USDT_PARAMS, routine=None)
    kink = OCT8_USDT["r0"] + OCT8_USDT["r1"]
    assert r["reversion_ref_cc"] == pytest.approx(kink)
    assert r["ratchet_cc"] == pytest.approx(OCT8_USDT["base_cc"] - kink)
    assert r["lo_cc_signal"] == pytest.approx(0.025126, abs=1e-6)      # what was posted (254bp APY)
    assert r["ratchet_bound"] and r["strike_error_charged_lo_cc"] == 0.0
    assert r["lo_cc"] == pytest.approx(OCT8_USDT_PARAMS.anchor + OCT8_USDT["base_cc"] - kink)
    assert OCT8_USDT["base_cc"] - r["lo_cc"] == pytest.approx(kink - OCT8_USDT_PARAMS.anchor)


def test_after_an_episode_the_bid_is_the_bid_of_a_quiet_day_at_the_rate_now():
    """A market whose normal sits well under its kink (here 40bp), after an
    episode long enough to drag the 72h median above the kink. The rate is back
    at its own level while the strike still holds the episode. The kink cap
    alone would let the buyer receive the kink rate less the anchor, 40bp over
    where the rate settles; capped at the calm spot the buyer receives the rate
    now less the anchor — the bid of a quiet day at that level."""
    normal = KINK_RATE - 0.004
    after = dict(base12h=0.075, mean72h=0.063, spot2h=normal, quiet_cc=0.065,
                 calm_cc=0.075, calm_spot_cc=normal, routine=None)
    r = q(**after)
    assert r["reversion_ref_cc"] == pytest.approx(normal) and r["ratchet_bound"]
    assert 0.075 - r["lo_cc"] == pytest.approx(normal - DEFAULT_PARAMS.anchor)
    quiet_day = q(base12h=normal, mean72h=normal, spot2h=normal, quiet_cc=normal,
                  calm_cc=normal, calm_spot_cc=normal, routine=None)
    assert normal - quiet_day["lo_cc"] == pytest.approx(0.075 - r["lo_cc"])
    kink_only = q(**{**after, "calm_spot_cc": None})
    assert kink_only["reversion_ref_cc"] == pytest.approx(KINK_RATE)
    assert r["lo_cc"] - kink_only["lo_cc"] == pytest.approx(KINK_RATE - normal)
    # While the episode is still on (rate above the kink), the kink binds.
    during = q(**{**after, "spot2h": 0.08, "calm_spot_cc": 0.08})
    assert during["reversion_ref_cc"] == pytest.approx(KINK_RATE)


def test_after_an_episode_under_the_routine_the_bid_is_the_quiet_day_bid_with_the_routine():
    """The same, on the market with the nightly routine, at a daytime hour. The
    rate is back at its own level and the routine goes on, so the quiet day to
    match is one at that level WITH the nightly spike in its strike: the buyer
    receives the level plus the routine's share less the anchor, as there."""
    normal, share = KINK_RATE - 0.004, 0.002
    after = dict(base12h=0.075, mean72h=0.063, spot2h=normal, quiet_cc=0.065,
                 calm_cc=0.075 - share, calm_spot_cc=normal, at_ts=_utc(12, 0))
    r = q(**after)
    assert r["routine_strike_lift_cc"] == pytest.approx(share)
    assert r["reversion_ref_cc"] == pytest.approx(normal + share) and r["ratchet_bound"]
    quiet_day = q(base12h=normal + share, mean72h=normal + share, spot2h=normal,
                  quiet_cc=normal, calm_cc=normal, calm_spot_cc=normal, at_ts=_utc(12, 0))
    assert (normal + share) - quiet_day["lo_cc"] == pytest.approx(0.075 - r["lo_cc"])


def test_oct1_inside_the_window_momentum_reads_the_rate_under_the_spike():
    """Shaved down to the reference, the spot read exactly 5.11% and momentum
    read zero while the rate under the spike was 73bp below it. Shaved to the
    calm spot, momentum reads the same -73bp it reads at any other hour."""
    r = q(**OCT1, at_ts=OCT1_TS)
    assert r["routine_active"]
    assert r["guard_spot_cc"] == pytest.approx(OCT1["calm_spot_cc"])
    assert r["sig_mom"] == pytest.approx(OCT1["calm_spot_cc"] - OCT1["calm_cc"])
    assert r["sig_mom"] == pytest.approx(-0.007336, abs=1e-6)
    assert r["lo_cc_signal"] == pytest.approx(0.005529, abs=1e-6)        # 55bp, was 7.6bp
    outside = q(**{**OCT1, "spot2h": OCT1["calm_spot_cc"]}, at_ts=OCT1_TS + 6 * 3600)
    assert not outside["routine_active"] and outside["sig_mom"] == pytest.approx(r["sig_mom"])
    # The shipped shave, reproduced by handing it the reference as the calm spot.
    shipped = q(**{**OCT1, "calm_spot_cc": OCT1["calm_cc"]}, at_ts=OCT1_TS)
    assert shipped["sig_mom"] == 0.0
    assert shipped["lo_cc_signal"] == pytest.approx(0.000761, abs=1e-6)
    # At this tick the bid floor binds over either signal (the strike sat 76bp
    # over the quiet level plus the routine's lift), so the posted bid is the
    # same: the floor reads the strike, momentum reads spot, and here the
    # strike's gap was the larger.
    assert r["ratchet_bound"] and shipped["ratchet_bound"]
    assert r["lo_premium_apy"] == shipped["lo_premium_apy"]


def test_inside_the_window_a_drop_below_the_reference_is_charged_on_the_bid():
    """The strike at the quiet level and the rate under the spike fallen below
    it. Momentum reads the drop exactly as it would at noon, and the bid floor,
    referenced to the calm spot, charges all of it rather than k_mom of it."""
    state = dict(base12h=BASE + ROUTINE["share"], mean72h=BASE + ROUTINE["share"],
                 spot2h=BASE + 0.02, quiet_cc=BASE, calm_cc=BASE, calm_spot_cc=BASE - 0.004)
    inside = q(**state, at_ts=_utc(1, 30))
    noon = q(**{**state, "spot2h": BASE - 0.004}, at_ts=_utc(12, 0))
    assert inside["routine_active"] and inside["ratchet_bound"]
    assert inside["sig_mom"] == pytest.approx(-0.004) == noon["sig_mom"]
    assert inside["lo_premium_apy"] == pytest.approx(noon["lo_premium_apy"])
    assert inside["reversion_ref_cc"] == pytest.approx(BASE - 0.004 + inside["routine_strike_lift_cc"])
    shipped = q(**{**state, "calm_spot_cc": BASE}, at_ts=_utc(1, 30))
    assert shipped["sig_mom"] == 0.0
    assert inside["lo_premium_apy"] > shipped["lo_premium_apy"] + DEFAULT_PARAMS.k_mom * 0.004 * 0.99


def test_inside_the_window_a_rise_that_is_not_the_routine_is_charged_on_the_offer():
    """The rate under the spike above the reference: a move the strike has
    not absorbed yet. The shave stops at it, so the offer is charged for the
    lag as at any other hour instead of being shaved down to the reference."""
    state = dict(base12h=BASE + ROUTINE["share"], mean72h=BASE + ROUTINE["share"],
                 spot2h=BASE + 0.03, quiet_cc=BASE, calm_cc=BASE, calm_spot_cc=BASE + 0.005)
    inside = q(**state, at_ts=_utc(0, 30))
    assert inside["routine_active"]
    assert inside["sig_mom"] == pytest.approx(0.005)
    assert inside["up_cc_signal"] == pytest.approx(
        DEFAULT_PARAMS.anchor + DEFAULT_PARAMS.k_mom * 0.005, abs=1e-12)
    assert q(**{**state, "calm_spot_cc": BASE}, at_ts=_utc(0, 30))["sig_mom"] == 0.0


def test_a_market_with_no_routine_has_no_window_at_any_hour():
    """Aave mainnet USDT: no scheduled flow, so a spike in the 23:00 hour is a
    spike. With the clock supplied and the reference levels supplied, momentum
    still fires exactly as it does at noon — the market's routine, not the
    engine's clock, is what opens the window."""
    spike = _routine_state(spot_delta=0.025)
    inside = q(**spike, at_ts=_utc(1, 0), routine=None)
    noon = q(**spike, at_ts=_utc(12, 0), routine=None)
    usdc = q(**spike, at_ts=_utc(1, 0))
    assert not inside["routine_active"] and not noon["routine_active"]
    assert inside["guard_spot_cc"] == inside["spot2h_cc"]
    assert inside["up_cc_signal"] > DEFAULT_PARAMS.anchor and inside["routine_allowance_cc"] == 0.0
    for k in ("sig_mom", "ratchet_cc", "up_premium_apy", "lo_premium_apy"):
        assert inside[k] == noon[k]
    assert usdc["routine_active"] and usdc["up_premium_apy"] < inside["up_premium_apy"]
    # Omitting the routine is the same as having none — the engine's default.
    plain = compute_signal_premium(spike["base12h"], spike["mean72h"], spike["spot2h"],
                                   calm_cc=spike["calm_cc"], at_ts=_utc(1, 0), **IRM)
    assert not plain["routine_active"] and plain["up_premium_apy"] == inside["up_premium_apy"]


def test_a_genuine_move_is_measured_from_the_calm_level_not_the_strike():
    """A real shift the strike has not caught up with is the momentum term's
    whole purpose, and it must survive the re-reference: spot above the quiet
    level charges the offer, below it charges the bid — monotone in the gap."""
    ups = [q(**_routine_state(spot_delta=d))["up_cc_signal"] for d in (-0.004, -0.001, 0.0, 0.001, 0.004)]
    assert ups == sorted(ups)


def test_the_rotation_identity_holds_with_a_quiet_reference():
    r = q(**{**_routine_state(spot_delta=0.003), "mean72h": BASE})
    assert r["up_cc_signal"] + r["lo_cc_signal"] == pytest.approx(2 * DEFAULT_PARAMS.anchor, abs=1e-15)


def test_the_calm_level_enters_the_bid_floor_only_as_the_routines_lift():
    """The offer floor reads the strike against the mean and never the calm
    level. The bid floor reads the strike against the quiet level plus the
    routine's lift, and `base - calm` IS that lift: lowering the calm level
    raises the reference and lowers the floor, up to the allowance a
    routine-sized spike can put on a strike window, and no further."""
    state = dict(base12h=KINK_RATE + 0.01, mean72h=KINK_RATE + 0.003, spot2h=KINK_RATE + 0.05,
                 quiet_cc=KINK_RATE)
    a = q(**state, calm_cc=KINK_RATE + 0.01)          # no routine share in the strike
    b = q(**state, calm_cc=KINK_RATE + 0.008)         # 20bp of it
    c = q(**state, calm_cc=KINK_RATE - 0.05)          # more than a routine can put there
    cap = (TOP_RATE - KINK_RATE) * NIGHTLY.max_minutes / (24 * 60)
    assert a["ratchet_cc"] == pytest.approx(0.01)
    assert b["ratchet_cc"] == pytest.approx(0.008)
    assert c["ratchet_cc"] == pytest.approx(0.01 - cap) and c["routine_strike_lift_cc"] == pytest.approx(cap)
    assert a["offer_floor_cc"] == b["offer_floor_cc"] == c["offer_floor_cc"]
    # And the mean alone moves the offer floor, never the bid floor.
    d = q(**{**state, "mean72h": KINK_RATE + 0.03}, calm_cc=KINK_RATE + 0.01)
    assert d["ratchet_cc"] == a["ratchet_cc"] and d["offer_floor_cc"] > a["offer_floor_cc"]


def test_a_non_finite_quiet_level_raises():
    with pytest.raises(ValueError, match="finite"):
        q(calm_cc=float("nan"))


def test_a_partly_absorbed_move_is_charged_only_for_the_strikes_lag():
    """The 2026-09-22 case, at the engine: nine hours into a 4.4% → 5.2% move
    the strike holds 9/24 of it and the calm level 9/22. The momentum charge is
    κ × (spot − calm), i.e. about κ × the strike's lag — not κ × the whole move,
    which is what the old 72h-median reference charged (54bp vs ~13bp)."""
    old, new = 0.044, 0.052
    base = (9 * new + 15 * old) / 24
    calm = (9 * new + 13 * old) / 22
    r = q(base12h=base, mean72h=old, spot2h=new, calm_cc=calm)
    lag = new - base
    assert r["sig_mom"] == pytest.approx(new - calm)
    assert r["sig_mom"] == pytest.approx(lag, rel=0.1)
    # The old reference (a median still at the pre-move level) read the whole move.
    stale = q(base12h=base, mean72h=old, spot2h=new, calm_cc=old)
    assert stale["sig_mom"] == pytest.approx(new - old)
    assert stale["sig_mom"] / r["sig_mom"] == pytest.approx(22 / 13, rel=1e-6)   # 13 old hours kept
    assert stale["up_cc"] > r["up_cc"]


def test_the_reference_is_the_higher_of_the_two_levels():
    """Up-move: the calm level has risen with the strike, the median has not;
    the calm level is the reference and only the lag is charged. Down-move
    after an excursion: the median still sits at the old high level, the calm
    level has fallen with the rate; the median is the reference and the
    decline still in progress is charged on the floating side."""
    up = q(base12h=0.050, mean72h=0.046, spot2h=0.052, quiet_cc=0.0433, calm_cc=0.0495)
    assert up["mom_ref_cc"] == 0.0495 and up["sig_mom"] == pytest.approx(0.0025)
    down = q(base12h=0.092, mean72h=0.11, spot2h=0.088, quiet_cc=0.124, calm_cc=0.0924)
    assert down["mom_ref_cc"] == 0.124 and down["sig_mom"] == pytest.approx(-0.036)
    assert down["lo_cc"] > 0.02                              # the floating buyer pays for the decline
    # One level alone is accepted and used; both recorded.
    only = q(base12h=0.050, mean72h=0.046, spot2h=0.052, quiet_cc=0.0433)
    assert only["mom_ref_cc"] == 0.0433 and only["calm_cc"] is None


def test_the_signal_overrides_are_the_five_numbers_and_nothing_else():
    with pytest.raises(ValueError, match="unknown field"):
        params_with_overrides({"quiet_hours": 24}, DEFAULT_PARAMS)


# ── the floor ─────────────────────────────────────────────────────────

@pytest.mark.parametrize("shock", [0.01, 0.05, 0.5, 5.0])
def test_neither_side_can_be_pushed_below_the_floor(shock):
    """A signal of any magnitude, in either direction, on either side."""
    for r in (q(base12h=BASE + shock, mean72h=BASE), q(base12h=max(BASE - shock, 0.0), mean72h=BASE),
              q(spot2h=BASE + shock), q(spot2h=max(BASE - shock, 0.0))):
        assert r["up_premium_apy"] >= DEFAULT_PARAMS.floor_min - 1e-15
        assert r["lo_premium_apy"] >= DEFAULT_PARAMS.floor_min - 1e-15


def test_the_disfavoured_side_reaches_the_floor_not_zero():
    """The whole point of floor_min: a side both signals mark as disfavoured
    still carries model-risk margin rather than being given away."""
    r = q(base12h=BASE + 0.02, mean72h=BASE, spot2h=BASE - 0.02)
    assert r["up_premium_apy"] == pytest.approx(DEFAULT_PARAMS.floor_min)
    assert r["up_floored"]


# ── the reversion floor on the bid ────────────────────────────────────

def test_the_floor_reads_the_strike_not_spot():
    """Spot alone, however high, moves no floor: the buyer is struck at the
    strike, and until the strike has moved there is nothing to harvest. The
    bid sits at the quiet-day bid, not below it."""
    for spot in (KINK_RATE, KINK_RATE + 0.05, TOP_RATE):
        r = q(spot2h=spot, quiet_cc=BASE, calm_cc=BASE)
        assert r["ratchet_cc"] == 0.0 and not r["ratchet_bound"]
        assert r["lo_cc"] == pytest.approx(DEFAULT_PARAMS.anchor, abs=1e-15)


def test_the_floor_tracks_the_strikes_gap_over_the_reference_and_caps_at_slope2():
    assert reversion_floor(BASE, BASE, IRM["r2"]) == 0.0
    assert reversion_floor(BASE - 0.01, BASE, IRM["r2"]) == 0.0
    assert reversion_floor(BASE + 0.03, BASE, IRM["r2"]) == pytest.approx(0.03)
    assert reversion_floor(BASE + IRM["r2"], BASE, IRM["r2"]) == pytest.approx(IRM["r2"])
    # Beyond slope2 the cap holds: the floor never exceeds the largest move one
    # pin of utilization can produce.
    assert reversion_floor(BASE + 5.0, BASE, IRM["r2"]) == pytest.approx(IRM["r2"])


def test_the_floored_bid_is_the_quiet_day_bid():
    """The statement the floor makes: with the strike above the level the rate
    returns to, the bid is `reference - anchor` — exactly where a quiet day's
    bid sits — whatever spot and the mean are doing."""
    for base, mean, spot in ((BASE + 0.0043, BASE + 0.0014, BASE),         # spike over, strike still holds it
                             (BASE + 0.012, BASE + 0.004, BASE + 0.02),    # mid-step, hour 8
                             (BASE + 0.02, BASE + 0.02, BASE + 0.02)):     # step held 24h, median not yet
        r = q(base12h=base, mean72h=mean, spot2h=spot, quiet_cc=BASE, calm_cc=base)
        assert r["ratchet_bound"]
        assert r["reversion_ref_cc"] == pytest.approx(BASE)
        assert base - r["lo_cc"] == pytest.approx(BASE - DEFAULT_PARAMS.anchor, abs=1e-12)
    quiet_day = q(quiet_cc=BASE, calm_cc=BASE)
    assert BASE - quiet_day["lo_cc"] == pytest.approx(BASE - DEFAULT_PARAMS.anchor, abs=1e-15)


def test_a_level_the_median_has_absorbed_is_not_a_spike():
    """Same strike, two histories: one where the rate has held there long
    enough for the median to move (a step, ~36h in) and one where it just
    arrived. Below the kink only the second is a spike, and only the second may
    fire; on the first the kappa terms alone price the day."""
    level, before = BASE, BASE - 0.008                   # a step up to just under the kink
    held = q(base12h=level, mean72h=level, spot2h=level, quiet_cc=level, calm_cc=level)
    fresh = q(base12h=level, mean72h=before, spot2h=level, quiet_cc=before, calm_cc=level)
    assert held["ratchet_cc"] == 0.0 and not held["ratchet_bound"]
    assert held["lo_cc"] == pytest.approx(DEFAULT_PARAMS.anchor, abs=1e-15)
    assert fresh["ratchet_cc"] == pytest.approx(level - before) and fresh["ratchet_bound"]


def test_above_the_kink_the_median_cannot_absorb_the_level():
    """The quiet level is capped at the kink rate. A level above the kink that
    the median has absorbed — a lasting stress, or a push held past ~36h — keeps
    the bid at the kink-day bid for as long as it sits there; a fresh one is
    charged from the kink, not from a quiet level below it."""
    level = KINK_RATE + 0.027
    held = q(base12h=level, mean72h=level, spot2h=level, quiet_cc=level, calm_cc=level)
    fresh = q(base12h=level, mean72h=BASE, spot2h=level, quiet_cc=BASE, calm_cc=level)
    assert held["reversion_ref_cc"] == pytest.approx(KINK_RATE)
    assert held["ratchet_cc"] == pytest.approx(level - KINK_RATE) and held["ratchet_bound"]
    assert held["lo_cc"] == pytest.approx(DEFAULT_PARAMS.anchor + level - KINK_RATE)
    assert fresh["reversion_ref_cc"] == pytest.approx(BASE)          # quiet under the kink: unchanged
    assert fresh["ratchet_cc"] == pytest.approx(level - BASE)


def test_the_floor_holds_after_spot_has_reverted():
    """The hole the spot-keyed form had: a 6h spike ends, spot is back at the
    quiet level, and the strike still holds the spike for the rest of its
    window. The floating buyer entering now receives the strike and pays the
    quiet level; that whole gap is charged, not the 65% the momentum term
    reaches on its own."""
    gap = 0.0043
    r = q(base12h=BASE + gap, mean72h=BASE + 0.0014, spot2h=BASE, quiet_cc=BASE, calm_cc=BASE + gap)
    assert r["ratchet_cc"] == pytest.approx(gap) and r["ratchet_bound"]
    assert r["lo_cc"] == pytest.approx(DEFAULT_PARAMS.anchor + gap, abs=1e-12)
    assert r["lo_cc_signal"] < r["lo_cc"]


def test_the_floor_only_ever_lowers_the_bid():
    """A guard must widen, never narrow. `up` is untouched by it entirely."""
    calm = q(quiet_cc=BASE, calm_cc=BASE)
    spike = q(base12h=BASE + 0.02, quiet_cc=BASE, calm_cc=BASE + 0.02)
    assert spike["lo_cc"] > calm["lo_cc"]
    assert spike["lo_cc"] >= spike["lo_cc_signal"]
    assert spike["ratchet_bound"]
    assert spike["up_cc"] == max(spike["up_cc_signal"], spike["offer_floor_cc"])


def test_a_strike_below_the_reference_relaxes_the_bound_below_the_anchor():
    """The gap is signed. A rate that has FALLEN below its quiet level leaves
    the bound below the anchor, where the kappa terms (the decline in progress)
    decide the bid; the floor never props a falling bid up."""
    down = q(base12h=BASE - 0.004, mean72h=BASE, spot2h=BASE - 0.006, quiet_cc=BASE, calm_cc=BASE - 0.004)
    assert down["ratchet_cc"] == 0.0 and not down["ratchet_bound"]
    assert down["lo_cc"] == pytest.approx(down["lo_cc_signal"], abs=1e-15)
    assert down["lo_cc"] > DEFAULT_PARAMS.anchor


def test_the_routines_lift_is_measured_on_the_strike_and_capped():
    """`base - calm` is the routine slot's contribution to the strike window;
    the reference carries it so a quiet night under the routine reads no gap.
    It is capped at what a routine-sized spike can put there, so a push timed
    into the slot cannot widen it, and it is zero for a market with no routine
    (`calm == base`) or with no calm level."""
    calm, share = ROUTINE["calm"], ROUTINE["share"]
    assert routine_strike_lift_cc(calm + share, calm, calm, **IRM, routine=NIGHTLY) == pytest.approx(share)
    cap = (TOP_RATE - calm) * NIGHTLY.max_minutes / (24 * 60)
    assert routine_strike_lift_cc(calm + 0.02, calm, calm, **IRM, routine=NIGHTLY) == pytest.approx(cap)
    assert routine_strike_lift_cc(calm, calm + 0.01, calm, **IRM, routine=NIGHTLY) == 0.0
    assert routine_strike_lift_cc(calm + share, calm, calm, **IRM, routine=None) == 0.0
    assert routine_strike_lift_cc(calm + share, None, calm, **IRM, routine=NIGHTLY) == 0.0
    night = q(**_routine_state(), quiet_cc=calm)
    assert night["routine_strike_lift_cc"] == pytest.approx(share)
    assert night["ratchet_cc"] == 0.0 and night["lo_cc"] == pytest.approx(DEFAULT_PARAMS.anchor, abs=1e-15)


def test_a_live_spike_closes_new_bid_entries_at_8x():
    """The floor's purpose, stated as the thing it actually does: with the
    strike carrying a spike the quiet level has not, the bid exceeds base/(M-1),
    the level above which a new BUY_FLOATING position is liquidatable on an
    unchanged rate. That is an entry circuit breaker, and it is intended."""
    spike_rate = KINK_RATE + 0.05
    r = q(base12h=spike_rate, mean72h=BASE, spot2h=spike_rate, quiet_cc=BASE, calm_cc=spike_rate,
          leverage=M)
    assert r["lo_premium_apy"] > spike_rate / (M - 1.0)
    assert r["closes_lo"] and not r["closes_up"]


# ── the offer floor ───────────────────────────────────────────────────
#
# The bid ratchet's mirror. The trade it exists for: the rate sitting at the
# kink, the 72h mean held 20-30bp above it by spikes, and the next day closing
# that gap. Over May-Aug 2026 buying fixed there won 86% of the time at +30% ROC
# per day, because k_rev alone charged a tenth of the edge.

def test_the_offer_floor_is_inert_when_the_mean_sits_at_or_below_the_kink():
    """Below the kink a quote under its mean is ordinary drift with no restoring
    force behind it; the guard contributes nothing and `up` is the signal alone."""
    for mean in (0.0, 0.02, KINK_RATE - 1e-9, KINK_RATE):
        for base in (0.0, mean / 2, mean):
            assert offer_floor(base, mean, **IRM) == 0.0
    r = q(base12h=BASE - 0.003, mean72h=BASE)          # BASE is under the kink
    assert r["offer_floor_cc"] == 0.0 and not r["offer_floor_bound"]
    assert r["up_cc"] == r["up_cc_signal"]


def test_a_quote_at_the_kink_under_an_elevated_mean_is_charged_the_gap():
    r = q(base12h=KINK_RATE, mean72h=KINK_RATE + 0.0025, spot2h=KINK_RATE)
    assert r["offer_floor_cc"] == pytest.approx(0.0025)
    assert r["offer_floor_bound"]
    assert r["up_cc"] == pytest.approx(0.0025)
    assert r["up_premium_apy"] >= 0.0025 - 1e-9


def test_the_offer_floor_is_keyed_on_the_mean_not_the_kink():
    """Same dip below the kink, two histories. Against a mean at the kink there is
    nothing above the kink to revert to and the floor is zero; against an
    elevated mean the floor is the gap from the kink up to it, scaled by how
    close the strike still is to the kink. The few bp of dip below the kink are
    never counted — that gap is not the trade's edge."""
    dip = KINK_RATE - 0.0001
    assert offer_floor(dip, KINK_RATE, **IRM) == 0.0
    assert offer_floor(dip, KINK_RATE + 0.0025, **IRM) == pytest.approx(0.0025 * 0.8)
    assert offer_floor(KINK_RATE, KINK_RATE + 0.0025, **IRM) == pytest.approx(0.0025)


# ── the offer floor's ramp: the rate has to be AT the kink ─────────────
#
# Aave mainnet USDT, 2026-09-29 12:44 UTC: a two-day excursion (4.38% → 6.07% on
# the 26th, back to 4.34% by the 28th) had reverted a day earlier, utilization
# sat at 92.2% against a 94% kink, and the offer was CLOSED at 68bp: the 72h mean
# (5.08%) still held the excursion and the floor read mean − kink rate. A mean
# above the kink is where the rate WAS; only a strike at the kink has the
# lopsided future the floor charges for.

USDT_IRM = dict(r0=0.0, r1=0.044, r2=0.10)                 # kink rate 4.40%
USDT_0929 = dict(base12h=0.04341, mean72h=0.05077, spot2h=0.04336,
                 quiet_cc=0.04955, calm_cc=0.04341)
USDT_PARAMS = SignalParams(anchor=0.0002, k_rev=0.3, k_mom=0.8, floor_min=0.0001)


def test_the_offer_floor_ramps_in_over_the_band_below_the_kink():
    from models.signal_premium import OFFER_FLOOR_BAND, offer_floor_ramp

    assert OFFER_FLOOR_BAND == 0.0005
    mean = KINK_RATE + 0.0030
    assert offer_floor_ramp(KINK_RATE + 0.01, **{k: IRM[k] for k in ("r0", "r1")}) == 1.0
    assert offer_floor_ramp(KINK_RATE, **{k: IRM[k] for k in ("r0", "r1")}) == 1.0
    assert offer_floor_ramp(KINK_RATE - OFFER_FLOOR_BAND / 2, **{k: IRM[k] for k in ("r0", "r1")}) == pytest.approx(0.5)
    assert offer_floor_ramp(KINK_RATE - OFFER_FLOOR_BAND, **{k: IRM[k] for k in ("r0", "r1")}) == 0.0
    assert offer_floor_ramp(0.0, **{k: IRM[k] for k in ("r0", "r1")}) == 0.0
    # Continuous through the kink: no cliff as the strike crosses it.
    steps = [offer_floor(KINK_RATE - OFFER_FLOOR_BAND * f, mean, **IRM) for f in (1.0, 0.75, 0.5, 0.25, 0.0)]
    assert steps == sorted(steps) and steps[0] == 0.0 and steps[-1] == pytest.approx(0.0030)
    assert max(b - a for a, b in zip(steps, steps[1:])) <= 0.0030 / 4 + 1e-12


def test_a_reverted_excursion_below_the_kink_leaves_the_offer_open():
    """The 2026-09-29 USDT state. Before the ramp: floor 67.7bp, offer closed.
    After: the strike sits 5.9bp under the kink rate, outside the band, so the
    floor is zero and the offer is the signal alone — both signals say a fixed
    buyer is disfavoured, so it lands on the 1bp floor."""
    r = compute_signal_premium(**{k: v for k, v in USDT_0929.items() if k in ("quiet_cc", "calm_cc")},
                               base_cc=USDT_0929["base12h"], mean72h_cc=USDT_0929["mean72h"],
                               spot2h_cc=USDT_0929["spot2h"], params=USDT_PARAMS, leverage=M, **USDT_IRM)
    assert r["offer_floor_cc"] == 0.0 and not r["offer_floor_bound"]
    assert r["up_premium_apy"] == pytest.approx(USDT_PARAMS.floor_min) and not r["closes_up"]
    assert r["lo_premium_apy"] == pytest.approx(0.00294, abs=0.00002)     # the bid is untouched
    # Same history with the strike AT the kink: the floor charges the full gap
    # and the offer is closed, as designed.
    at = compute_signal_premium(base_cc=USDT_IRM["r1"], mean72h_cc=USDT_0929["mean72h"],
                                spot2h_cc=USDT_IRM["r1"], quiet_cc=USDT_0929["quiet_cc"],
                                calm_cc=USDT_IRM["r1"], params=USDT_PARAMS, leverage=M, **USDT_IRM)
    assert at["offer_floor_cc"] == pytest.approx(0.05077 - 0.044) and at["closes_up"]


def test_the_ramp_does_not_touch_a_strike_at_or_above_the_kink():
    """Everything the floor was built for happens with the strike at the kink
    or above it; there the ramp is 1 and the floor is exactly what it was."""
    for base in (KINK_RATE, KINK_RATE + 0.001, KINK_RATE + 0.02):
        for mean in (KINK_RATE + 0.0025, KINK_RATE + 0.03, KINK_RATE + 0.5):
            assert offer_floor(base, mean, **IRM) == pytest.approx(
                min(max(mean - max(base, KINK_RATE), 0.0), IRM["r2"]))


def test_the_worst_one_tick_move_sees_the_offer_floor_at_the_kink():
    """With the ramp the floor is zero at the bottom of the curve and largest at
    the kink rate, so the box's corners alone would miss it; the kink rate is a
    third corner. Checked against a brute-force scan of the strike."""
    from models.signal_premium import worst_one_tick_move

    lo_r, hi_r = IRM["r0"], IRM["r0"] + IRM["r1"] + IRM["r2"]
    scan = 0.0
    for i in range(0, 201):
        base = lo_r + (hi_r - lo_r) * i / 200
        for mean in (lo_r, hi_r):
            for spot in (lo_r, hi_r):
                for quiet in (lo_r, hi_r):
                    for calm in (lo_r, hi_r):
                        r = compute_signal_premium(base, mean, spot, params=DEFAULT_PARAMS,
                                                   quiet_cc=quiet, calm_cc=calm, **IRM)
                        scan = max(scan, r["up_premium_apy"], r["lo_premium_apy"])
    assert worst_one_tick_move(DEFAULT_PARAMS, **IRM) == pytest.approx(scan - DEFAULT_PARAMS.floor_min, rel=1e-9)
    # And the floor at the kink is the binding offer corner: mean at the top of
    # the curve, strike at the kink, gap capped at r2.
    at_kink = compute_signal_premium(KINK_RATE, hi_r, lo_r, params=DEFAULT_PARAMS, quiet_cc=lo_r, calm_cc=lo_r, **IRM)
    assert at_kink["offer_floor_cc"] == pytest.approx(IRM["r2"])


def test_the_offer_floor_is_keyed_on_the_quote_not_on_spot():
    """The buyer strikes at the 12h quote, so that is the leg the edge is measured
    from. Spot moving does not move the floor; the quote moving does."""
    mean = KINK_RATE + 0.0030
    a = q(base12h=KINK_RATE, mean72h=mean, spot2h=KINK_RATE)
    b = q(base12h=KINK_RATE, mean72h=mean, spot2h=KINK_RATE + 0.0100)
    c = q(base12h=KINK_RATE + 0.0020, mean72h=mean, spot2h=KINK_RATE)
    assert a["offer_floor_cc"] == b["offer_floor_cc"] == pytest.approx(0.0030)
    assert c["offer_floor_cc"] == pytest.approx(0.0010)


def test_the_offer_floor_caps_at_slope2():
    assert offer_floor(KINK_RATE, KINK_RATE + IRM["r2"], **IRM) == pytest.approx(IRM["r2"])
    assert offer_floor(KINK_RATE, KINK_RATE + 5.0, **IRM) == pytest.approx(IRM["r2"])


def test_the_offer_floor_only_ever_raises_the_offer():
    """A guard must widen, never narrow. `lo` is untouched by it entirely."""
    calm = q(base12h=KINK_RATE, mean72h=KINK_RATE, spot2h=KINK_RATE)
    dip = q(base12h=KINK_RATE, mean72h=KINK_RATE + 0.0030, spot2h=KINK_RATE)
    assert dip["up_cc"] > calm["up_cc"]
    assert dip["up_cc"] >= dip["up_cc_signal"]
    assert dip["lo_cc"] == dip["lo_cc_signal"]          # the bid's bound sits below the anchor here
    assert not dip["ratchet_bound"]


@pytest.mark.parametrize("util", [0.905, 0.910, 0.920, 0.927])
def test_a_settled_rate_above_the_kink_leaves_the_offer_open(util):
    """Mirror of the bid-side regression below: a pool that has sat anywhere above
    its kink for days has base == mean, so the floor reads zero and BUY_FIXED
    quotes the anchor. The guard measures the gap to the mean, not the level."""
    rate = _rate_at_util(util)
    r = q(base12h=rate, mean72h=rate, spot2h=rate)
    assert not r["offer_floor_bound"]
    assert r["up_cc"] == pytest.approx(DEFAULT_PARAMS.anchor, abs=1e-15)


def test_the_offer_floor_flag_does_not_fire_on_a_clipped_signal():
    """`offer_floor_bound` must mean the guard bound, not that `max(signal, 0)`
    clipped a slightly-negative disfavoured signal below the kink."""
    r = q(base12h=BASE + 0.0020, mean72h=BASE, spot2h=BASE - 0.0020)
    assert r["offer_floor_cc"] == 0.0
    assert not r["offer_floor_bound"]
    assert r["up_floored"]


# ── the closure diagnostic ────────────────────────────────────────────

def test_closure_is_reported_not_acted_on():
    """Passing leverage must not move a single quote — it only labels them."""
    plain, labelled = q(spot2h=BASE + 0.02), q(spot2h=BASE + 0.02, leverage=M)
    for k in ("up_premium_apy", "lo_premium_apy", "up_cc", "lo_cc"):
        assert plain[k] == labelled[k]
    assert plain["closes_lo"] is None                # unknowable without leverage
    assert labelled["closes_lo"] is not None


def test_the_closure_threshold_matches_the_drag_law():
    r = q(leverage=M)
    assert r["close_threshold"] == pytest.approx(BASE / (M - 1.0))
    assert drag(r["close_threshold"]) == pytest.approx(1.0)


def test_calm_state_closes_neither_side():
    r = q(leverage=M)
    assert not r["closes_up"] and not r["closes_lo"]


def test_lower_leverage_widens_the_room_before_closure():
    """The tightness is a property of leverage, not of the premium model: the
    same quote that closes a side at 8x is comfortably tradeable at 2x."""
    spike = dict(base12h=KINK_RATE + 0.05, mean72h=BASE, spot2h=KINK_RATE + 0.05)
    assert q(**spike, leverage=8.0)["closes_lo"]
    assert not q(**spike, leverage=2.0)["closes_lo"]


def test_the_ratchet_flag_does_not_fire_below_the_kink():
    """`ratchet_bound` must mean the spike guard bound, not that `max(signal, 0)`
    clipped a slightly-negative signal. Below the kink the floor is zero, and a
    disfavoured side's raw signal can cross zero in ordinary chop."""
    r = q(base12h=BASE - 0.0020, mean72h=BASE, spot2h=BASE - 0.0020)
    assert r["ratchet_cc"] == 0.0
    assert not r["ratchet_bound"]


# ── REGRESSION: the guard must not fire across the ordinary utilization band ──
#
# The kink-anchored version closed the bid from ~91% utilization upward, because
# the above-kink channel is slope2/(1-u*) = 100bp of RATE per 1% of utilization,
# and 100bp is 162% of buyer collateral per day at 8x. The source doc reports the
# current regime sitting at p25-p95 = 89.6%-92.7% against a 90% kink, so the
# guard would have been firing most hours in the state it calls calm.
#
# With the anchor at max(kink, trailing mean), a pool that has settled anywhere
# in that band carries its mean with it and the guard stays inert.

def _rate_at_util(u: float, u_kink: float = 0.90) -> float:
    return KINK_RATE + (IRM["r2"] / (1.0 - u_kink)) * max(u - u_kink, 0.0)


@pytest.mark.parametrize("util", [0.896, 0.900, 0.905, 0.910, 0.920, 0.927])
def test_a_settled_rate_anywhere_in_the_observed_band_leaves_the_bid_open(util):
    rate = _rate_at_util(util)
    r = q(base12h=rate, mean72h=rate, spot2h=rate)         # settled: mean caught up
    assert not r["ratchet_bound"]
    assert r["lo_premium_apy"] <= BASE / (M - 1.0)
    # Both signals are zero in a settled state, so the bid is exactly the anchor
    # in CC; the posted value carries the CC->APY conversion on top of it.
    assert r["lo_cc"] == pytest.approx(DEFAULT_PARAMS.anchor, abs=1e-15)
    assert r["lo_premium_apy"] == pytest.approx(DEFAULT_PARAMS.anchor, abs=1e-6)


@pytest.mark.parametrize("util", [0.910, 0.920, 0.927])
def test_the_same_levels_reached_suddenly_do_fire_the_guard(util):
    """The positive control for the test above: identical rates, and the guard
    must still engage when they are new. Otherwise the fix would have been
    indistinguishable from deleting the ratchet."""
    rate = _rate_at_util(util)
    r = q(base12h=rate, mean72h=BASE, spot2h=rate)         # sudden: mean still low
    assert r["ratchet_bound"]
    assert r["lo_premium_apy"] > BASE / (M - 1.0)


# CHARACTERIZATION: the kappa terms are uncapped, so a large enough signal
# closes a side on its own — the ratchet is not the only route to that state.
# The spec gives `floor_min` as a lower bound and names no upper one.
#
# Closing threshold, solved from the drag law: a side closes once
#     anchor + (effective kappa)*|move| > base/(M-1)
#
# WHICH kappa is effective depends on how the rate moved, and the two cases are
# far apart — worth stating, because moving one input in a test silently moves
# both signals:
#
#   * level shift (spot and the 12h quote move together): sigMom = 0, only
#     k_rev fires -> closes at ~5.5pp of divergence from the 72h mean.
#   * quote drifts while spot is unchanged: sigRev and sigMom fire in the SAME
#     direction on a given side, so the coefficient is k_rev + k_mom -> closes
#     at ~99bp.
#
# Both stated with the mean under the kink, where the offer floor is inert; above
# it the floor closes the offer on its own once the gap to the mean passes the
# threshold. Recorded, not endorsed.

CLOSE = BASE / (M - 1.0)


def _closing_move(coeff, base=BASE, m=M, params=DEFAULT_PARAMS):
    return (base / (m - 1.0) - params.anchor) / coeff


def test_a_level_shift_closes_a_side_at_the_k_rev_threshold():
    d = _closing_move(DEFAULT_PARAMS.k_rev)

    # spot moves with the quote, so sigMom stays 0 and only k_rev acts.
    inside = q(base12h=BASE - 0.9 * d, mean72h=BASE, spot2h=BASE - 0.9 * d)
    beyond = q(base12h=BASE - 1.1 * d, mean72h=BASE, spot2h=BASE - 1.1 * d)
    assert inside["up_premium_apy"] <= CLOSE < beyond["up_premium_apy"]
    assert not beyond["ratchet_bound"]          # reached by kappa alone


def test_a_quote_drifting_against_a_still_spot_closes_sooner():
    """Both signals act on the same side here, so the coefficient is the SUM —
    the threshold is reached at a materially smaller move than a level shift
    needs. Derived from the params rather than pinned, so a recalibration moves
    it instead of failing this file."""
    d = _closing_move(DEFAULT_PARAMS.k_rev + DEFAULT_PARAMS.k_mom)
    assert d < _closing_move(DEFAULT_PARAMS.k_rev)

    inside = q(base12h=BASE - 0.9 * d, mean72h=BASE)                # spot2h = BASE
    beyond = q(base12h=BASE - 1.1 * d, mean72h=BASE)
    assert inside["up_premium_apy"] <= CLOSE < beyond["up_premium_apy"]


def test_a_typical_day_stays_inside_the_threshold_on_a_level_shift():
    """The divergences the doc reports as typical (p50 ~24bp, p90 ~39bp, p95
    ~57bp over 90 days) do not reach the full-collateral threshold when spot and
    the quote move together and the median has absorbed the level — only k_rev
    acts (plus, above the kink rate, the bid floor on the excess over it), and
    the median day is far inside.

    Before the median has absorbed it (a fresh shift up, the quiet level still
    at the old rate) the bid floor holds the bid at the old level. That is its
    job, and it is asserted here so a recalibration reports the shape rather
    than hides it.

    The SUM coupling is a different story at the calibrated kappa, and is
    asserted separately below rather than folded in here, because the two say
    different things about the market.
    """
    for delta in (0.0024, 0.0039, 0.0057):
        for signed in (delta, -delta):
            level = BASE + signed
            r = q(base12h=level, mean72h=BASE, spot2h=level, quiet_cc=level, calm_cc=level)
            assert r["up_premium_apy"] <= CLOSE
            assert r["lo_premium_apy"] <= CLOSE
            # Absorbed below the kink the floor is off; above it, the quiet level
            # is capped at the kink rate and the floor charges the excess.
            assert r["ratchet_bound"] == (level > KINK_RATE)
            fresh = q(base12h=level, mean72h=BASE, spot2h=level, quiet_cc=BASE, calm_cc=level)
            assert fresh["up_premium_apy"] <= CLOSE
            if signed > 0:
                assert fresh["ratchet_bound"]
                assert level - fresh["lo_cc"] == pytest.approx(BASE - DEFAULT_PARAMS.anchor, abs=1e-12)
            else:
                assert fresh["lo_premium_apy"] <= CLOSE


def test_a_typical_day_stays_inside_the_threshold_on_either_coupling():
    """The tail is the exposure, not the median day — under BOTH couplings.

    This held, then stopped holding at k_mom=0.6, then held again once the
    payout cap was corrected and kappa came back down. Kept parameterised over
    both couplings rather than pinned to one, so the next recalibration reports
    the change here instead of hiding it.

    On the offer both couplings stay inside. On the bid, a strike ABOVE the
    quiet level is the shape the bid floor exists for (the strike holds a move
    spot may already have left), and there the floor, not kappa, sets the
    premium: exactly the gap, on top of the anchor.
    """
    for delta in (0.0024, 0.0039, 0.0057):
        for signed in (delta, -delta):
            for spot in (BASE, BASE + signed):          # sum and k_rev-only
                r = q(base12h=BASE + signed, mean72h=BASE, spot2h=spot,
                      quiet_cc=BASE, calm_cc=BASE + signed)
                assert r["up_premium_apy"] <= CLOSE
                if signed > 0:
                    assert r["lo_cc"] == pytest.approx(DEFAULT_PARAMS.anchor + signed, abs=1e-12)
                else:
                    assert r["lo_premium_apy"] <= CLOSE

def test_the_calm_state_drag_stays_well_clear_of_liquidation():
    """The identity that motivates a small anchor: at 8x on a ~4% base, the
    calm-state quote costs `M*anchor/(base+anchor)` of collateral per day.

    Derived from the shipped anchor rather than pinned to a number, since the
    anchor is a calibrated quantity — what must hold is the RELATIONSHIP: the
    calm-state cost has to sit far below the 100% that liquidates a buyer on an
    unchanged rate, or the market prices itself out in its quietest state.
    """
    d = drag(DEFAULT_PARAMS.anchor)
    assert d == pytest.approx(M * DEFAULT_PARAMS.anchor / (BASE + DEFAULT_PARAMS.anchor))
    assert 0.0 < d < 0.5


def test_the_production_engine_floor_is_unusable_at_this_tenor():
    """Why this module exists rather than a lower floor on the existing one.

    Two separate numbers, kept distinct because they are easy to conflate: the
    utilization engine's FLOOR alone is ~90% of buyer collateral per day at 8x —
    survivable only in the sense that it is under 100% — while its actual quote
    near the kink (~59bp, floor plus the engine's own dispersion) passes 100%,
    i.e. liquidates a buyer on a rate that did not move.
    """
    from models.risk_premium import FLOOR_PREMIUM

    assert 0.85 < drag(FLOOR_PREMIUM) < 1.0
    assert drag(0.0059) > 1.0
    # The shipped anchor is an order of magnitude cheaper than either.
    assert drag(DEFAULT_PARAMS.anchor) < drag(FLOOR_PREMIUM) / 4


# ── composition ───────────────────────────────────────────────────────

def test_exact_and_approximate_composition_agree_at_one_day():
    """The two paths differ by the dropped baseRate*premium*T/365 cross-term.
    At a 1-day tenor that is sub-bp, so the fail-open fallback is not a
    materially different quote — which is what makes falling back safe."""
    exact = q(base_rate=BASE, base_compounded=True)
    approx = q()
    assert exact["composition"] == "exact-cc"
    assert approx["composition"] == "apy-approx"
    for side in ("up_premium_apy", "lo_premium_apy"):
        assert abs(exact[side] - approx[side]) < 1e-6      # < 0.01bp


def test_an_unusable_base_rate_falls_back_instead_of_raising():
    for bad in (0.0, -1.0, float("nan"), float("inf")):
        r = q(base_rate=bad, base_compounded=True)
        assert r["composition"] == "apy-approx"
        assert r["oracle_base_rate"] is None


def test_composing_a_supplied_base_rate_without_its_basis_raises():
    """Inherited from `compose_up`: the basis comes from the oracle's own
    attestation and may never be guessed."""
    with pytest.raises(ValueError, match="base_compounded"):
        q(base_rate=BASE, base_compounded=None)


def test_the_bumped_and_raw_bases_compose_differently():
    """`up` carries the tenor bump when the fixed side's quote is compounded;
    `lo` never does. Getting this backwards is invisible at 1d and enormous at
    stress rates, so it is pinned rather than assumed."""
    bumped = q(base_rate=BASE, base_compounded=True)
    raw = q(base_rate=BASE, base_compounded=False)
    assert bumped["up_premium_apy"] != raw["up_premium_apy"]
    assert bumped["lo_premium_apy"] == raw["lo_premium_apy"]
    # And the raw path is the plain CC delta.
    assert raw["up_premium_apy"] == pytest.approx(raw["up_cc"])


def test_basis_inversion_round_trips_through_the_shared_bump():
    """A caller reading a compounded quote must invert it before differencing
    signals. One definition of the bump serves both engines."""
    charged = 0.0400
    assert rate_to_cc(charged, 1) == pytest.approx(math.log1p(charged / 365.0) * 365.0)


# ── input validation ──────────────────────────────────────────────────

@pytest.mark.parametrize("bad", [float("nan"), float("inf"), float("-inf")])
def test_non_finite_signals_raise_rather_than_post(bad):
    for kw in ("base12h", "mean72h", "spot2h"):
        with pytest.raises(ValueError, match="finite"):
            q(**{kw: bad})


@pytest.mark.parametrize("irm", [
    dict(r0=0.0, r1=0.0, r2=0.10),
    dict(r0=0.0, r1=0.04, r2=0.0),
    dict(r0=-0.01, r1=0.04, r2=0.10),
])
def test_a_malformed_irm_read_raises(irm):
    with pytest.raises(ValueError):
        compute_signal_premium(BASE, BASE, BASE, **irm)


# ── entry overrides ──────────────────────────────────────────────────
#
# An oracle entry may carry a `signal` block; it is applied to the committed
# artifact by `params_with_overrides`. Entries are reviewed config, so a bad
# value RAISES rather than being replaced by a default that then runs forever.


def test_no_overrides_yields_the_committed_defaults():
    assert params_with_overrides(None, DEFAULT_PARAMS) == DEFAULT_PARAMS
    assert params_with_overrides({}, DEFAULT_PARAMS) == DEFAULT_PARAMS


def test_a_valid_override_is_applied():
    assert params_with_overrides({"k_mom": 0.4}, DEFAULT_PARAMS).k_mom == 0.4


@pytest.mark.parametrize("raw", ["abc", "nan", "inf", "-0.5", ""])
def test_an_invalid_kappa_raises(raw):
    """A typo in a checked-in entry must not author a quote — nor be silently
    replaced by a default with only a log line to say so."""
    with pytest.raises(ValueError, match="k_rev"):
        params_with_overrides({"k_rev": raw}, DEFAULT_PARAMS)


@pytest.mark.parametrize("raw", ["0", "-0.001", "nan"])
def test_a_non_positive_anchor_or_floor_raises(raw):
    with pytest.raises(ValueError, match="anchor"):
        params_with_overrides({"anchor": raw}, DEFAULT_PARAMS)
    with pytest.raises(ValueError, match="floor_min"):
        params_with_overrides({"floor_min": raw}, DEFAULT_PARAMS)


def test_an_anchor_below_the_floor_raises():
    """Individually valid, jointly meaningless: calm state would quote the floor
    on both sides and the signal model would silently have no effect."""
    with pytest.raises(ValueError, match="below floor_min"):
        params_with_overrides({"anchor": 0.0002, "floor_min": 0.0005}, DEFAULT_PARAMS)


def test_an_unknown_override_field_raises():
    with pytest.raises(ValueError, match="unknown field"):
        params_with_overrides({"kappa_mom": 0.4}, DEFAULT_PARAMS)


def test_the_floor_clamp_holds_even_under_a_pathological_override():
    """The override validation is a sanity gate, not the floor. Whatever the
    parameters say, every posted side is clamped at floor_min."""
    p = params_with_overrides({"k_rev": 50}, DEFAULT_PARAMS)
    assert p.k_rev == 50.0                      # accepted: finite and non-negative
    r = q(base12h=BASE + 0.01, mean72h=BASE, params=p)
    assert r["up_premium_apy"] >= p.floor_min
    assert r["lo_premium_apy"] >= p.floor_min


def test_custom_params_are_honoured_end_to_end():
    p = SignalParams(anchor=0.0020, k_rev=1.0, k_mom=0.0, floor_min=0.0010)
    r = q(base12h=BASE + 0.001, mean72h=BASE, params=p)
    assert r["up_cc_signal"] == pytest.approx(0.0020 - 0.001)
    assert r["lo_cc_signal"] == pytest.approx(0.0020 + 0.001)
    assert r["up_cc_signal"] + r["lo_cc_signal"] == pytest.approx(2 * p.anchor)


# ── the calibrated artifact ───────────────────────────────────────────

def test_the_code_fallback_matches_the_committed_calibration():
    """One number, two places, checked.

    `DEFAULT_PARAMS` exists so a model-only construction needs no file, and
    `load_params` reads the artifact the Lambda actually prices on. If they drift
    apart, every test in this file silently measures a model nobody deployed —
    and the fallback path would quietly reprice the market on an unreadable file.
    """
    from models.signal_premium import load_params

    assert load_params() == DEFAULT_PARAMS


def test_an_artifact_from_the_quiet_median_version_is_refused():
    """The v1 artifacts carried `quiet_hours`, a parameter this engine no longer
    reads. Loading one would silently price a model that was calibrated on a
    different momentum reference, so it must not load — by schema, and by the
    stray field even if the schema were forged."""
    import json
    import tempfile
    from pathlib import Path

    from models.signal_premium import load_params

    with tempfile.TemporaryDirectory() as d:
        p = Path(d) / "old.json"
        p.write_text(json.dumps({
            "schema": "kairos.signal_params.v1",
            "params": {"anchor": 0.0002, "k_rev": 0.1, "k_mom": 0.65,
                       "floor_min": 0.0001, "quiet_hours": 72},
        }))
        with pytest.raises(ValueError, match="schema"):
            load_params(p)
        p2 = Path(d) / "forged.json"
        p2.write_text(json.dumps({
            "schema": "kairos.signal_params.v2",
            "params": {"anchor": 0.0002, "k_rev": 0.1, "k_mom": 0.65,
                       "floor_min": 0.0001, "quiet_hours": 72},
        }))
        with pytest.raises(ValueError, match="quiet_hours"):
            load_params(p2)


def test_the_artifact_carries_the_provenance_of_its_calibration():
    """A kappa with no panel behind it is a magic number. The artifact records
    which panel produced it, over what span, under one content hash."""
    import json
    from pathlib import Path

    import models.signal_premium as sp

    raw = json.loads(Path(sp._PARAMS_PATH).read_text())
    assert raw["schema"] == sp._PARAMS_SCHEMA
    assert raw["content_hash"].startswith("sha256:")
    assert raw["panel"]["rows"] > 20_000
    assert raw["panel"]["source"].startswith("research/")
    # Paths must be portable: a committed artifact naming someone's temp
    # directory is not a provenance record.
    assert "/" not in raw["panel"]["vbi"] and "/" not in raw["panel"]["irm"]
    # The market the calibration is FOR — kappa is leverage-dependent, since the
    # honest-cost half of the sweep is scored against base/(M-1).
    assert raw["leverage"] == 8.0 and raw["term_days"] == 1


def test_a_wrong_schema_artifact_is_refused():
    import json
    import tempfile
    from pathlib import Path

    from models.signal_premium import load_params

    with tempfile.TemporaryDirectory() as d:
        p = Path(d) / "bad.json"
        p.write_text(json.dumps({"schema": "something.else", "params": {}}))
        with pytest.raises(ValueError, match="schema"):
            load_params(p)


def test_an_artifact_with_the_anchor_under_the_floor_is_refused():
    """Individually valid numbers, jointly meaningless — the same joint check
    `params_with_overrides` applies to overrides, enforced at the artifact too."""
    import json
    import tempfile
    from pathlib import Path

    from models.signal_premium import load_params

    with tempfile.TemporaryDirectory() as d:
        p = Path(d) / "inverted.json"
        p.write_text(json.dumps({
            "schema": "kairos.signal_params.v2",
            "params": {"anchor": 0.0002, "k_rev": 0.5, "k_mom": 0.6,
                       "floor_min": 0.0005},
        }))
        with pytest.raises(ValueError, match="below floor_min"):
            load_params(p)


def _artifact(tmp_dir, **params):
    import json
    from pathlib import Path

    p = Path(tmp_dir) / "params.json"
    p.write_text(json.dumps({
        "schema": "kairos.signal_params.v2",
        "params": {"anchor": 0.0002, "k_rev": 0.1, "k_mom": 0.8,
                   "floor_min": 0.0001, **params},
    }))
    return p


@pytest.mark.parametrize("floor", [0.0, -0.0001])
def test_an_artifact_with_a_non_positive_floor_is_refused(floor):
    """The 1-day oracle's minRateBoundWad is 0, so the artifact's floor_min is the
    only floor a posted quote has. A file that removes it must not load — the env
    path already refuses the same value, and the artifact is the more trusted
    source, not the less."""
    import tempfile

    from models.signal_premium import load_params

    with tempfile.TemporaryDirectory() as d:
        with pytest.raises(ValueError, match="floor_min .* must be positive"):
            load_params(_artifact(d, floor_min=floor, anchor=max(floor, 0.0)))


@pytest.mark.parametrize("bad", [dict(k_rev=-0.1), dict(k_mom=-0.5)])
def test_an_artifact_with_a_negative_kappa_is_refused(bad):
    import tempfile

    from models.signal_premium import load_params

    with tempfile.TemporaryDirectory() as d:
        with pytest.raises(ValueError, match="negative kappa"):
            load_params(_artifact(d, **bad))


def test_a_floor_override_below_half_the_committed_floor_is_refused():
    """Tuning the floor down is legitimate; tuning it away is not. Half the
    committed floor is the line: under it the override is treated as the typo
    (or the wrong-low post) it most likely is."""
    from models.signal_premium import MIN_FLOOR_FRACTION

    committed = DEFAULT_PARAMS.floor_min
    with pytest.raises(ValueError, match="removes the floor"):
        params_with_overrides({"floor_min": committed * MIN_FLOOR_FRACTION * 0.8}, DEFAULT_PARAMS)
    p = params_with_overrides({"floor_min": committed * MIN_FLOOR_FRACTION * 1.2}, DEFAULT_PARAMS)
    assert p.floor_min == pytest.approx(committed * MIN_FLOOR_FRACTION * 1.2)


def test_a_near_zero_floor_and_anchor_cannot_switch_the_model_off():
    """The pair that used to pass every individual check: floor_min and anchor
    both tiny and positive, anchor not below floor. Calm state would have quoted
    ~0 on both sides with no contract bound left to object. The floor bound
    catches it."""
    with pytest.raises(ValueError, match="removes the floor"):
        params_with_overrides({"floor_min": 1e-9, "anchor": 1e-9}, DEFAULT_PARAMS)


# ── strike error ──────────────────────────────────────────────────────
#
# The base-rate ring's strike minus the true TWAR (data.strike_error). Each side
# pays the part beyond the tolerance, on top of the guards.

TOL = DEFAULT_PARAMS.strike_error_tolerance
CAP = 0.0176                                     # (r1 + r2)·12h/(4·24h) on IRM


def test_the_shipped_tolerance_is_four_bp_in_both_artifacts():
    from models.registry import MODELS
    from models.signal_premium import load_params

    assert TOL == 0.0004
    for key in ("aaveUsdcBorrow1d", "aaveUsdtBorrow1d"):
        assert load_params(MODELS[key].signal_params_path).strike_error_tolerance == 0.0004, key


def test_no_strike_error_is_the_quote_as_it_was():
    plain = q()
    assert plain["strike_error_cc"] is None and plain["strike_error_clamped"] is None
    assert plain["strike_error_charged_up_cc"] == plain["strike_error_charged_lo_cc"] == 0.0


@pytest.mark.parametrize("e", [0.0, TOL, -TOL, 0.5 * TOL, -0.9 * TOL])
def test_an_error_within_the_tolerance_changes_nothing(e):
    plain, withe = q(), q(strike_error_cc=e, strike_error_cap_cc=CAP)
    assert withe["up_premium_apy"] == plain["up_premium_apy"]
    assert withe["lo_premium_apy"] == plain["lo_premium_apy"]


def test_an_overstated_strike_charges_only_the_bid_by_the_excess():
    """The 2026-09-27 entry: +19.3bp strike error at a calm quote."""
    plain, withe = q(), q(strike_error_cc=0.00193, strike_error_cap_cc=CAP)
    assert withe["lo_cc"] - plain["lo_cc"] == pytest.approx(0.00193 - TOL, abs=1e-15)
    assert withe["up_cc"] == plain["up_cc"]
    assert withe["strike_error_charged_lo_cc"] == pytest.approx(0.00193 - TOL)


def test_an_understated_strike_charges_only_the_offer_by_the_excess():
    plain, withe = q(), q(strike_error_cc=-0.001, strike_error_cap_cc=CAP)
    assert withe["up_cc"] - plain["up_cc"] == pytest.approx(0.001 - TOL, abs=1e-15)
    assert withe["lo_cc"] == plain["lo_cc"]


def test_each_side_is_charged_the_end_of_the_range_that_hurts_it():
    """A post stands until the next: the bid carries the range's top, the offer
    its bottom — the 23:37 tick, just before the nightly ramp."""
    r = q(strike_error_cc=0.00124, strike_error_min_cc=-0.0009, strike_error_cap_cc=CAP)
    assert r["strike_error_charged_lo_cc"] == pytest.approx(0.00124 - TOL)
    assert r["strike_error_charged_up_cc"] == pytest.approx(0.0009 - TOL)


def test_a_well_timed_entry_keeps_the_tolerance_less_the_bid():
    """The deliberate edge: for a large error, what the floating buyer gains on the
    strike less what the bid charges is `tol − lo_signal` — ~2bp at the anchor."""
    for e in (0.0008, 0.00193, 0.004):
        r = q(strike_error_cc=e, strike_error_cap_cc=CAP)
        assert e - r["lo_cc"] == pytest.approx(TOL - r["lo_cc_signal"], abs=1e-15)
    assert TOL - q()["lo_cc_signal"] == pytest.approx(0.0002, abs=1e-12)


def test_the_error_is_not_absorbed_by_a_guard():
    """Mid-spike the floor binds the bid; the strike error prices a different
    gap and lands on top of it rather than inside the guard's max."""
    spike = dict(base12h=BASE + 0.02, spot2h=0.14, mean72h=BASE, quiet_cc=BASE, calm_cc=BASE + 0.02)
    plain, withe = q(**spike), q(**spike, strike_error_cc=0.0015, strike_error_cap_cc=CAP)
    assert plain["ratchet_bound"]
    assert withe["lo_cc"] == pytest.approx(plain["lo_cc"] + 0.0015 - TOL, abs=1e-15)


def test_the_rotation_identity_still_holds_on_the_signal_values():
    r = q(base12h=BASE + 0.004, mean72h=BASE - 0.002, spot2h=BASE + 0.009,
          strike_error_cc=0.002, strike_error_cap_cc=CAP)
    assert r["up_cc_signal"] + r["lo_cc_signal"] == pytest.approx(2 * DEFAULT_PARAMS.anchor)


def test_an_error_past_its_physical_bound_is_clamped_and_flagged():
    r = q(strike_error_cc=0.5, strike_error_min_cc=-0.5, strike_error_cap_cc=CAP)
    assert r["strike_error_cc"] == CAP and r["strike_error_min_cc"] == -CAP
    assert r["strike_error_clamped"]
    assert not q(strike_error_cc=0.001, strike_error_cap_cc=CAP)["strike_error_clamped"]


def test_the_cap_is_a_two_level_rate_over_one_bracket():
    from models.signal_premium import strike_error_cap

    assert strike_error_cap(0.04, 0.10, 43_200, 86_400) == pytest.approx(0.14 / 8)
    assert strike_error_cap(0.04, 0.10, 86_400, 86_400) == pytest.approx(0.14 / 4)


@pytest.mark.parametrize("kw,match", [
    (dict(strike_error_cc=0.001), "strike_error_cap_cc"),
    (dict(strike_error_cc=0.001, strike_error_cap_cc=-1.0), "strike_error_cap_cc"),
    (dict(strike_error_cc=math.nan, strike_error_cap_cc=CAP), "finite"),
    (dict(strike_error_cc=0.001, strike_error_min_cc=0.002, strike_error_cap_cc=CAP), "exceeds"),
    (dict(strike_error_min_cc=0.001, strike_error_cap_cc=CAP), "two ends"),
])
def test_a_malformed_strike_error_raises(kw, match):
    with pytest.raises(ValueError, match=match):
        q(**kw)


def test_the_tolerance_overrides_like_the_other_four():
    p = params_with_overrides({"strike_error_tolerance": 0.0003}, DEFAULT_PARAMS)
    assert p.strike_error_tolerance == 0.0003
    assert params_with_overrides({"strike_error_tolerance": 0}, DEFAULT_PARAMS).strike_error_tolerance == 0
    for bad in (-0.0001, "abc", math.inf):
        with pytest.raises(ValueError, match="strike_error_tolerance"):
            params_with_overrides({"strike_error_tolerance": bad}, DEFAULT_PARAMS)


def test_an_artifact_with_a_negative_tolerance_is_refused():
    from models.signal_premium import _check_params

    with pytest.raises(ValueError, match="strike_error_tolerance"):
        _check_params(SignalParams(strike_error_tolerance=-0.0001), "test")


def test_the_worst_one_tick_move_counts_the_strike_error_corner():
    from models.signal_premium import worst_one_tick_move

    without = worst_one_tick_move(DEFAULT_PARAMS, **IRM)
    with_e = worst_one_tick_move(DEFAULT_PARAMS, **IRM, strike_error_cap_cc=CAP)
    # The corner lands on top of the worst signal state: CAP − TOL of CC rate,
    # posted as APY (expm1), so a little more at the top of the curve.
    added = with_e - without
    assert CAP - TOL < added < (CAP - TOL) * math.exp(IRM["r1"] + IRM["r2"] + CAP)
