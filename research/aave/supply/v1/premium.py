"""Supply-side risk premium — research prototype (port target: models/risk_premium.py).

Prices the Aave USDC SUPPLY-rate swap premium by reusing the deployed borrow μ table
(forward utilization-delta quantiles are side-agnostic — G1-ratified architecture,
see README.md) and swapping the mechanism map:

    borrow:  Δr = s_channel · Δu                    (channel slopes, level-free)
    supply:  Δr = (1−RF)·(r_b(u) + u·s_channel)·Δu  (slopes level-DEPENDENT)

Differences from the borrow engine, all deliberate:
  * Channel slopes are evaluated at the inception state (u_incept, live curve) —
    the supply map is convex per piece, so linearization overstates the downside
    (conservative for the bid) and understates the upside slightly; revisit only
    if the backtest shows it matters.
  * The above-kink bid re-anchor transplants with the EXACT drift
    g(u) − g(u_kink) = (1−RF)·(u·r_b(u) − u_kink·r_kink) — the borrow drift's
    "r0/r1 cancel, no absolute level needed" property does NOT carry over: this
    module consumes the live base_rate (r0) and reserve factor (RF). Both are
    on-chain facts already read in production (aave_live.py).
  * The regime add-on must come from a SUPPLY-space wedge table (whole-map diff,
    incl. R0/RF — built by scripts/01_build_supply_table.py); borrow regime
    numbers are wrong for supply by ~the map slope.

Imports the production engine's table/interpolation machinery directly so the
prototype prices with the exact deployed lookup semantics (research coupling
pattern — see research/CLAUDE.md).
"""
from __future__ import annotations

import math
import os
import sys
from pathlib import Path

# KAIROS_LAMBDA_PATH overrides the lambda import root so the prototype can be
# validated against an in-flight branch (e.g. the #1070 bundle's exact-CC
# composition) without merging unmerged work into the research branch.
_LAMBDA = Path(
    os.environ.get(
        "KAIROS_LAMBDA_PATH",
        Path(__file__).resolve().parents[4] / "packages/lambdas/pricing_oracle_victory",
    )
)
if str(_LAMBDA) not in sys.path:
    sys.path.insert(0, str(_LAMBDA))

from models.risk_premium import (  # noqa: E402
    ANCHOR_TENOR_DAYS,
    B_LABELS,
    FLOOR_PREMIUM,
    N_MIN,
    _bucket_index,
    _cc_to_rate,
    _interp_cell,
    _populated_anchors,
    _rate_to_cc,
    _tenor_markup,
    load_mu_table,
    norm_util_error,
)


def borrow_rate(u: float, u_kink: float, r0: float, r1: float, r2: float) -> float:
    """IRM borrow APR at utilization u (piecewise-linear, incl. base rate)."""
    return (
        r0
        + (r1 / u_kink) * min(u, u_kink)
        + (r2 / (1.0 - u_kink)) * max(u - u_kink, 0.0)
    )


def supply_rate(u: float, u_kink: float, r0: float, r1: float, r2: float, rf: float) -> float:
    """g(u) = r_b(u) · u · (1−RF) — the G1-ratified identity."""
    return borrow_rate(u, u_kink, r0, r1, r2) * u * (1.0 - rf)


def _monotone_regime(cell: dict, anchors, x: float) -> tuple[float, float]:
    """Runtime monotonicity prior, identical to the borrow engine: regime⁺
    non-decreasing in u, regime⁻ non-increasing."""
    pos = max(0.0, cell["regime_pos"])
    neg = max(0.0, cell["regime_neg"])
    for a_x, a_cell, _ in anchors:
        if a_x <= x and a_cell["regime_pos"] > pos:
            pos = a_cell["regime_pos"]
        if a_x >= x and a_cell["regime_neg"] > neg:
            neg = a_cell["regime_neg"]
    return pos, neg


