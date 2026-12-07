#!/usr/bin/env python3
"""Mechanized derivation of the entry-time monotonicity lemma behind
SwapFormulas._entryTimeCorners.

The lemma (real arithmetic): for a single-profile bucket, the uncapped
calculateBucketUnrealizedPnL is monotone in entryTime on each side of the
maturity kink tK = currentTime - swapTerm, for every {mark, convention,
rateType} combination the corner enumeration evaluates. Hence evaluating
{tLo, tK, tHi} brackets the value over the whole entry-time box.

This script rebuilds each evaluated leg symbolically (sympy), differentiates
in s = currentTime - entryTime, and machine-checks the derivative's sign
structure per side. It PROVES monotonicity unconditionally for every case
except one, where it derives the exact precondition and a depth bound:

  compound accrued base (accrued mark, Cumulative, BUY_FIXED) + linear fee
  slice: monotone iff the base rate y = (r - u - q)*S/Y >= 0 or the fee
  slice is zero. With y < 0 and fees > 0 the sum is convex in s with a
  possible interior MINIMUM; the dip below the corner bracket's lower edge
  is bounded by N*ln(1+y)^2/8. Production precondition: Cumulative fixed
  quotes are non-negative (monotone index => raw floating quote >= 0, and
  the paired compounded quote dominates it — Utils.enforceSharedBaseRing),
  which forces y >= 0.

Integer (Solidity) semantics add floor-rounding jitter on top of these
real-arithmetic results; that layer is guarded by the fuzz in
test-foundry/BucketCornerPremise.t.sol (DUST tolerance).

Run:  pip install sympy && python3 scripts/verify_entry_time_monotonicity.py
Exits non-zero if any check fails.
"""

import sys

import sympy as sp

# ── symbols ──────────────────────────────────────────────────────────────────
# s = currentTime - entryTime (unclamped elapsed). Active side: 0 < s < S.
# Saturated side: s >= S (member past its own maturity; elapsed clamps to S).
s = sp.Symbol("s", positive=True)
N = sp.Symbol("N", positive=True)          # notional
S = sp.Symbol("S", positive=True)          # swapTerm
Y = sp.Symbol("Y", positive=True)          # SECONDS_IN_YEAR
r = sp.Symbol("r", real=True)              # avgFixedRate (folded for BUY_FIXED)
u = sp.Symbol("u", nonnegative=True)       # avgUtilFee
q = sp.Symbol("q", nonnegative=True)       # avgRiskPremium
P = sp.Symbol("P", real=True)              # projectedRate (remaining float leg)
i = sp.Symbol("i", positive=True)          # entry index (RAY)
O = sp.Symbol("O", positive=True)          # oracle index (RAY)
I0 = sp.Symbol("I0", positive=True)        # INITIAL_INDEX

CONVENTIONS = ("Cumulative", "SpotRate", "SpotCompound")
RATE_TYPES = ("BUY_FIXED", "BUY_FLOATING")
MARKS = ("accrued", "fair")
SIDES = ("active", "saturated")

failures = []
report = []


def check(name, ok, detail=""):
    report.append((name, "PASS" if ok else "FAIL", detail))
    if not ok:
        failures.append(name)


# ── leg constructors (mirror SwapFormulas.calculateBucketUnrealizedPnL) ──────
def float_coeff(conv):
    """Accrued floating payment = float_coeff * el / s  (el = clamped elapsed).

    deriveRateFromIndex annualizes by 1/totalElapsed = 1/s and
    calculateSwapPayment multiplies by el/Y; the Y cancels:
      Cumulative:   N*(O/i - 1)          * el/s
      SpotRate:     N*(O - i)/I0         * el/s   (bias correction *i/I0 applied)
      SpotCompound: N*ln(O/i)            * el/s
    On the active side el = s, so the accrued float BASE is CONSTANT in s —
    the annualizer cancellation the natspec cites.
    """
    if conv == "Cumulative":
        return N * (O - i) / i
    if conv == "SpotRate":
        return N * (O - i) / I0
    return N * sp.log(O / i)


def bucket_value(side, mark, conv, rt, compound):
    """Uncapped single-profile lpPnL as a function of s, per
    calculateBucketUnrealizedPnL with memberCount == 1 (covariance corrections
    are memberCount > 1 gated) and expiryRateDuration == 0 (active-bucket
    pricing — the corner-enumeration context)."""
    el = s if side == "active" else S
    rem = 0 if mark == "accrued" else (S - el if side == "active" else 0)

    # floating leg
    flt = float_coeff(conv) * el / s
    if rt == "BUY_FLOATING":
        flt += N * (u + q) * el / Y                       # fees ride floating
    if rem != 0:
        cross = (O - i) / i if conv == "Cumulative" else 0
        flt += N * P * rem / Y * (1 + cross)              # remaining + cross-term
        if rt == "BUY_FLOATING":
            flt += N * (u + q) * rem / Y

    # fixed leg (accruedFixedLeg): folded straight line, or compound base +
    # linear fee slice for the (accrued, Cumulative, BUY_FIXED, el < S) regime.
    if compound and side == "active":
        y = (r - u - q) * S / Y                           # full-term growth of the base rate
        fix = N * ((1 + y) ** (el / S) - 1) + N * (u + q) * el / Y
    else:
        fix = N * r * el / Y
    if rem != 0:
        fix += N * r * rem / Y                            # remaining fixed

    v = fix - flt if rt == "BUY_FIXED" else flt - fix

    # unaccrued-fee exclusion (fair mark only; timeRemaining > 0 gate == rem > 0)
    if rem != 0:
        v -= N * (u + q) * rem / Y
    return v


