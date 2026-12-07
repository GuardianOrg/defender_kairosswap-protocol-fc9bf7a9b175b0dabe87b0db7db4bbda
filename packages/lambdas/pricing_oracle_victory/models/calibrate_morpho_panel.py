"""Morpho cbBTC/USDC — risk-premium decomposition panel (build step 1–2).

Promotes the `pricing_model_6/_build_path_full.py` notebook prototype into a
reusable module. For every hourly inception it computes, per tenor, the exact
mechanical decomposition of the realized rate — IN CONTINUOUSLY-COMPOUNDED (CC)
SPACE (M-05 refactor; matches the CC-space `MorphoBaseRateV1`):

    realized_cc − rate_cc(U_incept) = path_response + anchor_drift      (IRM identity)

rate-centered: the panel carries the decomposition and nothing else. persistence-centered additionally
carried a persistence-path prediction (`drift_pred_sc`) and the residuals around
it, so the OFFER band could be centered on the mechanical ratchet. Pricing no
longer does that — the offer reads the same `pf_*` band as the bid — so those
columns, and the persistence module behind them, are gone from calibration. The
ratchet equation still lives in `adapters/morpho/persistence.py`, where it is
the settlement gate's threat model rather than a forecast.

  * path_response = tgt_cc_incept · (SLOPE_A·Δ_above + SLOPE_B·Δ_below)
        the util-curve effect — how the *current* deviation evolves over the
        tenor. Mechanism-bounded (util∈[0,1]) and identifiable → calibrate it.
  * anchor_drift  = mean(yr_t·f(err_t)) − tgt_cc_incept·mean(f(err_t))
        the ρ-drift effect — how the anchor itself moves (exogenous macro).
        Unidentifiable from one regime → price it with a conservative prior.

where yr_t = rateAtTarget_t·YEAR/1e18 is the anchor's per-year CC rate.

Why CC (not APY): the settlement index compounds continuously, so
ln(index ratio) ≡ ∫ rate_cc dt — the window-mean of the instantaneous CC rate
IS the realized settlement basis, exactly (no Jensen gap; the old APY-space
panel averaged apyAtTarget·f, an approximation). The IRM is also *linear* in
CC (rate_cc = f(err)·yr), so the identity above is exact and the model is
mechanically homogeneous of degree 1 in yr — the anchor-scaled units below
(`*_sc`, scaled by tgt_cc_incept) transfer across rate levels exactly.
`util_move_sc` is numerically identical to the old APY-space panel (the scale
divides out); `anchor_move_sc`/`total_move_sc` shift by the APY→CC rescaling (sub-bp at
calib-era rates).

Design notes
------------
* Decomposition path quantities use the *raw* hourly err/util/anchor CC; the
  smoothing window affects ONLY the inception state (u_incept → bucket), so the
  smoothing sweep (step 1) re-buckets without recomputing the heavy cumsums.
* Regime filter: drop the pre-2025 bootstrap-low-TVL period (split=='pre'); keep
  calib+eval. Tenor set 1/30/60/90/180/365 — long tenors carry few/zero
  independent windows by construction (see the decision memo §2.4).
* Input is `cache/morpho_cbbtc_usdc_mainnet_hourly_api.csv` (raw hourly fetch:
  utilization + apyAtTarget + rateAtTarget). The anchor CC comes from
  `rateAtTarget` (per-second WAD → ·YEAR/1e18) when present, else exactly from
  `log1p(apyAtTarget)` (the API's apyAtTarget is exact-exp — verified to ~7e-15
  across the full history; both routes agree to ~1e-16). `err` and the regime
  `split` are DERIVED here, so calibration depends only on the canonical cache
  CSV — not on the pricing_model_4 notebook build. No RPC.
"""

from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np
import pandas as pd

# The runtime's own curve inversion, carrying the anchor-drift correction.
# Calibration must file history by the coordinate pricing RECOVERS, so this one
# is shared rather than re-derived — see `decompose`. It is scalar (a fixed-point
# iteration per point); `_util_from_err` below is the vectorised inverse of this
# module's own `_err_from_util`, which is plain algebra with nothing to drift.
from adapters.morpho.adapter import _solve_err

# --- IRM constants (Morpho AdaptiveCurveIRM) ---------------------------------
HOURS_PER_YEAR = 365 * 24
SECONDS_PER_YEAR = 365 * 86400
WAD = 1e18
C_CURVE = 4.0
TARGET_UTIL = 0.90
SLOPE_A = (C_CURVE - 1) / (1 - TARGET_UTIL)   # 30.0   (above kink)
SLOPE_B = (1 - 1 / C_CURVE) / TARGET_UTIL     # 0.833. (below kink)

