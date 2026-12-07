"""Persistence-path center — the mechanical anchor-ratchet prediction (persistence-centered).

Pure-stdlib port of `research/morpho/v1/calibration/persistence.py` (the lambda
runtime is web3/boto3 only — no numpy; scalar math is all the quote needs).

Morpho's AdaptiveCurveIrm moves the anchor at speed d(ln rateAtTarget)/dt =
Λ·err (Λ = 50/yr), clamped to [MIN, MAX]_RATE_AT_TARGET. Under PERSISTENCE of
the inception state (utilization — hence err — held fixed for the whole tenor),
the anchor path and the tenor-average CC rate are closed-form:

    yr(s)  = clip(yr0·e^{k·s}, MIN, MAX),   k = Λ·err,  s in years
    rate(s)= f(err)·yr(s)                    (IRM linear in CC)
    P      = f(err)·A(yr0, k, t),  A = (1/t)∫0^t clip(yr0·e^{ks}, MIN, MAX) ds

P is the OFFER's center in the persistence-centered adverse-scenario 2×2 (err>0: the ratchet
the offer must charge) and the BID's cap below the kink (err<0: the decay the
bid must not bet against). Homogeneity: A is degree-1 homogeneous in yr0
EXACTLY while the clamp does not bind; once the cap binds it is deliberately
sub-homogeneous upward — the cap is the IRM's own, not a model choice.
"""

from __future__ import annotations

import math

# Morpho AdaptiveCurveIrm constants (per-year CC units; contract stores per-second WAD)
LAMBDA_IRM = 50.0             # ADJUSTMENT_SPEED = 50 ether / 365 days
MIN_RATE_AT_TARGET = 0.001    # 0.1%/yr
MAX_RATE_AT_TARGET = 2.0      # 200%/yr


def f_curve(err: float) -> float:
    """IRM curve multiplier f(err) = rate_cc/yr (linear in CC; 4 at u=1, 1/4 at u=0)."""
    return 3.0 * err + 1.0 if err >= 0.0 else 0.75 * err + 1.0


def avg_anchor(yr0: float, err: float, t_years: float) -> float:
    """A(yr0, k, t): tenor-mean of the clamped persistence anchor path, closed
    form. Piecewise: exponential until the bound-crossing time
    s* = ln(bound/yr0)/k, flat at the bound after. Exact for every sign of k
    (k=0 ⇒ A = yr0). The uncapped expm1 branch is only reached when
    kt ≤ ln(MAX/MIN) ≈ 7.6, so it cannot overflow."""
    yr0 = min(max(yr0, MIN_RATE_AT_TARGET), MAX_RATE_AT_TARGET)
    if t_years <= 0.0:
        return yr0
    k = LAMBDA_IRM * err
    kt = k * t_years
    if abs(kt) < 1e-12:
        return yr0
    bound = MAX_RATE_AT_TARGET if kt > 0.0 else MIN_RATE_AT_TARGET
    s_star = math.log(bound / yr0) / k          # shares sign with k ⇒ s* ≥ 0
    if s_star >= t_years:
        return yr0 * math.expm1(kt) / kt
    return ((bound - yr0) / k + bound * (t_years - s_star)) / t_years


def persistence_avg_cc(yr0: float, err: float, t_years: float) -> float:
    """P: tenor-average CC rate along the persistence path — the persistence-centered center."""
    return f_curve(err) * avg_anchor(yr0, err, t_years)


def anchor_end(yr0: float, err: float, t_years: float) -> float:
    """The clamped anchor at the END of a segment held at `err` for `t_years`.

    The same path `avg_anchor` integrates, evaluated at its right endpoint instead of
    averaged. Needed because the anchor DOES NOT SPRING BACK when a held level is
    released: it carries on from here at the new `err`. That is the whole difference
    between Morpho and a fixed curve, and the reason the settlement gate must scan the
    hold length rather than assume the attacker holds for the full term.
    """
    yr0 = min(max(yr0, MIN_RATE_AT_TARGET), MAX_RATE_AT_TARGET)
    if t_years <= 0.0:
        return yr0
    return min(max(yr0 * math.exp(LAMBDA_IRM * err * t_years),
                   MIN_RATE_AT_TARGET), MAX_RATE_AT_TARGET)


def released_avg_cc(yr0: float, err_hold: float, err_after: float,
                    hold_years: float, term_years: float) -> float:
    """Term-average CC when `err_hold` is held for `hold_years`, then RELEASED to
    `err_after` for the rest of the term.

    Two segments, the second starting from the anchor the first left behind. With
    `hold_years == term_years` this is exactly `persistence_avg_cc` — the full-hold
    case is the boundary, not a special case.
    """
    if not (term_years > 0.0):
        return f_curve(err_hold) * yr0
    h = min(max(hold_years, 0.0), term_years)
    rest = term_years - h
    if rest <= 0.0:
        return persistence_avg_cc(yr0, err_hold, h)
    held = persistence_avg_cc(yr0, err_hold, h) * h if h > 0.0 else 0.0
    after = persistence_avg_cc(anchor_end(yr0, err_hold, h), err_after, rest) * rest
    return (held + after) / term_years
