#!/usr/bin/env python3
"""Mechanized derivation of the rate-axis attainment lemma behind
SwapFormulas._rateEvalPoints / _foldOvershoot (the rate/fee-coupled gain
overshoot), companion to verify_entry_time_monotonicity.py.

The lemma (real arithmetic): over a rate box [rLo, rHi] at fixed other
corners, the per-member (gain - ownCap)(r) is maximized on the evaluation
set A = {rLo, rHi} U ({-MIN_RATE, +MIN_RATE} intersect (rLo, rHi)), up to
the compound concavity pad. Three legs:

  (1) cap(r) = (max(|r|, m) + u + q) * K is piecewise-linear in r with
      kinks ONLY at +-m (m = MIN_RATE): constant on [-m, m] (the |r| kink
      at 0 sits inside the flat segment), |r|-linear outside.
  (2) every straight-line PnL leg is LINEAR in r, so gain - cap is linear
      per cap segment => endpoint-attained on A exactly.
  (3) the compound accrued leg f(r) = N*((1+y)^s - 1), y = r*S/Y,
      s = elapsed/S in (0,1), is CONCAVE in r (NOT convex - the interior
      max of gain - cap is real), with |f''_y| = N*s*(1-s)*(1+y)^(s-2)
      <= N/4 for y >= 0; the chord deviation over a span dy is therefore
      <= |f''|*dy^2/8 <= N*dy^2/32 - the _rateFoldConcavityPad bound.
      NOTE the compound argument is the BASE rate only: accruedFixedLeg
      compounds baseRate via calculateCompoundAccruedFixedPayment and adds
      the fee slice N*(u+q)*E/Y linearly (base-banding: fees ride separate
      moments). That is what makes y >= 0 <=> r >= 0, so the fold's bail
      condition (compound && rLo < 0) covers the unbounded-curvature
      regime exactly. For y < 0 the (1+y)^(s-2) factor is unbounded, so
      the fold BAILS to the pre-coupling box-min-|base| cap there (barred
      for real members by E512).

Integer (Solidity) semantics add the cap's double-ceil quantization
(~N/leverage atoms) and the legs' floor wobble on top of these
real-arithmetic results - covered by _capQuantPad and guarded by the fuzz
in test-foundry/BucketCapCouplingPremise.t.sol.

Run:  pip install sympy && python3 scripts/verify_rate_axis_coupling.py
Exits non-zero if any check fails.
"""

import math
import sys

import sympy as sp

r = sp.Symbol("r", real=True)
N = sp.Symbol("N", positive=True)
S = sp.Symbol("S", positive=True)   # swapTerm
Y = sp.Symbol("Y", positive=True)   # SECONDS_IN_YEAR
E = sp.Symbol("E", positive=True)   # clamped elapsed, 0 < E <= S
u = sp.Symbol("u", nonnegative=True)  # utilFee
q = sp.Symbol("q", nonnegative=True)  # riskPremium
P = sp.Symbol("P", real=True)       # projected remaining rate
y = sp.Symbol("y", real=True)       # base growth r*S/Y (base-only compounding; fees ride linearly)
s = sp.Symbol("s", positive=True)   # elapsed fraction E/S in (0,1)

failures = []
report = []


def check(name, ok, detail=""):
    (report if ok else failures).append(f"{name}: {'OK' if ok else 'FAIL'} {detail}")


# (2) straight-line legs: second derivative in r is identically zero -------
straight_accrued = N * (r + u + q) * E / Y          # accruedFixedLeg straight branch
straight_remaining = N * (r + u + q) * (S - E) / Y  # calculateSwapPayment remaining
float_leg = N * P * (S - E) / Y                     # remaining float (r-independent)
for name, leg in (
    ("straight accrued leg linear in r", straight_accrued),
    ("straight remaining leg linear in r", straight_remaining),
    ("float leg r-independent", float_leg),
):
    check(name, sp.simplify(sp.diff(leg, r, 2)) == 0)

# (1) cap kink structure: piecewise-linear, kinks only at +-m --------------
# cap(r)/K = max(|r|, m) + u + q. On each of (-inf,-m], [-m,m], [m,inf) the
# second derivative vanishes and the piece is linear; at r=0 (inside the
# flat piece) there is NO kink because the max() has already floored |r|.
m_val = 1e-4  # MIN_RATE in rate units (1e14 / 1e18)


def cap_unit(rv: float) -> float:
    return max(abs(rv), m_val)


