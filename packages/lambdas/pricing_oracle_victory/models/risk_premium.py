"""
Risk premium model — V1 fixed-rate swap pricing.

Computes standalone upper/lower risk premiums that the contract adds to an
on-chain `baseRate`:

    fixed_offer = baseRate_fixed    + up_premium      (BUY_FIXED market)
    fixed_bid   = baseRate_floating - lo_premium      (BUY_FLOATING market)

TWO BASE RATES, NOT ONE. A market pair carries a base-rate oracle per side and
`Utils.probeOraclesForMarketCreation` fixes their shapes: the `Cumulative`
BUY_FIXED slot must serve the COMPOUNDED (bumped) quote, every other
slot/convention combination must serve the RAW one. Both derive from a single
shared observation ring (E615), so `raw(T) == inv_bump(bumped(T))` exactly — the
lambda reads one address and recovers the other side's quote by inversion. What
it must NOT do is compose both premiums in the same basis: the floating side is
raw under every convention, so `lo` is the plain CC delta while `up` carries the
bump. Getting that backwards is invisible at today's rates (2bp at 5%/365d) and
1487bp at 50%.

Two composition modes:
  * exact-CC (preferred): when the caller supplies this tenor's baseRate AND its
    basis (`base_compounded`, the oracle's own `isCompoundedTenorQuote()`), the
    premium is composed in continuously-compounded space — rates add in CC —
    and posted as the delta in the basis its own side's market reads.
  * apy-approx (fallback): without a baseRate, the premium alone is
    converted to a year-APY (`expm1(channel sum)`). This is the original
    standalone approximation; its error is the product of baseRate and
    premium scaled by tenor, sub-bp at current Aave USDC rate levels.
The fallback keeps premium posting independent of base-oracle health.

Inputs at pricing time:
    u_incept — 12h backward-averaged utilization
    u_kink, r1, r2 — current IRM parameters (channel slopes only)

The module looks up pre-calibrated, EPISODE-WEIGHTED quantiles of forward
path deltas (`d_util_below_lo/hi`, `d_util_above_lo/hi`) from a JSON premium table
indexed by (bucket, tenor) — `hi` is the quantile at the table's `level`, `lo` at
`1 - level` (0.90 / 0.10 since the 80% confidence-interval decision) —, interpolates across populated anchors by
`x_norm`, scales by the live IRM channel slopes `r1/u_kink` and
`r2/(1 - u_kink)`, and converts to standalone APY. Runtime priors applied
here (the premium table stays pure data):

  * regime monotonicity — regime⁺ non-decreasing in u, regime⁻ non-increasing
    (a censored single-episode cell cannot erase neighbours' risk);
  * re-anchored up below the kink — the offer is floored at kinkRate +
    dispersion via the structural drift r1·x_norm, taken as a MAX against the
    engine value so the guard can only widen the spread. This is the crash-side
    manipulation guard: without it the offer tracks baseRate down without limit,
    and supplying into the pool for a few hours buys a cheaper fixed rate than
    the honest one (measured: +56bp for ~$1k on Aave USDC at 90.3% → 85%);
  * re-anchored lo above the kink — the bid is pulled toward kinkRate −
    dispersion via the structural drift r2·x_norm (approximately flat; see
    `compute_risk_premium`);
  * A5 floor — minimum FLOOR_PREMIUM per side (→ minimum spread 2× floor).

Channel slopes only — no `r0` / absolute rate level is needed, so a
governance curve change reprices instantly. No IRM hard-bound clipping
happens here: governance can move the curve, and the regime add-on charges
the EXPECTED cost of such moves at their observed historical frequency
(`calibrate_aave.compute_regime_premium`). It does not bound a large move —
in any channel — and a channel with no events on record (today: `r0`)
charges ~0 by construction. That is the actuarially fair number, not a gap
filled elsewhere; there is no level-layer term behind it. The
IRM-change acknowledgment alert watches `base_rate` for detection, but
detection is not compensation: an open swap carries an `r0` move either way.

See the package README (`## μ Table`) for the methodology and the rationale
behind every runtime prior and accepted waiver.
"""

from __future__ import annotations

import bisect
import json
from dataclasses import dataclass
import logging
import math
import os
import statistics
from pathlib import Path
from typing import Iterable

logger = logging.getLogger(__name__)

# ── Bucket schema ──────────────────────────────────────────────────────
# Buckets are on normalised distance-to-kink (governance-invariant in U*):
#     x = (u_incept - u_kink) / (1 - u_kink)   if u_incept >= u_kink
#     x = (u_incept - u_kink) / u_kink         otherwise
# B_EDGES + B_LABELS match pricing.ipynb cell 5 — the JSON premium table is
# keyed on these exact labels, so changing them requires recalibration.
B_EDGES: tuple[float, ...] = (
    -math.inf, -0.50, -0.20, -0.05, 0.0, 0.05, 0.20, 0.50, math.inf,
)
B_LABELS: tuple[str, ...] = (
    "<-50", "[-50,-20)", "[-20,-5)", "[-5,0)",
    "[0,+5)", "[+5,+20)", "[+20,+50)", ">+50",
)

# Minimum calibration sample count for a (tenor, bucket) cell to be used
# directly — sparse cells fall back to nearest-populated. Override per
# table via the JSON `n_min` field.
N_MIN: int = 30

# Artifact-compatibility schema: "can this engine read this file", NOT a model
# version. Bumped only when a field the engine reads changes shape or meaning.
AAVE_SCHEMA: str = "kairos.premium_table.aave.v2"

# Per-side coverage the μ quantiles are cut at: `hi` = q(level), `lo` = q(1 - level).
# Stamped into the table by the calibration; the loader refuses a table without it.
# 0.90 (an 80% two-sided interval) replaced 0.95 — the 95% level priced the tails
# the pool is also protected from by the floor, the posting cadence and the
# settlement gate, and was judged too wide to trade at.
DEFAULT_LEVEL: float = 0.90

# A5 — minimum per-side premium (continuously-compounded APY). 50bp/side →
# minimum quoted spread of 100bp. Covers the spot-vs-TWAR information edge
# (≈ 40bp at the 95th percentile at the posting cadence) plus operational slack.
FLOOR_PREMIUM: float = 0.0050           # default per-side minimum width; an entry sets its own with `minWidthBps`


def check_min_width(min_width) -> float:
    """A per-side minimum width in decimal APY: finite, 0 ≤ w < 1. None → the
    default (FLOOR_PREMIUM). It is the width the floor part lifts to — a width,
    not a bound on the posted number (that is the clamp)."""
    if min_width is None:
        return FLOOR_PREMIUM
    f = float(min_width)
    if not (math.isfinite(f) and 0.0 <= f < 1.0):
        raise ValueError(f"min_width must be a finite fraction in [0, 1), got {min_width!r}")
    return f

# Tenors the premium table is CALIBRATED on (real cells in premium_table_aave_mainnet_usdc.json). 1d is
# genuinely calibrated — a 1-day forward window barely moves, so its premium is
# ~floor across the operating range, with signal only near full utilization.
CALIBRATED_TENORS_DAYS: tuple[int, ...] = (1, 30, 60, 90)

# Tenors POSTED on-chain. MUST equal the oracle's tenorBuckets in order — every
# postRiskPremiums sends all buckets, so a mismatch reverts TenorMismatch.
# 180/365 are NOT calibrated (window-mean dilution + thin overlapping samples
# make a credible fit impossible); they are PRIOR-PRICED off an anchor tenor's
# cells plus a conservative additive markup — see ANCHOR_TENOR_DAYS / the markup.
TENORS_DAYS: tuple[int, ...] = (1, 30, 60, 90, 180, 365)

# Prior-priced tenors → the calibrated tenor whose μ cells they reuse.
ANCHOR_TENOR_DAYS: dict[int, int] = {180: 90, 365: 90}

# Additive markup (decimal APY) for prior-priced tenors, applied per side ON TOP
# of the floored anchor premium. Env-overridable per (tenor, side) via
# TENOR_MARKUP_<days>_<UP|LO> so it tunes without recalibration/redeploy.
#
# Default 0 (was +100bp@180 / +200bp@365 as a v1 safety cushion). Realized
# dispersion supports NO positive markup — window-mean dilution makes the
# long-tenor fair premium FALL with tenor (offer side −1.1pp@180 / −2.2pp@365
# above the kink; bid ~flat) — so 180/365 now price at their 90d anchor. The
# knob stays for a term-structure/vol charge if one is ever sized.
_DEFAULT_TENOR_MARKUP_APY: dict[int, dict[str, float]] = {
    180: {"up": 0.0, "lo": 0.0},
    365: {"up": 0.0, "lo": 0.0},
}

_DEFAULT_TABLE_PATH = Path(__file__).parent / "premium_table_aave_mainnet_usdc.json"
_MU_TABLE_CACHE: dict[tuple, dict] = {}    # keyed by (table path, side)


# ── Core math ─────────────────────────────────────────────────────────

