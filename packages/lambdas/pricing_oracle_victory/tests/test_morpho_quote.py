"""MorphoAdapter pricing tests — the pure-Python port of research quote.py
(persistence-centered: persistence-centered offer, the adverse-scenario 2×2).

Self-contained (no research worktree): invariants over a (u × tgt_cc × baseRate)
grid, CONDITIONAL CC homogeneity (exact where the IRM clamp doesn't bind), the
high-rate partition-bound stress, the four 2×2 guarantees (offer ≥ P ≥ rate_cc
for a held state incl. the 30%-over-13%⇒≥17% named case; no reversion bet on
the offer; bid == pre-persistence-centered form + decay cap; runaway convergence), continuity,
fail-closed reads, plus golden regression values captured from the port
verified equivalent to research/morpho/v1/calibration/quote.py
(594 states × 6 tenors, worst |Δ| = 6.7e-16).
"""

import math

import pytest

from adapter import Quote
from adapters.morpho.adapter import (
    TARGET_UTIL,
    MorphoAdapter,
    MorphoLiveState,
    _cc_to_rate,
    _err_from_util,
    _f_curve,
    _rate_to_cc,
    _w,
    compute_sided_premiums,
    load_premium_table,
)
from adapters.morpho.persistence import (
    LAMBDA_IRM,
    MAX_RATE_AT_TARGET,
    MIN_RATE_AT_TARGET,
    avg_anchor,
    persistence_avg_cc,
)

TABLE = load_premium_table()
TENORS = (1, 30, 60, 90, 180, 365)
TGT_CCS = (0.02, 0.0403, 0.07)          # per-year CC anchor rates
US = [i / 100 for i in range(2, 100)] + [0.999]
TOL = 1e-12
C_CURVE = 4.0


def _steady_base(u, tgt_cc):
    """baseRate(T) at steady state (spot_cc == rate_cc), built exactly the way the
    CC-space MorphoBaseRateV1 does: ccBlend = clamp(w·spot + (1−w)·tgt, tgt/C, tgt·C),
    then the charged-basis bump. Self-contained stand-in for the PR#830 read."""
    err = _err_from_util(u)
    rc = tgt_cc * _f_curve(err)
    out = {}
    for d in TENORS:
        cc = _w(d * 24) * rc + (1 - _w(d * 24)) * tgt_cc
        cc = min(max(cc, tgt_cc / C_CURVE), tgt_cc * C_CURVE)
        out[d] = _cc_to_rate(cc, d)
    return out


def _rows(u, tgt_cc, base=None, min_width=0.0):
    """The engine's quote with the minimum width OFF (the invariants below are
    about the band construction; the floor has its own tests)."""
    base = base if base is not None else _steady_base(u, tgt_cc)
    return {r["tenor_days"]: r for r in compute_sided_premiums(
        u, tgt_cc, base, TABLE, TENORS, base_compounded=True, min_width=min_width)}


def test_band_ordering_and_nonneg():
    """offer ≥ baseRate ≥ bid, bid ≥ 0, up/lo ≥ 0 — in CC and charged, steady AND
    off-steady. (The final conversion is monotone, so CC ordering must survive.)"""
    for tgt in TGT_CCS:
        for u in US:
            for mult in (None, 0.3, 1.0, 3.0):   # None=steady; else base_cc = mult·tgt (off-steady)
                base = None if mult is None else {d: _cc_to_rate(mult * tgt, d) for d in TENORS}
                for d, r in _rows(u, tgt, base).items():
                    m = r["meta"]
                    assert m["offer_cc"] >= m["base_cc"] - TOL, (u, tgt, mult, d)
                    assert m["base_cc"] >= m["bid_cc"] - TOL, (u, tgt, mult, d)
                    assert m["bid_cc"] >= -TOL, (u, tgt, mult, d)
                    assert m["offer"] >= m["baseRate"] - TOL, (u, tgt, mult, d)
                    assert m["baseRate"] >= m["bid"] - TOL, (u, tgt, mult, d)
                    assert m["bid"] >= -TOL, (u, tgt, mult, d)
                    assert r["up"] >= -TOL and r["lo"] >= -TOL, (u, tgt, mult, d)


def test_kink_anchor():
    """Walking the pool to the anchor must never hand back a better quote.

    `u_incept` is manipulable in a block and the anchor is not, so the kink
    anchor (both sides, a max) is the quote we would post AT the anchor state —
    not the bare anchor rate, which was ~148bp (30d) below the offer it was
    meant to floor and let a crash to target strip the whole premium.

    The reference is a REAL anchor-state quote off the same function and the SAME
    baseRate, not a re-derived closed form. That is load-bearing: the cap's own
    expression is only half the bound — the band construction supplies the rest
    (`bid_cc ≤ base_cc`, `offer_cc = max(base_cc, …)`), and the two halves compose
    to the anchor quote exactly. Comparing against a transcribed formula would pass
    while that coupling silently broke; comparing against the real quote at every
    off-steady base is what pins it."""
    for tgt in TGT_CCS:
        for mult in (None, 0.3, 3.0):
            base = None if mult is None else {d: _cc_to_rate(mult * tgt, d) for d in TENORS}
            anchor = _rows(TARGET_UTIL, tgt, base)
            for d, ar in anchor.items():
                am = ar["meta"]
                # Guards against passing vacuously: if the anchor quote ever collapses
                # onto tgt_cc, every assertion below still holds and the regression this
                # exists to catch walks straight through.
                assert am["bid_cc"] < tgt < am["offer_cc"], ("anchor quote not outside tgt", tgt, d)
            for u in US:
                err = _err_from_util(u)
                for d, r in _rows(u, tgt, base).items():
                    m, a = r["meta"], anchor[d]["meta"]
                    if err > 0:
                        assert m["bid_cc"] <= a["bid_cc"] + TOL, ("bid>anchor", u, tgt, mult, d)
                    elif err < 0:
                        assert m["offer_cc"] >= a["offer_cc"] - TOL, ("offer<anchor", u, tgt, mult, d)


def test_cc_homogeneity_conditional():
    """persistence-centered: degree-1 homogeneity in (tgt_cc, base_cc) is CONDITIONAL on the IRM
    clamp. While the persistence path stays inside [MIN,MAX]_RATE_AT_TARGET for
    BOTH scales, scaling the CC state by k scales offer_cc/bid_cc by k EXACTLY
    (the IRM's linearity — the premium table transfer property). Once the cap binds,
    the offer is deliberately SUB-homogeneous upward (clip(k·x,MAX) ≤ k·clip(x,MAX)
    for k ≥ 1) — the cap is the IRM's own, not a model artifact. The pre-persistence-centered test
    demanded exactness at k→50 unconditionally; under a capped center that
    invariance would be wrong to demand."""
    for u in US[::4]:
        err = _err_from_util(u)
        rc_mult = _f_curve(err)
        for tgt in (0.02, 0.0403):
            rc = tgt * rc_mult
            for base_cc_mult in (None, 1.6):     # steady and off-steady
                base_ccs = {}
                for d in TENORS:
                    if base_cc_mult is None:
                        cc = _w(d * 24) * rc + (1 - _w(d * 24)) * tgt
                        cc = min(max(cc, tgt / C_CURVE), tgt * C_CURVE)
                    else:
                        cc = base_cc_mult * tgt
                    base_ccs[d] = cc
                a = _rows(u, tgt, {d: _cc_to_rate(cc, d) for d, cc in base_ccs.items()})
                for k in (0.5, 1.7, 3.0, 50.0):
                    b = _rows(u, k * tgt, {d: _cc_to_rate(k * cc, d) for d, cc in base_ccs.items()})
                    for d in TENORS:
                        kt = LAMBDA_IRM * err * d / 365.0
                        grow = math.exp(kt)
                        ends = (tgt * grow, k * tgt * grow, tgt, k * tgt)
                        unclamped = (min(ends) >= MIN_RATE_AT_TARGET
                                     and max(ends) <= MAX_RATE_AT_TARGET)
                        if unclamped:
                            for col in ("offer_cc", "bid_cc"):
                                assert abs(b[d]["meta"][col] - k * a[d]["meta"][col]) \
                                    < 1e-9 * max(1.0, k), (u, tgt, k, d, col)
                        elif k >= 1.0:
                            assert b[d]["meta"]["offer_cc"] <= k * a[d]["meta"]["offer_cc"] \
                                + 1e-9 * k, (u, tgt, k, d)


