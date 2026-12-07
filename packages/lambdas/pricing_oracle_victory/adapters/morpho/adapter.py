"""
MorphoAdapter — Morpho Blue (cbBTC/USDC) borrow risk premium, behind the
ProtocolAdapter seam.

Pure-Python port of `research/morpho/v1/calibration/quote.py` — the lambda runtime
is web3/boto3 only (NO numpy/pandas), and `compute_quotes` must stay deps-light so
it can later move to a constrained host (Chainlink). The math is equivalent to the
research reference (gated by tests/test_morpho_quote.py).

MODEL — RATE-CENTERED: one symmetric empirical band, centered on `rate_cc` and read
by both sides. It supersedes the PERSISTENCE-CENTERED offer and, before that, the
closed PR#1035 stress gate. (Those two were `cc_v4` and `cc_v3` until session 16 —
the old names said when they were written, not what they do; older commits use them.)
  All pricing is assembled in CONTINUOUSLY-COMPOUNDED per-year rates and converted
  to the charged basis exactly once per side. Rationale: ln(settlement index
  ratio) ≡ ∫rate_cc dt, and the IRM is linear in CC (rate_cc = f(err)·tgt_cc), so
  CC is the space where the anchor-scaled premium table transfers across rate levels
  exactly (while the IRM clamp does not bind; the cap's sub-linearity is the
  IRM's own).

  err          = normalized distance of smoothed util from the U*=0.90 kink
  tgt_cc       = rateAtTarget · YEAR / 1e18                (exact CC anchor)
  rate_cc      = tgt_cc · f(err)                           (IRM curve rate now, CC)
  per tenor T (t = T/YEAR):
    baseRate(T) is READ from the Morpho baseRate oracle (PR#830, CC-space pair) —
                NOT recomputed; it arrives in the charged basis and is inverted
                exactly:  base_cc = log1p(baseRate·t)/t
    cells       the table carries 1/30/60/90d; 180d and 365d read the 90d cells
                (ANCHOR_TENOR_DAYS — the longest calibrated tenor; their own
                cells rest on 3 and 1 independent windows) plus a per-tenor
                markup in CC, default 0 (MORPHO_TENOR_MARKUP_<days>_<UP|LO>).
    offer       offer_cc = max(base_cc, rate_cc + tgt_cc·max(0, total_move_hi))
    bid         bid_cc   = min(base_cc, rate_cc + tgt_cc·min(0, total_move_lo))
    kink_anchor the quote may never beat the one we would post AT the anchor
                state (err = 0) — Aave's kink anchor, both sides, as a max:
                  above kink  bid_cc   ≤ tgt_cc·(1 + total_move_lo|err=0)
                  below kink  offer_cc ≥ tgt_cc·(1 + total_move_hi|err=0)
                Struck at the anchor-state QUOTE, not the bare anchor rate:
                clamping to bare tgt_cc returned the whole premium to anyone who
                walked the pool to target (~148bp at 30d). Enforced twice: on
                the CC band here, and again on the POSTED side after the floor
                and the center shift (which can undo the CC guard where the
                floor binds) — the pushed side never posts below the target-
                state posted side, same base.
    clamp       bid_cc ≥ 0
    floor       stress floor, both sides, deadbanded on err (inert within ±0.35,
                full at ±0.60), each side for the pin that hurts it:
                  offer_cc += g(err)·max(0, released_avg_cc(hold = min(0.4T, 14d)) − offer_cc)
                  bid_cc   −= g(−err)·max(0, bid_cc − released_avg_cc(same hold, err < 0))
                The band prices realized paths; a pin HELD for days is the path
                history never produced (Guardian H07). Bounded hold, never the tenor
                — the persistence CENTER stays retired. Benchmark: per leg, before
                weighting (see `_stress_floor_cc`, `_bid_stress_floor_cc`).
    strike_err  the known move of the strike between this post and the next
                (`ring_error` part, CC, one-sided per side like Aave's #1446):
                the blend ring's interpolation error over the reader's horizon
                × w(T), plus rateAtTarget's own drift over the heartbeat,
                tgt_cc·(e^{Λ·err·h} − 1), × (1 − w(T)), at the SPOT err (the
                contract projects the anchor off the market's current totals,
                not the 24h state the band is keyed on) — see `_blend_strike_range`.
  POSTED through the shared composition (`models.risk_premium._compose_posted`,
  the same function the Aave engine posts through): the CC quote above is
  reported as named parts in the posted basis — shift `center` = rate_cc −
  base_cc, widths `util_tail` (the band), `kink_anchor`, `stress_floor`,
  `ring_error` (the strike error above), `floor` (the per-side minimum width,
  entry `minWidthBps`), `markup` (180/365
  only, default 0, env MORPHO_TENOR_MARKUP_<days>_<UP|LO>, posted basis), and
  `clamp` — and the parts add up to the posted number exactly. The floor is a
  minimum BAND width around the center, not a bound on the posted number: a
  side whose center sits across the strike by more than the band still posts
  zero (the clamp). With the floor at 0 and the markup at 0 the posted numbers
  are exactly up = expm1(offer_cc·t)/t − baseRate and lo = base_cc − bid_cc
  (one conversion, == the contract's `_ccToTenorRate`; BUY_FLOATING reads the
  raw twin so its delta is the plain CC one). The contract composes
  offer = baseRate + up, bid = baseRate − lo.

WHY THE PERSISTENCE CENTER (P_cc) WAS REMOVED
  The persistence-centered model put the offer on the mechanical ratchet path: "if
  this err is HELD, rateAtTarget drifts at Λ·err for the whole tenor". Three
  findings retired it.

  1. err DOES NOT PERSIST. On the cbBTC/USDC panel (691d), mean err after it goes
     high: from err>0.35 (n=263) → +0.403 at 1d, +0.125 at 3d, +0.114 at 7d. The
     feedback loop closes it — the rate rises, borrowers repay and suppliers
     deposit — and the ratchet AMPLIFIES that restoring force rather than resisting
     it. The longest excursion on record is 23 days.
  2. INFORMATION EXPIRY. P_cc conditions on today's err. Once err decays (~3d) that
     conditioning is stale and future err is drawn from the unconditional
     distribution — which is exactly what pf_* measures. At every tenor from 30d up
     it was not a better forecast, it was the same forecast extrapolated.
  3. IT WAS INTERNALLY SELF-REFUTING at the states where it charged most: err=+0.20
     held for a year implies an average rate of 226%, i.e. that borrowers keep
     borrowing at 226% because they were borrowing at 4%. At the live err=+0.042 it
     quoted a 365d offer of 16.6% against a 4.13% baseRate — roughly 3× the worst
     year in the entire history (realized 365d averages stayed in [4.22%, 6.03%]).

  What P_cc covered splits cleanly in two. NATURAL drift is already inside pf_*,
  which is calibrated on realized forward paths. DELIBERATE persistence — someone
  paying to hold err — is a settlement-manipulation attack, and it is priced by
  models/settlement_gate.py against the cost of actually holding the level, which
  is the thing P_cc never charged against.

  ASSUMPTION, load-bearing: organic flow cannot hold err. Measured decay and the
  feedback mechanism both support it, but if it is wrong then pf_* (calibrated on
  the same history) and the gate (which only fires on affordability) are blind to
  the same scenario simultaneously. See the handbook decision entry.

  `persistence.py` is retained — the same equation is now the THREAT MODEL for the
  settlement gate rather than a charge on every trader. Its central assumption
  ("err is held") is false as a forecast and exactly true as an attack.

  The sign gate is what preserves M-05: offer_cc ≥ rate_cc ≥ bid_cc in every state,
  so neither side ever quotes across the rate the LP is currently paying/receiving.
  The persistence-centered model got that floor incidentally (P_cc ≥ rate_cc);
  rate-centering states it directly and charges only the empirical band above it
  instead of the whole ratchet path.

THE BID RAMP WAS RETIRED (2026-10). The bid used to blend toward
  min(rate_cc, tgt_cc, base_cc) − dispersion as |err| grew (fully at 0.35), a
  thin-data scenario inherited from the first engine with no offer counterpart.
  Above the kink the kink anchor already caps the bid from a populated cell;
  below it the ramp only withheld the median reversion the sign gate withholds
  anyway. On the every-state scorecard it moved the bid by 2.5 bp and the bid
  breach rate by 0.3 pp. The band, the sign gate and the kink anchor are now
  the whole construction on both sides, mirrored.

  The premium table is the rate-centered artifact (schema `kairos.premium_table.
  morpho.v2`): one band per cell, read by both sides, cut at a stamped `level`
  (0.90 on the cbBTC/USDC borrow table). The persistence-centered model's
  `pfr_p95` / `drift_mean` residual family is gone — the engine never read it.
  `load_premium_table` fails closed on any other schema, on a table without a
  level, and on a table carrying cells for a tenor the engine quotes off 90d.

SUPPLY SIDE (side="supply", the supplier market on the #1310 interest-only
  supply index). The settlement object is the supply RATE r_s = r_b·u·(1−fee):
  the same forward path the borrow engine prices (anchor ratchet + utilization
  error), mapped through the supply identity at every step and averaged over the
  tenor. Everything above carries over with three substitutions:

    unit      = tgt_cc·(1−fee)              (anchor units of the supply space;
                                             fee is 0 on cbBTC/USDC, read live)
    rate_cc   = unit·g(err),  g = f(err)·u(err)   (the supply level; g(0)=U*=0.90,
                                                    g at u=1 equals f at u=1)
    kink      = g(0) = 0.90 in place of f(0) = 1  (the anchor-state reference the
                                                    kink anchor is struck at)

  and its OWN band (schema `kairos.premium_table.morpho.supply.v2`), cut on
  supply-rate paths by `calibrate_morpho --side supply`. The borrow band cannot
  be reused through the map: it collapses the two utilization channels through
  the borrow slopes (30 above the kink, 0.833 below) into one quantile, and the
  supply map weights those channels differently (dg/du ≈ 0.94× the borrow slope
  above the kink, ≈ 2× below), so no scalar rescale recovers it. The STATE is
  the same coordinate on both sides — err implied from the borrow-index TWAR —
  because the runtime recovers it from the borrow index (via `_solve_err`);
  the supply index is never inverted.

  Stress floors on the supply side: the borrow floors through the map — a pin
  UP (err ≥ +ENGAGE) held min(0.4T, 14d) then released to the kink, the supply
  path of that hold (held segment × u_hold, released segment × U*), on the
  offer; and the mirrored pin DOWN (err ≤ −ENGAGE, same hold) on the bid. The
  supplier's own tail — utilization DOWN, income falling faster than the
  borrow rate below the kink — is where the mirror lives; on the supply band
  it never binds (the band's lower quantile in the collapse buckets already
  sits below the held collapse, pinned by test), on the borrow band it does.
  Kink anchor: g is monotone in u exactly as f is, so it keeps its form — bid
  ≤ anchor-state bid above the kink, offer ≥ anchor-state offer below — struck
  at unit·g(0). Supply flow and borrow flow both move u; the anchor clamps to
  the state the anchor rate (not manipulable in a block) implies.
  No settlement gate on the supply side (fails closed if configured).

STATUS: `compute_quotes` (the math) and `fetch_live_state` (Morpho Blue + IRM + ring
reads) are implemented and the adapter is registered in handler.ADAPTERS. The
one external dependency is the baseRate wrapper ADDRESS (`base_rate_oracle`, the
UpgradableTenorRateOracle over the 24h MorphoBaseRateV1): until the entry sets it,
fetch_live_state fails closed, so the (disabled) mainnet entry can't post.
"""

