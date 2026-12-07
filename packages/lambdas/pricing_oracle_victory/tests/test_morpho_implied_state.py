"""Morpho's implied inception state — the Jensen fix, one protocol later.

Aave got this in session 5; Morpho priced off the 24h SAMPLED MEAN utilization
until now. The mean and the state the baseRate describes are different numbers
whenever the window is not flat, because `mean(rate(u)) != rate(mean(u))` on a
kinked curve — and shaping a window is a control an attacker has and an honest
market does not exercise. Measured on windows with the SAME mean utilization as
a steady one, the sampled mean understates the state by 1.2-3.9pp, worth up to
263bp on the 90d offer, always in the underpricing direction.

Morpho's inversion is one step longer than Aave's: the published quote is not a
realized rate but `w(T)·spot + (1-w(T))·target`, a forward forecast. Undo the
blend, then the curve, then the scale. These pin that round trip, the tenor
weighting that makes it robust, the anchor correction Morpho needs and Aave does
not, and every refusal — because the alternative to refusing is the sampled mean,
which is exactly what this replaces.
"""

import math

import pytest

from adapters.morpho.adapter import (
    C_CURVE,
    HOURS_PER_YEAR,
    LAMBDA_IRM,
    TARGET_UTIL,
    MorphoAdapter,
    MorphoLiveState,
    _anchor_mean_factor,
    _cc_to_rate,
    _err_from_util,
    _f_curve,
    _U_INCEPT_HOURS,
    _w,
    implied_util,
)

TENORS = (1, 30, 60, 90, 180, 365)
TGT = 0.0413
STEPS = 24 * 12          # 5-minute resolution over the 24h window


def _publish(path_u, tgt=TGT, compounded=True):
    """The six quotes MorphoBaseRateV1 would publish, given a utilization PATH.

    Walks `rateAtTarget` forward under Morpho's own law while utilization follows
    the path, so the realized average is the mean of a product of two moving
    quantities — which is the situation the anchor correction exists for. A flat
    path is the special case; it is never a static anchor unless err == 0.
    """
    dt = (1.0 / 365.0) / len(path_u)
    R, acc = 1.0, 0.0
    for u in path_u:
        e = _err_from_util(u)
        R *= math.exp(LAMBDA_IRM * e * dt)
        acc += R * _f_curve(e)
    spot = tgt * (acc / len(path_u)) / R          # scale so the END anchor is tgt
    out = {}
    for d in TENORS:
        w = _w(d * 24.0)
        cc = w * spot + (1.0 - w) * tgt
        out[d] = _cc_to_rate(cc, d) if compounded else cc
    return out


# ── the round trip ────────────────────────────────────────────────────

@pytest.mark.parametrize("u", [0.30, 0.55, 0.75, 0.85, 0.9042, 0.90, 0.92, 0.95, 0.97, 0.99])
def test_state_survives_the_round_trip(u):
    """A steady pool at `u` publishes six quotes; they must invert back to `u`."""
    got = implied_util(_publish([u] * STEPS), TGT, base_compounded=True)
    assert got == pytest.approx(u, abs=2e-4)


@pytest.mark.parametrize("u", [0.85, 0.95])
def test_raw_and_bumped_quotes_invert_identically(u):
    """`isCompoundedTenorQuote()` decides the basis; both must recover the same
    state. Getting this wrong would silently shift every quote."""
    a = implied_util(_publish([u] * STEPS, compounded=True), TGT, base_compounded=True)
    b = implied_util(_publish([u] * STEPS, compounded=False), TGT, base_compounded=False)
    assert a == pytest.approx(b, abs=1e-9)


@pytest.mark.parametrize("tgt", [0.005, 0.02, 0.0413, 0.20])
def test_inversion_is_scale_free_in_the_anchor(tgt):
    """The whole model is homogeneous in the anchor, so the recovered state must
    not depend on the rate level."""
    got = implied_util(_publish([0.94] * STEPS, tgt=tgt), tgt, base_compounded=True)
    assert got == pytest.approx(0.94, abs=2e-4)


