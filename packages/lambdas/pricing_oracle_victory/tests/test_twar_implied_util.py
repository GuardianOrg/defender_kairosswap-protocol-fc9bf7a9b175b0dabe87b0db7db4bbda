"""TWAR-implied utilization — the premium's state input.

The premium keys off utilization; the baseRate it is composed onto is the TWAR
of the *rate*. On a convex kinked IRM mean(r(u)) ≠ r(mean(u)), so feeding the
sampled mean prices the premium at a state the baseRate does not describe. The
gap opens when a level is held for PART of the window — a control a manipulator
exercises deliberately and an honest market does not.

These pin the inverse maps, the adapter wiring, and — since fallback B was
removed — that there is no third route to the state: oracle, then the index
reconstruction, then refuse.
"""

import math
from pathlib import Path

import pytest

from adapters.aave.adapter import AaveAdapter, AaveLiveState
from data.aave_live import AavePoolConfig, IRMParams
from models.risk_premium import (
    TWAR_TENOR_AGREEMENT_CC,
    _cc_to_rate,
    borrow_rate,
    compute_risk_premiums,
    compute_supply_risk_premiums,
    load_premium_table,
    supply_rate,
    twar_implied_util,
    util_from_borrow_rate,
    util_from_supply_rate,
)
from tests.helpers import index_samples_for

TABLE_PATH = Path(__file__).resolve().parents[1] / "models" / "premium_table_aave_mainnet_usdc.json"
U_KINK, R0, R1, R2, RF = 0.92, 0.0, 0.04, 0.10, 0.10
TENORS = (1, 30, 60, 90, 180, 365)


@pytest.fixture(scope="module")
def mu():
    return load_premium_table(TABLE_PATH, side="borrow")


def _base_by_tenor(u, side="borrow", tenors=TENORS):
    """The baseRates an oracle would serve if utilization sat at u all window."""
    cc = (supply_rate(u, U_KINK, R0, R1, R2, RF) if side == "supply"
          else borrow_rate(u, U_KINK, R0, R1, R2))
    return {d: _cc_to_rate(cc, d) for d in tenors}


# ── inverse maps ──────────────────────────────────────────────────────

@pytest.mark.parametrize("u", [0.0, 0.05, 0.4, 0.85, 0.9199, U_KINK, 0.9201, 0.96, 1.0])
def test_borrow_inverse_round_trips(u):
    r = borrow_rate(u, U_KINK, R0, R1, R2)
    assert util_from_borrow_rate(r, U_KINK, R0, R1, R2) == pytest.approx(u, abs=1e-12)


@pytest.mark.parametrize("u", [0.05, 0.4, 0.85, 0.9199, U_KINK, 0.9201, 0.96, 1.0])
@pytest.mark.parametrize("r0,rf", [(0.0, 0.0), (0.0, 0.10), (0.01, 0.25)])
def test_supply_inverse_round_trips(u, r0, rf):
    g = supply_rate(u, U_KINK, r0, R1, R2, rf)
    assert util_from_supply_rate(g, U_KINK, r0, R1, R2, rf) == pytest.approx(u, abs=1e-10)


def test_inverses_clamp_out_of_range():
    huge = borrow_rate(1.0, U_KINK, R0, R1, R2) * 10
    assert util_from_borrow_rate(huge, U_KINK, R0, R1, R2) == 1.0
    assert util_from_borrow_rate(-1.0, U_KINK, R0, R1, R2) == 0.0
    assert util_from_supply_rate(-1.0, U_KINK, R0, R1, R2, RF) == 0.0


def test_inverses_reject_degenerate_slopes():
    for bad in ({"r1": 0.0}, {"r2": 0.0}):
        kw = {"r1": R1, "r2": R2, **bad}
        with pytest.raises(ValueError):
            util_from_borrow_rate(0.03, U_KINK, R0, **kw)


# ── the resolver ──────────────────────────────────────────────────────

@pytest.mark.parametrize("u", [0.20, 0.60, 0.85, 0.903, U_KINK, 0.95, 0.99])
def test_resolver_recovers_a_constant_state(u):
    """A level held all window: every tenor's baseRate inverts to the same u."""
    got = twar_implied_util(_base_by_tenor(u), U_KINK, R0, R1, R2, base_compounded=True)
    assert got == pytest.approx(u, abs=1e-10)


