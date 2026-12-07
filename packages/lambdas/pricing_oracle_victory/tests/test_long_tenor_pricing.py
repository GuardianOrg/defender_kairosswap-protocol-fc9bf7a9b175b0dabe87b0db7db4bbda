"""Prior-pricing contract for the uncalibrated long tenors (180/365) and the
calibrated short tenor (1d).

180/365 are NOT in the premium table — they reuse the 90d anchor's cells and add a
conservative, per-side, env-overridable markup ON TOP of the floored anchor
premium. These tests pin that contract so a future premium table or engine change
can't silently turn the prior into something else:

  * premium(long) == premium(anchor) + markup, both sides, across utilization
  * the result is tagged (prior_priced / anchor_tenor_days / markup_*_apy)
  * premium(long) >= premium(anchor)  (markup >= 0 → the ≥-anchor invariant)
  * markup is monotone in tenor (365 >= 180)
  * env override TENOR_MARKUP_<days>_<UP|LO> moves the dial without code change
  * 1d is a real calibrated tenor (not prior-priced; has its own cells)

We deliberately do NOT assert a global "premium increasing in tenor" — the
term structure is non-monotone by design on both sides of the kink (window-mean
dilution above the kink, breach-horizon effects below it).
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

LAMBDA_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(LAMBDA_DIR))

from models.risk_premium import (  # noqa: E402
    ANCHOR_TENOR_DAYS,
    CALIBRATED_TENORS_DAYS,
    _DEFAULT_TENOR_MARKUP_APY,
    compute_risk_premium,
    load_premium_table,
)

U_KINK, R1, R2 = 0.92, 0.04, 0.10
# Span both sides of the kink + the flat-extrapolated tail.
US = [0.30, 0.70, 0.88, 0.92, 0.95, 1.00]
LONG_TENORS = sorted(ANCHOR_TENOR_DAYS)  # [180, 365]


@pytest.fixture(scope="module")
def mu():
    return load_premium_table()


def _q(u, tenor, mu):
    return compute_risk_premium(u, U_KINK, R1, R2, tenor, mu)


@pytest.mark.parametrize("tenor", LONG_TENORS)
@pytest.mark.parametrize("u", US)
def test_long_tenor_is_anchor_plus_markup(mu, tenor, u):
    anchor = ANCHOR_TENOR_DAYS[tenor]
    mk = _DEFAULT_TENOR_MARKUP_APY[tenor]
    base = _q(u, anchor, mu)
    long = _q(u, tenor, mu)
    assert long["up_premium_apy"] == pytest.approx(base["up_premium_apy"] + mk["up"], abs=1e-12)
    assert long["lo_premium_apy"] == pytest.approx(base["lo_premium_apy"] + mk["lo"], abs=1e-12)


@pytest.mark.parametrize("tenor", LONG_TENORS)
def test_long_tenor_is_tagged(mu, tenor):
    q = _q(0.90, tenor, mu)
    assert q["prior_priced"] is True
    assert q["anchor_tenor_days"] == ANCHOR_TENOR_DAYS[tenor]
    assert q["markup_up_apy"] == _DEFAULT_TENOR_MARKUP_APY[tenor]["up"]
    assert q["markup_lo_apy"] == _DEFAULT_TENOR_MARKUP_APY[tenor]["lo"]


@pytest.mark.parametrize("tenor", LONG_TENORS)
@pytest.mark.parametrize("u", US)
def test_long_tenor_at_least_anchor(mu, tenor, u):
    """The only cross-tenor invariant we hold: prior-priced >= its 90d anchor
    (markup >= 0). NOT global tenor-monotonicity."""
    anchor = ANCHOR_TENOR_DAYS[tenor]
    base = _q(u, anchor, mu)
    long = _q(u, tenor, mu)
    assert long["up_premium_apy"] >= base["up_premium_apy"] - 1e-12
    assert long["lo_premium_apy"] >= base["lo_premium_apy"] - 1e-12


def test_markup_monotone_in_tenor():
    for side in ("up", "lo"):
        assert _DEFAULT_TENOR_MARKUP_APY[365][side] >= _DEFAULT_TENOR_MARKUP_APY[180][side]


@pytest.mark.parametrize("side,key", [("UP", "up_premium_apy"), ("LO", "lo_premium_apy")])
def test_env_override_moves_markup(mu, monkeypatch, side, key):
    base = _q(0.90, 90, mu)[key]
    monkeypatch.setenv(f"TENOR_MARKUP_365_{side}", "0.0500")
    over = _q(0.90, 365, mu)
    assert over[key] == pytest.approx(base + 0.0500, abs=1e-12)
    # the other side keeps its default
    other = "lo" if side == "UP" else "up"
    assert over[f"markup_{other}_apy"] == _DEFAULT_TENOR_MARKUP_APY[365][other]


@pytest.mark.parametrize("bad", ["not-a-number", "-0.01", "nan", "inf", "-inf"])
def test_invalid_env_falls_back_to_default(mu, monkeypatch, bad):
    """Non-numeric, negative, NaN, or inf overrides are rejected (would break the
    >= anchor invariant / poison the posted rate) — default is used instead."""
    monkeypatch.setenv("TENOR_MARKUP_180_UP", bad)
    q = _q(0.90, 180, mu)
    assert q["markup_up_apy"] == _DEFAULT_TENOR_MARKUP_APY[180]["up"]
    import math
    assert math.isfinite(q["up_premium_apy"]) and q["up_premium_apy"] >= 0.0


@pytest.mark.parametrize("tenor", CALIBRATED_TENORS_DAYS)
def test_calibrated_tenors_not_prior_priced(mu, tenor):
    q = _q(0.90, tenor, mu)
    assert q["prior_priced"] is False
    assert q["anchor_tenor_days"] is None
    assert q["markup_up_apy"] == 0.0 and q["markup_lo_apy"] == 0.0


def test_prior_priced_ignores_stray_table_cell(mu):
    """Prior-priced status is policy (ANCHOR_TENOR_DAYS), not table absence: even
    if the premium table grows a 180d cell (accidental/future recal), 180 must STILL
    use the 90d anchor + markup, not silently demote to calibrated."""
    import copy
    poisoned = copy.deepcopy(mu)
    # inject a 180d block that differs from 90d so a regression would show
    stray = copy.deepcopy(poisoned["buckets"][90])
    for cell in stray.values():
        cell["d_util_above_hi"] = (cell.get("d_util_above_hi") or 0.0) + 0.05
    poisoned["buckets"][180] = stray
    q = compute_risk_premium(0.95, U_KINK, R1, R2, 180, poisoned)
    base = compute_risk_premium(0.95, U_KINK, R1, R2, 90, poisoned)
    mk = _DEFAULT_TENOR_MARKUP_APY[180]
    assert q["prior_priced"] is True and q["anchor_tenor_days"] == 90
    assert q["up_premium_apy"] == pytest.approx(base["up_premium_apy"] + mk["up"], abs=1e-12)


def test_1d_is_calibrated_and_distinct(mu):
    """1d has its own cells (not the 90d anchor): at high util its short forward
    window prices very differently from 90d, so the premiums must not coincide."""
    one = _q(0.99, 1, mu)
    ninety = _q(0.99, 90, mu)
    assert one["prior_priced"] is False
    assert one["up_premium_apy"] != pytest.approx(ninety["up_premium_apy"], abs=1e-6)