# ── the thing this replaces ───────────────────────────────────────────

SHAPED = [
    ("6h high", [0.97] * (STEPS // 4) + [0.883] * (3 * STEPS // 4)),
    ("half/half", [0.99] * (STEPS // 2) + [0.82] * (STEPS // 2)),
    ("crash then hold", [0.80] * (STEPS // 4) + [0.9389] * (3 * STEPS // 4)),
]


@pytest.mark.parametrize("name,path", SHAPED)
def test_shaped_window_reads_above_its_own_sampled_mean(name, path):
    """The defect, stated as a property. Each of these has ~the same mean
    utilization as a steady 0.904 pool, and every one implies a materially
    HIGHER state — which is the premium the sampled mean was giving away."""
    sampled = sum(path) / len(path)
    implied = implied_util(_publish(path), TGT, base_compounded=True)
    assert implied > sampled + 0.005, (
        f"{name}: implied {implied:.4f} vs sampled {sampled:.4f} — the Jensen gap "
        "must survive, it is the whole reason this exists")
    assert abs(sampled - 0.904) < 0.002, "shape chosen to have a steady-looking mean"


def test_a_flat_window_shows_no_gap():
    """The mirror: an honest, steady pool must NOT be repriced by this change.
    If a flat window moved the state, the fix would be charging for shape that
    is not there."""
    implied = implied_util(_publish([0.9042] * STEPS), TGT, base_compounded=True)
    assert implied == pytest.approx(0.9042, abs=2e-4)


# ── the anchor correction (Morpho has it; Aave does not need it) ──────

def test_anchor_factor_is_one_at_target_and_shrinks_above_it():
    """At err=0 the anchor does not move and there is nothing to correct."""
    assert _anchor_mean_factor(0.0) == 1.0
    assert _anchor_mean_factor(0.5) < 1.0        # anchor was LOWER over a rising window
    assert _anchor_mean_factor(-0.5) > 1.0       # and HIGHER over a falling one


def test_anchor_factor_matches_the_integral_it_stands_for():
    """`mean(exp(-λ·err·s))` over the window, computed the slow way."""
    for err in (-0.7, -0.1, 0.1, 0.42, 0.9):
        W = _U_INCEPT_HOURS / HOURS_PER_YEAR
        n = 20000
        brute = sum(math.exp(-LAMBDA_IRM * err * (i + 0.5) / n * W) for i in range(n)) / n
        assert _anchor_mean_factor(err) == pytest.approx(brute, rel=1e-6)


@pytest.mark.parametrize("u", [0.95, 0.97, 0.99])
def test_without_the_anchor_correction_the_state_reads_low(u):
    """Sizing what the correction buys. Morpho's anchor ratchets all window, so
    dividing the published average by TODAY's anchor understates the state — by
    0.28pp at u=0.95 and 0.73pp at u=0.99, always downward, i.e. underpricing."""
    q = _publish([u] * STEPS)
    d = 1
    w = _w(d * 24.0)
    from adapters.morpho.adapter import _rate_to_cc, _err_from_f, _util_from_err
    spot = (_rate_to_cc(q[d], d) - (1.0 - w) * TGT) / w
    uncorrected = _util_from_err(_err_from_f(spot / TGT))     # no anchor correction
    corrected = implied_util(q, TGT, base_compounded=True)
    assert uncorrected < u - 0.002, "the uncorrected read must be materially low"
    assert corrected == pytest.approx(u, abs=2e-4)
    assert abs(corrected - u) < abs(uncorrected - u) / 50.0


# ── tenor handling ────────────────────────────────────────────────────

def test_any_single_tenor_alone_recovers_the_state():
    """All six quotes encode the same spot rate, so each is sufficient on its
    own — which is what makes losing tenors survivable rather than fatal."""
    q = _publish([0.93] * STEPS)
    for d in TENORS:
        assert implied_util({d: q[d]}, TGT, base_compounded=True) == pytest.approx(
            0.93, abs=2e-4), f"{d}d alone should recover the state"


def test_the_short_tenor_dominates_the_weighting():
    """Undoing the blend divides by w(T), so a reading error is amplified 1.1x at
    1d and 50x at 365d. Inverse-variance weights (∝ w²) must put the answer
    essentially on 1d — otherwise the noisiest tenor would steer it."""
    q = _publish([0.93] * STEPS)
    all_six = implied_util(q, TGT, base_compounded=True)
    just_1d = implied_util({1: q[1]}, TGT, base_compounded=True)
    assert all_six == pytest.approx(just_1d, abs=1e-3)


def test_disagreeing_tenors_are_refused_not_averaged():
    """One spot rate has to explain all six readings. If it cannot, something is
    wrong with the oracle and averaging would launder it into a plausible number."""
    q = dict(_publish([0.90] * STEPS))
    q[365] = q[365] * 1.05
    assert implied_util(q, TGT, base_compounded=True) is None


def test_a_tenor_at_the_irm_clamp_is_skipped_not_inverted():
    """`ccBlend` is clamped to target·[1/C, C]. A clamped quote says only 'at or
    beyond the bound' — inverting it would manufacture a precise state from a
    saturated reading."""
    q = _publish([0.93] * STEPS)
    q[30] = _cc_to_rate(TGT * C_CURVE, 30)          # pinned at the upper clamp
    got = implied_util(q, TGT, base_compounded=True)
    assert got == pytest.approx(0.93, abs=2e-4), "the other five still answer"


# ── refusals: every one of these means a skipped tick ─────────────────

@pytest.mark.parametrize("bad", [
    {}, {d: None for d in TENORS}, {d: 0.0 for d in TENORS}, {d: -0.01 for d in TENORS},
    {d: float("nan") for d in TENORS},
])
def test_unusable_quotes_return_none(bad):
    assert implied_util(bad, TGT, base_compounded=True) is None


@pytest.mark.parametrize("tgt", [0.0, -0.01, float("nan"), float("inf")])
def test_unusable_anchor_returns_none(tgt):
    assert implied_util(_publish([0.9] * STEPS), tgt, base_compounded=True) is None


# ── the adapter refuses rather than reaching for the sampled mean ─────

def _adapter():
    return MorphoAdapter(network="mainnet", oracle="0x0", market_id="0x" + "ab" * 32)


def test_adapter_raises_rather_than_pricing_off_the_sampled_mean():
    live = MorphoLiveState(u_incept=0.9042, tgt_cc=TGT, base_by_tenor={},
                           base_compounded=True)
    with pytest.raises(ValueError, match="Refusing to price off the 24h sampled mean"):
        _adapter().compute_quotes(live)


def test_the_sampled_mean_cannot_leak_into_a_quote():
    """It is still on the live state as a diagnostic. Two states differing ONLY in
    `u_incept` must produce identical quotes — the property that would catch it
    being wired back in."""
    base = _publish([0.93] * STEPS)
    a = MorphoLiveState(u_incept=0.50, tgt_cc=TGT, base_by_tenor=base, base_compounded=True)
    b = MorphoLiveState(u_incept=0.99, tgt_cc=TGT, base_by_tenor=base, base_compounded=True)
    qa = {q.tenor_days: (q.up_premium_apy, q.lo_premium_apy) for q in _adapter().compute_quotes(a)}
    qb = {q.tenor_days: (q.up_premium_apy, q.lo_premium_apy) for q in _adapter().compute_quotes(b)}
    assert qa == qb


@pytest.mark.parametrize("name,path", SHAPED)
def test_a_shaped_window_now_prices_higher_than_it_used_to(name, path):
    """End to end, in posted numbers: the offer a shaped window gets must exceed
    the offer its own sampled mean would have bought."""
    ad = _adapter()
    base = _publish(path)
    sampled = sum(path) / len(path)
    fixed = {q.tenor_days: q.up_premium_apy for q in ad.compute_quotes(
        MorphoLiveState(u_incept=sampled, tgt_cc=TGT, base_by_tenor=base,
                        base_compounded=True))}
    from adapters.morpho.adapter import compute_sided_premiums
    old = {r["tenor_days"]: r["up"] for r in compute_sided_premiums(
        sampled, TGT, base, ad._table, TENORS, base_compounded=True)}
    assert fixed[90] > old[90] + 1e-4, (
        f"{name}: 90d offer must rise by more than 1bp "
        f"({(fixed[90] - old[90]) * 1e4:.1f}bp)")


# ── calibration reads the same coordinate the runtime recovers ────────

def test_calibration_buckets_on_the_implied_state_not_the_sampled_mean():
    """The calibrator must file a window under the state PRICING will recover.

    The runtime prices off `implied_util` ("implied, never the sampled mean").
    Calibration used to bucket on `rolling(24h).mean(utilization)`, so the two
    were keyed on different coordinates — the same defect the Aave calibrator
    carried. `mean(f(err)) != f(mean(err))` on the kinked IRM, and the gap opens
    when the path is SHAPED, which is an attacker's lever.

    Built as a shaped window: utilization pinned high for part of it and low for
    the rest, chosen so the two coordinates cannot agree.
    """
    pd = pytest.importorskip("pandas")
    import numpy as np

    from models.calibrate_morpho_panel import (
        _err_from_util, _f_curve, _util_from_err, decompose,
    )
    from adapters.morpho.adapter import _solve_err

    hours = 24 * 40
    util = np.full(hours, 0.80)
    util[12::24] = 0.99                      # a spike every day → shaped windows
    yr = np.full(hours, 0.05)

    df = pd.DataFrame({
        "timestamp": pd.date_range("2025-06-01", periods=hours, freq="h", tz="UTC"),
        "utilization": util,
        "apyAtTarget": np.expm1(yr),         # anchor_cc inverts this exactly
        "split": "calib",                    # load_raw derives this; we bypass it
    })

    out = decompose(df=df, smooth_hours=24)
    got = out["u_incept"].to_numpy()[0]

    sampled = util[:24].mean()
    expected = _util_from_err(
        _solve_err(float((yr * _f_curve(_err_from_util(util)))[:24].mean() / yr[23])))

    assert got == pytest.approx(float(expected), abs=1e-12), (
        "u_incept must be the implied state")
    assert abs(got - sampled) > 1e-4, (
        "the fixture must actually separate the two coordinates, or this test "
        "would pass on the old sampled-mean code too")
    assert got > sampled, (
        "on a shaped window the sampled mean UNDERSTATES the state — the "
        "underpricing direction, which is why this matters")


# ── the band is read at the index state; the published quotes are a cross-check ──

def _quotes(live):
    return {q.tenor_days: (q.up_premium_apy, q.lo_premium_apy, q.meta["offer_cc"], q.meta["bid_cc"])
            for q in _adapter().compute_quotes(live)}


def test_the_index_state_is_what_the_band_is_read_at():
    """Two live states with the SAME published quotes (the ring says one thing)
    and different index states price differently: the index decides. And a
    state whose index agrees with the ring prices exactly as the inversion did."""
    base = _publish([0.93] * STEPS)
    ring_u = implied_util(base, TGT, base_compounded=True)
    agree = MorphoLiveState(u_incept=0.5, tgt_cc=TGT, base_by_tenor=base, base_compounded=True,
                            implied_u=ring_u, twar=(TGT * 2.0, 86_400))
    fallback = MorphoLiveState(u_incept=0.5, tgt_cc=TGT, base_by_tenor=base, base_compounded=True)
    assert _quotes(agree) == _quotes(fallback)
    higher = MorphoLiveState(u_incept=0.5, tgt_cc=TGT, base_by_tenor=base, base_compounded=True,
                             implied_u=0.95, twar=(TGT * 2.5, 86_400))
    assert _quotes(higher)[90][0] > _quotes(agree)[90][0] + 1e-4      # a fuller pool: dearer offer


def test_a_ring_error_does_not_reach_the_buyers_all_in_rate():
    """Hold the index state and move the published quotes by a ring error e·w(T)
    (the blend carries the TWAR leg's error times its weight). The posted
    premiums move by exactly the base's move, so the all-in offer and bid —
    offer_cc, bid_cc — do not move. Under the old route the state itself would
    have moved by e.

    The one exception is structural, not a leak: a posted side cannot go below
    zero, so where a side's band is thinner than the ring's error the sign gate
    pins that side AT the strike (offer = max(base, ·), bid = min(base, ·)) and
    the buyer pays the ring's number. Checked as such: a side is either
    unchanged or sits on its own strike."""
    from adapters.morpho.adapter import _rate_to_cc, _cc_to_rate, _w
    u = 0.915
    clean = _publish([u] * STEPS)
    e = 0.0020                                                        # 20bp of ring error on the TWAR leg
    shifted = {d: _cc_to_rate(_rate_to_cc(b, d) + e * _w(d * 24), d) for d, b in clean.items()}
    a = MorphoLiveState(u_incept=u, tgt_cc=TGT, base_by_tenor=clean, base_compounded=True, implied_u=u)
    b = MorphoLiveState(u_incept=u, tgt_cc=TGT, base_by_tenor=shifted, base_compounded=True, implied_u=u)
    qa, qb = _quotes(a), _quotes(b)
    moved = 0
    for d in TENORS:
        base_b = _rate_to_cc(shifted[d], d)
        if qb[d][2] > base_b + 1e-12:                                 # offer above the strike: not pinned
            assert qa[d][2] == pytest.approx(qb[d][2], abs=1e-12), d  # offer_cc unchanged
            assert qa[d][0] != pytest.approx(qb[d][0], abs=1e-6), d   # the posted premium absorbed it
            moved += 1
        else:
            assert qb[d][2] == pytest.approx(base_b, abs=1e-12), d    # pinned: the offer IS the strike
        if qb[d][3] < base_b - 1e-12:                                 # bid below the strike: not pinned
            assert qa[d][3] == pytest.approx(qb[d][3], abs=1e-12), d  # bid_cc unchanged
        else:
            assert qb[d][3] == pytest.approx(base_b, abs=1e-12), d
    assert moved >= 3                                                 # the live term tenors carry a band here


def test_an_index_state_outside_the_unit_interval_is_refused():
    base = _publish([0.93] * STEPS)
    live = MorphoLiveState(u_incept=0.93, tgt_cc=TGT, base_by_tenor=base, base_compounded=True,
                           implied_u=1.2)
    with pytest.raises(ValueError, match="outside \\[0, 1\\]"):
        _adapter().compute_quotes(live)


def test_the_ring_cross_check_is_logged_not_priced(caplog):
    """A ring that disagrees with the index by more than the alert threshold
    logs the gap and the quote is the index's."""
    import logging
    base = _publish([0.93] * STEPS)
    live = MorphoLiveState(u_incept=0.93, tgt_cc=TGT, base_by_tenor=base, base_compounded=True,
                           implied_u=0.95)
    with caplog.at_level(logging.INFO):
        got = _quotes(live)
    assert any("pricing off the index" in r.message for r in caplog.records)
    from adapters.morpho.adapter import compute_sided_premiums
    want = {r["tenor_days"]: (r["up"], r["lo"], r["meta"]["offer_cc"], r["meta"]["bid_cc"])
            for r in compute_sided_premiums(0.95, TGT, base, _adapter()._table, TENORS,
                                            base_compounded=True)}
    assert got == want                                                # the index's state, 0.95