# ── Strike error ─────────────────────────────────────────────────────
# The premium is added to the base-rate ring's quote, and the ring interpolates
# the index at its far boundary between anchors spaced up to half its window
# apart (`data.strike_error`). A spike inside that bracket is spread across it,
# so for hours the strike carries part of a spike the window no longer holds:
# the strike sits off the true trailing rate by a known gap.
#
# The utilization engine (`compute_risk_premium`, `compute_supply_risk_premium`)
# CANCELS that gap: its quote is centered on the clean rate over the strike
# window, and the ring's own reading at the post is subtracted through the
# `ring` shift (clean − ring, up + d, lo − d; `adapters.aave.adapter`), so ring
# plus premium lands on the center whatever the ring's lag at the post. On a
# quiet day the shift is zero.
#
# The signal engine (`models.signal_premium`) and the Morpho engine charge the
# gap instead, one-sided, as a width — the engines where the strike's move
# between posts is part of the quote:
#
#     lo += (e_max − tol)+        up += (−e_min − tol)+
#
# e_max / e_min are the error's range over the stretch a post stands for, each
# clamped to the physical bound `cap` first. Added in CC, after the re-anchors
# and the transition correction, so no guard can absorb it.


def strike_error_charge(max_cc: float, min_cc: float, cap_cc: float,
                        tolerance: float = 0.0) -> dict:
    """The per-side CC add-on for a strike error of range [min_cc, max_cc].

    Returns {"lo", "up", "max_cc", "min_cc", "clamped"}: the two charges, the
    range after clamping to ±cap_cc, and whether the clamp bound. Raises on a
    malformed range — a quote must not be posted off one.
    """
    for name, v in (("strike_error_cc", max_cc), ("strike_error_min_cc", min_cc)):
        if not math.isfinite(v):
            raise ValueError(f"{name} must be finite, got {v!r}")
    if min_cc > max_cc:
        raise ValueError(
            f"strike_error_min_cc {min_cc} exceeds strike_error_cc {max_cc} — pass "
            "the range's minimum and maximum"
        )
    if cap_cc is None or not (math.isfinite(cap_cc) and cap_cc >= 0.0):
        raise ValueError(
            "strike_error_cap_cc must be a finite non-negative bound when a strike "
            f"error is supplied, got {cap_cc!r}"
        )
    if tolerance < 0.0:
        raise ValueError(f"strike_error_tolerance must be >= 0, got {tolerance}")
    e_max = min(max(max_cc, -cap_cc), cap_cc)
    e_min = min(max(min_cc, -cap_cc), cap_cc)
    return {
        "lo": max(e_max - tolerance, 0.0),
        "up": max(-e_min - tolerance, 0.0),
        "max_cc": e_max,
        "min_cc": e_min,
        "clamped": e_max != max_cc or e_min != min_cc,
    }


def norm_util_error(u_incept: float, u_kink: float) -> float:
    """Piecewise-normalised distance-to-kink. ∈ [-1, 0] below, [0, 1] above."""
    diff = u_incept - u_kink
    return diff / (1.0 - u_kink) if u_incept >= u_kink else diff / u_kink


def _cc_to_rate(cc: float, tenor_days: int) -> float:
    """CC per-year rate → charged-basis tenor rate: (e^(cc·t) − 1)/t, t = d/365 —
    the base-rate oracle's `_applyTenorBump`, exactly (365-day year both sides)."""
    t = tenor_days / 365.0
    return math.expm1(cc * t) / t


def _rate_to_cc(rate: float, tenor_days: int) -> float:
    """Exact inverse of `_cc_to_rate`: charged tenor rate → CC per-year rate.
    Used to take the chain-read baseRate back into CC for exact composition."""
    t = tenor_days / 365.0
    return math.log1p(rate * t) / t


# Public names for the same pair. The settlement gate needs this bump too — it
# recovers the floating side's raw base from the compounded quote we read, and
# converts a CC settle rate into the fixed side's basis. Exported rather than
# re-derived so the bump has ONE definition here; `adapters/morpho/adapter.py`
# still carries a private copy, which is a cleanup item, not a second rule.
cc_to_rate = _cc_to_rate
rate_to_cc = _rate_to_cc


# ── Posted-premium composition ────────────────────────────────────────
# The two sides of a market pair are quoted off DIFFERENT base-rate oracles, and
# `Utils.probeOraclesForMarketCreation` fixes which is which: a compounded (bumped)
# quote is required in the `Cumulative` BUY_FIXED slot and rejected in every other
# slot/convention combination. So the BUY_FLOATING side is raw under EVERY
# convention, and the BUY_FIXED side is bumped only on Cumulative markets.
#
# A posted premium is a delta in the basis of the quote it is composed with, and
# the contract adds it linearly. Hence:
#
#   up = bump(base_cc + up_cc) − baseRate   when the fixed side is bumped
#      = up_cc                              when it is raw (base IS base_cc)
#   lo = lo_cc                              ALWAYS — the floating side is never bumped
#
# Getting `lo` wrong is invisible: bumped-minus-raw is 2bp at 5%/365d and 1487bp at
# 50%, so it passes every test at current rate levels and detonates under stress —
# which is the regime the premium exists for.


def compose_up(base_rate: float, base_compounded: bool | None, up_cc: float,
               tenor_days: int) -> float:
    """Posted upper premium: the charged-basis delta BUY_FIXED adds to its base.

    `base_compounded=None` is a caller that supplied a baseRate without saying what
    basis it is in. That is not a value we may default: guessing bumped when the
    quote is raw (or the reverse) is wrong at every tenor and looks like nothing.
    """
    if base_compounded is None:
        raise ValueError(
            "base_rate was supplied without base_compounded — the quote's basis "
            "comes from the oracle's own isCompoundedTenorQuote() and cannot be "
            "assumed. Pass it, or pass base_rate=None for the standalone path."
        )
    if not base_compounded:
        return up_cc
    base_cc = _rate_to_cc(base_rate, tenor_days)
    return _cc_to_rate(base_cc + up_cc, tenor_days) - base_rate


def compose_lo(lo_cc: float) -> float:
    """Posted lower premium: BUY_FLOATING's base is raw (un-bumped) on every
    convention, so the delta subtracted from it is the plain CC delta. Takes no
    baseRate by construction — a signature that cannot be called wrongly."""
    return lo_cc


# ── Posted-premium assembly: widths, then center shifts, then the clamp ──
# Every posted premium is built in the same order on both engines and both
# sides, and the returned `parts` say how much each step contributed, in the
# posted basis. Two groups and a remainder, summing exactly to the posted
# number:
#
#   width   util_tail      the engine's sided quantile at the live state
#           irm_regime     the IRM-change add-on (monotone prior; Aave only)
#           kink_anchor    what the kink anchor added on top of the state
#                          value (offer: ≥ 0, a max; Aave's bid above the
#                          kink: signed, a replacement; Morpho: ≥ 0 both sides)
#           stress_floor   what the held-pin stress floor added (Morpho only:
#                          offer for a pin up, bid for a pin down)
#           ring_error     the ring's interpolation error charged as a width,
#                          each side's part (Morpho only; the Aave utilization
#                          engine cancels it through the `ring` shift and
#                          posts 0 here)
#           floor          what the per-side floor lifted the width by
#                          (`min_width`, FLOOR_PREMIUM unless the entry
#                          sets `minWidthBps`)
#           markup         the prior-priced tenor's cushion (180d / 365d)
#   shift   center         the engine's own center against the strike
#                          (Morpho: the IRM rate at the 24h state minus the
#                          trailing blend baseRate; Aave: 0, its center IS the
#                          strike window's rate)
#           window         the quote centered on another window's rate than
#                          the one the market strikes on (`window_shift_cc`)
#           ring           the clean rate over the strike window minus the
#                          ring's own reading at the post (`ring_shift_cc`):
#                          the ring's interpolation lag, cancelled rather
#                          than charged, so ring + premium = center + width
#           irm_transition the part of a curve change the trailing baseRate
#                          has not absorbed yet (`models.irm_transition`)
#   clamp                  what the non-negativity clamp put back (≥ 0): a
#                          discount past zero stops at zero — or, on a bid
#                          that cannot go below a zero rate (`lo_cap`), what
#                          the cap took off (≤ 0)
#
# Both engines emit every name, zero where a part does not apply, so a
# breakdown reads the same whichever engine produced it.
#
# A shift is a known, signed offset between the strike and where the quote
# should be centered, and moves both sides the same way: up + s, lo − s. It
# is a correction of WHERE the quote sits, not of how wide it is, so it is
# applied after the floor (the floor is a width around the shifted center,
# not a bound on the shift) and before the clamp. The posting path cannot
# send a negative premium (`NegativeRiskPremium`), hence the clamp; it only
# ever caps a discount.
#
# The CC widths are converted to the posted basis in proportion, so the parts
# add up to the posted width to the last bit. On the exact path that basis is
# the bumped delta; on the legacy approximation the floor is applied to the
# engine width BEFORE the ring error is added, exactly as that path always
# has — kept bit-identical, as the fail-open fallback.