# tenor -> hours.  Launch set: 1/30/60/90 calibrated, 180/365 prior-priced.
TENORS_HOURS = {
    "1d": 24,
    "30d": 720,
    "60d": 1440,
    "90d": 2160,
    "180d": 4320,
    "365d": 8760,
}

# Aave-style normalized-distance-from-kink buckets (inception state, 8 buckets)
BUCKET_EDGES = (-math.inf, -0.50, -0.20, -0.05, 0.0, 0.05, 0.20, 0.50, math.inf)
BUCKET_LABELS = (
    "<-50", "[-50,-20)", "[-20,-5)", "[-5,0)",
    "[0,+5)", "[+5,+20)", "[+20,+50)", ">+50",
)

# No default input. In research this pointed at a local `cache/` CSV; inside the
# lambda the panel is always passed explicitly (a datakit artifact, or the pinned
# reproduction CSV), so that a table can never be built from whatever file happens
# to be sitting next to the code.
DEFAULT_PANEL = None
# Regime split by date (replaces the `split` column the old derived file carried):
#   pre  < 2025-01-01 (bootstrap, low TVL) ≤ calib < 2025-09-02 ≤ eval
CALIB_START = pd.Timestamp("2025-01-01", tz="UTC")
EVAL_START = pd.Timestamp("2025-09-02", tz="UTC")


def _err_from_util(util: np.ndarray) -> np.ndarray:
    """Normalized distance from the 90% kink (>0 above, <0 below)."""
    return np.where(
        util > TARGET_UTIL,
        (util - TARGET_UTIL) / (1 - TARGET_UTIL),
        (util - TARGET_UTIL) / TARGET_UTIL,
    )


def _util_from_err(err: np.ndarray) -> np.ndarray:
    """Exact inverse of `_err_from_util`, vectorised.

    Clipped to |err| ≤ 1 first, matching the runtime's scalar
    `adapter._util_from_err`: err is a NORMALISED distance, so |err| > 1 is off
    the utilization axis entirely and would map outside [0, 1].
    """
    err = np.clip(err, -1.0, 1.0)
    return TARGET_UTIL + err * np.where(err >= 0.0, 1.0 - TARGET_UTIL, TARGET_UTIL)


def _f_curve(err: np.ndarray) -> np.ndarray:
    """Curve multiplier f(err) = rate/apyAtTarget."""
    return np.where(err >= 0, (C_CURVE - 1) * err + 1, (1 - 1 / C_CURVE) * err + 1)


def assign_bucket(err_incept: np.ndarray) -> np.ndarray:
    """Map inception err to one of the 8 bucket labels."""
    idx = np.digitize(err_incept, BUCKET_EDGES[1:-1], right=False)
    out = np.array([BUCKET_LABELS[i] for i in idx], dtype=object)
    return out


def anchor_cc(df: pd.DataFrame) -> np.ndarray:
    """Per-year CC anchor rate yr_t, the IRM's native quantity.

    Preferred source: `rateAtTarget` (per-second WAD, the raw IRM storage value)
    → yr = rateAtTarget·YEAR/1e18. Fallback for pre-schema caches without the
    column: yr = log1p(apyAtTarget) — exact, because the API's apyAtTarget is
    the exact exponential of rateAtTarget (verified ~7e-15 over the full
    history). When both are available they are cross-checked here so a silent
    convention drift in either source fails loudly.
    """
    from_apy = np.log1p(df["apyAtTarget"].to_numpy(np.float64))
    if "rateAtTarget" in df.columns and df["rateAtTarget"].notna().all():
        yr = df["rateAtTarget"].to_numpy(np.float64) * SECONDS_PER_YEAR / WAD
        diff = np.abs(yr - from_apy)
        if diff.max() > 1e-9:
            raise ValueError(
                f"rateAtTarget and log1p(apyAtTarget) disagree (max {diff.max():.3e}) — "
                "API convention drift; refusing to calibrate on ambiguous anchor data"
            )
        return yr
    return from_apy


def read_panel_manifest(panel_path) -> dict:
    """The datakit receipt beside a panel artifact, or {} if absent.

    Same contract as the Aave calibrator's: it records WHAT DATA a table came
    from, and is kept OUT of any content hash so a refetch that moves no number
    does not change the table's identity.
    """
    p = Path(panel_path)
    side = p.with_name(p.stem + ".manifest.json")
    if not side.exists():
        return {}
    raw = json.loads(side.read_text())
    keep = ("sha256", "code_version", "derivation_version", "rows",
            "block_range", "generated_at", "dataset", "market")
    return {k: raw[k] for k in keep if k in raw}