from __future__ import annotations

import json
import logging
import math
import os
from dataclasses import dataclass, field
from functools import partial
from pathlib import Path

from adapter import Alert, ProtocolAdapter, Quote
from adapters.morpho.persistence import anchor_end, persistence_avg_cc, released_avg_cc
from config import HEARTBEAT_HOURS, poa_for, rpc_quorum_mode
from data.morpho_live import MORPHO_DEPLOYMENTS, fetch_live
from data.morpho_reads import (
    read_irm,
    read_market_totals,
    read_target_cc,
    read_twar_cc,
    read_u_incept,
)
from data.quorum import execute_calls
from data.quorum_reader import QuorumReader
from data.strike_error import StrikeError, StrikeErrorUnavailable, read_strike_error
from data.tenor_oracle import read_base_rates
from models.risk_premium import _compose_posted, _SideWidths, check_min_width, strike_error_charge
from models.settlement_gate import RateModel
from monitoring.slack import notify_anomaly as slack_notify_anomaly
from monitoring.slack import notify_complete as slack_notify_complete
from monitoring.slack import notify_error
from monitoring.slack import notify_persistence_drift as slack_notify_persistence_drift
from rpc import make_web3_with_fallback

logger = logging.getLogger(__name__)

# models/ relative to the lambda root (adapter.py → morpho → adapters → root)
_MODELS_DIR = Path(__file__).resolve().parents[2] / "models"
_DEFAULT_TABLE_PATH = _MODELS_DIR / "premium_table_morpho_mainnet_cbbtc_usdc.json"
_DEFAULT_SUPPLY_TABLE_PATH = _MODELS_DIR / "premium_table_morpho_mainnet_cbbtc_usdc_supply.json"
SIDES = ("borrow", "supply")

# ── Morpho AdaptiveCurveIRM constants (mirror research/panel.py) ──────────────
TARGET_UTIL = 0.90
C_CURVE = 4.0
LAMBDA_IRM = 50.0
HOURS_PER_YEAR = 365 * 24
_U_INCEPT_HOURS = 24          # utilization smoothing window — matches the calibration

# ── Long tenors: 180/365 read the 90d cells. The table stops at the longest
# calibrated tenor (`calibrate_morpho.TABLE_TENORS`); on the 2026-09-01 panel
# 180d and 365d rest on 3 and 1 independent windows, and the anchor series
# itself saturates past 90d (the std of the log rateAtTarget change is 0.25 at
# 90, 180 and 365 days), so their own cells add noise, not information. Each
# long tenor takes the 90d band plus a per-tenor markup in the posted basis,
# default 0, overridable per side with MORPHO_TENOR_MARKUP_<days>_<UP|LO>
# (decimal, e.g. MORPHO_TENOR_MARKUP_365_UP=0.005). At the target state the flat 90d band
# sits 23/20 bp (180d) and 56/57 bp (365d) under the own cells — accepted.
ANCHOR_TENOR_DAYS = {180: 90, 365: 90}
_DEFAULT_TENOR_MARKUP = {180: {"up": 0.0, "lo": 0.0}, 365: {"up": 0.0, "lo": 0.0}}


def _cell_tenor_days(tenor_days: int) -> int:
    """The tenor whose cells price `tenor_days` (itself unless it is a long tenor)."""
    return ANCHOR_TENOR_DAYS.get(tenor_days, tenor_days)


def _tenor_markup(tenor_days: int) -> dict:
    """Per-side additive markup for a long tenor, in the POSTED basis (decimal,
    added after the floor like the Aave engine's `TENOR_MARKUP_*`); {up: 0,
    lo: 0} for a calibrated tenor. An env override that is not a finite,
    non-negative float is ignored with a warning rather than posted — a
    negative value would quote a long tenor inside its 90d anchor, NaN/inf
    would propagate."""
    base = _DEFAULT_TENOR_MARKUP.get(tenor_days)
    if base is None:
        return {"up": 0.0, "lo": 0.0}
    out = {}
    for side in ("up", "lo"):
        env = os.environ.get(f"MORPHO_TENOR_MARKUP_{tenor_days}_{side.upper()}")
        if env is None:
            out[side] = base[side]
            continue
        try:
            val = float(env)
        except ValueError:
            val = math.nan
        if not math.isfinite(val) or val < 0.0:
            logger.warning("ignoring invalid MORPHO_TENOR_MARKUP_%d_%s=%r (need finite, "
                           "non-negative); using %.4f", tenor_days, side.upper(), env, base[side])
            out[side] = base[side]
        else:
            out[side] = val
    return out

# ── Stress floor (offer only): the sustained-pin scenario the empirical band
# cannot price. The band is calibrated on realized paths, and on the 2025+ panel
# err never held above 0.35 for longer than a few hours, so at extreme
# utilization the p95 total_move predicts the reversion history always
# delivered. A pin HELD for days is exactly the path the band has never seen
# (Guardian H07 / PR #1192 fork: 99% util held 10d at 30d ⇒ realized 42% vs a
# 12.6% quote). The floor charges the mechanical anchor ratchet for a bounded
# hold, then release — `released_avg_cc` — and only above a deadband, so it is
# INERT on every state history has produced (0.0% of 2025+ hours; see the PR).
#
# These four constants are a POLICY choice (which pin length is insured), not a
# calibration: history never enters the gate. They match PR #1192 so the two
# placements price the same scenario; the horizon is the only knob that moves
# coverage (7d/10d under-cover the 99% row, 14d covers all four fork rows).
STRESS_ERR_ENGAGE = 0.35      # err (util ≈ 93.5%) below which the floor is inert
STRESS_ERR_FULL = 0.60        # err (util ≈ 96%) at which the floor applies in full
STRESS_HOLD_FRAC = 0.4        # insured hold = this fraction of the tenor …
STRESS_HOLD_MAX_DAYS = 14.0   # … capped here, so long tenors are not priced as held

# inception-state buckets (7 inner edges → 8 buckets) and their interpolation anchors
_BUCKET_INNER_EDGES = (-0.50, -0.20, -0.05, 0.0, 0.05, 0.20, 0.50)
_BUCKET_LABELS = ("<-50", "[-50,-20)", "[-20,-5)", "[-5,0)",
                  "[0,+5)", "[+5,+20)", "[+20,+50)", ">+50")
_BUCKET_ANCHOR_ERR = (-0.6667, -0.35, -0.125, -0.025, 0.025, 0.125, 0.35, 0.75)
_INTERP_KEYS = ("total_move_lo", "total_move_p50", "total_move_hi")


def _err_from_util(util: float) -> float:
    """Normalized distance from the 90% kink (>0 above, <0 below)."""
    if util > TARGET_UTIL:
        return (util - TARGET_UTIL) / (1.0 - TARGET_UTIL)
    return (util - TARGET_UTIL) / TARGET_UTIL


def _f_curve(err: float) -> float:
    """IRM curve multiplier f(err) = rate_cc / tgt_cc (linear in CC)."""
    if err >= 0.0:
        return (C_CURVE - 1.0) * err + 1.0
    return (1.0 - 1.0 / C_CURVE) * err + 1.0


def _g_curve(err: float) -> float:
    """Supply level in anchor units at fee 0: g(err) = f(err)·u(err), i.e. the
    supply rate r_s = r_b·u divided by tgt_cc. g(0) = U* = 0.90; at u = 1 it
    equals f (every supplied token is borrowed); at u = 0 it is 0. Monotone in u,
    piecewise quadratic (f linear × u linear), steeper than f below the kink
    (dg/du ≈ 1.7 vs 0.83 at u = 0.86) and slightly flatter above (≈ 28 vs 30)."""
    return _f_curve(err) * _util_from_err(err)


def _w(tenor_hours: float) -> float:
    """Forward-average weight of the realized (TWAR) leg vs anchor: (1−e^{−λT})/(λT). (Used only by the
    self-contained baseRate helper; production reads baseRate from PR#830.)"""
    lt = LAMBDA_IRM * tenor_hours / HOURS_PER_YEAR
    return (1.0 - math.exp(-lt)) / lt


def _cc_to_rate(cc: float, tenor_days: int) -> float:
    """CC per-year rate → charged-basis tenor rate: (e^(cc·t) − 1)/t, t = d/365.
    The contract's `_ccToTenorRate`, exactly (365-day year on both sides)."""
    t = tenor_days / 365.0
    return math.expm1(cc * t) / t


def _rate_to_cc(rate: float, tenor_days: int) -> float:
    """Exact inverse of `_cc_to_rate`: charged tenor rate → CC per-year rate.
    Used to take the chain-read baseRate back into the CC model space."""
    t = tenor_days / 365.0
    return math.log1p(rate * t) / t


def _doubling_band(value: float, threshold: float) -> int:
    """Which doubling of `threshold` the value sits in: 0 for [1x, 2x), 1 for
    [2x, 4x), … — the dedup identity of a per-tick float that only matters by
    order of magnitude. A non-positive threshold means "always on"; band 0."""
    if threshold <= 0 or value < threshold:
        return 0
    return int(math.log2(value / threshold))


def _bucket_label(err: float) -> str:
    idx = sum(1 for e in _BUCKET_INNER_EDGES if err >= e)   # np.digitize(right=False)
    return _BUCKET_LABELS[idx]


def _interp(x: float, xs: tuple, ys: list) -> float:
    """Linear interpolation, clamped beyond the outer anchors (np.interp semantics)."""
    if x <= xs[0]:
        return ys[0]
    if x >= xs[-1]:
        return ys[-1]
    for i in range(1, len(xs)):
        if x <= xs[i]:
            t = (x - xs[i - 1]) / (xs[i] - xs[i - 1])
            return ys[i - 1] + t * (ys[i] - ys[i - 1])
    return ys[-1]


def _interp_cell(cells_by_tenor: dict, tenor_label: str, err: float) -> dict:
    """Continuous cell: linearly interpolate the pf quantiles in err between the
    8 bucket anchors. Removes the bucket-step discontinuity (Aave `_interp_cell`)."""
    cells = cells_by_tenor[tenor_label]                       # sorted by bucket_idx
    out = {k: _interp(err, _BUCKET_ANCHOR_ERR, [c[k] for c in cells]) for k in _INTERP_KEYS}
    label = _bucket_label(err)
    out["bucket"] = label
    out["n_episodes"] = next(c["n_episodes"] for c in cells if c["bucket"] == label)
    return out


# The only schema this engine may consume. An APY-space (v1) table would
# reintroduce the M-05 basis error; a pre-persistence-centered table's pf quantiles were quoted
# around a rate_cc center with the scenario blend; a persistence-centered table additionally
# carries a persistence-residual family this engine does not read. All three
# would misprice here, so the loader fails closed on every one of them.
# Units caveat for recalibrators: the CC anchor is rateAtTarget·YEAR/1e18,
# which equals log1p(apyAtTarget) ONLY for an exact-exponential APY — do NOT
# take log1p of a Taylor-derived apyAtTarget (the pre-M-05 contract/lambda
# emitted those); the truncation makes that wrong at high rates.
def _stress_gate(err: float) -> float:
    """Deadbanded activation in [0, 1]: 0 at/below ERR_ENGAGE, 1 at/above ERR_FULL."""
    return min(1.0, max(0.0, (err - STRESS_ERR_ENGAGE) / (STRESS_ERR_FULL - STRESS_ERR_ENGAGE)))