def _taylor_partition_growth(cc, tenor_days, n_accruals):
    """Charged-basis growth of a constant cc under Morpho's per-accrual 3-term
    Taylor compounding, n accruals over the tenor — approaches the exact
    (e^(cc·t)−1)/t from below; every finite partition is ≤ it.

    Uses float x³/6 where Solidity floors each division; float ≥ floored-integer
    term-by-term (all terms positive), so this witness upper-bounds the on-chain
    realization — an assertion `offer ≥ witness` is therefore CONSERVATIVE (it
    proves cover for at least as much as the chain can realize)."""
    t = tenor_days / 365.0
    x = cc * t / n_accruals
    step = x + x * x / 2.0 + x ** 3 / 6.0
    return ((1.0 + step) ** n_accruals - 1.0) / t


def test_high_rate_stress_m05():
    """The M-05 proof through the lambda pipeline, in the regime the backtest can't
    reach (anchor 50%–200% CC): the charged OFFER covers the realized growth of the
    persisting stressed state under ANY accrual cadence (permissionless
    accrueInterest picks the cadence), and the old single-shot Taylor conversion
    understates the exact exponential by the documented amounts."""
    u = 0.99
    err = _err_from_util(u)
    f = _f_curve(err)
    for tgt in (0.5, 1.0, 2.0):
        rc = f * tgt
        rows = _rows(u, tgt)             # steady: base built the contract way
        for d, r in rows.items():
            for n in (1, 24, d, 24 * d):
                realized = _taylor_partition_growth(rc, d, max(1, n))
                # relative tolerance: at the IRM cap the offer EQUALS the dense-
                # accrual limit exactly and (1+step)^n accumulates ~n·eps of float
                assert r["meta"]["offer"] * (1 + 1e-9) + 1e-9 >= realized, (
                    "offer fails to cover persisting stress", tgt, d, n)
    # old-conversion regression: single-shot Taylor vs exact exponential
    for yr, min_gap in ((0.5, 0.002), (1.0, 0.045), (2.0, 1.0)):
        w_taylor = yr + yr * yr / 2.0 + yr ** 3 / 6.0
        assert math.expm1(yr) - w_taylor > min_gap, yr


def test_cc_rate_roundtrip():
    """_rate_to_cc is the exact inverse of _cc_to_rate across rates and tenors."""
    for d in TENORS:
        for cc in (0.001, 0.04, 0.5, 2.0, 8.0):
            assert abs(_rate_to_cc(_cc_to_rate(cc, d), d) - cc) < 1e-12, (d, cc)


def test_target_cc_conversion():
    """_target_cc_from_rate is the plain linear WAD scaling (rate·YEAR/1e18): a
    known point plus linearity, so a reintroduced Taylor/exp step (the M-05
    defect) fails here mechanically, not just in the docstring."""
    from data.morpho_live import SECONDS_PER_YEAR, _target_cc_from_rate
    rate = int(0.04e18) // SECONDS_PER_YEAR      # per-sec WAD rate for ≈4%/yr CC
    got = _target_cc_from_rate(rate)
    assert abs(got - 0.04) < 1e-9
    assert math.isclose(_target_cc_from_rate(50 * rate), 50 * got, rel_tol=1e-12)


@pytest.mark.parametrize("schema", ["morpho_risk_premium_decomposed_v1",
                                    "morpho_risk_premium_decomposed_cc_v2",
                                    "morpho_risk_premium_decomposed_cc_v3",
                                    "kairos.premium_table.morpho.v1", None])
def test_table_schema_pinned(schema):
    """The shipped adapter refuses an APY-space table, an early rate_cc-centered
    table, a persistence-centered table (carries `pfr_p95`), the v1 rate-centered
    table (p05/p95 cells, no level), AND a table with no schema key at all
    (fail-closed).

    The schema strings below are the real historical values, kept verbatim: a table
    written by an older calibrator still carries one, and this is the check that
    turns it away.

    The persistence-centered case matters most. The engine stopped reading `pfr_p95`
    before the artifact stopped carrying it, so for a while such a table loaded
    cleanly and priced off only part of itself. Pinning the schema is what makes
    that unrepeatable."""
    import json
    import tempfile
    from pathlib import Path
    with tempfile.TemporaryDirectory() as tmp:
        p = Path(tmp) / "old.json"
        bad = {k: v for k, v in TABLE.items() if not k.startswith("_")}
        if schema is None:
            bad.pop("schema", None)
        else:
            bad["schema"] = schema
        p.write_text(json.dumps(bad))
        with pytest.raises(ValueError):
            load_premium_table(p)


def test_continuity():
    """No jump discontinuities in u. rate-centered has no steep center left, so each
    CC-space step is bounded by the analytic movement of the two things the quote
    is built from:  |Δquote_cc| ≤ 0.02 + 1.3·|Δrate_cc| + |Δbase_cc|.  A genuine
    seam (kink anchor engaging, interpolation break) adds an unexplained
    O(band-width) step and fails. The bound is far tighter than the persistence-centered version
    it replaces, because ΔP is gone."""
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
                    assert step <= allowed, (
                        f"{d}d {col} discontinuity at u={u:.4f}: "
                        f"step {step:.4f} > allowed {allowed:.4f}")
        prev = cur


def test_adapter_compute_quotes():
    """MorphoAdapter.compute_quotes returns one Quote per tenor, premiums ≥ 0."""
    ad = MorphoAdapter(network="mainnet", oracle="0x0", market_id="0xabc")
    tgt = math.log1p(0.0403)
    live = MorphoLiveState(u_incept=0.9039, tgt_cc=tgt,
                           base_by_tenor=_steady_base(0.9039, tgt), base_compounded=True)
    quotes = ad.compute_quotes(live)
    assert [q.tenor_days for q in quotes] == list(TENORS)
    for q in quotes:
        assert isinstance(q, Quote)
        assert q.up_premium_apy >= 0 and q.lo_premium_apy >= 0


def test_fetch_live_state_fail_closed():
    """The unwired read raises — an inactive market can't post by accident."""
    ad = MorphoAdapter(network="mainnet", oracle="0x0", market_id="0xabc")
    with pytest.raises(NotImplementedError):
        ad.fetch_live_state()


def test_requires_market_id():
    with pytest.raises(ValueError):
        MorphoAdapter(network="mainnet", oracle="0x0", market_id="")


