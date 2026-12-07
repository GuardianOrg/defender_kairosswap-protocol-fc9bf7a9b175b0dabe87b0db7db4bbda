"""Posted premiums are deltas — in whose basis?

A market PAIR carries a base-rate oracle per side, and
`Utils.probeOraclesForMarketCreation` fixes their shapes: the `Cumulative`
BUY_FIXED slot must serve the COMPOUNDED (bumped) quote
`(e^(cc·T/YEAR) − 1)·YEAR/T`, and every other slot/convention combination must
serve the RAW one. Both descend from one shared observation ring (E615), so
`raw(T) == inv_bump(bumped(T))` exactly.

So `up` is a bumped-basis delta and `lo` is a raw one, and composing both in the
same basis is wrong at every tenor at once. It is also nearly invisible: at the
live Aave USDC level the error is 2bp at 365d. It reaches 1487bp at a 50% rate —
the regime the premium exists for.

These tests assert what LANDS: recompose each posted premium the way the contract
will and require the intended offer/bid back.
"""

import math

import pytest

from adapters.morpho.adapter import compute_sided_premiums
from models.risk_premium import (
    _cc_to_rate,
    _rate_to_cc,
    compose_lo,
    compose_up,
)

TENORS = (1, 30, 60, 90, 180, 365)
# Spans the operating range and then some: today's Aave USDC sits near 5%.
RATE_LEVELS = (0.005, 0.02, 0.05, 0.15, 0.50, 1.00)
PREMIA_CC = (0.0050, 0.0200, 0.1000)


# ── the conversion pair itself ────────────────────────────────────────

@pytest.mark.parametrize("tenor_days", TENORS)
@pytest.mark.parametrize("cc", RATE_LEVELS)
def test_bump_round_trips_at_every_rate_level(cc, tenor_days):
    """`_rate_to_cc` is the exact inverse of `_cc_to_rate`, which is the exact
    inverse of the oracle's `_applyTenorBump`. Everything below rests on it."""
    assert _rate_to_cc(_cc_to_rate(cc, tenor_days), tenor_days) == pytest.approx(
        cc, rel=1e-12
    )


# ── what the contract will compute, recomposed ────────────────────────

@pytest.mark.parametrize("tenor_days", TENORS)
@pytest.mark.parametrize("base_cc", RATE_LEVELS)
@pytest.mark.parametrize("up_cc", PREMIA_CC)
def test_up_recomposes_to_the_intended_offer(base_cc, up_cc, tenor_days):
    """BUY_FIXED charges `baseRate + up` linearly, where baseRate is the BUMPED
    quote. That must equal the bumped quote of the intended CC offer."""
    base = _cc_to_rate(base_cc, tenor_days)                 # what the oracle serves
    up = compose_up(base, True, up_cc, tenor_days)
    assert base + up == pytest.approx(
        _cc_to_rate(base_cc + up_cc, tenor_days), rel=1e-12
    )


@pytest.mark.parametrize("tenor_days", TENORS)
@pytest.mark.parametrize("base_cc", RATE_LEVELS)
@pytest.mark.parametrize("lo_cc", PREMIA_CC)
def test_lo_recomposes_to_the_intended_bid(base_cc, lo_cc, tenor_days):
    """BUY_FLOATING's base is the RAW twin — the CC rate charged linearly — so
    `raw − lo` must land on the intended CC bid with no bump anywhere."""
    raw = base_cc                                           # what the raw twin serves
    lo = compose_lo(lo_cc)
    assert raw - lo == pytest.approx(base_cc - lo_cc, rel=1e-12)


@pytest.mark.parametrize("tenor_days", TENORS)
@pytest.mark.parametrize("base_cc", RATE_LEVELS)
def test_up_against_a_raw_quote_is_the_plain_cc_delta(base_cc, tenor_days):
    """On a Spot-convention market NEITHER slot is bumped, so `up` loses its bump
    too. The basis flag — not the side — is what decides."""
    assert compose_up(base_cc, False, 0.02, tenor_days) == pytest.approx(0.02)


# ── the size of the bug these prevent ─────────────────────────────────

def test_bumping_lo_would_understate_the_bid_and_grow_with_the_rate_level():
    """The pre-fix formula was `bump(base_cc) − bump(base_cc − lo_cc)`. It always
    EXCEEDS `lo_cc` (the bump is convex), so the bid landed too low — by an amount
    that is invisible at today's rates and large under stress. Pinning the shape
    here means a regression shows up as a number, not as a rounding argument."""
    lo_cc, tenor_days = 0.02, 365

    def old(base_cc):
        base = _cc_to_rate(base_cc, tenor_days)
        return base - _cc_to_rate(base_cc - lo_cc, tenor_days)

    errors = [old(cc) - compose_lo(lo_cc) for cc in (0.05, 0.15, 0.50)]
    assert all(e > 0 for e in errors), "the old form can only push the bid DOWN"
    assert errors == sorted(errors), "and the error must grow with the rate level"
    assert errors[0] == pytest.approx(8.2e-4, abs=1e-5)     # 5%  → ~8bp
    assert errors[2] == pytest.approx(1.265e-2, abs=1e-4)   # 50% → ~127bp


# ── the basis is never assumed ────────────────────────────────────────

def test_compose_up_refuses_an_unknown_basis():
    """A baseRate without its `isCompoundedTenorQuote()` is not a defaultable
    input — either answer is silently wrong at all six tenors."""
    with pytest.raises(ValueError, match="base_compounded"):
        compose_up(0.05, None, 0.02, 30)


def test_read_base_rates_batches_the_basis_with_the_rates():
    """One batch, so the shape comes from the same block as the rates AND an
    oracle that cannot attest takes the rates down with it — 'shape unknown' must
    never resolve to a guess."""
    from eth_abi import encode as abi_encode

    from data.tenor_oracle import _SEL_IS_COMPOUNDED, read_base_rates

    def run(calls):
        assert len(calls) == 2
        assert calls[1].data == "0x" + _SEL_IS_COMPOUNDED.hex()
        return [abi_encode(["int256[]", "bool"], [[int(0.04e18)], True]),
                abi_encode(["bool"], [False])]

    quote = read_base_rates(run, "0x" + "ab" * 20, (30,))
    assert quote.by_tenor == {30: 0.04}
    assert quote.compounded is False

    def unattested(calls):
        raise RuntimeError("execution reverted")

    with pytest.raises(RuntimeError):
        read_base_rates(unattested, "0x" + "ab" * 20, (30,))


# ── Morpho composes the same way ──────────────────────────────────────

def test_morpho_posts_a_raw_lo_and_a_bumped_up():
    """The Morpho quote path builds offer/bid in CC and must convert only the
    side whose market reads a bumped quote."""
    from tests.test_morpho_quote import TABLE, _steady_base

    tgt = math.log1p(0.0403)
    base = _steady_base(0.9039, tgt)
    rows = {r["tenor_days"]: r for r in compute_sided_premiums(
        0.9039, tgt, base, TABLE, TENORS, base_compounded=True, min_width=0.0)}   # the floor is a width, not the basis

    for d, row in rows.items():
        m = row["meta"]
        # up lands on the bumped offer; lo lands on the raw (CC) bid.
        assert base[d] + row["up"] == pytest.approx(
            _cc_to_rate(m["offer_cc"], d), rel=1e-12)
        assert m["base_cc"] - row["lo"] == pytest.approx(m["bid_cc"], rel=1e-12)
        # and the pair still cannot cross, at any tenor.
        assert m["offer_cc"] >= m["bid_cc"]
