"""
Signal-keyed risk premium — short-tenor fixed-rate swap pricing.

A SECOND ENGINE, not a variant of `models.risk_premium`. That one prices off
distance-to-kink, looking up calibrated quantiles of forward utilization moves;
over a 1-day horizon those quantiles have almost nothing to say, so its quote is
floor-dominated across the whole operating range. A flat quote is minable: fading
it against its own trailing mean backtests at ~+20% ROC/trade. This engine prices
the mean reversion instead.

    sigRev = base   - mean72h            mean reversion; >0 favours BUY_FLOATING
    sigMom = spot2h - max(calm, quiet)   quote lag;      >0 favours BUY_FIXED

    up = anchor - k_rev*sigRev + k_mom*sigMom      (BUY_FIXED,    offer)
    lo = anchor + k_rev*sigRev - k_mom*sigMom      (BUY_FLOATING, bid)

`base` is the TWAR over the base-rate oracle's window — the rate the swap is
struck at. The momentum reference is the HIGHER of two spike-free levels:
`calm`, the strike's own window with the nightly routine's hour cut out by the
clock (23:00 → 01:00 UTC), and `quiet`, the median of the 3h windows over the
last three days. Under the routine both equal the rate the market shows at every
other hour, so sigMom is zero on a quiet hour (the strike holds the spike,
settlement does too, so the ~20bp gap between them is not an edge). On the way
up the calm level rises with the strike and only the strike's lag is charged;
on the way down after an excursion the median still sits above the falling
rate and the decline in progress is charged. See `data.index_history` for the
measurement behind each half.

The kappa terms enter the two sides with opposite signs, so `up + lo == 2*anchor`
identically before any clamp. The signal ROTATES the spread; it never widens it.
The quoted spread only exceeds `2*anchor` where the floor or one of the two
guards binds, which is the one place LP income grows with the signal rather than
merely moving between sides.

WHY THE ANCHOR IS SMALL. Every premium is quoted as an annual rate but accrues
over the term, while buyer collateral is `(base + fees)*T/M` of notional. So the
fraction of collateral a fee consumes over one term is

    drag = M * fees / (base + fees)

At M=8 and a 4% base that is ~20%/day for a 10bp anchor and >100%/day at 59bp —
i.e. a premium the size of the production engine's floor liquidates a buyer on an
UNCHANGED rate. Short tenor and leverage make the premium the dominant term in
the trade, which is why this module exists at all.

REVERSION FLOOR. `lo` additionally carries a floor keyed to how far the STRIKE
sits above the level the rate settles at if the spike ends now — the quiet
level, plus whatever lift the market's routine puts on a strike window — capped
at the above-kink slope and sitting ON TOP of the anchor:

    lo >= anchor + min( base - reference , r2 )        i.e.  bid <= reference - anchor
    reference = min(quiet, r0 + r1, calm spot) + min( (base - calm)+ , routine allowance on the strike window )

That is the floating buyer's edge under one named scenario, in the buyer's own
terms. The buyer receives the strike and pays the next window's realized rate;
if the spike vanishes that rate is the quiet level, so `base - quiet` is exactly
what the buyer harvests, whatever the spike's timing. Charging it on top of the
ordinary anchor puts the bid where a quiet day puts it, `reference - anchor`.
A spike creates no scenario in which the buyer does better than on a quiet
day, so the bid never rises ABOVE the quiet-day bid; the floor only stops it
falling below the level the rate would return to. The gap is signed: a strike
BELOW the reference relaxes the bound below the anchor rather than clipping
at it, and the kappa terms decide. What the card reports as the floor
(`ratchet_cc`) is the gap's positive part.

Two inputs it deliberately does NOT read. Not `spot2h`: the floor's earlier
form charged `spot2h - max(kink, mean72h)`, which differs from the buyer's edge
by the strike's own lag behind spot — money the buyer is LOSING if the spike
holds, charged against them anyway. Aave USDC, 2026-09-30: the rate stepped
from 4.3% to 6% and held; the bid landed at 3.77%, below every level the rate
had shown in 72h and 56bp under the LP's break-even on full reversion. The same
form read ZERO the moment spot reverted while the strike still held the spike
for the rest of its window — exactly when the harvest was available. Not
`mean72h`: a long push drags the mean up and the reversion level with it. The
median moves only once a level has held for more than half of 72h, which is
the hold-time an attacker has to fund to move the bid; on a genuine step the
floor keeps the bid at the old level for ~36h, then follows.

The quiet level is capped at the kink rate `r0 + r1`. Past ~36h the median is
no longer quiet: two spikes a day apart held it there, and the floor read the
spike as the level the rate returns to. Aave USDT, 2026-10-08: the rate had
spent 41 of 72h above 6.3% and was back at 4.9%; quiet read 6.53%, the floor
102bp, and the bid (254bp, the kappa terms) let a buyer receive 5.01% against a
~4.5% settlement. Capped, the reference is the 4.40% kink rate and the floor
315bp. The kink is where the curve pulls utilization back to — the rate above it
is the unstable side, raised supply and repayment push it down — and it is a
governance parameter a borrower cannot move. Normal sits at or under it (Aave
USDC since 2026-05-08: median 3bp under; USDT: 38bp), so the cap is inert on a
quiet day. The price is a pool that has truly settled above its kink: its bid
stays at the kink-day level for as long as it sits there. That is accepted: a
lasting stress and a long push look the same from inside the window.

The kink cap still assumes normal sits AT the kink. A market whose normal runs
below it — Aave USDC sat 40–96bp under its kink for years; USDT sits ~38bp under
since 2026-05 — gets a long episode capped at the kink, not at its own level, and
once the episode ends the bid still gives the buyer up to (kink - normal). So
the reference is also capped at the calm spot: the rate now, outside the
routine's slot. On a quiet day at ANY level L the engine quotes the anchor on
both sides, so the floating buyer receives L - anchor; after an episode the
bid must be no better than that day, and once the rate is back the calm spot
IS that L. Nothing flags the phases: early in a spike the clean median binds,
during a long one the kink, after it the calm spot — whichever is lowest. The
cost is a dip below normal: the floor charges it as if it lasts, where the
momentum term alone charged k_mom of it. Volume, not money; a trader who
pushes the rate down only makes this bid dearer.

The routine's lift is measured on the strike itself — `base - calm` is the cut
slot's contribution to the strike window, by construction — and capped at the
lift a routine-sized spike at the curve's top rate can put on that window, so
a push timed into the slot cannot widen it. A market with no routine has
`calm == base` and the reference is the quiet level alone. Inert on a quiet
day under the routine (strike ≈ quiet + lift).

OFFER FLOOR. The mirror on `up`: how far the strike sits below its own trailing
mean, counted only above the kink rate, capped at the above-kink slope:

    min( (mean72h - max(base, r0 + r1))+ , r2 )

At the kink the rate is bounded below by the flat below-kink channel and open
above through slope2, so a quote sitting at the kink under a mean held up by
spikes has most of a reversion UP ahead of it, and the kappa term prices only a
fraction of that edge. The floor charges the gap the buyer is betting on: keyed
on the mean rather than the kink (the gap to the kink is a few bp, the gap to
the mean tens), and on `base` rather than `spot2h` (the buyer strikes at the
quote, so that is the leg the edge is measured from). Below the kink the mean
has no such pull and the floor is zero.

The gap alone is not enough: it reads where the mean is, not where the rate is.
A mean above the kink can be the memory of one finished excursion (Aave USDT,
2026-09-26: two days at 5-6%, back to 4.34% by the 28th, flat since) with the
rate parked in the flat channel below the kink, where the next spike is not one
small move away and a fixed buyer has no lopsided bet. So the gap is scaled by
how close the STRIKE sits to the kink rate: full at or above it, zero
`OFFER_FLOOR_BAND` (5bp, about one point of utilization) below it, linear
between. On the calibration panels the fade-cheap attack the floor exists for
happens with the rate at the kink, so the band gives up none of the defence; it
removes the charge, and the closed offer, in the days after an excursion has
already reverted.

ROUTINE WINDOW. Aave mainnet USDC has a scheduled supplier who pulls ~8% of the
reserve for 20–50 minutes around midnight UTC every night. Under a 24h strike that
spike is not an edge for anyone — every 24h window holds exactly one of them and
the swap realizes exactly one — but to the guards it looks like a live spike, and
both sides were shut for ~2h a night. So inside a fixed UTC window
(`Routine.window_utc`) the momentum term sees a substitute spot:
the 2h spot with at most the routine's allowance shaved off its rise above the
CALM SPOT — the last 2h of clock time outside the routine's cut
(`data.index_history.calm_spot_start`) — and a spot at or below the calm spot
passes through untouched:

    allowance = (r0 + r1 + r2 - reference) * Routine.max_minutes / 120

i.e. the lift a spike at the curve's top rate lasting `max_minutes` puts on a
2h average. A routine-sized spike shaves down to where the rate is without it;
a longer or deeper one is charged for the excess; outside the window nothing
changes.

The shave stops at the calm spot, NOT at the momentum reference. Stopping at
the reference reads a routine night's spot as exactly the reference whatever
the rate under the spike is doing, so the momentum signal is zero for four
hours a night whenever the two differ. Aave USDC, 2026-10-01 01:16 UTC: the
strike still held a daytime episode from Sep 30 (reference 5.11%), the rate
under the spike was ~4.4%, and the bid was posted without the ~48bp of momentum
the same inputs carry at any other hour. The gap opens whenever the rate is off
the reference: after a daytime episode, on the way down from a few elevated
days, or on a rise in the window that is not the routine. No address is
checked — a spike of the routine's size in the routine's window matches
expectation whoever causes it. What this gives up: a one-off spike in the
window on a night the routine does not happen is charged only above the
allowance. Reversion and the offer floor are untouched.

The routine is the MARKET's, declared per model in `models.registry` and passed
in as `routine` (`data.index_history.Routine`): the same object places the cut
the calm level is built with. A market with no routine — Aave mainnet USDT —
passes none, and its guards fire on every spike at every hour.

STRIKE ERROR. `base_cc` is the exact trailing TWAR; the swap is struck at the
base-rate ring's, which reads the live index at its head but interpolates the
index at its far boundary between anchors spaced up to half the window apart.
When a spike sits inside the bracket around that boundary the interpolation
spreads it, and the strike overstates (or, before the spike, understates) the
rate settlement will realize — ~20bp for hours after the nightly routine on a
24h/12h ring, while the signals above read no edge because they are measured
against `base_cc`. `strike_error_cc` is that gap, `strike − true`
(`data.strike_error`), and each side pays the part beyond a tolerance:

    lo += (e − tol)+        up += (−e − tol)+

on top of both guards, so neither the anchor nor a guard absorbs it. It is a
correction to the strike, not a timing signal: a buyer pays it only while the
strike is off in their favour. `tol` (`strike_error_tolerance`) deliberately
leaves a well-timed entry an edge of `tol − lo_signal`, ~2bp at the 2bp anchor.

BASIS. All four inputs are continuously-compounded per-year rates and must be
differenced in that one basis. The base-rate oracle quotes in the CHARGED basis
and may be tenor-bumped (`isCompoundedTenorQuote()`), so a caller reading it must
invert through `rate_to_cc` before passing it here. At 1d/4% the bump is ~0.04bp
and numerically irrelevant, but the signals are themselves bp-scale and kappa
multiplies them, so the discipline is worth keeping rather than rediscovering.

Composition onto the base rate, and the fail-open fallback when the base rate is
unreadable, are `models.risk_premium`'s (`compose_up` / `compose_lo`) — one
definition of the tenor bump for both engines.

BORROW-SIDE ONLY. The offer floor's anchor `r0 + r1` is the borrow curve's kink
rate. The supply map is `g(u) = r_b(u)*u*(1-RF)` and its kink rate is not that,
so this engine would misprice a supply market's offer floor. It has no supply
caller today.
"""