def test_golden():
    """Regression: up/lo at the reference state (u=0.9039, tgt_cc=log1p(4.03%),
    spot_cc=log1p(4.49%) contract-style base), captured from the port verified
    equivalent to the persistence-centered research quote.py (594 states × 6 tenors, worst
    |Δ|=6.7e-16), then re-baselined twice.

    `lo` moved once, when the manipulation cap went from the bare anchor to the
    quote at the anchor state (err=0); this state has err=+0.04, so the bid cap
    binds. `up` moved once, at rate-centered: dropping the persistence center took 365d
    from 10.58% to 3.16%, and the tenor shape is now the empirical band's rather
    than the ratchet's. `lo` is UNCHANGED by rate-centered at every tenor — the bid's
    algebra is the same expression rewritten as a `min`.

    `lo` moved a THIRD time, in session 1: the BUY_FLOATING market reads the RAW
    (un-bumped) twin of this base oracle under every convention, so the posted
    lower premium is `base_cc − bid_cc`, not `bump(base_cc) − bump(bid_cc)`. The
    old values subtracted a compounded delta from an un-compounded quote. Effect
    here is −0.08bp at 1d rising to −7.0bp at 365d, and it scales with the rate
    level. Every `up` is byte-identical — the fixed side already read the bumped
    quote it was composed against.

    FOURTH re-baseline, session 8: the table was recalibrated on the datakit panel
    and, more importantly, on the IMPLIED inception state rather than the 24h
    sampled mean of utilization (`calibrate_morpho_panel.decompose`). That re-files
    every historical window into the bucket pricing will actually recover it under,
    so every cell's population changed — `[-5,0)` alone went 2375 → 1155 windows at
    30d. The engine is untouched; this pins the port, and a recalibration is
    expected to move it.

    `up` at 1d falls hardest (94.0 → 55.5bp): the reference state is err=+0.04, just
    above the kink, and the sampled mean had been filing genuinely-higher states
    into that bucket.

    FIFTH re-baseline, same session: the calib/eval boundary stopped being baked
    into production. It was a VALIDATION holdout applied on every run, so the
    shipped table was permanently fitted on 5797 of 14002 available inceptions;
    it is now opt-in (`--cutoff`). Every tenor narrows — independent windows
    roughly triple (90d: 2 → 6, 365d: 0 → 1), which shrinks `anchor_conservatism`
    from ×1.316 → ×1.196 at 90d and ×1.707 → ×1.408 at 365d. The band was wide
    because the sample was short, and the sample was short by construction.

    The pre-2025 filter is untouched and still unconditional — that one is data
    quality (Morpho's TVL was too small for utilization to mean anything), not
    validation.

    SIXTH re-baseline (2026-09-01): the table was rebuilt from a refetched panel
    (through 2026-08-31, previously 2026-08-11) so all three Morpho tables share
    one vintage for the benchmark combiner. ~3 more weeks of inceptions; every
    number moves by a few bp, no method change (hash 4d954146 → 53f60959).

    SEVENTH re-baseline (2026-10, the premium reduction; same panel, hash
    53f60959 → 0d891676): the band level moved from 0.95 to 0.90 (the 80%
    two-sided interval, same decision as the Aave tables) and the anchor factor
    was retired (k 0.5 → 0, so the anchor band is the observed quantile), the
    bid ramp was retired, and 180/365 now read the 90d cells with the markup
    at 0. At this state (err +0.04) the kink anchor binds the bid, so the
    ramp's retirement does not show in `lo` — the supply golden, whose band is
    unchanged, moves 0.0 bp at 1–90d. Against the shipped 0.95 table, bp (up / lo):
      1d -19.9 / -11.6, 30d -27.6 / -26.3, 60d -55.4 / -57.5,
      90d -56.6 / -56.2, 180d -86.8 / -82.0, 365d -130.6 / -123.6.

    EIGHTH re-baseline (2026-11, level 0.80; same panel, same construction,
    hash 0d891676 → 6e4a954f): hi = q(0.80), lo = q(0.20) of every cell, the
    60% two-sided interval, the same cut the Aave tables took. Nothing else
    moved. Against the 0.90 table, bp (up / lo):
      1d -24.2 / -10.7, 30d -19.7 / -16.0, 60d -22.6 / -19.6,
      90d -36.6 / -36.0, 180d -37.0 / -36.0, 365d -38.0 / -36.0."""
    golden = {
        1:   (0.0018932885, 0.0056328754),
        30:  (0.0058376588, 0.0032587181),
        60:  (0.0069287740, 0.0032725946),
        90:  (0.0083242577, 0.0040413766),
        180: (0.0085975098, 0.0038624449),
        365: (0.0088853105, 0.0037717526),
    }
    tgt, spot = math.log1p(0.0403), math.log1p(0.0449)
    base = {}
    for d in TENORS:
        cc = _w(d * 24) * spot + (1 - _w(d * 24)) * tgt
        cc = min(max(cc, tgt / C_CURVE), tgt * C_CURVE)
        base[d] = _cc_to_rate(cc, d)
    rows = _rows(0.9039, tgt, base)
    for d, (up, lo) in golden.items():
        assert math.isclose(rows[d]["up"], up, abs_tol=1e-9), d
        assert math.isclose(rows[d]["lo"], lo, abs_tol=1e-9), d


# ── persistence-centered adverse-scenario 2×2 guarantees ─────────────────────────────


def test_neither_side_bets_on_reversion():
    """THE rate-centered structural guarantee, and what preserves M-05: the quote never
    crosses the rate the LP is already paying.

        offer_cc >= rate_cc >= bid_cc      in every state, at every tenor

    Without the sign gate this fails at high err, where the empirical band predicts
    reversion and `rate_cc + tgt*total_move_hi` lands BELOW the current rate — i.e. a fixed
    rate quoted under the floating one, a loss from the first block if the state
    holds at all. persistence-centered got this floor incidentally from P_cc >= rate_cc; the point
    of the gate is to keep it while charging a fraction of the price.

    Named example (design review): borrow held ~30% CC over a ~13% base => the
    posted up-premium still covers the carry."""
    for tgt in TGT_CCS:
        for u in US:
            rc = tgt * _f_curve(_err_from_util(u))
            for mult in (None, 0.3, 3.0):
                base = None if mult is None else {d: _cc_to_rate(mult * tgt, d) for d in TENORS}
                for d, r in _rows(u, tgt, base).items():
                    m = r["meta"]
                    assert m["offer_cc"] >= rc - TOL, ("offer below the held rate", u, tgt, mult, d)
                    assert m["bid_cc"] <= rc + TOL, ("bid above the held rate", u, tgt, mult, d)
    tgt = 0.30 / 2.5                      # err=0.5 => f=2.5 => rate_cc = 30%
    for d, r in _rows(0.95, tgt).items():
        m = r["meta"]
        assert m["offer_cc"] - m["base_cc"] >= 0.30 - m["base_cc"] - TOL


