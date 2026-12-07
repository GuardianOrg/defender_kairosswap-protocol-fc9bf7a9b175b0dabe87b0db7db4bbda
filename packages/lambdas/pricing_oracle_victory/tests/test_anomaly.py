"""Unit tests for the pure anomaly detectors (monitoring/anomaly.py)."""

from monitoring.anomaly import extrapolated_tenors, irm_diverged

BASE = {"u_kink": 0.92, "slope1": 0.04, "slope2": 0.60, "base_rate": 0.0}

# 30d support = [-0.10, -0.02]  (the n=5 cell is sparse → ignored)
# 90d support = [-0.03, +0.03]
MU = {
    "n_min": 30,
    "buckets": {
        "30": {
            "[-20,-5)": {"n": 100, "state_norm_mean": -0.10},
            "[-5,0)":   {"n": 100, "state_norm_mean": -0.02},
            "[0,+5)":   {"n": 5,   "state_norm_mean": 0.02},
        },
        "90": {
            "[-5,0)": {"n": 100, "state_norm_mean": -0.03},
            "[0,+5)": {"n": 100, "state_norm_mean": 0.03},
        },
    },
}


# ── irm_diverged ─────────────────────────────────────────────────────

def test_irm_identical_not_diverged():
    assert not irm_diverged(dict(BASE), dict(BASE))


def test_irm_kink_diverged():
    assert irm_diverged({**BASE, "u_kink": 0.90}, BASE)


def test_irm_slope1_diverged():
    assert irm_diverged({**BASE, "slope1": 0.05}, BASE)


def test_irm_slope2_diverged():
    assert irm_diverged({**BASE, "slope2": 0.75}, BASE)


def test_irm_base_rate_diverged():
    # r0 has historically been 0 for USDC; any move off it should alert
    assert irm_diverged({**BASE, "base_rate": 0.01}, BASE)


def test_irm_within_tol_not_diverged():
    assert not irm_diverged({**BASE, "u_kink": 0.92 + 5e-7}, BASE)


def test_irm_just_past_tol_diverged():
    assert irm_diverged({**BASE, "u_kink": 0.92 + 1e-5}, BASE)


# ── extrapolated_tenors ──────────────────────────────────────────────

def test_in_support_for_all():
    # -0.02 is inside 30d [-0.10,-0.02] (boundary) and 90d [-0.03,0.03]
    assert extrapolated_tenors(MU, -0.02) == []


def test_below_one_tenor_support():
    # -0.05 inside 30d but below 90d's min (-0.03)
    assert extrapolated_tenors(MU, -0.05) == [90]


def test_below_all_support():
    assert extrapolated_tenors(MU, -0.15) == [30, 90]


def test_above_all_support():
    assert extrapolated_tenors(MU, 0.10) == [30, 90]


def test_boundary_is_in_support():
    # exactly at a tenor's max anchor → inside (matches the lookup)
    assert 30 not in extrapolated_tenors(MU, -0.02)


def test_only_filter_restricts_check():
    # -0.05 is out-of-support for 90d, but `only={30}` ignores 90d
    assert extrapolated_tenors(MU, -0.05, only={30}) == []


def test_sparse_cell_excluded_from_support():
    # 0.02 would be inside 30d if the n=5 cell counted; it doesn't → out of support
    assert 30 in extrapolated_tenors(MU, 0.015)