@dataclass(frozen=True)
class _SideWidths:
    """One side's widths in CC per year, plus the legacy approximation of the
    engine width (util_tail + irm_regime + kink_anchor) in APY, floor NOT
    applied."""

    util_tail: float
    irm_regime: float
    kink_anchor: float
    ring_error: float
    approx_width: float
    stress_floor: float = 0.0
    # How far this side's base sits inside the kink anchor, CC per year, ≥ 0:
    # the offer's below-kink shortfall (kink − base) and the bid's above-kink
    # excess (base − kink); 0 where no anchor engages. The kink anchor already
    # carries it in `kink_anchor`; the floor must carry it too, because the
    # anchor pins the POSTED side at the kink's posted side, and that is the
    # kink's floored width when the floor binds there. Without it a floor-bound
    # kink leaves the posted side tracking the base inside the anchor — the
    # crash (or push) edge the anchor exists to remove, floor-sized.
    kink_shortfall_cc: float = 0.0

    @property
    def engine_cc(self) -> float:
        return self.util_tail + self.irm_regime + self.kink_anchor + self.stress_floor

    @property
    def total_cc(self) -> float:
        return self.engine_cc + self.ring_error


WIDTH_PARTS = ("util_tail", "irm_regime", "kink_anchor", "stress_floor", "ring_error", "floor", "markup")
SHIFT_PARTS = ("center", "window", "ring", "irm_transition")
_ENGINE_WIDTHS = ("util_tail", "irm_regime", "kink_anchor", "stress_floor")


def _scaled(w: _SideWidths, names: tuple[str, ...], cc: float, posted: float) -> dict:
    """The named CC widths in the posted basis, in proportion to `posted / cc`."""
    k = (posted / cc) if cc else 0.0
    return {n: getattr(w, n) * k for n in names}


def _compose_posted(up: _SideWidths, lo: _SideWidths, *, base_rate, base_compounded,
                    tenor_days: int, markup: dict, shifts: dict, engine: str,
                    floor: float = FLOOR_PREMIUM, lo_cap: float | None = None) -> dict:
    """Widths → floor → markup → shifts → clamp, both sides. `shifts` maps a
    shift's name (SHIFT_PARTS) to its signed CC offset; a missing name is zero.
    `floor` is the per-side minimum width (decimal APY), lifted by the side's
    `kink_shortfall_cc` (in the posted basis) so the floored side is pinned at
    the kink's floored side wherever a kink anchor engages. `lo_cap`, when given,
    caps the posted lower premium (a bid cannot go below a zero rate, so the
    discount cannot exceed the strike itself); what it removes is reported in
    the clamp, negative. Returns the posted premiums, the composition mode and
    the per-side `parts`."""
    if lo_cap is not None and not (math.isfinite(lo_cap) and lo_cap >= 0.0):
        raise ValueError(f"lo_cap must be a finite non-negative number, got {lo_cap!r}")
    for name, v in shifts.items():
        if name not in SHIFT_PARTS:
            raise ValueError(f"unknown shift {name!r} — expected one of {SHIFT_PARTS}")
        if not math.isfinite(v):
            raise ValueError(f"shift {name!r} must be finite, got {v!r}")
    exact = base_rate is not None and math.isfinite(base_rate) and base_rate > 0.0
    if not exact and base_rate is not None:
        logger.warning(
            "%s(tenor=%dd): base_rate=%r unusable — falling back to the "
            "standalone APY approximation", engine, tenor_days, base_rate,
        )
    shift_cc = {n: shifts.get(n, 0.0) for n in SHIFT_PARTS}
    total_shift = sum(shift_cc.values())
    out = {}
    for side, w in (("up", up), ("lo", lo)):
        if w.kink_shortfall_cc < 0.0:
            raise ValueError(f"{side} kink_shortfall_cc must be ≥ 0, got {w.kink_shortfall_cc!r}")
        if exact:
            width = (compose_up(base_rate, base_compounded, w.total_cc, tenor_days)
                     if side == "up" else compose_lo(w.total_cc))
            # The floor in the posted basis: on the bumped offer the shortfall
            # composes like any CC delta (bump(kink) − base); on the raw bid it
            # is the plain CC excess.
            side_floor = floor + (
                compose_up(base_rate, base_compounded, w.kink_shortfall_cc, tenor_days)
                if side == "up" else w.kink_shortfall_cc
            ) if w.kink_shortfall_cc > 0.0 else floor
            floored = max(width, side_floor)
            widths = _scaled(w, _ENGINE_WIDTHS + ("ring_error",), w.total_cc, width)
            widths["floor"] = floored - width
        else:
            floored_engine = max(w.approx_width, floor + w.kink_shortfall_cc)
            floored = floored_engine + w.ring_error
            widths = _scaled(w, _ENGINE_WIDTHS, w.engine_cc, w.approx_width)
            widths["floor"] = floored_engine - w.approx_width
            widths["ring_error"] = w.ring_error
        widths["markup"] = markup[side]
        with_markup = floored + markup[side]
        # The shifts in the posted basis: on a bumped offer the bump of the
        # shifted CC delta minus the bump of the unshifted one, split across the
        # shifts in proportion; everywhere else the CC offsets themselves.
        # Sign: up + s, lo − s.
        if total_shift == 0.0:
            posted_shift = 0.0
        elif side == "up" and exact:
            posted_shift = (compose_up(base_rate, base_compounded, w.total_cc + total_shift, tenor_days)
                            - compose_up(base_rate, base_compounded, w.total_cc, tenor_days))
        else:
            posted_shift = total_shift if side == "up" else -total_shift
        k = (posted_shift / total_shift) if total_shift else 0.0
        shifted_parts = {n: v * k for n, v in shift_cc.items()}
        shifted = with_markup + posted_shift
        posted = max(shifted, 0.0)
        if side == "lo" and lo_cap is not None:
            posted = min(posted, lo_cap)
        out[side] = posted
        out[f"parts_{side}"] = {"width": widths, "shift": shifted_parts,
                                "clamp": posted - shifted}
    return {
        "up_premium_apy": out["up"],
        "lo_premium_apy": out["lo"],
        "composition": "exact-cc" if exact else "apy-approx",
        "parts": {"up": out["parts_up"], "lo": out["parts_lo"]},
    }


def borrow_rate(u: float, u_kink: float, r0: float, r1: float, r2: float) -> float:
    """IRM borrow APR at utilization u (piecewise-linear, incl. base rate)."""
    return (
        r0
        + (r1 / u_kink) * min(u, u_kink)
        + (r2 / (1.0 - u_kink)) * max(u - u_kink, 0.0)
    )


def util_from_borrow_rate(r: float, u_kink: float, r0: float, r1: float,
                          r2: float) -> float:
    """Exact inverse of `borrow_rate` — the utilization a CC borrow rate implies.

    Piecewise-linear and strictly increasing, so the inverse is closed-form.
    Result is clamped to [0, 1]: a rate outside the curve's range (an r0 change
    the caller has not picked up yet) saturates rather than raising, matching
    how the engine treats out-of-support states elsewhere.
    """
    if r1 <= 0.0 or r2 <= 0.0:
        raise ValueError(f"slopes must be positive, got r1={r1}, r2={r2}")
    r_kink = r0 + r1
    u = ((r - r0) * u_kink / r1 if r <= r_kink
         else u_kink + (r - r_kink) * (1.0 - u_kink) / r2)
    return min(max(u, 0.0), 1.0)


def util_from_supply_rate(g: float, u_kink: float, r0: float, r1: float,
                          r2: float, rf: float) -> float:
    """Exact inverse of `supply_rate`. g(u) = r_b(u)·u·(1−RF) is quadratic on
    each piece and strictly increasing on [0, 1], so each piece inverts by the
    positive root. Clamped to [0, 1] like the borrow inverse."""
    if rf >= 1.0:
        raise ValueError(f"rf must be < 1, got {rf}")
    if r1 <= 0.0 or r2 <= 0.0:
        raise ValueError(f"slopes must be positive, got r1={r1}, r2={r2}")
    target = g / (1.0 - rf)                       # r_b(u)·u
    if target <= 0.0:
        return 0.0
    if target <= (r0 + r1) * u_kink:              # below-kink piece
        a, b = r1 / u_kink, r0
    else:                                         # above-kink piece
        s2 = r2 / (1.0 - u_kink)
        a, b = s2, r0 + r1 - s2 * u_kink
    u = (-b + math.sqrt(b * b + 4.0 * a * target)) / (2.0 * a)
    return min(max(u, 0.0), 1.0)


def supply_rate(u: float, u_kink: float, r0: float, r1: float, r2: float,
                rf: float) -> float:
    """g(u) = r_b(u) · u · (1−RF) — the supply-rate identity (G1-ratified:
    reproduces the on-chain liquidityIndex to within ~1bp APR at tenor scale)."""
    return borrow_rate(u, u_kink, r0, r1, r2) * u * (1.0 - rf)


def _bucket_index(x: float) -> int:
    """Match pd.cut(bins=B_EDGES, right=True, include_lowest=True) semantics."""
    if math.isnan(x):
        raise ValueError("norm_util_error is NaN — check u_incept/u_kink inputs")
    # bisect_left on sorted edges puts boundary values into the lower bin,
    # which mirrors right-closed pd.cut bins.
    idx = bisect.bisect_left(B_EDGES, x) - 1
    return max(0, min(idx, len(B_LABELS) - 1))


