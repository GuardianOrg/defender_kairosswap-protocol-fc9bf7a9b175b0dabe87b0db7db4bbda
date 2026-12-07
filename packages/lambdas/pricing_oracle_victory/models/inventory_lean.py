"""Inventory lean — a per-tenor shift that prices how one-sided the open book is.

WHAT IT IS. A tenor is served by two Kairos pools: the fixed market (buyers pay
fixed, quoted at baseRate + `up`) and the floating market (buyers receive fixed,
quoted at baseRate − `lo`). Each pool's LPs carry the other side of its swaps, so
when one pool's book is full and the other's is empty the protocol's LPs as a
whole are exposed one way. The lean moves the pair so that the next swap on the
crowded side costs more and the next swap on the empty side — the one that
offsets the exposure — costs less. Inventory control, nothing else: it is not a
forecast, not a loss cap, and the premium it moves is not LP income.

STATE. Per tenor,

    net   = notional_years(fixed) − notional_years(floating)
    state = net / capacity(crowded pool),   clamped to [−1, 1]

where notional_years is Σ notional × remaining term over a pool's open swaps
(`data/kairos_book.py`) and a pool's capacity is the notional·years its seasoned
collateral can back at the tenor's baseRate: collateral × leverage / baseRate,
the inverse of `SwapFormulas.calculateLPCollateral` (collateral = notional ×
rate × term / leverage). A positive state says the fixed pool is the crowded one.

SLOPE. The lean is price impact: a fixed number of bp per 1% of the crowded pool
sold, read off the state, with no ceiling,

    lean = slope_bp_per_pct × |state| × 100   (bp)

so at 10 bp per 1% a book one tenth of the way to lock moves the pair 100 bp and
a locked book moves it 1,000 bp. The widths do not enter: the lean is the same
at any premium level, and lowering the premium later leaves it unchanged. The
limit's share does not enter either — it sets how much goes at each price, not
how fast the price moves per unit sold. The largest lean possible is slope × 100
at full lock, where the crowded pool cannot take another swap anyway.

COMPOSITION. The lean is a shift beside the `window` and `ring` center shifts: it
is added to the posted sides after every width and the gate's charge, +lean on
the crowded pool's side and −lean on the empty pool's. The empty side stops at
zero (the posting path cannot carry a negative premium); the crowded side keeps
moving. The adapter applies it (`adapter.apply_inventory_lean`); this module is
the arithmetic and knows nothing about the chain.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

from models.settlement_gate import effective_rate

SIDES = ("fixed", "floating")

# Which posted side each pool's buyers pay. The fixed market's buyers pay
# baseRate + up; the floating market's receive baseRate − lo.
_PREMIUM_SIDE = {"fixed": "up", "floating": "lo"}
_OTHER = {"fixed": "floating", "floating": "fixed"}

# bp of price move per 1% of the crowded pool sold. The ceiling is a config
# guard against a typo (500 would post 5% per 1%), not a design limit.
MAX_SLOPE_BP_PER_PCT = 50.0


@dataclass(frozen=True)
class LeanParams:
    slope_bp_per_pct: float = 10.0

    def __post_init__(self):
        v = self.slope_bp_per_pct
        if not (isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)):
            raise ValueError(f"inventory lean slope_bp_per_pct must be a finite number, got {v!r}")
        if not 0.0 < v <= MAX_SLOPE_BP_PER_PCT:
            raise ValueError(
                f"inventory lean slope_bp_per_pct must be in (0, {MAX_SLOPE_BP_PER_PCT:g}], got {v!r}"
            )


def capacity(seasoned_collateral: float, leverage: float, base_rate: float) -> float:
    """Notional·years a pool's seasoned collateral backs at `base_rate`
    (annual rate as a fraction): `SwapFormulas.calculateLPCollateral` inverted,
    so the rate goes through the contract's `effectiveRate` — `max(|rate|,
    1e-4)`. Dividing by the raw rate overstates capacity below 1 bp (a quiet
    supply market walks there on its own) and the lean then under-reads a
    crowded book. Zero when the depth is not positive or the rate is not a
    number."""
    if not (seasoned_collateral > 0.0 and leverage > 0.0 and math.isfinite(base_rate)):
        return 0.0
    return seasoned_collateral * leverage / effective_rate(base_rate)


def book_state(
    notional_years_fixed: float,
    notional_years_floating: float,
    capacity_fixed: float,
    capacity_floating: float,
) -> tuple[float, str | None]:
    """(state, crowded side). The state is the net exposure as a share of the
    crowded pool's capacity, clamped to [−1, 1]; the crowded side is None on an
    even book. A crowded pool with no capacity reads as locked (|state| = 1): it
    has swaps it could not back at this rate, so it is at least full."""
    net = notional_years_fixed - notional_years_floating
    if net == 0.0:
        return 0.0, None
    crowded = "fixed" if net > 0.0 else "floating"
    cap = capacity_fixed if crowded == "fixed" else capacity_floating
    if cap <= 0.0:
        return (1.0 if net > 0.0 else -1.0), crowded
    return max(-1.0, min(1.0, net / cap)), crowded


def lean_size(abs_state: float, params: LeanParams) -> float:
    """The lean as a decimal APY: slope (bp per 1% of the pool) × the state as a
    percentage, with the state clamped to [0, 1]. No ceiling beyond the clamp."""
    s = max(0.0, min(1.0, abs_state))
    return params.slope_bp_per_pct * s * 100.0 / 1e4


def lean_for_tenor(
    *,
    state: float,
    crowded: str | None,
    params: LeanParams,
) -> dict:
    """The signed deltas to add to each posted side, decimal APY: +lean on the
    crowded pool's premium side, −lean on the empty pool's."""
    if not math.isfinite(state):
        raise ValueError(f"inventory lean state must be finite, got {state!r}")
    if crowded is None or state == 0.0:
        return {"state": state, "crowded": None, "slope_bp_per_pct": params.slope_bp_per_pct,
                "lean": 0.0, "up": 0.0, "lo": 0.0}
    if crowded not in SIDES:
        raise ValueError(f"crowded side must be one of {SIDES}, got {crowded!r}")
    lean = lean_size(abs(state), params)
    deltas = {"up": 0.0, "lo": 0.0}
    deltas[_PREMIUM_SIDE[crowded]] = +lean
    deltas[_PREMIUM_SIDE[_OTHER[crowded]]] = -lean
    return {"state": state, "crowded": crowded, "slope_bp_per_pct": params.slope_bp_per_pct,
            "lean": lean, **deltas}
