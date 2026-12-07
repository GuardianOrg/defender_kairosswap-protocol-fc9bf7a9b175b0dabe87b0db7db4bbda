"""B — does the partial-hold proof survive Morpho's ratchet?

GATE.md §4 proves the attacker's best hold is the FULL TERM, and states its own limit:
the proof needs carry FLAT over the hold, which is true on Aave's fixed curve and
false on Morpho, whose anchor ratchets underneath a held level.

Morpho's ratchet has a property Aave's curve does not: when the attacker RELEASES, err
returns to its honest value, and the anchor does not spring back — it continues drifting
from wherever the hold left it. So a short hold buys a PERMANENT elevation for the rest
of the term. That is the mechanism that could break the proof, and it points the wrong
way for us.

Model. Attacker holds err = e for H of T years, then releases to the honest err0:

    attack:  seg1 = (yr0, e,   H)      -> avg1, yr1 = clip(yr0 * exp(LAMBDA*e*H))
             seg2 = (yr1, err0, T-H)   -> avg2
             avg_attack = (avg1*H + avg2*(T-H)) / T
    honest:  seg  = (yr0, err0, T)     -> avg_honest

    profit(N,H) = N*T*(avg_attack - avg_honest - P)/YEAR - cost(H)
    N*(H)       = cost(H)*YEAR / (T*(delta(H) - P))

cost(H) is §10's price impact over the hold only: X*(P_H(e) - P_H(err0))*H.

Everything runs through the SHIPPED persistence functions.
"""
import pathlib
import sys

_LAM = pathlib.Path(__file__).resolve().parents[1]
_REPO = pathlib.Path(__file__).resolve().parents[4]

import pandas as pd

LAM = _LAM
PANEL = _REPO / ("research/data/morpho/mainnet/"
             "cbbtc-usdc/derived/panel_1h.parquet")
sys.path.insert(0, str(LAM))

from adapters.morpho.persistence import (  # noqa: E402
    LAMBDA_IRM, MAX_RATE_AT_TARGET, MIN_RATE_AT_TARGET, avg_anchor, f_curve,
)

import math  # noqa: E402


TARGET_UTIL = 0.9
YEAR = 365.0

row = pd.read_parquet(PANEL).iloc[-1]
cols = {c.lower(): c for c in row.index}
print("panel columns:", sorted(row.index)[:24])


def err_of(u):
    return (u - TARGET_UTIL) / (1 - TARGET_UTIL) if u > TARGET_UTIL else (u - TARGET_UTIL) / TARGET_UTIL


def anchor_end(yr, err, t):
    if t <= 0:
        return yr
    return min(max(yr * math.exp(LAMBDA_IRM * err * t), MIN_RATE_AT_TARGET), MAX_RATE_AT_TARGET)


def seg_avg(yr, err, t):
    """Average CC rate over a segment of length t held at err, starting anchor yr."""
    return f_curve(err) * avg_anchor(yr, err, t) if t > 0 else f_curve(err) * yr


def paths(yr0, err0, e, H, T):
    """(avg rate over T with a hold of H, avg rate over T honest)."""
    a1 = seg_avg(yr0, e, H)
    yr1 = anchor_end(yr0, e, H)
    a2 = seg_avg(yr1, err0, T - H)
    return (a1 * H + a2 * (T - H)) / T, seg_avg(yr0, err0, T)


SECONDS_YEAR = 31_536_000
YR0 = float(row["rateAtTarget"]) * SECONDS_YEAR / 1e18      # tgt_cc, per-year CC
U0 = float(row["utilization"])
S = float(row["totalSupplyAssets"]) / 1e6
B = float(row["totalBorrowAssets"]) / 1e6
AL = S - B
ERR0 = err_of(U0)

print(f"\nMorpho cbBTC/USDC @ {row['timestamp']}  u={U0:.4f}  err0={ERR0:+.4f}  "
      f"tgt_cc={YR0*100:.2f}%  supply ${S/1e6:.1f}M  borrow ${B/1e6:.1f}M  avail ${AL/1e6:.1f}M")


def cost_over(e, H):
    """Price impact over the HOLD only: X * (avg rate at e - avg rate at err0) * H."""
    u = TARGET_UTIL + e * (1 - TARGET_UTIL) if e >= 0 else TARGET_UTIL + e * TARGET_UTIL
    x = S * (u - U0)
    if not (0.0 < x <= AL):
        return None, None
    return x * (seg_avg(YR0, e, H) - seg_avg(YR0, ERR0, H)) * H, x


def n_star(e, H, T, P):
    c, x = cost_over(e, H)
    if c is None or c <= 0:
        return None
    a, h = paths(YR0, ERR0, e, H, T)
    gain = a - h
    denom = T * (gain - P)
    return (c / denom) if denom > 0 else float("inf")


