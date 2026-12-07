"""Utilization-fee discount — the contract's fee curve ported exactly, the pool
read carrying the curve, the config, and the composition onto a real Aave quote
beside the lean.

Two statements run through every test here: a market that did NOT opt in is
bit-identical to today (same objects out), and a market that did has the
contract's fee for a `shareOfPool` bite taken off each side from its own pool,
capped at the fee rate at the kink, so a limit-size buyer's all-in below the
kink is exactly width ± lean.
"""

import json
from pathlib import Path

import pytest
from eth_abi import encode as abi_encode

import config as cfg_mod
import orchestrator
from data.kairos_book import KairosBook
from data.kairos_pool import _MARKET_RETURN_TYPES, KairosPool, decode_pool_states
from models.utilization_fee import (
    FeeCurve,
    FeeDiscountParams,
    average_fee,
    discount_for_pool,
    fee_depth,
    fee_integral,
    marginal_fee,
    pool_utilization,
)
from monitoring.digest import summarise
from output.posting_policy import PostDecision

FIXED_ID = "0x" + "11" * 32
FLOAT_ID = "0x" + "22" * 32
CORE = "0x" + "33" * 20
NOW = 1_700_000_000
TENORS = (30, 60, 90)
IDS = {"fixed": {"30": FIXED_ID}, "floating": {"30": FLOAT_ID}}

MAINNET = FeeCurve(slope=0.01, kink=0.85, max_kink_fee=0.20)
BP = 1e-4


# ── the arithmetic: SwapFormulas ported ───────────────────────────────

def test_below_the_kink_the_fee_is_the_slope_times_the_midpoint_of_the_bite():
    # F(u) = slope·u²/2, so a bite from u to u+s pays slope·(u + s/2).
    for u in (0.0, 0.1, 0.5, 0.6):
        assert average_fee(u, 0.25, MAINNET) == pytest.approx(0.01 * (u + 0.125))
        assert average_fee(u, 0.05, MAINNET) == pytest.approx(0.01 * (u + 0.025))
    assert average_fee(0.0, 0.25, MAINNET) == pytest.approx(12.5 * BP)
    assert average_fee(0.1, 0.25, MAINNET) == pytest.approx(22.5 * BP)
    assert average_fee(0.5, 0.25, MAINNET) == pytest.approx(62.5 * BP)


def test_the_marginal_fee_is_continuous_at_the_kink_and_reaches_the_max_at_full():
    assert marginal_fee(0.85, MAINNET) == pytest.approx(85 * BP)
    assert marginal_fee(0.85 + 1e-9, MAINNET) == pytest.approx(85 * BP, abs=1e-9)
    assert marginal_fee(1.0, MAINNET) == pytest.approx(0.0085 + 0.20)
    assert marginal_fee(0.0, MAINNET) == 0.0


def test_the_integral_matches_the_contracts_closed_form_above_the_kink():
    # F(u) = F(kink) + slope·kink·(u−kink) + maxKinkFee·(u−kink)³ / (3·(1−kink)²)
    for u in (0.9, 0.95, 1.0):
        ex = u - 0.85
        want = 0.01 * 0.85 ** 2 / 2 + 0.01 * 0.85 * ex + 0.20 * ex ** 3 / (3 * 0.15 ** 2)
        assert fee_integral(u, MAINNET) == pytest.approx(want)
    assert fee_integral(0.0, MAINNET) == 0.0
    assert fee_integral(-1.0, MAINNET) == 0.0


def test_a_bite_through_the_kink_pays_the_cliff():
    assert average_fee(0.75, 0.25, MAINNET) == pytest.approx(483.0 * BP, abs=0.05 * BP)
    # Over capacity: the fit at the band's average, the rest at f(100%).
    f_max = 0.0085 + 0.20
    fit = (fee_integral(1.0, MAINNET) - fee_integral(0.9, MAINNET)) / 0.1
    assert average_fee(0.9, 0.25, MAINNET) == pytest.approx((fit * 0.1 + f_max * 0.15) / 0.25)
    assert average_fee(1.0, 0.25, MAINNET) == pytest.approx(f_max)


