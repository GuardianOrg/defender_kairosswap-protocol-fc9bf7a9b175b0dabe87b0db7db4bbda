"""v3 pool-level premium table: schema, side selection, hash integrity, and the
restructure-invariance guarantee (borrow pricing unchanged by the file split).

The golden quote values were captured from the legacy v2 single-side file
(content_hash sha256:38bbee44…) immediately before the restructure — they pin
"borrow quotes are byte-identical across the format change", not the
calibration itself. A REAL recalibration is expected to change them (update
the goldens alongside the table in the same reviewed change).
"""

import json
from pathlib import Path

import pytest

from models.calibrate_aave import _hash_table
from models.risk_premium import (
    B_LABELS,
    compute_risk_premiums,
    load_premium_table,
)

TABLE_PATH = Path(__file__).resolve().parents[1] / "models" / "premium_table_aave_mainnet_usdc.json"

# Borrow quotes at u_incept=0.915, u_kink=0.92, r1=0.055, r2=0.35 → (up, lo).
# Read by the supply module too, which exercises the same state through the
# ADAPTER: one recalibration must re-baseline one literal, not two that can
# drift apart while both still pass. Re-baselined on every recalibration — these
# pin the engine, not the numbers.
BORROW_GOLDEN: dict[int, tuple[float, float]] = {
    30: (0.0174619462, 0.0050000000),
    90: (0.0223471706, 0.0050000000),
}


@pytest.fixture(scope="module")
def raw() -> dict:
    return json.loads(TABLE_PATH.read_text())


def test_shipped_table_is_pool_level(raw):
    """One artifact per pool: the side-agnostic path-delta block plus a regime
    wedge keyed by side, under one hash so the two sides can never be priced off
    skewed calibration versions."""
    from models.risk_premium import AAVE_SCHEMA
    assert raw["schema"] == AAVE_SCHEMA
    assert raw["pool"] == "aave-mainnet-usdc"
    assert "util_deltas" in raw and "regime" in raw
    assert "buckets" not in raw          # legacy key must be gone
    assert "mu" not in raw and "version" not in raw   # pre-v1-schema keys
    assert "borrow" in raw["regime"]


def test_mu_cells_carry_no_regime_fields(raw):
    for block in raw["util_deltas"].values():
        for cell in block.values():
            assert "regime_up" not in cell and "regime_down" not in cell


def test_content_hash_matches_recompute(raw):
    # Guards both hand-edits to the shipped file and writer/loader hash drift.
    assert raw["content_hash"] == _hash_table(raw)


@pytest.mark.parametrize("side", ["borrow", "supply"])
def test_load_merges_side_regime_into_cells(raw, side):
    """μ fields pass through untouched; the regime wedge arrives under the
    load-time tenor prior — a running max across tenors, so the loaded value is
    the max of the raw cell and every shorter tenor's. See
    `_monotone_regime_in_tenor`: the wedge cannot fall as tenor lengthens, and
    the fitted numbers do (60d > 90d in `[+20,+50)`)."""
    table = load_premium_table(TABLE_PATH, side=side)
    tenors = sorted(int(t) for t in raw["util_deltas"])
    for label in B_LABELS:
        run_pos = run_neg = 0.0
        for t in tenors:
            cell = table["buckets"][t][label]
            r = raw["regime"][side][str(t)][label]
            run_pos = max(run_pos, r["regime_up"])
            run_neg = max(run_neg, r["regime_down"])
            assert cell["regime_up"] == run_pos
            assert cell["regime_down"] == run_neg
            for k, v in raw["util_deltas"][str(t)][label].items():
                if k in cell:            # normaliser keeps the lookup fields
                    assert cell[k] == v, f"μ field {k} must pass through untouched"


def test_regime_wedge_is_monotone_in_tenor_after_load(raw):
    """The prior's whole job. Pinned on the SHIPPED table, where the raw fit is
    NOT monotone — 1d/30d/60d/90d run 0.000 / 1.825% / 3.492% / 2.817% in
    `[+20,+50)`, which would price a 90-day swap below a 60-day one."""
    fitted = [raw["regime"]["borrow"][t]["[+20,+50)"]["regime_up"] for t in ("1", "30", "60", "90")]
    assert fitted != sorted(fitted), "shipped table should still show the inversion"

    table = load_premium_table(TABLE_PATH, side="borrow")
    for label in B_LABELS:
        for key in ("regime_up", "regime_down"):
            got = [table["buckets"][t][label][key] for t in sorted(table["buckets"])]
            assert got == sorted(got), f"{label}/{key} must be non-decreasing in tenor"


def test_tenor_prior_only_ever_raises_the_wedge(raw):
    """A running max cannot lower a charge — the prior is one-directional, so it
    can only widen a quote, never narrow one."""
    table = load_premium_table(TABLE_PATH, side="borrow")
    for t in sorted(table["buckets"]):
        for label in B_LABELS:
            cell = table["buckets"][t][label]
            r = raw["regime"]["borrow"][str(t)][label]
            assert cell["regime_up"] >= r["regime_up"]
            assert cell["regime_down"] >= r["regime_down"]


