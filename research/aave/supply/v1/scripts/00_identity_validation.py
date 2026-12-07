"""G1 — supply-rate identity validation (gate for the supply premium architecture).

Question: does  r_s = r_b(U) · U · (1−RF)  — the identity the whole supply premium
design (μ-reuse ∘ supply map) rests on — reproduce what the on-chain
`liquidityIndex` actually did, to within an acceptable residual at tenor scale?

Design (settled 2026-07-24): residuals are measured in BOTH spaces —
  * Gate (B): cumulative index space, per tenor — reconstructed ln-growth summed
    over tenor windows vs realized ln(liquidityIndex ratio), annualized to bp.
    This is the settlement-relevant number.
  * Diagnostic (A): hourly rate space — localizes any mismatch to specific
    events/eras (treasury accrual timing, pre-routing flash premia, deficit).
Gate 0 runs the same machinery on the borrow leg first: the borrow identity is
known-good, so its residual bounds the reconstruction noise floor and any
mismatch specific to the supply identity shows up as (supply − borrow) residual.

Inputs: canonical datakit panel (data/aave/mainnet/usdc/derived/panel_1h.parquet).
RF series: datakit `reserve_factors` (event-derived from ReserveFactorChanged,
read-verified), joined into panel_1h. Exactly one event — the listing itself,
setting RF to 10%; governance has never changed it on this market.

Run: conda run -n kairos python research/aave/supply/v1/scripts/00_identity_validation.py
"""
from __future__ import annotations

from pathlib import Path

import numpy as np
import pandas as pd

YEAR_SEC = 365 * 24 * 3600
TENORS_DAYS = [1, 30, 60, 90]

ROOT = Path(__file__).resolve().parents[5]
PANEL = ROOT / "research/data/aave/mainnet/usdc/derived/panel_1h.parquet"


def load() -> pd.DataFrame:
    df = pd.read_parquet(PANEL).sort_values("block_number").reset_index(drop=True)
    df["timestamp"] = pd.to_datetime(df["timestamp"], utc=True)
    df["rf"] = df["reserve_factor"]        # datakit reserve_factors, joined in panel_1h
    # IRM reconstruction of the borrow APR live at each row (incl. base_rate —
    # zero throughout history, carried for schema completeness).
    u, uk = df["utilization"].to_numpy(), df["u_kink"].to_numpy()
    df["r_b_recon"] = (
        df["base_rate"].to_numpy()
        + (df["slope1"].to_numpy() / uk) * np.minimum(u, uk)
        + (df["slope2"].to_numpy() / (1.0 - uk)) * np.maximum(u - uk, 0.0)
    )
    df["r_s_recon"] = df["r_b_recon"] * u * (1.0 - df["rf"])
    return df


def hourly_frame(df: pd.DataFrame) -> pd.DataFrame:
    """Per-interval realized cc rates from index ratios vs reconstructed rates.

    Interval (t-1, t] is attributed the reconstruction at t-1 (state at interval
    start); realized = ln(idx_t / idx_{t-1}) annualized by actual Δt.
    """
    out = pd.DataFrame({"timestamp": df["timestamp"].iloc[1:].to_numpy()})
    dt = df["timestamp"].diff().dt.total_seconds().to_numpy()[1:]
    out["dt_sec"] = dt
    for idx_col, tag in [("variableBorrowIndex", "b"), ("liquidityIndex", "s")]:
        idx = df[idx_col].astype(float).to_numpy()
        out[f"r_{tag}_real"] = np.log(idx[1:] / idx[:-1]) / dt * YEAR_SEC
        out[f"r_{tag}_recon"] = df[f"r_{tag}_recon"].to_numpy()[:-1]
        out[f"resid_{tag}"] = out[f"r_{tag}_real"] - out[f"r_{tag}_recon"]
    return out