def test_the_discount_is_the_fee_capped_at_the_kink_rate():
    p = FeeDiscountParams(share_of_pool=0.25)
    assert discount_for_pool(0.0, MAINNET, p)["discount"] == pytest.approx(12.5 * BP)
    assert discount_for_pool(0.5, MAINNET, p)["discount"] == pytest.approx(62.5 * BP)
    r = discount_for_pool(0.75, MAINNET, p)
    assert r["fee"] == pytest.approx(483.0 * BP, abs=0.05 * BP)
    assert r["cap"] == pytest.approx(85 * BP) and r["discount"] == pytest.approx(85 * BP)
    assert discount_for_pool(1.0, MAINNET, p)["discount"] == pytest.approx(85 * BP)
    assert r["u"] == 0.75 and r["share_of_pool"] == 0.25


def test_the_fee_depth_is_the_seasoned_ema_capped_at_spot():
    # Utils.accrueUtilAvg stores min(EMA, spot): after a withdrawal or a pool
    # loss the lagging average must not understate utilization.
    assert fee_depth(1000.0, 500.0) == 500.0
    assert fee_depth(400.0, 500.0) == 400.0
    assert pool_utilization(fee_depth(1000.0, 500.0), 250.0) == pytest.approx(0.5)
    assert average_fee(pool_utilization(fee_depth(1000.0, 500.0), 250.0), 0.25, MAINNET) == pytest.approx(62.5 * BP)


def test_pool_utilization_is_locked_over_seasoned_and_a_fresh_pool_reads_locked():
    assert pool_utilization(1000.0, 100.0) == pytest.approx(0.1)
    assert pool_utilization(1000.0, 2000.0) == 1.0
    assert pool_utilization(0.0, 0.0) == 1.0
    assert pool_utilization(1000.0, -1.0) == 0.0


@pytest.mark.parametrize("bad", [0.0, -0.1, 1.5, float("nan"), "25%", True])
def test_params_reject_an_illegal_share(bad):
    with pytest.raises(ValueError):
        FeeDiscountParams(share_of_pool=bad)


@pytest.mark.parametrize("kw", [{"slope": -0.01}, {"kink": -0.1}, {"kink": 1.0}, {"max_kink_fee": -1.0},
                                {"slope": float("inf")}])
def test_curve_rejects_illegal_parameters(kw):
    with pytest.raises(ValueError):
        FeeCurve(**{"slope": 0.01, "kink": 0.85, "max_kink_fee": 0.2, **kw})


def test_a_zero_kink_is_a_legal_market_with_a_zero_cap():
    # Utils.validateMarketParams only rejects kink >= 1: a zero kink is the
    # cubic alone, f(0) = 0, so the discount's cap is 0 and nothing comes off.
    c = FeeCurve(slope=0.01, kink=0.0, max_kink_fee=0.20)
    assert fee_integral(0.5, c) == pytest.approx(0.20 * 0.5 ** 3 / 3)
    assert marginal_fee(0.5, c) == pytest.approx(0.20 * 0.25)
    r = discount_for_pool(0.5, c, FeeDiscountParams(0.25))
    assert r["cap"] == 0.0 and r["discount"] == 0.0 and r["fee"] > 0.0
    # Through the adapter: the tick computes and posts, discounting nothing.
    pair = {30: {"fixed": _pool(FIXED_ID, 0, 1e6, 0.5e6, curve=c),
                 "floating": _pool(FLOAT_ID, 1, 1e6, 0.0, curve=c)}}
    (p,) = _aave(lean=_lean("enforce")).compute_quotes(_live(pair, _books()))
    (q,) = _aave(lean=_lean("enforce"), discount=_discount_cfg("enforce")).compute_quotes(_live(pair, _books()))
    assert (q.up_premium_apy, q.lo_premium_apy) == (p.up_premium_apy, p.lo_premium_apy)
    assert q.meta["fee_discount"]["up"]["discount"] == 0.0


def test_average_fee_needs_a_positive_share():
    with pytest.raises(ValueError):
        average_fee(0.1, 0.0, MAINNET)


# ── the pool read carries the curve ──────────────────────────────────

def _market_response(*, total_collateral, locked, slope, kink, max_kink):
    zero = "0x" + "00" * 20
    return abi_encode(_MARKET_RETURN_TYPES, [
        zero, zero, zero, 10 * 10**18, 30 * 86400, 0, 0, True, b"\x00" * 32,
        (0, total_collateral, locked), slope, kink, max_kink, False, 0, 0, False, zero, 0, zero, False, 0,
    ])