@pytest.mark.parametrize("u", [0.30, 0.85, 0.95])
def test_resolver_recovers_a_constant_state_supply(u):
    got = twar_implied_util(_base_by_tenor(u, side="supply"), U_KINK, R0, R1, R2,
                             base_compounded=True,
                            side="supply", rf=RF)
    assert got == pytest.approx(u, abs=1e-10)


@pytest.mark.parametrize("base", [None, {}, {30: None}, {30: 0.0}, {30: -1.0},
                                  {30: float("nan")}])
def test_resolver_falls_back_on_unusable_oracle(base):
    assert twar_implied_util(base, U_KINK, R0, R1, R2, base_compounded=True) is None


def test_resolver_falls_back_when_tenors_disagree():
    """Tenors all descend from one TWAR window, so disagreement means a stale or
    mismatched oracle tenor — price off the sampled read instead."""
    base = _base_by_tenor(0.90)
    base[365] = _cc_to_rate(borrow_rate(0.90, U_KINK, R0, R1, R2)
                            + 2 * TWAR_TENOR_AGREEMENT_CC, 365)
    assert twar_implied_util(base, U_KINK, R0, R1, R2, base_compounded=True) is None


def test_resolver_falls_back_on_degenerate_kink():
    """u_kink pinned at 1.0 (a corrupt IRM read) sends an above-kink supply rate
    into a division by (1 − u_kink). The fail-open boundary must catch it and
    fall back — the engine downstream owns the informative raise."""
    base = {d: _cc_to_rate(supply_rate(1.0, U_KINK, R0, R1, R2, RF), d)
            for d in TENORS}
    assert twar_implied_util(base, 1.0, R0, R1, R2, base_compounded=True,
                             side="supply", rf=RF) is None


def test_resolver_tolerates_one_bad_tenor_within_band():
    base = _base_by_tenor(0.90)
    base[365] = _cc_to_rate(borrow_rate(0.90, U_KINK, R0, R1, R2)
                            + TWAR_TENOR_AGREEMENT_CC / 2, 365)
    assert twar_implied_util(base, U_KINK, R0, R1, R2,
                             base_compounded=True) == pytest.approx(0.90, abs=1e-6)


# ── the Jensen gap this exists to close ───────────────────────────────

def test_partial_window_hold_moves_the_two_inputs_apart():
    """Half the window at 99%, half at 85% — the mean utilization and the mean
    RATE describe different states, and only the latter matches the baseRate."""
    hi, lo, share = 0.99, 0.85, 0.5
    mean_u = share * hi + (1 - share) * lo
    mean_cc = (share * borrow_rate(hi, U_KINK, R0, R1, R2)
               + (1 - share) * borrow_rate(lo, U_KINK, R0, R1, R2))
    implied = twar_implied_util({d: _cc_to_rate(mean_cc, d) for d in TENORS},
                                U_KINK, R0, R1, R2, base_compounded=True)
    assert implied > mean_u + 0.01, (
        f"implied {implied:.4f} vs sampled mean {mean_u:.4f} — the convex kink "
        "should place the implied state materially higher"
    )


# ── adapter wiring ────────────────────────────────────────────────────

def _adapter(side="borrow"):
    return AaveAdapter(network="mainnet", oracle="0x0", market_id="0x" + "ab" * 20,
                       side=side, tenors_days=list(TENORS))


def _irm():
    return IRMParams(u_kink=U_KINK, slope1=R1, slope2=R2, base_rate=R0,
                     irm_address="0x0")


def test_adapter_prices_off_the_implied_state(mu):
    """Sampled u is deliberately wrong; the quote must follow the oracle."""
    true_u = 0.88
    live = AaveLiveState(irm=_irm(), u_incept=0.95,
                         base_by_tenor=_base_by_tenor(true_u), base_compounded=True)
    got = {q.tenor_days: q.up_premium_apy for q in _adapter().compute_quotes(live)}
    want = {q["tenor_days"]: q["up_premium_apy"] for q in compute_risk_premiums(
        u_incept=true_u, u_kink=U_KINK, r1=R1, r2=R2, premium_table=mu,
        tenors_days=list(TENORS), base_by_tenor=_base_by_tenor(true_u),
        base_compounded=True,
    )}
    assert got == pytest.approx(want, abs=1e-12)


