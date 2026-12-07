"""The calibration harness must measure the model that actually ships.

The one property worth more than all the others here: the signals the sweep tunes
against have to be the signals the runtime prices on. The calibrator rebuilds them
from an hourly panel by interpolation, the runtime reads them from pinned archive
blocks — different substrates, and if they drift apart the sweep tunes a model
nobody deployed, silently and with no failing test anywhere.
"""

from __future__ import annotations

import math

import numpy as np
import pytest

from data.aave_live import SECONDS_IN_YEAR
from data.index_history import (
    AAVE_MAINNET_USDC_NIGHTLY as NIGHTLY,
    _grid_offsets_hours,
    rate_signals_from_history,
    routine_cut_times,
    routine_sample_times,
)
from models.calibrate_signal import (
    K_MOM_GRID,
    K_REV_GRID,
    LEVERAGE,
    _hash,
    build_artifact,
    build_signals,
    honest_cost,
    quote,
    roc,
    realized_forward_rate,
    routine_record,
    sweep,
)
from models.signal_premium import DEFAULT_PARAMS, SignalParams, compute_signal_premium
import models.signal_premium as sp

HOUR = 3600
RAY = 10**27
T0 = 1_700_000_000
IRM = dict(u_kink=0.90, r0=0.0, r1=0.04, r2=0.10)
POOL = dict(pool="aave-mainnet-usdc", source="research/data/aave/mainnet/usdc/raw")


def _integrate(rate_at_hours_ago, h_from: float, h_to: float, steps: int = 4) -> float:
    """Growth of ln(index) over [h_to, h_from] hours ago, the path sampled on a
    quarter-hour grid so a sub-hour excursion is represented."""
    edges = np.linspace(h_to, h_from, steps + 1)
    return sum(rate_at_hours_ago((a + b) / 2.0) * (b - a) * HOUR / SECONDS_IN_YEAR
               for a, b in zip(edges, edges[1:]))


def _panel(rate_at_hours_ago, span_h=400):
    """Hourly panel from a rate path, integrated backwards from the newest row.

    `rate_at_hours_ago(h)` is the instantaneous CC rate `h` hours before the end.
    """
    hours = np.arange(span_h, -1, -1)                 # oldest -> newest
    ln = np.zeros(len(hours))
    # Walk from the newest row backwards: index i is OLDER than i+1, so it is the
    # newer value MINUS the growth between them. Adding instead makes the index
    # fall with time and every reconstructed rate come out negative.
    for i in range(len(hours) - 2, -1, -1):
        ln[i] = ln[i + 1] - _integrate(rate_at_hours_ago, hours[i], hours[i + 1])
    t = T0 - hours * HOUR
    return {
        "t": t, "L": ln - ln[-1],
        "u_kink": np.full(len(t), IRM["u_kink"]),
        "r0": np.full(len(t), IRM["r0"]),
        "r1": np.full(len(t), IRM["r1"]),
        "r2": np.full(len(t), IRM["r2"]),
    }


def _runtime_samples(rate_at_hours_ago, routine=NIGHTLY):
    """The same path, sampled the way `data.index_history` samples it: the grid,
    then (with a routine) the two routine-cut points and the calm spot's start
    placed by T0's clock."""
    offsets = list(_grid_offsets_hours())
    if routine is not None:
        offsets += [(T0 - t) / HOUR for t in routine_sample_times(T0, routine)]
    fine = sorted({*offsets, *range(0, int(max(offsets)) + 2)})
    ln = {0: 0.0}
    for a, b in zip(fine, fine[1:]):
        ln[b] = ln[a] - _integrate(rate_at_hours_ago, b, a)
    return tuple(
        (21_000_000 - round(h * 300), int(RAY * math.exp(ln[h])),
         int(RAY * math.exp(ln[h])), int(T0 - h * HOUR))
        for h in offsets
    )


def _runtime(rate_at_hours_ago, routine=NIGHTLY):
    return rate_signals_from_history(_runtime_samples(rate_at_hours_ago, routine),
                                     anchor_ts=T0, routine=routine)


# ── the property that matters ─────────────────────────────────────────
# T0 is 22:13:20 UTC and the panel's rows sit at :13:20, so the routine cut
# (23:00 → 01:00) is 23.2h → 21.2h back and a spike at 23:19–23:49 the night
# before (h in [22.4, 22.9)) lies inside the one hourly row [23:13, 00:13] the
# cut holds whole — so the hourly smear stays inside the cut too.

def _nightly(h, calm=0.0432, spike=0.144, first_at=22.4, spike_h=0.5):
    return spike if any(s <= h < s + spike_h for s in (first_at + 24 * k for k in range(20))) else calm