def test_decode_reads_the_fee_curve_off_the_markets_tuple():
    responses = [
        abi_encode(["uint256"], [3600]),
        _market_response(total_collateral=1_000 * 10**6, locked=100 * 10**6,
                         slope=10**16, kink=85 * 10**16, max_kink=20 * 10**16),
        abi_encode(["uint256", "uint64"], [0, 0]),
    ]
    (pool,) = decode_pool_states(responses, [FIXED_ID], NOW, 6).values()
    assert (pool.util_fee_slope, pool.kink_utilization, pool.max_kink_fee) == (0.01, 0.85, 0.20)
    assert pool.locked == 100.0 and pool.seasoned == 1000.0
    assert pool_utilization(pool.seasoned, pool.locked) == pytest.approx(0.1)


# ── the config ────────────────────────────────────────────────────────

def _lean(mode="enforce", tenors=(30,)):
    return {"swap_core": CORE, "mode": mode, "token_decimals": 6, "tenors": tuple(tenors),
            "kairos_markets": {"fixed": {t: FIXED_ID for t in tenors},
                               "floating": {t: FLOAT_ID for t in tenors}},
            "params": {"slope_bp_per_pct": 10.0}}


def _row(**over):
    row = {"enabled": True}
    row.update(over)
    return row


def test_no_block_means_no_discount():
    assert cfg_mod._fee_discount(None, "k", _lean()) is None
    assert cfg_mod._fee_discount({}, "k", _lean()) is None
    assert cfg_mod._fee_discount(_row(enabled=False), "k", _lean()) is None


def test_the_discount_needs_the_lean():
    with pytest.raises(ValueError, match="without an enabled inventoryLean"):
        cfg_mod._fee_discount(_row(), "k", None)


def test_enforce_needs_an_enforced_lean():
    with pytest.raises(ValueError, match="only enforced beside an enforced lean"):
        cfg_mod._fee_discount(_row(mode="enforce"), "k", _lean("observe"))
    assert cfg_mod._fee_discount(_row(mode="enforce"), "k", _lean("enforce"))["mode"] == "enforce"
    assert cfg_mod._fee_discount(_row(mode="Observe"), "k", _lean("observe"))["mode"] == "observe"


def test_defaults_are_observe_a_quarter_and_the_leans_tenors():
    assert cfg_mod._fee_discount(_row(), "k", _lean(tenors=(30, 90))) == {
        "mode": "observe", "tenors": (30, 90), "share_of_pool": 0.25}


@pytest.mark.parametrize("tenors", [[], [60], [1], ["30"], [30, 30], "30"])
def test_tenors_must_be_a_subset_of_the_leans(tenors):
    with pytest.raises(ValueError):
        cfg_mod._fee_discount(_row(tenors=tenors), "k", _lean(tenors=(30, 90)))


def test_a_subset_of_the_leans_tenors_is_kept_in_order():
    fd = cfg_mod._fee_discount(_row(tenors=[90]), "k", _lean(tenors=(30, 90)))
    assert fd["tenors"] == (90,)


@pytest.mark.parametrize("bad", [0, -0.1, 1.01, "quarter"])
def test_the_share_is_validated_through_the_model(bad):
    with pytest.raises(ValueError):
        cfg_mod._fee_discount(_row(shareOfPool=bad), "k", _lean())


def test_a_bad_mode_is_refused():
    with pytest.raises(ValueError, match="mode"):
        cfg_mod._fee_discount(_row(mode="on"), "k", _lean())


def test_the_handler_wires_the_discount_on_the_aave_adapter_only():
    import handler
    entry = {"market": "morpho", "key": "m", "fee_discount": {"mode": "observe"}}
    with pytest.raises(ValueError, match="feeDiscount is wired on the Aave adapter only"):
        handler._build_adapter(entry)


@pytest.fixture
def core_env(monkeypatch):
    monkeypatch.setenv("SWAP_CORE_MAINNET", CORE)


