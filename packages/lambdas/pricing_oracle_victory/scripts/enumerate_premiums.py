#!/usr/bin/env python3
"""
Enumerate all (bucket × tenor) risk premiums for fixed IRM parameters.

Since s_below = r1/u_kink and s_above = r2/(1-u_kink) are constants given
the IRM, the premium for each (bucket, tenor) cell is a single number —
not a range. This script prints the full 8×5 grid.

Usage:
    python scripts/enumerate_premiums.py
    python scripts/enumerate_premiums.py --u-kink 0.92 --slope1 0.04 --slope2 0.10

Defaults match current Aave V3 USDC mainnet IRM (as of 2026-05-09).
Plug in alternative IRM values to see how premiums shift after a gov change.
"""
from __future__ import annotations

import argparse
import math
import sys
from pathlib import Path

LAMBDA_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(LAMBDA_DIR))

from models.risk_premium import (
    B_LABELS, _reachable, compute_risk_premiums, load_premium_table,
)


def premium_for_cell(cell: dict, s_below: float, s_above: float) -> tuple[float, float]:
    """Return (up_apy, lo_apy) — full premium at this cell's anchor, including
    the regime add-on. Matches what `compute_risk_premium` outputs at the
    cell's anchor x_norm."""
    up_apr = (
        s_below * max(0.0,  cell["d_util_below_hi"])
        + s_above * max(0.0, cell["d_util_above_hi"])
        + max(0.0, cell.get("regime_up", 0.0))
    )
    lo_apr = (
        s_below * max(0.0, -cell["d_util_below_lo"])
        + s_above * max(0.0, -cell["d_util_above_lo"])
        + max(0.0, cell.get("regime_down", 0.0))
    )
    return math.exp(up_apr) - 1.0, math.exp(lo_apr) - 1.0


def regime_for_cell(cell: dict) -> tuple[float, float]:
    """Return (regime_pos_apy, regime_neg_apy) — the regime contribution alone."""
    pos = max(0.0, cell.get("regime_up", 0.0))
    neg = max(0.0, cell.get("regime_down", 0.0))
    return math.exp(pos) - 1.0, math.exp(neg) - 1.0