def _populated_anchors(
    block: dict, n_min: int,
) -> list[tuple[float, dict, str]]:
    """Return [(anchor, cell, label)] for cells with n >= n_min, sorted by
    anchor. Anchor is the cell's empirical `state_norm_mean` — populated by
    `calibrate_aave.py`. A populated cell without `state_norm_mean` indicates a
    malformed premium table and raises."""
    pairs: list[tuple[float, dict, str]] = []
    for label in B_LABELS:
        cell = block[label]
        if cell["n"] < n_min:
            continue
        anchor = cell.get("state_norm_mean")
        if anchor is None:
            raise ValueError(
                f"premium table bucket {label!r} has n={cell['n']} but no "
                f"state_norm_mean — regenerate with `calibrate_aave.py`"
            )
        pairs.append((float(anchor), cell, label))
    return sorted(pairs)


def _interp_cell(
    x: float, anchors: list[tuple[float, dict, str]],
) -> dict:
    """Linear blend of the two populated cells bracketing x. Flat
    extrapolation outside the populated range."""
    if not anchors:
        raise ValueError(
            "premium table has no populated bucket cells — calibration unusable"
        )
    if x <= anchors[0][0]:
        return anchors[0][1]
    if x >= anchors[-1][0]:
        return anchors[-1][1]
    xs = [a for a, _, _ in anchors]
    i = max(0, bisect.bisect_left(xs, x) - 1)
    ai, ci, _ = anchors[i]
    aj, cj, _ = anchors[i + 1]
    w = (x - ai) / (aj - ai)
    return {
        "d_util_below_lo": (1 - w) * ci["d_util_below_lo"] + w * cj["d_util_below_lo"],
        "d_util_below_hi": (1 - w) * ci["d_util_below_hi"] + w * cj["d_util_below_hi"],
        "d_util_above_lo": (1 - w) * ci["d_util_above_lo"] + w * cj["d_util_above_lo"],
        "d_util_above_hi": (1 - w) * ci["d_util_above_hi"] + w * cj["d_util_above_hi"],
        "regime_up": (1 - w) * ci["regime_up"] + w * cj["regime_up"],
        "regime_down": (1 - w) * ci["regime_down"] + w * cj["regime_down"],
    }


def _reachable(cell: dict, u_incept: float, u_kink: float) -> dict:
    """Bound the interpolated Δ quantiles to the range the inception state can reach.

    By construction (`calibrate_aave.compute_path_deltas`) each channel's forward
    path average is bounded at its own inception u₀:
        Δ_below = avg(min(u, U*)) − min(u₀, U*)      ∈ [−min(u₀, U*), max(U* − u₀, 0)]
        Δ_above = avg(max(u − U*, 0)) − max(u₀ − U*, 0) ∈ [−max(u₀ − U*, 0), 1 − max(u₀, U*)]
    Every calibration row satisfies this at ITS OWN u₀, but a bucket quantile pools
    rows with different u₀ and the lookup then blends two bucket anchors, so the
    value at a given state can fall outside that state's own range. The gap that
    bites is at the kink: an inception at U* has no excess to lose, yet the blend
    with the first above-kink bucket carries that bucket's downward excess
    quantile onto it — charged on every bid at the kink and, because the
    above-kink re-anchor freezes the dispersion at x = 0, on every bid above it.
    The mirror (below-channel p95 at the kink) is a few bp on the offer. Clamping
    restores the mechanical range; no parameters, no recalibration.
    """
    excess = max(u_incept - u_kink, 0.0)
    slack = max(u_kink - u_incept, 0.0)
    out = dict(cell)
    out["d_util_below_lo"] = max(cell["d_util_below_lo"], -min(u_incept, u_kink))
    out["d_util_below_hi"] = min(cell["d_util_below_hi"], slack)
    out["d_util_above_lo"] = max(cell["d_util_above_lo"], -excess)
    out["d_util_above_hi"] = min(cell["d_util_above_hi"], 1.0 - max(u_incept, u_kink))
    return out


# ── premium table loading ───────────────────────────────────────────────────

def load_premium_table(path: str | Path | None = None, side: str = "borrow") -> dict:
    """Load and cache one side of the pool-level premium table.

    JSON schema (v3, one artifact per pool):

        {
          "version": 3,
          "pool": "aave-mainnet-usdc",
          "n_min": 30,
          "mu": {
            "<tenor_days>": {
              "<bucket_label>": {
                "n": <int>,
                "state_norm_mean": <float>,
                "d_util_below_lo": <float>, "d_util_below_hi": <float>,
                "d_util_above_lo": <float>, "d_util_above_hi": <float>
              }, ...
            }, ...
          },
          "regime": {
            "<side>": { "<tenor_days>": { "<bucket_label>":
                { "regime_up": <float>, "regime_down": <float> } } }
          },
          "content_hash": "sha256:..."
        }

    The μ quantiles are utilization-space forward deltas — side-agnostic, one
    block shared by every side of the pool. The regime wedge is rate-space and
    side-specific, so it is keyed by side. One file, one hash: borrow and
    supply premiums cannot be priced off skewed calibration versions.

    Returns the same in-memory shape as always — buckets[tenor][label] cells
    carrying both μ quantiles and this side's regime_up/regime_down — so
    `compute_risk_premiums` and `_interp_cell` are unaffected by the file
    format. Bucket labels must match B_LABELS; tenor keys are coerced to int.
    """
    p = Path(path) if path is not None else _DEFAULT_TABLE_PATH
    cache_key = (str(p.resolve()), side)
    if cache_key in _MU_TABLE_CACHE:
        return _MU_TABLE_CACHE[cache_key]

    with p.open() as f:
        raw = json.load(f)

    table = _monotone_regime_in_tenor(_normalise_table(_merge_side(raw, side, source=p)))
    _MU_TABLE_CACHE[cache_key] = table
    return table


def _monotone_regime_in_tenor(table: dict) -> dict:
    """Runtime prior: the governance wedge cannot FALL as tenor lengthens.

    The wedge is the mean time-averaged gap between the realized rate path and
    the path the entry-time curve would have produced. Two things make it grow
    with tenor and nothing makes it shrink:

      * a longer window CONTAINS a shorter one, so it can only capture more
        governance events;
      * a change landing `s` days in leaves a gap for `T-s` of the `T` days, so
        the time-average is `Δ·(T-s)/T`, which rises with `T`.

    The fitted numbers are not monotone — on the shipped table `regime_up` in
    `[+20,+50)` runs 0.000 / 1.825% / 3.492% / 2.817% across 1/30/60/90d, from
    cells with ~19 effective observations. A 90-day swap priced below a 60-day
    one is estimation noise, and it is the first thing anyone will ask about.

    So take a running max across tenor, exactly as `_monotone_regime` already
    does across utilization and for the same reason: a censored cell must not
    erase risk its neighbours measured. Applied at LOAD time so the JSON stays
    pure data — every prior in this model lives in code, not in the artifact.

    Deliberately NOT applied to the μ quantiles. Those are SUPPOSED to fall with
    tenor: averaging over a longer window dilutes any deviation, which is exactly
    why 180d/365d carry an explicit markup instead.
    """
    tenors = sorted(table["buckets"])
    for label in B_LABELS:
        run_pos = run_neg = 0.0
        for t in tenors:
            cell = table["buckets"][t][label]
            run_pos = max(run_pos, cell["regime_up"])
            run_neg = max(run_neg, cell["regime_down"])
            cell["regime_up"] = run_pos
            cell["regime_down"] = run_neg
    return table


def _merge_side(raw: dict, side: str, source) -> dict:
    """v3 pool-level file → legacy per-side dict (μ + regime merged per cell)."""
    if raw.get("schema") != AAVE_SCHEMA or "util_deltas" not in raw or "regime" not in raw:
        raise ValueError(
            f"{source}: not a {AAVE_SCHEMA} premium table (schema="
            f"{raw.get('schema')!r}) — regenerate with calibrate_aave.py"
        )
    level = raw.get("level")
    if not isinstance(level, (int, float)) or isinstance(level, bool) \
            or not math.isfinite(level) or not 0.5 < level < 1.0:
        raise ValueError(
            f"{source}: `level` must be a number in (0.5, 1) — got {level!r}. "
            "The quantile the μ cells are cut at is part of what they mean, so a "
            "table that does not say it cannot be priced from."
        )
    if side not in raw["regime"]:
        raise ValueError(
            f"{source}: no regime block for side={side!r} — "
            f"available: {sorted(raw['regime'])}"
        )
    buckets: dict = {}
    for tenor, block in raw["util_deltas"].items():
        regime_block = raw["regime"][side].get(tenor)
        if regime_block is None:
            raise ValueError(
                f"{source}: regime[{side!r}] missing tenor {tenor} — the regime "
                "block must cover every μ tenor (fail closed: a silent zero "
                "would price with no regime add-on)"
            )
        buckets[tenor] = {}
        for label, cell in block.items():
            try:
                r = regime_block[label]
                merged = dict(cell)
                merged["regime_up"] = r["regime_up"]
                merged["regime_down"] = r["regime_down"]
            except KeyError as e:
                raise ValueError(
                    f"{source}: regime[{side!r}][{tenor}] missing cell {label!r} "
                    "(or its pos/neg keys) — refusing to default to zero"
                ) from e
            buckets[tenor][label] = merged
    out = {"buckets": buckets, "side": side}
    for key in ("n_min", "level", "content_hash", "calibrated_at", "panel",
                "version", "tenors_days", "pool"):
        if key in raw:
            out[key] = raw[key]
    return out


