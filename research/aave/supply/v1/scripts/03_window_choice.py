"""TWAR window choice for the supply base-rate oracle (IndexBaseRateV1).

`twarWindowSec` is an IMMUTABLE constructor arg, so it must be chosen explicitly
before the mainnet deploy rather than defaulted to borrow's 12h. Method is
borrow's — accuracy vs smoothness, NOT attack cost (per the G2 downgrade: the
borrow window was never derived from a manipulation-cost pass, and holding
supply to a higher standard would be inconsistent).

Three metrics per candidate window W:

  staleness  — |trailing TWAR(W) − instantaneous rate|. Pure lag cost: how far
               the posted anchor sits from the rate right now.
  accuracy   — error of trailing TWAR(W) as an estimate of the FORWARD realized
               rate over each tenor. This is the base rate's actual job: the
               anchor the premium is quoted around. Worse anchor → more work for
               the premium → more band escapes.
  smoothness — hour-over-hour churn of the TWAR. Quote noise / posting churn.

Plus the decision-relevant composite: **breach rate at fixed premium**. Premiums
depend only on (u_incept, IRM, RF, tenor) — NOT on the window — so the engine is
run once per inception and the window is varied underneath it. Any breach-rate
difference is attributable to the base rate alone.

BORROW CONTROL: the same tables are produced for the borrow leg. If the metrics
reproduce 12h as borrow's optimum, the metric is validated and its verdict for
supply is defensible; if they don't, the metric is wrong, not the shipped choice.

Note on in-sampleness: the supply table is full-history, so breach rates here are
not out-of-sample (02_backtest.py is the OOS evidence). The comparison ACROSS
windows is still fair — identical premiums for every window.

Run: conda run -n kairos python research/aave/supply/v1/scripts/03_window_choice.py
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[5]
_LAMBDA = ROOT / "packages/lambdas/pricing_oracle_victory"
for p in (str(_LAMBDA), str(Path(__file__).resolve().parents[1])):
    if p not in sys.path:
        sys.path.insert(0, p)

from models import risk_premium as rp  # noqa: E402
from premium import compute_supply_risk_premium  # noqa: E402
from supply_regime import load_panel  # noqa: E402

YEAR_SEC = 365 * 24 * 3600
WINDOWS_H = [1, 3, 6, 12, 24, 48, 72, 168]
TENORS = [1, 30, 60, 90]
TABLE = Path(__file__).resolve().parents[1] / "figures/supply_mu_table.json"


def trailing_twar(idx: np.ndarray, sec: np.ndarray, w_h: int) -> np.ndarray:
    """Trailing annualized cc growth over the last w_h hours (NaN before w_h).
    Mirrors IndexBaseRateV1: ln(liveIdx / histIdx) · YEAR / windowSec."""
    out = np.full(len(idx), np.nan)
    out[w_h:] = np.log(idx[w_h:] / idx[:-w_h]) / (sec[w_h:] - sec[:-w_h]) * YEAR_SEC
    return out


def forward_rate(idx: np.ndarray, sec: np.ndarray, t_h: int) -> np.ndarray:
    """Realized annualized cc rate over the NEXT t_h hours (NaN at the tail)."""
    out = np.full(len(idx), np.nan)
    out[:-t_h] = np.log(idx[t_h:] / idx[:-t_h]) / (sec[t_h:] - sec[:-t_h]) * YEAR_SEC
    return out


def instantaneous(idx: np.ndarray, sec: np.ndarray) -> np.ndarray:
    """1h realized rate — the freshest observable proxy for 'the rate now'."""
    return trailing_twar(idx, sec, 1)


def report_leg(name: str, idx: np.ndarray, sec: np.ndarray, span: str) -> None:
    inst = instantaneous(idx, sec)
    twars = {w: trailing_twar(idx, sec, w) for w in WINDOWS_H}
    fwd = {t: forward_rate(idx, sec, t * 24) for t in TENORS}

    print(f"\n{'='*78}\n{name}  ({span})\n{'='*78}")
    print("window | staleness bp | churn bp/h |" + "".join(f"  fwd-err {t}d" for t in TENORS))
    print("       |  mean   p95  |  mean  p99 |" + "   RMSE (bp)  " * len(TENORS))
    for w in WINDOWS_H:
        tw = twars[w]
        stale = np.abs(tw - inst)
        churn = np.abs(np.diff(tw))
        row = (f"{w:>4}h  | {np.nanmean(stale)*1e4:5.0f} {np.nanquantile(stale, .95)*1e4:5.0f} "
               f"| {np.nanmean(churn)*1e4:5.0f} {np.nanquantile(churn, .99)*1e4:4.0f} |")
        for t in TENORS:
            m = ~np.isnan(tw) & ~np.isnan(fwd[t])
            rmse = np.sqrt(np.mean((fwd[t][m] - tw[m]) ** 2)) * 1e4
            row += f" {rmse:11.0f}"
        print(row)


def breach_by_window(panel: pd.DataFrame, table: dict, leg: str) -> None:
    """Breach rate at fixed premium — the decision-relevant metric.

    Run for BOTH legs: if it selects 12h for borrow, it reproduces the shipped
    choice and its verdict for supply is validated. (The staleness/churn/forward-
    error metrics above are each monotone in W, so none of them alone can.)
    """
    sec = panel["timestamp"].astype("int64").to_numpy() / 1e9
    idx_arr = panel["liquidityIndex" if leg == "supply" else "variableBorrowIndex"].astype(float).to_numpy()
    u_inc = panel["u_incept"].to_numpy()
    n = len(panel)
    max_w = max(WINDOWS_H)

    print(f"\n{'='*78}\n{leg.upper()} — breach rate at fixed premium (offer% / bid%)\n{'='*78}")
    print("window |" + "".join(f"      {t}d      " for t in TENORS) + "|  TOTAL")
    results: dict[int, dict[int, tuple]] = {w: {} for w in WINDOWS_H}

    for tenor in TENORS:
        t_h = tenor * 24
        t0s = np.arange(max_w, n - t_h)
        t0s = t0s[~np.isnan(u_inc[t0s])]

        # Premium is window-independent → compute once per inception.
        ups = np.empty(len(t0s))
        los = np.empty(len(t0s))
        for i, t0 in enumerate(t0s):
            p = panel.iloc[t0]
            if leg == "supply":
                q = compute_supply_risk_premium(
                    u_inc[t0], p["u_kink"], p["base_rate"], p["slope1"], p["slope2"],
                    p["rf"], tenor, mu_table=table,
                )
            else:
                q = rp.compute_risk_premium(
                    u_inc[t0], p["u_kink"], p["slope1"], p["slope2"],
                    tenor_days=tenor, mu_table=table,
                )
            ups[i], los[i] = q["up_premium_apy"], q["lo_premium_apy"]

        realized = (np.log(idx_arr[t0s + t_h] / idx_arr[t0s])
                    / (sec[t0s + t_h] - sec[t0s]) * YEAR_SEC)
        for w in WINDOWS_H:
            base = (np.log(idx_arr[t0s] / idx_arr[t0s - w])
                    / (sec[t0s] - sec[t0s - w]) * YEAR_SEC)
            results[w][tenor] = (
                float((realized > base + ups).mean()) * 100,
                float((realized < base - los).mean()) * 100,
            )

    totals = {w: sum(o + b for o, b in results[w].values()) for w in WINDOWS_H}
    best = min(totals, key=totals.get)
    for w in WINDOWS_H:
        row = f"{w:>4}h  |"
        for tenor in TENORS:
            o, b = results[w][tenor]
            row += f"  {o:5.1f} / {b:5.1f} "
        row += f"| {totals[w]:6.1f}" + ("  <-- min" if w == best else "")
        print(row)
    print(f"\nTOTAL = Σ(offer+bid) over tenors — lower is better. Minimum at {best}h.")


def main() -> None:
    panel = load_panel()
    sec = panel["timestamp"].astype("int64").to_numpy() / 1e9
    liq = panel["liquidityIndex"].astype(float).to_numpy()
    vbi = panel["variableBorrowIndex"].astype(float).to_numpy()
    span = f"{panel['timestamp'].iloc[0]:%Y-%m-%d} → {panel['timestamp'].iloc[-1]:%Y-%m-%d}"

    report_leg("BORROW (control — metric must reproduce the shipped 12h)", vbi, sec, span)
    report_leg("SUPPLY", liq, sec, span)

    table = json.loads(TABLE.read_text())
    table["buckets"] = {int(k): v for k, v in table["buckets"].items()}
    breach_by_window(panel, rp.load_mu_table(), "borrow")  # control
    breach_by_window(panel, table, "supply")

    # Stability check: does the verdict hold on the most recent 12 months?
    recent = panel[panel["timestamp"] >= panel["timestamp"].max() - pd.Timedelta(days=365)]
    r_sec = recent["timestamp"].astype("int64").to_numpy() / 1e9
    r_span = f"{recent['timestamp'].iloc[0]:%Y-%m-%d} → {recent['timestamp'].iloc[-1]:%Y-%m-%d}"
    report_leg("SUPPLY — last 12 months (stability check)",
               recent["liquidityIndex"].astype(float).to_numpy(), r_sec, r_span)

    print("\nOperational note: with minSpacingSec = W, on-time keeper pokes run one per W")
    print("(N=8 ring covers 7·W of history); maxLiveGapSecCap = 2·W. Longer W = fewer")
    print("pokes and more downtime tolerance; shorter W = tighter keeper SLA.")


if __name__ == "__main__":
    main()