def _stress_floor_cc(err: float, tgt_cc: float, offer_cc: float, tenor_days: int) -> tuple:
    """Offer after the stress floor, plus (gate, floor_cc) for meta.

    floor = tenor-average CC if the inception err is HELD for
    min(STRESS_HOLD_FRAC·T, STRESS_HOLD_MAX_DAYS) and then released to the kink
    (`released_avg_cc`); the offer moves toward it by the gate fraction:

        offer' = offer + g(err) · max(0, floor − offer)

    Never lowers the offer, inert for err ≤ ERR_ENGAGE, and applied to ONE
    market's own state — the benchmark applies it per leg BEFORE weighting
    (`benchmark._leg_quote_cc`), never to the blended state: a single squeezed
    constituent is diluted below the gate on the blend while still driving the
    settlement it pays. The bid has its own mirror for the pin that hurts its
    side, a held LOW utilization — `_bid_stress_floor_cc`."""
    g = _stress_gate(err)
    if g <= 0.0:
        return offer_cc, 0.0, 0.0
    hold_years = min(STRESS_HOLD_FRAC * tenor_days, STRESS_HOLD_MAX_DAYS) / 365.0
    floor_cc = released_avg_cc(tgt_cc, err, 0.0, hold_years, tenor_days / 365.0)
    return offer_cc + g * max(0.0, floor_cc - offer_cc), g, floor_cc


def _bid_stress_floor_cc(err: float, tgt_cc: float, bid_cc: float, tenor_days: int) -> tuple:
    """`_stress_floor_cc` mirrored onto the bid: a pin DOWN held for the same
    bounded hold, then released to the kink. The floating payer's
    counterparty (the bid-side LP pays fixed, receives floating) is the one a
    held low utilization hurts, and the band — calibrated on paths that never
    held err below −0.35 — does not price it:

        bid' = bid − g(−err) · max(0, bid − released_avg_cc(err held, then 0))

    Never raises the bid, inert for err ≥ −ERR_ENGAGE, same gate shape and
    hold as the offer floor, applied per market (the benchmark per leg). The
    anchor decays at Λ·err during the hold and does not spring back, so the
    released segment stays low too — the same two-segment path the offer
    floor and the settlement gate integrate."""
    g = _stress_gate(-err)
    if g <= 0.0:
        return bid_cc, 0.0, 0.0
    hold_years = min(STRESS_HOLD_FRAC * tenor_days, STRESS_HOLD_MAX_DAYS) / 365.0
    floor_cc = released_avg_cc(tgt_cc, err, 0.0, hold_years, tenor_days / 365.0)
    return bid_cc - g * max(0.0, bid_cc - floor_cc), g, floor_cc


def released_avg_supply_cc(yr0: float, err_hold: float, hold_years: float,
                           term_years: float) -> float:
    """Term-average SUPPLY CC (fee 0) when `err_hold` is held for `hold_years`
    and then released to the kink: `released_avg_cc` mapped through the supply
    identity segment by segment.

        held     yr(s)·f(err_hold)·u_hold          (persistence path × u)
        released yr_end·f(0)·U*                     (anchor stays where the hold
                                                     left it, u back at the kink)

    Homogeneous of degree 1 in yr0 while the IRM clamp does not bind, like its
    borrow twin, so the supply table's anchor-scaled units transfer exactly."""
    if not (term_years > 0.0):
        return _f_curve(err_hold) * _util_from_err(err_hold) * yr0
    h = min(max(hold_years, 0.0), term_years)
    rest = term_years - h
    u_hold = _util_from_err(err_hold)
    held = persistence_avg_cc(yr0, err_hold, h) * u_hold * h if h > 0.0 else 0.0
    after = anchor_end(yr0, err_hold, h) * TARGET_UTIL * rest
    return (held + after) / term_years


def _supply_stress_floor_cc(err: float, tgt_cc: float, fee: float, offer_cc: float,
                            tenor_days: int) -> tuple:
    """`_stress_floor_cc` through the supply map: the same gate and bounded hold,
    the floor being the supply path of that hold (× (1−fee)). Offer only, like
    borrow. A mirrored bid floor for a held pin DOWN was built and measured:
    it never binds on either side, because the band already puts the bid below
    a 14-day held collapse at every state past err −0.35 (pinned by
    test_collapse_tail_bid_sits_below_a_held_collapse; it held with the bid
    ramp and holds without it), so it was dropped."""
    g = _stress_gate(err)
    if g <= 0.0:
        return offer_cc, 0.0, 0.0
    hold_years = min(STRESS_HOLD_FRAC * tenor_days, STRESS_HOLD_MAX_DAYS) / 365.0
    floor_cc = (1.0 - fee) * released_avg_supply_cc(tgt_cc, err, hold_years, tenor_days / 365.0)
    return offer_cc + g * max(0.0, floor_cc - offer_cc), g, floor_cc


def _supply_bid_stress_floor_cc(err: float, tgt_cc: float, fee: float, bid_cc: float,
                                tenor_days: int) -> tuple:
    """`_bid_stress_floor_cc` through the supply map: a pin DOWN held, the
    supply path of that hold (× (1−fee))."""
    g = _stress_gate(-err)
    if g <= 0.0:
        return bid_cc, 0.0, 0.0
    hold_years = min(STRESS_HOLD_FRAC * tenor_days, STRESS_HOLD_MAX_DAYS) / 365.0
    floor_cc = (1.0 - fee) * released_avg_supply_cc(tgt_cc, err, hold_years, tenor_days / 365.0)
    return bid_cc - g * max(0.0, bid_cc - floor_cc), g, floor_cc


_EXPECTED_SCHEMA = "kairos.premium_table.morpho.v2"
_EXPECTED_SUPPLY_SCHEMA = "kairos.premium_table.morpho.supply.v2"
_SCHEMA_BY_SIDE = {"borrow": _EXPECTED_SCHEMA, "supply": _EXPECTED_SUPPLY_SCHEMA}


def load_premium_table(path: Path | str | None = None, side: str = "borrow") -> dict:
    """Load + index the decomposed risk-premium table (cells grouped per tenor,
    sorted by bucket_idx for the interpolation). Fails closed on a non-CC schema,
    and on the other side's schema: the borrow band and the supply band share a
    layout but live in different spaces, so each side accepts only its own.
    `path=None` loads the shipped cbBTC/USDC table for `side`."""
    if side not in _SCHEMA_BY_SIDE:
        raise ValueError(f"side must be one of {SIDES}, got {side!r}")
    expected = _SCHEMA_BY_SIDE[side]
    if path is None:
        path = _DEFAULT_SUPPLY_TABLE_PATH if side == "supply" else _DEFAULT_TABLE_PATH
    payload = json.loads(Path(path).read_text())
    schema = payload.get("schema")
    if schema != expected:
        raise ValueError(
            f"premium table schema {schema!r} != {expected!r} — the CC-space "
            f"Morpho {side} engine refuses it (unit-convention or side mismatch)"
        )
    level = payload.get("level")
    if not isinstance(level, (int, float)) or isinstance(level, bool) \
            or not math.isfinite(level) or not 0.5 < level < 1.0:
        raise ValueError(
            f"{path}: `level` must be a number in (0.5, 1) — got {level!r}. The "
            "quantile the band cells are cut at is part of what they mean, so a "
            "table that does not say it cannot be priced from."
        )
    by_tenor: dict[str, list] = {}
    for c in payload["cells"]:
        by_tenor.setdefault(c["tenor"], []).append(c)
    for cells in by_tenor.values():
        cells.sort(key=lambda c: c["bucket_idx"])
    # The long tenors are quoted off their anchor's cells. A table that carries
    # cells for one of them would be silently ignored, so it is refused; a table
    # without the anchor's cells cannot price them at all.
    long_cells = sorted(f"{d}d" for d in ANCHOR_TENOR_DAYS if f"{d}d" in by_tenor)
    if long_cells:
        raise ValueError(
            f"{path}: carries cells for {long_cells}, which the engine quotes off "
            f"{sorted(set(ANCHOR_TENOR_DAYS.values()))}d — an older table shape; recalibrate"
        )
    missing = sorted(f"{d}d" for d in set(ANCHOR_TENOR_DAYS.values()) if f"{d}d" not in by_tenor)
    if missing:
        raise ValueError(f"{path}: no cells for the long-tenor anchor {missing}")
    payload["_by_tenor"] = by_tenor
    payload["_side"] = side
    return payload


def _blend_strike_range(se: StrikeError, tenor_days: int, err: float, tgt_cc: float,
                        heartbeat_hours: float) -> dict:
    """The strike's known move between this post and the next, on a
    MorphoBaseRateV1 ring, as the range `strike_error_charge` takes.

    baseRate(T) = w(T)·TWAR + (1 − w(T))·rateAtTarget (clamped), so the strike
    moves for two reasons the tick can already see:

      ring leg    the ring's interpolation error over the stretch the post
                  stands (`data.strike_error`, the Aave reader on the same ring
                  shape), reaching the strike × w(T): 0.24 at 30d, 0.08 at 90d,
                  0.02 at 365d. Charged whether or not the blend sits at a
                  clamp bound: the contract clamps per tenor after blending, so
                  a probe at one tenor says nothing about another, and the
                  clamp practically never fires (the TWAR is made of IRM rates
                  that live inside the band); charging through it errs by at
                  most w·e in the safe direction.
      anchor leg  the contract projects rateAtTarget forward at Λ·err, so
                  over the heartbeat h (a 0.5bp drift never trips the posting
                  bars, so the post stands until then) the anchor moves by
                  tgt_cc·(e^{Λ·err·h} − 1): about 6bp/day at err 0.1 on a 4.7%
                  anchor, 0.5bp over 2h. Reaches the strike × (1 − w(T)). Signed
                  by err; evaluated at the SPOT err (`err` here), because that
                  is what `MorphoBaseRateV1._projectRateAtTarget` reads
                  (totalBorrowAssets / totalSupplyAssets at the block), not
                  the 24h-implied state the band prices at. After a jump or a
                  reversal the two differ in sign, and the trailing state would
                  put the charge on the side the strike is moving AWAY from
                  (review on #1486). Held over the heartbeat, the assumption
                  the posting bars already make.

    The cap is the same two legs at their physical bounds: the bracket bound
    `(C − 1/C)·tgt·span/(4W)` (Morpho's curve range at this anchor, the Aave
    cap's shape) and the drift at |err| = 1. `max_cc` is charged to the bid
    (a strike that will rise is one the floating buyer waits for), `min_cc` to
    the offer."""
    if not (heartbeat_hours > 0.0 and math.isfinite(heartbeat_hours)):
        raise ValueError(f"heartbeat_hours must be a positive number, got {heartbeat_hours!r}")
    w = _w(tenor_days * 24)
    h = heartbeat_hours / HOURS_PER_YEAR
    drift = tgt_cc * math.expm1(LAMBDA_IRM * err * h)
    drift_bound = tgt_cc * math.expm1(LAMBDA_IRM * h)
    ring_max, ring_min = se.max_cc, se.min_cc
    ring_cap = (C_CURVE - 1.0 / C_CURVE) * tgt_cc * se.span_s / (4.0 * se.window_s)
    return {
        "max_cc": w * ring_max + (1.0 - w) * max(0.0, drift),
        "min_cc": w * ring_min + (1.0 - w) * min(0.0, drift),
        "cap_cc": w * ring_cap + (1.0 - w) * drift_bound,
        "blend_weight": w, "anchor_drift_cc": drift, "horizon_hours": heartbeat_hours,
        "ring_clamped": se.blend_clamped,      # the one-second probe sat at a bound: informational
    }