for name, seg in (
    ("cap linear on (-inf, -m]", (-0.5, -m_val)),
    ("cap constant on [-m, m] (no kink at 0)", (-m_val, m_val)),
    ("cap linear on [m, inf)", (m_val, 0.5)),
):
    a, b = seg
    # second difference == 0 across the segment => linear there
    ok = True
    for k in range(1, 40):
        x0 = a + (b - a) * (k - 1) / 40
        x1 = a + (b - a) * k / 40
        x2 = a + (b - a) * (k + 1) / 40
        d2 = cap_unit(x0) - 2 * cap_unit(x1) + cap_unit(x2)
        if abs(d2) > 1e-15:
            ok = False
            break
    check(name, ok)

# genuine kinks at +-m: one-sided slopes differ
for name, pt in (("cap kink at -m", -m_val), ("cap kink at +m", m_val)):
    h = m_val / 8
    left = (cap_unit(pt) - cap_unit(pt - h)) / h
    right = (cap_unit(pt + h) - cap_unit(pt)) / h
    check(name, abs(left - right) > 0.5)

# (3) compound accrued leg: concavity + curvature bound + chord deviation --
f = N * ((1 + y) ** s - 1)
f_yy = sp.diff(f, y, 2)
check(
    "compound leg CONCAVE in y for s in (0,1), y > -1",
    sp.simplify(f_yy - N * s * (s - 1) * (1 + y) ** (s - 2)) == 0
    and bool(sp.ask(sp.Q.negative(s * (s - 1)), sp.Q.positive(s) & sp.Q.is_true(s < 1)) is not False),
    detail="f_yy = N*s*(s-1)*(1+y)^(s-2); s*(s-1) < 0 on (0,1), (1+y)^(s-2) > 0",
)

# |f_yy| <= N/4 for y >= 0: s*(1-s) <= 1/4 and (1+y)^(s-2) <= 1 (s-2 < 0).
smax = sp.maximum(s * (1 - s), s, sp.Interval(0, 1))
check("s*(1-s) maximum is 1/4", sp.simplify(smax - sp.Rational(1, 4)) == 0)
grid_ok = True
worst = 0.0
for si in [0.01, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99]:
    for yi in [0.0, 1e-4, 1e-2, 0.1, 0.5, 1.0, 3.0]:
        val = si * (1 - si) * (1 + yi) ** (si - 2)
        worst = max(worst, val)
        if val > 0.25 + 1e-12:
            grid_ok = False
check("|f_yy| <= N/4 on y >= 0 grid", grid_ok, detail=f"max |f_yy|/N = {worst:.6f}")

# chord deviation of the concave leg over a span dy is <= N*dy^2/32:
# standard bound max(f - secant) <= max|f''| * dy^2 / 8 <= (N/4) * dy^2 / 8.
dev_ok = True
worst_ratio = 0.0
for si in [0.05, 0.25, 0.5, 0.75, 0.95]:
    for y1 in [0.0, 0.01, 0.1, 0.5]:
        for dy in [1e-3, 1e-2, 0.05, 0.2]:
            y2 = y1 + dy
            f1 = (1 + y1) ** si - 1
            f2 = (1 + y2) ** si - 1
            max_dev = 0.0
            for k in range(1, 200):
                yk = y1 + dy * k / 200
                sec = f1 + (f2 - f1) * (yk - y1) / dy
                max_dev = max(max_dev, ((1 + yk) ** si - 1) - sec)
            bound = dy * dy / 32
            worst_ratio = max(worst_ratio, max_dev / bound if bound else 0.0)
            if max_dev > bound * (1 + 1e-9):
                dev_ok = False
check(
    "chord deviation <= N*dy^2/32 for y >= 0",
    dev_ok,
    detail=f"worst observed deviation/bound = {worst_ratio:.4f}",
)

# y < 0 escape: (1+y)^(s-2) blows up as y -> -1, so no uniform curvature
# bound exists — this is WHY the fold bails there rather than padding.
blowup = 0.5 * (1 - 0.5) * (1 + (-0.9)) ** (0.5 - 2)
check("y < 0 has no uniform curvature bound (bail regime)", blowup > 0.25, detail=f"|f_yy|/N at y=-0.9, s=0.5: {blowup:.2f}")

print("\n".join(report))
if failures:
    print("\n".join(failures), file=sys.stderr)
    sys.exit(1)
print("all rate-axis coupling checks passed")