def test_no_runaway_at_extreme_utilization():
    """The rate-centered headline. persistence-centered sent the offer to the capped runaway average
    (~f(1)*MAX ~ 800% CC) as err -> 1, because it extrapolated a held err for the
    whole tenor. Measured err decay is ~3 days, so that is now bounded by the
    empirical band on top of the current rate instead.

    Pins the direction and the magnitude, so an accidental reintroduction of a
    persistence center fails here rather than in a quote.

    The stress floor (PR after #1192) is the deliberate, BOUNDED exception: above
    the gate it charges a hold of at most STRESS_HOLD_MAX_DAYS, then release —
    never the tenor. So at err ≈ 1 the offer sits at that bounded floor, which
    stays a small fraction of the full-tenor persistence average this test was
    written against."""
    from adapters.morpho.adapter import STRESS_HOLD_FRAC, STRESS_HOLD_MAX_DAYS
    from adapters.morpho.persistence import released_avg_cc
    u = 0.9999
    err = _err_from_util(u)                           # err = 0.999 here, not 1.0
    for tgt in (0.02, 0.0403, 0.13):
        rows = _rows(u, tgt)
        rc = tgt * _f_curve(err)
        for d, r in rows.items():
            offer = r["meta"]["offer_cc"]
            hold = min(STRESS_HOLD_FRAC * d, STRESS_HOLD_MAX_DAYS) / 365
            bounded = released_avg_cc(tgt, err, 0.0, hold, d / 365)
            assert offer >= rc - TOL, (tgt, d)
            assert offer <= max(bounded, rc * 1.5) + TOL, ("offer above the bounded floor", tgt, d)
            assert offer < 3.0 * rc, ("offer is running away again", tgt, d, offer / rc)
        # Full-tenor persistence at 365d runs to the IRM cap (~f(1)·MAX); the floored
        # offer must stay far below it — the floor insures 14 days, not the year.
        assert rows[365]["meta"]["offer_cc"] < 0.25 * persistence_avg_cc(tgt, err, 1.0), tgt


def test_both_sides_are_one_mirrored_expression():
    """The band is `rate_cc + tgt*sided_dispersion`, clamped against base_cc, plus
    the kink anchor on both sides, plus each side's gated stress floor LAST
    (a held pin up on the offer, a held pin down on the bid); 180 and 365 read
    the 90d cells. Written out here so an accidental de-symmetrization of the
    two sides (a floor that leaks across, or the retired bid ramp coming back)
    fails. And the posted numbers ARE this quote: with the minimum width and
    the markup at 0, up = bump(offer_cc) − baseRate and lo = base_cc − bid_cc,
    so the composition is a breakdown, not a change."""
    from adapters.morpho.adapter import (
        STRESS_ERR_ENGAGE, STRESS_ERR_FULL, STRESS_HOLD_FRAC, STRESS_HOLD_MAX_DAYS,
        _cell_tenor_days, _interp_cell,
    )
    from adapters.morpho.persistence import released_avg_cc
    for tgt in (0.02, 0.0403, 0.13):
        for u in US[::3]:
            err = _err_from_util(u)
            rc = tgt * _f_curve(err)
            for d, r in _rows(u, tgt).items():
                m = r["meta"]
                cell = _interp_cell(TABLE["_by_tenor"], f"{_cell_tenor_days(d)}d", err)
                cell0 = _interp_cell(TABLE["_by_tenor"], f"{_cell_tenor_days(d)}d", 0.0)
                hold = min(STRESS_HOLD_FRAC * d, STRESS_HOLD_MAX_DAYS) / 365

                want_offer = max(m["base_cc"], rc + tgt * max(0.0, cell["total_move_hi"]))
                if err < 0:
                    want_offer = max(want_offer, tgt * (1.0 + max(0.0, cell0["total_move_hi"])))
                g = min(1.0, max(0.0, (err - STRESS_ERR_ENGAGE) / (STRESS_ERR_FULL - STRESS_ERR_ENGAGE)))
                if g > 0.0:
                    floor = released_avg_cc(tgt, err, 0.0, hold, d / 365)
                    want_offer += g * max(0.0, floor - want_offer)
                assert abs(m["offer_cc"] - want_offer) < TOL, ("offer", u, tgt, d)

                want_bid = min(m["base_cc"], rc + tgt * min(0.0, cell["total_move_lo"]))
                if err > 0:
                    want_bid = min(want_bid, tgt * (1.0 - max(0.0, -cell0["total_move_lo"])))
                want_bid = max(0.0, want_bid)
                g_lo = min(1.0, max(0.0, (-err - STRESS_ERR_ENGAGE) / (STRESS_ERR_FULL - STRESS_ERR_ENGAGE)))
                if g_lo > 0.0:
                    floor_lo = released_avg_cc(tgt, err, 0.0, hold, d / 365)
                    want_bid -= g_lo * max(0.0, want_bid - floor_lo)
                want_bid = max(0.0, want_bid)
                assert abs(m["bid_cc"] - want_bid) < TOL, ("bid", u, tgt, d)

                assert r["up"] == pytest.approx(max(0.0, m["offer"] - m["baseRate"]), abs=1e-15), (u, tgt, d)
                assert r["lo"] == pytest.approx(max(0.0, m["base_cc"] - m["bid_cc"]), abs=1e-15), (u, tgt, d)


def test_long_tenors_quote_off_the_90d_cells():
    """180d and 365d carry no cells of their own (3 and 1 independent windows on
    the panel; the anchor series saturates past 90d). Each reads the 90d band:
    with the same baseRate on every tenor and the stress gate shut, the 180d and
    365d CC quotes equal the 90d quote exactly, and the meta says so."""
    from adapters.morpho.adapter import ANCHOR_TENOR_DAYS, STRESS_ERR_ENGAGE
    assert ANCHOR_TENOR_DAYS == {180: 90, 365: 90}
    assert sorted(TABLE["_by_tenor"]) == ["1d", "30d", "60d", "90d"]
    for tgt in TGT_CCS:
        for u in US:
            if abs(_err_from_util(u)) > STRESS_ERR_ENGAGE:
                continue                       # the floors' hold is tenor-specific
            for mult in (0.3, 1.0, 3.0):
                base = {d: _cc_to_rate(mult * tgt, d) for d in TENORS}
                rows = _rows(u, tgt, base)
                ref = rows[90]["meta"]
                for d in (180, 365):
                    m = rows[d]["meta"]       # base_cc differs by the bump round-trip only
                    assert m["offer_cc"] == pytest.approx(ref["offer_cc"], abs=TOL), (u, tgt, d)
                    assert m["bid_cc"] == pytest.approx(ref["bid_cc"], abs=TOL), (u, tgt, d)
                    assert m["prior_priced"] and m["cell_tenor_days"] == 90
                    assert m["markup_up_apy"] == 0.0 and m["markup_lo_apy"] == 0.0
                for d in (1, 30, 60, 90):
                    assert not rows[d]["meta"]["prior_priced"] and rows[d]["meta"]["cell_tenor_days"] == d