from __future__ import annotations

import json
import logging
import math
import os
from dataclasses import dataclass
from pathlib import Path

from data.index_history import SPOT_HOURS, TWAR_HOURS, Routine
from models.risk_premium import compose_lo, compose_up, strike_error_charge

logger = logging.getLogger(__name__)

_SPOT_MINUTES: int = SPOT_HOURS * 60
_TWAR_MINUTES: int = TWAR_HOURS * 60


def in_routine_window(ts: int | float, routine: Routine) -> bool:
    """True when the UTC time of day of `ts` (unix seconds) falls in the
    routine's guard window (see ROUTINE WINDOW above)."""
    minute = int(ts // 60) % (24 * 60)
    start, end = routine.window_utc
    return minute >= start or minute < end if start > end else start <= minute < end


def routine_allowance_cc(ref_cc: float, r0: float, r1: float, r2: float,
                         routine: Routine) -> float:
    """Lift a routine-length spike at the curve's top rate puts on the 2h spot,
    measured from the momentum reference."""
    return max(0.0, (r0 + r1 + r2 - ref_cc)) * routine.max_minutes / _SPOT_MINUTES


@dataclass(frozen=True)
class SignalParams:
    """The five numbers that shape a quote.

    `anchor` is the calm-state price both sides converge to when neither signal
    fires. `floor_min` is model-risk margin against signals this engine does not
    condition on; a side reaches it only when both signals mark it disfavoured.
    `strike_error_tolerance` is how much strike error a side absorbs before it
    is charged (see STRIKE ERROR above). It never enters the kappa sweep.
    """

    anchor: float = 0.0002          # 2bp
    k_rev: float = 0.1
    k_mom: float = 0.65
    floor_min: float = 0.0001       # 1bp
    strike_error_tolerance: float = 0.0004   # 4bp


_PARAMS_PATH = Path(__file__).parent / "signal_params_aave_mainnet_usdc.json"
_PARAMS_SCHEMA = "kairos.signal_params.v2"
_PARAMS_CACHE: dict = {}

# Fallback only — the committed artifact is the source of truth. These exist so a
# model-only construction (tests, ad-hoc analysis) needs no file, NOT as a second
# place to tune the market.
DEFAULT_PARAMS = SignalParams()


def load_params(path: str | Path | None = None) -> SignalParams:
    """The calibrated parameters, from the committed artifact.

    Like the utilization engine's premium table, this is a build artifact the
    Lambda only reads — fitted offline by `models.calibrate_signal` against the
    historical panel, never refitted at runtime. Reading kappa from a file rather
    than a code default is what makes a quote traceable to the calibration that
    produced it: the artifact carries the panel span and a content hash.
    """
    key = str(path or _PARAMS_PATH)
    if key in _PARAMS_CACHE:
        return _PARAMS_CACHE[key]
    p = Path(path) if path is not None else _PARAMS_PATH
    raw = json.loads(p.read_text())
    if raw.get("schema") != _PARAMS_SCHEMA:
        raise ValueError(
            f"{p}: schema {raw.get('schema')!r} — expected {_PARAMS_SCHEMA!r}; "
            "regenerate with models.calibrate_signal"
        )
    fields = set(SignalParams.__dataclass_fields__)
    unknown = sorted(set(raw.get("params", {})) - fields)
    if unknown:
        raise ValueError(
            f"{p}: params carry {unknown}, which this engine does not read — an "
            "artifact from another version of the model; regenerate with "
            "models.calibrate_signal"
        )
    params = SignalParams(**raw["params"])
    _check_params(params, str(p))
    _PARAMS_CACHE[key] = params
    return params


def _check_params(params: SignalParams, source: str) -> None:
    """Refuse a parameter set that is individually numeric but jointly meaningless.

    The 1-day oracle ships `minRateBoundWad = 0`, so the artifact's `floor_min` is
    the only floor a posted quote has. A file that sets it to zero or negative —
    or that inverts a kappa so the engine pays snipers to trade — must be rejected
    here, exactly as `params_with_overrides` rejects the same values from an entry.
    """
    for name in ("anchor", "k_rev", "k_mom", "floor_min", "strike_error_tolerance"):
        if not math.isfinite(getattr(params, name)):
            raise ValueError(f"{source}: {name} must be finite, got {getattr(params, name)!r}")
    if params.strike_error_tolerance < 0.0:
        raise ValueError(
            f"{source}: strike_error_tolerance {params.strike_error_tolerance} must be "
            ">= 0 — a negative tolerance charges a side for strike error it does not have"
        )
    if params.floor_min <= 0.0:
        raise ValueError(
            f"{source}: floor_min {params.floor_min} must be positive — it is the only "
            "floor under a quote once the oracle's minRateBoundWad is 0"
        )
    if params.k_rev < 0.0 or params.k_mom < 0.0:
        raise ValueError(
            f"{source}: negative kappa (k_rev={params.k_rev}, k_mom={params.k_mom}) "
            "inverts the defence — the engine would pay the timing it exists to charge"
        )
    if params.anchor < params.floor_min:
        raise ValueError(
            f"{source}: anchor {params.anchor} is below floor_min {params.floor_min} — "
            "calm state would quote the floor on both sides and the signal model "
            "would have no effect"
        )


def routine_strike_lift_cc(base_cc: float, calm_cc: float | None, quiet_cc: float,
                           r0: float, r1: float, r2: float,
                           routine: Routine | None) -> float:
    """The lift the market's routine puts on the strike window, measured on the
    strike itself — `base - calm` is the cut slot's contribution to the window,
    by construction — and capped at the lift a routine-sized spike at the
    curve's top rate puts on a window of `TWAR_HOURS`, so a push timed into the
    slot cannot widen it. Zero without a routine or a calm level."""
    if routine is None or calm_cc is None:
        return 0.0
    allowance = max(0.0, r0 + r1 + r2 - quiet_cc) * routine.max_minutes / _TWAR_MINUTES
    return min(max(base_cc - calm_cc, 0.0), allowance)


def reversion_floor(base_cc: float, reference_cc: float, r2: float) -> float:
    """Spike-state floor on the bid: how far the strike sits above the level the
    rate settles at if the spike ends now (see REVERSION FLOOR above).

    `reference_cc` is the quiet level, capped at the kink rate and at the calm
    spot, plus the routine's lift on a strike window (`routine_strike_lift_cc`). The cap at `r2` is the most one pin of
    utilization can move the rate, so the floor never exceeds the move it
    defends against. The anchor is NOT in here: the caller bounds the bid at
    `reference - anchor`, i.e. exactly where a quiet day's bid lands; this is
    the positive part of that bound's gap, which is what the card reports.
    """
    return min(max(base_cc - reference_cc, 0.0), r2)


# How far below the kink rate the strike can sit and still be charged the offer
# floor, scaled down linearly to zero over this band. Below the kink the borrow
# rate moves about slope1/u_kink per point of utilization (~4.5bp on Aave USDC
# and USDT), so 5bp is roughly one point: a strike inside the band is one small
# move from the steep channel, a strike outside it is not.
OFFER_FLOOR_BAND: float = 0.0005


def offer_floor_ramp(base_cc: float, r0: float, r1: float) -> float:
    """How much of the reversion gap the strike's position on the curve earns:
    1 at or above the kink rate, 0 at `OFFER_FLOOR_BAND` below it, linear
    between."""
    return min(max((base_cc - (r0 + r1 - OFFER_FLOOR_BAND)) / OFFER_FLOOR_BAND, 0.0), 1.0)


def offer_floor(base_cc: float, mean_cc: float, r0: float, r1: float,
                r2: float) -> float:
    """Reversion floor on the offer: how far the strike sits below its trailing
    mean, counted only above the kink rate, and only while the strike itself is
    at (or within `OFFER_FLOOR_BAND` of) the kink rate.

    The bid floor's mirror, keyed like it on the quote the buyer strikes at
    rather than on spot, and on the mean rather than the median because the
    scenario it defends is the rate reverting UP to it. Above the kink the rate is
    bounded below and open above, so a quote at the kink under an elevated mean
    has most of a reversion up ahead of it; the floor charges that gap.

    `max(base, kink)` is what makes it a guard rather than a tax: below the kink
    `mean - base` is ordinary drift with no restoring force behind it, and that
    part of the gap is never counted. The ramp is what keeps it a guard once the
    rate has LEFT the kink: a mean still above the kink after an excursion has
    reverted is history, not a pull, and a strike sitting in the flat channel
    below the kink is charged nothing for it. The cap at `r2` matches the bid
    floor's.
    """
    gap = min(max(mean_cc - max(base_cc, r0 + r1), 0.0), r2)
    return gap * offer_floor_ramp(base_cc, r0, r1)


def strike_error_cap(r1: float, r2: float, span_s: float, window_s: float) -> float:
    """The largest strike error a bracket of `span_s` can produce on this curve.

    Interpolating across a bracket `[a, c]` at boundary `b` misstates the
    window's rate by `(b − a)(c − b)/(c − a) · (r̄_ab − r̄_bc) / W`, largest at the
    midpoint with the rate at opposite ends of the curve: `(r1 + r2)·span/(4W)`.
    A correct read never exceeds it; the clamp is against a bad one.
    """
    return (r1 + r2) * span_s / (4.0 * window_s)


def compute_signal_premium(
    base_cc: float,
    mean72h_cc: float,
    spot2h_cc: float,
    r0: float,
    r1: float,
    r2: float,
    tenor_days: int = 1,
    params: SignalParams | None = None,
    base_rate: float | None = None,
    base_compounded: bool | None = None,
    leverage: float | None = None,
    quiet_cc: float | None = None,
    calm_cc: float | None = None,
    calm_spot_cc: float | None = None,
    at_ts: int | float | None = None,
    routine: Routine | None = None,
    strike_error_cc: float | None = None,
    strike_error_cap_cc: float | None = None,
    strike_error_min_cc: float | None = None,
) -> dict:
    """Standalone upper/lower premium (APY) for one tenor of a short-tenor market.

    Same consumer contract as the utilization engine:

        fixed_offer = baseRate + up_premium_apy
        fixed_bid   = baseRate - lo_premium_apy

    The rate inputs are CC per-year. `base_cc` is the TWAR over the base-rate
    oracle's window (the strike); `quiet_cc` (the 72h median) and `calm_cc`
    (the strike's window with the routine's hour cut out) are the two spike-free
    levels the momentum signal is referenced to — the HIGHER of whichever are
    supplied (`data.index_history`). Omitting both references momentum to the
    strike itself — the pre-routine definition, kept for callers with no index
    walk and for the identity that they all agree whenever there is no spike.

    `base_rate` (optional) is this tenor's quote from the market's base-rate
    oracle in its CHARGED basis; supplying it with `base_compounded` composes
    exactly in CC, and omitting it falls back to the standalone approximation —
    so premium posting never depends on base-oracle health, matching the
    utilization engine.

    `leverage` (optional) is DIAGNOSTIC ONLY and never moves a quote. It reports
    whether a side has been priced past the level at which a new position is
    liquidatable on an unchanged rate — see `closes_up` / `closes_lo` below.

    `routine` (optional) is the market's scheduled flow and `at_ts` (optional)
    the unix timestamp of the block the rates were read at. Inside the
    routine's window the momentum term uses the routine substitute spot (see
    ROUTINE WINDOW above), and at every hour the bid floor's reference carries
    the routine's lift on the strike window. Omitting either, or omitting both
    reference levels, disables the window — momentum then fires on every spike
    as it always did, which is the safe direction and the only one a market with no
    routine has.

    `strike_error_cc` (optional) is the base-rate ring's strike minus the true
    trailing TWAR, CC per-year (see STRIKE ERROR above), clamped to
    `±strike_error_cap_cc`, which must accompany it. A post stands until the
    next one, so the caller passes the error's range over that stretch: the
    maximum as `strike_error_cc` (charged to `lo`) and the minimum as
    `strike_error_min_cc` (charged to `up`; defaults to the same value).
    Omitted, the quote is exactly what it was before the term existed.
    """
    p = params if params is not None else DEFAULT_PARAMS

    for name, v in (("base_cc", base_cc), ("mean72h_cc", mean72h_cc),
                    ("spot2h_cc", spot2h_cc),
                    *((("calm_spot_cc", calm_spot_cc),) if calm_spot_cc is not None else ()),
                    *((("quiet_cc", quiet_cc),) if quiet_cc is not None else ()),
                    *((("calm_cc", calm_cc),) if calm_cc is not None else ())):
        if not math.isfinite(v):
            raise ValueError(f"{name} must be finite, got {v!r} — check the rate reads")
    if r1 <= 0.0 or r2 <= 0.0:
        raise ValueError(f"slopes must be positive, got r1={r1}, r2={r2} — check live IRM read")
    if r0 < 0.0:
        raise ValueError(f"r0 must be >= 0, got {r0} — check live IRM read")
    if strike_error_cc is None and strike_error_min_cc is not None:
        raise ValueError("strike_error_min_cc needs strike_error_cc — the range has two ends")
    strike = None
    if strike_error_cc is not None:
        if strike_error_min_cc is None:
            strike_error_min_cc = strike_error_cc
        # Range, clamp and tolerance are the one rule both engines charge by
        # (models.risk_premium.strike_error_charge); it validates the inputs.
        strike = strike_error_charge(strike_error_cc, strike_error_min_cc,
                                     strike_error_cap_cc, p.strike_error_tolerance)

    refs = [v for v in (quiet_cc, calm_cc) if v is not None]
    mom_ref_cc = max(refs) if refs else base_cc
    sig_rev = base_cc - mean72h_cc

    # Routine window: the guards see the spot net of a routine-sized spike.
    routine_active = (routine is not None and at_ts is not None and bool(refs)
                      and calm_spot_cc is not None and in_routine_window(at_ts, routine))
    routine_allowance = (
        routine_allowance_cc(mom_ref_cc, r0, r1, r2, routine) if routine_active else 0.0
    )
    # Shave at most the allowance off the spot's rise above the calm spot — the
    # rate without the routine's slot — never down to the reference: a rate
    # under the spike that sits below (or above) the reference is charged
    # exactly as it is outside the window.
    guard_spot_cc = (
        spot2h_cc - min(routine_allowance, max(0.0, spot2h_cc - calm_spot_cc))
        if routine_active else spot2h_cc
    )
    sig_mom = guard_spot_cc - mom_ref_cc

    # Opposite signs on both terms — this is what makes the pre-clamp sum
    # identically 2*anchor.
    up_cc_signal = p.anchor - p.k_rev * sig_rev + p.k_mom * sig_mom
    lo_cc_signal = p.anchor + p.k_rev * sig_rev - p.k_mom * sig_mom

    # Bid floor: the strike's gap over the level the rate settles at if the
    # spike ends now. Without a quiet level (callers with no index walk) the
    # mean, which already holds the routine's share, stands in whole.
    if quiet_cc is not None:
        routine_lift = routine_strike_lift_cc(base_cc, calm_cc, quiet_cc, r0, r1, r2, routine)
        level = min(quiet_cc, r0 + r1)
        if calm_spot_cc is not None:
            level = min(level, calm_spot_cc)
        reversion_ref = level + routine_lift
    else:
        routine_lift = 0.0
        reversion_ref = mean72h_cc
    reversion_gap = min(base_cc - reversion_ref, r2)          # signed
    ratchet = reversion_floor(base_cc, reversion_ref, r2)     # its positive part
    offer = offer_floor(base_cc, mean72h_cc, r0, r1, r2)

    # Strike error: added on top of the guards, not inside their max — it prices
    # a different gap (strike vs settlement) from the ones the guards measure.
    strike_error = strike_error_min = strike_error_clamped = None
    strike_up = strike_lo = 0.0
    if strike is not None:
        strike_error, strike_error_min = strike["max_cc"], strike["min_cc"]
        strike_error_clamped = strike["clamped"]
        strike_lo, strike_up = strike["lo"], strike["up"]
    up_cc = max(up_cc_signal, offer) + strike_up
    # The bid never rises above the quiet-day bid: bid <= reference - anchor
    # (see REVERSION FLOOR above).
    lo_cc = max(lo_cc_signal, p.anchor + reversion_gap) + strike_lo

    # The floor lands on the POSTED per-side delta, not on the CC value, so it
    # means the same thing as the number the oracle bound checks.
    if base_rate is not None and math.isfinite(base_rate) and base_rate > 0.0:
        up_apy = max(compose_up(base_rate, base_compounded, up_cc, tenor_days), p.floor_min)
        lo_apy = max(compose_lo(lo_cc), p.floor_min)
        composition = "exact-cc"
    else:
        if base_rate is not None:
            logger.warning(
                "compute_signal_premium(tenor=%dd): base_rate=%r unusable — falling "
                "back to the standalone APY approximation", tenor_days, base_rate,
            )
        up_apy = max(math.expm1(up_cc), p.floor_min)
        lo_apy = max(math.expm1(lo_cc), p.floor_min)
        composition = "apy-approx"

    # Has a side been priced out of existence? Buyer collateral is
    # `(base + fees)*T/M` of notional and the premium accrues over the same T, so
    # a premium consumes `M*fees/(base + fees)` of collateral per term — reaching
    # all of it at `fees = base/(M-1)`, where a new position is liquidatable
    # without the rate moving at all.
    #
    # Sometimes that is the correct quote: when reversion has become close to a
    # sure thing, charging less would knowingly hand LPs' money to whoever takes
    # the other side. But it is indistinguishable from an ordinary large number
    # in a Slack card, and "why does nothing fill" is not a question anyone
    # should have to ask twice. So it is reported, never acted on.
    #
    # `base_cc` is the level because it is the rate the swap is struck at.
    # This market zeroes the utilization fee and the protocol fee, so the premium
    # is the whole fee load; a market carrying other fees closes sooner than this.
    close_threshold = (
        base_cc / (leverage - 1.0)
        if leverage is not None and leverage > 1.0 and base_cc > 0.0
        else None
    )

    return {
        "up_premium_apy": up_apy,
        "lo_premium_apy": lo_apy,
        "tenor_days": tenor_days,
        "composition": composition,
        "oracle_base_rate": base_rate if composition == "exact-cc" else None,
        # Signal provenance — what moved the quote off the anchor, and by how much.
        "sig_rev": sig_rev,
        "sig_mom": sig_mom,
        "base_cc": base_cc,
        "mean72h_cc": mean72h_cc,
        "spot2h_cc": spot2h_cc,
        # What the momentum signal was differenced against: the higher of the
        # reference levels supplied, else the strike (both None on that path).
        "quiet_cc": quiet_cc,
        "calm_cc": calm_cc,
        "calm_spot_cc": calm_spot_cc,
        "mom_ref_cc": mom_ref_cc,
        # Routine window: whether it was active for this read, the spike lift it
        # allowed, and the spot the guards actually saw (== spot2h_cc when off).
        "routine_active": routine_active,
        "routine_allowance_cc": routine_allowance,
        "guard_spot_cc": guard_spot_cc,
        "anchor": p.anchor,
        "k_rev": p.k_rev,
        "k_mom": p.k_mom,
        "floor_min": p.floor_min,
        # Pre-guard, pre-floor CC values: the rotation identity is stated on
        # these, and instrumentation for how often each guard actually binds.
        "up_cc_signal": up_cc_signal,
        "lo_cc_signal": lo_cc_signal,
        "up_cc": up_cc,
        "lo_cc": lo_cc,
        # The bid floor keeps its historical key names (`ratchet_*`) so the
        # Slack card and the run archive read the same field across the change.
        "ratchet_cc": ratchet,
        "reversion_ref_cc": reversion_ref,
        "routine_strike_lift_cc": routine_lift,
        "offer_floor_cc": offer,
        # Strike error as clamped (None when not supplied), and what each side paid.
        "strike_error_cc": strike_error,
        "strike_error_min_cc": strike_error_min,
        "strike_error_clamped": strike_error_clamped,
        "strike_error_tolerance": p.strike_error_tolerance,
        "strike_error_charged_up_cc": strike_up,
        "strike_error_charged_lo_cc": strike_lo,
        # `guard > 0` is load-bearing, not redundant: below the kink both floors
        # are zero, and `max(signal, 0)` still clips a signal that has gone
        # slightly negative — which is arithmetic, not a guard firing. Without
        # it the flags read BOUND in ordinary calm states.
        "ratchet_bound": ratchet > 0.0 and p.anchor + ratchet > lo_cc_signal,
        "offer_floor_bound": offer > 0.0 and offer > up_cc_signal,
        "up_floored": up_apy <= p.floor_min,
        "lo_floored": lo_apy <= p.floor_min,
        # Diagnostic only — None when no leverage was supplied.
        "close_threshold": close_threshold,
        "closes_up": None if close_threshold is None else up_apy >= close_threshold,
        "closes_lo": None if close_threshold is None else lo_apy >= close_threshold,
    }


def worst_one_tick_move(params: SignalParams, r0: float, r1: float, r2: float,
                        tenor_days: int = 1,
                        strike_error_cap_cc: float | None = None) -> float:
    """The largest posted premium either side can reach above the floor (APY),
    i.e. the most one post can move a quote off calm state.

    Every input is a rate on the IRM curve, so each lies in `[r0, r0 + r1 + r2]`.
    Both sides are maxima of terms monotone in each input (the kappa terms are
    linear, both guards monotone), so the extreme sits at a corner of that box —
    the two reference levels included, since they are inputs on the same curve.
    The one exception is the offer floor's ramp in `base`: the floor is zero at
    the bottom of the curve and largest at the kink rate, so the kink rate is
    taken as a third `base` corner.

    The deployed oracle's `maxRateChangeWad` must clear this, or a guard lands
    over several posts, each gated by `minUpdateIntervalSec`, during exactly the
    hours it exists to close. The calibrator excludes parameter sets that breach
    it and `test_contract_compat` checks the shipped set against the deployment.

    `strike_error_cap_cc` adds the strike-error term at `±cap` as one more corner.
    It depends on the deployed ring's spacing, not on kappa, so the calibrator
    leaves it out and `test_contract_compat` supplies it from the deployment.
    """
    lo_r, hi_r = r0, r0 + r1 + r2
    errors = ((None,) if strike_error_cap_cc is None
              else (-strike_error_cap_cc, strike_error_cap_cc))
    worst = 0.0
    for base in (lo_r, r0 + r1, hi_r):
        for mean in (lo_r, hi_r):
            for spot in (lo_r, hi_r):
                for quiet in (lo_r, hi_r):
                    for calm in (lo_r, hi_r):
                        for err in errors:
                            q = compute_signal_premium(
                                base, mean, spot, r0, r1, r2,
                                tenor_days=tenor_days, params=params,
                                quiet_cc=quiet, calm_cc=calm,
                                strike_error_cc=err, strike_error_cap_cc=strike_error_cap_cc)
                            worst = max(worst, q["up_premium_apy"], q["lo_premium_apy"])
    return worst - params.floor_min


# ── runtime parameter overrides ───────────────────────────────────────

# How far below the committed floor a runtime FLOOR_MIN override may go. The floor
# is model-risk margin, so tuning it down is legitimate; removing it is not — with
# the 1-day oracle's minRateBoundWad at 0, an override of ~0 would be the "posts
# wrong-low" case the contract bound used to catch, and nothing else would.
MIN_FLOOR_FRACTION = 0.5


def params_with_overrides(overrides: dict | None, base: SignalParams) -> SignalParams:
    """`base` with an entry's `signal` block applied on top.

    An oracle entry may carry `"signal": {"anchor", "k_rev", "k_mom", "floor_min",
    "strike_error_tolerance"}` (any subset). Entries live in a checked-in, reviewed schedule
    file, so a bad value is a config error and RAISES — it must not be silently
    replaced by a default that then runs forever with nothing but a log line to
    say so.

    This validation is a sanity gate on the parameters, NOT the thing that keeps
    a quote above the floor — `compute_signal_premium` clamps every posted side
    at `floor_min` unconditionally, whatever the parameters say. What it prevents
    is the quieter failures: a negative kappa inverting the defence so the engine
    pays snipers to trade, an anchor below the floor collapsing calm-state
    pricing onto the floor and silently deleting the model, or a floor tuned so
    low (below `MIN_FLOOR_FRACTION` of the committed one) that it is no longer a
    floor at all.
    """
    if not overrides:
        return base
    if not isinstance(overrides, dict):
        raise ValueError(f"signal overrides must be an object, got {type(overrides).__name__}")
    # (attribute, lower bound, whether the bound is exclusive)
    spec = {
        "anchor": (0.0, True),
        "k_rev": (0.0, False),
        "k_mom": (0.0, False),
        "floor_min": (0.0, True),
        "strike_error_tolerance": (0.0, False),
    }
    unknown = sorted(set(overrides) - set(spec))
    if unknown:
        raise ValueError(
            f"signal overrides: unknown field(s) {unknown} (allowed: {sorted(spec)})"
        )
    out = {attr: getattr(base, attr) for attr in spec}
    for attr, raw in overrides.items():
        low, exclusive = spec[attr]
        try:
            val = float(raw)
        except (TypeError, ValueError):
            val = math.nan
        bad = (not math.isfinite(val)) or (val <= low if exclusive else val < low)
        if bad:
            raise ValueError(
                f"signal.{attr}={raw!r} must be a finite number {'>' if exclusive else '>='} {low:g}"
            )
        out[attr] = val

    if out["floor_min"] < MIN_FLOOR_FRACTION * base.floor_min:
        raise ValueError(
            f"signal.floor_min={out['floor_min']:g} is below {MIN_FLOOR_FRACTION:g} of the "
            f"committed floor {base.floor_min:g} — that removes the floor rather than tuning it"
        )
    if out["anchor"] < out["floor_min"]:
        raise ValueError(
            f"signal.anchor={out['anchor']:g} is below floor_min={out['floor_min']:g} — both "
            "sides would quote the floor in calm state and the signal model would have no effect"
        )
    return SignalParams(**out)
