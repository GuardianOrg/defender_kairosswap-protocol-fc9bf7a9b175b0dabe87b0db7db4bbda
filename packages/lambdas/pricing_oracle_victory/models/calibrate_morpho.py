"""Steps 3–6 — build the Morpho risk-premium calibration table.

UNITS (M-05 CC refactor): the panel's `*_sc` inputs — and therefore every
quantile in the emitted table — are dimensionless, scaled by the inception
anchor per-year CC rate (`tgt_cc_incept` = rateAtTarget·YEAR/1e18). The IRM is
linear in CC, so this scaling is mechanically exact across rate levels.

CENTERING — RATE-CENTERED, one band serving both sides. The quote reads a single
empirical band per cell, centered on `rate_cc`. The offer takes `total_move_hi`,
the bid takes `total_move_lo`, each sign-gated so neither side bets on the move
going its way.

The PERSISTENCE-CENTERED predecessor put the offer on the mechanical persistence
path instead — the anchor ratcheting at Λ·err from the live rateAtTarget — with
`pfr_p95` as its residual band. Pricing dropped that centering (the conditioning
expires: err decays to +0.11 within 3 days, and held a year at err=+0.20 the path
implies a 226% average rate), so the residual family, the per-cell `drift_mean`,
and the calibration-side persistence module are all gone. The ratchet equation
survives in `adapters/morpho/persistence.py` as the settlement gate's THREAT MODEL
— false as a forecast, exactly right as an attack.

(These two were called `cc_v4` and `cc_v3` until session 16; the names said when
they were written rather than what they do. Older commits and PRs use them.)

`MORPHO_SCHEMA` is bumped on every such change, so this calibrator's table and an
older engine refuse each other rather than half-loading.

For each (tenor, bucket):
  * path_response  (Step 3): empirical lo/hi quantiles (q(1-level)/q(level)) of util_move_sc where n≥N_MIN
        ('calibrated'); the 2 empty extreme-util buckets are structurally
        extrapolated from the monotone, tenor-flat neighbour trend and clipped
        to the mechanical bound (util∈[0,1]) ('extrapolated').
  * anchor_drift   (Step 4): per-tenor band on the raw drift, the observed
        dispersion (× an anchor factor, default 1 — see K_CONS).
  * recombine      (Step 5): total_move_lo/hi = sign·√(resp² + anchor²)  (corr≈0).

Step 6 emits the table to JSON, baked into the Morpho lambda. Only the
calibrated tenors (TABLE_TENORS: 1/30/60/90d) are written: 180d and 365d have
3 and 1 independent windows on the panel, so the engine quotes them off the
90d cells (`adapters.morpho.adapter.ANCHOR_TENOR_DAYS`) plus a per-tenor markup
that defaults to 0, the same shape as the Aave engine. Their own cells are
still built and printed by the CLI for comparison, never shipped.

Smoothing window is locked at 24h (sweep: robust min across launch tenors,
matches baseRate K=24h, manipulation-resistant).
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd

try:
    from .calibrate_morpho_panel import (
        BUCKET_EDGES,
        BUCKET_LABELS,
        SLOPE_A,
        SLOPE_B,
        TARGET_UTIL,
        TENORS_HOURS,
        decompose,
        irm_identity_report,
    )
except ImportError:  # `python calibrate_morpho.py` from inside models/
    from calibrate_morpho_panel import (  # type: ignore[no-redef]
        BUCKET_EDGES,
        BUCKET_LABELS,
        SLOPE_A,
        SLOPE_B,
        TARGET_UTIL,
        TENORS_HOURS,
        decompose,
        irm_identity_report,
    )

MORPHO_SCHEMA = "kairos.premium_table.morpho.v2"
# The supply-side artifact: same cell layout and units (scaled by the inception
# anchor CC), but every quantile is cut on SUPPLY-rate paths (yr·f·u, fee 0) and
# read against the supply center `tgt_cc·f(err)·u`. A distinct schema string so
# the borrow engine and the supply engine refuse each other's table.
MORPHO_SUPPLY_SCHEMA = "kairos.premium_table.morpho.supply.v2"
SCHEMA_BY_SIDE = {"borrow": MORPHO_SCHEMA, "supply": MORPHO_SUPPLY_SCHEMA}

SMOOTH_HOURS = 24
N_MIN = 40            # min cell count to trust an empirical path_response quantile
# Per-side coverage the band quantiles are cut at: `hi` = q(level), `lo` =
# q(1 - level). Stamped into the table (and its hash); the engine refuses a table
# without it. 0.90 (an 80% two-sided interval) replaced 0.95 together with the
# Aave tables, on the every-state scorecard (breach rate and loss when breached
# per side, cbBTC/USDC panel): the 95% level was judged too wide to trade at.
# This is THE conservatism knob; the anchor factor below is retired to 0.
DEFAULT_LEVEL = 0.90

# Tenors the shipped table carries. 180/365 are quoted off the 90d cells by the
# engine (see the module docstring); `build_table` still produces their rows so
# the CLI can print the own-cell numbers next to the shipped ones.
TABLE_TENORS = ("1d", "30d", "60d", "90d")


def _check_level(level: float) -> float:
    level = float(level)
    if not 0.5 < level < 1.0:
        raise ValueError(f"level must be in (0.5, 1) — got {level!r}")
    return level


def _q_lo(level: float) -> float:
    """1 − level, rounded so 0.95 gives exactly 0.05 (the bare subtraction
    carries a last-bit error into every lower quantile)."""
    return round(1.0 - level, 10)

# anchor_drift widening factor (≥1):  factor = 1 + k_cons/√(indep + 0.5),  where
# `indep` = non-overlapping windows (span/tenor). RETIRED to k_cons = 0 (factor 1,
# the observed quantile as cut): it was a second conservatism knob on top of the
# level, padding most at the long tenors, and the anchor's own series saturates
# past 90d (std of the log rateAtTarget change is 0.25 at 90, 180 and 365 days
# on the panel), so the padding bought nothing the level does not. Kept as a
# CLI flag (`--anchor-factor`) so an older table can be reproduced: k_cons=0.5
# gave 1d≈1.03 … 365d≈1.41 on the 2026-09-01 panel.
import math
K_CONS = 0.0


def anchor_factor(indep_windows: float, k_cons: float = K_CONS) -> float:
    return 1.0 + k_cons / math.sqrt(indep_windows + 0.5)


# --- mechanical bound on util_move_sc given an inception utilization -------------
def _f_of_u(u: float) -> float:
    """IRM curve multiplier at utilization u (scalar)."""
    e = (u - TARGET_UTIL) / (1 - TARGET_UTIL) if u > TARGET_UTIL else (u - TARGET_UTIL) / TARGET_UTIL
    return 3.0 * e + 1.0 if e >= 0 else 0.75 * e + 1.0


def _supply_level(u: float) -> float:
    """Supply map in anchor units, fee 0: g(u) = f(u)·u (0 at u=0, 0.9 at the kink, 4 at u=1)."""
    return _f_of_u(u) * u


def _resp_sc_bounds(u_inc: float, side: str = "borrow") -> tuple[float, float]:
    """Widest physically reachable util_move_sc from inception u_inc, given the path
    util stays in [0,1] the whole tenor. Borrow: util_move_sc = 30·Δ_above +
    0.833·Δ_below. Supply: the level is g(u) = f(u)·u, so the bounds are
    g(0) − g(u_inc) = −g(u_inc) and g(1) − g(u_inc) = 4 − g(u_inc)."""
    if side == "supply":
        level_inc = _supply_level(u_inc)
        return _supply_level(0.0) - level_inc, _supply_level(1.0) - level_inc
    a_inc = max(0.0, u_inc - TARGET_UTIL)
    m_inc = min(u_inc, TARGET_UTIL)
    level_inc = SLOPE_A * a_inc + SLOPE_B * m_inc
    lo = SLOPE_A * 0.0 + SLOPE_B * 0.0 - level_inc            # util→0 all tenor
    hi = SLOPE_A * (1 - TARGET_UTIL) + SLOPE_B * TARGET_UTIL - level_inc  # util→1
    return lo, hi


def _err_to_u(e: float) -> float:
    return TARGET_UTIL + e * (1 - TARGET_UTIL) if e >= 0 else TARGET_UTIL + e * TARGET_UTIL


def _bucket_repr_util(bucket_idx: int) -> float:
    """A representative inception utilization for a bucket (for the mech bound).
    Use the inner edge (closest to extreme) so the bound is the widest in-bucket."""
    lo_e, hi_e = BUCKET_EDGES[bucket_idx], BUCKET_EDGES[bucket_idx + 1]
    if bucket_idx == 0:                      # <-50  -> widest at u=0 (err very negative)
        return 0.0
    if bucket_idx == len(BUCKET_LABELS) - 1:  # >+50 -> widest at u=1 (err very positive)
        return 1.0
    return _err_to_u(lo_e if abs(lo_e) > abs(hi_e) else hi_e)


def _bucket_mid_util(bucket_idx: int) -> float:
    """Mid-bucket inception utilization (for the structural-extrapolation centre)."""
    if bucket_idx == 0:                       # <-50: u<0.45, observed floor ~0.22
        return 0.30
    if bucket_idx == len(BUCKET_LABELS) - 1:  # >+50: u in (0.95, 1.0]
        return 0.975
    lo_e, hi_e = BUCKET_EDGES[bucket_idx], BUCKET_EDGES[bucket_idx + 1]
    return _err_to_u((lo_e + hi_e) / 2)


def _cluster_weights(t0: np.ndarray, t_h: int) -> np.ndarray:
    """Episode weights w_i = max(1/R, 1/T_h); R = length of i's contiguous (gap-1)
    inception run. A run shorter than the tenor counts as ~one independent obs; a
    longer run counts as R/T_h. Undoes overlapping-window over-counting (Aave parity)."""
    order = np.argsort(t0)
    ts = t0[order]
    breaks = np.where(np.diff(ts) != 1)[0] + 1
    w_sorted = np.empty(len(ts), dtype="float64")
    for run in np.split(np.arange(len(ts)), breaks):
        w_sorted[run] = max(1.0 / len(run), 1.0 / t_h)
    w = np.empty(len(t0), dtype="float64")
    w[order] = w_sorted
    return w


def _wquantile(x: np.ndarray, w: np.ndarray, q: float) -> float:
    if len(x) == 0:
        return 0.0
    if len(x) == 1:
        return float(x[0])
    order = np.argsort(x)
    xs, ws = x[order], w[order]
    cw = np.cumsum(ws) - 0.5 * ws
    cw /= ws.sum()
    return float(np.interp(q, cw, xs))


def _mech_full(u: float, side: str = "borrow") -> float:
    """Full-reversion-to-U* path_response (util_move_sc) from inception u — the IRM-curve
    structural shape: util decays to the kink, so Δ_above→−(u−U*)⁺, Δ_below→(U*−min(u,U*)).
    Supply: the same reversion through the supply map, g(U*) − g(u)."""
    if side == "supply":
        return _supply_level(TARGET_UTIL) - _supply_level(u)
    return SLOPE_A * (0.0 - max(0.0, u - TARGET_UTIL)) + SLOPE_B * (TARGET_UTIL - min(u, TARGET_UTIL))


def calibrate_path_response(panel: pd.DataFrame, n_min: int = N_MIN,
                            side: str = "borrow", level: float = DEFAULT_LEVEL) -> pd.DataFrame:
    """Per (tenor,bucket) lo/p50/hi of util_move_sc (q(1-level), median, q(level));
    extrapolate empty/thin buckets."""
    level = _check_level(level)
    rows = []
    nb = len(BUCKET_LABELS)
    for tenor in TENORS_HOURS:
        d = panel[panel["tenor"] == tenor]
        # empirical quantiles per bucket (index-aligned 0..7)
        t_h = TENORS_HOURS[tenor]
        q = {k: np.full(nb, np.nan) for k in ("lo", "p50", "hi")}
        n = np.zeros(nb, dtype=int)
        neff = np.zeros(nb)   # effective independent count (Σ episode weights)
        for i, b in enumerate(BUCKET_LABELS):
            g = d[d["bucket"] == b][["util_move_sc", "t0_idx"]].dropna()
            n[i] = len(g)
            if len(g) >= n_min:
                x = g["util_move_sc"].to_numpy()
                w = _cluster_weights(g["t0_idx"].to_numpy(), t_h)  # episode-weighted
                neff[i] = float(w.sum())
                q["lo"][i] = _wquantile(x, w, _q_lo(level))
                q["p50"][i] = _wquantile(x, w, 0.5)
                q["hi"][i] = _wquantile(x, w, level)
        flag = np.where(n >= n_min, "calibrated", "extrapolated")

        # Structural extrapolation of empty buckets via the IRM curve (NOT linear
        # extension of neighbours, which under-states the steep high-util reversion).
        # centre = φ·mech_full(u_mid), φ = reversion fraction calibrated from the
        # adjacent populated bucket; dispersion carried from that neighbour; clip.
        for i in range(nb):
            if not np.isnan(q["p50"][i]):
                continue
            adj = i + 1 if i == 0 else i - 1 if i == nb - 1 else i - 1  # nearest populated
            if np.isnan(q["p50"][adj]):
                adj = min((m for m in range(nb) if not np.isnan(q["p50"][m])),
                          key=lambda m: abs(m - i))
            mech_adj = _mech_full(_bucket_mid_util(adj), side)
            phi = q["p50"][adj] / mech_adj if abs(mech_adj) > 1e-6 else 1.0
            centre = phi * _mech_full(_bucket_mid_util(i), side)
            lo_hw = q["p50"][adj] - q["lo"][adj]   # carry neighbour's dispersion
            hi_hw = q["hi"][adj] - q["p50"][adj]
            lo_b, hi_b = _resp_sc_bounds(_bucket_repr_util(i), side)
            q["p50"][i] = float(np.clip(centre, lo_b, hi_b))
            q["lo"][i] = float(np.clip(centre - lo_hw, lo_b, hi_b))
            q["hi"][i] = float(np.clip(centre + hi_hw, lo_b, hi_b))

        # cross-bucket monotonicity: path_response is non-increasing from low→high
        # util (more deviation above kink → stronger downward reversion). Enforce to
        # remove thin-bucket sampling noise (memo Step 3), so quotes don't wiggle.
        for key in ("lo", "p50", "hi"):
            q[key] = np.minimum.accumulate(q[key])

        for i in range(nb):
            lo, p50, hi = sorted((q["lo"][i], q["p50"][i], q["hi"][i]))
            rows.append({
                "tenor": tenor, "bucket": BUCKET_LABELS[i], "bucket_idx": i,
                "n_windows": int(n[i]), "n_episodes": int(round(neff[i])), "util_move_source": flag[i],
                "util_move_lo": float(lo), "util_move_p50": float(p50), "util_move_hi": float(hi),
            })
    return pd.DataFrame(rows)


def calibrate_anchor_drift(panel: pd.DataFrame,
                           k_cons: float = K_CONS,
                           symmetric: bool = True,
                           level: float = DEFAULT_LEVEL) -> pd.DataFrame:
    """Per-tenor anchor_drift prior on the RAW drift (pre-persistence-centered machinery, kept for
    the BID side): observed dispersion × data-driven conservatism.

    The conservatism factor is `anchor_factor(indep)` where indep = non-overlapping
    windows (true independence) for that tenor — so it pads most where independence
    is lowest and auto-tightens as data grows (see anchor_factor). One knob: k_cons.

    `symmetric=True` (default, first-principles): centre at 0 and use the LARGER
    observed half-width on both sides — the exogenous future-rate *direction* is
    unforecastable from one regime, so we size uncertainty symmetrically (path_response
    keeps its own mechanical skew). `symmetric=False` keeps the raw skewed quantiles.

    RATE-CENTERED NOTE: this band feeds BOTH sides (persistence-centered used it for the bid only, and
    gave the offer a separate persistence-residual band)."""
    span_days = (panel["timestamp"].max() - panel["timestamp"].min()).days
    rows = []
    for tenor in TENORS_HOURS:
        g = panel[panel["tenor"] == tenor][["anchor_move_sc", "t0_idx"]].dropna()
        a = g["anchor_move_sc"].to_numpy()
        w = _cluster_weights(g["t0_idx"].to_numpy(), TENORS_HOURS[tenor])  # episode-weighted
        indep = span_days // max(1, TENORS_HOURS[tenor] // 24)
        k = anchor_factor(indep, k_cons)
        m50 = _wquantile(a, w, 0.5)
        lo_hw = m50 - _wquantile(a, w, _q_lo(level))   # observed lower half-width
        hi_hw = _wquantile(a, w, level) - m50         # observed upper half-width
        if symmetric:
            hw = max(lo_hw, hi_hw) * k
            centre, lo, hi = 0.0, -hw, hw
        else:
            centre, lo, hi = m50, m50 - lo_hw * k, m50 + hi_hw * k
        rows.append({
            "tenor": tenor, "n_anchor": int(len(a)),
            "n_indep": int(indep), "anchor_widen": round(k, 3),
            "anchor_symmetric": symmetric,
            "anchor_move_lo": lo, "anchor_move_p50": centre, "anchor_move_hi": hi,
        })  # noqa: E501
    return pd.DataFrame(rows)


def recombine(resp: pd.DataFrame, anchor: pd.DataFrame) -> pd.DataFrame:
    """Step 5 — quadrature combine (corr≈0). Half-widths around the summed
    median add in quadrature:
        total_move_p50 = util_move_p50 + anchor_move_p50
        total_move_lo = total_move_p50 − √((util_move_p50−util_move_lo)² + (anchor_move_p50−anchor_move_lo)²)
        total_move_hi = total_move_p50 + √((util_move_hi−util_move_p50)² + (anchor_move_hi−anchor_move_p50)²)
    """
    m = resp.merge(anchor, on="tenor", how="left")
    m["total_move_p50"] = m["util_move_p50"] + m["anchor_move_p50"]
    lo_w = np.sqrt((m["util_move_p50"] - m["util_move_lo"]) ** 2
                   + (m["anchor_move_p50"] - m["anchor_move_lo"]) ** 2)
    hi_w = np.sqrt((m["util_move_hi"] - m["util_move_p50"]) ** 2
                   + (m["anchor_move_hi"] - m["anchor_move_p50"]) ** 2)
    m["total_move_lo"] = m["total_move_p50"] - lo_w
    m["total_move_hi"] = m["total_move_p50"] + hi_w
    return m


import hashlib


def build_table(panel_calib: pd.DataFrame, k_cons: float = K_CONS,
                side: str = "borrow", level: float = DEFAULT_LEVEL) -> pd.DataFrame:
    """Full Steps 3–5 pipeline → per (tenor,bucket) recombined band.

    rate-centered: ONE band family per cell — total_move_lo/p50/hi, the empirical band
    (resp ⊕ per-tenor anchor prior) relative to rate_cc, read by BOTH sides.
    persistence-centered carried a second family (`pfr_p95`) for an offer centered on the
    persistence path; pricing abandoned that centering, so it is gone.

    No arbitrary calibrated/prior-priced tenor split — every cell carries its own
    samples (n_windows raw, n_episodes episode-weighted) and the anchor conservatism is
    data-driven from true independence (anchor_factor). The data speaks for itself.

    `side` must match the panel's decomposition side (the structural
    extrapolation of empty buckets uses that side's map)."""
    if "side" in panel_calib.columns:
        got = set(panel_calib["side"].unique())
        if got != {side}:
            raise ValueError(f"panel decomposed for side {sorted(got)}, building {side!r}")
    level = _check_level(level)
    resp = calibrate_path_response(panel_calib, side=side, level=level)
    anchor = calibrate_anchor_drift(panel_calib, k_cons, level=level)
    return recombine(resp, anchor)