def test_long_tenor_markup_knob(monkeypatch):
    """MORPHO_TENOR_MARKUP_<days>_<UP|LO> adds exactly that much to the POSTED
    side (after the floor, like the Aave engine's markup), outward only, and
    shows up as the `markup` part; a calibrated tenor ignores it; a non-finite
    or negative value is ignored (default 0), so a bad env can never quote a
    long tenor inside its 90d anchor."""
    tgt = math.log1p(0.0403)
    before = _rows(0.9039, tgt)
    monkeypatch.setenv("MORPHO_TENOR_MARKUP_365_UP", "0.0050")
    monkeypatch.setenv("MORPHO_TENOR_MARKUP_180_LO", "0.0020")
    monkeypatch.setenv("MORPHO_TENOR_MARKUP_90_UP", "0.0100")     # not a long tenor
    after = _rows(0.9039, tgt)
    assert after[365]["up"] == pytest.approx(before[365]["up"] + 0.0050, abs=TOL)
    assert after[365]["lo"] == before[365]["lo"]
    assert after[180]["lo"] == pytest.approx(before[180]["lo"] + 0.0020, abs=TOL)
    assert after[180]["up"] == before[180]["up"]
    assert after[365]["meta"]["markup_up_apy"] == 0.0050 and after[180]["meta"]["markup_lo_apy"] == 0.0020
    assert after[365]["meta"]["parts"]["up"]["width"]["markup"] == 0.0050
    assert after[180]["meta"]["parts"]["lo"]["width"]["markup"] == 0.0020
    for d in TENORS:       # the CC quote itself is untouched: the markup is a posted-basis add
        assert after[d]["meta"]["offer_cc"] == before[d]["meta"]["offer_cc"]
        assert after[d]["meta"]["bid_cc"] == before[d]["meta"]["bid_cc"]
    for d in (1, 30, 60, 90):
        assert after[d]["up"] == before[d]["up"] and after[d]["lo"] == before[d]["lo"]
    for bad in ("-0.01", "nan", "inf", "abc"):
        monkeypatch.setenv("MORPHO_TENOR_MARKUP_365_UP", bad)
        assert _rows(0.9039, tgt)[365]["up"] == before[365]["up"], bad


@pytest.mark.parametrize("shape", ["long_cells", "no_anchor"])
def test_loader_refuses_a_table_the_long_tenor_rule_cannot_read(tmp_path, shape):
    """A table carrying 180d/365d cells would be silently ignored by the engine
    (an older table shape); a table without 90d cells cannot price 180/365 at
    all. Both are refused at load."""
    import json
    t = {k: v for k, v in TABLE.items() if not k.startswith("_")}
    if shape == "long_cells":
        extra = [dict(c, tenor="180d") for c in t["cells"] if c["tenor"] == "90d"]
        t["cells"] = t["cells"] + extra
    else:
        t["cells"] = [c for c in t["cells"] if c["tenor"] != "90d"]
    p = tmp_path / "t.json"
    p.write_text(json.dumps(t))
    with pytest.raises(ValueError, match="180d" if shape == "long_cells" else "90d"):
        load_premium_table(p)


def test_persistence_closed_form_vs_numeric():
    """Exact piecewise integral == pure-python trapezoid to ~1e-5 relative,
    across (yr0 × err × tenor) incl. cap and floor crossings in the window."""
    def numeric(yr0, err, t, n=20000):
        k = LAMBDA_IRM * err
        tot = 0.0
        for i in range(n + 1):
            s = t * i / n
            v = min(max(yr0 * math.exp(k * s), MIN_RATE_AT_TARGET), MAX_RATE_AT_TARGET)
            tot += v if 0 < i < n else v / 2.0
        return tot / n
    for yr0 in (0.001, 0.0403, 0.5, 2.0):
        for err in (-1.0, -0.5, -0.01, 0.0, 0.01, 0.35, 0.75, 1.0):
            for t in (1 / 365, 90 / 365, 1.0):
                a, num = avg_anchor(yr0, err, t), numeric(yr0, err, t)
                assert abs(a - num) <= 1e-5 * max(num, 1e-6), (yr0, err, t, a, num)


def test_persistence_limits():
    """err=0 ⇒ P = tgt_cc; bounds respected; monotone in err; full pin saturates
    toward f(1)·MAX; drift is yr0-independent while unclamped (table transfer)."""
    assert abs(persistence_avg_cc(0.04, 0.0, 0.5) - 0.04) < 1e-15
    prev = None
    for i in range(41):
        err = -1.0 + i * 0.05
        a = avg_anchor(0.04, err, 0.25)
        assert MIN_RATE_AT_TARGET - 1e-15 <= a <= MAX_RATE_AT_TARGET + 1e-15
        if prev is not None:
            assert a >= prev - 1e-12
        prev = a
    assert persistence_avg_cc(0.04, 1.0, 1.0) > 0.9 * _f_curve(1.0) * MAX_RATE_AT_TARGET
    t = 30 / 365
    d1 = persistence_avg_cc(0.01, 0.1, t) / 0.01
    d2 = persistence_avg_cc(0.04, 0.1, t) / 0.04
    assert abs(d1 - d2) < 1e-12    # scale-free while unclamped


def test_detect_anomalies():
    """Extrapolated (n_episodes==0) buckets page, deep-stress states page the
    persistence-drift heads-up; rich/calm states page nothing."""
    ad = MorphoAdapter(network="mainnet", oracle="0x0", market_id="0x" + "ab" * 32)
    tgt = math.log1p(0.0403)
    live_hi = MorphoLiveState(0.99, tgt, _steady_base(0.99, tgt), base_compounded=True)  # err=+0.9 → >+50
    kinds = {a.kind for a in ad.detect_anomalies(live_hi, ad.compute_quotes(live_hi))}
    assert "flat_extrapolation" in kinds
    assert "persistence_drift" in kinds        # 30d drift ≫ 0.5·tgt_cc at err=+0.9
    live_mid = MorphoLiveState(0.88, tgt, _steady_base(0.88, tgt), base_compounded=True)  # near kink → rich, calm
    assert ad.detect_anomalies(live_mid, ad.compute_quotes(live_mid)) == []


def test_drift_alert_threshold():
    """The drift page fires above the configured threshold, not below; the
    config knob overrides the default; err ≤ 0 never fires (drift ≤ 0)."""
    tgt = math.log1p(0.0403)
    ad = MorphoAdapter(network="mainnet", oracle="0x0", market_id="0x" + "ab" * 32)
    warm = MorphoLiveState(0.905, tgt, _steady_base(0.905, tgt), base_compounded=True)   # err=+0.05: 30d drift ≈ 0.12·tgt
    assert not any(a.kind == "persistence_drift"
                   for a in ad.detect_anomalies(warm, ad.compute_quotes(warm)))
    tight = MorphoAdapter(network="mainnet", oracle="0x0", market_id="0x" + "ab" * 32,
                          drift_alert_sc=0.05)
    assert any(a.kind == "persistence_drift"
               for a in tight.detect_anomalies(warm, tight.compute_quotes(warm)))
    calm = MorphoLiveState(0.85, tgt, _steady_base(0.85, tgt), base_compounded=True)
    assert not any(a.kind == "persistence_drift"
                   for a in tight.detect_anomalies(calm, tight.compute_quotes(calm)))


def test_notify_smoke():
    """notify_complete + notify_alerts build messages without raising (slack
    transport patched so it doesn't depend on a webhook)."""
    import monitoring.slack as slack
    calls = []
    orig = slack._post
    slack._post = lambda blocks: calls.append(blocks)
    try:
        ad = MorphoAdapter(network="mainnet", oracle="0x0", market_id="0x" + "ab" * 32)
        tgt = math.log1p(0.0403)
        live = MorphoLiveState(0.99, tgt, _steady_base(0.99, tgt), base_compounded=True)
        q = ad.compute_quotes(live)
        ad.notify_complete(quotes=q, elapsed=1.0, tx_hash=None, dry_run=True,
                           error_reason=None, live=live, trigger="test")
        ad.notify_alerts(ad.detect_anomalies(live, q))
        assert len(calls) == 3   # completion card + drift heads-up + extrapolation
    finally:
        slack._post = orig


