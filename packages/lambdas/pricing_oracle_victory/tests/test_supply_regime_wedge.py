"""The supply-side governance wedge, and the reserve factor inside it.

The wedge charges the expected cost of governance moving the curve under an open
swap: `mean(realized rate path − entry-curve rate path)`, so a channel with no
events on record charges ~0 by construction. That is the right answer for `r0`,
which Aave has left at 0 across all 34 regimes in the panel — it is a MEASURED
low frequency, and r0 is already carried through both paths, so a future r0 move
plus a recalibration populates it automatically.

The reserve factor is NOT in that position. It is governance-set and it moves the
supply rate (`borrow·u·(1-RF)`) while leaving borrow untouched — but it was never
in the panel at all, so no amount of recalibration would ever populate it. These
pin the wedge reading it, and pin the calibration refusing to produce a supply
block without it rather than silently pricing RF changes at zero forever.
"""

import numpy as np
import pandas as pd
import pytest

from models.calibrate_aave import N_INCEPT_HOURS, compute_regime_premium

U_KINK, R0, R1, R2 = 0.92, 0.0, 0.04, 0.10
U = 0.95                    # above the kink, so every inception lands in one bucket
ROWS, CHANGE_AT = 400, 200


def _panel(rf_before=0.10, rf_after=0.10, r1_before=R1, r1_after=R1, with_rf=True):
    n = ROWS
    df = pd.DataFrame({
        "block_number": np.arange(n) * 300,
        "utilization": np.full(n, U),
        "u_kink": np.full(n, U_KINK),
        "base_rate": np.full(n, R0),
        "slope1": np.where(np.arange(n) < CHANGE_AT, r1_before, r1_after),
        "slope2": np.full(n, R2),
        "regime_idx": np.where(np.arange(n) < CHANGE_AT, 0, 1),
    })
    if with_rf:
        df["reserve_factor"] = np.where(np.arange(n) < CHANGE_AT, rf_before, rf_after)
    df["u_incept"] = df["utilization"].rolling(
        N_INCEPT_HOURS, min_periods=N_INCEPT_HOURS).mean()
    return df


def _wedge(panel, side):
    block = compute_regime_premium(panel, [1], n_min=1, side=side)["1"]
    return block["[+20,+50)"]          # u=0.95, U*=0.92 → x_norm = +0.375


# ── the reserve factor is a governance move the borrow side cannot see ──

def test_rf_change_moves_the_supply_wedge_and_not_the_borrow_one():
    panel = _panel(rf_before=0.10, rf_after=0.30)
    borrow, supply = _wedge(panel, "borrow"), _wedge(panel, "supply")

    assert (borrow["regime_up"], borrow["regime_down"]) == (0.0, 0.0), (
        "the IRM curve never moved, so the BORROW wedge must be exactly zero — "
        "RF does not touch the borrow rate")
    assert supply["regime_down"] > 0.0 and supply["regime_up"] == 0.0, (
        "an RF HIKE cuts the supply rate, so the realized path falls below the "
        "entry-priced one: a negative wedge, charged on the bid side")


def test_rf_cut_charges_the_other_side():
    panel = _panel(rf_before=0.30, rf_after=0.10)
    supply = _wedge(panel, "supply")
    assert supply["regime_up"] > 0.0 and supply["regime_down"] == 0.0


def test_supply_wedge_is_not_a_scaled_copy_of_borrow():
    """A curve move reaches supply through u·(1-RF); an RF move reaches it alone.
    Both in one panel, so no single multiple of the borrow wedge can reproduce it."""
    panel = _panel(rf_before=0.10, rf_after=0.30, r1_before=R1, r1_after=0.06)
    borrow, supply = _wedge(panel, "borrow"), _wedge(panel, "supply")
    assert borrow["regime_up"] > 0.0, "slope1 hike ⇒ borrow wedge positive"
    scaled = borrow["regime_up"] * U * (1.0 - 0.30)
    assert supply["regime_up"] != pytest.approx(scaled, rel=1e-3), (
        "if this ever matches, the RF channel has been dropped again")


def test_curve_only_change_scales_cleanly_into_supply():
    """With RF held constant the supply wedge IS the borrow wedge through the
    map — the sanity check that the extra channel is the only difference."""
    panel = _panel(rf_before=0.20, rf_after=0.20, r1_before=R1, r1_after=0.06)
    borrow, supply = _wedge(panel, "borrow"), _wedge(panel, "supply")
    # abs, not rel: the writer rounds to REGIME_DECIMALS, so agreement can only
    # be asserted to that granularity.
    assert supply["regime_up"] == pytest.approx(borrow["regime_up"] * U * (1.0 - 0.20), abs=1e-6)


# ── fail closed, not silently blind ───────────────────────────────────

def test_supply_calibration_refuses_a_panel_without_the_reserve_factor():
    """The failure mode this replaces: calibrating supply off an RF-free timeline
    produces a table that prices every future RF change at zero, forever, and
    looks completely normal."""
    panel = _panel(with_rf=False)
    with pytest.raises(ValueError, match="reserve_factor"):
        compute_regime_premium(panel, [1], n_min=1, side="supply")


def test_borrow_calibration_still_works_without_the_reserve_factor():
    """Borrow does not depend on RF, so an old timeline must still calibrate it."""
    panel = _panel(with_rf=False, r1_before=R1, r1_after=0.06)
    assert _wedge(panel, "borrow")["regime_up"] > 0.0


def test_unknown_side_rejected():
    with pytest.raises(ValueError, match="side must be"):
        compute_regime_premium(_panel(), [1], n_min=1, side="staking")


# ── r0: wired, and zero for a measured reason ─────────────────────────

def test_r0_is_carried_so_a_future_change_would_populate_the_wedge():
    """`r0` charges ~0 today because Aave never moved it — not because it is
    unwired. Move it in a synthetic panel and the wedge appears."""
    panel = _panel()
    panel["base_rate"] = np.where(np.arange(ROWS) < CHANGE_AT, 0.0, 0.02)
    assert _wedge(panel, "borrow")["regime_up"] > 0.0
    assert _wedge(panel, "supply")["regime_up"] > 0.0