def load_raw(panel_path: Path | str | None = DEFAULT_PANEL, drop_pre: bool = True) -> pd.DataFrame:
    """Load the hourly panel, derive the regime split, regime-filter, check cadence.

    Reads the datakit DERIVED `panel_1h` artifact (parquet) or the pinned
    reproduction CSV — the same numbers either way, but the parquet ships a
    manifest, so a table calibrated from it is traceable to a versioned artifact
    rather than to a loose file. Prefer the parquet.
    """
    if panel_path is None:
        raise ValueError(
            "no panel path given — pass the hourly panel explicitly "
            "(datakit artifact, or the pinned reproduction CSV)"
        )
    path = Path(panel_path)
    df = (pd.read_parquet(path) if path.suffix == ".parquet"
          else pd.read_csv(path))
    missing = {"timestamp", "utilization", "apyAtTarget"} - set(df.columns)
    if missing:
        raise ValueError(f"{path}: panel missing columns {sorted(missing)}")
    df["timestamp"] = pd.to_datetime(df["timestamp"], utc=True)
    df = df.sort_values("timestamp").reset_index(drop=True)
    # `pre` is a DATA-QUALITY filter and is unconditional in production: before
    # CALIB_START Morpho's TVL was too small for utilization to describe anything,
    # so those rows are not weak evidence, they are not evidence. Distinct from the
    # calib/eval boundary, which is a VALIDATION instrument and is now opt-in at
    # the CLI (`--cutoff`) rather than baked in here — collapsing the two meant the
    # shipped table could never see post-EVAL_START data at all.
    #
    # The calib/eval labels are still derived because the decomposition carries a
    # `split` column downstream, but nothing selects on them any more.
    if "split" not in df.columns:
        df["split"] = np.where(
            df["timestamp"] < CALIB_START, "pre",
            np.where(df["timestamp"] < EVAL_START, "calib", "eval"),
        )
    if drop_pre:
        df = df[df["split"] != "pre"].reset_index(drop=True)
    # One sample per hour, no hour missing — the cumsum window arithmetic counts
    # ROWS as hours, so a dropped hour silently shortens every window spanning it.
    #
    # Not an exact 1.0 grid: the datakit anchors each sample to the block nearest
    # an hour boundary, so steps drift a little above 1h with block time (observed
    # 1.000–1.400h over 16871 rows). The old `np.allclose(dt, 1.0)` was written
    # for the exactly-hourly reproduction CSV and rejects every block-anchored
    # artifact — it failed 10849 of 16871 rows here, none of which is a gap.
    # A step at or beyond 2h is the real failure: an hourly sample went missing.
    dt = df["timestamp"].diff().dropna().dt.total_seconds() / 3600.0
    bad = (dt < 0.5) | (dt >= 2.0)
    if bad.any():
        worst = float(dt[bad].abs().max())
        raise ValueError(
            f"panel is not one-sample-per-hour ({int(bad.sum())} steps outside "
            f"[0.5h, 2h), worst {worst:.2f}h) — cumsum windows count rows as "
            f"hours, so a missing hour would silently shorten every window "
            f"spanning it"
        )
    return df


SIDES = ("borrow", "supply")


def _supply_fee(df: pd.DataFrame) -> None:
    """The supply side is cut at fee = 0: `r_s = r_b·u·(1 − fee)`, and every
    cbBTC/USDC panel row carries fee 0 (MAX_FEE is 25% in ConstantsLib, never
    set). A non-zero fee anywhere in the panel would put the supply band in the
    wrong units, so it is refused rather than silently scaled."""
    if "fee" not in df.columns:
        raise ValueError("supply calibration needs the panel's `fee` column")
    fee = df["fee"].to_numpy(np.float64)
    if np.any(fee != 0.0):
        raise ValueError(
            f"supply calibration expects fee = 0 on every row; the panel has "
            f"{int((fee != 0.0).sum())} rows with a non-zero market fee"
        )