def _band_cc(by_tenor: dict, tenor_days: int, err: float, unit: float,
             rate_cc: float, kink: float, base_cc: float) -> dict:
    """The sided band in CC for one tenor, before the stress floor and the
    long-tenor markup: cell lookup (long tenors read their anchor's cells), the
    sign-gated band around `rate_cc`, the kink anchor, bid ≥ 0. Shared by the
    single-market engine and the benchmark combiner so the two cannot drift.

        offer = max(base_cc, rate_cc + unit·max(0, total_move_hi))
        bid   = min(base_cc, rate_cc + unit·min(0, total_move_lo))

    One construction, mirrored. The clamp against base_cc keeps each premium
    ≥ 0. Sign-gated so NEITHER side bets on reversion: the dispersion may only
    widen its own side, so offer_cc ≥ rate_cc ≥ bid_cc always. That floor is
    load-bearing — at high err the empirical band predicts reversion, so an
    ungated `rate_cc + unit·total_move_hi` quotes a fixed rate BELOW the floating
    rate the LP is already paying (M-05).

    Kink anchor: u_incept is manipulable in a block, the anchor rate is not — so
    neither side may beat the quote we would post AT the anchor state. Clamping
    to the bare anchor rate handed the whole premium back to anyone who walked
    the pool to target (~148bp at 30d on the offer). Aave has the same guard on
    both sides; here both branches are a max, so they only ever widen. Each
    expression is only HALF the anchor quote — the band construction supplies
    the other half (bid_cc ≤ base_cc; offer_cc = max(base_cc, …)) and the two
    compose to the err=0 quote exactly at any baseRate; test_kink_anchor
    compares against a real anchor-state row rather than this formula, so the
    coupling cannot drift unnoticed. `max(0, …)` gates each side to widening
    only: with total_move_lo > 0 the true anchor bid is the anchor rate itself.
    """
    cell_days = _cell_tenor_days(tenor_days)
    tenor = f"{cell_days}d"
    cell = _interp_cell(by_tenor, tenor, err)
    offer_cc = max(base_cc, rate_cc + unit * max(0.0, cell["total_move_hi"]))
    bid_cc = min(base_cc, rate_cc + unit * min(0.0, cell["total_move_lo"]))
    kink_anchor_cc, kink_anchor_bound = None, False
    if err != 0.0:
        cell0 = _interp_cell(by_tenor, tenor, 0.0)
        if err > 0.0:
            kink_anchor_cc = unit * (kink - max(0.0, -cell0["total_move_lo"]))
            kink_anchor_bound = bid_cc > kink_anchor_cc
            bid_cc = min(bid_cc, kink_anchor_cc)
        else:
            kink_anchor_cc = unit * (kink + max(0.0, cell0["total_move_hi"]))
            kink_anchor_bound = offer_cc < kink_anchor_cc
            offer_cc = max(offer_cc, kink_anchor_cc)
    bid_cc = max(0.0, bid_cc)
    return {
        "offer_cc": offer_cc, "bid_cc": bid_cc, "cell": cell,
        "cell_tenor_days": cell_days, "prior_priced": cell_days != tenor_days,
        "kink_anchor_cc": kink_anchor_cc, "kink_anchor_bound": kink_anchor_bound,
    }


def compute_sided_premiums(
    u_incept: float,
    tgt_cc: float,
    base_by_tenor: dict,
    table: dict,
    tenors_days: tuple,
    *,
    base_compounded: bool,
    side: str = "borrow",
    fee: float = 0.0,
    min_width: float | None = None,
    strike_error: StrikeError | None = None,
    heartbeat_hours: float = HEARTBEAT_HOURS,
    u_spot: float | None = None,
) -> list:
    """Pure-Python core: live state → sided premiums per tenor, assembled in CC.

    `tgt_cc` is the anchor per-year CC rate (rateAtTarget·YEAR/1e18, exact).
    `base_by_tenor[d]` is baseRate for tenor d days, read from the PR#830 oracle;
    `base_compounded` is that oracle's own `isCompoundedTenorQuote()`. Bumped ⇒
    invert exactly into CC; raw ⇒ the quote already IS the CC rate. Banded/
    overlaid/capped in CC, then composed per side against the basis THAT side's
    market actually reads:

        up = offer − baseRate   — BUY_FIXED, bumped on Cumulative markets
        lo = base_cc − bid_cc   — BUY_FLOATING reads the RAW twin under every
                                  convention, so its delta is the plain CC one.
                                  Bumping it subtracts a compounded delta from an
                                  un-compounded quote: 2bp at 5%/365d, 1487bp at 50%.

    Both ≥ 0 (CC band ordering + bid_cc ≥ 0 + monotone conversion guarantee it).
    Returns one dict per tenor: {tenor_days, up, lo, meta}; `meta["parts"]` is
    the shared composition's breakdown (module docstring, POSTED). `min_width`
    is the per-side minimum band width in the posted basis (entry
    `minWidthBps`; None → the engines' default, FLOOR_PREMIUM). `strike_error`
    is the blend ring's read for this tick (`data.strike_error`, kind
    "morpho_blend"); with it each tenor carries the `ring_error` part from
    `_blend_strike_range` over `heartbeat_hours`, its anchor-drift leg at the
    err of `u_spot` — the market's utilization at the read block, the input
    the contract's projection uses — so a strike error without `u_spot` is
    refused; without a strike error the part is zero (the supply side, and
    any caller without a ring).

    `side="supply"` prices the supplier market (module docstring, SUPPLY SIDE):
    `table` must be the supply band, `base_by_tenor` the SUPPLY ring's quotes,
    `u_incept` the borrow-implied state, and `fee` the live market fee. The
    borrow path is untouched — every substitution below multiplies by 1.0 or
    reads `tgt_cc` back on that side."""
    if side not in SIDES:
        raise ValueError(f"side must be one of {SIDES}, got {side!r}")
    if table.get("_side", "borrow") != side:
        raise ValueError(
            f"{side} pricing needs a {side}-side table, got {table.get('_side')!r}")
    if not (0.0 <= fee < 1.0):
        raise ValueError(f"fee must be in [0, 1), got {fee}")
    floor = check_min_width(min_width)
    by_tenor = table["_by_tenor"]
    err = _err_from_util(u_incept)
    err_spot = 0.0
    if strike_error is not None:
        if u_spot is None or not (0.0 <= u_spot <= 1.0):
            raise ValueError(
                f"the strike error's anchor-drift leg needs the spot utilization "
                f"(got u_spot={u_spot!r}) — refusing to key it on the 24h state")
        err_spot = _err_from_util(u_spot)
    borrow_cc = tgt_cc * _f_curve(err)
    if side == "supply":
        unit = tgt_cc * (1.0 - fee)         # anchor units of the supply space
        kink = TARGET_UTIL                  # g(0): the supply level at the kink
    else:
        unit, kink = tgt_cc, 1.0
    def _rate_at(e: float) -> float:
        return unit * _g_curve(e) if side == "supply" else tgt_cc * _f_curve(e)

    def _quote(d: int, e: float, base, base_cc: float, e_drift: float) -> dict:
        """One tenor at state `e`: band, floors, parts, the posted sides.
        `e_drift` is the err the strike error's anchor-drift leg runs at (the
        spot err; 0 for the target-state reference quote)."""
        r_cc = _rate_at(e)
        # Band + sign gate + kink anchor (CC) + bid ≥ 0, shared with the
        # benchmark combiner — see `_band_cc`.
        band = _band_cc(by_tenor, d, e, unit, r_cc, kink, base_cc)
        offer_pre, bid_pre, cell = band["offer_cc"], band["bid_cc"], band["cell"]
        # Stress floors, each side for the pin that hurts it, on the finished
        # band (sign gate + kink anchor) so they can only widen — see
        # `_stress_floor_cc` / `_bid_stress_floor_cc`; the supply side prices
        # the same held pins through the supply map.
        if side == "supply":
            offer_cc, stress_gate, stress_floor_cc = _supply_stress_floor_cc(e, tgt_cc, fee, offer_pre, d)
            bid_cc, bid_stress_gate, bid_stress_floor_cc = _supply_bid_stress_floor_cc(e, tgt_cc, fee, bid_pre, d)
        else:
            offer_cc, stress_gate, stress_floor_cc = _stress_floor_cc(e, tgt_cc, offer_pre, d)
            bid_cc, bid_stress_gate, bid_stress_floor_cc = _bid_stress_floor_cc(e, tgt_cc, bid_pre, d)
        bid_cc = max(0.0, bid_cc)
        # ONE conversion, on the side whose market reads a bumped quote. The bid
        # stays in CC because the BUY_FLOATING twin is raw — see the docstring.
        offer = _cc_to_rate(offer_cc, d) if base_compounded else offer_cc
        bid = _cc_to_rate(bid_cc, d) if base_compounded else bid_cc
        # ── The same quote as named parts, through the shared composition ──
        # The band around the center, measured outward per side; the kink
        # anchor as what it added over the UNCLAMPED band (so shift + tail +
        # anchor is max(rate + band, anchor) − base on the offer, the mirror on
        # the bid, and the sign gate's `max(base_cc, ·)` is the composition's
        # own clamp); the stress floor as what it added over the finished band
        # — plus, when it engages on a side the sign gate had lifted to the
        # strike, that lift too, because a floor is a level, not an increment.
        # With the floor and the markup at 0 this reproduces up/lo above to the
        # last bit (pinned by test_both_sides_are_one_mirrored_expression).
        center = r_cc - base_cc
        up_tail = unit * max(0.0, cell["total_move_hi"])
        lo_tail = unit * max(0.0, -cell["total_move_lo"])
        anchor_cc = band["kink_anchor_cc"]
        up_anchor = max(0.0, anchor_cc - (r_cc + up_tail)) if e < 0.0 else 0.0
        lo_anchor = max(0.0, (r_cc - lo_tail) - anchor_cc) if e > 0.0 else 0.0
        q_up = center + up_tail + up_anchor           # max(rate + band, anchor) − base
        q_lo = -center + lo_tail + lo_anchor          # base − min(rate − band, anchor)
        up_floor = (offer_cc - offer_pre) + (max(0.0, -q_up) if offer_cc > offer_pre else 0.0)
        lo_floor = (bid_pre - bid_cc) + (max(0.0, -q_lo) if bid_cc < bid_pre else 0.0)
        markup = _tenor_markup(d)
        strike = None
        if strike_error is not None:
            rng = _blend_strike_range(strike_error, d, e_drift, tgt_cc, heartbeat_hours)
            strike = {**rng, **strike_error_charge(rng["max_cc"], rng["min_cc"], rng["cap_cc"])}
        up_ring = strike["up"] if strike else 0.0
        lo_ring = strike["lo"] if strike else 0.0
        posted = _compose_posted(
            _SideWidths(util_tail=up_tail, irm_regime=0.0, kink_anchor=up_anchor, ring_error=up_ring,
                        approx_width=up_tail + up_anchor + up_floor + up_ring, stress_floor=up_floor),
            _SideWidths(util_tail=lo_tail, irm_regime=0.0, kink_anchor=lo_anchor, ring_error=lo_ring,
                        approx_width=lo_tail + lo_anchor + lo_floor + lo_ring, stress_floor=lo_floor),
            base_rate=base, base_compounded=base_compounded, tenor_days=d,
            markup=markup, shifts={"center": center}, engine="morpho", floor=floor,
            lo_cap=base_cc,
        )
        return {
            "up": posted["up_premium_apy"], "lo": posted["lo_premium_apy"], "parts": posted["parts"],
            "composition": posted["composition"], "cell": cell, "band": band, "markup": markup,
            "strike": strike, "center": center, "rate_cc": r_cc,
            "offer_cc": offer_cc, "bid_cc": bid_cc, "offer": offer, "bid": bid,
            "stress_gate": stress_gate, "stress_floor_cc": stress_floor_cc,
            "bid_stress_gate": bid_stress_gate, "bid_stress_floor_cc": bid_stress_floor_cc,
        }

    out = []
    for d in tenors_days:
        base = base_by_tenor[d]                 # as the BUY_FIXED market's oracle serves it
        # Bumped ⇒ invert the contract's own bump. Raw ⇒ the quote is already CC.
        base_cc = _rate_to_cc(base, d) if base_compounded else base
        q = _quote(d, err, base, base_cc, err_spot)
        # The kink anchor on the POSTED side. `_band_cc` holds it on the CC band,
        # but the floor (a minimum band width around the live center) and the
        # center shift come after, and together they can undo it: at the target
        # state the floor fills a thin band to the minimum, at a pushed state the
        # band is wider but the shift takes the gap back, and the side posts
        # below its target-state number — the guard defeated exactly where the
        # floor binds (review on #1485). So the rule is enforced on what the
        # buyer sees: the target-state quote through this same pipeline, same
        # base, and the pushed side may not post below it. The top-up is the
        # `kink_anchor` width part, like the CC amount it completes; it is zero
        # wherever the CC guard already sufficed, which is every state where the
        # floor does not bind.
        kink_topup = 0.0
        if err != 0.0:
            ref = _quote(d, 0.0, base, base_cc, 0.0)
            side_key = "lo" if err > 0.0 else "up"
            kink_topup = max(0.0, ref[side_key] - q[side_key])
            if kink_topup < 1e-12:          # the two pipelines' rounding, not a guard
                kink_topup = 0.0
            if kink_topup > 0.0:
                q[side_key] += kink_topup
                q["parts"][side_key]["width"]["kink_anchor"] += kink_topup
        cell, band, strike, markup = q["cell"], q["band"], q["strike"], q["markup"]
        out.append({
            "tenor_days": d,
            "up": q["up"],
            "lo": q["lo"],
            "meta": {
                "tenor_days": d, "bucket": cell["bucket"], "x_norm": err,
                "u_incept": u_incept, "tgt_cc": tgt_cc,
                "rate_cc": q["rate_cc"], "base_cc": base_cc,
                "bid_cc": q["bid_cc"], "offer_cc": q["offer_cc"],
                "baseRate": base, "bid": q["bid"], "offer": q["offer"],
                "parts": q["parts"], "composition": q["composition"],
                "center_shift_cc": q["center"], "min_width": floor,
                "n_episodes": cell["n_episodes"],
                "cell_tenor_days": band["cell_tenor_days"], "prior_priced": band["prior_priced"],
                "markup_up_apy": markup["up"], "markup_lo_apy": markup["lo"],
                "kink_anchor_cc": band["kink_anchor_cc"],
                "kink_anchor_bound": band["kink_anchor_bound"] or kink_topup > 0.0,
                "kink_anchor_posted_topup": kink_topup,
                "stress_gate": q["stress_gate"], "stress_floor_cc": q["stress_floor_cc"],
                "bid_stress_gate": q["bid_stress_gate"], "bid_stress_floor_cc": q["bid_stress_floor_cc"],
                # Recorded only when a strike error was supplied, so a quote
                # without one carries the same keys as before the term existed.
                **({"strike_error_cc": strike["max_cc"], "strike_error_min_cc": strike["min_cc"],
                    "strike_error_cap_cc": strike["cap_cc"], "strike_error_clamped": strike["clamped"],
                    "strike_up_cc": strike["up"], "strike_lo_cc": strike["lo"],
                    "strike_blend_weight": strike["blend_weight"],
                    "strike_anchor_drift_cc": strike["anchor_drift_cc"],
                    "strike_u_spot": u_spot, "strike_x_norm_spot": err_spot,
                    "strike_horizon_hours": strike["horizon_hours"],
                    "strike_ring_clamped": strike["ring_clamped"],
                    "strike_ring": strike_error.ring} if strike else {}),
                # Side-aware fields. `rate_cc` above is the priced rate (borrow
                # or supply); `borrow_cc` is always the borrow rate, for the
                # persistence-drift page and the card.
                "side": side, "borrow_cc": borrow_cc, "fee": fee,
            },
        })
    return out


