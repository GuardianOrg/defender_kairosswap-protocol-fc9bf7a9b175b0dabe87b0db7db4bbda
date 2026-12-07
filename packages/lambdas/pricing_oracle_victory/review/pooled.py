"""§6 re-measured with the duration-weighted budget applied.

Every break-even in GATE.md §6 charges a tenor against its OWN pool. Production
does not: `charges_by_tenor` pools every Kairos market one manipulation pays off in
into D = Sum(C*mult/T) and charges each tenor against D*T. This measures what that
does, over the market sets we might actually deploy.

Threat layer (edge, cost, u*) is unchanged from gate_output.py — pooling touches only
the collateral the charge is sized against.
"""
import pathlib
import sys

_LAM = pathlib.Path(__file__).resolve().parents[1]
_REPO = pathlib.Path(__file__).resolve().parents[4]

import pandas as pd

LAM = _LAM
PANEL = _REPO / ("research/data/aave/mainnet/usdc/"
             "derived/panel_1h.parquet")
sys.path.insert(0, str(LAM))

from models.risk_premium import (  # noqa: E402
    cc_to_rate, compute_risk_premium, load_premium_table,
)
from models.settlement_gate import (  # noqa: E402

    _LEVELS, YEAR_DAYS, breakeven_pool_collateral, surcharge,
)

SCALE = 1e6
row = pd.read_parquet(PANEL).iloc[-1]
B = float(row["total_variable_debt"]) / SCALE
AL = float(row["available_liquidity"]) / SCALE
S = B + AL
KINK, R0 = float(row["u_kink"]), float(row["base_rate"])
S1, S2, RF = float(row["slope1"]), float(row["slope2"]), float(row["reserve_factor"])
U0 = B / S

r_borrow = lambda u: R0 + (S1 / KINK) * min(u, KINK) + (S2 / (1 - KINK)) * max(u - KINK, 0.0)
r_supply = lambda u: r_borrow(u) * u * (1.0 - RF)
BASE_CC = r_borrow(U0)
TABLE = load_premium_table(LAM / "models" / "premium_table_aave_mainnet_usdc.json")


def money(v):
    if v == float("inf"):
        return "never"
    if v == 0.0:
        return "$0"
    for unit, div in (("bn", 1e9), ("M", 1e6), ("k", 1e3)):
        if abs(v) >= div:
            return f"${v / div:,.1f}{unit}"
    return f"${v:,.0f}"


def threat(d):
    base_charged = cc_to_rate(BASE_CC, d)
    q = compute_risk_premium(round(U0, 4), KINK, S1, S2, tenor_days=d,
                             premium_table=TABLE, base_rate=base_charged,
                             base_compounded=True)
    offer, bid_cc, years = base_charged + q["up_premium_apy"], BASE_CC - q["lo_premium_apy"], d / YEAR_DAYS
    best = {"spike": None, "crash": None}
    for u in _LEVELS:
        if u > U0:
            x = S * (u - U0)
            if not (0.0 < x <= AL):
                continue
            c = x * (cc_to_rate(r_borrow(u), d) - cc_to_rate(r_borrow(U0), d)) * years
        elif u < U0:
            x = B / u - S
            if x <= 0.0:
                continue
            c = x * (cc_to_rate(r_supply(U0), d) - cc_to_rate(r_supply(u), d)) * years
        else:
            continue
        settle_cc = r_borrow(u)
        for key, edge, base in (("spike", cc_to_rate(settle_cc, d) - offer, base_charged),
                                ("crash", bid_cc - settle_cc, BASE_CC)):
            if edge <= 0.0:
                continue
            n = (c / (edge * years)) if c > 0.0 else 0.0
            if best[key] is None or n < best[key]["n"]:
                best[key] = {"u": u, "edge": edge, "cost": c, "n": n, "base": base,
                             "be": breakeven_pool_collateral(edge, c, base)}
    return best


ALL = (1, 30, 60, 90, 180, 365)
TH = {d: threat(d) for d in ALL}

SETS = {
    "30/60/90 only":        (30, 60, 90),
    "+ 1d":                 (1, 30, 60, 90),
    "+ 180/365":            (30, 60, 90, 180, 365),
    "all six (config.json)": ALL,
}

print(f"Aave mainnet USDC @ {row['timestamp']:%Y-%m-%d}  u={U0:.4f}  "
      f"supply {money(S)}  borrow {money(B)}  available {money(AL)}")
print("\nEqual collateral C in every market on a side. D = C*Sum(1/T); tenor T is")
print("charged against D*T, i.e. C * T * Sum(1/T) — the POOLING FACTOR below.\n")

print("=== 1. Pooling factor: how many times its own collateral each tenor faces ===")
print(f"    {'deployed set':<22} " + "  ".join(f"{d:>5}d" for d in ALL))
for name, tenors in SETS.items():
    inv = sum(1.0 / t for t in tenors)
    cells = [f"{t * inv:>6.1f}x" if t in tenors else f"{'—':>6} " for t in ALL]
    print(f"    {name:<22} " + " ".join(cells))

print("\n=== 2. Break-even collateral PER MARKET (spike side) ===")
print("    the C at which that tenor's surcharge leaves zero\n")
print(f"    {'deployed set':<22} " + "  ".join(f"{d:>7}d" for d in ALL))
for name, tenors in SETS.items():
    inv = sum(1.0 / t for t in tenors)
    cells = []
    for t in ALL:
        if t not in tenors:
            cells.append(f"{'—':>8}")
            continue
        cells.append(f"{money(TH[t]['spike']['be'] / (t * inv)):>8}")
    print(f"    {name:<22} " + " ".join(cells))
print(f"\n    single-pool (GATE.md §6):  " +
      " ".join(f"{money(TH[t]['spike']['be']):>8}" for t in ALL))

print("\n=== 3. The charge at plausible launch depths (spike, bp) ===")
for name, tenors in (("30/60/90 only", (30, 60, 90)), ("+ 1d", (1, 30, 60, 90))):
    inv = sum(1.0 / t for t in tenors)
    print(f"\n    {name}")
    print(f"    {'C per market':>13} " + "  ".join(f"{d:>7}d" for d in tenors))
    for C in (5e4, 1e5, 3e5, 1e6, 5e6):
        cells = []
        for t in tenors:
            w = TH[t]["spike"]
            cells.append(f"{surcharge(w['edge'], w['cost'], C * t * inv, w['base']) * 1e4:>8.1f}")
        print(f"    {money(C):>13} " + " ".join(cells))
    print(f"    {'(edge, i.e. cap)':>13} " +
          " ".join(f"{TH[t]['spike']['edge'] * 1e4:>8.1f}" for t in tenors))

print("\n=== 4. What 1d costs the other tenors ===")
base = (30, 60, 90)
inv_b, inv_1 = sum(1.0 / t for t in base), sum(1.0 / t for t in (1,) + base)
for C in (1e5, 1e6):
    print(f"\n    C = {money(C)} per market")
    for t in base:
        w = TH[t]["spike"]
        a = surcharge(w["edge"], w["cost"], C * t * inv_b, w["base"]) * 1e4
        b = surcharge(w["edge"], w["cost"], C * t * inv_1, w["base"]) * 1e4
        print(f"      {t:>3}d  without 1d {a:>7.1f}bp   with 1d {b:>7.1f}bp   "
              f"(cap {w['edge'] * 1e4:.1f}bp)")