def test_shipped_discount_blocks_enforce_at_a_quarter_beside_an_enforced_lean(core_env):
    """Every shipped feeDiscount block builds in enforce at shareOfPool 0.25 on
    the lean's three term tenors, beside an enforced lean (decided 2026-11-05,
    ahead of the buy rate limit: a larger bite overpays the fee, a smaller one
    is ahead by at most slope x share / 2 either way)."""
    root = Path(__file__).resolve().parent.parent / "deploy"
    seen = 0
    for f in sorted(root.glob("schedules.*.json")):
        for net, ch in json.loads(f.read_text())["chains"].items():
            for raw in ch.get("oracles") or []:
                blk = raw.get("feeDiscount") or {}
                if not blk.get("enabled", False):
                    continue
                seen += 1
                assert net == "mainnet", f"{f.name}:{net}"
                lean = cfg_mod._inventory_lean(raw["inventoryLean"], raw["modelKey"], net, raw["tenors"])
                fd = cfg_mod._fee_discount(blk, raw["modelKey"], lean)
                assert fd == {"mode": "enforce", "tenors": (30, 60, 90), "share_of_pool": 0.25}, \
                    f"{f.name}:{raw['modelKey']}"
                assert lean["mode"] == "enforce"
    assert seen == 4            # USDC + USDT, prod + dev


# ── the composition, through the real Aave engine ─────────────────────

def _pool(market_id, rate_type, seasoned, locked=0.0, curve=MAINNET, leverage=10.0):
    return KairosPool(market_id=market_id, spot=seasoned, seasoned=seasoned, locked=locked,
                      leverage_multiplier=leverage, swap_term_days=30, rate_type=rate_type,
                      terminated=False, util_fee_slope=curve.slope, kink_utilization=curve.kink,
                      max_kink_fee=curve.max_kink_fee)


def _pair(fixed_locked=0.0, float_locked=0.0, depth=1e6):
    """The lean's pair read: {tenor: {side: KairosPool}}, utilization = locked/depth."""
    return {30: {"fixed": _pool(FIXED_ID, 0, depth, fixed_locked * depth),
                 "floating": _pool(FLOAT_ID, 1, depth, float_locked * depth)}}


def _book(market_id, notional_years, count=1):
    return KairosBook(market_id=market_id, queue_length=count, pointer=0, open_count=count,
                      open_notional=notional_years * 12.0, notional_years=notional_years)


def _books(fixed=0.0, floating=0.0):
    return {FIXED_ID: _book(FIXED_ID, fixed), FLOAT_ID: _book(FLOAT_ID, floating)}


def _discount_cfg(mode="observe", share=0.25):
    return {"mode": mode, "tenors": (30,), "share_of_pool": share}


def _aave(lean=None, discount=None):
    from adapters.aave.adapter import AaveAdapter
    return AaveAdapter(network="mainnet", oracle="0x0", tenors_days=(30,),
                       market_id="0x" + "ab" * 20, inventory_lean=lean, fee_discount=discount)


def _live(pair, books, base=0.05):
    from adapters.aave.adapter import AaveLiveState
    from data.aave_live import AavePoolConfig, IRMParams
    irm = IRMParams(u_kink=0.92, slope1=0.055, slope2=0.60, base_rate=0.0, irm_address="0x0")
    pool_cfg = AavePoolConfig(pool_revision=1, premium_to_protocol=0, premium_total=0,
                              reserve_factor=1000)
    return AaveLiveState(irm=irm, u_incept=0.80, pool_cfg=pool_cfg, base_by_tenor={30: base},
                         samples=((1, 900_000_000 * 10**6, 100_000_000 * 10**6),),
                         kairos_lean_pools=pair, kairos_books=books)


def test_no_discount_is_a_literal_no_op():
    ad = _aave(lean=_lean("observe"))
    quotes = ad.compute_quotes(_live(_pair(), _books()))
    assert ad.apply_fee_discount(quotes, pools=_pair(), books=_books(), base_by_tenor={30: 0.05}) is quotes
    assert "fee_discount" not in quotes[0].meta


