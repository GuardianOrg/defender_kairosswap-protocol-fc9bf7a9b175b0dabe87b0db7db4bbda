"""
Tests for the smoothed risk-premium lookup.

Covers:
  - _populated_anchors skips sparse cells, uses empirical state_norm_mean,
    raises if a populated cell is missing state_norm_mean.
  - _interp_cell reproduces the anchor cell at its anchor, blends linearly
    between adjacent anchors, flat-extrapolates outside.
  - compute_risk_premium is continuous in u_incept (no cliffs).
  - The currently-committed premium_table_aave_mainnet_usdc.json loads and prices a known input.
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

LAMBDA_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(LAMBDA_DIR))

from models.risk_premium import (  # noqa: E402
    B_LABELS,
    _interp_cell,
    _populated_anchors,
    compute_risk_premium,
    compute_supply_risk_premium,
    load_premium_table,
)


# ── Fixtures ──────────────────────────────────────────────────────────


def _make_cell(*, n=100, x_mean=None, below_lo=0.0, below_hi=0.0,
               above_lo=0.0, above_hi=0.0,
               regime_up=0.0, regime_down=0.0):
    return {
        "n": n,
        "state_norm_mean": x_mean,
        "d_util_below_lo": below_lo,
        "d_util_below_hi": below_hi,
        "d_util_above_lo": above_lo,
        "d_util_above_hi": above_hi,
        "regime_up": regime_up,
        "regime_down": regime_down,
    }


@pytest.fixture
def synthetic_block():
    """A μ block with six populated cells and two sparse cells at the
    extremes, with known empirical state_norm_mean anchors."""
    return {
        "<-50":      _make_cell(x_mean=-0.60, below_lo=-0.10, below_hi=0.10),
        "[-50,-20)": _make_cell(x_mean=-0.30, below_lo=-0.05, below_hi=0.05),
        "[-20,-5)":  _make_cell(n=0),  # sparse — excluded from blend
        "[-5,0)":    _make_cell(x_mean=-0.02, below_lo=-0.08, below_hi=0.02, above_hi=0.007),
        "[0,+5)":    _make_cell(x_mean=+0.02, below_lo=-0.02, above_lo=-0.002, above_hi=0.007),
        "[+5,+20)":  _make_cell(x_mean=+0.10, below_lo=-0.04, above_lo=-0.005, above_hi=0.005),
        "[+20,+50)": _make_cell(x_mean=+0.30, below_lo=-0.06, above_lo=-0.020),
        ">+50":      _make_cell(n=0),  # sparse — excluded from blend
    }


# ── _populated_anchors ────────────────────────────────────────────────


def test_populated_anchors_skips_sparse(synthetic_block):
    anchors = _populated_anchors(synthetic_block, n_min=30)
    labels = [lbl for _, _, lbl in anchors]
    assert "[-20,-5)" not in labels
    assert ">+50" not in labels
    assert len(labels) == 6


def test_populated_anchors_sorted_by_anchor(synthetic_block):
    anchors = _populated_anchors(synthetic_block, n_min=30)
    anchor_values = [a for a, _, _ in anchors]
    assert anchor_values == sorted(anchor_values)


def test_populated_anchors_prefers_empirical_x_norm_mean(synthetic_block):
    anchors = _populated_anchors(synthetic_block, n_min=30)
    by_label = {lbl: a for a, _, lbl in anchors}
    # synthetic_block has state_norm_mean=+0.02 for [0,+5); geometric would be +0.025
    assert by_label["[0,+5)"] == pytest.approx(0.02)
    # <-50 has state_norm_mean=-0.60; geometric would be -0.65
    assert by_label["<-50"] == pytest.approx(-0.60)


def test_populated_anchors_raises_if_x_norm_mean_missing_on_populated_cell():
    """A populated cell (n>=N_MIN) without state_norm_mean indicates a malformed
    or stale premium table — fail loudly rather than silently falling back."""
    block = {lbl: _make_cell(x_mean=None) for lbl in B_LABELS}
    with pytest.raises(ValueError, match="state_norm_mean"):
        _populated_anchors(block, n_min=30)


# ── _interp_cell ──────────────────────────────────────────────────────


def test_interp_at_anchor_returns_that_cell_exactly(synthetic_block):
    anchors = _populated_anchors(synthetic_block, n_min=30)
    target_anchor, target_cell, _ = anchors[2]
    blended = _interp_cell(target_anchor, anchors)
    for k in ("d_util_below_lo", "d_util_below_hi", "d_util_above_lo", "d_util_above_hi"):
        assert blended[k] == pytest.approx(target_cell[k])


def test_interp_flat_extrapolation_below_lowest(synthetic_block):
    anchors = _populated_anchors(synthetic_block, n_min=30)
    lowest_anchor, lowest_cell, _ = anchors[0]
    blended = _interp_cell(lowest_anchor - 1.0, anchors)
    for k in ("d_util_below_lo", "d_util_below_hi", "d_util_above_lo", "d_util_above_hi"):
        assert blended[k] == lowest_cell[k]


def test_interp_flat_extrapolation_above_highest(synthetic_block):
    anchors = _populated_anchors(synthetic_block, n_min=30)
    highest_anchor, highest_cell, _ = anchors[-1]
    blended = _interp_cell(highest_anchor + 1.0, anchors)
    for k in ("d_util_below_lo", "d_util_below_hi", "d_util_above_lo", "d_util_above_hi"):
        assert blended[k] == highest_cell[k]


def test_interp_midpoint_is_50_50_blend():
    """Halfway between two anchors should give the average of their μ values."""
    anchors = [
        (-0.2, _make_cell(below_lo=-0.10, below_hi=0.05), "A"),
        (+0.2, _make_cell(below_lo=-0.50, below_hi=0.50, above_lo=-0.10, above_hi=0.10), "B"),
    ]
    blend = _interp_cell(0.0, anchors)
    assert blend["d_util_below_lo"] == pytest.approx(-0.30)
    assert blend["d_util_below_hi"] == pytest.approx(0.275)
    assert blend["d_util_above_lo"] == pytest.approx(-0.05)
    assert blend["d_util_above_hi"] == pytest.approx(0.05)


def test_interp_quarter_weight():
    """25% of the way from A to B should give 0.75*A + 0.25*B."""
    anchors = [
        (0.0, _make_cell(below_lo=0.0), "A"),
        (1.0, _make_cell(below_lo=4.0), "B"),
    ]
    blend = _interp_cell(0.25, anchors)
    assert blend["d_util_below_lo"] == pytest.approx(1.0)


def test_interp_raises_on_empty_anchors():
    with pytest.raises(ValueError):
        _interp_cell(0.0, [])


# ── compute_risk_premium continuity ──────────────────────────────────


def test_compute_risk_premium_continuous_in_u_incept():
    """A 1bp step in u_incept should never produce a >0.1% step in either
    premium anywhere in [0.5, 0.99]. Pre-smoothing this would fail at
    bucket boundaries (cliff jumps of 1–2% APY)."""
    mu = load_premium_table()
    u_kink, r1, r2 = 0.92, 0.04, 0.10
    threshold = 0.001  # 0.1% APY — comfortably above worst-case smoothed slope

    for tenor in (1, 30, 90):
        prev = None
        u = 0.50
        while u < 0.99 + 1e-9:
            q = compute_risk_premium(
                u_incept=u, u_kink=u_kink, r1=r1, r2=r2,
                tenor_days=tenor, premium_table=mu,
            )
            if prev is not None:
                d_lo = abs(q["lo_premium_apy"] - prev["lo_premium_apy"])
                d_up = abs(q["up_premium_apy"] - prev["up_premium_apy"])
                assert d_lo < threshold, (
                    f"lo cliff at tenor={tenor} u={u:.4f}: |Δ|={d_lo:.6f}"
                )
                assert d_up < threshold, (
                    f"up cliff at tenor={tenor} u={u:.4f}: |Δ|={d_up:.6f}"
                )
            prev = q
            u += 0.0001


def test_compute_supply_risk_premium_continuous_in_u_incept():
    """The supply engine shares the anchor interpolation but multiplies it by a
    level-dependent map and re-anchors with an exact quadratic drift, so its
    continuity in u_incept is a separate property. Same bound as borrow."""
    mu = load_premium_table(side="supply")
    u_kink, r0, r1, r2, rf = 0.92, 0.0, 0.04, 0.10, 0.10
    threshold = 0.001

    for tenor in (1, 30, 90):
        prev = None
        u = 0.50
        while u < 0.99 + 1e-9:
            q = compute_supply_risk_premium(
                u_incept=u, u_kink=u_kink, r0=r0, r1=r1, r2=r2, rf=rf,
                tenor_days=tenor, premium_table=mu,
            )
            if prev is not None:
                d_lo = abs(q["lo_premium_apy"] - prev["lo_premium_apy"])
                d_up = abs(q["up_premium_apy"] - prev["up_premium_apy"])
                assert d_lo < threshold, (
                    f"supply lo cliff at tenor={tenor} u={u:.4f}: |Δ|={d_lo:.6f}"
                )
                assert d_up < threshold, (
                    f"supply up cliff at tenor={tenor} u={u:.4f}: |Δ|={d_up:.6f}"
                )
            prev = q
            u += 0.0001


# ── Smoke test on real premium table ───────────────────────────────────────


def test_real_premium_table_loads_and_prices_run3():
    """Verify the committed premium_table_aave_mainnet_usdc.json (every populated cell carries an
    empirical state_norm_mean and per-(util, tenor) bucket regime fields)
    loads and prices Run-3 inputs through the full smoothed + regime
    pipeline."""
    mu = load_premium_table()
    q = compute_risk_premium(
        u_incept=0.924523, u_kink=0.92, r1=0.04, r2=0.10,
        tenor_days=90, premium_table=mu,
    )
    assert q["x_norm"] == pytest.approx(0.05654, abs=1e-4)
    assert q["bucket"] == "[+5,+20)"
    assert q["up_premium_apy"] > 0
    assert q["lo_premium_apy"] > 0
    # At x_norm=+5.65%, the lookup interpolates between [0,+5) and [+5,+20)
    # anchors. Both are above-kink buckets where gov has historically raised
    # slopes, so the mean signed wedge is positive in each → regime_up > 0.
    # regime_down is the minority direction here: one-sided pricing per bucket
    # leaves it at zero in both anchors, and the monotone prior (regime⁻
    # non-increasing in u) carries in any cut charge from an anchor at or above
    # this state — on the panel through 2026-10-26 that is the `>+50` cell's
    # 0.9bp at 90d, where the September 2026 kink lift left a small net cut
    # wedge for entries far above the kink. Negligible, not exactly zero.
    assert q["regime_pos_apy"] > 0
    assert 0.0 <= q["regime_neg_apy"] < 0.001
    # Sanity bounds on totals.
    assert 0.005 < q["up_premium_apy"] < 0.08
    assert 0.001 < q["lo_premium_apy"] < 0.05


# ── reachable-range bound ───────────────────────────────────────────────


def _cell(**over):
    base = {
        "d_util_below_lo": -0.10, "d_util_below_hi": 0.02,
        "d_util_above_lo": -0.003, "d_util_above_hi": 0.006,
        "regime_up": 0.001, "regime_down": 0.002, "n": 100,
    }
    return {**base, **over}


def test_reachable_at_kink_zeroes_the_impossible_directions():
    from models.risk_premium import _reachable
    out = _reachable(_cell(), 0.92, 0.92)
    # No excess to lose, no slack to climb: both inward quantiles pinned at 0.
    assert out["d_util_above_lo"] == 0.0
    assert out["d_util_below_hi"] == 0.0
    # Outward quantiles untouched (well inside their range).
    assert out["d_util_below_lo"] == -0.10
    assert out["d_util_above_hi"] == 0.006
    # Regime fields and the input dict are left alone.
    assert out["regime_down"] == 0.002
    assert _cell()["d_util_above_lo"] == -0.003


def test_reachable_binds_exactly_at_the_state_excess_and_slack():
    from models.risk_premium import _reachable
    above = _reachable(_cell(), 0.922, 0.92)          # excess 0.002 < 0.003
    assert above["d_util_above_lo"] == pytest.approx(-0.002)
    assert above["d_util_below_hi"] == 0.0           # no slack above the kink
    below = _reachable(_cell(), 0.91, 0.92)           # slack 0.01 < 0.02
    assert below["d_util_below_hi"] == pytest.approx(0.01)
    assert below["d_util_above_lo"] == 0.0           # no excess below the kink


def test_reachable_is_identity_inside_the_range():
    from models.risk_premium import _reachable
    c = _cell()
    assert _reachable(c, 0.80, 0.92) == {**c, "d_util_above_lo": 0.0}
    far_above = _reachable(_cell(d_util_below_hi=-0.001), 0.99, 0.92)
    assert far_above["d_util_above_lo"] == -0.003
    assert far_above["d_util_below_hi"] == -0.001


def test_reachable_outer_bounds():
    from models.risk_premium import _reachable
    out = _reachable(_cell(d_util_below_lo=-0.95, d_util_above_hi=0.5), 0.30, 0.92)
    assert out["d_util_below_lo"] == pytest.approx(-0.30)
    assert out["d_util_above_hi"] == pytest.approx(0.08)