def test_irm_guard():
    """The premium table's U*=0.90 is enforced by IRM identity: a non-canonical IRM
    fails closed; the canonical one (or an unset expectation) passes."""
    from data.morpho_live import MORPHO_DEPLOYMENTS, assert_canonical_irm
    canon = MORPHO_DEPLOYMENTS["mainnet"]["irm"]
    assert canon  # mainnet's canonical AdaptiveCurveIrm is pinned
    assert_canonical_irm(canon, canon, "0xid")            # match → ok
    assert_canonical_irm(canon.lower(), canon, "0xid")    # case-insensitive → ok
    assert_canonical_irm("0xdead", "", "0xid")            # no expectation → skip
    with pytest.raises(RuntimeError):
        assert_canonical_irm("0x" + "de" * 20, canon, "0xid")   # wrong IRM → fail closed


def test_base_rate_oracle_threaded():
    """The entry's baseRateOracle resolves and the adapter stores it."""
    from handler import _resolve_entry
    addr = "0x" + "cd" * 20
    entry = _resolve_entry("mainnet", {"modelKey": "morphoCbbtcUsdcBorrow",
                                       "tenors": [1, 30], "baseRateOracle": addr})
    assert entry["base_rate_oracle"] == addr
    assert entry["marketId"].startswith("0x64d65c9a")      # the Morpho market bytes32
    ad = MorphoAdapter(network="mainnet", oracle="0x0", market_id=entry["marketId"],
                       base_rate_oracle=addr, tenors_days=(1, 30))
    assert ad.base_rate_oracle == addr


# ── stress floor (offer only, gated, bounded hold) ───────────────────────────
#
# The empirical band prices the paths history produced; a pin HELD for days is
# the path it has never seen (Guardian H07 / PR #1192). The floor charges the
# mechanical ratchet for a bounded hold, only above a deadband. Four
# guarantees: inert below the gate, never lowers an offer, never touches the
# bid, covers the #1192 fork rows.

def _rows_without_floor(monkeypatch, u, tgt_cc, base=None):
    """The same quote with the gate pushed out of reach — the pre-floor offer."""
    import adapters.morpho.adapter as A
    monkeypatch.setattr(A, "STRESS_ERR_ENGAGE", 10.0)
    monkeypatch.setattr(A, "STRESS_ERR_FULL", 11.0)
    try:
        return _rows(u, tgt_cc, base)
    finally:
        monkeypatch.undo()


def test_stress_floor_inert_below_engage(monkeypatch):
    """For every state with err ≤ STRESS_ERR_ENGAGE the quote is bit-identical to
    the un-floored quote — normal buyers pay nothing for the insurance. On the
    2025+ cbBTC panel err never exceeded 0.362 and sat above 0.35 for one 3h
    event, so this is the whole history."""
    from adapters.morpho.adapter import STRESS_ERR_ENGAGE
    for tgt in TGT_CCS:
        for u in US:
            if abs(_err_from_util(u)) > STRESS_ERR_ENGAGE:
                continue
            for mult in (None, 0.3, 3.0):
                base = None if mult is None else {d: _cc_to_rate(mult * tgt, d) for d in TENORS}
                with_ = _rows(u, tgt, base)
                without = _rows_without_floor(monkeypatch, u, tgt, base)
                for d in TENORS:
                    assert with_[d]["meta"]["stress_gate"] == 0.0, (u, tgt, d)
                    assert with_[d]["meta"]["bid_stress_gate"] == 0.0, (u, tgt, d)
                    assert with_[d]["meta"]["offer_cc"] == without[d]["meta"]["offer_cc"], (u, tgt, d)
                    assert with_[d]["meta"]["bid_cc"] == without[d]["meta"]["bid_cc"], (u, tgt, d)
                    assert with_[d]["meta"]["parts"]["up"]["width"]["stress_floor"] == 0.0
                    assert with_[d]["meta"]["parts"]["lo"]["width"]["stress_floor"] == 0.0


def test_stress_floor_only_widens_the_offer(monkeypatch):
    """Everywhere: offer ≥ un-floored offer, the bid untouched by the OFFER's
    floor (it moves only where its own mirror is open), offer ≥ rate_cc, and
    above the gate the floor is exactly the gated pull toward the bounded hold."""
    for tgt in TGT_CCS:
        for u in US:
            for mult in (None, 0.3, 3.0):
                base = None if mult is None else {d: _cc_to_rate(mult * tgt, d) for d in TENORS}
                with_ = _rows(u, tgt, base)
                without = _rows_without_floor(monkeypatch, u, tgt, base)
                rc = tgt * _f_curve(_err_from_util(u))
                for d in TENORS:
                    m, m0 = with_[d]["meta"], without[d]["meta"]
                    assert m["offer_cc"] >= m0["offer_cc"] - TOL, (u, tgt, d)
                    if m["bid_stress_gate"] == 0.0:
                        assert m["bid_cc"] == m0["bid_cc"], (u, tgt, d)
                    assert m["offer_cc"] >= rc - TOL, (u, tgt, d)
                    assert 0.0 <= m["stress_gate"] <= 1.0
                    if m["stress_gate"] > 0.0:
                        assert m["bid_stress_gate"] == 0.0     # the two gates never open together
                        want = m0["offer_cc"] + m["stress_gate"] * max(0.0, m["stress_floor_cc"] - m0["offer_cc"])
                        assert abs(m["offer_cc"] - want) < TOL, (u, tgt, d)


# ── bid stress mirror (the pin DOWN, held) ───────────────────────────────────

def test_bid_stress_mirror_only_lowers_the_bid(monkeypatch):
    """The mirror of the offer floor: inert for err ≥ −ENGAGE, never raises the
    bid, never touches the offer, and above its gate it is exactly the gated
    pull toward the held-collapse average — the same bounded hold, the anchor
    decaying at Λ·err and not springing back."""
    from adapters.morpho.adapter import STRESS_ERR_ENGAGE
    for tgt in TGT_CCS:
        for u in US:
            err = _err_from_util(u)
            for mult in (None, 0.3, 3.0):
                base = None if mult is None else {d: _cc_to_rate(mult * tgt, d) for d in TENORS}
                with_ = _rows(u, tgt, base)
                without = _rows_without_floor(monkeypatch, u, tgt, base)
                for d in TENORS:
                    m, m0 = with_[d]["meta"], without[d]["meta"]
                    assert 0.0 <= m["bid_stress_gate"] <= 1.0
                    assert (m["bid_stress_gate"] > 0.0) == (err < -STRESS_ERR_ENGAGE), (u, d)
                    assert m["bid_cc"] <= m0["bid_cc"] + TOL, (u, tgt, d)
                    if m["bid_stress_gate"] > 0.0:
                        assert m["stress_gate"] == 0.0
                        assert m["offer_cc"] == m0["offer_cc"], (u, tgt, d)
                        want = max(0.0, m0["bid_cc"] - m["bid_stress_gate"] * max(0.0, m0["bid_cc"] - m["bid_stress_floor_cc"]))
                        assert abs(m["bid_cc"] - want) < TOL, (u, tgt, d)
                        assert m["parts"]["lo"]["width"]["stress_floor"] >= 0.0


