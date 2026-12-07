"""Supply-side premium engine + adapter plumbing.

Goldens were generated from this engine at port time, after proving it
bit-identical to the research prototype (research/aave/supply/v1/premium.py on
baseRate_model) across a 160-state grid — u × tenor × base_rate × (r0, RF).
They pin the PORT, not the calibration: a recalibration or supply-table update
is expected to change them (update goldens in the same reviewed change).
"""

import math
from pathlib import Path

import pytest

from adapters.aave.adapter import AaveAdapter, AaveLiveState
from data.aave_live import AavePoolConfig, IRMParams
from tests.helpers import index_samples_for
from tests.test_pool_premium_table import BORROW_GOLDEN
from models.risk_premium import (
    FLOOR_PREMIUM,
    borrow_rate,
    compute_supply_risk_premium,
    compute_supply_risk_premiums,
    load_premium_table,
    supply_rate,
)

TABLE_PATH = Path(__file__).resolve().parents[1] / "models" / "premium_table_aave_mainnet_usdc.json"

U_KINK, R1, R2, RF = 0.92, 0.055, 0.35, 0.10


@pytest.fixture(scope="module")
def table() -> dict:
    return load_premium_table(TABLE_PATH, side="supply")


def _quote(table, u, tenor, base=None, r0=0.0, rf=RF):
    return compute_supply_risk_premium(
        u_incept=u, u_kink=U_KINK, r0=r0, r1=R1, r2=R2, rf=rf,
        tenor_days=tenor, premium_table=table, base_rate=base, base_compounded=True,
    )


# ── map helpers ───────────────────────────────────────────────────────

def test_supply_rate_identity():
    u = 0.9
    assert supply_rate(u, U_KINK, 0.0, R1, R2, RF) == pytest.approx(
        borrow_rate(u, U_KINK, 0.0, R1, R2) * u * (1.0 - RF)
    )


# ── engine goldens (pin the port, see module docstring) ───────────────

# Every state here is BELOW the kink, so every `up` is set by the offer
# re-anchor. `lo` is untouched by it and still pins the original port.
# The 0.85 rows show the guard at its widest (+173bp at 30d); the 0.915 rows
# sit 0.5pp below U* and move ~3bp — the continuity property, in numbers.
#
# RE-BASELINED (session 1): the two exact-cc `lo` values only. `lo` is subtracted
# from the BUY_FLOATING market's base quote, which is RAW under every convention,
# so it is the plain CC delta — the old values bumped it, i.e. subtracted a
# compounded delta from an un-compounded quote. 30d −0.4bp, 90d −1.5bp; the gap
# grows with rate level (1487bp of bumped-vs-raw at 50%). Every `up` and every
# apy-approx row is byte-identical: the fixed side and the fallback are untouched.
#
# RE-BASELINED (session 8): recalibrated on the datakit panel through
# 2026-08-12 (was 2026-06-12). Every value moved — the calibration changed, the
# engine did not, which is exactly the case this module's docstring says to
# re-baseline in place. `up` fell 3-7bp and `lo` rose 2-3bp: two governance-free
# months lowered the regime mean (see `compute_regime_premium`, "KNOWN AND
# ACCEPTED"), and the μ tails picked up the same two months of path history.
#
# RE-BASELINED when the table level moved from 0.95 to 0.90 (the 80% interval)
# and the panel through 2026-08-26 came in. Every value fell: the cells are
# narrower on both sides by construction, the engine did not change.
#
# RE-BASELINED for the reachable-range bound (`_reachable`): every lookup is
# clamped to what the inception state can reach, so the kink anchor's
# below-channel upside (impossible from U*) and the below-kink states'
# above-channel downside (impossible below U*) drop out. At this module's
# r2 = 0.35 the second is large: `lo` −29bp/−22bp at 0.915 (30d/90d), `up`
# −8bp/−6bp everywhere; the 0.85 rows' `lo` is untouched. The table did not change.
#
# RE-BASELINED for the recalibration on the datakit panel through 2026-10-26
# (was 2026-08-26): `up` +16-20bp and `lo` −2 to −12bp. Two months pressed
# against the kink (hourly peaks at 100%) widened the above-channel tails the
# offer re-anchor reads, and the below-channel tails narrowed. The engine did
# not change.
#
# RE-BASELINED when the USDC table level moved from 0.90 to 0.85 (the 70%
# interval, decided 2026-10-26): `up` −30 to −36bp, `lo` −14 to −18bp; the
# 0.915 rows' 30d `lo` lands on the 50bp module floor. Same panel, same engine.
#
# RE-BASELINED when both Aave tables moved from 0.85 to 0.80 (the 60% interval,
# decided 2026-11-03 from the three-level replay): `up` −36bp at 30d and −14bp
# at 90d in every row, `lo` −8 to −13bp where it is off the floor. Same panel,
# same engine.
GOLDEN = {
    # (u, base, tenor): (up, lo, composition)
    (0.85, None, 30): (0.0209808639, 0.0057000901, "apy-approx"),
    (0.85, None, 90): (0.0249050123, 0.0070488741, "apy-approx"),
    (0.915, None, 30): (0.0148081601, 0.0050000000, "apy-approx"),
    (0.915, None, 90): (0.0187323085, 0.0064624697, "apy-approx"),
    (0.915, 0.045, 30): (0.0147699944, 0.0050000000, "exact-cc"),
    (0.915, 0.045, 90): (0.0188170508, 0.0064416775, "exact-cc"),
}


@pytest.mark.parametrize("state,expected", GOLDEN.items())
def test_engine_goldens(table, state, expected):
    u, base, tenor = state
    up, lo, comp = expected
    q = _quote(table, u, tenor, base=base)
    assert q["up_premium_apy"] == pytest.approx(up, abs=1e-10)
    assert q["lo_premium_apy"] == pytest.approx(lo, abs=1e-10)
    assert q["composition"] == comp


