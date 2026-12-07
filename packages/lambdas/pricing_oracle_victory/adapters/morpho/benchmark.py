"""
Benchmark (B) risk premium — weighted-average combiner over the Morpho markets.

B is the borrow-weighted mean of the constituent markets' borrow rates
(cbBTC/USDC, WBTC/USDC, wstETH/USDC on mainnet). Its riskPremium is priced
per market and combined, never from an aggregate state:

    premium side of B  =  Σ_m  w_m · (that market's own sided quote, CC)

with w_m = the market's borrow share at the anchor block. DECIDED 2026-09-01
(options backtest, research/benchmark/premium_options_test.py): weighted
average over dominant-market (undercovers when a non-dominant market is
stressed) and max-of-three (overcharges ~10% for +1pp coverage); all three sat
within ~10% on the 2025+ panel, so the choice is second-order — wavg is the
one whose correctness does not depend on the historical bucket-disagreement
rate repeating.

WHY NO AGGREGATE STATE: the three markets share one IRM contract (same curve,
same λ) but each carries its OWN rateAtTarget state, so one blended rate maps
to many (u₁,u₂,u₃) configurations with very different tail risk — which market
is stressed is exactly what the premium needs to know. So each market keeps its
own implied err, its own table cell, its own guards; only the finished CC
quotes are weighted.

PER-MARKET STATE — TWAR-implied, from the chain itself: the constituents have
no deployed baseRate rings, so the 24h realized rate comes straight from two
stored borrow-index observations (`data.morpho_reads.read_twar_cc`, the exact
integral between accrual times), and the inception err is recovered with the
runtime's own anchor-drift-corrected inversion (`adapter._solve_err`) — the
same coordinate the calibration files history under. This is the same
construction the cbBTC oracle publishes (spotCc = ln(idx ratio)/window), read
from the source of truth instead of a ring.

GUARDS PORT PER MARKET, CLAMPS COMPOSE AT B: each leg runs the single-market
band construction (`adapter._band_cc`, the same function the single-market
engine calls) against the SHARED benchmark base_cc — sign gate and kink anchor
applied per leg at that leg's own anchor state, then the stress floor and the
long-tenor markup — and the finished leg quotes are then weighted. With one leg at weight 1 this reduces EXACTLY to
`compute_sided_premiums` (regression-tested), and with several legs every
guard binds at the level whose quantity it guards: manipulating market m moves
B's quote by at most max(w_m, cap_m) × (that market's capped move) — w_m for
the band, cap_m for the stress-floor increment (see `compute_benchmark_premiums`).

baseRate arrives from the BENCHMARK baseRate oracle (the ring on Thomas's
blended cumulative object) exactly as the single-market flow reads its PR#830
ring; until that address exists the caller fails closed, same as cbBTC did
pre-#830. The settlement gate's port (per-market affordability × w_m) lives
with the wiring, not here.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

from adapters.morpho.adapter import (
    _band_cc,
    _bucket_label,
    _cc_to_rate,
    _f_curve,
    _rate_to_cc,
    _solve_err,
    _bid_stress_floor_cc,
    _stress_floor_cc,
    _tenor_markup,
    _util_from_err,
)


@dataclass(frozen=True)
class MarketLeg:
    """One constituent market's pricing state at the shared anchor block."""

    key: str            # e.g. "cbbtc_usdc" — labels meta, nothing else
    err: float          # TWAR-implied normalized distance from the kink
    tgt_cc: float       # rateAtTarget · YEAR / 1e18 (exact CC anchor)
    borrow: float       # totalBorrowAssets at the anchor, whole loan tokens
    table: dict         # `load_premium_table` output for THIS market
    cap: float | None = None   # weight cap (fraction) as the blend oracle enforces it; None = uncapped


def implied_err_from_twar(twar_cc: float, tgt_cc: float,
                          window_hours: float = 24.0) -> float:
    """TWAR-implied inception err for one market, or raise to refuse the tick.

    The same inversion production uses for cbBTC (`_solve_err`, carrying the
    anchor-drift correction) — only the realized-rate source differs: the
    borrow-index ratio itself instead of undoing a published blend.
    `window_hours` is the window the TWAR actually spanned (`read_twar_cc`
    returns it): the index-ratio window ends at the market's last accrual, so it
    is honestly ~12–30h rather than exactly 24h, and the drift correction must
    integrate over the elapsed window, not the nominal one."""
    if not math.isfinite(twar_cc) or twar_cc <= 0.0:
        raise ValueError(f"non-positive TWAR ({twar_cc}) — no recoverable state")
    if not math.isfinite(tgt_cc) or tgt_cc <= 0.0:
        raise ValueError(f"non-positive rateAtTarget CC ({tgt_cc}) — no anchor")
    if not math.isfinite(window_hours) or window_hours <= 0.0:
        raise ValueError(f"non-positive TWAR window ({window_hours}h)")
    return _solve_err(twar_cc / tgt_cc, window_hours)