print("\n=== 1. Does a SHORTER hold need more notional, as on Aave? ===")
print("    N*(H) — break-even notional. Aave: strictly increasing as H shrinks.\n")
for Td in (30, 90):
    T = Td / YEAR
    for e in (0.2, 0.5, 1.0):
        P = 0.0120          # ~120bp premium already charged, the term T*P in the proof
        cells = []
        for frac in (1.0, 0.75, 0.5, 0.25, 0.1, 0.05):
            n = n_star(e, T * frac, T, P)
            cells.append("  n/a  " if n is None else
                         ("  inf  " if n == float("inf") else f"{n/1e6:7.1f}M"))
        print(f"    {Td:>3}d  err={e:>4.1f}  H/T = " +
              "  ".join(f"{f:.0%}" for f in (1.0, 0.75, 0.5, 0.25, 0.1, 0.05)))
        print(f"                       " + " ".join(cells))

print("\n=== 2. The mechanism: what a hold leaves behind ===")
T = 30 / YEAR
for e in (0.2, 0.5, 1.0):
    print(f"\n    err={e:.1f}, 30d term")
    for frac in (1.0, 0.5, 0.25, 0.1):
        H = T * frac
        a, h = paths(YR0, ERR0, e, H, T)
        c, x = cost_over(e, H)
        print(f"      hold {frac:>5.0%} of term:  term-avg rate {a*100:6.2f}% vs "
              f"honest {h*100:5.2f}%  (+{(a-h)*1e4:6.1f}bp)   carry "
              f"${c/1e3:8.1f}k  on ${x/1e6:.0f}M")


print("\n=== 3. The gate's optimum (H=T) vs the attacker's true optimum (any H) ===")
print("    The gate always calls cost_to_hold with days = the whole tenor.\n")
LEVELS = [0.02 + 0.98 * i / 244 for i in range(245)]
ERRS = sorted({err_of(u) for u in LEVELS if u > U0})
FRACS = [i / 200 for i in range(1, 201)]

print(f"    {'tenor':>5} {'gate N* (H=T)':>15} {'best e':>7} | "
      f"{'true N*':>10} {'best e':>7} {'best H/T':>9} | {'undercharge':>11}")
for Td in (1, 30, 60, 90, 180, 365):
    T = Td / YEAR
    P = 0.0120
    gate = min((n for e in ERRS if (n := n_star(e, T, T, P)) is not None), default=None)
    gate_e = min(((n, e) for e in ERRS if (n := n_star(e, T, T, P)) is not None),
                 default=(None, None))[1]
    best = (float("inf"), None, None)
    for e in ERRS:
        for f in FRACS:
            n = n_star(e, T * f, T, P)
            if n is not None and n < best[0]:
                best = (n, e, f)
    if gate is None or best[1] is None:
        print(f"    {Td:>4}d  (no attack pays)")
        continue
    print(f"    {Td:>4}d {gate/1e6:>14.1f}M {gate_e:>7.2f} | {best[0]/1e6:>9.1f}M "
          f"{best[1]:>7.2f} {best[2]:>8.0%} | {gate/best[0]:>10.1f}x")

print("\n=== 4. Control: the same sweep on Aave's FIXED curve ===")
print("    The proof says N*(H) must rise monotonically as H shrinks.\n")
AP = _REPO / ("research/data/aave/mainnet/usdc/"
          "derived/panel_1h.parquet")
a = pd.read_parquet(AP).iloc[-1]
aB, aAL = float(a["total_variable_debt"]) / 1e6, float(a["available_liquidity"]) / 1e6
aS = aB + aAL
aK, aR0 = float(a["u_kink"]), float(a["base_rate"])
aS1, aS2 = float(a["slope1"]), float(a["slope2"])
aU0 = aB / aS
a_rb = lambda u: aR0 + (aS1 / aK) * min(u, aK) + (aS2 / (1 - aK)) * max(u - aK, 0.0)

for Td in (30, 90):
    T = Td / YEAR
    P = 0.0120
    for u in (0.94, 0.97):
        x = aS * (u - aU0)
        d = a_rb(u) - a_rb(aU0)
        cells = []
        for f in (1.0, 0.5, 0.25, 0.1):
            H = T * f
            gain = d * f                       # fixed curve: elevation only while held
            den = T * (gain - P)
            cost = x * d * H
            cells.append("  inf  " if den <= 0 else f"{cost/den/1e6:7.1f}M")
        print(f"    {Td:>3}d u*={u:.2f}   H/T 100%/50%/25%/10%: " + " ".join(cells))