def decompose(
    df: pd.DataFrame | None = None,
    smooth_hours: int = 24,
    panel_path: Path | str | None = DEFAULT_PANEL,
    side: str = "borrow",
) -> pd.DataFrame:
    """Per-(inception, tenor) decomposition for all tenors.

    Returns a long DataFrame, one row per (inception timestamp × tenor) that has
    a full forward window, with the decomposition and inception state.
    `smooth_hours` sets the inception-state smoothing (→ bucket); it does NOT
    affect the decomposed path quantities.

    `side` picks the rate the forward window averages. Borrow: `yr_t·f(err_t)`.
    Supply: the same path mapped step by step through the supply identity,
    `yr_t·f(err_t)·u_t` (fee 0 — see `_supply_fee`), so the band is cut on
    supply-rate paths rather than rescaled from borrow ones. The rescale does
    not exist: the borrow band collapses the two utilization channels through
    the borrow slopes (30 above the kink, 0.833 below), and the supply map
    weights the same channels differently (about 0.94x above, about 2x below),
    so no single multiple recovers it. The inception STATE is the same
    coordinate on both sides — the borrow-index TWAR-implied err — because that
    is what the runtime recovers from the borrow index (the supply index is
    never inverted).
    """
    if side not in SIDES:
        raise ValueError(f"side must be one of {SIDES}, got {side!r}")
    if df is None:
        df = load_raw(panel_path)
    if side == "supply":
        _supply_fee(df)

    util = df["utilization"].to_numpy(np.float64)
    yr = anchor_cc(df)          # per-year CC anchor rate (IRM-native)
    err_raw = _err_from_util(util)
    f_raw = _f_curve(err_raw)

    # The instantaneous CC borrow rate is exactly yr_t·f(err_t) (IRM is linear
    # in CC), and ln(index ratio) ≡ ∫rate_cc dt, so the window mean of yr·f IS
    # the realized settlement basis — exact, no Jensen gap.
    rate_cc = yr * f_raw

    # INCEPTION STATE — the state PRICING reads, not the state the pool averaged.
    #
    # This used to be `rolling(smooth_hours).mean(utilization)`. That files a
    # window under a different state than the one it is priced from, because
    # averaging does not commute with the kinked IRM: `mean(f(err)) != f(mean(err))`,
    # and the gap opens exactly when the path is SHAPED — a lever an attacker has
    # and an honest market does not pull. Same defect the Aave calibrator carried
    # (see `calibrate_aave.implied_u_incept`), and the Morpho runtime already
    # prices off the implied state (`adapter.implied_util`: "implied, never the
    # sampled mean"), so the SAMPLED version left calibration and pricing keyed
    # on two different coordinates.
    #
    # What the oracle publishes (MorphoBaseRateV1, per tenor T):
    #     spotCc     = ln(liveIdx / historicalIdx)·YEAR / twarWindowSec
    #     ccBlend(T) = clamp(w(T)·spotCc + (1-w(T))·targetCc, targetCc/C, targetCc·C)
    # `spotCc` is named "spot" but IS the TWAR over `twarWindowSec` — an index
    # ratio over a trailing window, exactly Aave's construction. The adapter
    # undoes the blend to recover it, then divides by the LIVE anchor and solves
    # for err. `twarWindowSec` is deployed at 24h (deployMorphoBaseRateV1
    # `TWENTY_FOUR_HOURS`), which is what `smooth_hours` already defaults to — so
    # the window was right all along and only the averaged quantity was wrong.
    #
    # `_solve_err` is imported rather than reimplemented, and deliberately so:
    # it carries an anchor-drift correction (yr itself ratchets at Λ·err DURING
    # the window), and the goal is not the truest err but THE ONE THE RUNTIME
    # WILL RECOVER. A second copy — or a "better" inversion using the realized yr
    # path, which the runtime cannot see — would re-open the very mismatch this
    # closes.
    twar_cc = (pd.Series(rate_cc)
               .rolling(smooth_hours, min_periods=smooth_hours).mean().to_numpy())
    with np.errstate(divide="ignore", invalid="ignore"):
        f_implied = np.where(yr > 0.0, twar_cc / yr, np.nan)
    err_incept = np.array([
        _solve_err(v) if np.isfinite(v) else np.nan for v in f_implied
    ])
    u_incept = np.where(np.isfinite(err_incept), _util_from_err(err_incept), np.nan)

    # cumulative sums for O(1) window means
    arr_above = np.maximum(0.0, util - TARGET_UTIL)   # for Δ_above
    arr_minu = np.minimum(util, TARGET_UTIL)          # for Δ_below
    # Supply: the level path is f·u (fee 0), the realized CC path yr·f·u.
    level_raw = f_raw * util if side == "supply" else f_raw
    arr_ccf = yr * level_raw                           # realized CC rate path
    cs_above = np.concatenate([[0.0], np.cumsum(arr_above)])
    cs_minu = np.concatenate([[0.0], np.cumsum(arr_minu)])
    cs_f = np.concatenate([[0.0], np.cumsum(level_raw)])
    cs_ccf = np.concatenate([[0.0], np.cumsum(arr_ccf)])

    def window_mean(cs: np.ndarray, t0: np.ndarray, T: int) -> np.ndarray:
        return (cs[t0 + T + 1] - cs[t0 + 1]) / T

    n = len(df)
    ts = df["timestamp"].to_numpy()
    split = df["split"].to_numpy()
    rows = []
    for tenor, T in TENORS_HOURS.items():
        end = n - T - 1
        if end <= 0:
            continue
        t0 = np.arange(end)
        valid = ~np.isnan(u_incept[t0]) & (yr[t0] > 1e-9)
        t0 = t0[valid]
        if t0.size == 0:
            continue

        cc_inc = yr[t0]                # inception anchor, per-year CC
        u_inc = u_incept[t0]
        err_inc = err_incept[t0]

        avg_f = window_mean(cs_f, t0, T)
        avg_ccf = window_mean(cs_ccf, t0, T)
        if side == "supply":
            # Level path f·u is not linear in the two channels, so the response
            # is the window mean of the level itself against the inception level.
            level_inc = _f_curve(err_inc) * u_inc
            path_resp = cc_inc * (avg_f - level_inc)
        else:
            d_a = window_mean(cs_above, t0, T) - np.maximum(0.0, u_inc - TARGET_UTIL)
            d_b = window_mean(cs_minu, t0, T) - np.minimum(u_inc, TARGET_UTIL)
            path_resp = cc_inc * (SLOPE_A * d_a + SLOPE_B * d_b)
            level_inc = _f_curve(err_inc)
        anchor = avg_ccf - cc_inc * avg_f

        realized = avg_ccf                        # window-mean CC == settlement basis
        rate_inc = cc_inc * level_inc             # CC rate at inception state
        path_full = path_resp + anchor

        rows.append(pd.DataFrame({
            "timestamp": ts[t0],
            "t0_idx": t0,                 # integer hour index (for episode run-clustering)
            "split": split[t0],
            "side": side,
            "tenor": tenor,
            "tenor_hours": T,
            "u_incept": u_inc,
            "err_incept": err_inc,
            "bucket": assign_bucket(err_inc),
            "tgt_cc_incept": cc_inc,
            "rate_cc_incept": rate_inc,
            "realized_cc": realized,
            "path_response": path_resp,
            "anchor_drift": anchor,
            "path_full": path_full,
            # scaled by the inception anchor CC — the units the band lives in;
            # exact homogeneity: the IRM is linear in yr, so *_sc transfers
            # across rate levels with no convexity error
            "util_move_sc": path_resp / cc_inc,
            "anchor_move_sc": anchor / cc_inc,
            "total_move_sc": path_full / cc_inc,
        }))

    out = pd.concat(rows, ignore_index=True)
    out["tenor"] = pd.Categorical(out["tenor"], categories=list(TENORS_HOURS), ordered=True)
    out["bucket"] = pd.Categorical(out["bucket"], categories=list(BUCKET_LABELS), ordered=True)
    return out