def benchmark_weights(legs: list) -> list:
    """Borrow-share weights with the blend oracle's caps — the SAME rule the
    contract applies at each checkpoint (`CumulativeIndexBorrowMorphoBlend`):

        w_i = min(share_i, cap_i)          for every capped member
        w_0 = 1 − Σ w_i                    the one uncapped member absorbs the excess

    Mirroring it here is what keeps the premium and the settlement index
    describing the same object: a member whose share runs past its cap is
    trimmed in BOTH, so the price never weights a market the settlement does
    not. No caps (every `cap` None) ⇒ plain borrow shares, bit-identical to
    the pre-cap combiner. With any cap set, exactly one leg must be uncapped
    (the absorber) and the caps must sum below 1, as the contract requires."""
    total_borrow = sum(leg.borrow for leg in legs)
    if not math.isfinite(total_borrow) or total_borrow <= 0.0:
        raise ValueError(f"benchmark legs carry no borrow ({total_borrow}) — no weights")
    shares = [leg.borrow / total_borrow for leg in legs]
    caps = [leg.cap for leg in legs]
    if all(c is None for c in caps):
        return shares
    uncapped = [i for i, c in enumerate(caps) if c is None]
    if len(uncapped) != 1:
        raise ValueError(
            f"benchmark caps need exactly one uncapped absorber leg, got "
            f"{len(uncapped)} of {len(legs)} — the contract's member 0"
        )
    for leg in legs:
        if leg.cap is not None and not (0.0 < leg.cap < 1.0):
            raise ValueError(f"leg {leg.key!r}: cap {leg.cap} must be in (0, 1)")
    if sum(c for c in caps if c is not None) >= 1.0:
        raise ValueError("benchmark caps must sum below 1 so the absorber always carries weight")
    weights = [min(sh, c) if c is not None else 0.0 for sh, c in zip(shares, caps)]
    weights[uncapped[0]] = 1.0 - sum(weights)
    return weights


def _leg_quote_cc(leg: MarketLeg, tenor_days: int, base_cc: float) -> dict:
    """One market's sided CC quote against the shared benchmark baseRate.

    `_band_cc` (the single-market construction itself) on this leg's state,
    INCLUDING the stress floor on this leg's own err — the floor
    must gate per constituent before weighting: a single squeezed market is
    diluted below the gate on the blended state while still driving the
    settlement (a WBTC-only 99% pin reads err ≈ 0.24 on the blend, inert; per
    leg it is 0.9, fully floored). Kept in CC — conversion happens once, after
    weighting."""
    rate_cc = leg.tgt_cc * _f_curve(leg.err)
    band = _band_cc(leg.table["_by_tenor"], tenor_days, leg.err, leg.tgt_cc, rate_cc, 1.0, base_cc)
    offer_cc, bid_cc, cell = band["offer_cc"], band["bid_cc"], band["cell"]
    offer_unfloored_cc = offer_cc
    offer_cc, stress_gate, stress_floor_cc = _stress_floor_cc(
        leg.err, leg.tgt_cc, offer_cc, tenor_days)
    bid_cc, bid_stress_gate, bid_stress_floor_cc = _bid_stress_floor_cc(
        leg.err, leg.tgt_cc, bid_cc, tenor_days)
    bid_cc = max(0.0, bid_cc)
    return {
        "key": leg.key, "bucket": cell["bucket"], "err": leg.err,
        "u_incept": _util_from_err(leg.err), "tgt_cc": leg.tgt_cc,
        "rate_cc": rate_cc, "offer_cc": offer_cc, "bid_cc": bid_cc,
        "offer_unfloored_cc": offer_unfloored_cc,
        "n_episodes": cell["n_episodes"],
        "cell_tenor_days": band["cell_tenor_days"], "prior_priced": band["prior_priced"],
        "kink_anchor_cc": band["kink_anchor_cc"], "kink_anchor_bound": band["kink_anchor_bound"],
        "stress_gate": stress_gate, "stress_floor_cc": stress_floor_cc,
        "bid_stress_gate": bid_stress_gate, "bid_stress_floor_cc": bid_stress_floor_cc,
    }