def _normalise_table(raw: dict) -> dict:
    if "buckets" not in raw:
        raise ValueError("premium table JSON missing required 'buckets' key")
    out = {
        "n_min": int(raw.get("n_min", N_MIN)),
        "buckets": {
            int(t): _normalise_tenor_block(block, tenor_key=t)
            for t, block in raw["buckets"].items()
        },
    }
    # Pass through metadata used by consumers (provenance/diagnostics:
    # content_hash tags which table produced a quote) without touching
    # the lookup-relevant shape above.
    for key in ("content_hash", "calibrated_at", "panel", "version",
                "tenors_days", "pool", "side", "level"):
        if key in raw:
            out[key] = raw[key]
    return out


def _normalise_tenor_block(block: dict, tenor_key) -> dict:
    out = {}
    for label in B_LABELS:
        if label not in block:
            # Missing cell → n=0 → excluded from interpolation on lookup.
            out[label] = {
                "n": 0,
                "state_norm_mean": None,
                "d_util_below_lo": 0.0,
                "d_util_below_hi": 0.0,
                "d_util_above_lo": 0.0,
                "d_util_above_hi": 0.0,
                "regime_up": 0.0,
                "regime_down": 0.0,
            }
            continue
        cell = block[label]
        x_mean = cell.get("state_norm_mean")
        out[label] = {
            "n": int(cell["n"]),
            "state_norm_mean": float(x_mean) if x_mean is not None else None,
            "d_util_below_lo": float(cell["d_util_below_lo"]),
            "d_util_below_hi": float(cell["d_util_below_hi"]),
            "d_util_above_lo": float(cell["d_util_above_lo"]),
            "d_util_above_hi": float(cell["d_util_above_hi"]),
            "regime_up": float(cell["regime_up"]),
            "regime_down": float(cell["regime_down"]),
        }
    extra = set(block) - set(B_LABELS)
    if extra:
        logger.warning(
            "premium table tenor=%s has unknown bucket labels: %s", tenor_key, sorted(extra),
        )
    return out


# ── Pricing ───────────────────────────────────────────────────────────

def _tenor_markup(tenor_days: int) -> dict[str, float]:
    """Per-side additive markup (decimal APY) for a prior-priced tenor.

    Defaults from `_DEFAULT_TENOR_MARKUP_APY`; each side overridable via the
    env var `TENOR_MARKUP_<days>_<UP|LO>` (e.g. `TENOR_MARKUP_365_LO=0.025`) so
    the conservatism dial moves without recalibration or redeploy. An override
    that isn't a **finite, non-negative** float is ignored (default used) with a
    warning rather than corrupting the quote — a negative value would break the
    prior-priced ≥ anchor invariant and could push a side below the floor, and
    NaN/inf would propagate into the posted rates. Returns `{"up": 0.0,
    "lo": 0.0}` for calibrated tenors.
    """
    base = _DEFAULT_TENOR_MARKUP_APY.get(tenor_days, {"up": 0.0, "lo": 0.0})
    out: dict[str, float] = {}
    for side in ("up", "lo"):
        env = os.environ.get(f"TENOR_MARKUP_{tenor_days}_{side.upper()}")
        if env is None:
            out[side] = base[side]
            continue
        try:
            val = float(env)
        except ValueError:
            val = math.nan
        if not math.isfinite(val) or val < 0.0:
            logger.warning(
                "ignoring invalid TENOR_MARKUP_%d_%s=%r (need finite, non-negative); "
                "using default %.4f",
                tenor_days, side.upper(), env, base[side],
            )
            out[side] = base[side]
        else:
            out[side] = val
    return out


# Max spread, in CC, between the per-tenor baseRates once each is inverted back
# through its own tenor bump. They all descend from the SAME TWAR window, so
# they must agree; a wider spread means a stale or mismatched oracle tenor and
# we fall back to the sampled read rather than price off it.
TWAR_TENOR_AGREEMENT_CC: float = 5e-4        # 5bp


def twar_implied_util(
    base_by_tenor: dict[int, float] | None,
    u_kink: float,
    r0: float,
    r1: float,
    r2: float,
    *,
    base_compounded: bool,
    side: str = "borrow",
    rf: float = 0.0,
    transition=None,
) -> float | None:
    """Utilization implied by the base-rate oracle's TWAR, or None to fall back.

    The premium keys off utilization while the baseRate it is composed onto is
    the TWAR of the *rate*. On a convex kinked IRM those are different points:
    mean(r(u)) ≠ r(mean(u)). Feeding the sampled mean utilization therefore
    prices the premium at a state the baseRate does not describe, and the gap
    opens exactly when someone holds a level for part of the window — a control
    an attacker has and an honest market does not exercise.

    Inverting the oracle's own TWAR removes the mismatch by construction: the
    premium and the baseRate then describe the same state. Returns None (caller
    keeps the sampled read) whenever the oracle is unavailable or its tenors
    disagree — this refinement must never block posting.

    `transition` (models.irm_transition.IrmTransition): set when a curve change
    landed inside the averaging window. The published average was then produced
    partly by the OLD curve, so inverting through the live one returns the wrong
    state — too low after a hike, so the premium comes out too small. Given the
    transition we invert the BLENDED curve instead, which is correct at every
    point in the window rather than only at its start. BOTH sides do this: the
    supply blend collapses to `A·u + B·u²` on each inter-kink segment, so it is
    closed-form too (see `util_from_blended_supply_rate`).
    """
    if not base_by_tenor:
        return None
    ccs = []
    for tenor_days, base in base_by_tenor.items():
        if base is None or not math.isfinite(base) or base <= 0.0:
            continue
        ccs.append(_rate_to_cc(base, tenor_days) if base_compounded else base)
    if not ccs:
        return None
    if max(ccs) - min(ccs) > TWAR_TENOR_AGREEMENT_CC:
        logger.warning(
            "baseRate tenors disagree by %.1fbp in CC (max %.4f, min %.4f) — "
            "falling back to the sampled utilization read",
            (max(ccs) - min(ccs)) * 1e4, max(ccs), min(ccs),
        )
        return None
    cc = statistics.median(ccs)                  # one bad tenor cannot steer it
    return util_from_cc(cc, u_kink, r0, r1, r2, side=side, rf=rf, transition=transition)


def util_from_cc(
    cc: float,
    u_kink: float,
    r0: float,
    r1: float,
    r2: float,
    *,
    side: str = "borrow",
    rf: float = 0.0,
    transition=None,
) -> float | None:
    """Invert an averaged CC rate through the side's rate map. Returns None if
    the rate cannot be placed on the curve.

    Shared by both routes to the pricing state — the base-rate oracle's TWAR
    and the index reconstruction that stands in for it — so the two can never
    disagree about how a rate becomes a utilization.
    """
    try:
        if transition is not None:
            # Mid-transition the published average was produced partly by the OLD
            # curve, so inverting through the live one lands on the wrong state.
            # Both sides invert their own blend; each is exact, neither searches.
            from models.irm_transition import (
                util_from_blended_rate,
                util_from_blended_supply_rate,
            )
            if side == "supply":
                return util_from_blended_supply_rate(cc, transition, rf)
            return util_from_blended_rate(cc, transition)
        if side == "supply":
            return util_from_supply_rate(cc, u_kink, r0, r1, r2, rf)
        return util_from_borrow_rate(cc, u_kink, r0, r1, r2)
    except (ValueError, ZeroDivisionError) as e:
        logger.warning("rate inversion failed (%s) — no implied state from this source", e)
        return None


