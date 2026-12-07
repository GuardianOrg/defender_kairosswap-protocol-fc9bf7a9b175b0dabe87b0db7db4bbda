"""Supply-space regime wedge calibration — shared by the table builder and backtest.

The wedge is the whole-map governance drift: g_live(U) − g_entry(U) with
g(u) = (r0 + IRM(u)) · u · (1−RF), including base_rate and RF on both legs
(the generalized form the production compute_regime_premium grows at port time).

RF comes from datakit's `reserve_factors` raw dataset, joined into `panel_1h` as
the `reserve_factor` column. Event-derived from `ReserveFactorChanged` and
read-verified: exactly ONE event, at the listing block (16496802) setting RF to
10%. That event is the reserve's initialisation — Aave governance has never
changed RF on this market. So the RF wedge channel, like r0's, has zero events
in the record and contributes ~0 by construction.
"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[4]
_LAMBDA = ROOT / "packages/lambdas/pricing_oracle_victory"
if str(_LAMBDA) not in sys.path:
    sys.path.insert(0, str(_LAMBDA))

from models.calibrate_mu import N_INCEPT_HOURS, REGIME_DECIMALS, _norm_x_vec  # noqa: E402
from models.risk_premium import B_EDGES, B_LABELS, N_MIN  # noqa: E402

PANEL = ROOT / "research/data/aave/mainnet/usdc/derived/panel_1h.parquet"


def load_panel() -> pd.DataFrame:
    df = pd.read_parquet(PANEL).sort_values("block_number").reset_index(drop=True)
    df["timestamp"] = pd.to_datetime(df["timestamp"], utc=True)
    if "reserve_factor" not in df.columns:
        raise RuntimeError(
            "panel_1h has no reserve_factor column — re-run "
            "`python -m datakit fetch aave_mainnet_usdc && python -m datakit derive "
            "aave_mainnet_usdc` (panel derivation aave-panel-v2 or later)")
    df["rf"] = df["reserve_factor"]
    df["u_incept"] = (
        df["utilization"].rolling(N_INCEPT_HOURS, min_periods=N_INCEPT_HOURS).mean()
    )
    return df


def g_vec(u, uk, r0, s1, s2, rf):
    """Supply rate under a given curve: whole-map, incl. base rate and RF."""
    r_b = r0 + (s1 / uk) * np.minimum(u, uk) + (s2 / (1.0 - uk)) * np.maximum(u - uk, 0.0)
    return r_b * u * (1.0 - rf)


def compute_supply_regime(panel: pd.DataFrame, tenors_days, n_min: int = N_MIN):
    """Supply-space analog of compute_regime_premium: clipped per-bucket mean of
    the whole-map wedge. Mirrors the borrow implementation's episode structure
    (inception grid, bucketing by entry x_norm, one-sided clipping) exactly."""
    u_arr = panel["utilization"].to_numpy(dtype="float64")
    uk_arr = panel["u_kink"].to_numpy(dtype="float64")
    r0_arr = panel["base_rate"].to_numpy(dtype="float64")
    s1_arr = panel["slope1"].to_numpy(dtype="float64")
    s2_arr = panel["slope2"].to_numpy(dtype="float64")
    rf_arr = panel["rf"].to_numpy(dtype="float64")
    u_inc = panel["u_incept"].to_numpy(dtype="float64")
    n_rows = len(panel)

    realized_arr = g_vec(u_arr, uk_arr, r0_arr, s1_arr, s2_arr, rf_arr)

    out: dict[str, dict[str, dict[str, float]]] = {}
    for tenor_days in tenors_days:
        T_h = int(tenor_days) * 24
        empty = {label: {"pos": 0.0, "neg": 0.0} for label in B_LABELS}
        if n_rows < N_INCEPT_HOURS + T_h:
            out[str(tenor_days)] = empty
            continue

        t0 = np.arange(N_INCEPT_HOURS - 1, n_rows - T_h)
        t0 = t0[~np.isnan(u_inc[t0])]

        e_uk, e_r0 = uk_arr[t0], r0_arr[t0]
        e_s1, e_s2, e_rf = s1_arr[t0], s2_arr[t0], rf_arr[t0]

        wedge_sum = np.zeros(len(t0))
        for h in range(T_h):
            idx = t0 + h
            wedge_sum += realized_arr[idx] - g_vec(u_arr[idx], e_uk, e_r0, e_s1, e_s2, e_rf)
        wedge_avg = wedge_sum / T_h

        x_norm_t0 = _norm_x_vec(u_inc[t0], uk_arr[t0])
        bucket_per_t0 = pd.cut(
            x_norm_t0, bins=list(B_EDGES), labels=list(B_LABELS), include_lowest=True,
        )

        block: dict[str, dict[str, float]] = {}
        for label in B_LABELS:
            mask = np.asarray(bucket_per_t0 == label)
            if int(mask.sum()) < n_min:
                block[label] = {"pos": 0.0, "neg": 0.0}
                continue
            mean_wedge = float(np.mean(wedge_avg[mask]))
            block[label] = {
                "pos": round(max(0.0, mean_wedge), REGIME_DECIMALS),
                "neg": round(max(0.0, -mean_wedge), REGIME_DECIMALS),
            }
        out[str(tenor_days)] = block
    return out