# ── implied state: recovering the inception state from the published quotes ──
#
# The premium is composed onto baseRate, so the two must describe the same state.
# The 24h SAMPLED MEAN utilization does not: `mean(rate(u)) != rate(mean(u))` on a
# kinked curve, and the gap opens precisely when a level is held for PART of the
# window — a control an attacker exercises and an honest market does not. Measured
# on shaped windows with the same mean utilization as a steady one, the sampled
# mean understates the state by 1.2–3.9pp, worth up to 263bp on the 90d offer, and
# always in the underpricing direction.
#
# Morpho's inversion is one step longer than Aave's, because the published quote is
# not the realized rate — it is `w(T)·realized + (1-w(T))·target`, a forward forecast.
# Undo the blend, then the curve, then the scale. Every step is algebra.
#
# NAMING: the contract calls the market leg `spotCc`, but its formula is
#     spotCc = ln(liveIdx / historicalIdx)·YEAR / twarWindowSec
# — a TWAR over the trailing window, NOT an instantaneous rate. "Spot" there
# means the market leg as opposed to the IRM-target leg, the way spot/forward
# is used in rates. This module says `realized_cc` because reading it as
# "instantaneous" leads directly to the wrong calibration coordinate: it makes
# the inception state look like a point reading when it is a 24h average, which
# is exactly the mistake `calibrate_morpho_panel.decompose` had to undo.
#
# The blend weight is what makes tenor choice matter: undoing it divides by w(T),
# so a reading error is amplified by 1/w — 1.1x at 1d but 50x at 365d. All six
# quotes carry the SAME realized rate, so they are six estimates of one number:
# precision-weight them (inverse variance ⇒ weight ∝ w², which puts ~92% on 1d) and
# use the disagreement as a health check rather than discarding five of them.

# Agreement threshold on the RECONSTRUCTED quotes, in CC. Deliberately checked in
# published space, not in recovered-rate space: a fixed threshold on recovered
# rates would be dominated by 365d's 50x amplification and would fire constantly.
TENOR_AGREEMENT_CC = 5e-4          # 5bp, matching the Aave check
# Relative tolerance for "this tenor's blend hit the IRM clamp". A clamped quote
# carries no recoverable realized rate — it only says "at or beyond the bound".
_CLAMP_TOL = 1e-9


def _err_from_f(f: float) -> float:
    """Inverse of `_f_curve`."""
    return (f - 1.0) / (C_CURVE - 1.0) if f >= 1.0 else (f - 1.0) / (1.0 - 1.0 / C_CURVE)


def _util_from_err(err: float) -> float:
    err = max(-1.0, min(1.0, err))
    return TARGET_UTIL + err * ((1.0 - TARGET_UTIL) if err >= 0.0 else TARGET_UTIL)


def _anchor_mean_factor(err: float, window_hours: float = _U_INCEPT_HOURS) -> float:
    """`mean(rateAtTarget over the window) / rateAtTarget_now`.

    Morpho's anchor is not static the way Aave's curve is — `rateAtTarget` ratchets
    continuously under its own law `d(ln R)/dt = λ·err`. So the realized average
    rate is the mean of a PRODUCT of two moving quantities, and dividing it by
    today's anchor quietly assumes the anchor stood still. It did not: at a
    sustained err of +0.9 the anchor moves 13% in 24h, which lands the implied
    state 0.73pp low and the 90d offer ~94bp light.

    Reading backwards under that law, `R(t) = R_now·exp(-λ·err·(T-t))`, whose window
    mean has the closed form `(1 - e^-x)/x` with `x = λ·err·W` — the SAME shape as
    the tenor weight `_w`, and the same expression the persistence-centered calibration used for
    its persistence center (`units.persistence` in the premium table). Two independent
    derivations, one formula.

    Assumes `err` held roughly steady across the window; where it did not, the
    residual is ~0.1pp, an order of magnitude under the Jensen gap being removed.
    Reading `rateAtTarget` at the window start instead would MEASURE the mean
    rather than assume it — worth ~0.02pp for one extra archive call, and the
    same formula consumes it, so that upgrade is a one-line swap.
    """
    x = LAMBDA_IRM * err * (window_hours / HOURS_PER_YEAR)
    if abs(x) < 1e-12:
        return 1.0
    return (1.0 - math.exp(-x)) / x


def _solve_err(f_raw: float, window_hours: float = _U_INCEPT_HOURS) -> float:
    """`err` such that `f(err)·anchor_mean_factor(err) == f_raw`.

    Fixed point rather than closed form because the anchor correction depends on
    the very `err` being solved for. It contracts hard — the factor only ranges
    over [0.93, 1.07] across the whole admissible err — so this converges in a
    handful of passes; the iteration cap is a backstop, not the mechanism.

    `window_hours` is the averaging window the realized rate was measured over —
    the oracle's ring is 24h exactly, but the benchmark's index-ratio TWAR ends
    at the market's last accrual, so its honest window ranges ~12–30h and the
    drift correction must integrate over the window that actually elapsed.
    """
    err = _err_from_f(f_raw)
    for _ in range(64):
        nxt = max(-1.0, min(1.0, _err_from_f(
            f_raw / _anchor_mean_factor(err, window_hours))))
        if abs(nxt - err) < 1e-14:
            return nxt
        err = nxt
    return err


def implied_util(base_by_tenor: dict, tgt_cc: float, *, base_compounded: bool,
                 tenors_days=None) -> float | None:
    """Utilization implied by the published baseRate quotes, or None to refuse.

    Returns None — never a fallback value — when the quotes cannot be trusted to
    describe a state: nothing readable, every tenor clamped, or the tenors
    disagreeing about the realized rate they encode. The caller must skip the tick
    rather than reach for the sampled mean, which is the quantity an attacker
    shapes AND can select by making this path trigger.
    """
    if not base_by_tenor or not math.isfinite(tgt_cc) or tgt_cc <= 0.0:
        return None
    lo_clamp, hi_clamp = tgt_cc / C_CURVE, tgt_cc * C_CURVE

    realized, weights, published = [], [], []
    for d, base in sorted(base_by_tenor.items()):
        if base is None or not math.isfinite(base) or base <= 0.0:
            continue
        base_cc = _rate_to_cc(base, d) if base_compounded else base
        if (base_cc <= lo_clamp * (1.0 + _CLAMP_TOL)
                or base_cc >= hi_clamp * (1.0 - _CLAMP_TOL)):
            logger.warning(
                "morpho implied state: %dd quote %.6f is at the IRM clamp "
                "[%.6f, %.6f] — carries no recoverable realized rate, skipping this tenor",
                d, base_cc, lo_clamp, hi_clamp,
            )
            continue
        w = _w(d * 24.0)
        realized.append((base_cc - (1.0 - w) * tgt_cc) / w)   # undo the blend
        weights.append(w * w)                              # inverse-variance: var ∝ 1/w²
        published.append((d, w, base_cc))
    if not realized:
        return None

    realized_cc = sum(s * wt for s, wt in zip(realized, weights)) / sum(weights)

    # Health check in PUBLISHED space: rebuild each tenor's quote from the single
    # recovered realized rate and compare. One rate has to explain all six readings.
    worst = max((abs(bc - (w * realized_cc + (1.0 - w) * tgt_cc)) for _d, w, bc in published),
                default=0.0)
    if worst > TENOR_AGREEMENT_CC:
        logger.warning(
            "morpho implied state: no single realized rate explains the tenor quotes "
            "(worst residual %.1fbp > %.1fbp) — refusing to derive a state",
            worst * 1e4, TENOR_AGREEMENT_CC * 1e4,
        )
        return None
    if realized_cc <= 0.0:
        return None
    return _util_from_err(_solve_err(realized_cc / tgt_cc))


