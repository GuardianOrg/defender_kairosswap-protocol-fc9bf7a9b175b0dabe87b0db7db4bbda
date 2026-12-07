"""
Tests for compute_regime_premium — wedge-based regime add-on calibration.

Verifies that the per-(util-bucket, tenor) one-sided pos/neg calibration:
  - Returns zero when there's no IRM change in the panel.
  - Captures positive wedge when slopes drift upward, negative when downward.
  - Returns zero for buckets with fewer than n_min inceptions (smoothing
    at lookup time interpolates from populated neighbours).
  - Fires only the dominant direction per bucket (minority side returns 0).
"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

LAMBDA_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(LAMBDA_DIR))

from models.calibrate_aave import N_INCEPT_HOURS, compute_regime_premium  # noqa: E402
from models.risk_premium import B_LABELS  # noqa: E402


# ── Synthetic panel helper ────────────────────────────────────────────


def _make_panel(
    n_hours: int,
    utilization: float = 0.5,
    u_kink: float = 0.92,
    base_rate: float = 0.0,
    slope1: float = 0.04,
    slope2: float = 0.10,
    slope2_change_at_hour: int | None = None,
    slope2_new: float | None = None,
    base_rate_change_at_hour: int | None = None,
    base_rate_new: float | None = None,
) -> pd.DataFrame:
    """Build a flat synthetic panel with an optional single slope2 or
    base_rate step.

    Only the columns `compute_regime_premium` reads are populated:
    utilization, u_kink, base_rate, slope1, slope2, u_incept.
    """
    df = pd.DataFrame({
        "utilization": [utilization] * n_hours,
        "u_kink": [u_kink] * n_hours,
        "base_rate": [base_rate] * n_hours,
        "slope1": [slope1] * n_hours,
        "slope2": [slope2] * n_hours,
    })
    if slope2_change_at_hour is not None and slope2_new is not None:
        df.loc[df.index >= slope2_change_at_hour, "slope2"] = slope2_new
    if base_rate_change_at_hour is not None and base_rate_new is not None:
        df.loc[df.index >= base_rate_change_at_hour, "base_rate"] = base_rate_new
    df["u_incept"] = (
        df["utilization"]
        .rolling(N_INCEPT_HOURS, min_periods=N_INCEPT_HOURS)
        .mean()
    )
    return df


# ── Output shape ──────────────────────────────────────────────────────


def test_output_shape():
    """Every tenor returns every bucket with pos and neg fields ≥ 0."""
    panel = _make_panel(n_hours=200, utilization=0.93)
    result = compute_regime_premium(panel, [1], n_min=10)
    assert "1" in result
    for label in B_LABELS:
        assert label in result["1"]
        cell = result["1"][label]
        assert "regime_up" in cell
        assert "regime_down" in cell
        assert cell["regime_up"] >= 0
        assert cell["regime_down"] >= 0


# ── Zero wedge when nothing changes ──────────────────────────────────


def test_zero_wedge_when_no_irm_change():
    """Constant IRM throughout the panel → wedge is identically zero on
    every window → every cell returns {pos: 0, neg: 0}."""
    panel = _make_panel(n_hours=200, utilization=0.93)  # no slope change
    result = compute_regime_premium(panel, [1, 3], n_min=10)
    for tenor_str, block in result.items():
        for label, cell in block.items():
            assert cell["regime_up"] == 0.0, (
                f"tenor={tenor_str} {label}: pos={cell['regime_up']} (expected 0)"
            )
            assert cell["regime_down"] == 0.0, (
                f"tenor={tenor_str} {label}: neg={cell['regime_down']} (expected 0)"
            )


# ── Sign separation ──────────────────────────────────────────────────


def test_captures_slope_increase_as_positive_wedge():
    """Slope2 doubling mid-panel: realized rate exceeds entry-priced
    rate on straddling windows → positive wedge → pos > 0, neg = 0."""
    # Utilization 0.93, u_kink 0.92 → x_norm = +12.5% → bucket [+5,+20)
    panel = _make_panel(
        n_hours=200, utilization=0.93,
        slope2_change_at_hour=100, slope2_new=0.20,
    )
    result = compute_regime_premium(panel, [1], n_min=10)
    cell = result["1"]["[+5,+20)"]
    assert cell["regime_up"] > 0, "Upward slope drift should produce positive wedge tail"
    assert cell["regime_down"] == 0.0, "Upward-only drift should produce no negative wedge"


def test_captures_slope_decrease_as_negative_wedge():
    """Slope2 halving mid-panel: realized < priced on straddling windows
    → negative wedge → neg > 0, pos = 0."""
    panel = _make_panel(
        n_hours=200, utilization=0.93,
        slope2_change_at_hour=100, slope2_new=0.05,
    )
    result = compute_regime_premium(panel, [1], n_min=10)
    cell = result["1"]["[+5,+20)"]
    assert cell["regime_up"] == 0.0, "Downward-only drift should produce no positive wedge"
    assert cell["regime_down"] > 0, "Downward slope drift should produce negative wedge tail"


def test_r0_and_slope_channels_are_additive():
    """Carrying r0 cannot perturb the calibrated slope/kink numbers.

    The realized and priced legs are both linear in (r0, slopes), so the wedge
    separates exactly: wedge(r0 move + slope move) == wedge(r0 move) +
    wedge(slope move). This is the safety property behind including r0 — every
    historical cell is untouched while r0 stays flat, which it has in all 34
    regimes. Run above the kink so the slope2 channel is actually live.
    """
    def wedge(**kw):
        panel = _make_panel(n_hours=600, utilization=0.95, **kw)
        cell = compute_regime_premium(panel, [1], n_min=10)["1"]["[+20,+50)"]
        return cell["regime_up"] - cell["regime_down"]

    r0_kw = {"base_rate_change_at_hour": 300, "base_rate_new": 0.01}
    slope_kw = {"slope2_change_at_hour": 300, "slope2_new": 0.20}

    baseline = wedge()
    r0_only = wedge(**r0_kw) - baseline
    slope_only = wedge(**slope_kw) - baseline
    both = wedge(**r0_kw, **slope_kw) - baseline

    assert r0_only > 0, "R0 hike alone must register"
    assert slope_only > 0, "slope2 hike alone must register (above kink)"
    assert both == pytest.approx(r0_only + slope_only, abs=1e-12), (
        "r0 and slope channels must separate exactly — if they interact, "
        "carrying r0 would silently shift calibrated slope numbers"
    )


def test_captures_base_rate_increase_as_positive_wedge():
    """base_rate (R0) has been 0 in every historical regime, so its wedge
    contribution is zero today — but a first-ever R0 hike mid-panel must
    surface as a positive wedge, not be silently invisible."""
    panel = _make_panel(
        n_hours=200, utilization=0.8,
        base_rate_change_at_hour=100, base_rate_new=0.01,
    )
    result = compute_regime_premium(panel, [1], n_min=10)
    cell = result["1"]["[-20,-5)"]
    assert cell["regime_up"] > 0, "R0 hike should produce positive wedge on straddling windows"
    assert cell["regime_down"] == 0.0, "Upward-only drift should produce no negative wedge"


# ── Empty / sparse bucket handling ───────────────────────────────────


def test_unpopulated_buckets_return_zero():
    """Buckets with no inceptions return {pos: 0, neg: 0} (so smoothing
    excludes them from interpolation at runtime)."""
    # Utilization 0.93 → all inceptions land in [+5,+20); other buckets empty.
    panel = _make_panel(
        n_hours=200, utilization=0.93,
        slope2_change_at_hour=100, slope2_new=0.20,
    )
    result = compute_regime_premium(panel, [1], n_min=10)
    for label in B_LABELS:
        if label != "[+5,+20)":
            assert result["1"][label]["regime_up"] == 0.0, f"{label} should be zero"
            assert result["1"][label]["regime_down"] == 0.0, f"{label} should be zero"


# ── One-sided dominant direction ─────────────────────────────────────


def test_only_dominant_side_fires_per_bucket():
    """With mean-of-signed-wedge, each bucket charges only one side —
    whichever direction the mean signed wedge points. The minority
    side is 0."""
    panel = _make_panel(
        n_hours=200, utilization=0.93,
        slope2_change_at_hour=100, slope2_new=0.20,   # upward drift only
    )
    cell = compute_regime_premium(panel, [1], n_min=10)["1"]["[+5,+20)"]
    assert cell["regime_up"] > 0
    assert cell["regime_down"] == 0.0  # other side strictly zero, no minority charge
