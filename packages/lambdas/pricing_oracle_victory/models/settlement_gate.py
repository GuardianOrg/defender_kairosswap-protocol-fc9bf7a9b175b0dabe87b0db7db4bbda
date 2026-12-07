"""Settlement-manipulation surcharge — the size gate.

WHY THIS IS NOT PART OF THE CALIBRATED PREMIUM
----------------------------------------------
The premium in `risk_premium.py` / the Morpho adapter is fitted to one job: pay LPs
for forward rate risk. Two other jobs need different instruments, and folding them
into the fitted premium corrupts the thing it is measured against:

  * INCEPTION manipulation — denied by quote GEOMETRY (the anchors). Raising the
    premium does nothing there: it shifts the honest and the manipulated quote
    equally, so the attacker's edge is unchanged.
  * SETTLEMENT manipulation — denied by SIZE, and only by size. An attacker who
    enters at the honest quote and then holds the underlying at a chosen level for
    the whole term moves the rate the swap settles on. Nothing about the entry
    price stops that; the only question is whether the position is large enough to
    pay for the manipulation.

This module is the second one. It is a strictly additive term:

    offer = baseRate + premium(calibrated) + surcharge_up
    bid   = baseRate − premium(calibrated) − surcharge_lo

so it can be switched off, or run in warn mode, without touching pricing.

THE FORMULA
-----------
An attacker's swap notional is capped by the LP pool that backs it — the pool is
the counterparty, and per SwapFormulas.calculateLPCollateral,

    LP collateral = notional · baseRate · T / (YEAR · leverageMultiplier)

so  N ≤ C_pool · mult · YEAR / (baseRate · T).  Their profit is

    profit = N · (edge − P) · T/YEAR − cost

where `edge` is the uncovered rate move (what the calibrated premium does NOT
already absorb) and `cost` is the carry to hold the underlying level for the term.
Setting profit ≤ 0 at the largest N the pool permits, the term cancels and

    P ≥ edge − baseRate · cost / (mult · C_pool)                        (*)

which is `surcharge()` below. Three properties make (*) the right shape:

  * ZERO while the market is small. The fixed cost of an attack is the only thing
    protecting a young market, and (*) charges nothing while that is sufficient.
  * CONTINUOUS. No threshold to step over, so no jump for anyone to trade against
    by moving C_pool across a boundary by a dollar.
  * SATURATES at `edge`. It cannot charge more than the move it is defending
    against, and at that point the attack yields nothing at ANY size — the market
    has priced itself shut, which is the intended terminal state, not a failure.
    The trader/LP feedback loop then shrinks the pool back under the threshold.

WHY A FULL-TERM HOLD IS THE WORST CASE, NOT AN ASSUMPTION
---------------------------------------------------------
`cost_to_hold` is always called with `days` = the whole tenor. That reads like an
assumption an attacker could beat by holding the level for less, and it is worth
showing they cannot, because it removes a dimension from the threat model rather
than hiding one.

Hold the level for H of the T days. The settlement average moves by H/T of the
full deviation, and the carry is paid for H days, so at notional N

    profit(N,H) = N·[H·(r(u) − r₀) − T·(offer − r₀)]/YEAR − capital·carry·H/YEAR

Two terms scale with H and ONE DOES NOT: the attacker holds the swap for its whole
term whatever they do, so they pay the quoted premium `P = offer − r₀` over all T
days while collecting the manipulation only over H. Break-even notional is

    N*(H) = capital·carry·H / (H·Δ − T·P)          Δ = r(u) − r₀,  P = offer − r₀

    dN*/dH = −capital·carry·T·P / (H·Δ − T·P)²  <  0   for any P > 0

so N* falls monotonically in H: the attacker's best hold is the longest one, and
H = T is their OPTIMUM, not our simplification. Below H = T·P/Δ the denominator
turns negative and no notional pays at all — short manipulations are impossible,
not merely inefficient.

At P = 0 the H's cancel exactly and hold length stops mattering. So the premium is
the only thing that makes duration matter at all, and it does so in our favour.

LIMIT — this needs the carry to be FLAT over the hold, true on a fixed curve (Aave)
and FALSE on Morpho, whose anchor ratchets underneath a held level. MEASURED
2026-08-15 (review/GATE.md §4a): on Morpho the proof inverts. Releasing returns err
to its honest value, at which the anchor does not spring back — so a short push buys
a PERMANENT elevation and the attacker pays for the days they hold while collecting
for the whole term. The gate's fixed H = T then under-charges by 2.9x at 90d, 3.9x
at 180d and 16.4x at 365d (1d and 30d are unaffected). FIXED the same day (§4b):
`worst_settlement_edge` scans (u, H) with the path supplied by the RateModel, and on
a fixed curve it lands on H = T unaided — so this proof is now a TEST, not a premise.

C_pool MUST BE A RATCHET, NOT A SPOT READ
-----------------------------------------
Making the quote depend on Kairos's own pool creates a fresh surface: withdraw LP,
get a cheaper quote, redeposit. Callers must therefore pass
`max(seasoned_EMA, spot)` — instantaneous response upward, slow decay downward —
using the EMA SwapCore already maintains (`core.utilAcc` +
`SwapFormulas.projectUtilAvg`). `pool_collateral_ratchet()` states that contract so
it cannot be got wrong at the call site.

NO CIRCULARITY: `edge` is measured against the PRE-surcharge quote. The surcharge
is composed on afterwards and never feeds back into its own input.

EACH SIDE WORKS IN ITS OWN RATE BASIS, AND THEY ARE NOT THE SAME
----------------------------------------------------------------
A market pair quotes off TWO oracles. `Utils.probeOraclesForMarketCreation` fixes
which is which: the `Cumulative` BUY_FIXED slot serves a COMPOUNDED (bumped) quote,
`(e^(r·t) − 1)/t`, and every other slot serves the RAW rate. So

    fixed side    offer, its baseRate, and the realized rate    CHARGED basis
    floating side bid,   its baseRate, and the realized rate    CC basis

and `edge` is a difference *within* one side, never across. Mixing them is the one
error this module has already made three times over — it is invisible at today's
rates (the gap is ~2bp at 90d on a 4% base) and reaches 321bp at a 50% base, which
is exactly the regime the gate exists for.

The parameter names carry the basis (`offer_charged`, `bid_cc`, `base_charged`,
`base_cc`) so a call site cannot pass one for the other without it reading wrong.
`avg_settle` is CC on BOTH protocols; `cc_to_rate` is the bump, applied ONLY on the
fixed side. The carry rates (`avg_borrow`/`avg_supply`) are CHARGED basis, converted
at the source by each adapter, because `X·(rate(u*) − rate(u₀))·years` is then exactly
the compound-interest difference — see `cost_to_hold`.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable

YEAR_DAYS = 365.0

# Utilization levels the attacker may choose from: 2% .. 100%, endpoint included
# because "pin it full" is a real choice. A single pass over this grid is NOT enough
# on an adaptive IRM — when the anchor ratchets, the optimum sits a few tenths of a
# point above the live utilization (a small push, held, beats a large one), so the
# shoulder is narrower than this step and a coarse-only scan reads 5–15% high on the
# break-even. `worst_settlement_edge` therefore refines around the winner, which also
# makes the result independent of this resolution.
_LEVELS: tuple[float, ...] = tuple(0.02 + 0.98 * i / 244 for i in range(245))
_REFINE_STEPS = 40           # sub-divisions of one coarse step, either side

# Hold durations, as a fraction of the term. On a fixed curve the optimum is always
# 1.0 (§4's proof) and the rest of the grid costs a little compute to CONFIRM that.
# On an adaptive IRM it is not: the anchor keeps paying after the attacker stops, so
# the optimum sits between 0.1 and 0.8 depending on tenor, and short holds are where
# the money is at long tenors. Refined around the winner, so the resolution here sets
# the starting bracket, not the answer.
_HOLDS: tuple[float, ...] = tuple(i / 40 for i in range(1, 41))


def surcharge(
    edge: float,
    cost: float,
    pool_collateral: float,
    base_rate: float,
    leverage_multiplier: float = 1.0,
) -> float:
    """The additive settlement charge, equation (*). Annualized, same basis as `edge`.

    `edge`      uncovered rate move an attacker can engineer, net of the calibrated
                premium already charged on this side (≤ 0 ⇒ nothing to defend).
    `cost`      carry to hold the underlying at the level that produces `edge`, in
                swap-token units, for the term.
    `pool_collateral`  C_pool for THIS side, ratcheted — see pool_collateral_ratchet.
    `base_rate` the tenor's baseRate, signed, as the contract receives it — this
                applies `effective_rate` itself so no call site has to remember to.

    Degenerate inputs fail CLOSED (return `edge`, the maximum defensible charge)
    rather than open: a missing or unreadable pool size must not be read as "small
    pool, charge nothing". Returns 0.0 when there is no edge to defend.
    """
    if not (edge > 0.0):
        return 0.0
    if not _is_finite(base_rate) or not _finite_positive(leverage_multiplier):
        return edge
    if not _finite_positive(pool_collateral) or not (cost > 0.0):
        return edge
    protection = effective_rate(base_rate) * cost / (leverage_multiplier * pool_collateral)
    return max(0.0, edge - protection)


def breakeven_pool_collateral(
    edge: float,
    cost: float,
    base_rate: float,
    leverage_multiplier: float = 1.0,
) -> float:
    """The C_pool at which `surcharge` first turns positive — i.e. the LP depth at
    which a settlement attack starts to pay. The single most useful number for a
    launch decision, and the same quantity as `base·cost/(mult·edge)`.

    inf when there is no edge to defend (no depth is ever unsafe). 0.0 when there
    IS an edge and it costs nothing to engineer — carry is a spread, so it really
    does reach zero, and then NO depth is safe. Those two are opposite answers and
    must not collapse into the same one: reading a free attack as "never unsafe" is
    the worst error this function can make, and it is the reading a launch decision
    would act on. `surcharge` already treats zero cost as a full-edge charge; this
    agrees with it.
    """
    if not (edge > 0.0):
        return float("inf")
    if not _is_finite(base_rate) or not _finite_positive(leverage_multiplier):
        return 0.0
    if not (cost > 0.0):
        return 0.0
    return effective_rate(base_rate) * cost / (leverage_multiplier * edge)


def pool_collateral_ratchet(seasoned_ema: float | None, spot: float | None) -> float:
    """C_pool for the gate: `max(seasoned, spot)`, with unreadable inputs treated as
    the other side's value and both-unreadable as 0.0 (which `surcharge` then turns
    into a full-edge charge).

    The max, not the min: a deposit must raise the charge at once. Note this is the
    OPPOSITE direction to Views._seasonedUtilizationFee, which takes the min because
    for a utilization fee it is LOW collateral that is the conservative read.

    The downward half is inert and is NOT a defence — see review/GATE.md §11 (K-1).
    `SwapCore.withdrawCollateral` hard-ratchets the on-chain accumulator down to the
    post-withdrawal pool, so `seasoned <= spot` on every path but a settlement loss and
    this reduces to `spot`. That costs nothing, because withdrawing to cheapen your own
    entry is profit-neutral anyway: the surcharge is break-even at EVERY pool size, so
    capital the attacker supplies to move C_pool is self-dealt and cancels exactly.
    """
    vals = [v for v in (seasoned_ema, spot) if _finite_positive(v)]
    return max(vals) if vals else 0.0


def _is_finite(v) -> bool:
    return v is not None and v == v and v not in (float("inf"), float("-inf"))


def _finite_positive(v) -> bool:
    return _is_finite(v) and v > 0.0


#: `SwapFormulas.MIN_RATE = 1e14` WAD — 0.01%.
MIN_RATE = 1e-4


def effective_rate(base_rate: float) -> float:
    """`SwapFormulas.effectiveRate`: `max(|rate|, MIN_RATE)`.

    The contract routes EVERY collateral↔notional conversion through this, including
    `calculateLPCollateral`, so the gate must too or the notional it sizes a threat
    off is not the notional the contract will let anyone open.

    Two jobs, both about the same division. Required LP collateral is proportional to
    the base rate, so max notional is proportional to `1/base`: `abs()` stops a
    negative rate from demanding negative (i.e. free) collateral, and the floor stops
    a near-zero rate from demanding near-zero collateral — which would be unbounded
    leverage. The floor caps it at 10,000× per year of term instead.

    A near-zero base is not exotic on the supply side: supply rate is
    `borrow × u × (1 − reserve_factor)`, so a quiet market walks it toward zero with
    no attacker involved.

    Before this the gate had no equivalent and treated any non-positive base as
    unreadable input, charging the full edge — maximum protection against a threat
    the contract had already bounded. NaN and infinity still fail closed: those are
    unreadable, and a negative rate is not.
    """
    return max(abs(base_rate), MIN_RATE)


# ─────────────────────────────────────────────────────────────────────
# The threat model: what `edge` and `cost` actually are, from live state
# ─────────────────────────────────────────────────────────────────────

def cost_to_hold(
    total_supply: float,
    total_borrow: float,
    available_liquidity: float,
    u_target: float,
    days: float,
    avg_borrow_rate: Callable[[float, float], float],
    avg_supply_rate: Callable[[float, float], float],
    cost_multiplier: float = 1.0,
) -> dict | None:
    """Cost of holding the pool at `u_target` for `days` — the HOLD, which may be
    shorter than the term (see `worst_settlement_edge`). None if unreachable.

    PRICE IMPACT, NOT AN OPPORTUNITY-COST SPREAD. The cost of manipulating is the
    yield the attacker's own size destroys, measured against transacting the same
    size without moving the rate. It needs no view on what their capital would
    otherwise earn — which is the point, because that view (`outside_yield`) was
    unobservable and swung the whole answer between "$300k break-even" and "free at
    any depth".

    ONLY TWO LEVERS CAN MOVE THE RATE, and it is the build phase that says so:

        to WITHDRAW X you must first have SUPPLIED X, which LOWERED u
        to REPAY    X you must first have BORROWED X, which RAISED  u

    Each exit lever can only undo the move its own build phase created — withdrawing
    your own deposit returns the pool to exactly where you found it — so neither can
    carry `u` past `u₀` on capital the attacker brought. What remains:

        spike, borrow   u = (B+X)/S   X = S(u − u₀)   pays r_borrow(u) vs r_borrow(u₀)
        crash, supply   u = B/(S+X)   X = B/u − S     earns r_supply(u) vs r_supply(u₀)

    Both keep their capital IN the pool, so the manipulated rate is the rate that
    capital actually pays or earns, and the cost is self-inflicted and internal.
    That is exactly why these two are parameter-free and the exit levers were not.

    KNOWN GAP — FORCED VAULT EXITS (Morpho). The "withdraw needs a supply" premise
    fails for supply held in Morpho Vault V2 adapters: VaultV2.forceDeallocate is
    permissionless and costs only the vault's forceDeallocatePenalty (zero on some
    vaults), and the Public Allocator moves supply for no fee. A caller can pull
    supply it never brought and pin u at 100% for gas alone, a third lever this
    function does not price. Accepted while BUY_FIXED pools stay small; sizing the
    depth alert from the forceable supply before listing is the control (see
    marketCreationRiskParams/morpho_borrow_launch_markets.md §4.3).

    ASSUMPTION, and it is the load-bearing one: this prices an adversary who BUILDS a
    position for the attack. One who was already positioned and simply leaves is
    behaviourally an ordinary supplier withdrawing, which the calibrated premium is
    fitted on — and `edge` is measured net of that premium, so they are already
    priced. Against an already-positioned adversary no depth is safe and a size gate
    cannot help; see `review/GATE.md` §10.

    COST IS STRICTLY POSITIVE for any actual move, because both rate curves are
    strictly increasing in `u`. The free-attack degeneracy is gone — not clamped away,
    absent. The zero-cost branches downstream stay as defensive handling of unreadable
    inputs, not as a reachable state.

    BASIS. The rate callables take `(u, hold_years)` and must be CHARGED basis, in
    which `X·(rate(u*) − rate(u₀))·years` is EXACTLY the compound-interest difference:
    charged = (e^(r·t) − 1)/t, so multiplying by t recovers e^(r·t) − 1. This is an
    identity, not an approximation — and `t` is the HOLD, so the conversion must use
    the hold length, not the tenor. They return the rate AVERAGED OVER THE HOLD — on a
    fixed curve (Aave) that is the rate at that level, hold-independent; on an adaptive
    one (Morpho) the anchor ratchets underneath a held level, so it is
    `persistence_avg_cc` over the hold, converted into charged basis.

    The borrow lever is capped by available liquidity (you cannot borrow what is not
    there); the supply lever is capped only by the attacker's own capital, which is
    why crash thresholds come out structurally different — and why `capital` is
    returned alongside `cost`: reaching a deep crash needs billions, and that, not the
    carry, is what actually defends that side.

    Looping (borrow and re-supply into the same pool) is deliberately absent: it moves
    u at (1−u)/S per dollar against 1/S for a plain borrow, so near the kink it needs
    1/(1−u) — ten to twenty times — the capital, and the cheaper per-dollar carry never
    makes that back.

    `cost_multiplier` is the reaction bracket. 1.0 is the STATIC case: nobody else
    responds. That is a LOWER BOUND on the true cost — the rate move is exactly what
    other borrowers and suppliers react to, and resisting them costs more the further
    it goes. Deliberately not estimated: the underlying is not mean-reverting to a
    fixed level, so any elasticity fitted to history would be measuring drift, and
    would not hold across a different IRM, market regime or TVL.
    """
    if not _finite_positive(total_supply) or total_borrow < 0.0:
        return None
    if not (0.0 < u_target <= 1.0) or days <= 0.0:
        return None
    u_now = total_borrow / total_supply
    years = days / YEAR_DAYS

    if u_target > u_now:
        x = total_supply * (u_target - u_now)
        if not (0.0 < x <= available_liquidity):
            return None
        cost = x * (avg_borrow_rate(u_target, years) - avg_borrow_rate(u_now, years)) * years
        lever = "borrow"
    elif u_target < u_now:
        x = total_borrow / u_target - total_supply
        if x <= 0.0:
            return None
        cost = x * (avg_supply_rate(u_now, years) - avg_supply_rate(u_target, years)) * years
        lever = "supply"
    else:
        return None

    return {"cost": max(0.0, cost) * cost_multiplier, "capital": x, "lever": lever}



def worst_settlement_edge(
    total_supply: float,
    total_borrow: float,
    available_liquidity: float,
    tenor_days: int,
    offer_charged: float,
    bid_cc: float,
    avg_settle_rate: Callable[[float, float, float], float],
    avg_borrow_rate: Callable[[float, float], float],
    avg_supply_rate: Callable[[float, float], float],
    cc_to_rate: Callable[[float], float],
    cost_multiplier: float = 1.0,
) -> dict:
    """Worst (edge, cost) an attacker can engineer at settlement, per direction.

    They enter at the honest quote and then hold the pool at a level of their
    choosing, for a duration of their choosing, so the rate the swap settles on is
    theirs to pick:

        spike -> BUY_FIXED    receives floating  edge = bump(settle(u)) − offer_charged
        crash -> BUY_FLOATING pays floating      edge = bid_cc − settle(u)

    EACH DIRECTION IS DIFFERENCED WITHIN ONE BASIS (see the module docstring).
    `avg_settle_rate` returns CC; the fixed side's quote is the compounded one, so
    `cc_to_rate` is applied THERE and only there. Applying it on both sides compares
    a bumped realized rate against a raw bid; applying it on neither compares a raw
    realized rate against a bumped offer. Both were live, in opposite directions.

    `offer_charged`/`bid_cc` are the PRE-surcharge quote for this tenor, so the edge
    is only what the calibrated premium does not already absorb — and the surcharge
    composed from it never feeds back into its own input.

    Returns the (level, hold) MINIMISING break-even notional, not the one maximising
    edge: the attacker optimises profit per dollar, and the two differ because cost
    rises faster than payoff past the shoulder.

    THE HOLD IS SCANNED, NOT ASSUMED. It used to be pinned at the whole term on the
    strength of §4's proof that a full-term hold is the attacker's optimum. That proof
    needs the carry FLAT over the hold — true on Aave, FALSE on Morpho, where the
    anchor ratchets and does not spring back on release, so a short push buys a
    permanent elevation and the attacker pays for the days they hold while collecting
    for the whole term. Pinning H = T under-charged Morpho by 2.9x at 90d and 16.4x at
    365d (review/GATE.md §4a).

    So `avg_settle_rate(u, hold_years, u_honest)` returns the TERM average given a hold
    of `hold_years` followed by release to `u_honest`, and the carry rates are averaged
    over the HOLD alone. On Aave the scan must land on H = T by itself — §4's proof
    becomes a test rather than a premise.

    `{"spike": {...} | None, "crash": {...} | None}`; None where no level pays.
    """
    term_years = tenor_days / YEAR_DAYS
    u_honest = (total_borrow / total_supply
                if _finite_positive(total_supply) and total_borrow >= 0.0 else None)

    def scan(levels, holds, into):
        for u in levels:
            if not 0.0 < u <= 1.0:
                continue
            for hf in holds:
                if not 0.0 < hf <= 1.0:
                    continue
                hold_years = term_years * hf
                c = cost_to_hold(total_supply, total_borrow, available_liquidity, u,
                                 tenor_days * hf, avg_borrow_rate, avg_supply_rate,
                                 cost_multiplier)
                if c is None:
                    continue
                settle_cc = avg_settle_rate(u, hold_years, u_honest)
                for key, edge in (("spike", cc_to_rate(settle_cc) - offer_charged),
                                  ("crash", bid_cc - settle_cc)):
                    if edge <= 0.0:
                        continue
                    # A FREE level is the worst case, not a missing one. Carry is a
                    # spread, so it really can reach zero — an attacker whose outside
                    # yield matches the depressed supply rate crashes the pool for
                    # nothing. Skipping those would report "no threat" at exactly the
                    # point where no depth is safe; break-even notional is 0 and
                    # `surcharge` turns that into a full-edge charge.
                    n_star = (c["cost"] / (edge * term_years)
                              if c["cost"] > 0.0 else 0.0)
                    cur = into[key]
                    if cur is None or n_star < cur["breakeven_notional"]:
                        into[key] = {"edge": edge, "cost": c["cost"], "u": u,
                                     "hold_fraction": hf,
                                     "capital": c["capital"], "lever": c["lever"],
                                     "breakeven_notional": n_star}
        return into

    out = scan(_LEVELS, _HOLDS, {"spike": None, "crash": None})
    # Refine around each winner in BOTH dimensions: the optimum can sit well inside
    # one coarse step, and on an adaptive IRM the hold shoulder is the narrower of
    # the two.
    u_step = _LEVELS[1] - _LEVELS[0]
    h_step = _HOLDS[1] - _HOLDS[0] if len(_HOLDS) > 1 else 0.0
    for key in ("spike", "crash"):
        if out[key] is None:
            continue
        u0, h0 = out[key]["u"], out[key]["hold_fraction"]
        fine_u = [u0 + u_step * (i / _REFINE_STEPS - 1.0)
                  for i in range(2 * _REFINE_STEPS + 1)]
        fine_h = [h0 + h_step * (i / _REFINE_STEPS - 1.0)
                  for i in range(2 * _REFINE_STEPS + 1)] or [h0]
        scan(fine_u, [h0], out)
        scan([out[key]["u"]], fine_h, out)
    return out


# ─────────────────────────────────────────────────────────────────────
# Composition: one tenor's threat + one tenor's two pools → two charges
# ─────────────────────────────────────────────────────────────────────

@dataclass(frozen=True)
class Underlying:
    """The manipulable pool, in whole tokens, plus the one policy dial.

    `outside_yield` used to live here and is GONE: `cost_to_hold` prices manipulation
    by the yield the attacker's own size destroys, which needs no view on what their
    capital would otherwise earn. It was the input that swung the answer between
    "$300k break-even" and "free at any depth", so its removal is the point rather
    than a tidy-up. `cost_multiplier` is the reaction bracket (1.0 = the static lower
    bound).
    """

    total_supply: float
    total_borrow: float
    available_liquidity: float
    cost_multiplier: float = 1.0


@dataclass(frozen=True)
class RateModel:
    """How this protocol turns a held utilization into the rate over the hold.

    Aave: a fixed curve, so the tenor-average IS the rate at that level and
    `cc_to_rate` is the identity. Morpho: the anchor ratchets underneath a held
    level, so these are `persistence_avg_cc`. Splitting settle from borrow lets the
    supply-rate market defend the rate it actually settles on while still costing
    the attack through the borrow side.

    TWO DIFFERENT BASES, deliberately. `avg_settle` returns CC, because the gate
    bumps it into the fixed side's basis itself and leaves the floating side alone.
    `avg_borrow`/`avg_supply` are the CARRY and must already be CHARGED basis, so that
    `X·(rate(u*) − rate(u₀))·years` is exactly the compound-interest difference —
    convert them at the source, over the HOLD length rather than the tenor.

    TWO DIFFERENT WINDOWS, also deliberately, and this is the part that is easy to get
    backwards. The attacker holds `u` for `hold_years` and then releases to `u_honest`:

        avg_settle(u, hold_years, u_honest)   averaged over the WHOLE TERM
        avg_borrow(u, hold_years)             averaged over the HOLD only
        avg_supply(u, hold_years)             averaged over the HOLD only

    because the swap settles on the whole term whatever the attacker does, while carry
    is paid only while they hold. On a fixed curve the settle average is the plain
    `H/T` dilution and the carry rates ignore `hold_years` entirely. On an adaptive one
    the anchor keeps drifting after release, so neither simplification holds.
    """

    avg_settle: Callable[[float, float, float], float]
    avg_borrow: Callable[[float, float], float]
    avg_supply: Callable[[float, float], float]
    cc_to_rate: Callable[[float], float] = lambda x: x


@dataclass(frozen=True)
class SidePool:
    """One Kairos market's ratcheted collateral and its leverage multiplier.

    `collateral` is already `pool_collateral_ratchet(seasoned, spot)`; 0.0 means
    unreadable, which `surcharge` turns into a full-edge charge. Construct it that
    way deliberately — an absent pool must never read as a small one.
    """

    collateral: float
    leverage_multiplier: float = 1.0


def surcharge_for_tenor(
    *,
    tenor_days: int,
    offer_charged: float,
    bid_cc: float,
    base_charged: float,
    base_cc: float,
    fixed: SidePool | None,
    floating: SidePool | None,
    underlying: Underlying,
    rates: RateModel,
) -> dict:
    """The two additive charges for one tenor: `{"up", "lo", "spike", "crash"}`.

    Each direction is defended by the pool that would back it — a spike attacker
    buys FIXED and is capped by the BUY_FIXED pool, a crash attacker buys FLOATING
    and is capped by the BUY_FLOATING pool. Sizing one side's charge off the
    other's depth would be wrong in both directions at once, so the two are kept
    separate all the way through.

    TWO BASE RATES, one per side, for the same reason the quotes are two. The
    contract sizes each market's LP collateral off ITS OWN oracle
    (`calculateLPCollateral`, notional = C·mult·YEAR/(base·T)), and the pair's two
    oracles serve different bases. Passing one base for both understates the
    notional the floating pool can back, and so understates that side's threat.

    `offer_charged`/`bid_cc` are the PRE-surcharge quote, so `edge` is only what the
    calibrated premium leaves uncovered and the result never feeds its own input.
    A missing pool (None) charges the full edge.
    """
    worst = worst_settlement_edge(
        total_supply=underlying.total_supply,
        total_borrow=underlying.total_borrow,
        available_liquidity=underlying.available_liquidity,
        tenor_days=tenor_days,
        offer_charged=offer_charged,
        bid_cc=bid_cc,
        avg_settle_rate=rates.avg_settle,
        avg_borrow_rate=rates.avg_borrow,
        avg_supply_rate=rates.avg_supply,
        cc_to_rate=rates.cc_to_rate,
        cost_multiplier=underlying.cost_multiplier,
    )
    return {
        "up": _side_charge(worst["spike"], fixed, base_charged),
        "lo": _side_charge(worst["crash"], floating, base_cc),
        "spike": worst["spike"],
        "crash": worst["crash"],
    }


def _side_charge(worst: dict | None, pool: SidePool | None, base_rate: float) -> float:
    if worst is None:
        return 0.0
    p = pool if pool is not None else SidePool(collateral=0.0)
    return surcharge(worst["edge"], worst["cost"], p.collateral, base_rate,
                     p.leverage_multiplier)


def duration_weighted_collateral(pools) -> float:
    """D = Σ Cⱼ·multⱼ / Tⱼ over every Kairos market ONE manipulation pays off in.

    This is the number that replaces "this pool's collateral", and it is total
    ATTACKER NOTIONAL in disguise. Two facts force it:

      * A manipulation of H days pays `N · Δr · H / YEAR` on a swap of ANY tenor.
        The dilution (only H of T days are moved) and the settlement multiplier
        (paid over T days) cancel exactly, so the payoff follows notional alone.
      * A pool's collateral converts to notional at `N = C·mult·YEAR/(base·T)`,
        because the contract sizes LP collateral by dollar duration — N·T.

    So the notional an attacker can open across a group is `(YEAR/base)·Σ(C·mult/T)`,
    and Σ(C·mult/T) is the only aggregate that matters. Per dollar of LP collateral a
    SHORT tenor is far more attackable — the 1/T — which is why 1d has the lowest
    break-even depth of any tenor.

    Pricing each market against its own pool alone is the error this fixes: the
    attacker pays the manipulation cost ONCE and collects it in every market at
    the same time. `pool_collateral_ratchet` is applied here, so no call site can
    forget it. Units are $/day; multiply by a tenor to get back to dollars.
    """
    total = 0.0
    for p in pools:
        if p is None or not (p.swap_term_days > 0.0):
            continue
        # A terminated market accepts no new swaps, so the attacker cannot collect
        # there — it is not part of the payoff this budget is dividing. Counting it
        # enlarges D, and a larger D means a SMALLER surcharge on every OTHER tenor:
        # the market least able to be attacked would be quietly subsidising the
        # defence of the ones that can. `terminated` is already read off SwapCore
        # (data/kairos_pool.py) and was, until now, parsed and never consulted.
        if getattr(p, "terminated", False):
            continue
        c = pool_collateral_ratchet(p.seasoned, p.spot)
        total += c * p.leverage_multiplier / p.swap_term_days
    return total


def charges_by_tenor(
    *,
    tenors_days,
    quotes_by_tenor: dict,          # {tenor_days: (offer_charged, bid_cc)} PRE-surcharge
    base_charged_by_tenor: dict,    # {tenor_days: baseRate} as BUY_FIXED reads it
    base_cc_by_tenor: dict,         # {tenor_days: baseRate} as BUY_FLOATING reads it
    pools_by_side: dict,            # {"fixed"|"floating": <group with .quoted/.group>}
    underlying: Underlying,
    rates_for: Callable[[int], RateModel],
) -> dict:
    """Run the gate across a market's whole tenor set: `{tenor_days: {...}}`.

    `pools_by_side[side]` exposes `.quoted` ({tenor: pool} — the markets THIS row
    prices) and `.group` (every other market the same manipulation pays off in).
    Both feed `D`; only `.quoted` receives a charge here, because the other rows
    quote themselves and will compute the same `D`.

    Each tenor is then charged against `D · T`, its share of the shared budget,
    rather than its own pool. With a single market `D = C/T` so `D·T = C` and this
    is exactly the one-pool formula — the generalisation is strict.

    A side with no reads at all charges the full edge, unchanged.

    `rates_for` is a factory rather than one RateModel because an adaptive IRM's
    tenor-average depends on the term (Morpho's ratchet integrates over it); on a
    fixed curve it just returns the same model every time.
    """
    budget = {side: duration_weighted_collateral(_all_pools(pools_by_side.get(side)))
              for side in ("fixed", "floating")}

    def side_pool(side: str, d: int) -> SidePool | None:
        group = pools_by_side.get(side)
        if group is None or getattr(group, "quoted", {}).get(d) is None:
            return None
        # mult is already inside D, so it must not be applied twice here.
        return SidePool(collateral=budget[side] * d, leverage_multiplier=1.0)

    out = {}
    for d in tenors_days:
        offer_charged, bid_cc = quotes_by_tenor[d]
        out[d] = surcharge_for_tenor(
            tenor_days=d,
            offer_charged=offer_charged,
            bid_cc=bid_cc,
            base_charged=base_charged_by_tenor[d],
            base_cc=base_cc_by_tenor[d],
            fixed=side_pool("fixed", d),
            floating=side_pool("floating", d),
            underlying=underlying,
            rates=rates_for(d),
        )
        out[d]["duration_collateral"] = {"fixed": budget["fixed"],
                                         "floating": budget["floating"]}
    return out


def _all_pools(group):
    if group is None:
        return ()
    return tuple(getattr(group, "quoted", {}).values()) + tuple(getattr(group, "group", ()))