_NEEDS_ORACLE = (
    "MorphoAdapter is wired except the baseRate-oracle address: pass "
    "base_rate_oracle (borrow: PR#830 MorphoBaseRateV1; supply: MorphoSupplyBaseRateV1 over "
    "the #1310 CumulativeIndexSupplyMorpho) so fetch_live_state can read baseRate(T). "
    "Until then it fails closed (the schedule entry stays disabled)."
)

# Default persistence-drift page threshold, in units of tgt_cc, measured at the
# 30d tenor (the shortest tenor where the ratchet is material but not
# hypersensitive; 365d crosses any threshold almost immediately by design).
# 0.5 ⇒ pages when the 30d mechanical drift exceeds half the anchor — around
# err ≈ +0.13 (util ≈ 91.3% held), the onset of genuine stress pricing.
_DRIFT_ALERT_SC = 0.5

# Log when the index-implied state and the ring-implied state diverge by more
# than this (fraction of utilization): the blend ring's interpolation error, as
# a state. Diagnostic only — the index value is always priced.
_RING_INDEX_DIVERGENCE_ALERT = 0.005

# Log when the implied state and the sampled mean diverge by more than this
# (fraction of utilization). Diagnostic only — the implied value is always used.
# The gap IS the Jensen gap, so a large one says the window was shaped.
_IMPLIED_DIVERGENCE_ALERT = 0.005    # 0.5pp


def _spot_util(totals) -> float:
    """totalBorrowAssets / totalSupplyAssets at the read block — the ratio
    `MorphoBaseRateV1._projectRateAtTarget` drifts the anchor with (zero supply
    ⇒ zero utilization, as the contract takes it)."""
    if totals.total_supply <= 0.0:
        return 0.0
    return min(1.0, totals.total_borrow / totals.total_supply)


@dataclass(frozen=True)
class MorphoLiveState:
    """Live inputs to price Morpho cbBTC/USDC.

    `base_by_tenor` is baseRate per tenor-days, read from the PR#830 baseRate oracle
    — the SAME value the swap contract composes with, so the center cancels (memo).

    The provenance fields (defaulted, so model-only constructions in tests stay
    terse) record HOW the read was verified — quorum mode and the pinned anchor
    block — for the run archive and mismatch forensics, mirroring AaveLiveState."""

    u_incept: float                       # 24h-smoothed utilization
    tgt_cc: float                         # anchor per-year CC rate (rateAtTarget·YEAR/1e18),
                                          # PROJECTED to the read block (`_project_anchor`)
    base_by_tenor: dict = field(default_factory=dict)
    base_compounded: bool = False       # the quote's basis, from the oracle's own
                                        # isCompoundedTenorQuote() — never assumed
    quorum: str = "off"                   # "2-of-3" | "single: <why>" | "off"
    anchor_block: int | None = None       # pinned read block (None → live head)
    totals: object = None                 # settlement gate: MarketTotals at the anchor
    kairos_pools: dict = field(default_factory=dict)   # {"fixed"|"floating":
                                          # {tenor: KairosPool}}; {} when no gate
    # Both sides: utilization implied from the borrow-index TWAR at the anchor
    # (`_index_state` / `_fetch_supply_state`: `_solve_err`, the calibration
    # coordinate), the TWAR itself for the archive, and the live market fee
    # (supply). None on model-only constructions, where the borrow side falls
    # back to inverting the published quotes (`_pricing_util`).
    implied_u: float | None = None
    fee: float = 0.0
    twar: tuple | None = None             # (twar_cc, window_sec) of the borrow index
    # Borrow side: the blend ring's strike error over the stretch this post
    # stands (`data.strike_error`, kind "morpho_blend"), read at the anchor.
    # None on the supply side and on model-only constructions (no charge).
    strike_error: StrikeError | None = None
    # Borrow side: the market's utilization at the read block
    # (totalBorrowAssets / totalSupplyAssets, `read_market_totals`), the input
    # `MorphoBaseRateV1._projectRateAtTarget` drifts the anchor with. Keys the
    # strike error's anchor-drift leg only; the band stays on the 24h state.
    u_spot: float | None = None
    # Borrow side: the stored rateAtTarget `tgt_cc` was projected from, for the
    # archive. None on model-only constructions.
    tgt_cc_stored: float | None = None