def validate_coverage(tbl: pd.DataFrame, panel_eval: pd.DataFrame) -> pd.DataFrame:
    """Step 7 — out-of-sample coverage of the band the engine actually reads:
    `total_move_sc` inside [total_move_lo, total_move_hi] (two-sided ~90% target) and the
    `path_response` sub-band.

    NOTE the shape mismatch still to close: the engine uses total_move_hi for the OFFER
    and total_move_lo for the BID, each sign-gated, so the honest score is one-sided per
    side rather than this two-sided band. See review/TODO.md."""
    look = tbl.set_index(["tenor", "bucket"])
    rows = []
    for (tenor, bucket), g in panel_eval.groupby(["tenor", "bucket"], observed=True):
        if (tenor, bucket) not in look.index:
            continue
        r = look.loc[(tenor, bucket)]
        n = len(g)
        cov_full = float(((g["total_move_sc"] >= r["total_move_lo"]) & (g["total_move_sc"] <= r["total_move_hi"])).mean())
        cov_resp = float(((g["util_move_sc"] >= r["util_move_lo"]) & (g["util_move_sc"] <= r["util_move_hi"])).mean())
        rows.append({"tenor": str(tenor), "bucket": str(bucket), "n_eval": n,
                     "cov_full": cov_full, "cov_resp": cov_resp,
                     "width_bp": (r["total_move_hi"] - r["total_move_lo"]) * 1e4})
    return pd.DataFrame(rows)