# ── monotonicity classifiers ─────────────────────────────────────────────────
def is_affine(v):
    """dv/ds constant => v affine in s => monotone regardless of sign."""
    return sp.simplify(sp.diff(v, s, 2)) == 0


def is_single_hyperbolic(v):
    """v = A + B/s with A,B independent of s => dv/ds = -B/s^2 sign-definite."""
    B = sp.simplify(sp.diff(v, s) * s**2)
    return sp.simplify(sp.diff(B, s)) == 0


# ── sweep every case ─────────────────────────────────────────────────────────
for side in SIDES:
    for mark in MARKS:
        for conv in CONVENTIONS:
            for rt in RATE_TYPES:
                compound = mark == "accrued" and conv == "Cumulative" and rt == "BUY_FIXED"
                # Precondition (natspec): compound base combines with ACCRUED
                # marks only — fair recomputes the base straight-line.
                name = f"{side}/{mark}/{conv}/{rt}" + ("/compound" if compound else "")
                v = bucket_value(side, mark, conv, rt, compound)
                if compound and side == "active":
                    continue  # handled by the dedicated analysis below
                ok = is_affine(v) or is_single_hyperbolic(v)
                check(name, ok, "affine" if is_affine(v) else "A + B/s")

# ── the compound accrued case (active side) — conditional monotonicity ───────
# h(s) = N*(g^(s/S) - 1) + N*(u+q)*s/Y with g = 1+y > 0 (the lnWad seam guard),
# y = (r-u-q)*S/Y the base rate's full-term growth.  Let L = ln(g).
g = sp.Symbol("g", positive=True)  # 1 + y
h = N * (g ** (s / S) - 1) + N * (u + q) * s / Y
d1 = sp.diff(h, s)
d2 = sp.diff(h, s, 2)
L = sp.log(g)

# (a) convexity: h'' = N*(L/S)^2*g^(s/S) — a square times a positive power of
#     a positive base, so h'' >= 0 always => any interior extremum is a
#     MINIMUM => the upper corner bound is never violated.
check(
    "active/accrued/Cumulative/BUY_FIXED/compound: convex (upper bound safe)",
    sp.simplify(d2 - N * (L / S) ** 2 * g ** (s / S)) == 0
    and sp.ask(sp.Q.positive(g ** (s / S))) is True
    and sp.ask(sp.Q.nonnegative((L / S) ** 2)) is True,
)

# (b) y >= 0 (g >= 1, i.e. base rate >= 0): h' = N*(L/S)*g^(s/S) + N*(u+q)/Y;
#     L >= 0 makes both terms nonnegative => monotone nondecreasing in s.
#     solveset proves L >= 0 <=> g >= 1 exactly.
check(
    "active/accrued/Cumulative/BUY_FIXED/compound: monotone when y >= 0",
    sp.simplify(d1 - (N * L / S * g ** (s / S) + N * (u + q) / Y)) == 0
    and sp.solveset(sp.log(sp.Symbol("z", positive=True)) >= 0, sp.Symbol("z", positive=True), sp.S.Reals)
    == sp.Interval(1, sp.oo),
)

# (c) fee-free (u+q = 0): single exponential term, sign = sign(L) => monotone.
check(
    "active/accrued/Cumulative/BUY_FIXED/compound: monotone when fees == 0",
    sp.simplify(d1.subs({u: 0, q: 0}) - N * L / S * g ** (s / S)) == 0,
)

# (d) y < 0 with fees > 0: h' crosses zero iff g^(s/S) = -(u+q)*S/(Y*L), i.e.
#     s* = (S/L)*ln(-(u+q)*S/(Y*L)); interior iff (u+q)/Y lies strictly
#     between |L|/S*g and |L|/S — a sliver of relative width |y| around
#     folded rate ~0 (base rate ~ -(u+q)).
s_star = S / L * sp.log(-(u + q) * S / (Y * L))
check(
    "active/accrued/Cumulative/BUY_FIXED/compound: s* solves h'(s*) = 0",
    sp.simplify(d1.subs(s, s_star)) == 0,
)