@pytest.mark.parametrize("label,path", [
    ("flat", lambda h: 0.0396),
    ("flat high", lambda h: 0.067),
    ("linear ramp", lambda h: 0.06 - (0.04 / 400) * h),
    ("recent spike", lambda h: 0.14 if h <= 2 else 0.04),
    ("step 24h ago", lambda h: 0.03 if h > 24 else 0.08),
    ("nightly routine", _nightly),
])
def test_the_calibrator_rebuilds_the_runtime_signals(label, path):
    """Same four rates, within a basis point, from both constructions."""
    cal = build_signals(_panel(path), NIGHTLY)
    run = _runtime(path)

    for name, got, want in (
        ("spot2h", cal["spot2h"][-1], run.spot_cc),
        ("base", cal["base"][-1], run.base_cc),
        ("mean72h", cal["mean72h"][-1], run.mean_cc),
        ("quiet", cal["quiet"][-1], run.quiet_cc),
        ("calm", cal["calm"][-1], run.calm_cc),
        ("calm_spot", cal["calm_spot"][-1], run.calm_spot_cc),
        ("ref", cal["ref"][-1], max(run.quiet_cc, run.calm_cc)),
    ):
        assert got == pytest.approx(want, abs=1e-4), (
            f"{label}: {name} calibrator {got:.6f} vs runtime {want:.6f} — the "
            "sweep would tune a model that is not the one deployed"
        )


def test_the_calibrator_sees_the_routine_the_way_the_runtime_does():
    """The panel is hourly, so a 30-minute spike is smeared across its hour, but
    the strike still holds one spike, the calm level none — on both substrates."""
    cal = build_signals(_panel(_nightly), NIGHTLY)
    run = _runtime(_nightly)
    for sig_base, sig_calm in ((cal["base"][-1], cal["calm"][-1]), (run.base_cc, run.calm_cc)):
        assert sig_calm == pytest.approx(0.0432, abs=1e-6)
        assert sig_base - sig_calm == pytest.approx((0.144 - 0.0432) * 0.5 / 24, rel=1e-2)


@pytest.mark.parametrize("label,path", [
    ("flat", lambda h: 0.0396),
    ("step 24h ago", lambda h: 0.03 if h > 24 else 0.08),
    ("nightly spike, no routine", _nightly),
])
def test_the_calibrator_rebuilds_the_runtime_signals_for_a_market_with_no_routine(label, path):
    """Aave mainnet USDT: the same path through both constructions with no
    routine. The calm level is the base window on both, spike and all."""
    cal = build_signals(_panel(path), None)
    run = _runtime(path, routine=None)
    assert cal["routine"] is None
    for name, got, want in (
        ("base", cal["base"][-1], run.base_cc),
        ("calm", cal["calm"][-1], run.calm_cc),
        ("ref", cal["ref"][-1], max(run.quiet_cc, run.calm_cc)),
    ):
        assert got == pytest.approx(want, abs=1e-4), f"{label}: {name}"
    assert run.calm_cc == run.base_cc
    assert np.array_equal(cal["calm"], cal["base"])


def test_the_same_panel_prices_differently_under_each_markets_routine():
    """One spike a night at 23:19: the USDC calm level drops it and the guards
    allow it inside the window; with no routine it stays in the calm level
    and is charged. This is the whole per-market difference, on one path."""
    usdc = build_signals(_panel(_nightly, span_h=600), NIGHTLY)
    plain = build_signals(_panel(_nightly, span_h=600), None)
    assert np.allclose(usdc["base"], plain["base"])
    # (`_nightly` spikes on the last 20 nights only; older rows see a flat path.)
    recent = plain["t"] > plain["t"][-1] - 19 * 24 * HOUR
    assert (plain["calm"] >= usdc["calm"] - 1e-12).all()
    assert (plain["calm"][recent] > usdc["calm"][recent] + 1e-4).all()
    p = SignalParams()
    up_u, lo_u = quote(usdc, p)
    up_p, lo_p = quote(plain, p)
    assert (lo_p >= lo_u - 1e-12).all() and (lo_p > lo_u + 1e-6).any()