def test_observe_records_the_fee_per_side_without_moving_the_quote():
    pair = _pair(fixed_locked=0.10, float_locked=0.0)
    (p,) = _aave(lean=_lean("observe")).compute_quotes(_live(pair, _books()))
    (q,) = _aave(lean=_lean("observe"), discount=_discount_cfg("observe")).compute_quotes(_live(pair, _books()))
    assert (q.up_premium_apy, q.lo_premium_apy) == (p.up_premium_apy, p.lo_premium_apy)
    fd = q.meta["fee_discount"]
    assert fd["mode"] == "observe" and fd["share_of_pool"] == 0.25
    assert fd["up"]["u"] == pytest.approx(0.10) and fd["up"]["discount"] == pytest.approx(22.5 * BP)
    assert fd["lo"]["u"] == 0.0 and fd["lo"]["discount"] == pytest.approx(12.5 * BP)
    assert fd["up"]["applied"] == 0.0 and fd["lo"]["applied"] == 0.0
    assert fd["up"]["clamp"] == 0.0 and fd["lo"]["clamp"] == 0.0
    assert fd["up"]["curve"] == {"slope": 0.01, "kink": 0.85, "max_kink_fee": 0.20}


def test_enforce_takes_each_sides_own_pools_fee_off_the_width():
    pair = _pair(fixed_locked=0.10, float_locked=0.0)
    (p,) = _aave(lean=_lean("enforce")).compute_quotes(_live(pair, _books()))
    (q,) = _aave(lean=_lean("enforce"), discount=_discount_cfg("enforce")).compute_quotes(_live(pair, _books()))
    assert q.up_premium_apy == pytest.approx(p.up_premium_apy - 22.5 * BP)
    assert q.lo_premium_apy == pytest.approx(p.lo_premium_apy - 12.5 * BP)
    fd = q.meta["fee_discount"]
    assert fd["up"]["applied"] == pytest.approx(22.5 * BP) and fd["lo"]["applied"] == pytest.approx(12.5 * BP)
    assert fd["up"]["clamp"] == pytest.approx(0.0) and fd["lo"]["clamp"] == pytest.approx(0.0)


def test_the_limit_size_buyers_all_in_is_width_plus_or_minus_lean_below_the_kink():
    """posted + the fee the contract charges a shareOfPool bite == the un-discounted
    quote, on both sides, with the lean enforced: the discount cancels the fee."""
    pair = _pair(fixed_locked=0.30, float_locked=0.05)
    books = _books(fixed=0.02 * 2e8, floating=0.0)          # fixed crowded, lean 20 bp
    (bare,) = _aave(lean=_lean("enforce")).compute_quotes(_live(pair, books))
    (q,) = _aave(lean=_lean("enforce"), discount=_discount_cfg("enforce")).compute_quotes(_live(pair, books))
    fee_up = average_fee(0.30, 0.25, MAINNET)
    fee_lo = average_fee(0.05, 0.25, MAINNET)
    assert q.up_premium_apy + fee_up == pytest.approx(bare.up_premium_apy)
    assert q.lo_premium_apy + fee_lo == pytest.approx(bare.lo_premium_apy)
    # The lean itself is untouched by the discount: it reads the book, not the width.
    assert q.meta["inventory_lean"]["lean"] == pytest.approx(bare.meta["inventory_lean"]["lean"])
    assert q.meta["inventory_lean"]["lean"] == pytest.approx(20 * BP)


def test_the_discount_stops_at_the_kink_rate_and_the_cliff_stays_with_the_contract():
    pair = _pair(fixed_locked=0.90, float_locked=0.0)
    (p,) = _aave(lean=_lean("enforce")).compute_quotes(_live(pair, _books()))
    (q,) = _aave(lean=_lean("enforce"), discount=_discount_cfg("enforce")).compute_quotes(_live(pair, _books()))
    fd = q.meta["fee_discount"]["up"]
    assert fd["fee"] > fd["cap"] == pytest.approx(85 * BP) and fd["discount"] == pytest.approx(85 * BP)
    assert q.up_premium_apy == pytest.approx(max(0.0, p.up_premium_apy - 85 * BP))