def tenor_gate(h: pd.DataFrame, tenor_days: int) -> dict:
    """Cumulative-space residual over rolling tenor windows, annualized to bp.

    Windows overlap (hourly starts) — quantiles describe the window population,
    not independent draws; episode autocorrelation caveat applies as in μ calib.
    """
    n = int(tenor_days * 24)
    res = {}
    for tag in ["b", "s"]:
        # window ln-growth: realized from summed hourly ln-ratios == ln(idx_T/idx_0);
        # reconstructed from summed r·dt.
        real = (h[f"r_{tag}_real"] * h["dt_sec"]).rolling(n).sum()
        recon = (h[f"r_{tag}_recon"] * h["dt_sec"]).rolling(n).sum()
        win_sec = h["dt_sec"].rolling(n).sum()
        # real/recon are Σ r·dt with r in /yr — dividing by Σdt gives the
        # time-weighted APR gap directly; no further annualization.
        resid_bp = ((real - recon) / win_sec * 1e4).dropna()
        res[tag] = {
            "n_windows": len(resid_bp),
            "mean": resid_bp.mean(),
            "p05": resid_bp.quantile(0.05),
            "p50": resid_bp.quantile(0.50),
            "p95": resid_bp.quantile(0.95),
            "abs_p99": resid_bp.abs().quantile(0.99),
            "abs_max": resid_bp.abs().max(),
        }
    return res


def main() -> None:
    df = load()
    h = hourly_frame(df)
    span = f"{h['timestamp'].iloc[0]:%Y-%m-%d} → {h['timestamp'].iloc[-1]:%Y-%m-%d}"
    print(f"panel: {len(df)} rows, {span}\n")

    # ── Gate B (+ Gate 0 side by side): tenor-window residuals, bp APR ──
    print("tenor-window residual (realized − reconstructed), bp APR")
    print("tenor | leg    |  mean |   p05 |   p50 |   p95 | |p99| | |max| | windows")
    for T in TENORS_DAYS:
        g = tenor_gate(h, T)
        for tag, leg in [("b", "borrow"), ("s", "supply")]:
            r = g[tag]
            print(
                f"{T:>4}d | {leg:<6} | {r['mean']:>5.1f} | {r['p05']:>5.1f} | "
                f"{r['p50']:>5.1f} | {r['p95']:>5.1f} | {r['abs_p99']:>5.1f} | "
                f"{r['abs_max']:>5.1f} | {r['n_windows']}"
            )

    # ── Full-period drift ──
    for tag, leg in [("b", "borrow"), ("s", "supply")]:
        tot_real = (h[f"r_{tag}_real"] * h["dt_sec"]).sum()
        tot_recon = (h[f"r_{tag}_recon"] * h["dt_sec"]).sum()
        tot_sec = h["dt_sec"].sum()
        drift = (tot_real - tot_recon) / tot_sec * 1e4
        print(f"\nfull-period {leg}: realized-vs-recon drift = {drift:+.2f} bp APR")

    # ── Diagnostic A: monthly mean residual (era drift) + top hourly spikes ──
    h["month"] = h["timestamp"].dt.to_period("M")
    monthly = h.groupby("month")[["resid_b", "resid_s"]].mean() * 1e4
    print("\nmonthly mean hourly residual, bp APR (supply-specific = resid_s − resid_b):")
    monthly["supply_specific"] = monthly["resid_s"] - monthly["resid_b"]
    with pd.option_context("display.max_rows", 60, "display.float_format", "{:8.2f}".format):
        print(monthly)

    top = h.reindex(h["resid_s"].abs().sort_values(ascending=False).index).head(10)
    print("\ntop-10 hourly |supply residual| events:")
    for _, row in top.iterrows():
        print(f"  {row['timestamp']:%Y-%m-%d %H:%M}  resid_s={row['resid_s']*1e4:+9.1f}bp  "
              f"resid_b={row['resid_b']*1e4:+9.1f}bp")


if __name__ == "__main__":
    main()