def test_a_subset_keeps_the_routine_with_the_rows():
    from models.calibrate_signal import _subset

    sig = build_signals(_panel(_nightly), NIGHTLY)
    part = _subset(sig, sig["t"] > sig["t"][len(sig["t"]) // 2])
    assert part["routine"] is NIGHTLY and len(part["t"]) < len(sig["t"])


def test_the_calibrator_cuts_at_each_rows_own_clock_on_both_sides_of_midnight():
    """Rows inside the routine's hour split the cut across both ends of their
    window (`routine_cut_times`); the vectorised build must agree with the
    scalar one there too, not just at the panel's last row."""
    from models.calibrate_signal import routine_cut_times_vec

    sig = build_signals(_panel(_nightly, span_h=600), NIGHTLY)
    t = sig["t"]
    starts, ends = routine_cut_times_vec(t, NIGHTLY)
    for i in range(0, len(t), 7):
        assert (int(starts[i]), int(ends[i])) == routine_cut_times(int(t[i]), NIGHTLY)
    inside = starts > ends
    assert inside.any() and (~inside).any()
    # On the hourly panel the spike is smeared over its hour and the cut is two
    # hours wide, so every row prices a calm level at the flat rate.
    assert np.allclose(sig["calm"], 0.0432, atol=2e-4)


def test_the_calibrator_quote_matches_the_shipped_engine():
    """Same inputs through the vectorised sweep path and the real function."""
    sig = build_signals(_panel(lambda h: 0.05 - 0.00005 * h), NIGHTLY)
    p = SignalParams()
    up, lo = quote(sig, p)
    ref = compute_signal_premium(
        base_cc=sig["base"][-1], mean72h_cc=sig["mean72h"][-1],
        spot2h_cc=sig["spot2h"][-1], r0=IRM["r0"], r1=IRM["r1"], r2=IRM["r2"],
        params=p, quiet_cc=sig["quiet"][-1], calm_cc=sig["calm"][-1], calm_spot_cc=sig["calm_spot"][-1], at_ts=sig["t"][-1],
        routine=NIGHTLY,
    )
    # The sweep skips the CC->APY composition (sub-bp at 1 day, and identical on
    # both sides of every comparison it makes), so compare in CC — against the
    # FLOORED value, which is what `quote` returns and what would be posted.
    assert up[-1] == pytest.approx(max(ref["up_cc"], p.floor_min), abs=1e-9)
    assert lo[-1] == pytest.approx(max(ref["lo_cc"], p.floor_min), abs=1e-9)


def test_the_sweep_and_the_engine_agree_across_a_whole_path():
    """Not just the last row: every row of a varying path, so a divergence that
    only appears in some regime cannot hide."""
    sig = build_signals(_panel(lambda h: 0.04 + 0.03 * math.sin(h / 40.0) + (0.10 if h % 24 < 0.5 else 0.0)), NIGHTLY)
    p = SignalParams()
    up, lo = quote(sig, p)
    for i in range(0, len(sig["t"]), 17):
        ref = compute_signal_premium(
            base_cc=sig["base"][i], mean72h_cc=sig["mean72h"][i],
            spot2h_cc=sig["spot2h"][i], r0=IRM["r0"], r1=IRM["r1"], r2=IRM["r2"],
            params=p, quiet_cc=sig["quiet"][i], calm_cc=sig["calm"][i], calm_spot_cc=sig["calm_spot"][i], at_ts=sig["t"][i],
            routine=NIGHTLY,
        )
        assert up[i] == pytest.approx(max(ref["up_cc"], p.floor_min), abs=1e-9)
        assert lo[i] == pytest.approx(max(ref["lo_cc"], p.floor_min), abs=1e-9)


def test_the_sweep_applies_the_routine_window_at_each_rows_own_clock():
    """A spike in the window is shaved in the sweep exactly as the engine
    shaves it; the same spike twelve hours later is not. Both agree with
    `compute_signal_premium` row by row, so the sweep scores the prices the
    lambda posts (review finding on the first cut)."""
    from models.calibrate_signal import routine_guard_spot
    from models.signal_premium import in_routine_window

    sig = build_signals(_panel(lambda h: 0.04 + (0.10 if h % 24 < 0.5 else 0.0), span_h=400), NIGHTLY)
    guard = routine_guard_spot(sig)
    inside = np.array([in_routine_window(t, NIGHTLY) for t in sig["t"]])
    assert inside.any() and (~inside).any()
    assert np.all(guard[~inside] == sig["spot2h"][~inside])
    assert np.all(guard[inside] <= sig["spot2h"][inside])
    assert (guard[inside] < sig["spot2h"][inside]).any()
    p = SignalParams()
    up, lo = quote(sig, p)
    for i in np.flatnonzero(inside)[::5]:
        ref = compute_signal_premium(
            base_cc=sig["base"][i], mean72h_cc=sig["mean72h"][i],
            spot2h_cc=sig["spot2h"][i], r0=IRM["r0"], r1=IRM["r1"], r2=IRM["r2"],
            params=p, quiet_cc=sig["quiet"][i], calm_cc=sig["calm"][i], calm_spot_cc=sig["calm_spot"][i], at_ts=sig["t"][i],
            routine=NIGHTLY,
        )
        assert ref["routine_active"]
        assert guard[i] == pytest.approx(ref["guard_spot_cc"], abs=1e-12)
        assert up[i] == pytest.approx(max(ref["up_cc"], p.floor_min), abs=1e-9)
        assert lo[i] == pytest.approx(max(ref["lo_cc"], p.floor_min), abs=1e-9)


def test_the_sweep_has_no_window_on_a_market_with_no_routine():
    """The same spiking path built for a market with no routine: the guards
    see the raw spot on every row, and the engine agrees row by row with the
    clock supplied and no routine."""
    from models.calibrate_signal import routine_guard_spot

    sig = build_signals(_panel(lambda h: 0.04 + (0.10 if h % 24 < 0.5 else 0.0), span_h=400), None)
    assert np.array_equal(routine_guard_spot(sig), sig["spot2h"])
    p = SignalParams()
    up, lo = quote(sig, p)
    for i in range(0, len(sig["t"]), 13):
        ref = compute_signal_premium(
            base_cc=sig["base"][i], mean72h_cc=sig["mean72h"][i],
            spot2h_cc=sig["spot2h"][i], r0=IRM["r0"], r1=IRM["r1"], r2=IRM["r2"],
            params=p, quiet_cc=sig["quiet"][i], calm_cc=sig["calm"][i], calm_spot_cc=sig["calm_spot"][i], at_ts=sig["t"][i],
        )
        assert not ref["routine_active"]
        assert up[i] == pytest.approx(max(ref["up_cc"], p.floor_min), abs=1e-9)
        assert lo[i] == pytest.approx(max(ref["lo_cc"], p.floor_min), abs=1e-9)


def test_the_sweep_is_one_row_per_kappa_pair():
    grid = sweep(build_signals(_panel(_nightly, span_h=600), NIGHTLY), (0.1,), (0.0, 0.45), 0.0002, 0.0001)
    assert len(grid) == 2 and set(grid.k_mom) == {0.0, 0.45}
    assert "quiet_hours" not in grid.columns


# ── the panel guard that already caught a real bug ────────────────────

def test_a_compressed_time_axis_raises():
    """pandas>=3 parses the panel at MICROSECOND resolution, and dividing by 1e9
    silently produced a 1000x-compressed axis on which every window has zero
    length. It looked like clean data and returned NaNs. Guarded, not fixed by
    convention."""
    from models.calibrate_signal import load_panel
    import pandas as pd, tempfile, pathlib

    with tempfile.TemporaryDirectory() as d:
        vbi = pathlib.Path(d) / "vbi.csv"
        # rows one SECOND apart — far denser than hourly
        ts = pd.to_datetime(T0 + np.arange(50), unit="s", utc=True)
        pd.DataFrame({"block_number": np.arange(50), "timestamp": ts,
                      "variableBorrowIndex": float(RAY) + np.arange(50, dtype=float)}).to_csv(vbi, index=False)
        irm = pathlib.Path(d) / "irm.csv"
        pd.DataFrame({"regime_idx": [0], "start_block": [0], "end_block": [1],
                      "start_timestamp": [pd.to_datetime(T0 - 10**6, unit="s", utc=True)],
                      "u_kink": [0.9], "base_rate": [0.0], "slope1": [0.04],
                      "slope2": [0.10]}).to_csv(irm, index=False)
        with pytest.raises(ValueError, match="spacing"):
            load_panel(vbi, irm)


# ── the honest-cost measure ───────────────────────────────────────────

def test_the_full_collateral_marker_is_the_drag_law_threshold():
    """Kept as a diagnostic under a name that claims only what it measures: the
    premium has reached base/(M-1), where the fee alone consumes the buyer's
    whole collateral over the term. That is NOT the same as a bad trade — see
    the expectancy test below — which is why it no longer drives selection."""
    sig = build_signals(_panel(lambda h: 0.0396), NIGHTLY)
    realized = realized_forward_rate(sig)
    thr = sig["base"][-1] / (LEVERAGE - 1.0)

    under = np.full(len(sig["t"]), thr * 0.99)
    over = np.full(len(sig["t"]), thr * 1.01)
    assert honest_cost(sig, under, under, realized)["full_collateral_up"] == 0.0
    assert honest_cost(sig, over, under, realized)["full_collateral_up"] == 1.0
    assert honest_cost(sig, under, over, realized)["full_collateral_lo"] == 1.0


def test_crossing_the_threshold_is_not_the_same_as_a_losing_trade():
    """The finding that retired the old cost metric.

    On a path where the rate rises hard, the OFFER is both expensive (past the
    full-collateral threshold) and profitable, because it is the side the move
    actually rewards. A metric that scored the crossing as a cost to honest users
    would penalise kappa for pricing a winner correctly.
    """
    # A sharp jump off a low base — the shape that produced the finding. A steady
    # ramp cannot: the threshold is base/(M-1), so a rising base lifts the hurdle
    # as fast as it lifts the payoff, and nobody ever clears it.
    sig = build_signals(_panel(lambda h: 0.03 if h > 24 else 0.20), NIGHTLY)
    realized = realized_forward_rate(sig)
    ok = np.isfinite(realized)
    thr = sig["base"] / (LEVERAGE - 1.0)
    prem = thr * 1.05                       # past the threshold everywhere

    h = honest_cost(sig, prem, prem, realized)

    # The OLD metric: both sides identical, at exactly the same premium.
    assert h["full_collateral_up"] == h["full_collateral_lo"] == 1.0

    # The NEW one separates them, which is the whole reason for the change.
    assert h["mean_roc_up"] > h["mean_roc_lo"]

    # And a crossing genuinely can be the winning side: the rows whose forward
    # window contains the jump pay the offer handsomely despite the price.
    r = roc(prem[ok], sig["base"][ok], realized[ok], "up")
    # "Big" now means at the pool-backing cap, which is under +100% by
    # construction — a buyer cannot take more than the pool locked.
    assert r.max() > 0.5, "an expensive offer must still be able to win big"
    assert r.max() < 1.0
    assert (r > 0).any() and (r < -0.9).any(), (
        "the same premium must produce both outcomes — that is why counting "
        "crossings could not select kappa"
    )


def test_beyond_reach_asks_the_usability_question_symmetrically():
    """How often the premium demands a favourable move larger than 95% of days
    deliver — punitive on either side, whatever the expectancy."""
    sig = build_signals(_panel(lambda h: 0.04 + 0.004 * math.sin(h / 30.0)), NIGHTLY)
    realized = realized_forward_rate(sig)
    tiny = np.full(len(sig["t"]), 1e-6)
    huge = np.full(len(sig["t"]), 1.0)
    assert honest_cost(sig, tiny, tiny, realized)["beyond_reach_either"] == 0.0
    assert honest_cost(sig, huge, huge, realized)["beyond_reach_either"] == 1.0


def test_the_forward_rate_is_nan_past_the_end_of_the_panel():
    """A swap opened in the last day of the panel has no settlement to measure;
    counting it as a zero move would flatter every strategy."""
    sig = build_signals(_panel(lambda h: 0.04), NIGHTLY)
    fwd = realized_forward_rate(sig)
    assert np.isnan(fwd[-1])
    assert np.isfinite(fwd[0])


def test_a_buyer_cannot_win_more_than_the_pool_backed():
    """The pool locks `notional * base * T / (M*YEAR)` against a swap and cannot
    pay more. As a fraction of the buyer's slightly larger collateral that is
    `base/(base+premium)` — about 98% at a 4% base and a 10bp premium, and NEVER
    a multiple of it.

    Leverage scales the buyer's stake and the pool's backing identically, so it
    cancels out of the cap. Carrying an M there once made the tail 8x too
    generous, which inflated every measured attack.
    """
    base = np.full(200, 0.0396)
    prem = np.full(200, 0.0010)
    enormous = base + np.linspace(0.5, 5.0, 200)        # absurd favourable moves
    r = roc(prem, base, enormous, "up")
    assert r.max() == pytest.approx(0.0396 / 0.0406, abs=1e-9)
    assert r.max() < 1.0, "a buyer cannot take more than the pool put up"


def test_a_buyer_cannot_lose_more_than_they_posted():
    base = np.full(50, 0.0396)
    prem = np.full(50, 0.0010)
    collapse = base - np.linspace(0.5, 5.0, 50)
    assert roc(prem, base, collapse, "up").min() == -1.0


# ── the committed artifact's provenance ───────────────────────────────

def _committed():
    import json
    from pathlib import Path

    return json.loads(Path(sp._PARAMS_PATH).read_text())


def test_the_artifact_hash_recomputes():
    """The hash is only a provenance record if it can be checked. A hand edit to
    `params` or `panel` that forgot the hash fails here; edits to `selection` or
    `diagnostics` do not, by design (see `_hash`)."""
    art = _committed()
    assert _hash(art) == art["content_hash"]


def test_the_artifact_records_how_its_parameters_were_chosen():
    """An artifact that does not say how its parameters were arrived at reads as
    the output of a procedure that never produced it, and cannot be regenerated.
    `selection.cli` is everything the calibrator needs to reproduce the file."""
    art = _committed()
    sel = art["selection"]
    assert sel["method"] in ("pinned", "sweep")
    cli = sel["cli"]
    assert {"anchor", "floor_min", "k_rev", "k_mom", "regimes", "min_honest_roc",
            "max_attack_roc", "max_one_tick_move"} <= set(cli)
    # What was typed (or chosen) IS the shipped parameter set.
    assert {k: cli[k] for k in art["params"]} == art["params"]


def test_the_artifact_was_calibrated_through_the_at_kink_regime():
    """The regime that broke the first calibration: from May 2026 Aave USDC sat
    pinned at its kink, and the fade-cheap timer went from −1% to +30% ROC on a
    panel that ended before it. The shipped artifact must run well into that
    span, score it as its own regime, and hold every constraint there."""
    art = _committed()
    assert art["panel"]["to"] >= "2026-08-01", art["panel"]["to"]
    regimes = art["selection"]["cli"]["regimes"]
    assert regimes and min(regimes) <= "2026-05-08", regimes
    spans = art["diagnostics"]["regimes"]
    assert len(spans) == len(regimes) + 1
    cli = art["selection"]["cli"]
    for label, d in spans.items():
        assert d["attacks"]["worst_mean_roc"] <= cli["max_attack_roc"], label
        assert d["honest"]["honest_mean_roc"] >= cli["min_honest_roc"], label


def test_the_artifact_records_the_panel_bytes_it_was_fitted_on():
    """Which data the parameters came from, kept OUTSIDE the content hash as
    `calibrate_aave` does: the hash answers "same numbers?", the file hashes and
    the research pipeline's manifests answer "same data?". A refetch that moves
    no number keeps the hash, and two artifacts that disagree can be traced to
    the data or to the code."""
    art = _committed()
    assert set(art["panel"]["sha256"]) == {"vbi", "irm"}
    assert all(v and v.startswith("sha256:") for v in art["panel"]["sha256"].values())
    assert set(art["panel"]["manifests"]) == {"vbi", "irm"}
    for k, m in art["panel"]["manifests"].items():
        assert art["panel"]["sha256"][k] == "sha256:" + m["sha256"]
        assert m["rows"] > 0
    import json
    stripped = json.loads(json.dumps(art))
    stripped["panel"]["sha256"] = {"vbi": None, "irm": None}
    stripped["panel"]["manifests"] = {}
    assert _hash(stripped) == art["content_hash"]


def test_a_manifest_beside_the_panel_is_recorded(tmp_path):
    import json

    vbi = tmp_path / "indices_1h.csv"
    vbi.write_text("timestamp,variableBorrowIndex\n")
    (tmp_path / "indices_1h.manifest.json").write_text(
        json.dumps({"dataset": "indices_1h", "sha256": "abc", "rows": 1}))
    irm = tmp_path / "irm.csv"
    irm.write_text("x\n")
    sig = build_signals(_panel(lambda h: 0.04), NIGHTLY)
    art = build_artifact(SignalParams(), sig, {"vbi": str(vbi), "irm": str(irm)},
                         {}, {"method": "pinned"}, **POOL)
    assert art["panel"]["manifests"] == {"vbi": {"dataset": "indices_1h", "sha256": "abc", "rows": 1}}
    assert all(v.startswith("sha256:") for v in art["panel"]["sha256"].values())


# ── loading the research pipeline's parquet ───────────────────────────

def test_parquet_and_csv_panels_load_identically(tmp_path):
    """The research pipeline writes parquet with tz-aware timestamps and the RAY
    index as a decimal string; the CSV path predates it. Same panel either way."""
    pytest.importorskip("pyarrow")
    import pandas as pd
    from models.calibrate_signal import load_panel

    ts = pd.to_datetime(T0 + np.arange(48) * HOUR, unit="s", utc=True)
    idx = RAY * np.exp(np.arange(48) * 0.04 * HOUR / SECONDS_IN_YEAR)
    vbi = pd.DataFrame({"block_number": np.arange(48), "timestamp": ts,
                        "variableBorrowIndex": [f"{int(v)}" for v in idx],
                        "liquidityIndex": [f"{int(v)}" for v in idx]})
    irm = pd.DataFrame({"regime_idx": [0], "start_block": [0], "end_block": [1],
                        "start_timestamp": pd.to_datetime([T0 - 10**6], unit="s", utc=True),
                        "u_kink": [0.92], "base_rate": [0.0], "slope1": [0.04],
                        "slope2": [0.10], "strategy_address": ["0xabc"]})
    vbi.to_parquet(tmp_path / "indices_1h.parquet")
    irm.to_parquet(tmp_path / "irm_regimes.parquet")
    vbi.to_csv(tmp_path / "vbi.csv", index=False)
    irm.to_csv(tmp_path / "irm.csv", index=False)

    a = load_panel(tmp_path / "indices_1h.parquet", tmp_path / "irm_regimes.parquet")
    b = load_panel(tmp_path / "vbi.csv", tmp_path / "irm.csv")
    for k in a:
        np.testing.assert_allclose(a[k], b[k])
    assert a["t"][1] - a["t"][0] == HOUR
    assert a["u_kink"][0] == 0.92


# ── per-regime selection ──────────────────────────────────────────────

def test_regime_spans_cut_the_panel_at_the_given_dates():
    import pandas as pd
    from models.calibrate_signal import regime_spans

    day = lambda s: pd.Timestamp(s).value // 10**9
    t = np.arange(day("2026-05-01"), day("2026-05-20"), HOUR)
    spans = regime_spans(t, ["2026-05-08"])
    assert [s for s, _ in spans] == ["from_2026-05-01", "from_2026-05-08"]
    a, b = (m for _, m in spans)
    assert a.sum() + b.sum() == len(t) and not (a & b).any()
    assert t[b][0] == day("2026-05-08")
    with pytest.raises(ValueError, match="empty span"):
        regime_spans(t, ["2027-01-01"])


def _grid(rows):
    import pandas as pd

    return pd.DataFrame(rows)


def test_selection_requires_every_regime_not_the_pool():
    """A point that is unprofitable to attack on the pooled panel but profitable
    in one regime is exactly the failure that motivated per-regime scoring: the
    shipped (0.1, 0.8) scored −2% pooled and +30% in the at-kink span."""
    from models.calibrate_signal import choose

    g = _grid([
        dict(k_rev=0.1, k_mom=0.8, worst_attack_roc=-0.02, honest_mean_roc=-0.14,
             worst_attack_roc__from_a=-0.03, worst_attack_roc__from_b=+0.30,
             honest_mean_roc__from_a=-0.14, honest_mean_roc__from_b=-0.28,
             one_tick_move_apy=0.13),
        dict(k_rev=0.9, k_mom=0.1, worst_attack_roc=-0.05, honest_mean_roc=-0.19,
             worst_attack_roc__from_a=-0.02, worst_attack_roc__from_b=-0.09,
             honest_mean_roc__from_a=-0.19, honest_mean_roc__from_b=-0.29,
             one_tick_move_apy=0.15),
    ])
    best = choose(g, min_honest_roc=-0.30, max_attack_roc=-0.01, max_one_tick_move=0.20)
    assert (best.k_rev, best.k_mom) == (0.9, 0.1)


def test_selection_takes_the_cheapest_honest_point_once_every_attack_loses():
    """More defence is not the objective. Once every timing strategy is
    unprofitable everywhere, the remaining freedom goes to the directionless
    buyer — the frontier the first parameter set was hand-picked from."""
    from models.calibrate_signal import choose

    g = _grid([
        dict(k_rev=0.1, k_mom=0.4, worst_attack_roc=-0.02, honest_mean_roc=-0.15, one_tick_move_apy=0.08),
        dict(k_rev=0.9, k_mom=0.1, worst_attack_roc=-0.09, honest_mean_roc=-0.19, one_tick_move_apy=0.15),
    ])
    best = choose(g, -0.30, -0.01, 0.20)
    assert (best.k_rev, best.k_mom) == (0.1, 0.4)


def test_selection_refuses_a_one_tick_move_the_oracle_cap_would_split():
    """Pooled on the extended panel, the old rule ran to the (1.0, 1.0) corner:
    a 28.7pp one-tick move against a 20pp maxRateChangeWad, i.e. a guard that
    lands over two posts. The cap is a selection constraint, not a later test."""
    from models.calibrate_signal import choose

    corner = dict(k_rev=1.0, k_mom=1.0, worst_attack_roc=-0.37, honest_mean_roc=-0.26,
                  one_tick_move_apy=0.287)
    ok = dict(k_rev=0.9, k_mom=0.1, worst_attack_roc=-0.09, honest_mean_roc=-0.19,
              one_tick_move_apy=0.15)
    best = choose(_grid([corner, ok]), -0.30, -0.01, 0.20)
    assert (best.k_rev, best.k_mom) == (0.9, 0.1)
    with pytest.raises(ValueError, match="one-tick"):
        choose(_grid([corner]), -0.30, -0.01, 0.20)


def test_selection_raises_rather_than_returning_the_least_bad_point():
    from models.calibrate_signal import choose

    g = _grid([dict(k_rev=0.1, k_mom=0.8, worst_attack_roc=+0.30,
                    honest_mean_roc=-0.28, one_tick_move_apy=0.13)])
    with pytest.raises(ValueError, match=r"no \(k_rev, k_mom\)"):
        choose(g, -0.30, -0.01, 0.20)


def test_the_shipped_kappas_are_on_the_sweep_grid():
    """A pinned kappa the sweep never scored has no attacker/honest numbers beside
    it in the grid table. The shipped 0.8 sat above the grid's 0.5 ceiling when it
    was chosen; the grid was widened, and this keeps it that way."""
    def on(grid, v):
        return any(abs(g - v) < 1e-9 for g in grid)

    assert on(K_REV_GRID, DEFAULT_PARAMS.k_rev), DEFAULT_PARAMS.k_rev
    assert on(K_MOM_GRID, DEFAULT_PARAMS.k_mom), DEFAULT_PARAMS.k_mom


def test_the_artifact_was_calibrated_through_the_whale_routine():
    """The reference exists for a flow that started 2026-01-22 (a supplier
    pulling ~8% of the reserve for ~30 minutes nightly). The shipped artifact
    must score that span as its own regime — the calm reference is unsafe
    against any strike that does not hold the routine exactly once, and this
    is where that shows up. It also records the routine it was built with."""
    art = _committed()
    regimes = art["selection"]["cli"]["regimes"]
    assert "2026-01-22" in regimes, regimes
    assert art["selection"]["cli"]["routine"] == "aave-mainnet-usdc-nightly"
    assert art["selection"]["cli"]["pool"] == art["pool"] == "aave-mainnet-usdc"
    assert art["routine"] == routine_record(NIGHTLY) == {
        "cut_utc": [23 * 60, 60], "window_utc": [23 * 60, 180], "max_minutes": 60}
    assert "quiet_hours" not in art["params"]


def test_the_artifact_records_the_routine_as_numbers_not_a_name():
    """A named routine can be retuned; the record must still say what was
    cut. A market with none records null, and neither is in the hash."""
    sig = build_signals(_panel(lambda h: 0.04), NIGHTLY)
    plain = build_signals(_panel(lambda h: 0.04), None)
    p = SignalParams()
    paths = {"vbi": "/tmp/x/vbi.csv", "irm": "/tmp/x/irm.csv"}
    a = build_artifact(p, sig, paths, {}, {"method": "pinned"}, **POOL)
    b = build_artifact(p, plain, paths, {}, {"method": "pinned"}, **POOL)
    assert a["routine"] == {"cut_utc": [1380, 60], "window_utc": [1380, 180], "max_minutes": 60}
    assert b["routine"] is None
    assert a["content_hash"] == b["content_hash"]


def test_the_pool_is_named_by_the_caller_and_is_in_the_hash():
    sig = build_signals(_panel(lambda h: 0.04), None)
    p = SignalParams()
    paths = {"vbi": "/tmp/x/vbi.csv", "irm": "/tmp/x/irm.csv"}
    usdt = build_artifact(p, sig, paths, {}, {"method": "pinned"},
                          pool="aave-mainnet-usdt", source="research/data/aave/mainnet/usdt/raw")
    usdc = build_artifact(p, sig, paths, {}, {"method": "pinned"}, **POOL)
    assert usdt["pool"] == "aave-mainnet-usdt" and usdt["panel"]["source"].endswith("usdt/raw")
    assert usdt["content_hash"] != usdc["content_hash"]


def test_selection_is_provenance_not_content():
    """Recording how a parameter set was chosen must not change what it hashes
    to — otherwise adding provenance to an existing artifact would invalidate it."""
    sig = build_signals(_panel(lambda h: 0.04), NIGHTLY)
    p = SignalParams()
    paths = {"vbi": "/tmp/x/vbi.csv", "irm": "/tmp/x/irm.csv"}
    a = build_artifact(p, sig, paths, {}, {"method": "pinned"}, **POOL)
    b = build_artifact(p, sig, paths, {}, {"method": "sweep", "min_honest_roc": -0.3}, **POOL)
    assert a["content_hash"] == b["content_hash"]
    assert a["selection"] != b["selection"]