def test_unknown_side_raises(raw):
    with pytest.raises(ValueError, match="no regime block for side='staking'"):
        load_premium_table(TABLE_PATH, side="staking")


def test_supply_side_loads_with_own_regime(raw):
    """Both shipped sides load; they share μ cells and differ only in regime."""
    borrow = load_premium_table(TABLE_PATH, side="borrow")
    supply = load_premium_table(TABLE_PATH, side="supply")
    n_diff = 0
    for tenor, block in borrow["buckets"].items():
        for label, b_cell in block.items():
            s_cell = supply["buckets"][tenor][label]
            for k in ("n", "state_norm_mean", "d_util_below_lo", "d_util_below_hi",
                      "d_util_above_lo", "d_util_above_hi"):
                assert b_cell[k] == s_cell[k]
            if (b_cell["regime_up"], b_cell["regime_down"]) != (
                    s_cell["regime_up"], s_cell["regime_down"]):
                n_diff += 1
    # The supply wedge is a different rate-space quantity — the populated
    # cells (24 at transplant time) must not be a copy of borrow's.
    assert n_diff > 0


def test_missing_regime_tenor_fails_closed(tmp_path, raw):
    """A μ tenor without a matching regime block must refuse to load — not
    silently price with a zero regime add-on (fail-open regression guard)."""
    broken = json.loads(json.dumps(raw))
    del broken["regime"]["borrow"]["30"]
    p = tmp_path / "broken.json"
    p.write_text(json.dumps(broken))
    with pytest.raises(ValueError, match="missing tenor 30"):
        load_premium_table(p, side="borrow")


def test_missing_regime_cell_fails_closed(tmp_path, raw):
    broken = json.loads(json.dumps(raw))
    del broken["regime"]["borrow"]["30"]["[-5,0)"]
    p = tmp_path / "broken.json"
    p.write_text(json.dumps(broken))
    with pytest.raises(ValueError, match="missing cell"):
        load_premium_table(p, side="borrow")


def test_legacy_schema_rejected(tmp_path, raw):
    legacy = {"version": 2, "n_min": 30, "buckets": {}}
    p = tmp_path / "legacy.json"
    p.write_text(json.dumps(legacy))
    with pytest.raises(ValueError, match="not a kairos.premium_table.aave.v2"):
        load_premium_table(p)


def test_v1_table_without_level_is_rejected(tmp_path, raw):
    """A v1 table carried p05/p95 cells and no `level`; the v2 loader must not
    read it, even with the schema string forged, because the cells would be
    priced as if cut at the stamped level."""
    v1 = json.loads(json.dumps(raw))
    v1["schema"] = "kairos.premium_table.aave.v1"
    p = tmp_path / "v1.json"
    p.write_text(json.dumps(v1))
    with pytest.raises(ValueError, match="not a kairos.premium_table.aave.v2"):
        load_premium_table(p)
    forged = json.loads(json.dumps(raw))
    del forged["level"]
    p.write_text(json.dumps(forged))
    with pytest.raises(ValueError, match="`level` must be a number"):
        load_premium_table(p)


@pytest.mark.parametrize("bad", [0.5, 1.0, 0.05, "0.9", True, None, float("nan")])
def test_bad_level_is_rejected(tmp_path, raw, bad):
    t = json.loads(json.dumps(raw))
    t["level"] = bad
    p = tmp_path / "bad.json"
    p.write_text(json.dumps(t))
    with pytest.raises(ValueError, match="`level` must be a number"):
        load_premium_table(p)


def test_shipped_table_is_cut_at_the_decided_level(raw):
    """Both Aave tables: the 60% two-sided interval, hi = q(0.80), lo = q(0.20),
    decided 2026-11-03 from the replay of both markets at 0.85 / 0.80 / 0.75
    (24h center, 20bp floor): the step costs about two points of coverage per
    side on USDC (60d buy_fixed 0.93 → 0.91, buy_floating 0.85 → 0.83) and
    takes the thin 0.85 tail off USDT buy_fixed at 60d and 90d (90d at the
    kink 199bp → 76bp for coverage 1.00 → 0.95). 0.75 was rejected: near-kink
    90d buy_fixed coverage falls to 0.70 for 10bp more. The calibrator's
    default stays 0.90 — the stamped level is what the engine prices at, so
    pin it per table."""
    from models.risk_premium import DEFAULT_LEVEL
    assert DEFAULT_LEVEL == 0.90
    assert raw["level"] == 0.80
    assert load_premium_table(TABLE_PATH)["level"] == 0.80
    usdt = json.loads((TABLE_PATH.with_name("premium_table_aave_mainnet_usdt.json")).read_text())
    assert usdt["level"] == 0.80


def test_level_is_part_of_the_content_hash(raw):
    """Two tables with identical cells but different stamped levels mean
    different things and must not share a hash."""
    other = json.loads(json.dumps(raw))
    other["level"] = 0.95
    assert _hash_table(other) != raw["content_hash"]


