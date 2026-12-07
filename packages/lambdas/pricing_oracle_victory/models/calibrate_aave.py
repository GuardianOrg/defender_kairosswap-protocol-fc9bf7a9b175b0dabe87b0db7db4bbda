"""
premium table calibration — offline.

Computes empirical quantiles of forward path deltas (Δ_below, Δ_above) per
(bucket, tenor) from the historical Aave panel, and writes the premium table
JSON that risk_premium.py loads at runtime.

The μ quantiles are EPISODE-WEIGHTED: overlapping forward windows are highly
autocorrelated, so one stress episode of R correlated inception-hours is
down-weighted to ~max(1, R / tenor) independent observations (`_cluster_weights`
+ `_wquantile`). This removes the dwell-time artifact whereby a single episode's
calendar footprint inflated the upper quantile of a sparsely-dwelt bucket. The regime wedge
(`compute_regime_premium`) is deliberately left EQUAL-weighted — it is an
expected-cost mean whose correct reference is calendar-uniform entry.

Run periodically as new panel data accumulates, or after a governance
event (a new IRM regime invalidates the active u_kink window distribution).

The calibration consumes utilization-fraction data only. The IRM
parameter timeline is loaded so that each panel row carries the active
u_kink (needed for the below/above-kink path-delta decomposition and the
norm_util_error → bucket assignment) — *not* for rate computation. The
borrow-index values are loaded for the (block_number, timestamp) grid
they anchor, but their numeric content is not consumed by μ math.

Mirrors pricing.ipynb cells 4–8.

Dependencies: pandas, numpy. Not in the Lambda runtime requirements —
run from a dev / notebook environment.

CLI usage::

    python -m models.calibrate_aave \
        --vbi   /path/to/variable_borrow_index.csv \
        --util  /path/to/utilization.csv \
        --irm   /path/to/irm_regimes_full.csv \
        --output models/premium_table_aave_mainnet_usdc.json
        # --pool aave-mainnet-usdt   (label stamped into the artifact; default usdc)
        # --level 0.90               (per-side coverage: hi = q(level), lo = q(1-level))
        # --cutoff 2025-05-01        (optional: temporal holdout)
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import logging
from pathlib import Path
from typing import Iterable

import numpy as np
import pandas as pd

try:
    from .risk_premium import (
        AAVE_SCHEMA, B_EDGES, B_LABELS, CALIBRATED_TENORS_DAYS, DEFAULT_LEVEL,
        N_MIN, util_from_borrow_rate,
    )
except ImportError:  # `python calibrate_aave.py` from inside models/
    from risk_premium import (  # type: ignore[no-redef]
        AAVE_SCHEMA, B_EDGES, B_LABELS, CALIBRATED_TENORS_DAYS, DEFAULT_LEVEL,
        N_MIN, util_from_borrow_rate,
    )

logger = logging.getLogger(__name__)

N_INCEPT_HOURS = 12

# The pool this calibration belongs to — stamped into the v3 pool-level
# artifact. One artifact per pool: μ block shared, regime keyed by side.
# Default only; pass `pool_key` / `--pool` for any other reserve.
POOL_KEY = "aave-mainnet-usdc"

# μ values are rate-space quantiles; statistical noise floor is well above 1e-6
# even at the largest bucket (n≈11k), so round to kill float artifacts and keep
# diffs across calibrations human-readable.
MU_DECIMALS = 6

# Regime add-on is the mean of signed wedge per (util-bucket, tenor),
# clipped — actuarially fair expected per-swap regime cost. See research
# README §3.4 for the rationale (mean vs. tail-quantile choice).
REGIME_DECIMALS = 6

DEFAULT_OUTPUT = Path(__file__).parent / "premium_table_aave_mainnet_usdc.json"


# ── Panel loading ─────────────────────────────────────────────────────

def implied_u_incept(df: pd.DataFrame) -> np.ndarray:
    """The inception state as PRICING sees it — not as the pool averaged.

    The premium is quoted on top of a baseRate that is a TIME-AVERAGE of the
    rate over the trailing window (`ln(index ratio)·YEAR/window`), so the state
    the premium conditions on must be the state THAT RATE describes: the
    constant utilization which would have produced it. Sorting history by the
    plain mean utilization instead files a window under a different state than
    the one it will be priced from, because averaging does not commute with a
    kinked curve — `mean(rate(u)) != rate(mean(u))` — and the gap only opens
    when the path is SHAPED, which is a lever an attacker has and an honest
    market does not pull.

    Each hour's rate uses the IRM live AT THAT HOUR (what actually accrued);
    the inversion uses the INCEPTION hour's IRM, matching how pricing anchors
    to the inception regime. Windows whose rate falls outside the inception
    curve's range saturate at [0,1] rather than raising, per the inverse's own
    contract.

    Returns NaN for the first `N_INCEPT_HOURS-1` rows and wherever the inverse
    refuses — those inceptions are dropped, exactly as a NaN sampled mean was.
    """
    u = df["utilization"].to_numpy(dtype="float64")
    uk = df["u_kink"].to_numpy(dtype="float64")
    r0 = df["base_rate"].to_numpy(dtype="float64")
    s1 = df["slope1"].to_numpy(dtype="float64")
    s2 = df["slope2"].to_numpy(dtype="float64")

    live_rate = (r0 + (s1 / uk) * np.minimum(u, uk)
                 + (s2 / (1.0 - uk)) * np.maximum(u - uk, 0.0))
    mean_rate = (pd.Series(live_rate)
                 .rolling(N_INCEPT_HOURS, min_periods=N_INCEPT_HOURS).mean()
                 .to_numpy())

    out = np.full(len(df), np.nan)
    for i in range(N_INCEPT_HOURS - 1, len(df)):
        if not np.isfinite(mean_rate[i]):
            continue
        try:
            out[i] = util_from_borrow_rate(mean_rate[i], uk[i], r0[i], s1[i], s2[i])
        except (ValueError, ZeroDivisionError):
            continue
    return out



def _portable_path(path) -> str:
    """Record the panel location relative to the repo root, not as an absolute path.

    The shipped premium tables carry this string, so an absolute path bakes one
    machine's home directory into a deployed artifact. It also proves nothing: the
    manifest's `sha256` is what identifies the panel, and a path only anyone can
    resolve is the part that makes the provenance re-checkable. Falls back to the
    string as given when the path lies outside the repo.
    """
    if path is None:
        return ""
    p = Path(path).resolve()
    for parent in (p, *p.parents):
        if (parent / ".git").exists():
            return str(p.relative_to(parent))
    return str(path)


def read_panel_manifest(panel_path) -> dict:
    """The datakit receipt sitting next to a panel artifact, or {} if absent.

    Without this the table records WHAT the numbers are but not WHAT DATA they
    came from, so two tables that disagree give no way to tell whether the data
    moved or the code did. Deliberately NOT folded into `content_hash`: that
    hash answers "are these the same numbers", and a refetch that changes no
    number must not change the answer. Two questions, two fields.
    """
    p = Path(panel_path)
    side = p.with_name(p.stem + ".manifest.json")
    if not side.exists():
        logger.warning("%s: no manifest sidecar — the table will record no data "
                       "provenance. Expected next to a datakit artifact.", p)
        return {}
    raw = json.loads(side.read_text())
    keep = ("sha256", "code_version", "derivation_version", "rows",
            "block_range", "generated_at", "dataset", "market")
    return {k: raw[k] for k in keep if k in raw}



def load_datakit_panel(panel_path) -> pd.DataFrame:
    """Load the datakit's DERIVED `panel_1h` artifact directly (parquet or csv).

    Preferred over `load_panel`'s three-CSV assembly. The derived panel already
    carries everything the calibration needs — utilization plus the IRM regime
    columns snap-joined per block — AND `reserve_factor`, which the supply wedge
    requires and which does not exist on the regime timeline at all. It also
    ships a manifest (sha256, code_version, derivation_version), so a table
    calibrated from it is traceable to an artifact rather than to loose files.

    Schema `aave-panel-v2` or later. A v1 panel loads fine and calibrates borrow;
    the supply wedge then refuses, which is the intended behaviour.
    """
    path = Path(panel_path)
    df = (pd.read_parquet(path) if path.suffix == ".parquet"
          else pd.read_csv(path, parse_dates=["timestamp"]))
    missing = {"block_number", "timestamp", "utilization", "u_kink",
               "base_rate", "slope1", "slope2"} - set(df.columns)
    if missing:
        raise ValueError(f"{path}: derived panel missing columns {sorted(missing)}")
    if "reserve_factor" not in df.columns:
        logger.warning(
            "%s: no `reserve_factor` (pre-v2 panel) — borrow will calibrate, the "
            "supply wedge will refuse. Re-derive with the current datakit.", path,
        )
    df = df.sort_values("block_number").reset_index(drop=True)
    df["timestamp"] = pd.to_datetime(df["timestamp"]).dt.tz_localize(None)
    df["u_sampled"] = (
        df["utilization"].rolling(N_INCEPT_HOURS, min_periods=N_INCEPT_HOURS).mean()
    )
    df["u_incept"] = implied_u_incept(df)
    return df


def load_panel(vbi_path, util_path, irm_path) -> pd.DataFrame:
    """Build the aligned panel: (block_number, timestamp, utilization, u_kink).

    Mirrors pricing.ipynb cell 2. The VBI CSV anchors the block grid;
    utilization is merged on block_number; the IRM regime timeline is
    snap-joined by start_block to give each row its active u_kink.
    """
    vbi = pd.read_csv(vbi_path, parse_dates=["timestamp"], usecols=["block_number", "timestamp"])
    vbi["timestamp"] = vbi["timestamp"].dt.tz_localize(None)
    vbi = vbi.sort_values("block_number").reset_index(drop=True)

    # `reserve_factor` rides the UTILIZATION/panel file, not the IRM timeline:
    # RF is event-triggered (`ReserveFactorChanged`) and unaligned to IRM regimes,
    # so the datakit carries it per block on `panel_1h` (schema aave-panel-v2) and
    # keeps it out of `irm_regimes` entirely. Optional, and load-bearing for the
    # SUPPLY wedge only — see `compute_regime_premium`.
    util_cols = set(pd.read_csv(util_path, nrows=0).columns)
    want = ["block_number", "utilization"]
    if "reserve_factor" in util_cols:
        want.append("reserve_factor")
    util = pd.read_csv(util_path, usecols=want)
    panel = vbi.merge(util, on="block_number", how="left")

    irm = pd.read_csv(irm_path)
    irm = irm.sort_values("start_block").reset_index(drop=True)
    pos = np.clip(
        np.searchsorted(
            irm["start_block"].to_numpy(),
            panel["block_number"].to_numpy(),
            side="right",
        ) - 1,
        0, len(irm) - 1,
    )
    for col in ["regime_idx", "u_kink", "base_rate", "slope1", "slope2"]:
        panel[col] = irm[col].to_numpy()[pos]
    # Fallback only: an RF column carried on the regime timeline instead. Never
    # overwrites a per-block value from the panel, which is the precise one.
    if "reserve_factor" in irm.columns and "reserve_factor" not in panel.columns:
        panel["reserve_factor"] = irm["reserve_factor"].to_numpy()[pos]

    panel["u_sampled"] = (
        panel["utilization"]
        .rolling(N_INCEPT_HOURS, min_periods=N_INCEPT_HOURS)
        .mean()
    )
    panel["u_incept"] = implied_u_incept(panel)
    return panel


# ── Path-delta computation ────────────────────────────────────────────

def _norm_x_vec(u_val: np.ndarray, u_star: np.ndarray) -> np.ndarray:
    diff = u_val - u_star
    return np.where(u_val >= u_star, diff / (1.0 - u_star), diff / u_star)


def compute_path_deltas(panel: pd.DataFrame, tenor_days: int) -> pd.DataFrame:
    """One row per valid inception with average forward Δ_below / Δ_above.

    Mirrors pricing.ipynb cell 4. Window sums are vectorised via
    cumulative sums per distinct u_kink — for each inception we pick
    the cumsum table keyed by *its* u_kink, which means a u_kink change
    mid-window is held at the inception value (intentional: pricing
    is anchored to inception's IRM regime).
    """
    u_arr = panel["utilization"].to_numpy(dtype="float64")
    uk_arr = panel["u_kink"].to_numpy(dtype="float64")
    u_inc = panel["u_incept"].to_numpy(dtype="float64")
    n_rows = len(panel)
    T_h = tenor_days * 24

    if n_rows < N_INCEPT_HOURS + T_h:
        return pd.DataFrame(columns=[
            "t0", "timestamp", "u_incept", "u_star",
            "x_norm", "delta_below", "delta_above",
        ])

    t0 = np.arange(N_INCEPT_HOURS - 1, n_rows - T_h)
    t0 = t0[~np.isnan(u_inc[t0])]
    if len(t0) == 0:
        return pd.DataFrame(columns=[
            "t0", "timestamp", "u_incept", "u_star",
            "x_norm", "delta_below", "delta_above",
        ])

    uk_t0 = uk_arr[t0]
    u_inc_t0 = u_inc[t0]

    sum_min = np.zeros(len(t0))
    sum_abv = np.zeros(len(t0))
    for uk in sorted(pd.unique(panel["u_kink"].dropna())):
        m = uk_t0 == uk
        if not m.any():
            continue
        cs_min = np.concatenate([[0.0], np.cumsum(np.minimum(u_arr, uk))])
        cs_abv = np.concatenate([[0.0], np.cumsum(np.maximum(u_arr - uk, 0.0))])
        idx = t0[m]
        sum_min[m] = cs_min[idx + T_h + 1] - cs_min[idx + 1]
        sum_abv[m] = cs_abv[idx + T_h + 1] - cs_abv[idx + 1]

    avg_min = sum_min / T_h
    avg_abv = sum_abv / T_h
    return pd.DataFrame({
        "t0": t0,
        "timestamp": panel["timestamp"].to_numpy()[t0],
        "u_incept": u_inc_t0,
        "u_star": uk_t0,
        "x_norm": _norm_x_vec(u_inc_t0, uk_t0),
        "delta_below": avg_min - np.minimum(u_inc_t0, uk_t0),
        "delta_above": avg_abv - np.maximum(u_inc_t0 - uk_t0, 0.0),
    })


# ── Quantile aggregation ──────────────────────────────────────────────

def _cluster_weights(t0: np.ndarray, tenor_hours: int) -> np.ndarray:
    """Episode weights that undo overlapping-window autocorrelation.

    Inceptions in a bucket that fall on consecutive hours produce near-identical
    forward windows, so one event of R correlated hours carries ~max(1, R / T_h)
    *independent* observations, not R. Weight each window w = max(1/R, 1/T_h) so a
    contiguous run sums to its independent-observation count. Quantiles taken with
    these weights stop a single long stress episode from dominating the tail of a
    sparsely-dwelt bucket (the dwell-time artifact). See the package README
    §"Calibration — episode-weighted μ".
    """
    order = np.argsort(t0)
    ts = t0[order]
    breaks = np.where(np.diff(ts) != 1)[0] + 1
    w_sorted = np.empty(len(ts), dtype="float64")
    for run in np.split(np.arange(len(ts)), breaks):
        R = len(run)
        w_sorted[run] = max(1.0 / R, 1.0 / tenor_hours)
    w = np.empty(len(t0), dtype="float64")
    w[order] = w_sorted
    return w


def _wquantile(x: np.ndarray, w: np.ndarray, q: float) -> float:
    """Weighted empirical quantile (Hazen interpolation on cumulative weight)."""
    if len(x) == 0:
        return 0.0
    if len(x) == 1:
        return float(x[0])
    order = np.argsort(x)
    xs, ws = x[order], w[order]
    cw = np.cumsum(ws) - 0.5 * ws
    cw /= ws.sum()
    return float(np.interp(q, cw, xs))


def _bucket_quantiles(deltas: pd.DataFrame, tenor_days: int,
                      n_indep: int = 0, level: float = DEFAULT_LEVEL) -> dict[str, dict]:
    """Group deltas by bucket label; return one cell per B_LABELS entry,
    zero-filled for empty buckets. `hi` is the `level` quantile, `lo` the
    `1 - level` quantile, of each channel's path delta.

    Three different counts, because they answer three different questions and
    conflating them is how a cell built on one event looks solid:
      * `n`         — raw forward windows (calendar dwell). The gate uses this.
      * `n_episodes`— distinct VISITS to the bucket (`_cluster_weights`), so one
                      long stress episode counts once rather than hundreds of times.
      * `n_indep`   — non-overlapping windows available at this tenor
                      (panel span / tenor). The only count that needs no
                      arbitrary definition, and the honest ceiling on what any
                      quantile here can know.
    """
    cells: dict[str, dict] = {
        label: {
            "n": 0,
            "n_episodes": 0.0,
            "n_indep": 0,
            "state_norm_mean": None,
            "d_util_below_lo": 0.0, "d_util_below_hi": 0.0,
            "d_util_above_lo": 0.0, "d_util_above_hi": 0.0,
        }
        for label in B_LABELS
    }
    if len(deltas) == 0:
        return cells

    tenor_hours = int(tenor_days) * 24
    df = deltas.copy()
    df["bucket"] = pd.cut(
        df["x_norm"],
        bins=list(B_EDGES),
        labels=list(B_LABELS),
        include_lowest=True,
    )
    for label, grp in df.groupby("bucket", observed=True):
        if len(grp) == 0:
            continue
        w = _cluster_weights(grp["t0"].to_numpy(), tenor_hours)
        db = grp["delta_below"].to_numpy()
        da = grp["delta_above"].to_numpy()
        cells[str(label)] = {
            "n": int(len(grp)),
            "n_episodes": round(float(w.sum()), 1),
            "n_indep": int(n_indep),
            "state_norm_mean": round(float(grp["x_norm"].mean()), 4),
            "d_util_below_lo": round(_wquantile(db, w, 1.0 - level), MU_DECIMALS),
            "d_util_below_hi": round(_wquantile(db, w, level), MU_DECIMALS),
            "d_util_above_lo": round(_wquantile(da, w, 1.0 - level), MU_DECIMALS),
            "d_util_above_hi": round(_wquantile(da, w, level), MU_DECIMALS),
        }
    return cells


# ── Regime-change wedge premium ───────────────────────────────────────

def compute_regime_premium(
    panel: pd.DataFrame,
    tenors_days: Iterable[int],
    n_min: int = N_MIN,
    side: str = "borrow",
) -> dict[str, dict[str, dict[str, float]]]:
    """For each (tenor, bucket), the expected per-swap regime cost from
    IRM drift — the mean of the signed wedge, clipped per bucket
    direction.

    The wedge per (inception t0, tenor T) is the time-averaged rate gap
    between the realized rate path (per-block live IRM base rate, slopes &
    kink) and the priced rate path (entry-IRM base rate, slopes & kink
    applied to the same realized utilization). It is zero on windows that
    don't cross an IRM regime boundary.

    Each (bucket, tenor) cell charges only one side — whichever direction
    Aave gov has leaned historically in that regime. Above-kink buckets
    typically fire `regime_up` (gov raises under stress); below-kink
    typically fire `regime_down` (gov lowers in slack). The minority
    direction returns 0, on the (empirically-supported) view that the
    rare opposite-direction event is negligible in that regime.

    Mean (not tail quantile) because the wedge distribution is
    discrete-event — most windows have no IRM change at all → wedge = 0.
    `mean(wedge) = P(event) · E[wedge | event]` is the actuarially fair
    expected loss per swap. See research/aave/v1/README.md §3.4.

    KNOWN AND ACCEPTED: a mean is an expected cost, not a bound, and pricing it
    against a μ block that is a tail quantile leaves this the one component charged at its
    average. Measured on the full panel (2023-01-27 → 2026-08-12), quoting each
    historical window under the IRM live at the time and asking how often the
    posted premium covered the realized move:

        statistic      worst-cell coverage 60d / 90d      cost vs mean (60d)
        mean                    0.80 / 0.82                       —
        p85                     0.90 / 0.94                    +35%
        p90                     0.91 / 0.94                    +64%
        p95                     0.97 / 0.96                   +115%

    So in the worst cell the pool fails to cover roughly one swap in five, and
    closing that costs 35–115% of quoted spread. The mean was kept DELIBERATELY:
    at 90d the p95 quotes a payer 7.74% against a 3.50% pool rate, judged too
    wide to trade. This is a commercial choice against a measured risk, not an
    oversight — revisit it with the table above rather than from scratch.

    Two riders on that choice:

      * The estimate MOVES WITH RECENT CALENDAR TIME, and it over-reacts. Two
        governance-free months cut 60d `[+20,+50)` from 343.6 → 241.2bp. The
        DIRECTION is legitimate — more quiet evidence really does lower
        P(event) — but the size is not: those ~85 new windows are one continuous
        stretch, worth ~1.25 independent observations at a 60d tenor, and the
        mean weighs them as 85. Expect the same over-reaction upward after a
        busy stretch. A quantile is near-immune (547.6 → 546.4 over the same
        two months) — the property, not the level, is what was given up here.

      * It does not bound a large move; see SCOPE below.

    Anything above p75 also drives the quoted bid NEGATIVE in the deep-slack
    buckets (`<-50` at 60d, `[-50,-20)` at 90d), because the Aave engine has no
    non-negative bid clamp — Morpho's adapter has had one all along
    (`adapters/morpho/adapter.py`, `bid_cc = max(0.0, bid_cc)`). The mean is the
    only setting that does not expose that gap, so it is still a gap: fix it
    before raising this statistic, not after.

    SCOPE (applies to every channel, not just r0): this prices the EXPECTED
    cost of the kinds of governance move that have occurred, at their
    observed frequency. It does not bound a large one — a slope change
    bigger than the historical mean is under-charged just as an unprecedented
    r0 move is. A channel with no events in the record therefore charges ~0
    by construction; with 34 regimes in which gov left r0 at 0, that is a
    measured low frequency rather than an unmeasured one, and charging ~0 is
    the actuarially fair answer, not an omission.

    Bucketed by inception `x_norm` (same scheme as μ cells) because
    above-kink regimes see materially larger wedges than below-kink.

    Returns:
        {tenor_str: {bucket_label: {"regime_up": float, "regime_down": float}}}.
        Cells with fewer than `n_min` inceptions get zeros (runtime
        smoothing interpolates from populated neighbours).
    """
    if side not in ("borrow", "supply"):
        raise ValueError(f"side must be 'borrow' or 'supply', got {side!r}")
    if side == "supply" and "reserve_factor" not in panel.columns:
        raise ValueError(
            "supply regime wedge needs a `reserve_factor` column on the panel — "
            "the IRM timeline CSV has none. RF is governance-set and moves the "
            "supply rate (borrow·u·(1-RF)) while leaving borrow untouched, so "
            "calibrating supply without it prices RF changes at ZERO forever. "
            "Refetch the IRM timeline with reserve_factor before calibrating "
            "the supply side."
        )

    u_arr = panel["utilization"].to_numpy(dtype="float64")
    uk_arr = panel["u_kink"].to_numpy(dtype="float64")
    r0_arr = panel["base_rate"].to_numpy(dtype="float64")
    rf_arr = (panel["reserve_factor"].to_numpy(dtype="float64")
              if side == "supply" else None)
    s1_arr = panel["slope1"].to_numpy(dtype="float64")
    s2_arr = panel["slope2"].to_numpy(dtype="float64")
    u_inc = panel["u_incept"].to_numpy(dtype="float64")
    n_rows = len(panel)

    # Per-block realized rate, using whatever IRM was live at that block.
    #
    # r0 is deliberately included. The wedge is defined as the whole-curve
    # difference (realized curve − entry curve), so every curve parameter
    # belongs in it; omitting one leaves a slice of governance risk that
    # neither μ nor the wedge prices. r0 has been 0 across all 34 historical
    # regimes, so it contributes exactly nothing today, and the r0 and
    # slope/kink channels are exactly additive (test_r0_and_slope_channels_
    # are_additive) — carrying it cannot perturb calibrated slope numbers.
    #
    # Do NOT drop it on the grounds that an r0 shift is u-flat: the buckets
    # condition on the governance TRIGGER (utilization state is what moves
    # Aave gov to touch the IRM), not on impact geometry. A u-flat impact can
    # still have a u-varying frequency, which is what a bucket estimates.
    below_arr = np.minimum(u_arr, uk_arr)
    above_arr = np.maximum(u_arr - uk_arr, 0.0)
    realized_rate_arr = (
        r0_arr
        + (s1_arr / uk_arr) * below_arr
        + (s2_arr / (1.0 - uk_arr)) * above_arr
    )
    if side == "supply":
        # Same wedge, measured where it actually lands. A curve move reaches the
        # supply rate scaled by u·(1-RF), and an RF move reaches it alone — so
        # the supply wedge is neither a copy of borrow nor a fixed multiple of it.
        realized_rate_arr = realized_rate_arr * u_arr * (1.0 - rf_arr)

    out: dict[str, dict[str, dict[str, float]]] = {}
    for tenor_days in tenors_days:
        T_h = int(tenor_days) * 24
        empty_block = {
            label: {"regime_up": 0.0, "regime_down": 0.0} for label in B_LABELS
        }
        if n_rows < N_INCEPT_HOURS + T_h:
            out[str(tenor_days)] = empty_block
            continue

        t0 = np.arange(N_INCEPT_HOURS - 1, n_rows - T_h)
        t0 = t0[~np.isnan(u_inc[t0])]
        if len(t0) == 0:
            out[str(tenor_days)] = empty_block
            continue

        entry_kink = uk_arr[t0]
        entry_r0 = r0_arr[t0]
        entry_s_below = s1_arr[t0] / uk_arr[t0]
        entry_s_above = s2_arr[t0] / (1.0 - uk_arr[t0])
        entry_rf = rf_arr[t0] if side == "supply" else None

        wedge_sum = np.zeros(len(t0))
        for h in range(T_h):
            idx = t0 + h
            u_h = u_arr[idx]
            priced_h = (
                entry_r0
                + entry_s_below * np.minimum(u_h, entry_kink)
                + entry_s_above * np.maximum(u_h - entry_kink, 0.0)
            )
            if side == "supply":
                priced_h = priced_h * u_h * (1.0 - entry_rf)
            wedge_sum += realized_rate_arr[idx] - priced_h

        wedge_avg = wedge_sum / T_h

        # Bucket each inception by its entry x_norm (same scheme as μ).
        x_norm_t0 = _norm_x_vec(u_inc[t0], uk_arr[t0])
        bucket_per_t0 = pd.cut(
            x_norm_t0, bins=list(B_EDGES), labels=list(B_LABELS),
            include_lowest=True,
        )

        block: dict[str, dict[str, float]] = {}
        for label in B_LABELS:
            mask = np.asarray(bucket_per_t0 == label)
            n_bucket = int(mask.sum())
            if n_bucket < n_min:
                block[label] = {"regime_up": 0.0, "regime_down": 0.0}
                continue
            mean_wedge = float(np.mean(wedge_avg[mask]))
            block[label] = {
                "regime_up": round(max(0.0,  mean_wedge), REGIME_DECIMALS),
                "regime_down": round(max(0.0, -mean_wedge), REGIME_DECIMALS),
            }
        out[str(tenor_days)] = block

        # Diagnostic: per-bucket pos/neg ordered by bucket
        detail = "  ".join(
            f"{label}=+{block[label]['regime_up'] * 100:.3f}%/"
            f"-{block[label]['regime_down'] * 100:.3f}%"
            for label in B_LABELS
            if (block[label]["regime_up"] or block[label]["regime_down"])
        )
        logger.info(
            "tenor=%dd per-bucket regime (mean of signed wedge, pos/neg): %s",
            tenor_days, detail,
        )

    return out


# ── Top-level calibration ─────────────────────────────────────────────

def calibrate(
    vbi_path=None,
    util_path=None,
    irm_path=None,
    *,
    panel_path=None,
    cutoff: pd.Timestamp | str | None = None,
    tenors_days: Iterable[int] = CALIBRATED_TENORS_DAYS,
    n_min: int = N_MIN,
    pool_key: str = POOL_KEY,
    level: float = DEFAULT_LEVEL,
) -> dict:
    """Run end-to-end μ calibration. Returns the JSON-shaped table dict.

    level: per-side coverage of the μ quantiles — `hi` = q(level), `lo` =
    q(1 - level). Stamped into the table (and its content hash) because the
    cells mean nothing without it.

    pool_key: the `<protocol>-<network>-<asset>` label stamped into the artifact
    (`table["pool"]`). Tagging only — the runtime never branches on it — but a
    USDT table labelled USDC would mislabel every archived quote.

    cutoff: if given, the panel is truncated at `cutoff` *before* forward
    windows are computed, so every retained inception's [t0, t0+T] window
    lies entirely pre-cutoff — the held-out period never leaks into
    calibration. Supports temporal-holdout validation (pricing.ipynb §7).
    """
    if not 0.5 < level < 1.0:
        raise ValueError(f"level must be in (0.5, 1) — got {level!r}")
    panel = (load_datakit_panel(panel_path) if panel_path
             else load_panel(vbi_path, util_path, irm_path))
    source = ({"kind": "datakit_panel_1h", "path": _portable_path(panel_path),
               "manifest": read_panel_manifest(panel_path)} if panel_path
              else {"kind": "loose_csv", "vbi": _portable_path(vbi_path),
                    "util": _portable_path(util_path), "irm": _portable_path(irm_path)})

    cutoff_ts: pd.Timestamp | None = None
    if cutoff is not None:
        cutoff_ts = pd.Timestamp(cutoff)
        if cutoff_ts.tz is not None:
            cutoff_ts = cutoff_ts.tz_convert(None)

    # Temporal holdout: cut the panel BEFORE computing forward windows so no
    # inception's [t0, t0+T] window peeks past the cutoff. Truncating up front
    # — rather than filtering inceptions afterwards — is what keeps the
    # held-out period genuinely out of calibration (a near-cutoff inception's
    # window would otherwise average in post-cutoff data). The regime path
    # below consumes the same `panel_eval`. Production (cutoff=None) uses the
    # full panel.
    panel_eval = panel
    if cutoff_ts is not None:
        panel_eval = panel[panel["timestamp"] < cutoff_ts].reset_index(drop=True)

    tenors = [int(t) for t in tenors_days]
    buckets: dict[str, dict[str, dict]] = {}
    for t in tenors:
        deltas = compute_path_deltas(panel_eval, t)
        span_days = ((panel_eval["timestamp"].max() - panel_eval["timestamp"].min()).days
                     if len(panel_eval) else 0)
        cells = _bucket_quantiles(deltas, t, n_indep=span_days // t, level=level)
        sparse = [lab for lab, c in cells.items() if 0 < c["n"] < n_min]
        empty = [lab for lab, c in cells.items() if c["n"] == 0]
        if sparse:
            logger.info("tenor=%dd sparse buckets (n<%d): %s", t, n_min, sparse)
        if empty:
            logger.info("tenor=%dd empty buckets: %s", t, empty)
        buckets[str(t)] = cells

    # v3 pool-level artifact: the side-agnostic μ block is stored once, the
    # rate-space regime wedge is keyed by side. BOTH sides are produced here, off
    # the same panel and the same μ block, so one file and one hash cover both
    # and they can never be priced off skewed calibration versions.
    #
    # The supply wedge is NOT a scaled copy of borrow: a curve move reaches the
    # supply rate through u·(1-RF), and a reserve-factor move reaches it alone.
    # It therefore requires an RF timeline, and `compute_regime_premium` refuses
    # without one rather than pricing every future RF change at zero.
    regime_by_side = {"borrow": compute_regime_premium(
        panel_eval, tenors, n_min=n_min, side="borrow")}
    if "reserve_factor" in panel_eval.columns:
        regime_by_side["supply"] = compute_regime_premium(
            panel_eval, tenors, n_min=n_min, side="supply")
    else:
        logger.warning(
            "IRM timeline has no `reserve_factor` column — writing a BORROW-ONLY "
            "table. The supply engine fails closed on load, which is correct: a "
            "supply wedge calibrated without RF would price every future "
            "reserve-factor change at zero. Refetch the timeline with RF."
        )

    mu_block = {
        tenor_str: dict(bucket_dict) for tenor_str, bucket_dict in buckets.items()
    }
    table: dict = {
        "schema": AAVE_SCHEMA,
        "pool": str(pool_key),
        "n_min": int(n_min),
        "level": float(level),
        "tenors_days": tenors,
        "calibrated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        # Describes `panel_eval` — the rows calibration actually consumed — not
        # the file on disk. Identical in production (cutoff=None), and the whole
        # point under a holdout: a fold that saw 29k rows and 33 regimes must not
        # report the full 31k/34, or every validation run mislabels its own
        # inputs and the fold's regime count (the thing that makes an Aave fold
        # hard to compare) silently reads as the full panel's.
        "panel": {
            "rows": int(len(panel_eval)),
            "panel_start": (
                panel_eval["timestamp"].min().isoformat() if len(panel_eval) else None
            ),
            "panel_end": (
                panel_eval["timestamp"].max().isoformat() if len(panel_eval) else None
            ),
            "cutoff": cutoff_ts.isoformat() if cutoff_ts is not None else None,
            "n_irm_regimes": int(panel_eval["regime_idx"].nunique()),
            "source": source,
        },
        "util_deltas": mu_block,
        "regime": regime_by_side,
    }
    table["content_hash"] = _hash_table(table)
    return table


def _hash_table(table: dict) -> str:
    """Hash the calibration content (n_min, level, tenors, μ block, all regime
    sides) — independent of metadata like calibrated_at, so two equivalent
    calibrations agree. Because every side's regime block is inside the one
    hash, a quote tagged with content_hash pins the calibration for BOTH
    sides — the version-skew a two-file layout would allow cannot happen."""
    payload = {
        "n_min": table["n_min"],
        "level": table["level"],
        "tenors_days": table["tenors_days"],
        "util_deltas": table["util_deltas"],
        "regime": table["regime"],
    }
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"))
    return "sha256:" + hashlib.sha256(canonical.encode()).hexdigest()


def write_premium_table(table: dict, output_path) -> Path:
    p = Path(output_path)
    with p.open("w") as f:
        json.dump(table, f, indent=2, sort_keys=False)
    logger.info("Wrote premium table to %s (hash=%s)", p, table["content_hash"])
    return p


# ── CLI ───────────────────────────────────────────────────────────────

def _cli():
    ap = argparse.ArgumentParser(
        description="Calibrate the V1 premium table from the historical Aave panel.",
    )
    ap.add_argument(
        "--panel", default=None,
        help="Datakit derived panel_1h (parquet or csv) — PREFERRED. Carries the "
             "regime columns and `reserve_factor`, which the supply wedge needs and "
             "which the IRM timeline does not have. Supersedes --vbi/--util/--irm.",
    )
    ap.add_argument("--vbi", default=None, help="VBI CSV path (legacy three-file form)")
    ap.add_argument("--util", default=None, help="Utilization CSV path (legacy)")
    ap.add_argument("--irm", default=None, help="IRM regimes CSV path (legacy)")
    ap.add_argument("--output", default=str(DEFAULT_OUTPUT))
    ap.add_argument(
        "--cutoff", default=None,
        help="ISO date — only inceptions before this date are used (holdout).",
    )
    ap.add_argument("--n-min", type=int, default=N_MIN)
    ap.add_argument(
        "--level", type=float, default=DEFAULT_LEVEL,
        help="per-side coverage of the μ quantiles: hi = q(level), lo = q(1-level)",
    )
    ap.add_argument(
        "--pool", default=POOL_KEY,
        help="pool label stamped into the artifact, e.g. aave-mainnet-usdt",
    )
    args = ap.parse_args()
    if not args.panel and not (args.vbi and args.util and args.irm):
        ap.error("give --panel (preferred), or all three of --vbi/--util/--irm")
    logging.basicConfig(level=logging.INFO, format="%(message)s")

    table = calibrate(
        args.vbi, args.util, args.irm, panel_path=args.panel,
        cutoff=args.cutoff, n_min=args.n_min, pool_key=args.pool,
        level=args.level,
    )
    write_premium_table(table, args.output)
    print_table_summary(table)


def print_table_summary(table: dict) -> None:
    """Human summary of a v3 pool-level table (CLI output after calibration)."""
    print(f"\ncontent_hash:  {table['content_hash']}")
    print(f"calibrated_at: {table['calibrated_at']}")
    print(f"level:         {table['level']} (hi = q({table['level']}), lo = q({round(1 - table['level'], 4)}))")
    print(f"panel rows:    {table['panel']['rows']:,}")
    if table["panel"]["cutoff"]:
        print(f"cutoff:        {table['panel']['cutoff']}")
    print("\ncoverage (n per bucket):")
    for tenor_str, block in table["util_deltas"].items():
        ns = "  ".join(f"{lab}={cell['n']}" for lab, cell in block.items())
        print(f"  {tenor_str:>3}d  {ns}")
    print("\nregime premium (APR add-on, per-(side, tenor, bucket), pos→up / neg→lo):")
    for side, side_block in table["regime"].items():
        for tenor_str, bucket_dict in side_block.items():
            rows = [
                f"{label}=+{cell['regime_up'] * 100:.3f}%/-{cell['regime_down'] * 100:.3f}%"
                for label, cell in bucket_dict.items()
                if cell["regime_up"] or cell["regime_down"]
            ]
            if rows:
                print(f"  {side} {tenor_str:>3}d  " + "  ".join(rows))


if __name__ == "__main__":
    _cli()