def test_adapter_never_falls_back_to_the_sampled_read(mu):
    """No oracle AND no indices → refuse to quote. Never the sampled mean.

    This replaces `test_adapter_falls_back_to_the_sampled_read`, which pinned
    the opposite. That fallback was removed because BOTH of its triggers — an
    unreadable oracle, and per-tenor readings pushed past the agreement
    threshold — are attacker-causable, which let them SELECT the moment pricing
    dropped onto the one quantity implied state exists to replace.
    """
    live = AaveLiveState(irm=_irm(), u_incept=0.915, base_by_tenor=None)
    with pytest.raises(ValueError, match="Refusing to price off the sampled mean"):
        _adapter().compute_quotes(live)


def test_adapter_reconstructs_the_state_from_the_indices_when_the_oracle_fails(mu):
    """No oracle, but the walk's indices are there → price off the same TWAR
    formula the oracle applies, computed from the pool directly. The quote must
    equal the engine's at the reconstructed state."""
    true_u = 0.88
    live = AaveLiveState(irm=_irm(), u_incept=0.95, base_by_tenor=None,
                         index_samples=index_samples_for(true_u, _irm()))
    got = {q.tenor_days: q.up_premium_apy for q in _adapter().compute_quotes(live)}
    want = {q["tenor_days"]: q["up_premium_apy"] for q in compute_risk_premiums(
        u_incept=true_u, u_kink=U_KINK, r1=R1, r2=R2, premium_table=mu,
        tenors_days=list(TENORS), base_by_tenor=None,
    )}
    assert got == pytest.approx(want, rel=1e-9)


def test_reconstruction_ignores_the_sampled_mean_entirely(mu):
    """The sampled mean is right there on the live state and must not leak in:
    two states differing ONLY in `u_incept` must quote identically."""
    idx = index_samples_for(0.88, _irm())
    a = AaveLiveState(irm=_irm(), u_incept=0.60, base_by_tenor=None, index_samples=idx)
    b = AaveLiveState(irm=_irm(), u_incept=0.99, base_by_tenor=None, index_samples=idx)
    qa = {q.tenor_days: q.up_premium_apy for q in _adapter().compute_quotes(a)}
    qb = {q.tenor_days: q.up_premium_apy for q in _adapter().compute_quotes(b)}
    assert qa == qb


def test_supply_reconstruction_uses_the_liquidity_index(mu):
    """Borrow and supply read DIFFERENT indices out of the same tuple. Feeding
    the supply engine the borrow index would place it at the wrong state — the
    supply rate at u is `r_b(u)·u·(1−RF)`, materially lower."""
    from data.aave_live import realized_cc_from_indices
    idx = index_samples_for(0.88, _irm(), rf=RF)
    cc_b = realized_cc_from_indices(idx, side="borrow")
    cc_s = realized_cc_from_indices(idx, side="supply")
    assert cc_b == pytest.approx(borrow_rate(0.88, U_KINK, R0, R1, R2), rel=1e-9)
    assert cc_s == pytest.approx(
        supply_rate(0.88, U_KINK, R0, R1, R2, RF), rel=1e-9)
    assert cc_s < cc_b


def test_adapter_supply_path_uses_the_supply_inverse():
    """The supply map is not the borrow map — inverting the wrong one would put
    the premium at a materially different state. Sampled u is deliberately
    wrong; the quotes must match the supply engine at the true state exactly,
    which the borrow inverse cannot reproduce."""
    true_u = 0.88
    cfg = AavePoolConfig(pool_revision=0, premium_to_protocol=0,
                         premium_total=0, reserve_factor=int(RF * 10_000))
    base = _base_by_tenor(true_u, side="supply")
    live = AaveLiveState(irm=_irm(), u_incept=0.95, pool_cfg=cfg,
                         base_by_tenor=base, base_compounded=True)
    got = {q.tenor_days: q.up_premium_apy
           for q in _adapter(side="supply").compute_quotes(live)}
    want = {q["tenor_days"]: q["up_premium_apy"]
            for q in compute_supply_risk_premiums(
                u_incept=true_u, u_kink=U_KINK, r0=R0, r1=R1, r2=R2, rf=RF,
                premium_table=load_premium_table(TABLE_PATH, side="supply"),
                tenors_days=list(TENORS), base_by_tenor=base, base_compounded=True,
            )}
    assert got == pytest.approx(want, abs=1e-12)