def test_calibration_cuts_cells_at_the_requested_level():
    """`_bucket_quantiles(level)` puts q(level) in `hi` and q(1-level) in `lo`;
    a lower level gives a narrower cell on both sides."""
    import numpy as np
    import pandas as pd
    from models.calibrate_aave import _bucket_quantiles
    rng = np.random.default_rng(0)
    n = 2000
    deltas = pd.DataFrame({
        "t0": np.arange(n) * 3600 * 24 * 40,      # one window per 40 days: no clustering
        "x_norm": np.full(n, -0.02),              # all in the [-5,0) bucket
        "delta_below": rng.normal(0.0, 0.01, n),
        "delta_above": rng.normal(0.0, 0.001, n),
    })
    c90 = _bucket_quantiles(deltas, 30, level=0.90)["[-5,0)"]
    c95 = _bucket_quantiles(deltas, 30, level=0.95)["[-5,0)"]
    assert c90["d_util_below_hi"] == pytest.approx(np.quantile(deltas["delta_below"], 0.90), abs=2e-4)
    assert c90["d_util_below_lo"] == pytest.approx(np.quantile(deltas["delta_below"], 0.10), abs=2e-4)
    assert 0 < c90["d_util_below_hi"] < c95["d_util_below_hi"]
    assert c95["d_util_below_lo"] < c90["d_util_below_lo"] < 0


@pytest.mark.parametrize("bad", [0.5, 1.0, 0.1])
def test_calibration_refuses_a_level_outside_half_one(bad):
    from models.calibrate_aave import calibrate
    with pytest.raises(ValueError, match="level must be in"):
        calibrate(None, None, None, panel_path="unused", level=bad)


def test_cli_summary_renders_v3_table(raw, capsys):
    """The calibration CLI's post-write summary must handle the v3 schema
    (regression: it iterated the removed 'buckets' key and crashed)."""
    from models.calibrate_aave import print_table_summary
    print_table_summary(raw)
    out = capsys.readouterr().out
    assert "coverage (n per bucket)" in out
    assert "borrow" in out and "supply" in out


def test_borrow_quotes_unchanged_by_restructure():
    """Pins borrow quotes through the pool-level premium table restructure.

    The restructure itself is behaviour-neutral — that was verified against the
    pre-restructure table at the parent commit. The `up` values then moved by the
    below-kink offer re-anchor (u = 0.915 is 0.5pp under U*, so the guard binds
    by ~1bp at 30d and ~19bp at 90d).

    These read the LIVE table, so they re-baseline whenever it is recalibrated —
    they pin the engine, not the numbers. RE-BASELINED (session 8) for the
    recalibration onto the datakit panel through 2026-08-12 (was 2026-06-12):
    `up` −8bp/30d and −3bp/90d as two governance-free months lowered the regime
    mean, `lo` +1.4bp/+2.6bp from the same two months of new path history.
    RE-BASELINED again when the table level moved from 0.95 to 0.90 (the 80%
    interval) and the panel through 2026-08-26 came in: `up` −75bp/−67bp,
    `lo` −27bp/−50bp at 30d/90d. RE-BASELINED for the reachable-range bound
    (`_reachable`): `up` −4.7bp/−3.7bp (the kink anchor loses its impossible
    below-channel upside), `lo` −29bp/−27bp (the state loses its impossible
    above-channel downside, large at this module's r2 = 0.35; 30d lands on the
    floor); the table did not change. RE-BASELINED for the recalibration on the
    datakit panel through 2026-10-26 (was 2026-08-26; 39 regimes, was 34): `up`
    +24bp/30d and +24bp/90d as two months pressed against the kink with hourly
    peaks at 100% widened the above-channel tails this state re-anchors to, `lo`
    unchanged on the floor at 30d and −6bp at 90d. The engine did not change.
    RE-BASELINED when the USDC table level moved from 0.90 to 0.85 (the 70%
    interval, decided 2026-10-26 from the realized-move tails study): `up`
    −43bp/−39bp at 30d/90d, `lo` 90d −9bp onto the floor. Same panel, same
    engine; the cells are narrower on both sides by construction.
    RE-BASELINED when both Aave tables moved from 0.85 to 0.80 (the 60%
    interval, decided 2026-11-03 from the three-level replay): `up` −44bp/−17bp
    at 30d/90d, `lo` already on the floor at both. Same panel, same engine.
    """
    table = load_premium_table(TABLE_PATH, side="borrow")
    quotes = compute_risk_premiums(
        u_incept=0.915, u_kink=0.92, r1=0.055, r2=0.35,
        premium_table=table, tenors_days=[30, 90],
    )
    for q in quotes:
        up, lo = BORROW_GOLDEN[q["tenor_days"]]
        assert q["up_premium_apy"] == pytest.approx(up, abs=1e-10)
        assert q["lo_premium_apy"] == pytest.approx(lo, abs=1e-10)