def test_a_side_the_discount_would_push_below_zero_clamps_and_records_it():
    # A locked floating pool asks for the capped 85 bp; a lo side narrower than
    # that stops at zero and the uncovered remainder is recorded.
    pair = _pair(fixed_locked=0.0, float_locked=1.0)
    (p,) = _aave(lean=_lean("enforce")).compute_quotes(_live(pair, _books(), base=0.05))
    (q,) = _aave(lean=_lean("enforce"), discount=_discount_cfg("enforce")).compute_quotes(
        _live(pair, _books(), base=0.05))
    fd = q.meta["fee_discount"]["lo"]
    assert fd["discount"] == pytest.approx(85 * BP)
    if p.lo_premium_apy < 85 * BP:
        assert q.lo_premium_apy == 0.0
        assert fd["applied"] == pytest.approx(p.lo_premium_apy)
        assert fd["clamp"] == pytest.approx(85 * BP - p.lo_premium_apy)
    else:
        assert q.lo_premium_apy == pytest.approx(p.lo_premium_apy - 85 * BP)
        assert fd["clamp"] == pytest.approx(0.0)
    assert fd["applied"] + fd["clamp"] == pytest.approx(fd["discount"])


def test_an_ema_above_spot_is_capped_at_spot_like_the_contract():
    # EMA 1000, spot 500, locked 250: the contract prices a 25% bite at 62.5 bp
    # (u = 0.5 on the capped depth), not 37.5 bp on the raw projection.
    fixed = KairosPool(market_id=FIXED_ID, spot=500.0, seasoned=1000.0, locked=250.0,
                       leverage_multiplier=10.0, swap_term_days=30, rate_type=0, terminated=False,
                       util_fee_slope=0.01, kink_utilization=0.85, max_kink_fee=0.20)
    pair = {30: {"fixed": fixed, "floating": _pool(FLOAT_ID, 1, 1e6)}}
    (q,) = _aave(lean=_lean("observe"), discount=_discount_cfg("observe")).compute_quotes(_live(pair, _books()))
    fd = q.meta["fee_discount"]["up"]
    assert fd["depth"] == 500.0 and fd["locked"] == 250.0 and fd["u"] == pytest.approx(0.5)
    assert fd["discount"] == pytest.approx(62.5 * BP)


def test_the_share_sets_the_bite():
    pair = _pair(fixed_locked=0.10, float_locked=0.0)
    (q,) = _aave(lean=_lean("observe"), discount=_discount_cfg("observe", share=0.05)).compute_quotes(
        _live(pair, _books()))
    assert q.meta["fee_discount"]["up"]["discount"] == pytest.approx(12.5 * BP)   # slope·(0.10 + 0.025)
    assert q.meta["fee_discount"]["lo"]["discount"] == pytest.approx(2.5 * BP)


def test_a_tenor_outside_the_discounts_tenors_is_untouched():
    pair = _pair(fixed_locked=0.10)
    cfg = {"mode": "enforce", "tenors": (90,), "share_of_pool": 0.25}
    (p,) = _aave(lean=_lean("enforce")).compute_quotes(_live(pair, _books()))
    (q,) = _aave(lean=_lean("enforce"), discount=cfg).compute_quotes(_live(pair, _books()))
    assert (q.up_premium_apy, q.lo_premium_apy) == (p.up_premium_apy, p.lo_premium_apy)
    assert "fee_discount" not in q.meta


def test_a_tick_without_the_pair_discounts_nothing_and_says_so():
    (p,) = _aave(lean=_lean("enforce")).compute_quotes(_live({}, {}))
    (q,) = _aave(lean=_lean("enforce"), discount=_discount_cfg("enforce")).compute_quotes(_live({}, {}))
    assert (q.up_premium_apy, q.lo_premium_apy) == (p.up_premium_apy, p.lo_premium_apy)
    fd = q.meta["fee_discount"]
    assert fd["skipped"] == "book_not_read" and fd["up"]["discount"] == 0.0 and fd["lo"]["discount"] == 0.0
    assert q.meta["inventory_lean"]["skipped"] == "book_not_read"