def compute_supply_risk_premium(
    u_incept: float,
    u_kink: float,
    r0: float,
    r1: float,
    r2: float,
    rf: float,
    tenor_days: int,
    mu_table: dict | None = None,
    n_min: int | None = None,
    base_rate: float | None = None,
) -> dict:
    """Standalone upper/lower premium (APY) for one tenor of the SUPPLY market.

    Same consumer contract as the borrow engine:
        fixed_offer = baseRate + up_premium_apy
        fixed_bid   = baseRate - lo_premium_apy
    where baseRate is the supply-index TWAR (IndexBaseRateV1 over liquidityIndex).

    `mu_table` must be the SUPPLY table (borrow μ cells + supply regime cells,
    built by 01_build_supply_table.py) — passing the raw borrow table would price
    the regime add-on in the wrong space.
    """
    if not (0.0 < u_kink < 1.0):
        raise ValueError(f"u_kink must be in (0, 1), got {u_kink}")
    if not (0.0 <= u_incept <= 1.0):
        raise ValueError(f"u_incept must be in [0, 1], got {u_incept}")
    if not (0.0 <= rf < 1.0):
        raise ValueError(f"rf must be in [0, 1), got {rf} — check live RF read")
    if r0 < 0.0:
        raise ValueError(f"r0 must be >= 0, got {r0}")

    table = mu_table if mu_table is not None else load_mu_table()
    nm = n_min if n_min is not None else table.get("n_min", N_MIN)

    anchor = ANCHOR_TENOR_DAYS.get(tenor_days)
    if anchor is not None:
        lookup_tenor = anchor
        if anchor not in table["buckets"]:
            raise KeyError(f"μ table missing anchor {anchor}d for prior-priced {tenor_days}d")
    elif tenor_days in table["buckets"]:
        lookup_tenor = tenor_days
    else:
        raise KeyError(f"μ table missing tenor {tenor_days}d")
    block = table["buckets"][lookup_tenor]

    x = norm_util_error(u_incept, u_kink)
    anchors = _populated_anchors(block, nm)
    cell = _interp_cell(x, anchors)

    # Borrow channel slopes (rate per unit Δu) and the supply-map versions,
    # evaluated at the inception state. Level-dependent — see module docstring.
    s_below = r1 / u_kink
    s_above = r2 / (1.0 - u_kink)
    r_b_inc = borrow_rate(u_incept, u_kink, r0, r1, r2)
    gs_below = (1.0 - rf) * (r_b_inc + u_incept * s_below)
    gs_above = (1.0 - rf) * (r_b_inc + u_incept * s_above)

    regime_pos, regime_neg = _monotone_regime(cell, anchors, x)

    up_apr = (
        gs_below * max(0.0, cell["mu_below_p95"])
        + gs_above * max(0.0, cell["mu_above_p95"])
        + regime_pos
    )

    if x > 0.0:
        # Above-kink bid re-anchor, supply space: dispersion is the engine lo
        # frozen at the kink STATE (slopes at u_kink, r_kink), drift is the
        # exact mechanism-predicted reversion magnitude g(u) − g(u_kink),
        # added in APY space outside the exp (same convexity reasoning as the
        # borrow engine).
        cell0 = _interp_cell(0.0, anchors)
        _, regime_neg0 = _monotone_regime(cell0, anchors, 0.0)
        r_kink = r0 + r1
        gsk_below = (1.0 - rf) * (r_kink + u_kink * s_below)
        gsk_above = (1.0 - rf) * (r_kink + u_kink * s_above)
        dispersion = (
            gsk_below * max(0.0, -cell0["mu_below_p05"])
            + gsk_above * max(0.0, -cell0["mu_above_p05"])
            + regime_neg0
        )
        drift = supply_rate(u_incept, u_kink, r0, r1, r2, rf) - u_kink * r_kink * (1.0 - rf)
        lo_cc = dispersion + drift          # CC delta — the exact path composes this
        lo_apy_approx = max((math.exp(dispersion) - 1.0) + drift, FLOOR_PREMIUM)
    else:
        lo_apr = (
            gs_below * max(0.0, -cell["mu_below_p05"])
            + gs_above * max(0.0, -cell["mu_above_p05"])
            + regime_neg
        )
        lo_cc = lo_apr
        lo_apy_approx = max(math.exp(lo_apr) - 1.0, FLOOR_PREMIUM)

    # Composition — mirrors models/risk_premium.py post-#1038. Rates add in CC,
    # not APY: invert the chain-read supply baseRate to CC, add the channel
    # delta, convert back once, post the difference. Without a usable base rate,
    # fall back bit-identically to the standalone APY approximation.
    if base_rate is not None and math.isfinite(base_rate) and base_rate > 0.0:
        base_cc = _rate_to_cc(base_rate, tenor_days)
        up_apy = max(_cc_to_rate(base_cc + up_apr, tenor_days) - base_rate, FLOOR_PREMIUM)
        lo_apy = max(base_rate - _cc_to_rate(base_cc - lo_cc, tenor_days), FLOOR_PREMIUM)
        composition = "exact-cc"
    else:
        up_apy = max(math.exp(up_apr) - 1.0, FLOOR_PREMIUM)
        lo_apy = lo_apy_approx
        composition = "apy-approx"

    prior_priced = tenor_days in ANCHOR_TENOR_DAYS
    markup = _tenor_markup(tenor_days) if prior_priced else {"up": 0.0, "lo": 0.0}
    up_apy += markup["up"]
    lo_apy += markup["lo"]

    return {
        "tenor_days": tenor_days,
        "up_premium_apy": up_apy,
        "lo_premium_apy": lo_apy,
        "bucket": B_LABELS[_bucket_index(x)],
        "x_norm": x,
        "r_b_incept": r_b_inc,
        "r_s_incept": supply_rate(u_incept, u_kink, r0, r1, r2, rf),
        "gs_below": gs_below,
        "gs_above": gs_above,
        "prior_priced": prior_priced,
        "composition": composition,
    }