def emit_table(tbl: pd.DataFrame, panel_calib: pd.DataFrame,
               out_path: Path | str, k_cons: float = K_CONS,
               source: dict | None = None, side: str = "borrow",
               level: float = DEFAULT_LEVEL) -> dict:
    """Step 6 — serialize the calibration table to JSON (baked into the lambda).
    Deterministic: no wall-clock; metadata derives from the data + a content hash.
    The supply side is written under its own schema string with a `side` key;
    the borrow payload is unchanged (no `side` key, same hash as before)."""
    if side not in SCHEMA_BY_SIDE:
        raise ValueError(f"unknown side {side!r}")
    level = _check_level(level)
    tbl = tbl[tbl["tenor"].isin(TABLE_TENORS)]
    if set(tbl["tenor"]) != set(TABLE_TENORS):
        raise ValueError(f"table is missing cells for {sorted(set(TABLE_TENORS) - set(tbl['tenor']))}")
    cols = ["tenor", "bucket", "bucket_idx", "n_windows", "n_episodes", "util_move_source",
            "util_move_lo", "util_move_p50", "util_move_hi",
            "anchor_move_lo", "anchor_move_p50", "anchor_move_hi", "n_indep", "anchor_widen",
            "total_move_lo", "total_move_p50", "total_move_hi"]
    records = []
    for _, r in tbl.iterrows():
        rec = {c: (r[c] if not isinstance(r[c], (np.floating, np.integer))
                   else float(r[c]) if isinstance(r[c], np.floating) else int(r[c]))
               for c in cols}
        rec["tenor"] = str(r["tenor"])
        rec["bucket"] = str(r["bucket"])
        records.append(rec)

    ts = panel_calib["timestamp"]
    span_days = (ts.max() - ts.min()).days
    indep_windows = {t: int(span_days // max(1, h // 24)) for t, h in TENORS_HOURS.items()}
    units_note = (
        "all quantiles dimensionless, scaled by the inception anchor "
        "per-year CC rate rateAtTarget*YEAR/1e18. Equivalently "
        "log1p(apyAtTarget) ONLY for an exact-exponential apyAtTarget "
        "(the Morpho GraphQL API is — verified ~7e-15 over the full "
        "history); do NOT take log1p of a Taylor-derived APY (the "
        "pre-M-05 contract/lambda emitted those) — wrong at high rates. "
        "rate-centered: pf_*/anchor_* are the raw band relative to rate_cc, "
        "read by BOTH sides (offer takes total_move_hi, bid takes total_move_lo, "
        "each sign-gated)."
    )
    if side == "supply":
        units_note += (
            " SUPPLY SIDE: quantiles are cut on supply-rate paths yr*f(err)*u "
            "(fee 0) and are relative to the supply center tgt_cc*f(err)*u, in "
            "the same anchor units; a live market fee scales the whole supply "
            "space by (1-fee), which the engine applies at read time."
        )
    payload = {
        "schema": SCHEMA_BY_SIDE[side],
        **({"side": "supply"} if side == "supply" else {}),
        "units": {"scale": "tgt_cc_incept", "note": units_note},
        "n_indep": indep_windows,   # non-overlapping draws (true independence)
        "method": ("BOTH SIDES: path_response(calibrate+structural-extrap) ⊕ "
                   "anchor_drift(tenor prior), quadrature; offer reads total_move_hi, "
                   "bid reads total_move_lo, each sign-gated"
                   + (" — supply-rate paths (r_s = r_b*u, fee 0)" if side == "supply" else "")),
        "tenors": list(TABLE_TENORS),
        "tenors_hours": {t: TENORS_HOURS[t] for t in TABLE_TENORS},
        "long_tenors": "180d and 365d are quoted off the 90d cells plus a per-tenor "
                       "markup (default 0) by the engine; their own cells are not shipped",
        "bucket_edges": [None if not np.isfinite(e) else e for e in BUCKET_EDGES],
        "bucket_labels": list(BUCKET_LABELS),
        "smooth_hours": SMOOTH_HOURS,
        "n_min": N_MIN,
        "level": level,
        "quantiles": [_q_lo(level), level],
        "anchor_conservatism": {"k_cons": k_cons,
                                "formula": "factor = 1 + k_cons/sqrt(indep_windows + 0.5)",
                                "factors": {t: round(anchor_factor(indep_windows[t], k_cons), 3)
                                            for t in TENORS_HOURS}},
        "source": source or {},
        "regime_window": {"start": str(ts.min()), "end": str(ts.max()),
                          "n_inceptions": int(panel_calib["timestamp"].nunique())},
        "cells": records,
    }
    body = json.dumps({"level": level, "cells": payload["cells"]}, sort_keys=True, separators=(",", ":"))
    payload["content_hash"] = hashlib.sha256(body.encode()).hexdigest()[:16]
    Path(out_path).write_text(json.dumps(payload, indent=2))
    return payload


DEFAULT_OUTPUT = Path(__file__).parent / "premium_table_morpho_mainnet_cbbtc_usdc.json"
DEFAULT_OUTPUT_SUPPLY = Path(__file__).parent / "premium_table_morpho_mainnet_cbbtc_usdc_supply.json"


def _cli() -> None:
    """Build, validate and emit the Morpho table. Mirrors `calibrate_aave._cli`.

    Replaces research's `run_calibrate.py`; the panel is now a required argument
    rather than a default path next to the code.
    """
    import argparse

    ap = argparse.ArgumentParser(
        description="Calibrate the Morpho decomposed risk-premium table.",
    )
    ap.add_argument("--panel", required=True,
                    help="Hourly panel CSV/parquet (utilization + rateAtTarget/apyAtTarget).")
    ap.add_argument("--output", default=None,
                    help="Defaults to the shipped table path for the chosen side.")
    ap.add_argument("--side", choices=("borrow", "supply"), default="borrow",
                    help="borrow: bands on borrow-rate paths (default). supply: bands "
                         "on supply-rate paths yr*f*u, own schema + output file.")
    ap.add_argument("--smooth", type=int, default=SMOOTH_HOURS)
    ap.add_argument("--level", type=float, default=DEFAULT_LEVEL,
                    help="per-side coverage of the band quantiles: hi = q(level), lo = q(1-level)")
    ap.add_argument("--anchor-factor", type=float, default=K_CONS, dest="k_cons",
                    help="k in the anchor-drift widening 1 + k/sqrt(indep + 0.5); default 0 "
                         "(the observed quantile). 0.5 reproduces the pre-2026-10 tables.")
    ap.add_argument(
        "--cutoff", default=None,
        help="ISO date — calibrate only on inceptions before it, and validate "
             "coverage on everything at or after (temporal holdout). Omit in "
             "PRODUCTION: the table should see every usable observation.",
    )
    args = ap.parse_args()
    if args.output is None:
        args.output = str(DEFAULT_OUTPUT_SUPPLY if args.side == "supply" else DEFAULT_OUTPUT)

    full = decompose(smooth_hours=args.smooth, panel_path=args.panel, side=args.side)

    # Holdout is OPT-IN, matching `calibrate_aave.calibrate(cutoff=...)`.
    #
    # This used to be a permanent `split == "calib"` boundary baked into every
    # run, so the shipped table could never see anything after EVAL_START —
    # 8230 of 14050 rows sat unused in production. A holdout is a VALIDATION
    # instrument: it answers "would this have held up out of sample", and paying
    # for it on every production calibration means shipping a table fitted on
    # less data than you have, forever.
    #
    # The pre-2025 filter is NOT this and stays unconditional (`load_raw`'s
    # `drop_pre`): that one drops the bootstrap period when Morpho's TVL was too
    # small for utilization to mean anything. Data quality, not model
    # validation — one is about whether an observation is trustworthy, the other
    # about whether the fit is honest, and collapsing them loses both.
    if args.cutoff:
        cut = pd.Timestamp(args.cutoff, tz="UTC")
        calib = full[full["timestamp"] < cut]
        eval_ = full[full["timestamp"] >= cut]
        print(f"== HOLDOUT: calibrating pre-{args.cutoff}, validating on/after "
              f"({len(calib)} / {len(eval_)} inception-tenor rows)\n")
    else:
        calib, eval_ = full, full.iloc[:0]

    print("== IRM identity (decomposition is exact, ~1e-15) ==")
    print(irm_identity_report(full).to_string(), "\n")

    if args.k_cons < 0.0:
        ap.error("--anchor-factor must be >= 0")
    tbl = build_table(calib, k_cons=args.k_cons, side=args.side, level=args.level)
    try:
        from .calibrate_aave import _portable_path, read_panel_manifest
    except ImportError:
        from calibrate_aave import _portable_path, read_panel_manifest  # type: ignore[no-redef]
    payload = emit_table(tbl, calib, args.output, k_cons=args.k_cons, side=args.side, level=args.level, source={
        "kind": "datakit_panel_1h" if str(args.panel).endswith(".parquet") else "hourly_csv",
        "path": _portable_path(args.panel), "manifest": read_panel_manifest(args.panel)})
    print(f"== wrote {args.output}")
    print(f"   side={args.side}  schema={payload['schema']}  hash={payload['content_hash']}  "
          f"cells={len(payload['cells'])}  level={args.level}  anchor_factor_k={args.k_cons}")
    print(f"   regime {payload['regime_window']['start']} .. "
          f"{payload['regime_window']['end']}\n")

    span = (calib["timestamp"].max() - calib["timestamp"].min()).days
    print("== data density (independent windows = span / tenor) ==")
    for tenor in TENORS_HOURS:
        d = tbl[tbl["tenor"] == tenor]
        n_extrap = (d["util_move_source"] == "extrapolated").sum()
        indep = span // max(1, TENORS_HOURS[tenor] // 24)
        print(f"  {tenor:>5}: indep_windows={indep:3d}  n_episodes(Σ)={int(d['n_episodes'].sum()):5d}  "
              f"path_response {len(d) - n_extrap}/{len(d)} empirical, {n_extrap} extrapolated")

    print("\nRecombined band total_move_sc (bp of tgt_cc), * = path_response extrapolated; n_episodes = effective sample:")
    for tenor in TENORS_HOURS:
        d = tbl[tbl["tenor"] == tenor]
        shipped = "" if tenor in TABLE_TENORS else "   (own cells, NOT shipped: quoted off 90d)"
        print(f"\n--- {tenor} ---{shipped}")
        for _, r in d.iterrows():
            star = "*" if r["util_move_source"] == "extrapolated" else " "
            print(f"  {r['bucket']:>11}{star} n_episodes={int(r['n_episodes']):4d}  total_move_lo={r['total_move_lo']*1e4:8.0f}  "
                  f"total_move_hi={r['total_move_hi']*1e4:8.0f}  (w={ (r['total_move_hi']-r['total_move_lo'])*1e4:6.0f})")

    if eval_.empty:
        print("\n=== OOS coverage: SKIPPED — no holdout ===")
        print("    This is the production shape: the table saw every usable "
              "observation, so nothing is out of sample.\n    Re-run with "
              "--cutoff <ISO date> to measure coverage on held-out data.")
        return
    print("\n=== OOS coverage (held out at the cutoff), target ~90% ===")
    cov = validate_coverage(tbl, eval_)
    summ = cov.groupby("tenor").apply(
        lambda d: pd.Series({
            "n_cells": len(d),
            "cov_full_wtd": np.average(d["cov_full"], weights=d["n_eval"]),
            "cov_resp_wtd": np.average(d["cov_resp"], weights=d["n_eval"]),
            "mean_width_bp": d["width_bp"].mean(),
        }), include_groups=False).reindex(list(TENORS_HOURS))
    print(summ.to_string())
    print("\n(365d has no OOS forward window — prior-priced, not validatable offline.)")


if __name__ == "__main__":
    _cli()