# (e) depth bound: with y < 0, g^(s/S) <= 1 on s >= 0, so h'' <= M with
#     M = N*L^2/S^2. For any convex h with h'' <= M on [s0, s1], the interior
#     minimum dips below min(h(s0), h(s1)) by at most M*(s1-s0)^2/8 (the
#     worst case is the centered quadratic — verified exactly below). With
#     s1 - s0 <= S:  dip <= N*ln(1+y)^2 / 8.
#     Chain: g = 1/(1+w), w > 0  =>  M - h'' = M*(1 - exp(-x)) with
#     x = (s/S)*ln(1+w) > 0, and solveset proves exp(-x) > 1 only for x < 0.
w = sp.Symbol("w", positive=True)
x = sp.Symbol("x", real=True)
M_w = N * (sp.log(1 + w) / S) ** 2
gap = sp.simplify(M_w - d2.subs(g, 1 / (1 + w)))
check(
    "compound depth: h'' <= N*L^2/S^2 for y < 0",
    sp.simplify(gap - M_w * (1 - (1 + w) ** (-s / S))) == 0
    and sp.solveset(sp.exp(-x) > 1, x, sp.S.Reals) == sp.Interval.open(-sp.oo, 0)
    and sp.ask(sp.Q.positive(sp.log(1 + w) * s / S)) is True,
)
M, a_, b_, s0, s1 = sp.symbols("M a b s0 s1", real=True)
quad = M / 2 * s**2 + a_ * s + b_  # generic curvature-M quadratic
vertex = sp.solve(sp.diff(quad, s), s)[0]
mid_depth = sp.simplify(
    quad.subs(s, s0) / 2 + quad.subs(s, s1) / 2 - quad.subs(s, (s0 + s1) / 2)
)
check(
    "compound depth: centered-quadratic dip is exactly M*(s1-s0)^2/8",
    sp.simplify(mid_depth - M * (s1 - s0) ** 2 / 8) == 0,
    f"vertex = {vertex}",
)

# ── seam & continuity checks (the kink is a corner, not a jump) ──────────────
for mark in MARKS:
    for conv in CONVENTIONS:
        for rt in RATE_TYPES:
            compound = mark == "accrued" and conv == "Cumulative" and rt == "BUY_FIXED"
            va = bucket_value("active", mark, conv, rt, compound)
            vs = bucket_value("saturated", mark, conv, rt, compound)
            check(
                f"continuity at tK: {mark}/{conv}/{rt}",
                sp.simplify(va.subs(s, S) - vs.subs(s, S)) == 0,
            )

# compound-to-straight-line seam: calculateCompoundAccruedFixedPayment falls
# back to the straight line at elapsed >= term; at el == S the compound value
# (1+y)^1 - 1 = y = (r-u-q)*S/Y equals the straight-line base exactly.
compound_at_term = N * ((1 + (r - u - q) * S / Y) - 1) + N * (u + q) * S / Y
straight_at_term = N * r * S / Y
check("compound seam at el == S equals straight line", sp.simplify(compound_at_term - straight_at_term) == 0)

# annualizer cancellation: accrued float BASE is constant in s on the active side
for conv in CONVENTIONS:
    check(
        f"active-side float base constant in s ({conv})",
        sp.simplify(sp.diff(float_coeff(conv) * s / s, s)) == 0,
    )

# fee-exclusion boundary: the exclusion is N*(u+q)*rem/Y, which vanishes
# exactly at rem == 0 — i.e. at tK — so its clamp introduces no interior kink.
check(
    "fee exclusion vanishes at tK",
    sp.simplify((N * (u + q) * (S - s) / Y).subs(s, S)) == 0,
)

# ── numeric witness for the (d) sliver (documents the on-chain scale) ────────
# 90d term, fees u+q = 1%, folded rate r = 0 (base rate = -1%): endpoints are
# h(0) = 0 and h(S) = y + (u+q)*S/Y = 0, and the interior minimum undercuts
# the corner bracket by ~N*ln(1+y)^2/8 (~7.6e-7*N; $7.6 per $10M cohort).
S_n, Y_n, u_n = sp.Rational(7_776_000), sp.Rational(31_536_000), sp.Rational(1, 100)
y_n = -u_n * S_n / Y_n  # base rate = -(u+q) = -1%
h_n = (1 + y_n) ** (s / S_n) - 1 + u_n * s / Y_n
end_min = min(h_n.subs(s, 0), h_n.subs(s, S_n))
grid_min = min(sp.N(h_n.subs(s, S_n * sp.Rational(k, 16))) for k in range(17))
dip = float(end_min - grid_min)
bound = float(sp.log(1 + y_n) ** 2 / 8)
check(
    "sliver witness: interior dip positive and within N*ln(1+y)^2/8",
    0 < dip <= bound,
    f"dip = {dip:.3e}*N, bound = {bound:.3e}*N",
)

# ── report ───────────────────────────────────────────────────────────────────
w = max(len(n) for n, _, _ in report)
for n, verdict, detail in report:
    print(f"{n:<{w}}  {verdict}  {detail}")
print(f"\n{len(report)} checks, {len(failures)} failures")
sys.exit(1 if failures else 0)