def compute_risk_premium(
    u_incept: float,
    u_kink: float,
    r1: float,
    r2: float,
    tenor_days: int,
    premium_table: dict | None = None,
    n_min: int | None = None,
    base_rate: float | None = None,
    base_compounded: bool | None = None,
    transition=None,
    window_shift_cc: float = 0.0,
    ring_shift_cc: float = 0.0,
    min_width: float | None = None,
) -> dict:
    """Return the standalone upper/lower premium (APY) for a single tenor.

    Premiums are added/subtracted to baseRate by the consumer:
        fixed_offer = baseRate + up_premium_apy
        fixed_bid   = baseRate - lo_premium_apy

    `base_rate` (optional): this tenor's baseRate as read from the market's
    base-rate oracle (charged basis). When provided, the premium is composed
    EXACTLY in CC space — the channel sums are CC-rate deltas, and rates add
    in CC, not in APY:

        up(T) = bump(base_cc + up_cc, T) − baseRate(T),  base_cc = inv_bump(baseRate)

    (mirror for lo). When absent (None / non-finite / ≤ 0 — e.g. the oracle
    is unset, stale, or the read failed) the function FALLS BACK to the
    original standalone approximation `expm1(channel sum)`, preserving today's
    behavior bit-for-bit — so premium posting never depends on base-oracle
    health. The dropped cross-term of the approximation is ≈
    baseRate·premium·(T/365): sub-bp at current levels, a few bp at 365d.

    `window_shift_cc` (optional): a known CC offset between the rate the market
    strikes on and the rate this quote should be centered on (e.g. the 24h
    rate for a market struck on a 12h ring). A center shift: applied as
    up + d, lo − d after every width (see `_compose_posted`); the posted
    premium is then clamped at zero. Zero leaves the quote bit-identical.

    `ring_shift_cc` (optional): the clean rate over the strike window minus the
    ring's own reading at the post (see STRIKE ERROR above) — the ring's
    interpolation lag, cancelled the same way: up + d, lo − d. With it, ring
    plus premium equals the center plus the width whatever the lag at the
    post. Zero leaves the quote bit-identical.

    `transition` is the other center shift: the part of a curve change the
    trailing baseRate has not absorbed yet, signed (positive after a hike).

    `min_width` (optional): the per-side minimum width, decimal APY; None →
    FLOOR_PREMIUM. An entry sets it with `minWidthBps`. The `floor` part of
    the breakdown is what this lifted the width by.

    The returned `parts` carry every component of each posted side by name,
    in the posted basis — `width`, `shift` and `clamp` — summing exactly to
    the posted premium.
    """
    if not (0.0 < u_kink < 1.0):
        raise ValueError(
            f"u_kink must be in (0, 1), got {u_kink} — check live IRM read"
        )
    if not (0.0 <= u_incept <= 1.0):
        raise ValueError(
            f"u_incept must be in [0, 1], got {u_incept} — check live utilization read"
        )

    table = premium_table if premium_table is not None else load_premium_table()
    nm = n_min if n_min is not None else table.get("n_min", N_MIN)

    # Prior-priced status is defined by POLICY (ANCHOR_TENOR_DAYS), checked
    # FIRST — not inferred from table absence. Otherwise an accidental/future μ
    # cell for 180/365 would silently demote them to "calibrated" and drop the
    # conservative markup. Prior-priced tenors always reuse their anchor's cells
    # (+ markup after the floor, below); calibrated tenors take the direct path.
    anchor = ANCHOR_TENOR_DAYS.get(tenor_days)
    if anchor is not None:
        lookup_tenor = anchor
        if anchor not in table["buckets"]:
            raise KeyError(
                f"premium table missing anchor {anchor}d for prior-priced {tenor_days}d "
                f"(have: {sorted(table['buckets'])})"
            )
    elif tenor_days in table["buckets"]:
        lookup_tenor = tenor_days
    else:
        raise KeyError(
            f"premium table missing tenor {tenor_days}d (have: {sorted(table['buckets'])})"
        )
    block = table["buckets"][lookup_tenor]

    x = norm_util_error(u_incept, u_kink)
    anchors = _populated_anchors(block, nm)
    cell = _reachable(_interp_cell(x, anchors), u_incept, u_kink)

    # Diagnostic-only label — the bucket *containing* x_norm. Note that
    # the lookup blends two adjacent cells, so this label does not point
    # to a single source cell.
    label = B_LABELS[_bucket_index(x)]
    if x < anchors[0][0] or x > anchors[-1][0]:
        logger.info(
            "tenor=%dd x_norm=%.4f outside populated anchor range "
            "[%.4f, %.4f] → flat extrapolation from %s",
            tenor_days, x, anchors[0][0], anchors[-1][0],
            anchors[0][2] if x < anchors[0][0] else anchors[-1][2],
        )

    # Channel slopes — IRM's piecewise-linear amplification per unit Δ in
    # below-kink / above-kink utilization respectively.
    s_below = r1 / u_kink
    s_above = r2 / (1.0 - u_kink)

    # IRM-change regime add-on with the MONOTONICITY PRIOR. Governance hikes
    # get likelier under stress (regime⁺ non-decreasing in u) and cuts likelier
    # in slack (regime⁻ non-increasing in u). This is the runtime equivalent of
    # a cummax over the u-grid: for a piecewise-linear interpolant it is exactly
    # max(interp(x), max over anchors on the relevant side). It prevents a
    # censored single-episode cell from erasing risk carried by its neighbours.
    regime_up, regime_down = _monotone_regime(cell, anchors, x)

    # The engine's spread at the live state, per side: the sided tail alone, and
    # with the regime add-on (`up_apr` / `lo_apr`). Both sides are always
    # evaluated here so the breakdown can say what a re-anchor changed.
    tail_up = _sided_dispersion(cell, s_below, s_above, 0.0, "up")
    tail_lo = _sided_dispersion(cell, s_below, s_above, 0.0, "lo")
    up_apr = tail_up + regime_up
    lo_apr = tail_lo + regime_down

    # Offer RE-ANCHOR below the kink — the mirror of the bid re-anchor above it,
    # and the manipulation guard for the crash direction.
    #
    # Without it the offer tracks baseRate all the way down, so an attacker who
    # supplies into the pool for a few hours locks a fixed rate cheaper than the
    # honest one by the full amount they moved the rate. Measured on the live μ
    # table: crashing Aave USDC from 90.3% to 85% yields +56bp — more than the
    # entire A5 floor — for ~$1k of foregone yield.
    #
    # The anchor is the kink: below U* the IRM's restoring force is ~29× weaker
    # than above it, so the rate does NOT mechanically return, and the offer must
    # not price as though a manufactured low state will persist. Structurally
    #     base_cc − kink_cc = r1·x_norm     (x ≤ 0 below the kink; r0 cancels)
    # so subtracting that drift pins the offer at kinkRate + dispersion.
    #
    # Taken as a MAX against the engine value, never a replacement: deep below
    # the kink the engine's own upside quantiles can exceed the anchored level,
    # and a guard must only ever WIDEN the quoted spread. At x = 0 the drift is
    # zero and dispersion is the engine value, so up is continuous across U*.
    if x < 0.0:
        cell0 = _reachable(_interp_cell(0.0, anchors), u_kink, u_kink)
        regime_pos0, _ = _monotone_regime(cell0, anchors, 0.0)
        dispersion_up = _sided_dispersion(cell0, s_below, s_above, regime_pos0, "up")
        drift = r1 * x                      # ≤ 0 — baseRate's shortfall vs kinkRate
        up_cc = max(up_apr, dispersion_up - drift)
        up_width_approx = max(
            math.exp(up_apr) - 1.0,
            (math.exp(dispersion_up) - 1.0) - drift,   # drift outside the exp, as lo does
        )
        offer_reanchored = up_cc > up_apr
    else:
        up_cc = up_apr
        up_width_approx = math.exp(up_apr) - 1.0
        offer_reanchored = False

    # Lo premium (bid side).
    #   x <= 0 (at/below kink): the standard engine spread (lo quantiles + regime⁻).
    #   x  > 0 (above kink):    RE-ANCHORED toward a bid of kinkRate − dispersion.
    # The structural reversion drift base − kinkRate ≈ r2·x_norm (r0, r1 cancel — no
    # absolute rate level needed); dispersion is the engine lo frozen at the kink.
    # The resulting bid is APPROXIMATELY flat: the contract tenor-bumps baseRate while
    # this drift is the un-bumped cc term, so the bid slopes up ~0.2pp across the
    # above-kink range — small, monotone, and the right sign for partial (≈94%, not
    # full) reversion. The drift uses the posted u_incept/IRM, so above the kink its
    # freshness is bounded by the posting cadence — raise the post frequency under
    # stress rather than moving the drift on-chain.
    if x > 0.0:
        cell0 = _reachable(_interp_cell(0.0, anchors), u_kink, u_kink)
        _, regime_neg0 = _monotone_regime(cell0, anchors, 0.0)
        # dispersion = the FULL engine lo frozen at the kink (both lo channels +
        # regime⁻) so lo is continuous across U*. The reversion drift r2·x_norm
        # is handled differently per composition mode:
        #   apy-approx: added in APY space (outside the exp), not inside it —
        #     inside the PREMIUM-ALONE exp its convexity makes lo outgrow
        #     baseRate and the bid bends *down* above the kink. Added linearly,
        #     the bid stays ~flat with a small upward slope.
        #   exact-cc: composed in CC (inside lo_cc, below) — safe there because
        #     the baseRate's own convexity cancels the drift's: the bid becomes
        #     bump(base_cc − dispersion − r2·x) ≈ bump(kink_cc − dispersion),
        #     i.e. exactly the bumped re-anchor target, flat by construction.
        #     Note this means the exact-vs-approx gap on THIS branch is not
        #     purely the baseRate cross-term (the drift moves inside the exp
        #     too); magnitudes stay bp-scale at current rates either way.
        dispersion = _sided_dispersion(cell0, s_below, s_above, regime_neg0, "lo")
        lo_cc = dispersion + r2 * x            # CC delta (exact path composes this)
        lo_width_approx = (math.exp(dispersion) - 1.0) + r2 * x
    else:
        lo_cc = lo_apr
        lo_width_approx = math.exp(lo_apr) - 1.0

    # IRM-TRANSITION CENTER SHIFT. The baseRate this premium composes onto is a
    # trailing average, so for one window after a curve change it is stale — and
    # unlike the state error above, we cannot fix it at the source: the contract
    # reads the oracle. The premium is the only lever: the un-absorbed part of
    # the step, a known signed number, shifts the quote's center (a hike moves
    # both sides up, a cut both sides down) — see `_compose_posted`.
    irm_shift = 0.0
    if transition is not None:
        from models.irm_transition import level_error
        irm_shift = level_error(u_incept, transition, side="borrow")

    # Prior-priced tenors: the conservative markup is added AFTER the floor so
    # the cushion is additive to (not absorbed by) the floor — the anchor premium
    # is already ≥ floor, so the markup is pure incremental width on both sides.
    prior_priced = tenor_days in ANCHOR_TENOR_DAYS
    markup = _tenor_markup(tenor_days) if prior_priced else {"up": 0.0, "lo": 0.0}

    # The anchors' shortfalls (≥ 0, zero where no anchor engages), so the floor
    # is pinned at the kink along with the engine width — see `_SideWidths`.
    up_shortfall_cc = max(-r1 * x, 0.0)          # below the kink: kinkRate − base
    lo_shortfall_cc = max(r2 * x, 0.0)           # above the kink: base − kinkRate
    posted = _compose_posted(
        _SideWidths(util_tail=tail_up, irm_regime=regime_up, kink_anchor=up_cc - up_apr,
                    ring_error=0.0, approx_width=up_width_approx,
                    kink_shortfall_cc=up_shortfall_cc),
        _SideWidths(util_tail=tail_lo, irm_regime=regime_down, kink_anchor=lo_cc - lo_apr,
                    ring_error=0.0, approx_width=lo_width_approx,
                    kink_shortfall_cc=lo_shortfall_cc),
        base_rate=base_rate, base_compounded=base_compounded, tenor_days=tenor_days,
        markup=markup, shifts={"window": window_shift_cc, "ring": ring_shift_cc,
                               "irm_transition": irm_shift},
        engine="compute_risk_premium", floor=check_min_width(min_width),
    )
    composition = posted["composition"]

    return {
        "up_premium_apy": posted["up_premium_apy"],
        "lo_premium_apy": posted["lo_premium_apy"],
        "parts": posted["parts"],
        "window_shift_cc": window_shift_cc,
        "ring_shift_cc": ring_shift_cc,
        "irm_transition_shift_cc": irm_shift,
        "min_width": check_min_width(min_width),
        "regime_pos_apy": math.exp(regime_up) - 1.0,
        "regime_neg_apy": math.exp(regime_down) - 1.0,
        "x_norm": x,
        "bucket": label,
        "tenor_days": tenor_days,
        "prior_priced": prior_priced,
        "anchor_tenor_days": lookup_tenor if prior_priced else None,
        "markup_up_apy": markup["up"],
        "markup_lo_apy": markup["lo"],
        "composition": composition,
        # True when the below-kink offer anchor is what set `up` (i.e. it bound
        # over the engine value). Instrumentation: how often, and by how much,
        # the manipulation guard is distorting honest quotes.
        "offer_reanchored": offer_reanchored,
        # baseRate(T) read from the market's base-rate oracle — NOT the IRM's
        # r0 (which travels as `base_rate` elsewhere in this pipeline).
        "oracle_base_rate": base_rate if composition == "exact-cc" else None,
    }


