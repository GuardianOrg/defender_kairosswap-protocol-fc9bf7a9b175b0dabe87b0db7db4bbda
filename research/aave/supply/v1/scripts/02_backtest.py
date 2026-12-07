"""Temporal-holdout backtest of the supply premium engine — with a borrow control.

Calibrate everything on data BEFORE --cutoff (borrow μ via the production
calibration; supply regime via the whole-map wedge on the truncated panel), then
on held-out inceptions quote both markets and count band escapes:

    offer breach — realized floating leg > baseRate_TWAR + up_premium
                   (the house sold fixed too cheap)
    bid breach   — realized floating leg < baseRate_TWAR − lo_premium
                   (the house paid fixed too much)

baseRate_TWAR is the 12h trailing index growth at inception — the same object
IndexBaseRateV1 reads on-chain. Realized floating = ln(idx[t0+T]/idx[t0])
annualized. Everything is cc-APR space, both markets identically, so the borrow
row is a like-for-like control: it shows what breach rates the SHIPPED model
produces under this exact harness, which is the standard the supply engine has
to match. Hourly inceptions overlap — breach rates describe window population,
episode-clustering caveat as in μ calibration.

Usage: conda run -n kairos python research/aave/supply/v1/scripts/02_backtest.py [--cutoff 2026-01-01]
"""
from __future__ import annotations

import argparse
import copy
import sys
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[5]
_LAMBDA = ROOT / "packages/lambdas/pricing_oracle_victory"
CACHE = ROOT / "research/aave/v1/cache"
for p in (str(_LAMBDA), str(Path(__file__).resolve().parents[1])):
    if p not in sys.path:
        sys.path.insert(0, p)

from models import calibrate_mu as cal  # noqa: E402
from models import risk_premium as rp  # noqa: E402
from premium import compute_supply_risk_premium  # noqa: E402
from supply_regime import compute_supply_regime, load_panel  # noqa: E402

YEAR_SEC = 365 * 24 * 3600
TENORS = [1, 30, 60, 90]
TWAR_H = 12


def _int_keys(table: dict) -> dict:
    table["buckets"] = {int(k): v for k, v in table["buckets"].items()}
    return table


def build_holdout_tables(cutoff: str):
    """Borrow μ table calibrated pre-cutoff (production code) + supply variant
    (same μ cells, supply-space regime from the pre-cutoff panel)."""
    borrow = _int_keys(cal.calibrate(
        CACHE / "aave_v3_usdc_mainnet_variable_borrow_index.csv",
        CACHE / "aave_v3_usdc_mainnet_utilization.csv",
        CACHE / "irm_regimes_full.csv",
        cutoff=cutoff,
    ))
    panel_pre = load_panel()
    panel_pre = panel_pre[panel_pre["timestamp"] < pd.Timestamp(cutoff, tz="UTC")]
    supply_regime = compute_supply_regime(panel_pre.reset_index(drop=True), TENORS)

    supply = copy.deepcopy(borrow)
    for t in TENORS:
        for label, cell in supply["buckets"][t].items():
            if "regime_pos" in cell:
                s = supply_regime[str(t)][label]
                cell["regime_pos"], cell["regime_neg"] = s["pos"], s["neg"]
    return borrow, supply


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--cutoff", default="2026-01-01")
    args = ap.parse_args()

    borrow_table, supply_table = build_holdout_tables(args.cutoff)
    panel = load_panel()
    ts = panel["timestamp"].to_numpy()
    sec = panel["timestamp"].astype("int64").to_numpy() / 1e9
    liq = panel["liquidityIndex"].astype(float).to_numpy()
    vbi = panel["variableBorrowIndex"].astype(float).to_numpy()
    u_inc = panel["u_incept"].to_numpy()
    n = len(panel)

    cut = int((panel["timestamp"] < pd.Timestamp(args.cutoff, tz="UTC")).sum())
    print(f"cutoff {args.cutoff}: calibration rows < {cut}, held-out inceptions ≥ {cut}\n")
    print("market | tenor |     n | offer-breach | bid-breach | mean up | mean lo")

    for tenor in TENORS:
        T_h = tenor * 24
        t0s = np.arange(max(cut, TWAR_H), n - T_h)
        t0s = t0s[~np.isnan(u_inc[t0s])]
        rows = {"supply": [], "borrow": []}
        for t0 in t0s:
            p = panel.iloc[t0]
            uk, r0, s1, s2, rf = (p["u_kink"], p["base_rate"], p["slope1"],
                                  p["slope2"], p["rf"])
            for market, idx in (("supply", liq), ("borrow", vbi)):
                base = np.log(idx[t0] / idx[t0 - TWAR_H]) / (sec[t0] - sec[t0 - TWAR_H]) * YEAR_SEC
                realized = np.log(idx[t0 + T_h] / idx[t0]) / (sec[t0 + T_h] - sec[t0]) * YEAR_SEC
                if market == "supply":
                    q = compute_supply_risk_premium(
                        u_inc[t0], uk, r0, s1, s2, rf, tenor, mu_table=supply_table)
                else:
                    q = rp.compute_risk_premium(
                        u_inc[t0], uk, s1, s2, tenor_days=tenor, mu_table=borrow_table)
                up, lo = q["up_premium_apy"], q["lo_premium_apy"]
                rows[market].append((realized > base + up, realized < base - lo, up, lo))

        for market in ("supply", "borrow"):
            a = np.array(rows[market], dtype=float)
            print(f"{market:>6} | {tenor:>4}d | {len(a):>5} | "
                  f"{a[:,0].mean()*100:11.2f}% | {a[:,1].mean()*100:9.2f}% | "
                  f"{a[:,2].mean()*100:6.2f}% | {a[:,3].mean()*100:6.2f}%")
        print()


if __name__ == "__main__":
    main()