def main():
    p = argparse.ArgumentParser(description=__doc__.strip())
    p.add_argument("--u-kink", type=float, default=0.92)
    p.add_argument("--slope1", type=float, default=0.04)
    p.add_argument("--slope2", type=float, default=0.10)
    p.add_argument(
        "--max-rate-change", type=float, default=0.01,
        help="Contract maxRateChangeWad in absolute APY (default 0.01 = 1%%, "
             "matches aave_usdc deploy)",
    )
    p.add_argument(
        "--sweep", action="store_true",
        help="Print the smoothed premium curve at fine x_norm steps "
             "(shows how the interpolated lookup transitions across bucket "
             "boundaries — useful for confirming no cliffs).",
    )
    p.add_argument(
        "--sweep-step", type=float, default=0.025,
        help="x_norm step size for --sweep (default 0.025 = 2.5%%)",
    )
    args = p.parse_args()

    s_below = args.slope1 / args.u_kink
    s_above = args.slope2 / (1.0 - args.u_kink)

    mu = load_premium_table()
    tenors = sorted(int(t) for t in mu["buckets"].keys())
    # The engine bounds each lookup to the range reachable from the inception
    # state (`_reachable`); apply the same bound at each cell's own anchor so the
    # grid matches `compute_risk_premium` there.
    for t in tenors:
        for label in B_LABELS:
            cell = mu["buckets"][t][label]
            if not cell["n"]:
                continue
            x = cell["state_norm_mean"]
            u_anchor = args.u_kink + x * ((1.0 - args.u_kink) if x >= 0 else args.u_kink)
            mu["buckets"][t][label] = {**cell, **_reachable(cell, u_anchor, args.u_kink)}

    print(f"IRM:  u_kink={args.u_kink:.4f}  "
          f"slope1={args.slope1*100:.2f}%  slope2={args.slope2*100:.2f}%")
    print(f"      s_below = r1/u_kink     = {s_below:.4f}")
    print(f"      s_above = r2/(1-u_kink) = {s_above:.4f}")
    print(f"premium table: {mu.get('content_hash', 'n/a')[:24]}..  "
          f"calibrated_at={mu.get('calibrated_at', 'n/a')[:10]}")
    print()

    # ── up_premium grid ──
    print("UP PREMIUM (% APY)  —  fixed_offer = baseRate + up")
    hdr = "  " + " ".join(f"{t:>3}d" for t in tenors)
    print(f"  {'bucket':<11}" + "  " + " ".join(f"{t:>6}d" for t in tenors))
    print(f"  {'-'*11}" + "  " + " ".join(["-"*7] * len(tenors)))
    for label in B_LABELS:
        row = [f"{label:<11}"]
        for t in tenors:
            cell = mu["buckets"][t][label]
            up, _ = premium_for_cell(cell, s_below, s_above)
            row.append(f"{up*100:>6.3f}%" if cell["n"] else f"{'—':>7}")
        print("  " + "  ".join(row))
    print()

    # ── lo_premium grid ──
    print("LO PREMIUM (% APY)  —  fixed_bid = baseRate − lo")
    print(f"  {'bucket':<11}" + "  " + " ".join(f"{t:>6}d" for t in tenors))
    print(f"  {'-'*11}" + "  " + " ".join(["-"*7] * len(tenors)))
    for label in B_LABELS:
        row = [f"{label:<11}"]
        for t in tenors:
            cell = mu["buckets"][t][label]
            _, lo = premium_for_cell(cell, s_below, s_above)
            row.append(f"{lo*100:>6.3f}%" if cell["n"] else f"{'—':>7}")
        print("  " + "  ".join(row))
    print()

    # ── spread grid (up + lo) ──
    print("SPREAD = up + lo  (% APY)  —  offer − bid")
    print(f"  {'bucket':<11}" + "  " + " ".join(f"{t:>6}d" for t in tenors))
    print(f"  {'-'*11}" + "  " + " ".join(["-"*7] * len(tenors)))
    for label in B_LABELS:
        row = [f"{label:<11}"]
        for t in tenors:
            cell = mu["buckets"][t][label]
            up, lo = premium_for_cell(cell, s_below, s_above)
            row.append(f"{(up+lo)*100:>6.3f}%" if cell["n"] else f"{'—':>7}")
        print("  " + "  ".join(row))
    print()

    # ── regime-only breakdown (pos → up, neg → lo) ──
    print("REGIME PREMIUM ONLY (% APY)  —  pos to up_apy / neg to lo_apy")
    print(f"  {'bucket':<11}" + "  " + " ".join(f"{t:>13}d" for t in tenors))
    print(f"  {'-'*11}" + "  " + " ".join(["-"*14] * len(tenors)))
    for label in B_LABELS:
        row = [f"{label:<11}"]
        for t in tenors:
            cell = mu["buckets"][t][label]
            if not cell["n"]:
                row.append(f"{'—':>14}")
                continue
            pos, neg = regime_for_cell(cell)
            row.append(f"+{pos*100:5.3f}%/-{neg*100:5.3f}%")
        print("  " + "  ".join(row))
    print()

    # ── adjacent-bucket transition deltas (offends maxRateChangeWad?) ──
    cap_pct = args.max_rate_change * 100
    print(
        f"ADJACENT-BUCKET TRANSITIONS  |Δ| in % APY  —  ⚠ if > maxRateChangeWad={cap_pct:.2f}%"
    )
    print(
        f"Post-to-post deltas with constant IRM only arise at bucket boundary "
        f"crossings. Contract reverts with RateChangeTooLarge if any tenor's "
        f"up or lo moves more than the cap in one post.\n"
    )
    print(f"  {'transition':<26}  {'side':<3}  " + " ".join(f"{t:>6}d" for t in tenors))
    print(f"  {'-'*26}  {'-'*3}  " + " ".join(["-"*7] * len(tenors)))
    for a, b in zip(B_LABELS, B_LABELS[1:]):
        for side in ("up", "lo"):
            cells_a = [mu["buckets"][t][a] for t in tenors]
            cells_b = [mu["buckets"][t][b] for t in tenors]
            deltas = []
            for ca, cb in zip(cells_a, cells_b):
                if not ca["n"] or not cb["n"]:
                    deltas.append("    —  ")
                    continue
                up_a, lo_a = premium_for_cell(ca, s_below, s_above)
                up_b, lo_b = premium_for_cell(cb, s_below, s_above)
                d = abs(up_a - up_b) if side == "up" else abs(lo_a - lo_b)
                flag = "⚠" if d > args.max_rate_change else " "
                deltas.append(f"{d*100:>5.3f}%{flag}")
            label = f"{a} → {b}"
            print(f"  {label:<26}  {side:<3}  " + " ".join(deltas))

    if args.sweep:
        print()
        print(
            f"SMOOTHED SWEEP (Δ x_norm = {args.sweep_step*100:.2g}%) — "
            f"up%/lo% APY per tenor"
        )
        hdr = "  " + "  ".join(f"{t:>4}d up/lo" for t in tenors)
        print(f"  {'x_norm':>7}  {'u_incept':>8}" + hdr)
        print(f"  {'-'*7}  {'-'*8}  " + "  ".join(["-"*11] * len(tenors)))
        x = -0.60
        while x <= 0.60 + 1e-9:
            u = (
                args.u_kink + x * (1 - args.u_kink)
                if x >= 0
                else args.u_kink + x * args.u_kink
            )
            if 0 < u < 1:
                quotes = compute_risk_premiums(
                    u_incept=u, u_kink=args.u_kink,
                    r1=args.slope1, r2=args.slope2, premium_table=mu,
                )
                cells = "  ".join(
                    f"{q['up_premium_apy']*100:>4.2f}/{q['lo_premium_apy']*100:>4.2f}"
                    for q in quotes
                )
                print(f"  {x:+.4f}  {u:.4f}    {cells}")
            x += args.sweep_step


if __name__ == "__main__":
    main()