def compute_benchmark_premiums(
    legs: list,
    base_by_tenor: dict,
    tenors_days: tuple,
    *,
    base_compounded: bool,
    weights: list | None = None,
) -> list:
    """Benchmark sided premiums per tenor: borrow-weighted mean of leg quotes.

    Weights follow the blend oracle's cap rule (`benchmark_weights`). One
    deliberate asymmetry on top of the plain mean: a leg whose stress gate is
    open has its FLOOR INCREMENT weighted at max(w_i, cap_i), not w_i. A pin
    grows the pinned market's borrow, so its weight in the settlement index
    drifts UP over the swap's life, toward its cap, while the quote was struck
    at the inception weight — the residual is (weight drift) × (that leg's
    gap), and pricing the increment at the cap is the worst path the
    settlement can take. The uncapped absorber has no contractual bound and
    keeps w_i (its inception margin covered the drift in the stress test; a
    bound there would be a policy constant, not a mirror of the contract).

    `weights`, when given, REPLACES the borrow-share computation: the runtime
    passes the blend contract's checkpoint weights, because those are what
    settlement uses from the anchor until the next poke — the live shares only
    tell where the next checkpoint will land. Tests and research pass None and
    get `benchmark_weights(legs)`.

    Same return contract as `compute_sided_premiums` — one dict per tenor with
    {tenor_days, up, lo, meta} — so the posting path consumes either. `meta`
    carries every leg's own quote for monitoring (which market drove the band)."""
    if not legs:
        raise ValueError("no benchmark legs")
    keys = [leg.key for leg in legs]
    if len(set(keys)) != len(keys):
        raise ValueError(
            f"duplicate benchmark legs {keys} — a market listed twice would "
            "double-count its borrow in the weights while meta collapses the "
            "duplicate, so monitoring would never show it"
        )
    if weights is None:
        weights = benchmark_weights(legs)
    else:
        weights = [float(w) for w in weights]
        if len(weights) != len(legs) or any(not math.isfinite(w) or w < 0.0 for w in weights):
            raise ValueError(f"benchmark weights {weights} must be one non-negative number per leg")
        if abs(sum(weights) - 1.0) > 1e-9:
            raise ValueError(f"benchmark weights sum to {sum(weights)}, not 1")
    # The weight each leg's stress-floor increment is priced at: its cap when
    # it has one (worst settlement path), else its current weight.
    floor_weights = [max(w, leg.cap) if leg.cap is not None else w
                     for w, leg in zip(weights, legs)]

    out = []
    for d in tenors_days:
        tenor = f"{d}d"
        base = base_by_tenor[d]
        base_cc = _rate_to_cc(base, d) if base_compounded else base
        leg_quotes = [_leg_quote_cc(leg, d, base_cc) for leg in legs]
        # Written as mean + (extra weight × increment) so that with no caps the
        # second term is exactly zero and the result is bit-identical to the
        # plain weighted mean of the leg offers.
        offer_cc = (sum(w * q["offer_cc"] for w, q in zip(weights, leg_quotes))
                    + sum((fw - w) * (q["offer_cc"] - q["offer_unfloored_cc"])
                          for fw, w, q in zip(floor_weights, weights, leg_quotes)))
        bid_cc = sum(w * q["bid_cc"] for w, q in zip(weights, leg_quotes))
        # Leg quotes already respect base_cc (offer_m ≥ base_cc, bid_m ≤ base_cc),
        # so these clamps are no-ops today; they pin the contract, not the math.
        offer_cc = max(base_cc, offer_cc)
        bid_cc = max(0.0, min(base_cc, bid_cc))
        rate_cc_b = sum(w * q["rate_cc"] for w, q in zip(weights, leg_quotes))
        tgt_cc_b = sum(w * q["tgt_cc"] for w, q in zip(weights, leg_quotes))
        offer = _cc_to_rate(offer_cc, d) if base_compounded else offer_cc
        bid = _cc_to_rate(bid_cc, d) if base_compounded else bid_cc
        # Long-tenor markup in the posted basis, after the blend (same place the
        # single-market composition adds it). No minimum width here: the
        # benchmark does not post through `_compose_posted` yet.
        markup = _tenor_markup(d)
        # Aggregate state for the runtime meta contract (`detect_anomalies` reads
        # x_norm/n_episodes off every quote): x_norm is the borrow-weighted err —
        # the state whose mechanical drift the persistence alert should price on
        # the AGGREGATE — and n_episodes is the MINIMUM across legs, so pricing
        # that leans on ANY extrapolated per-market cell fires the thin-data
        # alert rather than being averaged out of sight. Per-leg detail stays
        # under "legs" for monitoring.
        x_norm_b = sum(w * q["err"] for w, q in zip(weights, leg_quotes))
        out.append({
            "tenor_days": d,
            "up": max(0.0, offer - base) + markup["up"],
            "lo": max(0.0, base_cc - bid_cc) + markup["lo"],
            "meta": {
                "tenor_days": d, "bucket": _bucket_label(x_norm_b),
                "markup_up_apy": markup["up"], "markup_lo_apy": markup["lo"],
                "x_norm": x_norm_b, "u_incept": _util_from_err(x_norm_b),
                "tgt_cc": tgt_cc_b, "rate_cc": rate_cc_b,
                "base_cc": base_cc, "bid_cc": bid_cc, "offer_cc": offer_cc,
                "baseRate": base, "bid": bid, "offer": offer,
                "n_episodes": min(q["n_episodes"] for q in leg_quotes),
                "weights": dict(zip(keys, weights)),
                "floor_weights": dict(zip(keys, floor_weights)),
                "legs": leg_quotes,
            },
        })
    return out