def compute_risk_premiums(
    u_incept: float,
    u_kink: float,
    r1: float,
    r2: float,
    premium_table: dict | None = None,
    tenors_days: Iterable[int] = TENORS_DAYS,
    n_min: int | None = None,
    base_by_tenor: dict | None = None,
    base_compounded: bool | None = None,
    transition=None,
    window_shifts: dict | None = None,
    ring_shifts: dict | None = None,
    min_width: float | None = None,
) -> list[dict]:
    """Multi-tenor wrapper. Returns one dict per requested tenor.

    `base_by_tenor` (optional): {tenor_days: baseRate} from the market's
    base-rate oracle — enables exact-CC composition per tenor; missing
    entries (or None) fall back to the standalone approximation per tenor.

    `window_shifts` / `ring_shifts` (optional): {tenor_days: CC offset} — see
    `compute_risk_premium(window_shift_cc=..., ring_shift_cc=...)`; a tenor
    with no entry is not shifted."""
    table = premium_table if premium_table is not None else load_premium_table()
    return [
        compute_risk_premium(
            u_incept, u_kink, r1, r2, tenor_days=t,
            premium_table=table, n_min=n_min,
            base_rate=(base_by_tenor or {}).get(t),
            base_compounded=base_compounded,
            transition=transition,
            window_shift_cc=(window_shifts or {}).get(t, 0.0),
            ring_shift_cc=(ring_shifts or {}).get(t, 0.0),
            min_width=min_width,
        )
        for t in tenors_days
    ]


# ── Supply-side pricing ───────────────────────────────────────────────
# Same μ statistics ∘ the supply map. The μ quantiles are utilization-space
# forecasts and carry over unchanged (the pool-level table's shared `mu`
# block); what changes is how a Δu moves the rate:
#
#     borrow:  Δr = s_channel · Δu                     (level-free)
#     supply:  Δr = (1−RF)·(r_b(u) + u·s_channel)·Δu   (level-DEPENDENT)
#
# so the supply channel slopes consume the live base rate (r0) and reserve
# factor (RF) — both quorum-read on-chain facts (data/aave_live.py). The
# regime add-on must come from the table's `regime.supply` block (whole-map
# wedge g_live − g_entry incl. r0/RF, in supply-rate space) — borrow regime
# numbers are wrong for supply by ~the map slope.


def _sided_dispersion(cell: dict, slope_below: float, slope_above: float,
                      regime: float, side: str) -> float:
    """The engine's own spread for one side, at one state.

    This expression was written out eight times — engine and re-anchor, up and lo,
    borrow and supply — and had already drifted between copies. Sign-correct gating
    (README §3.2): each Δ quantile bounds exactly one side, so `up` takes the `hi`
    channels positive and `lo` takes the `lo` channels negated.

    The slopes are what actually differ between the call sites: borrow passes the
    IRM channel slopes, supply passes the supply-map slopes, and the re-anchor sites
    pass whichever of those is FROZEN AT THE KINK — which is the whole point of an
    anchor, and the reason this takes slopes as arguments rather than deriving them.
    """
    if side == "up":
        below, above = cell["d_util_below_hi"], cell["d_util_above_hi"]
    else:
        below, above = -cell["d_util_below_lo"], -cell["d_util_above_lo"]
    return slope_below * max(0.0, below) + slope_above * max(0.0, above) + regime


def _monotone_regime(cell: dict, anchors, x: float) -> tuple[float, float]:
    """Runtime monotonicity prior: regime⁺ non-decreasing in u, regime⁻
    non-increasing."""
    pos = max(0.0, cell["regime_up"])
    neg = max(0.0, cell["regime_down"])
    for a_x, a_cell, _ in anchors:
        if a_x <= x and a_cell["regime_up"] > pos:
            pos = a_cell["regime_up"]
        if a_x >= x and a_cell["regime_down"] > neg:
            neg = a_cell["regime_down"]
    return pos, neg