def irm_identity_report(panel: pd.DataFrame) -> pd.DataFrame:
    """Primary validation: realized_cc − rate_cc_incept must equal path_response +
    anchor_drift to machine precision (the decomposition is exact by construction)."""
    g = panel.copy()
    g["lhs"] = g["realized_cc"] - g["rate_cc_incept"]
    g["rhs"] = g["path_response"] + g["anchor_drift"]
    g["abserr"] = (g["lhs"] - g["rhs"]).abs()
    rep = g.groupby("tenor", observed=True).agg(
        n=("abserr", "size"),
        max_abs_err=("abserr", "max"),
        rmse=("abserr", lambda x: float(np.sqrt((x ** 2).mean()))),
    )
    return rep


if __name__ == "__main__":
    import sys
    panel = decompose(smooth_hours=24, panel_path=sys.argv[1])
    print(f"decomposed panel: {len(panel):,} (inception×tenor) rows\n")
    print("IRM identity check (should be ~1e-16):")
    print(irm_identity_report(panel).to_string())
    print("\nanchor-share of |path_full| by tenor (the conservatism dial):")
    a = panel.groupby("tenor", observed=True).apply(
        lambda d: float(d["anchor_drift"].abs().sum() / d["path_full"].abs().sum()),
        include_groups=False,
    )
    print(a.to_string())