class MorphoAdapter(ProtocolAdapter):
    name = "morpho-cbbtc-usdc"
    tenors_days = (1, 30, 60, 90, 180, 365)

    def __init__(self, *, network, oracle, tenors_days=None, market_id="",
                 key=None, side="borrow", table_path=None, base_rate_oracle=None,
                 acknowledged_irm=None, drift_alert_sc=None, settlement_gate=None,
                 token_decimals=6, min_width=None, heartbeat_hours=None, **kwargs):
        super().__init__(network=network, oracle=oracle, tenors_days=tenors_days,
                         market_id=market_id, key=key, side=side,
                         acknowledged_irm=acknowledged_irm,
                         settlement_gate=settlement_gate)
        if side not in SIDES:
            raise NotImplementedError(
                f"MorphoAdapter prices side 'borrow' or 'supply', got {side!r}")
        if side == "supply" and settlement_gate is not None:
            raise NotImplementedError(
                "the settlement gate is not ported to the Morpho supply side — "
                "leave `settlementGate` off the supply entry")
        if not market_id:
            raise ValueError("morpho market requires marketId (the Morpho Blue bytes32 id)")
        if network not in MORPHO_DEPLOYMENTS:
            raise ValueError(
                f"no Morpho deployment for network '{network}' — add it to "
                "data.morpho_live.MORPHO_DEPLOYMENTS")
        self._dep = MORPHO_DEPLOYMENTS[network]
        # Per-side minimum band width (entry `minWidthBps`; the engines' default
        # FLOOR_PREMIUM when unset) — the `floor` part of the composition.
        self.min_width = check_min_width(min_width)
        # The posting heartbeat this entry runs under (handler threads the
        # resolved policy): the horizon the strike error's anchor leg is charged
        # over, so the charge and the cadence cannot disagree.
        hb = float(heartbeat_hours) if heartbeat_hours is not None else HEARTBEAT_HOURS
        if not (math.isfinite(hb) and hb > 0.0):
            raise ValueError(f"heartbeat_hours must be a positive number, got {heartbeat_hours!r}")
        self.heartbeat_hours = hb
        # baseRate ring (None until deployed): PR#830 MorphoBaseRateV1 on the
        # borrow side; MorphoSupplyBaseRateV1 over the #1310 CumulativeIndexSupplyMorpho
        # on the supply side. Same reader either way (data/tenor_oracle).
        self.base_rate_oracle = base_rate_oracle
        # Loan-token decimals only size the totals read for the live fee on the
        # supply side (the fee itself is a WAD fraction, decimals-free).
        self.token_decimals = int(token_decimals)
        default_table = _DEFAULT_SUPPLY_TABLE_PATH if side == "supply" else _DEFAULT_TABLE_PATH
        self._table = load_premium_table(table_path or default_table, side=side)
        # Persistence-drift observability threshold (pure observability — no
        # behavior hangs off it): page when the 30d offer's mechanical drift
        # (P − rate_cc) exceeds this fraction of tgt_cc, i.e. stress pricing is
        # materially shaping quotes. Scale-free (units of tgt_cc, like the
        # premium table). Config-overridable per market row (`drift_alert_sc`).
        self.drift_alert_sc = float(drift_alert_sc if drift_alert_sc is not None
                                    else _DRIFT_ALERT_SC)

    # ── read (Morpho Blue + IRM wired; gated on the PR#830 oracle address) ──
    def fetch_live_state(self, *, will_write: bool | None = None) -> MorphoLiveState:
        """Quorum-verified live read (see data/quorum.py), mirroring Aave.

        Every Morpho pricing input — the bound IRM, the rateAtTarget anchor, the
        24h utilization window, and the per-tenor baseRate — feeds an on-chain
        post, so all read through the quorum executor at ONE pinned anchor block,
        cross-checked byte-for-byte across independent providers. Unlike Aave's
        auxiliary baseRate (fail-open), Morpho's baseRate is a PRIMARY input (the
        model prices relative to it), so there is no fallback: every read fails
        the tick closed on a quorum error.

        `will_write` (this tick's write intent) selects the default strictness
        so a forced-live tick reads at `require` even where
        CONTRACT_WRITES_ENABLED is unset (see config.rpc_quorum_mode).

        off: legacy single-provider fallback ladder at the live head.
        """
        if not self.base_rate_oracle:
            raise NotImplementedError(_NEEDS_ORACLE)
        mode = rpc_quorum_mode(live=will_write)
        poa = poa_for(self.network)
        if self.side == "supply":
            return self._fetch_supply_state(mode, poa)
        morpho, oracle = self._dep["morpho"], self.base_rate_oracle
        expected_irm = self._dep.get("irm", "")   # fail-closed: U*=0.90 by IRM identity

        if mode == "off":
            w3 = make_web3_with_fallback(self.network, poa=poa)
            u, tgt_cc, base = fetch_live(
                w3, morpho, oracle, self.market_id, self.tenors_days,
                hours=_U_INCEPT_HOURS, blocks_per_hour=self._dep["blocks_per_hour"],
                expected_irm=expected_irm,
            )
            run = partial(execute_calls, w3)
            head = w3.eth.get_block("latest")
            head_number, head_ts = int(head["number"]), int(head["timestamp"])
            spot = self._read_spot_totals(run, morpho)
            totals, pools = self._read_gate_inputs(run, spot, lambda: head_ts)
            tgt_at_block = self._project_anchor(tgt_cc, spot, head_ts)
            se = self._read_strike_error(run, head_number, tgt_at_block)
            implied, twar = self._index_state(run, morpho, head_number, head_ts, tgt_cc)
            return MorphoLiveState(u_incept=u, tgt_cc=tgt_at_block, tgt_cc_stored=tgt_cc,
                                   base_by_tenor=base.by_tenor,
                                   base_compounded=base.compounded,
                                   totals=totals, kairos_pools=pools,
                                   strike_error=se, u_spot=_spot_util(spot),
                                   implied_u=implied, twar=twar)

        reader = QuorumReader(self.name, self.network, poa, mode)
        # read_irm pins the anchor on its first batch; every later read reuses it
        # so the whole tick is one coherent chain state. The persistence center
        # (persistence-centered) is pure math over these same inputs, so it inherits the pinned
        # -anchor guarantee without a read of its own.
        irm_addr = read_irm(reader.run, morpho, self.market_id, expected_irm=expected_irm)
        tgt_cc = read_target_cc(reader.run, irm_addr, self.market_id)
        u = read_u_incept(
            reader.run, morpho, self.market_id, anchor_block=reader.anchor.number,
            hours=_U_INCEPT_HOURS, blocks_per_hour=self._dep["blocks_per_hour"],
        )
        base = read_base_rates(reader.run, oracle, self.tenors_days)
        if reader.label and not reader.label.startswith("single"):
            logger.info(
                "[%s] quorum %s OK @ block %d: IRM + rateAtTarget + %dh utilization + "
                "baseRate byte-identical across the majority",
                self.name, reader.label, reader.anchor.number, _U_INCEPT_HOURS,
            )
        spot = self._read_spot_totals(reader.run, morpho)
        totals, pools = self._read_gate_inputs(reader.run, spot, lambda: reader.anchor.timestamp)
        tgt_at_block = self._project_anchor(tgt_cc, spot, reader.anchor.timestamp)
        se = self._read_strike_error(reader.run, reader.anchor.number, tgt_at_block)
        implied, twar = self._index_state(reader.run, morpho, reader.anchor.number,
                                          reader.anchor.timestamp, tgt_cc)
        return MorphoLiveState(
            u_incept=u, tgt_cc=tgt_at_block, tgt_cc_stored=tgt_cc, base_by_tenor=base.by_tenor,
            base_compounded=base.compounded,
            quorum=reader.label, anchor_block=reader.anchor.number,
            totals=totals, kairos_pools=pools, strike_error=se, u_spot=_spot_util(spot),
            implied_u=implied, twar=twar,
        )

    def _index_state(self, run, morpho, anchor_block: int, anchor_ts: int,
                     tgt_cc: float) -> tuple[float, tuple]:
        """The borrow state off the cumulative index, at the pinned anchor: the
        trailing 24h index-ratio TWAR (`read_twar_cc`, the read the supply side
        and the benchmark already make) over the window that actually elapsed,
        divided by the STORED anchor and solved for err with the anchor-drift
        correction (`_solve_err`, the calibration coordinate).

        `tgt_cc` must be the stored rateAtTarget, not the one projected to the
        block. The index window ends at the market's last accrual, and Morpho
        writes rateAtTarget in that same accrual, so the stored value is the
        anchor at the window's end — the `R_now` the drift correction reads
        backwards from. The projected anchor carries the drift over the idle
        hours since, which the window never saw; dividing by it reads a held
        state low (99% held with six idle hours came out near 98.6%; review on
        the index-state change). Pricing still composes on the projected
        anchor, as the contract does.

        This, not the published baseRate, is what the band is read at. The
        blend ring interpolates its far boundary between stored samples, so its
        quote carries that interpolation error and undoing the blend divides it
        by w(T), about 4x at 30d; a state recovered from it moves the center
        and the cell by the ring's error on the day the boundary crosses a
        spike. The index has no such term, and the posted premium is the quote
        minus that same ring number, so the ring's error at the post cancels in
        the buyer's all-in rate; what remains, the strike's move until the next
        post, is the `ring_error` width. Aave's mapped tenors take the same
        route (`_pricing_util` there: the clean index TWAR, the ring's lag
        cancelled). NOT fail-open: an index that cannot describe a current
        24h state (stale accrual, window too short or too long) skips the tick
        rather than pricing off the ring or the sampled mean."""
        twar_cc, window_sec = read_twar_cc(
            run, morpho, self.market_id, anchor_block, anchor_ts,
            blocks_per_hour=self._dep["blocks_per_hour"])
        if not (math.isfinite(twar_cc) and twar_cc > 0.0 and tgt_cc > 0.0):
            raise ValueError(
                f"{self.name}: borrow TWAR {twar_cc} / rateAtTarget {tgt_cc} carry no "
                "recoverable state — skipping the tick")
        err = _solve_err(twar_cc / tgt_cc, window_sec / 3600.0)
        return _util_from_err(err), (twar_cc, window_sec)

    @staticmethod
    def _project_anchor(tgt_stored: float, spot, block_ts: int) -> float:
        """The anchor AS OF THE BLOCK. Morpho writes rateAtTarget only when the
        market accrues; between touches it is stale by Λ·err·(block − lastUpdate),
        which is what Morpho writes at the next touch, what its borrow-rate view
        returns now, and what `MorphoBaseRateV1._targetCc()` blends and clamps
        with. The quote, the band and the ring cross-check all key on this value
        (review on #1486: cross-checked against the stored anchor, a valid bound
        reading was refused by more than the tolerance after an idle hour; the
        quote's center understated the live rate by the same gap, in the
        stressed direction). `anchor_end` is the contract's projection law —
        the spot utilization's err, clamped to Morpho's [MIN, MAX]. Totals
        without a last accrual, or one after the block, cannot be projected:
        fail closed rather than price off a stored anchor."""
        if spot.last_update <= 0 or block_ts < spot.last_update:
            raise StrikeErrorUnavailable(
                f"market lastUpdate {spot.last_update} vs block time {block_ts}: cannot project "
                "rateAtTarget to the block, refusing to price off a stored anchor"
            )
        return anchor_end(tgt_stored, _err_from_util(_spot_util(spot)),
                          (block_ts - spot.last_update) / (HOURS_PER_YEAR * 3600.0))

    def _read_strike_error(self, run, block: int, tgt_cc: float) -> StrikeError:
        """The blend ring's strike error at the pinned block. Part of the quote,
        like Aave's: NOT fail-open — a tick that cannot measure it leaves the
        last post standing rather than posting a premium that ignores it. The
        ring behind the entry's baseRate oracle must be a MorphoBaseRateV1 (the
        24h blend mainnet runs); a plain index ring fails the cross-check.
        `tgt_cc` is the anchor projected to the block (`_project_anchor`): the
        contract's clamp band is built on that, not on the stored value."""
        return read_strike_error(
            run, self.base_rate_oracle, anchor_block=block,
            blocks_per_hour=self._dep["blocks_per_hour"],
            max_rate_cc=C_CURVE * tgt_cc,          # the curve's top at this anchor
            ring_kind="morpho_blend", tgt_cc=tgt_cc,
        )

    def _fetch_supply_state(self, mode: str, poa: bool) -> MorphoLiveState:
        """Supply-side read, one pinned anchor block in every mode.

        The supply ring's quote is what the swap composes with, so it is read
        exactly as the borrow ring is (`read_base_rates`), but it cannot be
        inverted for a state — the supply TWAR is a mean of a product (rate × u)
        and no single err explains it. The state comes from the BORROW index
        instead: the 24h index-ratio TWAR (`read_twar_cc`, the same read the
        benchmark adapter uses per member) inverted with `_solve_err`, which is
        the coordinate the supply band was calibrated under. The sampled 24h
        utilization stays on the state as the divergence diagnostic, and the
        market fee is read live so a governance fee switch-on scales the quote
        rather than silently mispricing it.
        """
        morpho, oracle = self._dep["morpho"], self.base_rate_oracle
        expected_irm = self._dep.get("irm", "")
        bph = self._dep["blocks_per_hour"]
        if mode == "off":
            w3 = make_web3_with_fallback(self.network, poa=poa)
            head = w3.eth.get_block("latest")
            anchor_block, anchor_ts = int(head["number"]), int(head["timestamp"])
            run = partial(execute_calls, w3, default_block=anchor_block)
            label, reader = "off", None
        else:
            reader = QuorumReader(self.name, self.network, poa, mode)
            run, label = reader.run, None
        # read_irm pins the anchor in quorum mode; every later read reuses it.
        irm_addr = read_irm(run, morpho, self.market_id, expected_irm=expected_irm)
        if reader is not None:
            anchor_block, anchor_ts, label = (reader.anchor.number,
                                              reader.anchor.timestamp, reader.label)
        tgt_cc = read_target_cc(run, irm_addr, self.market_id)
        twar_cc, window_sec = read_twar_cc(
            run, morpho, self.market_id, anchor_block, anchor_ts, blocks_per_hour=bph)
        if not (math.isfinite(twar_cc) and twar_cc > 0.0 and tgt_cc > 0.0):
            raise ValueError(
                f"{self.name}: borrow TWAR {twar_cc} / rateAtTarget {tgt_cc} carry no "
                "recoverable state — skipping the tick")
        err = _solve_err(twar_cc / tgt_cc, window_sec / 3600.0)
        u_sampled = read_u_incept(run, morpho, self.market_id, anchor_block=anchor_block,
                                  hours=_U_INCEPT_HOURS, blocks_per_hour=bph)
        totals = read_market_totals(run, morpho, self.market_id, self.token_decimals)
        base = read_base_rates(run, oracle, self.tenors_days)
        if label == "2-of-2":
            logger.info(
                "[%s] quorum 2-of-2 OK @ block %d: IRM + rateAtTarget + borrow TWAR + "
                "%dh utilization + fee + supply baseRate byte-identical across both providers",
                self.name, anchor_block, _U_INCEPT_HOURS,
            )
        return MorphoLiveState(
            u_incept=u_sampled, tgt_cc=tgt_cc, base_by_tenor=base.by_tenor,
            base_compounded=base.compounded, quorum=label, anchor_block=anchor_block,
            totals=totals, implied_u=_util_from_err(err), fee=totals.fee,
            twar=(twar_cc, window_sec),
        )

    def _read_spot_totals(self, run, morpho):
        """The market's spot totals at the tick's anchor: the utilization the
        contract projects rateAtTarget with (the strike error's anchor-drift
        leg, `_spot_util`) and, when a settlement gate is declared, the size the
        gate's manipulation cost is denominated in (so the gate's decimals)."""
        decimals = (self.settlement_gate or {}).get("token_decimals", self.token_decimals)
        return read_market_totals(run, morpho, self.market_id, decimals)

    def _read_gate_inputs(self, run, totals, now_ts):
        """Settlement-gate inputs: the spot totals already read at the anchor
        + Kairos's own pools.

        `(None, {})` for a market that declares no gate, so nothing extra is read
        or paid for. `now_ts` is a thunk because the off-mode timestamp costs an
        RPC round-trip that a gate-less market should not make.

        The utilization walk keeps only the ratio, but the manipulation cost is
        denominated in tokens, so the spot SIZE travels as read — at the same
        pinned anchor as everything else in the tick.
        """
        if self.settlement_gate is None:
            return None, {}
        return totals, self.read_kairos_pools(run, now_ts())

    # ── model (complete; pure Python; tested vs research quote.py) ─────
    def _pricing_util(self, live: MorphoLiveState) -> float:
        """The state the premium is keyed off — implied, never the sampled mean.

        Both sides recover it at read time from the borrow index (`_index_state`,
        `_fetch_supply_state`) and it travels on `live.implied_u`. The sampled
        mean stays on the live state, but only as a diagnostic: the gap between
        the two IS the Jensen gap, which is the fingerprint of a window someone
        has been shaping.

        Borrow side: the published quotes are still inverted (`implied_util`),
        as a cross-check logged against the index state, never priced. A
        hand-built state without the index read falls back to that inversion.
        Supply side: the supply ring's quotes cannot be inverted, so a state
        built without `implied_u` is refused.
        """
        if self.side == "supply":
            implied = live.implied_u
            if implied is None or not (0.0 <= implied <= 1.0):
                raise ValueError(
                    f"{self.name}: supply pricing needs the borrow-implied utilization "
                    f"on the live state (got {implied!r}) — refusing to price off the "
                    "sampled mean or the supply ring. Skipping the tick."
                )
        else:
            implied = live.implied_u
            if implied is not None:
                if not (0.0 <= implied <= 1.0):
                    raise ValueError(
                        f"{self.name}: index-implied utilization {implied!r} outside [0, 1] "
                        "— refusing to price. Skipping the tick.")
                # The published quotes inverted, as a cross-check only: the two
                # differ by the blend ring's interpolation error expressed as a
                # state (see `_index_state`). Logged, never priced.
                ring = implied_util(
                    live.base_by_tenor, live.tgt_cc,
                    base_compounded=live.base_compounded, tenors_days=self.tenors_days,
                )
                if ring is not None and abs(ring - implied) > _RING_INDEX_DIVERGENCE_ALERT:
                    logger.info(
                        "[%s] index-implied u=%.4f vs ring-implied u=%.4f (%.2fpp apart) — "
                        "pricing off the index; the gap is the ring's interpolation error",
                        self.name, implied, ring, (implied - ring) * 100,
                    )
            else:
                # A live state built without the index read — hand-built ones
                # only; `fetch_live_state` fails the tick without it — inverts
                # the published quotes, the route the engine took before the
                # index read. Never the sampled mean.
                implied = implied_util(
                    live.base_by_tenor, live.tgt_cc,
                    base_compounded=live.base_compounded, tenors_days=self.tenors_days,
                )
        if implied is None:
            raise ValueError(
                f"{self.name}: no implied utilization — the baseRate quotes are "
                "unreadable, clamped, or mutually inconsistent. Refusing to price "
                "off the 24h sampled mean utilization: it understates a shaped "
                "window by 1.2-3.9pp (up to 263bp at 90d), always in the "
                "underpricing direction, and reaching this path is something an "
                "attacker can trigger. Skipping the tick."
            )
        if abs(implied - live.u_incept) > _IMPLIED_DIVERGENCE_ALERT:
            logger.info(
                "[%s] implied u=%.4f vs sampled u=%.4f (%.2fpp apart) — pricing "
                "off the implied state; a gap this size means the window was not flat",
                self.name, implied, live.u_incept,
                (implied - live.u_incept) * 100,
            )
        return implied

    def compute_quotes(self, live: MorphoLiveState) -> list[Quote]:
        rows = compute_sided_premiums(
            u_incept=self._pricing_util(live),
            tgt_cc=live.tgt_cc,
            base_by_tenor=live.base_by_tenor,
            base_compounded=live.base_compounded,
            table=self._table,
            tenors_days=self.tenors_days,
            side=self.side,
            fee=live.fee if self.side == "supply" else 0.0,
            min_width=self.min_width,
            strike_error=live.strike_error if self.side == "borrow" else None,
            u_spot=live.u_spot if self.side == "borrow" else None,
            heartbeat_hours=self.heartbeat_hours,
        )
        quotes = [Quote(tenor_days=r["tenor_days"], up_premium_apy=r["up"],
                        lo_premium_apy=r["lo"], meta=r["meta"]) for r in rows]
        return self._gate(live, quotes)

    def _gate(self, live: MorphoLiveState, quotes: list[Quote]) -> list[Quote]:
        """Compose the settlement surcharge (no-op for a market with no gate).

        THE RATE MODEL IS THE RATCHET. `persistence_avg_cc` was the persistence-centered model's offer
        center and is wrong as a forecast — organic err decays in ~3 days. It is
        exactly right here: an attacker who PAYS to hold `err` for the term gets
        precisely that path, on both the payoff they collect and the carry they
        pay. Same equation, opposite premise — a forecast of what will happen
        versus a description of what someone can buy.

        Because that path integrates over the term, the model is tenor-dependent,
        which is why `charges_by_tenor` takes a factory rather than one model.
        """
        if self.settlement_gate is None:
            return quotes
        if live.totals is None:
            raise RuntimeError(
                f"{self.name}: settlement gate is enabled but Morpho totals were "
                "not read — refusing to quote ungated"
            )
        return self.apply_settlement_gate(
            quotes,
            pools=live.kairos_pools,
            base_by_tenor=live.base_by_tenor,
            base_compounded=live.base_compounded,
            underlying_supply=live.totals.total_supply,
            underlying_borrow=live.totals.total_borrow,
            available_liquidity=live.totals.available_liquidity,
            rates_for=lambda d: self._rate_model(d, live.tgt_cc, live.totals.fee),
        )

    @staticmethod
    def _rate_model(tenor_days: int, tgt_cc: float, fee: float) -> RateModel:
        """The ratchet path a held `err` produces, in the two bases the gate needs.

        `avg_settle` stays in CC — the gate converts it once via `cc_to_rate`, the
        same single conversion the quote itself gets. The two CARRY rates are
        converted HERE, because in charged basis `X·(rate(u*) − rate(u₀))·years` is
        exactly the compound interest an attacker pays; leaving them in CC understates
        that cost, and an understated cost is an undercharge.

        Morpho Blue holds no reserve, so suppliers earn the borrow rate times
        utilization less the market fee — read live rather than assumed 0. The
        identity is instantaneous, so it composes in CC and converts afterwards.

        THE ANCHOR DOES NOT SPRING BACK. On release `err` returns to its honest value
        and the anchor carries on from wherever the hold left it, so a hold of H buys a
        PERMANENT elevation for the remaining T−H. That is why `avg_settle` integrates
        two segments (`released_avg_cc`) while the carry rates integrate only the hold:
        the attacker pays for the days they hold and collects for the whole term.
        Assuming H = T under-charged this market by 2.9x at 90d and 16.4x at 365d
        (review/GATE.md §4a).
        """
        t_yr = tenor_days / 365.0

        def borrow_cc_over(u, years):
            """Average CC borrow rate over `years` of holding `u`."""
            return persistence_avg_cc(tgt_cc, _err_from_util(u), years)

        def _avg_settle(u, hold_years, u_honest):
            """Term-average CC: held at `u` for `hold_years`, then released."""
            err_after = _err_from_util(u_honest) if u_honest is not None else 0.0
            return released_avg_cc(tgt_cc, _err_from_util(u), err_after,
                                   hold_years, t_yr)

        # Charged basis over the HOLD, not the tenor — the compound-interest identity
        # is only exact over the period the conversion was made for.
        def _hold_days(hold_years):
            return max(hold_years, 1e-12) * 365.0

        return RateModel(
            avg_settle=_avg_settle,
            avg_borrow=lambda u, hy: _cc_to_rate(borrow_cc_over(u, hy), _hold_days(hy)),
            avg_supply=lambda u, hy: _cc_to_rate(
                borrow_cc_over(u, hy) * u * (1.0 - fee), _hold_days(hy)),
            cc_to_rate=lambda cc: _cc_to_rate(cc, tenor_days),
        )

    # ── observability (Aave parity; reuses the shared slack helpers) ──────
    def detect_anomalies(self, live: MorphoLiveState, quotes: list[Quote]) -> list[Alert]:
        """Page on:

        (1) PERSISTENCE DRIFT — the mechanical anchor drift (P − rate_cc) at the
        reference tenor exceeds `drift_alert_sc`·tgt_cc. Pure observability, and
        since rate-centered no longer prices off P it is a statement about the POOL, not
        the quote: this is the state in which a settlement attack is cheapest to
        sustain and in which pf_* is calibrated on the fewest samples.
        Fires per run while the state persists — same accepted precedent as
        the extrapolation alert below.

        (2) pricing in an EXTRAPOLATED bucket (n_episodes==0 — the extreme
        |err|>0.5 states the short single-regime data never covered)."""
        alerts: list[Alert] = []
        ref = 30 if 30 in self.tenors_days else self.tenors_days[0]
        m = next(q.meta for q in quotes if q.tenor_days == ref)
        # Computed here rather than read off the quote: rate-centered removed the
        # persistence path from PRICING, but the state it measures is still worth
        # telling on-call about — it is where the settlement gate matters and where
        # pf_* is thinnest. Same equation, same threshold, so the alert semantics
        # are unchanged; it is now a signal about the pool, not about the premium.
        # `borrow_cc` rather than `rate_cc`: on the supply side `rate_cc` is the
        # supply rate, and the drift is a statement about the borrow anchor path.
        p_cc = persistence_avg_cc(m["tgt_cc"], m["x_norm"], ref / 365.0)
        drift_sc = (p_cc - m["borrow_cc"]) / m["tgt_cc"] if m["tgt_cc"] > 0 else 0.0
        if drift_sc >= self.drift_alert_sc:
            alerts.append(Alert(
                "persistence_drift",
                f"persistence drift {drift_sc:.2f}·tgt_cc at {ref}d (≥ "
                f"{self.drift_alert_sc}) — stress pricing active "
                f"(u_incept={live.u_incept:.4f}, tgt_cc={m['tgt_cc']:.4f})",
                {"drift_sc": drift_sc, "tenor_days": ref,
                 "threshold": self.drift_alert_sc,
                 "u_incept": live.u_incept, "tgt_cc": m["tgt_cc"]},
                # drift_sc is a fresh float every tick; the condition is how far
                # past the threshold it is, in DOUBLINGS (1×, 2×, 4×, …). Pages
                # once per band — again only when the drift has doubled. Linear
                # bands were tried and re-paged every tick at deep stress, where
                # the drift can double between two 15-minute ticks.
                key=(_doubling_band(drift_sc, self.drift_alert_sc),),
            ))
        clamped = [q.tenor_days for q in quotes if q.meta.get("strike_error_clamped")]
        if clamped:
            m = next(q.meta for q in quotes if q.meta.get("strike_error_clamped"))
            alerts.append(Alert(
                "strike_error_clamped",
                f"strike error range [{m['strike_error_min_cc'] * 1e4:+.1f}, "
                f"{m['strike_error_cc'] * 1e4:+.1f}]bp exceeds the physical bound "
                f"{m['strike_error_cap_cc'] * 1e4:.1f}bp on ring {m['strike_ring']} — "
                f"charged at the bound for {clamped}; the ring read needs a look",
                {"tenors": clamped, "ring": m["strike_ring"]},
                key=(m["strike_ring"],),
            ))
        extrap = [q.tenor_days for q in quotes if q.meta.get("n_episodes", 1) == 0]
        if extrap:
            err = quotes[0].meta["x_norm"]
            alerts.append(Alert(
                "flat_extrapolation",
                f"x_norm={err:+.4f} pricing in an extrapolated bucket for {extrap}",
                {"x_norm": err, "u_incept": live.u_incept, "tenors": extrap},
                key=tuple(sorted(extrap)),   # see the Aave adapter's note
            ))
        return alerts

    def notify_alerts(self, alerts: list[Alert]) -> bool:
        delivered = True
        for a in alerts:
            # bool(...) — a stubbed notifier returning None reads as undelivered,
            # not a crashed tick.
            if a.kind == "flat_extrapolation":
                delivered &= bool(slack_notify_anomaly(a.detail["x_norm"], a.detail["u_incept"], a.detail["tenors"]))
            elif a.kind == "persistence_drift":
                delivered &= bool(slack_notify_persistence_drift(
                    drift_sc=a.detail["drift_sc"], tenor_days=a.detail["tenor_days"],
                    threshold=a.detail["threshold"], u_incept=a.detail["u_incept"],
                    tgt_cc=a.detail["tgt_cc"]))
            else:
                # strike_error_clamped and any kind added later: a generic page,
                # as the Aave adapter does. Returning "delivered" for a kind with
                # no card would let the orchestrator record it as paged and mute
                # it on every later tick.
                delivered &= bool(notify_error(
                    RuntimeError(a.message), context=f"{self.name}: {a.kind}"
                ))
        return delivered

    def notify_complete(self, *, quotes, elapsed, tx_hash, dry_run, error_reason, live,
                        trigger=None, prev=None, reasons=None):
        # Aave-parity card: util vs kink (Morpho kink = U* = 0.90, constant) + per-tenor
        # up/lo. tgt_cc/baseRate are provenance → CloudWatch logs (as on Aave).
        slack_notify_complete(
            quotes=[{"tenor_days": q.tenor_days, "up_premium_apy": q.up_premium_apy,
                     "lo_premium_apy": q.lo_premium_apy} for q in quotes],
            u_incept=live.u_incept, u_kink=TARGET_UTIL, elapsed=elapsed,
            contract=self.oracle, tx_hash=tx_hash, dry_run=dry_run,
            error_reason=error_reason, trigger=trigger, prev=prev, reasons=reasons, network=self.network,
        )
