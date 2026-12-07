"""Utilization-fee discount — the contract's own size charge, taken off the width.

WHAT THE CONTRACT CHARGES. `SwapCore.buySwap` adds a utilization fee to every
swap on top of the posted premium, paid by the buyer to that market's LP pool, on
both sides. It is the average of a marginal fee curve over the share of the pool
the buy locks (`SwapFormulas.calculateUtilizationFee`, path-independent so a split
buy pays the same):

    f(u) = slope · u                                          u ≤ kink
    f(u) = slope · kink + maxKinkFee · ((u − kink)/(1 − kink))²   u > kink
    fee(u_pre, share) = (F(u_pre + share) − F(u_pre)) / share,   F = ∫ f

with the pool's utilization measured on the SEASONED depth (`utilAcc` EMA,
capped at the spot depth by `Utils.accrueUtilAvg`) and the spot locked
collateral (`SwapFormulas.seasonedUtilizationFee`). On the
mainnet Aave markets slope = 0.01, kink = 0.85, maxKinkFee = 0.20 or 0.30: one bp
per 1% of the pool below the kink, 85 bp at it, a cliff above.

WHY A DISCOUNT. The premium tables cover the rate risk alone; the fee is added
after, so the buyer's all-in is the calibrated width plus the fee, and the
quote is dearer than the one we meant to post. With the inventory lean enforced
the crowded pool's tilt is already charged by the lean, so below the kink the fee
is a second impact curve on top of it. Taking the fee off the width makes the
buyer's all-in exactly width ± lean below the kink and leaves the cliff above it
with the contract as the capacity guard.

THE DISCOUNT. Per side, from its OWN pool (the fixed market's pool for the up
side, the floating market's for the lo side):

    discount = min(fee(u_pool, share), f(kink))

`share` is the largest bite one buyer can take, the buy rate limit's share of
the pool; a smaller buyer pays less fee than was discounted and is ahead by at
most slope × share / 2 (12.5 bp at a 25% share). The cap at f(kink) is where the
discount stops growing: past it the fee runs through the cliff and the buyer
pays the excess. Computed at post time, so a buy between ticks moves the fee by
at most slope × share until the next post; the LP is never short on that leg.

The arithmetic only. The adapter reads the pools and takes the discount off the
posted sides (`adapter.apply_fee_discount`), before the lean, clamped at zero.
"""

from __future__ import annotations

import math
from dataclasses import dataclass


def _finite(name: str, v) -> float:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise ValueError(f"{name} must be a finite number, got {v!r}")
    return float(v)


@dataclass(frozen=True)
class FeeCurve:
    """A market's fee curve as the chain stores it (WADs already divided out):
    `slope` per unit utilization, `kink` in [0, 1), `max_kink_fee` ≥ 0 — the
    bounds `Utils.validateMarketParams` enforces (a zero kink is a legal market:
    the curve is then the cubic alone and the discount's cap, f(kink), is 0)."""

    slope: float
    kink: float
    max_kink_fee: float

    def __post_init__(self):
        s, k, m = (_finite("slope", self.slope), _finite("kink", self.kink),
                   _finite("max_kink_fee", self.max_kink_fee))
        if s < 0.0 or m < 0.0:
            raise ValueError(f"fee curve slope and max_kink_fee must be ≥ 0, got {s!r}, {m!r}")
        if not 0.0 <= k < 1.0:
            raise ValueError(f"fee curve kink must be in [0, 1), got {k!r}")


@dataclass(frozen=True)
class FeeDiscountParams:
    """`share_of_pool`: the bite the discount is sized for, the buy rate limit's
    share of the pool, in (0, 1]."""

    share_of_pool: float = 0.25

    def __post_init__(self):
        s = _finite("fee discount share_of_pool", self.share_of_pool)
        if not 0.0 < s <= 1.0:
            raise ValueError(f"fee discount share_of_pool must be in (0, 1], got {s!r}")


def fee_integral(u: float, curve: FeeCurve) -> float:
    """`SwapFormulas._feeIntegral`: F(u) = ∫₀ᵘ f, in rate × utilization units."""
    if u <= 0.0:
        return 0.0
    if u <= curve.kink:
        return curve.slope * u * u / 2.0
    f_at_kink = curve.slope * curve.kink * curve.kink / 2.0
    excess, max_excess = u - curve.kink, 1.0 - curve.kink
    linear = curve.slope * curve.kink * excess
    cubic = curve.max_kink_fee * (excess / max_excess) ** 2 * excess / 3.0
    return f_at_kink + linear + cubic


def marginal_fee(u: float, curve: FeeCurve) -> float:
    """f(u), the fee rate charged at exactly utilization `u` (decimal APY)."""
    u = max(0.0, u)
    if u <= curve.kink:
        return curve.slope * u
    return curve.slope * curve.kink + curve.max_kink_fee * ((u - curve.kink) / (1.0 - curve.kink)) ** 2


def average_fee(u_pre: float, share: float, curve: FeeCurve) -> float:
    """The fee a buy locking `share` of the pool pays from utilization `u_pre`
    (decimal APY): `SwapFormulas.calculateUtilizationFee` within capacity, and
    `seasonedUtilizationFee`'s over-capacity blend past it — the part that fits
    at the band's average, the excess at f(100%) = slope·kink + maxKinkFee."""
    if not share > 0.0:
        raise ValueError(f"share must be > 0, got {share!r}")
    u_pre = min(1.0, max(0.0, u_pre))
    f_max = curve.slope * curve.kink + curve.max_kink_fee
    fit = 1.0 - u_pre
    if fit <= 0.0:
        return f_max
    if share <= fit:
        return (fee_integral(u_pre + share, curve) - fee_integral(u_pre, curve)) / share
    fit_rate = (fee_integral(1.0, curve) - fee_integral(u_pre, curve)) / fit
    return (fit_rate * fit + f_max * (share - fit)) / share


def fee_depth(seasoned: float, spot: float) -> float:
    """The depth the contract prices the fee on: the seasoned EMA capped at the
    spot depth, `min(EMA, spot)` — `Utils.accrueUtilAvg` caps the projected
    average before `seasonedUtilizationFee` reads it, so after a withdrawal or
    a realized pool loss the lag can never understate utilization."""
    return min(seasoned, spot)


def pool_utilization(depth: float, locked: float) -> float:
    """The utilization the contract prices the fee on: locked collateral over
    the fee depth (`fee_depth`), in [0, 1]. A pool with no depth reads as fully
    locked, as `seasonedUtilizationFee` charges it (f(100%))."""
    if not (depth > 0.0):
        return 1.0
    return min(1.0, max(0.0, locked / depth))


def discount_for_pool(u: float, curve: FeeCurve, params: FeeDiscountParams) -> dict:
    """The discount for one side from its own pool: the fee a `share_of_pool`
    bite pays at utilization `u`, capped at the fee rate at the kink."""
    if not math.isfinite(u):
        raise ValueError(f"utilization must be finite, got {u!r}")
    u = min(1.0, max(0.0, u))
    fee = average_fee(u, params.share_of_pool, curve)
    cap = marginal_fee(curve.kink, curve)
    return {"u": u, "share_of_pool": params.share_of_pool, "fee": fee, "cap": cap,
            "discount": min(fee, cap)}