# ── input validation / side guard ─────────────────────────────────────

def test_rejects_borrow_side_table():
    borrow_table = load_premium_table(TABLE_PATH, side="borrow")
    with pytest.raises(ValueError, match="side='supply' premium table"):
        _quote(borrow_table, 0.9, 30)


def test_rejects_bad_rf(table):
    with pytest.raises(ValueError, match="rf must be in"):
        _quote(table, 0.9, 30, rf=1.0)
    with pytest.raises(ValueError, match="rf must be in"):
        _quote(table, 0.9, 30, rf=-0.01)


def test_rejects_negative_r0(table):
    with pytest.raises(ValueError, match="r0 must be"):
        _quote(table, 0.9, 30, r0=-0.001)


# ── structural properties ─────────────────────────────────────────────

def test_floor_applies_both_sides(table):
    q = _quote(table, 0.05, 1)      # deep-slack 1d: both sides at the floor
    assert q["up_premium_apy"] >= FLOOR_PREMIUM
    assert q["lo_premium_apy"] >= FLOOR_PREMIUM


def test_lo_continuous_across_kink(table):
    """The above-kink re-anchor must join the below-kink branch at x=0."""
    below = _quote(table, U_KINK - 1e-9, 30)["lo_premium_apy"]
    above = _quote(table, U_KINK + 1e-9, 30)["lo_premium_apy"]
    assert above == pytest.approx(below, abs=1e-6)


def test_r0_raises_channel_slopes(table):
    """r0 enters r_b and both supply channel slopes — a live base-rate hike
    must widen the offer (this is the level-dependence borrow doesn't have)."""
    lo_r0 = _quote(table, 0.9, 30, r0=0.0)
    hi_r0 = _quote(table, 0.9, 30, r0=0.02)
    assert hi_r0["gs_below"] > lo_r0["gs_below"]
    assert hi_r0["up_premium_apy"] > lo_r0["up_premium_apy"]


def test_higher_rf_scales_premium_down(table):
    low = _quote(table, 0.9, 30, rf=0.05)
    high = _quote(table, 0.9, 30, rf=0.40)
    assert high["up_premium_apy"] < low["up_premium_apy"]


def test_prior_priced_tenors_use_anchor_plus_markup(table):
    q90 = _quote(table, 0.915, 90)
    q365 = _quote(table, 0.915, 365)
    assert q365["prior_priced"] and q365["anchor_tenor_days"] == 90
    assert q365["up_premium_apy"] == pytest.approx(
        q90["up_premium_apy"] + q365["markup_up_apy"], abs=1e-12
    )


# ── adapter plumbing ──────────────────────────────────────────────────

_POOL_CFG = AavePoolConfig(
    pool_revision=11, premium_to_protocol=10000, premium_total=5,
    reserve_factor=1000,
)


def _supply_adapter(**kw):
    return AaveAdapter(
        network="mainnet", oracle="0x0", side="supply",
        market_id="0x" + "ab" * 20, key="mainnet-aaveUsdcSupply", **kw,
    )


def test_adapter_supply_quotes(table):
    ad = _supply_adapter()
    irm = IRMParams(u_kink=U_KINK, slope1=R1, slope2=R2, base_rate=0.0,
                    irm_address="0x0")
    live = AaveLiveState(irm=irm, u_incept=0.915, pool_cfg=_POOL_CFG,
                         index_samples=index_samples_for(0.915, irm, rf=0.10))
    quotes = ad.compute_quotes(live)
    assert [q.tenor_days for q in quotes] == list(ad.tenors_days)
    assert all(q.meta["side"] == "supply" for q in quotes)
    # bps → fraction conversion reached the engine
    assert all(q.meta["rf"] == pytest.approx(0.10) for q in quotes)
    # and the quotes are the engine's own numbers
    expected = _quote(table, 0.915, 30)
    got = next(q for q in quotes if q.tenor_days == 30)
    assert got.up_premium_apy == pytest.approx(expected["up_premium_apy"], abs=1e-12)
    assert got.lo_premium_apy == pytest.approx(expected["lo_premium_apy"], abs=1e-12)


def test_adapter_supply_fails_closed_without_pool_cfg():
    ad = _supply_adapter()
    irm = IRMParams(u_kink=U_KINK, slope1=R1, slope2=R2, base_rate=0.0,
                    irm_address="0x0")
    live = AaveLiveState(irm=irm, u_incept=0.915, pool_cfg=None)
    with pytest.raises(ValueError, match="refusing to quote"):
        ad.compute_quotes(live)


def test_adapter_borrow_path_untouched():
    ad = AaveAdapter(network="mainnet", oracle="0x0",
                     market_id="0x" + "ab" * 20)
    assert ad.side == "borrow"
    irm = IRMParams(u_kink=U_KINK, slope1=R1, slope2=R2, base_rate=0.0,
                    irm_address="0x0")
    quotes = ad.compute_quotes(AaveLiveState(
        irm=irm, u_incept=0.915, index_samples=index_samples_for(0.915, irm)))
    got = next(q for q in quotes if q.tenor_days == 30)
    # the borrow golden from test_pool_premium_table (same state) still holds —
    # imported, not copied, so a recalibration cannot leave the two disagreeing
    assert got.up_premium_apy == pytest.approx(BORROW_GOLDEN[30][0], abs=1e-10)
    assert "side" not in got.meta   # borrow meta unchanged


def test_adapter_rejects_unknown_side():
    with pytest.raises(NotImplementedError, match="'borrow' or 'supply'"):
        AaveAdapter(network="mainnet", oracle="0x0", side="staking",
                    market_id="0x" + "ab" * 20)
