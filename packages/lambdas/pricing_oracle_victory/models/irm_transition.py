"""IRM curve changes inside the baseRate's averaging window.

Aave's baseRate oracle publishes a trailing TWAR of realized index growth. When
governance moves the curve — via a full AIP, or far more often via the Risk
Steward multisig, which changes base rate / slopes / optimal point with NO vote
and NO timelock — the live rate steps immediately but the published quote takes
the whole window to arrive. For that window the lambda is wrong in two separate
ways, and fixing one does NOT fix the other.

  1. WRONG STATE (width). `twar_implied_util` recovers utilization by inverting
     the published rate through the IRM curve. Mid-transition the published rate
     was produced partly by the OLD curve, so inverting through the NEW one
     returns the wrong utilization — too LOW after a hike, so the premium comes
     out too SMALL. Handled here by `util_from_blended_rate`: at elapsed
     fraction `w` the window holds `1-w` of old-curve time and `w` of new, so
     invert `(1-w)·r_old(u) + w·r_new(u)` instead of `r_new(u)`.

     Note the entry-time curve alone is NOT the answer — it is correct only at
     w=0 and drifts wrong for the rest of the window.

  2. WRONG LEVEL (price). The baseRate ITSELF is stale, and we cannot fix that:
     the contract reads the oracle directly. The premium is the only lever, so
     the residual level error shifts the quote's center — see `level_error`
     and `_compose_posted` in models.risk_premium.

     The error is a known, signed number: `(1-w)·(r_new(u) − r_old(u))`. After
     a hike the baseRate is stale-LOW, so both sides move up — the offer so a
     BUY_FIXED buyer no longer locks a cheap rate against a floating leg that
     has already repriced, the bid so a BUY_FLOATING buyer is paid the rate the
     curve now produces. After a cut both move down. (`transition_widening`, the
     one-sided form that only ever widened the stale side, remains for callers
     that want it; the engines no longer use it.)

  The damage is NOT diluted by tenor. The window is how long the door stays
  open, not how long the error lasts — `swapRate` is locked at entry for the
  whole term, so a 50bp-stale baseRate is 50bp wrong for all 90 days.

Sized off the ACTUAL observed parameter step, which is readable, never off the
Risk Steward's configured bound. The bound is for a-priori worst-case sizing and
for bounding what could happen next, not for pricing what already happened.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

from models.risk_premium import borrow_rate, supply_rate


@dataclass(frozen=True)
class Curve:
    """A piecewise-linear Aave IRM, as the four parameters governance sets."""

    u_kink: float
    r0: float
    r1: float
    r2: float

    def __post_init__(self) -> None:
        if not (0.0 < self.u_kink < 1.0):
            raise ValueError(f"u_kink must be in (0, 1), got {self.u_kink}")
        if self.r1 <= 0.0 or self.r2 <= 0.0:
            raise ValueError(f"slopes must be positive, got r1={self.r1}, r2={self.r2}")

    def borrow(self, u: float) -> float:
        return borrow_rate(u, self.u_kink, self.r0, self.r1, self.r2)

    def supply(self, u: float, rf: float) -> float:
        return supply_rate(u, self.u_kink, self.r0, self.r1, self.r2, rf)


@dataclass(frozen=True)
class IrmTransition:
    """A curve change that landed INSIDE the baseRate's averaging window.

    `w` is the fraction of the window that has elapsed since the change, so the
    published average holds `1-w` of `old` and `w` of `new`. w→1 means the change
    is fully absorbed and the transition is over; construct only for w < 1.
    """

    old: Curve
    new: Curve
    w: float
    # Reserve factor on each side of the change. It is NOT an IRM parameter — it
    # lives in the reserve configuration — but governance sets it and it moves the
    # supply rate (`~ borrow·u·(1-RF)`) while leaving borrow untouched, so a
    # transition that ignored it would price straight through an RF change on the
    # one side it affects. None means "unchanged": the caller's live rf is used for
    # both ends.
    old_rf: float | None = None
    new_rf: float | None = None

    def __post_init__(self) -> None:
        if not (0.0 <= self.w < 1.0):
            raise ValueError(f"w must be in [0, 1), got {self.w} — w>=1 means no transition")

    def moves_a_rate(self, u: float, rf: float) -> bool:
        """False when nothing about this change alters either rate at `u` — e.g. a
        strategy redeploy with identical numbers."""
        return (self.new.borrow(u) != self.old.borrow(u)
                or self.rf_pair(rf) != (rf, rf))

    def rf_pair(self, rf: float) -> tuple:
        """(old_rf, new_rf), defaulting to the live value when RF did not move."""
        return (rf if self.old_rf is None else self.old_rf,
                rf if self.new_rf is None else self.new_rf)


def elapsed_fraction(now_ts: int, change_ts: int, window_sec: float) -> float:
    """`w` for a change at `change_ts` seen at `now_ts`. Clamped to [0, 1]."""
    if window_sec <= 0.0:
        return 1.0
    return min(1.0, max(0.0, (now_ts - change_ts) / window_sec))


def blended_borrow_rate(u: float, tr: IrmTransition) -> float:
    """The window-average borrow rate a constant utilization `u` would produce."""
    return (1.0 - tr.w) * tr.old.borrow(u) + tr.w * tr.new.borrow(u)


def util_from_blended_rate(rate: float, tr: IrmTransition) -> float:
    """Invert `blended_borrow_rate` — the utilization the published TWAR implies
    while a curve change is still washing through the window.

    Exact, not iterative. Both curves are piecewise-linear and strictly
    increasing in `u`, so their convex combination is too, with breakpoints only
    at the two kinks. Evaluating there brackets the answer and the segment is
    linear. Clamped to [0, 1] like `util_from_borrow_rate`, so a rate outside the
    blend's range saturates rather than raising.
    """
    knots = sorted({0.0, tr.old.u_kink, tr.new.u_kink, 1.0})
    vals = [blended_borrow_rate(u, tr) for u in knots]
    if rate <= vals[0]:
        return 0.0
    if rate >= vals[-1]:
        return 1.0
    for i in range(len(knots) - 1):
        lo_v, hi_v = vals[i], vals[i + 1]
        if lo_v <= rate <= hi_v:
            if hi_v == lo_v:                      # degenerate flat segment
                return knots[i]
            span = (rate - lo_v) / (hi_v - lo_v)
            return knots[i] + span * (knots[i + 1] - knots[i])
    return 1.0                                    # unreachable given the guards


def blended_supply_rate(u: float, tr: IrmTransition, rf: float) -> float:
    """The window-average SUPPLY rate a constant utilization `u` would produce.

    Each end carries its own reserve factor, because RF is governance-set and
    moves the supply rate on its own (`g = r_b·u·(1-RF)`) while leaving borrow
    untouched.
    """
    old_rf, new_rf = tr.rf_pair(rf)
    return ((1.0 - tr.w) * tr.old.supply(u, old_rf)
            + tr.w * tr.new.supply(u, new_rf))


def _affine_at(curve: Curve, u: float) -> tuple[float, float]:
    """`(a, b)` with `borrow(u) = a + b·u` on the linear piece containing `u`."""
    if u < curve.u_kink:
        return curve.r0, curve.r1 / curve.u_kink
    slope = curve.r2 / (1.0 - curve.u_kink)
    return curve.r0 + curve.r1 - slope * curve.u_kink, slope


def util_from_blended_supply_rate(rate: float, tr: IrmTransition,
                                  rf: float) -> float:
    """Invert `blended_supply_rate` — the supply-side twin of
    `util_from_blended_rate`, and the reason the supply engine no longer has to
    fall back to the live curve mid-transition.

    Exact, not iterative, despite the supply map being quadratic where borrow is
    linear. On any segment between the two kinks each curve is one affine piece
    `a + b·u`, so its supply image is `(1-RF)·(a + b·u)·u` and the blend of two
    of them collapses to

        blended(u) = A·u + B·u²
        A = (1-w)(1-RF_old)·a_old + w(1-RF_new)·a_new
        B = (1-w)(1-RF_old)·b_old + w(1-RF_new)·b_new

    `B > 0` always (slopes are positive and RF < 1), so this is a genuine
    quadratic with one positive root — no search, and no tolerance to tune.
    Clamped to [0, 1] like the borrow inverse, so a rate outside the blend's
    range saturates rather than raising.

    Note `A` is routinely NEGATIVE above the kink (the affine extension of the
    steep segment has a large negative intercept); that is expected and is why
    the root is taken with the `+sqrt` branch rather than by sign inspection.
    """
    knots = sorted({0.0, tr.old.u_kink, tr.new.u_kink, 1.0})
    vals = [blended_supply_rate(u, tr, rf) for u in knots]
    if rate <= vals[0]:
        return 0.0
    if rate >= vals[-1]:
        return 1.0

    old_rf, new_rf = tr.rf_pair(rf)
    for i in range(len(knots) - 1):
        if not (vals[i] <= rate <= vals[i + 1]):
            continue
        lo_u, hi_u = knots[i], knots[i + 1]
        # Evaluate the pieces at the segment's interior, so a knot shared with a
        # kink cannot pick up the wrong side's coefficients.
        mid = 0.5 * (lo_u + hi_u)
        a_o, b_o = _affine_at(tr.old, mid)
        a_n, b_n = _affine_at(tr.new, mid)
        A = (1.0 - tr.w) * (1.0 - old_rf) * a_o + tr.w * (1.0 - new_rf) * a_n
        B = (1.0 - tr.w) * (1.0 - old_rf) * b_o + tr.w * (1.0 - new_rf) * b_n
        disc = A * A + 4.0 * B * rate
        if B <= 0.0 or disc < 0.0:                # unreachable for a real IRM
            break
        u = (-A + math.sqrt(disc)) / (2.0 * B)
        return min(hi_u, max(lo_u, u))
    return 1.0                                    # unreachable given the guards


def level_error(u: float, tr: IrmTransition, side: str = "borrow",
                rf: float = 0.0) -> float:
    """How far the published TWAR sits BELOW the true current rate.

    `(1-w)·(r_new(u) - r_old(u))` — the part of the step the window has not yet
    absorbed. Positive after a hike (baseRate stale-low), negative after a cut.
    """
    if side == "supply":
        old_rf, new_rf = tr.rf_pair(rf)
        step = tr.new.supply(u, new_rf) - tr.old.supply(u, old_rf)
    else:
        step = tr.new.borrow(u) - tr.old.borrow(u)   # RF does not touch borrow
    return (1.0 - tr.w) * step


def transition_widening(u: float, tr: IrmTransition | None, side: str = "borrow",
                        rf: float = 0.0) -> tuple[float, float]:
    """`(add_to_up_cc, add_to_lo_cc)` — the one-sided level correction.

    Exactly one of the two is non-zero, because the stale baseRate can only be
    generous on one side at a time. Returns (0, 0) when there is no transition,
    so callers need no branch.
    """
    if tr is None:
        return 0.0, 0.0
    gap = level_error(u, tr, side=side, rf=rf)
    return max(0.0, gap), max(0.0, -gap)