def compute_supply_risk_premium(
    u_incept: float,
    u_kink: float,
    r0: float,
    r1: float,
    r2: float,
    rf: float,
    tenor_days: int,
    premium_table: dict | None = None,
    n_min: int | None = None,
    base_rate: float | None = None,
    base_compounded: bool | None = None,
    transition=None,
    window_shift_cc: float = 0.0,
    ring_shift_cc: float = 0.0,
    min_width: float | None = None,
) -> dict:
    """Standalone upper/lower premium (APY) for one tenor of the SUPPLY market.

    Same consumer contract as the borrow engine:
        fixed_offer = baseRate + up_premium_apy
        fixed_bid   = baseRate - lo_premium_apy
    where baseRate is the supply-index TWAR (IndexBaseRateV1 over
    liquidityIndex) and `base_rate` (optional) is that oracle's read for this
    tenor, enabling exact-CC composition with the same fail-open fallback as
    the borrow engine.

    `premium_table` must be loaded with side="supply" — its regime cells are the
    supply-space wedge. Deliberate differences from the borrow engine:

      * Channel slopes are evaluated at the inception state (u_incept, live
        curve). The supply map is convex per piece, so the linearization
        overstates the downside (conservative for the bid) and slightly
        understates the upside; backtest-validated as parity vs borrow.
      * The above-kink bid re-anchor uses the EXACT drift
        g(u) − g(u_kink) = (1−RF)·(u·r_b(u) − u_kink·r_kink). The borrow
        drift's "r0/r1 cancel — no absolute level needed" property does NOT
        carry over: this function consumes live r0 and RF.
    """
    if not (0.0 < u_kink < 1.0):
        raise ValueError(
            f"u_kink must be in (0, 1), got {u_kink} — check live IRM read"
        )
    if not (0.0 <= u_incept <= 1.0):
        raise ValueError(
            f"u_incept must be in [0, 1], got {u_incept} — check live utilization read"
        )
    if not (0.0 <= rf < 1.0):
        raise ValueError(
            f"rf must be in [0, 1), got {rf} — check live reserve-factor read"
        )
    if r0 < 0.0:
        raise ValueError(f"r0 must be >= 0, got {r0} — check live IRM read")

    table = premium_table if premium_table is not None else load_premium_table(side="supply")
    if table.get("side", "supply") != "supply":
        raise ValueError(
            f"supply pricing needs a side='supply' premium table, got side="
            f"{table.get('side')!r} — its regime cells are in the wrong space"
        )
    nm = n_min if n_min is not None else table.get("n_min", N_MIN)

    anchor = ANCHOR_TENOR_DAYS.get(tenor_days)
    if anchor is not None:
        lookup_tenor = anchor
        if anchor not in table["buckets"]:
            raise KeyError(
                f"premium table missing anchor {anchor}d for prior-priced {tenor_days}d "
                f"(have: {sorted(table['buckets'])})"
            )
    elif tenor_days in table["buckets"]:
        lookup_tenor = tenor_days
    else:
        raise KeyError(
            f"premium table missing tenor {tenor_days}d (have: {sorted(table['buckets'])})"
        )
    block = table["buckets"][lookup_tenor]

    x = norm_util_error(u_incept, u_kink)
    anchors = _populated_anchors(block, nm)
    cell = _reachable(_interp_cell(x, anchors), u_incept, u_kink)

    label = B_LABELS[_bucket_index(x)]
    if x < anchors[0][0] or x > anchors[-1][0]:
        logger.info(
            "supply tenor=%dd x_norm=%.4f outside populated anchor range "
            "[%.4f, %.4f] → flat extrapolation from %s",
            tenor_days, x, anchors[0][0], anchors[-1][0],
            anchors[0][2] if x < anchors[0][0] else anchors[-1][2],
        )

    # Borrow channel slopes and their supply-map versions, evaluated at the
    # inception state (level-dependent — see the section comment above).
    s_below = r1 / u_kink
    s_above = r2 / (1.0 - u_kink)
    r_b_inc = borrow_rate(u_incept, u_kink, r0, r1, r2)
    gs_below = (1.0 - rf) * (r_b_inc + u_incept * s_below)
    gs_above = (1.0 - rf) * (r_b_inc + u_incept * s_above)

    regime_up, regime_down = _monotone_regime(cell, anchors, x)

    tail_up = _sided_dispersion(cell, gs_below, gs_above, 0.0, "up")
    tail_lo = _sided_dispersion(cell, gs_below, gs_above, 0.0, "lo")
    up_apr = tail_up + regime_up
    lo_apr = tail_lo + regime_down

    # Offer re-anchor below the kink — same guard as the borrow engine, in supply
    # space. The supply map is `g(u) = r_b(u)·u·(1−RF)`, so a crash hits it twice
    # (rate and multiplier both fall) and moves it 1.1×–1.7× further than the
    # borrow rate for the same utilization move — this side is MORE exposed, not
    # less. Drift is the exact mechanism magnitude g(u) − g(u_kink), matching the
    # above-kink bid re-anchor; r0 and RF do not cancel here either.
    if x < 0.0:
        cell0 = _reachable(_interp_cell(0.0, anchors), u_kink, u_kink)
        regime_pos0, _ = _monotone_regime(cell0, anchors, 0.0)
        r_kink_up = r0 + r1
        gsk_below_up = (1.0 - rf) * (r_kink_up + u_kink * s_below)
        gsk_above_up = (1.0 - rf) * (r_kink_up + u_kink * s_above)
        dispersion_up = _sided_dispersion(
            cell0, gsk_below_up, gsk_above_up, regime_pos0, "up")
        drift_up = (
            supply_rate(u_incept, u_kink, r0, r1, r2, rf)
            - u_kink * r_kink_up * (1.0 - rf)
        )                                   # ≤ 0 below the kink
        up_cc = max(up_apr, dispersion_up - drift_up)
        up_width_approx = max(
            math.exp(up_apr) - 1.0,
            (math.exp(dispersion_up) - 1.0) - drift_up,
        )
        offer_reanchored = up_cc > up_apr
    else:
        up_cc = up_apr
        up_width_approx = math.exp(up_apr) - 1.0
        offer_reanchored = False

    if x > 0.0:
        # Above-kink bid re-anchor, supply space: dispersion is the engine lo
        # frozen at the kink STATE (slopes at u_kink, r_kink); drift is the
        # exact mechanism-predicted reversion magnitude g(u) − g(u_kink).
        # Same per-composition-mode handling as the borrow engine (drift
        # outside the exp on the approx path, inside lo_cc on the exact path).
        cell0 = _reachable(_interp_cell(0.0, anchors), u_kink, u_kink)
        _, regime_neg0 = _monotone_regime(cell0, anchors, 0.0)
        r_kink = r0 + r1
        gsk_below = (1.0 - rf) * (r_kink + u_kink * s_below)
        gsk_above = (1.0 - rf) * (r_kink + u_kink * s_above)
        dispersion = _sided_dispersion(cell0, gsk_below, gsk_above, regime_neg0, "lo")
        drift = (
            supply_rate(u_incept, u_kink, r0, r1, r2, rf)
            - u_kink * r_kink * (1.0 - rf)
        )
        lo_cc = dispersion + drift          # CC delta (exact path composes this)
        lo_width_approx = (math.exp(dispersion) - 1.0) + drift
    else:
        lo_cc = lo_apr
        lo_width_approx = math.exp(lo_apr) - 1.0

    # IRM-transition center shift — see the borrow engine. Sized through the
    # SUPPLY map, because the same curve change lands on the supply rate scaled by
    # u·(1-reserveFactor), not one-for-one.
    irm_shift = 0.0
    if transition is not None:
        from models.irm_transition import level_error
        irm_shift = level_error(u_incept, transition, side="supply", rf=rf)

    prior_priced = tenor_days in ANCHOR_TENOR_DAYS
    markup = _tenor_markup(tenor_days) if prior_priced else {"up": 0.0, "lo": 0.0}

    # Composition — the borrow engine's, shared (`_compose_posted`).
    # The anchors' shortfalls in supply space (exact map, ≥ 0, zero where no
    # anchor engages) — see `_SideWidths`.
    g_kink = u_kink * (r0 + r1) * (1.0 - rf)
    g_inc = supply_rate(u_incept, u_kink, r0, r1, r2, rf)
    up_shortfall_cc = max(g_kink - g_inc, 0.0)
    lo_shortfall_cc = max(g_inc - g_kink, 0.0)
    posted = _compose_posted(
        _SideWidths(util_tail=tail_up, irm_regime=regime_up, kink_anchor=up_cc - up_apr,
                    ring_error=0.0, approx_width=up_width_approx,
                    kink_shortfall_cc=up_shortfall_cc),
        _SideWidths(util_tail=tail_lo, irm_regime=regime_down, kink_anchor=lo_cc - lo_apr,
                    ring_error=0.0, approx_width=lo_width_approx,
                    kink_shortfall_cc=lo_shortfall_cc),
        base_rate=base_rate, base_compounded=base_compounded, tenor_days=tenor_days,
        markup=markup, shifts={"window": window_shift_cc, "ring": ring_shift_cc,
                               "irm_transition": irm_shift},
        engine="compute_supply_risk_premium", floor=check_min_width(min_width),
    )
    composition = posted["composition"]

    return {
        "up_premium_apy": posted["up_premium_apy"],
        "lo_premium_apy": posted["lo_premium_apy"],
        "parts": posted["parts"],
        "window_shift_cc": window_shift_cc,
        "ring_shift_cc": ring_shift_cc,
        "irm_transition_shift_cc": irm_shift,
        "min_width": check_min_width(min_width),
        "regime_pos_apy": math.exp(regime_up) - 1.0,
        "regime_neg_apy": math.exp(regime_down) - 1.0,
        "x_norm": x,
        "bucket": label,
        "tenor_days": tenor_days,
        "prior_priced": prior_priced,
        "anchor_tenor_days": lookup_tenor if prior_priced else None,
        "markup_up_apy": markup["up"],
        "markup_lo_apy": markup["lo"],
        "composition": composition,
        "offer_reanchored": offer_reanchored,
        "oracle_base_rate": base_rate if composition == "exact-cc" else None,
        # Supply-specific diagnostics (Slack/meta): the live map state.
        "side": "supply",
        "r_b_incept": r_b_inc,
        "r_s_incept": supply_rate(u_incept, u_kink, r0, r1, r2, rf),
        "gs_below": gs_below,
        "gs_above": gs_above,
        "rf": rf,
    }


def compute_supply_risk_premiums(
    u_incept: float,
    u_kink: float,
    r0: float,
    r1: float,
    r2: float,
    rf: float,
    premium_table: dict | None = None,
    tenors_days: Iterable[int] = TENORS_DAYS,
    n_min: int | None = None,
    base_by_tenor: dict | None = None,
    base_compounded: bool | None = None,
    transition=None,
    window_shifts: dict | None = None,
    ring_shifts: dict | None = None,
    min_width: float | None = None,
) -> list[dict]:
    """Multi-tenor supply wrapper — see compute_supply_risk_premium."""
    table = premium_table if premium_table is not None else load_premium_table(side="supply")
    return [
        compute_supply_risk_premium(
            u_incept, u_kink, r0, r1, r2, rf, tenor_days=t,
            premium_table=table, n_min=n_min,
            base_rate=(base_by_tenor or {}).get(t),
            base_compounded=base_compounded,
            transition=transition,
            window_shift_cc=(window_shifts or {}).get(t, 0.0),
            ring_shift_cc=(ring_shifts or {}).get(t, 0.0),
            min_width=min_width,
        )
        for t in tenors_days
    ]