def test_bid_stress_mirror_is_continuous_at_its_gate(monkeypatch):
    """No jump where the mirror engages: just below err = −ENGAGE its own
    increment is under 1% of the anchor rate (same bound as the offer floor)."""
    from adapters.morpho.adapter import STRESS_ERR_ENGAGE
    u_gate = TARGET_UTIL - STRESS_ERR_ENGAGE * TARGET_UTIL
    for tgt in TGT_CCS:
        u = u_gate - 0.0005
        with_ = _rows(u, tgt)
        without = _rows_without_floor(monkeypatch, u, tgt)
        for d in TENORS:
            assert 0.0 < with_[d]["meta"]["bid_stress_gate"] < 0.05, (tgt, d)
            assert 0.0 <= without[d]["meta"]["bid_cc"] - with_[d]["meta"]["bid_cc"] < 0.01 * tgt, (tgt, d)


def test_bid_stress_mirror_covers_a_held_collapse():
    """With the gate fully open (err ≤ −0.60, utilization ≤ 36%) the bid sits at
    or below the model's own realized floating leg for a pin held min(0.4T, 14d)
    then released: the bid-side LP (pays fixed, receives floating) is not paying
    a fixed rate above what a held collapse would deliver."""
    from adapters.morpho.adapter import STRESS_HOLD_FRAC, STRESS_HOLD_MAX_DAYS
    from adapters.morpho.persistence import released_avg_cc
    tgt = 0.0474
    for u in (0.36, 0.30, 0.20, 0.10):
        err = _err_from_util(u)
        for mult in (0.7, 1.0, 1.3):
            base = {d: _cc_to_rate(mult * tgt, d) for d in TENORS}
            for d, r in _rows(u, tgt, base).items():
                m = r["meta"]
                assert m["bid_stress_gate"] == 1.0
                hold = min(STRESS_HOLD_FRAC * d, STRESS_HOLD_MAX_DAYS) / 365
                realized = released_avg_cc(tgt, err, 0.0, hold, d / 365)
                assert m["bid_cc"] <= realized + 1e-12, (u, mult, d, m["bid_cc"], realized)


# ── the posted breakdown (shared composition) ────────────────────────────────

def _parts_total(parts):
    return sum(parts["width"].values()) + sum(parts["shift"].values()) + parts["clamp"]


def test_parts_add_up_and_name_what_the_engine_did():
    """Every posted side comes back as the shared composition's named parts
    that sum to it exactly: shift `center` = rate_cc − base_cc (its sign flipped
    on the bid), width `util_tail` = the sided band, `kink_anchor` > 0 wherever
    the anchor bound, `stress_floor` > 0 wherever a gate is open, the Aave-only
    parts at zero, and the clamp ≥ 0 on the offer (≤ 0 on a bid capped at a
    zero rate)."""
    from models.risk_premium import SHIFT_PARTS, WIDTH_PARTS
    for tgt in TGT_CCS:
        for u in US[::2]:
            for mult in (None, 0.3, 3.0):
                base = None if mult is None else {d: _cc_to_rate(mult * tgt, d) for d in TENORS}
                for d, r in _rows(u, tgt, base).items():
                    m = r["meta"]
                    assert m["composition"] == "exact-cc"
                    for s in ("up", "lo"):
                        parts = m["parts"][s]
                        assert set(parts["width"]) == set(WIDTH_PARTS) and set(parts["shift"]) == set(SHIFT_PARTS)
                        assert _parts_total(parts) == pytest.approx(r[s], abs=1e-15), (u, tgt, d, s)
                        assert parts["width"]["irm_regime"] == 0.0 and parts["width"]["ring_error"] == 0.0
                        assert parts["shift"]["window"] == 0.0 and parts["shift"]["irm_transition"] == 0.0
                        assert abs(parts["width"]["floor"]) <= 1e-15 and parts["width"]["markup"] == 0.0
                        assert parts["width"]["util_tail"] >= 0.0 and parts["width"]["kink_anchor"] >= 0.0
                        assert parts["width"]["stress_floor"] >= 0.0
                    up, lo = m["parts"]["up"], m["parts"]["lo"]
                    assert lo["shift"]["center"] == pytest.approx(-m["center_shift_cc"], abs=1e-15)
                    assert m["center_shift_cc"] == pytest.approx(m["rate_cc"] - m["base_cc"], abs=1e-15)
                    assert up["clamp"] >= 0.0
                    assert lo["clamp"] <= 0.0 or m["bid_cc"] > 0.0
                    if m["kink_anchor_bound"]:
                        side = "lo" if m["x_norm"] > 0 else "up"
                        assert m["parts"][side]["width"]["kink_anchor"] > 0.0, (u, tgt, d)
                    # A gate that is open with nothing to pull (the side already
                    # past its floor) leaves the part at zero; otherwise it shows.
                    assert up["width"]["stress_floor"] > 0.0 or m["stress_gate"] == 0.0 \
                        or m["offer_cc"] >= m["stress_floor_cc"] - 1e-15, (u, tgt, d)
                    assert lo["width"]["stress_floor"] > 0.0 or m["bid_stress_gate"] == 0.0 \
                        or m["bid_cc"] <= m["bid_stress_floor_cc"] + 1e-15, (u, tgt, d)


def test_the_floor_part_is_what_the_minimum_width_added():
    """`minWidthBps` is a minimum BAND width around the center (the Aave rule,
    shared): the floor part is exactly the lift from the engine's width to the
    minimum, the posted number moves by that lift and nothing else, and a side
    whose center sits across the strike by more than the band can still post
    zero — the floor is a width, not a bound on the posted number."""
    tgt = math.log1p(0.0403)
    for u in (0.86, 0.9039, 0.93):
        for mult in (None, 0.5, 2.0):
            base = None if mult is None else {d: _cc_to_rate(mult * tgt, d) for d in TENORS}
            plain = _rows(u, tgt, base, min_width=0.0)
            floored = _rows(u, tgt, base, min_width=0.0200)
            for d in TENORS:
                for s in ("up", "lo"):
                    p0, p1 = plain[d]["meta"]["parts"][s], floored[d]["meta"]["parts"][s]
                    w0 = sum(v for k, v in p0["width"].items() if k not in ("floor", "markup"))
                    assert p1["width"]["floor"] == pytest.approx(max(0.0, 0.0200 - w0), abs=1e-15), (u, mult, d, s)
                    topup = floored[d]["meta"]["kink_anchor_posted_topup"] if s == ("lo" if _err_from_util(u) > 0 else "up") else 0.0
                    assert floored[d][s] == pytest.approx(max(0.0, plain[d][s] - p0["clamp"] + p1["width"]["floor"]) + topup, abs=1e-14), (u, mult, d, s)
                    assert floored[d]["meta"]["min_width"] == 0.0200
                assert floored[d]["meta"]["offer_cc"] == plain[d]["meta"]["offer_cc"]   # the CC quote is untouched
                assert floored[d]["meta"]["bid_cc"] == plain[d]["meta"]["bid_cc"]
    # A center across the strike: rate_cc far above a low baseRate leaves the
    # bid side at zero even with a 2% floor.
    base = {d: _cc_to_rate(0.3 * tgt, d) for d in TENORS}
    r = _rows(0.97, tgt, base, min_width=0.0200)[30]
    assert r["meta"]["center_shift_cc"] > 0.02 and r["lo"] == 0.0 and r["meta"]["parts"]["lo"]["clamp"] > 0.0