def test_the_discount_runs_only_where_the_lean_runs():
    """The discount cancels the contract's size charge on the assumption that
    the lean prices the tilt. A tenor the lean skips this tick — the pair read
    but no base rate to size capacity on — keeps its un-discounted sides."""
    pair = _pair(fixed_locked=0.30)
    ad = _aave(lean=_lean("enforce"), discount=_discount_cfg("enforce"))
    (q,) = ad.compute_quotes(_live(pair, _books(fixed=0.02 * 2e8)))
    assert q.meta["fee_discount"]["up"]["applied"] > 0.0          # both ran
    out = ad.apply_fee_discount([q], pools=pair, books=_books(fixed=0.02 * 2e8), base_by_tenor={})
    assert out[0].up_premium_apy == q.up_premium_apy and out[0].lo_premium_apy == q.lo_premium_apy
    assert out[0].meta["fee_discount"]["skipped"] == "no_base_rate"
    lean = ad.apply_inventory_lean([q], pools=pair, books=_books(fixed=0.02 * 2e8), base_by_tenor={})
    assert lean[0].meta["inventory_lean"]["skipped"] == "no_base_rate"
    # Books missing with the pair read: the same answer on both.
    out = ad.apply_fee_discount([q], pools=pair, books={}, base_by_tenor={30: 0.05})
    assert out[0].meta["fee_discount"]["skipped"] == "book_not_read"
    assert out[0].up_premium_apy == q.up_premium_apy


def test_the_discount_comes_before_the_lean_so_the_chain_sees_the_leans_clamp():
    # Crowded fixed book: the lean adds to up and takes from lo. With the lo
    # width thin, discount then lean clamps once at zero and the lean records it.
    pair = _pair(fixed_locked=0.50, float_locked=0.50)
    books = _books(fixed=0.5 * 2e8, floating=0.0)            # lean 500 bp at slope 10
    (q,) = _aave(lean=_lean("enforce"), discount=_discount_cfg("enforce")).compute_quotes(_live(pair, books))
    assert q.lo_premium_apy == 0.0
    assert q.meta["inventory_lean"]["clamp"]["lo"] > 0.0
    fd = q.meta["fee_discount"]["lo"]
    assert fd["discount"] == pytest.approx(62.5 * BP)
    assert fd["applied"] + fd["clamp"] == pytest.approx(fd["discount"])
    assert fd["applied"] <= 62.5 * BP + 1e-12


# ── the archive and the digest ────────────────────────────────────────

def test_the_archive_carries_the_discount():
    pair = _pair(fixed_locked=0.10)
    ad = _aave(lean=_lean("observe"), discount=_discount_cfg("observe"))
    live = _live(pair, _books())
    rec = orchestrator._archive_payload(ad, live, ad.compute_quotes(live),
                                        PostDecision(False, "no-op", 0.0, 0.0),
                                        dry_run=True, post_network="mainnet")
    (q,) = rec["quotes"]
    assert q["fee_discount"]["mode"] == "observe"
    assert q["fee_discount"]["up"]["discount"] == pytest.approx(22.5 * BP)
    json.dumps(rec, default=str)


def test_a_market_without_a_discount_archives_no_discount_fields():
    ad = _aave(lean=_lean("observe"))
    live = _live(_pair(), _books())
    rec = orchestrator._archive_payload(ad, live, ad.compute_quotes(live),
                                        PostDecision(False, "no-op", 0.0, 0.0),
                                        dry_run=True, post_network="mainnet")
    assert "fee_discount" not in rec["quotes"][0]


def test_the_digest_prints_one_discount_line_per_market():
    from datetime import timezone
    from monitoring.digest import _render_market
    ticks = [
        (NOW, {"quotes": [{"tenor_days": 30, "up_premium_apy": 0.01, "lo_premium_apy": 0.008,
                           "fee_discount": {"mode": "observe", "up": {"discount": 0.001}, "lo": {"discount": 0.0005}}}]}),
        (NOW + 900, {"quotes": [{"tenor_days": 30, "up_premium_apy": 0.01, "lo_premium_apy": 0.008,
                                 "fee_discount": {"mode": "observe", "up": {"discount": 0.00225}, "lo": {"discount": 0.00125}}}]}),
    ]
    s = summarise("m", ticks)
    assert s["tenors"][30]["fee_discount"] == {"up": 0.00225, "lo": 0.00125, "mode": "observe"}
    assert "fee discount: 30d up 22.5bp lo 12.5bp observe" in _render_market(s, timezone.utc)
    plain = summarise("m", [(NOW, {"quotes": [{"tenor_days": 30, "up_premium_apy": 0.01,
                                                "lo_premium_apy": 0.008}]})])
    assert "fee_discount" not in plain["tenors"][30] and "fee discount:" not in _render_market(plain, timezone.utc)