@pytest.mark.parametrize("min_width", [0.0, 0.0020, 0.0100])
@pytest.mark.parametrize("tgt", [0.005, 0.0474, 0.13])
def test_the_kink_anchor_holds_on_the_posted_number_with_the_floor_on(min_width, tgt):
    """The guard the buyer can test: at any utilization, same baseRate, the
    pushed side never posts a premium below the target-state premium — with the
    minimum width ON. The review example on #1485: a 0.5% anchor, 30d, 20bp
    floor, utilization 0.90 → 0.91 posted 20bp → 5bp, because the floor filled
    the thin band at target and the center shift took it back at the pushed
    state. The CC guard in `_band_cc` cannot see either; the posted top-up
    can, and it is the `kink_anchor` part, so the parts still add up."""
    for mult in (None, 0.3, 3.0):
        base = None if mult is None else {d: _cc_to_rate(mult * tgt, d) for d in TENORS}
        anchor = _rows(TARGET_UTIL, tgt, base, min_width=min_width)
        for u in US:
            err = _err_from_util(u)
            for d, r in _rows(u, tgt, base, min_width=min_width).items():
                a = anchor[d]
                if err > 0:
                    assert r["lo"] >= a["lo"] - 1e-15, ("lo below the target state", u, tgt, mult, d, min_width)
                elif err < 0:
                    assert r["up"] >= a["up"] - 1e-15, ("up below the target state", u, tgt, mult, d, min_width)
                for s in ("up", "lo"):
                    p = r["meta"]["parts"][s]
                    assert sum(p["width"].values()) + sum(p["shift"].values()) + p["clamp"] == pytest.approx(r[s], abs=1e-15)
                assert r["meta"]["kink_anchor_posted_topup"] >= 0.0
    # The review's own numbers, pinned.
    if tgt == 0.005 and min_width == 0.0020:
        base = {d: _cc_to_rate(tgt, d) for d in TENORS}
        at, pushed = _rows(0.90, tgt, base, min_width)[30], _rows(0.91, tgt, base, min_width)[30]
        assert at["lo"] == pytest.approx(0.0020, abs=1e-12)
        assert pushed["lo"] == pytest.approx(at["lo"], abs=1e-12)
        assert pushed["meta"]["kink_anchor_posted_topup"] == pytest.approx(0.0015, abs=1e-4)
        assert pushed["meta"]["kink_anchor_bound"]


def test_the_posted_kink_anchor_is_inert_where_the_cc_guard_suffices():
    """With the floor off, the posted top-up is zero everywhere: the CC guard
    already holds and the composition is a breakdown of it."""
    for tgt in TGT_CCS:
        for u in US[::2]:
            for d, r in _rows(u, tgt).items():
                assert r["meta"]["kink_anchor_posted_topup"] == 0.0, (u, tgt, d)


def test_min_width_threads_from_the_entry_and_the_schedules_carry_it():
    """`minWidthBps` on a Morpho entry resolves to the adapter's `min_width`
    (the handler no longer limits the knob to the Aave engine); the default is
    the engines' FLOOR_PREMIUM; the committed schedules put 20 bp on every
    cbBTC/USDC borrow entry on both stages (today the parked Base one; a
    mainnet entry, when it is added, carries the same knob)."""
    import json
    from pathlib import Path

    from handler import _resolve_entry
    from models.risk_premium import FLOOR_PREMIUM
    addr = "0x" + "cd" * 20
    raw = {"modelKey": "morphoCbbtcUsdcBorrow", "tenors": [1, 30], "baseRateOracle": addr, "minWidthBps": 20}
    entry = _resolve_entry("mainnet", raw)
    assert entry["min_width"] == 0.0020
    ad = MorphoAdapter(network="mainnet", oracle="0x0", market_id=entry["marketId"],
                       base_rate_oracle=addr, tenors_days=(1, 30), min_width=entry["min_width"])
    assert ad.min_width == 0.0020
    assert MorphoAdapter(network="mainnet", oracle="0x0", market_id="0xabc").min_width == FLOOR_PREMIUM
    tgt = math.log1p(0.0403)
    live = MorphoLiveState(u_incept=0.9039, tgt_cc=tgt,
                           base_by_tenor=_steady_base(0.9039, tgt), base_compounded=True)
    assert all(q.meta["min_width"] == 0.0020 for q in ad.compute_quotes(live))
    for stage in ("dev", "prod"):
        plan = json.loads((Path(__file__).resolve().parents[1] / "deploy" / f"schedules.{stage}.json").read_text())
        entries = [e for chain in plan["chains"].values() for e in chain.get("oracles", [])
                   if e.get("modelKey") == "morphoCbbtcUsdcBorrow"]
        assert entries, stage
        assert all(e.get("minWidthBps") == 20 for e in entries), stage


def test_stress_floor_is_continuous_at_the_gate(monkeypatch):
    """No jump where the gate engages: just above err = STRESS_ERR_ENGAGE the
    floor's own increment over the un-floored offer is under 1% of the anchor
    rate (the band's own slope is ~6bp per 0.1pp of utilization at a 2% anchor;
    the floor adds a smooth fraction of the gap, starting from zero)."""
    from adapters.morpho.adapter import STRESS_ERR_ENGAGE
    u_gate = TARGET_UTIL + STRESS_ERR_ENGAGE * (1.0 - TARGET_UTIL)
    for tgt in TGT_CCS:
        u = u_gate + 0.0005
        with_ = _rows(u, tgt)
        without = _rows_without_floor(monkeypatch, u, tgt)
        for d in TENORS:
            assert 0.0 < with_[d]["meta"]["stress_gate"] < 0.05, (tgt, d)
            assert 0.0 <= with_[d]["meta"]["offer_cc"] - without[d]["meta"]["offer_cc"] < 0.01 * tgt, (tgt, d)


def test_stress_floor_covers_the_1192_fork_rows():
    """PR #1192's fork: rateAtTarget 7.59%, utilization pinned for 10 days at
    92/94/96/99% then released, 30d swap. Columns are the fork's own bare
    baseRate quote and its REALIZED floating leg. The un-floored offer covers
    92/94/96% and fails 99% (−13.9pp); the floored offer must cover all four."""
    from adapters.morpho.persistence import released_avg_cc
    tgt0 = 0.0759
    fork = [(0.92, 0.0601, 0.0788), (0.94, 0.0811, 0.1236),
            (0.96, 0.0891, 0.1889), (0.99, 0.1263, 0.4228)]
    for u, base_quote, realized in fork:
        r = compute_sided_premiums(u, tgt0, {30: base_quote}, TABLE, (30,), base_compounded=True)[0]
        offer = r["meta"]["offer"]
        assert offer >= realized, (u, offer, realized)
        # And against the model's own 10d-hold realized leg, not just the fork's number.
        model_realized = _cc_to_rate(released_avg_cc(tgt0, _err_from_util(u), 0.0, 10 / 365, 30 / 365), 30)
        assert offer >= model_realized - 1e-9, (u, offer, model_realized)
    # Gate shape on those rows (err = 0.2 / 0.4 / 0.6 / 0.9): 92% inert, 94%
    # partial, 96% and 99% full.
    gates = [compute_sided_premiums(u, tgt0, {30: b}, TABLE, (30,), base_compounded=True)[0]["meta"]["stress_gate"]
             for u, b, _ in fork]
    assert gates[0] == 0.0
    assert 0.0 < gates[1] < 1.0
    assert gates[2] == pytest.approx(1.0) and gates[3] == 1.0


if __name__ == "__main__":
    fns = [v for k, v in sorted(globals().items()) if k.startswith("test_")]
    for fn in fns:
        fn()
        print(f"  ok  {fn.__name__}")
    print(f"\n{len(fns)} Morpho quote tests passed.")
