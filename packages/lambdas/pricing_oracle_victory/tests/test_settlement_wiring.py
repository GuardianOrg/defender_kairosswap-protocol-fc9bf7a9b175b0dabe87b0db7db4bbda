"""Settlement gate — the wiring, not the formula.

`test_settlement_gate.py` pins the economics. This file pins the plumbing that
carries them: the opt-in config (and every way it fails closed), the SwapCore pool
read, the side↔pool mapping, and the additive composition onto up/lo.

The through-line is that a market which has NOT opted in must be bit-identical to
today, and a market which HAS opted in must never quote with the gate silently
skipped. Every test here is one of those two statements.
"""

import pytest
from pathlib import Path
from eth_abi import encode as abi_encode

import config as cfg_mod
from adapter import ProtocolAdapter, Quote
from tests.helpers import index_samples_for
from data.kairos_pool import (
    KairosPool,
    PoolGroup,
    check_market,
    decode_pool_states,
    pool_state_calls,
    project_util_avg,
)
from models.risk_premium import (
    cc_to_rate as _cc_to_rate_ref,
    rate_to_cc as _rate_to_cc,
)
from models.settlement_gate import (
    RateModel,
    duration_weighted_collateral,
    SidePool,
    Underlying,
    charges_by_tenor,
    surcharge_for_tenor,
)

TENORS = (1, 30)
FIXED_ID = "0x" + "11" * 32
FLOAT_ID = "0x" + "22" * 32
CORE = "0x" + "33" * 20
USDC_DECIMALS = 6


def _gate_row(**over):
    row = {
        "enabled": True,
        "token_decimals": USDC_DECIMALS,
        "cost_multiplier": 1.0,
        "kairos_markets": {
            "fixed": {"1": FIXED_ID, "30": FIXED_ID},
            "floating": {"1": FLOAT_ID, "30": FLOAT_ID},
        },
        "group_markets": {"fixed": [], "floating": []},
    }
    row.update(over)
    return row


# ── config: opt-in, and every way it fails closed ─────────────────────

def test_no_block_means_no_gate():
    """The live base oracle entry has no settlementGate block. It must stay off —
    this is the guarantee that wiring the gate changed nothing for anyone else."""
    assert cfg_mod._settlement_gate({}, "k", "mainnet", TENORS) is None
    assert cfg_mod._settlement_gate(None, "k", "mainnet", TENORS) is None


def test_disabled_block_means_no_gate(monkeypatch):
    monkeypatch.setenv("SWAP_CORE_MAINNET", CORE)
    row = _gate_row(enabled=False)
    assert cfg_mod._settlement_gate(row, "k", "mainnet", TENORS) is None


def test_enabled_without_swap_core_raises(monkeypatch):
    monkeypatch.delenv("SWAP_CORE_MAINNET", raising=False)
    with pytest.raises(ValueError, match="SWAP_CORE_MAINNET"):
        cfg_mod._settlement_gate(_gate_row(), "k", "mainnet", TENORS)


def test_outside_yield_is_no_longer_a_config_field(monkeypatch):
    """It was required, and it decided the answer. `cost_to_hold` now prices
    manipulation by the yield the attacker's own size destroys, so there is nothing
    to configure. A stale key must be ignored, not resurrect the old behaviour."""
    monkeypatch.setenv("SWAP_CORE_MAINNET", CORE)
    g = cfg_mod._settlement_gate(_gate_row(outside_yield=0.04), "k", "mainnet", TENORS)
    assert "outside_yield" not in g


@pytest.mark.parametrize("side", ["fixed", "floating"])
def test_enabled_with_a_placeholder_id_raises(monkeypatch, side):
    """The shipped config carries blank ids — they are minted at market creation.
    Flipping `enabled` before filling them in is the mistake this catches."""
    monkeypatch.setenv("SWAP_CORE_MAINNET", CORE)
    row = _gate_row()
    row["kairos_markets"][side]["30"] = ""
    with pytest.raises(ValueError, match=f"kairos_markets.{side} id for tenor 30d"):
        cfg_mod._settlement_gate(row, "k", "mainnet", TENORS)


def test_enabled_missing_a_tenor_raises(monkeypatch):
    monkeypatch.setenv("SWAP_CORE_MAINNET", CORE)
    with pytest.raises(ValueError, match="tenor 90d"):
        cfg_mod._settlement_gate(_gate_row(), "k", "mainnet", (1, 30, 90))


def _shipped_entries():
    """Every oracle entry in every checked-in schedule file, enabled or not."""
    import json

    root = Path(__file__).resolve().parent.parent / "deploy"
    for f in sorted(root.glob("schedules.*.json")):
        doc = json.loads(f.read_text())
        for net, ch in doc["chains"].items():
            for raw in ch.get("oracles") or []:
                yield f"{f.name}:{net}-{raw.get('modelKey')}", raw


def test_shipped_config_has_no_gate_enabled():
    """Ships inert. Nothing in this PR can change a posted quote until someone
    flips a flag AND fills in the ids."""
    for label, raw in _shipped_entries():
        assert not (raw.get("settlementGate") or {}).get("enabled", False), label


def test_enabled_without_group_markets_raises(monkeypatch):
    """A missing key would price the market as though one manipulation paid off
    only there — the exact error the duration budget exists to fix. [] is the way
    to say 'genuinely nowhere else'; silence is not."""
    monkeypatch.setenv("SWAP_CORE_MAINNET", CORE)
    row = _gate_row()
    del row["group_markets"]
    with pytest.raises(ValueError, match="without group_markets"):
        cfg_mod._settlement_gate(row, "k", "mainnet", TENORS)


def test_group_markets_missing_one_side_raises(monkeypatch):
    monkeypatch.setenv("SWAP_CORE_MAINNET", CORE)
    row = _gate_row()
    del row["group_markets"]["floating"]
    with pytest.raises(ValueError, match="missing the 'floating' side"):
        cfg_mod._settlement_gate(row, "k", "mainnet", TENORS)


def test_group_markets_reject_a_blank_id(monkeypatch):
    monkeypatch.setenv("SWAP_CORE_MAINNET", CORE)
    row = _gate_row()
    row["group_markets"]["fixed"] = [FIXED_ID.replace("11", "44"), ""]
    with pytest.raises(ValueError, match="blank id in group_markets.fixed"):
        cfg_mod._settlement_gate(row, "k", "mainnet", TENORS)


def test_a_market_in_both_lists_would_be_counted_twice(monkeypatch):
    """Double-counting a pool inflates the budget, which raises the charge — wrong
    in the conservative direction, and silent. Caught at import instead."""
    monkeypatch.setenv("SWAP_CORE_MAINNET", CORE)
    row = _gate_row()
    row["group_markets"]["fixed"] = [FIXED_ID]
    with pytest.raises(ValueError, match="counted twice"):
        cfg_mod._settlement_gate(row, "k", "mainnet", TENORS)


def test_configured_gate_resolves(monkeypatch):
    monkeypatch.setenv("SWAP_CORE_MAINNET", CORE)
    g = cfg_mod._settlement_gate(_gate_row(), "k", "mainnet", TENORS)
    assert g["swap_core"] == CORE
    assert g["kairos_markets"]["fixed"] == {1: FIXED_ID, 30: FIXED_ID}
    assert g["kairos_markets"]["floating"] == {1: FLOAT_ID, 30: FLOAT_ID}


# ── the SwapCore read ─────────────────────────────────────────────────

_MARKET_TYPES = [
    "address", "address", "address", "uint64", "uint32", "uint8", "uint32",
    "bool", "bytes32", "(uint256,uint256,uint256)", "uint256", "uint256",
    "uint256", "bool", "uint256", "uint256", "bool", "address", "uint32",
    "address", "bool", "uint88",
]


def _market_response(*, total_collateral, term_days, rate_type, exists=True,
                     leverage=10**18, locked=0):
    """Encode SwapCore's `markets(bytes32)` getter exactly as the node returns it."""
    zero_addr = "0x" + "00" * 20
    return abi_encode(_MARKET_TYPES, [
        zero_addr, zero_addr, zero_addr, leverage, int(term_days * 86400),
        rate_type, 0, exists, b"\x00" * 32,
        (0, total_collateral, locked),
        0, 0, 0, False, 0, 0, False, zero_addr, 0, zero_addr, False, 0,
    ])


def _responses(window, entries):
    """[UTIL_AVG_WINDOW, (markets, utilAcc) per id] — `pool_state_calls` order."""
    out = [abi_encode(["uint256"], [window])]
    for market, (avg, last) in entries:
        out.append(market)
        out.append(abi_encode(["uint256", "uint64"], [avg, last]))
    return out


def test_call_batch_is_one_window_read_plus_two_per_market():
    calls = pool_state_calls(CORE, [FIXED_ID, FLOAT_ID])
    assert len(calls) == 5
    assert all(c.to.lower() == CORE.lower() for c in calls)


def test_decode_reads_spot_and_seasons_the_ema():
    """Spot in whole tokens, and the EMA projected to the read block by the same
    linear blend SwapFormulas.projectUtilAvg runs on-chain."""
    window, last, now = 3600, 1_000_000, 1_000_900     # a quarter of the way in
    resp = _responses(window, [
        (_market_response(total_collateral=2_000_000 * 10**6, term_days=30,
                          rate_type=0), (1_000_000 * 10**6, last)),
    ])
    pools = decode_pool_states(resp, [FIXED_ID], now, USDC_DECIMALS)
    p = pools[FIXED_ID]
    assert p.spot == pytest.approx(2_000_000.0)
    assert p.seasoned == pytest.approx(1_000_000 + 1_000_000 * 0.25)
    assert p.leverage_multiplier == pytest.approx(1.0)


def test_decode_raises_on_a_market_that_does_not_exist():
    """A bytes32 typo must not read as an empty pool — an empty pool is the
    maximally PROTECTIVE state (zero surcharge), so this would fail open."""
    resp = _responses(3600, [
        (_market_response(total_collateral=0, term_days=30, rate_type=0,
                          exists=False), (0, 0)),
    ])
    with pytest.raises(ValueError, match="does not exist"):
        decode_pool_states(resp, [FIXED_ID], 1, USDC_DECIMALS)


@pytest.mark.parametrize("avg,spot,last,elapsed,expected", [
    (40.0, 55.0, 0, 999, 55.0),        # cold start seeds to spot
    (40.0, 55.0, 100, 3600, 55.0),     # window fully elapsed -> spot
    (40.0, 55.0, 100, 7200, 55.0),     # and past it
    (40.0, 55.0, 100, 0, 40.0),        # no time -> the stored average
    (40.0, 55.0, 100, 1800, 47.5),     # halfway up
    (55.0, 40.0, 100, 900, 51.25),     # a quarter of the way DOWN, same rule
])
def test_project_util_avg_matches_the_solidity(avg, spot, last, elapsed, expected):
    """The on-chain accumulator is a linear blend toward the value held over
    [last, now]. Reproduced, not approximated, so C_pool cannot drift from the
    seasoning SwapCore itself charges the utilization fee against."""
    got = project_util_avg(avg, last, spot, 3600, last + elapsed)
    assert got == pytest.approx(expected)


def _pool(rate_type=0, term_days=30, spot=1e6, seasoned=1e6, leverage=1.0):
    return KairosPool(market_id=FIXED_ID, spot=spot, seasoned=seasoned, locked=0.0,
                      leverage_multiplier=leverage, swap_term_days=term_days,
                      rate_type=rate_type, terminated=False)


def test_check_market_rejects_the_other_side_of_the_pair():
    """fixed and floating ids differ by one character in config. Sizing the offer's
    charge off the floating pool would be wrong in both directions at once."""
    with pytest.raises(ValueError, match="other side of the pair"):
        check_market(_pool(rate_type=1), side="fixed", tenor_days=30)


def test_check_market_rejects_the_wrong_tenor():
    with pytest.raises(ValueError, match="different tenor"):
        check_market(_pool(term_days=90), side="fixed", tenor_days=30)


def test_check_market_accepts_the_matching_market():
    check_market(_pool(rate_type=1, term_days=90), side="floating", tenor_days=90)


# ── composition: which pool defends which side ────────────────────────

# Both fixtures are FIXED curves, so their carry rates ignore the hold length and
# their settlement average is the plain H/T dilution — see RateModel's docstring for
# why the two windows differ, and GATE.md §4a for the protocol where they must.

def _dilute(rate_at, tenor_days=30):
    def settle(u, hold_years, u_honest):
        t = tenor_days / 365.0
        h = min(max(hold_years, 0.0), t)
        return (h * rate_at(u) + (t - h) * rate_at(u_honest)) / t if t > 0 else rate_at(u)
    return settle


def _flat_rates(rate):
    """A pool whose rate does not move: no edge in either direction."""
    return RateModel(avg_settle=_dilute(lambda u: rate),
                     avg_borrow=lambda u, hy=None: rate,
                     avg_supply=lambda u, hy=None: rate * u)


def _live_rates():
    """A plain kinked curve — spikes above the kink, crashes below."""
    def borrow(u):
        return 0.02 + 0.04 * min(u, 0.9) / 0.9 + 0.60 * max(u - 0.9, 0.0) / 0.1

    return RateModel(avg_settle=_dilute(borrow),
                     avg_borrow=lambda u, hy=None: borrow(u),
                     avg_supply=lambda u, hy=None: borrow(u) * u)


_UNDERLYING = Underlying(total_supply=1e9, total_borrow=8.5e8,
                         available_liquidity=1.5e8)


def test_spike_charges_up_from_the_fixed_pool_only():
    """A spike attacker buys FIXED, so the BUY_FIXED pool caps their size. Shrinking
    the FLOATING pool must not move the offer."""
    def charge(floating_collateral):
        return surcharge_for_tenor(
            tenor_days=30, offer_charged=0.10, bid_cc=0.052,
            base_charged=0.06, base_cc=0.06,
            fixed=SidePool(collateral=5e7), floating=SidePool(collateral=floating_collateral),
            underlying=_UNDERLYING, rates=_live_rates(),
        )

    a, b = charge(1e3), charge(1e9)
    assert a["up"] == b["up"] > 0.0
    assert a["lo"] != b["lo"]           # the crash side DOES respond to its own pool


def test_crash_charges_lo_from_the_floating_pool_only():
    def charge(fixed_collateral):
        return surcharge_for_tenor(
            tenor_days=30, offer_charged=0.10, bid_cc=0.052,
            base_charged=0.06, base_cc=0.06,
            fixed=SidePool(collateral=fixed_collateral), floating=SidePool(collateral=5e7),
            underlying=_UNDERLYING, rates=_live_rates(),
        )

    a, b = charge(1e3), charge(1e9)
    assert a["lo"] == b["lo"] > 0.0


def test_a_missing_pool_charges_the_full_edge():
    """Unreadable depth is not small depth. Failing open here would hand a free
    attack to anyone who can make one eth_call look empty."""
    c = surcharge_for_tenor(
        tenor_days=30, offer_charged=0.10, bid_cc=0.052,
        base_charged=0.06, base_cc=0.06,
        fixed=None, floating=None, underlying=_UNDERLYING, rates=_live_rates(),
    )
    assert c["up"] == pytest.approx(c["spike"]["edge"])
    assert c["lo"] == pytest.approx(c["crash"]["edge"])


def test_no_edge_means_no_charge():
    """A quote already wide enough to cover every reachable level charges nothing,
    at any pool size — the gate is strictly a backstop, not a second premium."""
    c = surcharge_for_tenor(
        tenor_days=30, offer_charged=10.0, bid_cc=-10.0,
        base_charged=0.06, base_cc=0.06,
        fixed=SidePool(collateral=1e12), floating=SidePool(collateral=1e12),
        underlying=_UNDERLYING, rates=_flat_rates(0.05),
    )
    assert (c["up"], c["lo"]) == (0.0, 0.0)


def test_charges_by_tenor_takes_the_ratchet_not_the_spot():
    """max(seasoned, spot): a withdrawal may only cheapen the quote at the EMA's
    pace, else an attacker withdraws LP to cut their own charge and redeposits."""
    def charged(spot, seasoned):
        pools = {"fixed": PoolGroup({30: _pool(spot=spot, seasoned=seasoned)}),
                 "floating": PoolGroup({30: _pool(rate_type=1, spot=spot,
                                                  seasoned=seasoned)})}
        return charges_by_tenor(
            tenors_days=(30,), quotes_by_tenor={30: (0.10, 0.052)},
            base_charged_by_tenor={30: 0.06}, base_cc_by_tenor={30: 0.06},
            pools_by_side=pools,
            underlying=_UNDERLYING, rates_for=lambda d: _live_rates(),
        )[30]["up"]

    withdrawn = charged(spot=1e5, seasoned=5e7)     # spot cut, EMA has not caught up
    steady = charged(spot=5e7, seasoned=5e7)
    assert withdrawn == pytest.approx(steady)
    # …and a DEPOSIT bites immediately, in the same call.
    assert charged(spot=5e8, seasoned=5e7) > steady


# ── the duration-weighted budget ──────────────────────────────────────
#
# One manipulation is paid for ONCE and collected in every Kairos market at the
# same time, so the quantity it must be weighed against is the total notional the
# attacker can open — Σ(C·mult/T), not any single pool.

def _charge(pools, tenors=(30,), quotes=None, base=None):
    return charges_by_tenor(
        tenors_days=tenors,
        quotes_by_tenor=quotes or {d: (0.10, 0.052) for d in tenors},
        base_charged_by_tenor=base or {d: 0.06 for d in tenors},
        base_cc_by_tenor=base or {d: 0.06 for d in tenors},
        pools_by_side=pools, underlying=_UNDERLYING,
        rates_for=lambda d: _live_rates(),
    )


def test_budget_is_collateral_over_tenor_scaled_by_leverage():
    """D = Σ(C·mult/T), in dollars per day. It is total attacker notional in
    disguise: a pool's collateral converts to notional at YEAR/(base·T)."""
    pools = [_pool(term_days=30, spot=3e6, seasoned=3e6),
             _pool(term_days=365, spot=3.65e6, seasoned=3.65e6, leverage=2.0)]
    assert duration_weighted_collateral(pools) == pytest.approx(1e5 + 2e4)
    assert duration_weighted_collateral([]) == 0.0
    assert duration_weighted_collateral([None]) == 0.0


def test_budget_takes_the_ratchet_on_every_member():
    """max(seasoned, spot) is applied inside the sum, so no call site can add a
    market to the group and forget it."""
    withdrawn = duration_weighted_collateral([_pool(term_days=30, spot=1e3, seasoned=3e6)])
    steady = duration_weighted_collateral([_pool(term_days=30, spot=3e6, seasoned=3e6)])
    assert withdrawn == pytest.approx(steady)


def test_one_market_reduces_exactly_to_the_single_pool_formula():
    """The generalisation must be strict: with nothing else in the group, D·T = C
    and the charge is what the one-pool formula gave before the budget existed."""
    p = _pool(spot=5e7, seasoned=5e7)
    got = _charge({"fixed": PoolGroup({30: p}), "floating": PoolGroup({})})[30]
    want = surcharge_for_tenor(
        tenor_days=30, offer_charged=0.10, bid_cc=0.052,
        base_charged=0.06, base_cc=0.06,
        fixed=SidePool(collateral=5e7, leverage_multiplier=1.0), floating=None,
        underlying=_UNDERLYING, rates=_live_rates(),
    )
    assert got["up"] == pytest.approx(want["up"])


def test_group_markets_raise_the_charge_without_being_quoted():
    """The Aave supply markets when pricing Aave borrow: they never receive a
    charge here (their own row does that), but the notional they let the attacker
    open is real and must count against the same one-time cost."""
    quoted = PoolGroup({30: _pool(spot=5e7, seasoned=5e7)})
    with_group = PoolGroup(
        {30: _pool(spot=5e7, seasoned=5e7)},
        tuple(_pool(term_days=d, spot=5e7, seasoned=5e7) for d in (1, 30, 60)),
    )
    alone = _charge({"fixed": quoted, "floating": PoolGroup({})})[30]["up"]
    grouped = _charge({"fixed": with_group, "floating": PoolGroup({})})[30]["up"]
    assert grouped > alone
    assert set(_charge({"fixed": with_group, "floating": PoolGroup({})})) == {30}


def test_short_tenors_dominate_the_budget():
    """1/T: a dollar in a 1d market buys 365x the notional of a dollar in a 365d
    market, so the short end sets the budget almost by itself."""
    short = duration_weighted_collateral([_pool(term_days=1, spot=1e6, seasoned=1e6)])
    long_ = duration_weighted_collateral([_pool(term_days=365, spot=1e6, seasoned=1e6)])
    assert short == pytest.approx(long_ * 365)


def test_long_tenors_are_hit_hardest_by_the_correction():
    """A 365d position rides on an attack the short tenors paid for, so sharing the
    cost costs IT the most: its effective depth grows by D·T/C, the largest factor
    in the group."""
    group = tuple(_pool(term_days=d, spot=1e6, seasoned=1e6) for d in (1, 30, 365))
    tenors = (1, 30, 365)
    pools = {"fixed": PoolGroup({d: _pool(term_days=d, spot=1e6, seasoned=1e6)
                                 for d in tenors}, group),
             "floating": PoolGroup({})}
    D = duration_weighted_collateral(_all(pools["fixed"]))
    factors = {d: (D * d) / 1e6 for d in tenors}
    assert factors[1] < factors[30] < factors[365]
    assert factors[365] == pytest.approx(factors[1] * 365)


def _all(g):
    return tuple(g.quoted.values()) + tuple(g.group)


# ── the adapter seam ──────────────────────────────────────────────────

class _StubAdapter(ProtocolAdapter):
    def fetch_live_state(self, *, will_write=None):
        raise NotImplementedError

    def compute_quotes(self, live):
        raise NotImplementedError


_QUOTES = [Quote(tenor_days=30, up_premium_apy=0.01, lo_premium_apy=0.008,
                 meta={"tenor_days": 30})]


def _apply(gate, pools):
    a = _StubAdapter(network="mainnet", oracle="", tenors_days=(30,),
                     settlement_gate=gate)
    return a.apply_settlement_gate(
        _QUOTES, pools=pools, base_by_tenor={30: 0.06}, base_compounded=False,
        underlying_supply=1e9, underlying_borrow=8.5e8, available_liquidity=1.5e8,
        rates_for=lambda d: _live_rates(),
    )


def test_no_gate_is_a_literal_no_op():
    """Same objects out, so a market that did not opt in cannot be perturbed by
    anything in this file."""
    assert _apply(None, {}) is _QUOTES


def test_gate_adds_to_up_and_lo_and_records_what_it_found():
    gate = {"swap_core": CORE, "mode": "enforce", "token_decimals": 6,
            "cost_multiplier": 1.0, "kairos_markets": {}}
    pools = {"fixed": PoolGroup({30: _pool(spot=5e7, seasoned=5e7)}),
             "floating": PoolGroup({30: _pool(rate_type=1, spot=5e7, seasoned=5e7)})}
    (q,) = _apply(gate, pools)
    c = q.meta["settlement_gate"]
    assert q.up_premium_apy == pytest.approx(0.01 + c["up"])
    assert q.lo_premium_apy == pytest.approx(0.008 + c["lo"])
    assert c["up"] > 0.0 and c["spike"]["u"] > 0.85    # the winning attack is recorded


def test_cost_multiplier_raises_the_attackers_bill_and_lowers_the_charge():
    """The elasticity bracket. 1.0 is the static LOWER bound on cost, so any
    multiplier above it can only reduce what we charge — never the reverse."""
    def up(mult):
        return surcharge_for_tenor(
            tenor_days=30, offer_charged=0.10, bid_cc=0.052,
            base_charged=0.06, base_cc=0.06,
            fixed=SidePool(collateral=5e7), floating=SidePool(collateral=5e7),
            underlying=Underlying(total_supply=1e9, total_borrow=8.5e8,
                                  available_liquidity=1.5e8,
                                  cost_multiplier=mult),
            rates=_live_rates(),
        )["up"]

    assert up(5.0) < up(3.0) < up(1.0)


# ── end to end, through each real adapter ─────────────────────────────
#
# The seam tests above use a stub rate model. These run the protocols' OWN
# models — Aave's fixed curve, Morpho's ratchet and its two-basis conversion —
# because a mistake there (a rate in the wrong basis, a supply identity missing
# its reserve factor) is invisible to a stub and lands directly on the charge.

def _gate_cfg(**over):
    cfg = {"swap_core": CORE, "mode": "enforce", "token_decimals": 6,
           "cost_multiplier": 1.0,
           "kairos_markets": {"fixed": {30: FIXED_ID}, "floating": {30: FLOAT_ID}}}
    cfg.update(over)
    return cfg


def _both_pools(collateral=5e7):
    return {"fixed": PoolGroup({30: _pool(spot=collateral, seasoned=collateral)}),
            "floating": PoolGroup({30: _pool(rate_type=1, spot=collateral,
                                             seasoned=collateral)})}


@pytest.mark.parametrize("side", ["borrow", "supply"])
def test_aave_adapter_charges_through_its_own_curve(side):
    from data.aave_live import AavePoolConfig, IRMParams
    from adapters.aave.adapter import AaveAdapter, AaveLiveState

    ad = AaveAdapter(network="mainnet", oracle="0x0", tenors_days=(30,),
                     market_id="0x" + "ab" * 20, side=side,
                     settlement_gate=_gate_cfg())
    irm = IRMParams(u_kink=0.92, slope1=0.055, slope2=0.60, base_rate=0.0,
                    irm_address="0x0")
    pool_cfg = AavePoolConfig(pool_revision=1, premium_to_protocol=0,
                              premium_total=0, reserve_factor=1000)
    live = AaveLiveState(
        irm=irm, u_incept=0.90, pool_cfg=pool_cfg,
        base_by_tenor={30: 0.05},
        # (block, totalVariableDebt, availableLiquidity) — a $1bn USDC reserve.
        samples=((1, 900_000_000 * 10**6, 100_000_000 * 10**6),),
        kairos_pools=_both_pools(),
    )
    (q,) = ad.compute_quotes(live)
    c = q.meta["settlement_gate"]
    assert c["up"] >= 0.0 and c["lo"] >= 0.0
    assert q.up_premium_apy >= c["up"] and q.lo_premium_apy >= c["lo"]


def test_aave_gate_without_a_base_rate_read_is_not_silently_skipped():
    """Aave's baseRate oracle is fail-OPEN for pricing. Enabling the gate promotes
    it to load-bearing: the gate sizes an attacker's notional in baseRate units, so
    an absent baseRate is the whole scale factor, not a sub-bp refinement."""
    from data.aave_live import AavePoolConfig, IRMParams
    from adapters.aave.adapter import AaveAdapter, AaveLiveState

    ad = AaveAdapter(network="mainnet", oracle="0x0", tenors_days=(30,),
                     market_id="0x" + "ab" * 20, settlement_gate=_gate_cfg())
    live = AaveLiveState(
        irm=IRMParams(u_kink=0.92, slope1=0.055, slope2=0.60, base_rate=0.0,
                      irm_address="0x0"),
        u_incept=0.90,
        pool_cfg=AavePoolConfig(pool_revision=1, premium_to_protocol=0,
                                premium_total=0, reserve_factor=1000),
        base_by_tenor=None,
        samples=((1, 900_000_000 * 10**6, 100_000_000 * 10**6),),
        # Index samples so the STATE resolves and the gate's own baseRate check
        # is the thing that fires — without them `_pricing_util` would refuse
        # first and this would pass for the wrong reason.
        index_samples=index_samples_for(
            0.90, IRMParams(u_kink=0.92, slope1=0.055, slope2=0.60,
                            base_rate=0.0, irm_address="0x0")),
    )
    with pytest.raises(ValueError, match="refusing to quote ungated"):
        ad.compute_quotes(live)


def test_aave_gated_market_refuses_to_quote_without_the_reserve_factor():
    from data.aave_live import IRMParams
    from adapters.aave.adapter import AaveAdapter, AaveLiveState

    ad = AaveAdapter(network="mainnet", oracle="0x0", tenors_days=(30,),
                     market_id="0x" + "ab" * 20, settlement_gate=_gate_cfg())
    live = AaveLiveState(
        irm=IRMParams(u_kink=0.92, slope1=0.055, slope2=0.60, base_rate=0.0,
                      irm_address="0x0"),
        u_incept=0.90, base_by_tenor={30: 0.05},
    )
    with pytest.raises(ValueError, match="settlement gate needs pool_cfg"):
        ad.compute_quotes(live)


def _morpho_live(**over):
    from adapters.morpho.adapter import MorphoLiveState
    from data.morpho_reads import MarketTotals

    kw = dict(
        u_incept=0.9039, tgt_cc=0.0413,
        base_by_tenor={30: 0.0417},
        totals=MarketTotals(total_supply=5e8, total_borrow=4.5e8,
                            available_liquidity=5e7, fee=0.0),
        kairos_pools=_both_pools(),
    )
    kw.update(over)
    return MorphoLiveState(**kw)


def test_morpho_adapter_charges_through_the_ratchet():
    """Morpho's threat model IS `persistence_avg_cc` — the equation rate-centered dropped as
    a forecast, kept as a description of what an attacker can buy."""
    from adapters.morpho.adapter import MorphoAdapter

    ad = MorphoAdapter(network="mainnet", oracle="0x0", tenors_days=(30,),
                       market_id="0x" + "ab" * 32, settlement_gate=_gate_cfg())
    (ungated,) = MorphoAdapter(network="mainnet", oracle="0x0", tenors_days=(30,),
                               market_id="0x" + "ab" * 32).compute_quotes(_morpho_live())
    (q,) = ad.compute_quotes(_morpho_live())
    c = q.meta["settlement_gate"]
    # Additive: the calibrated premium is untouched underneath.
    assert q.up_premium_apy == pytest.approx(ungated.up_premium_apy + c["up"])
    assert q.lo_premium_apy == pytest.approx(ungated.lo_premium_apy + c["lo"])


def test_morpho_gate_without_totals_is_not_silently_skipped():
    from adapters.morpho.adapter import MorphoAdapter

    ad = MorphoAdapter(network="mainnet", oracle="0x0", tenors_days=(30,),
                       market_id="0x" + "ab" * 32, settlement_gate=_gate_cfg())
    with pytest.raises(RuntimeError, match="refusing to quote ungated"):
        ad.compute_quotes(_morpho_live(totals=None))


def test_morpho_settle_stays_in_cc_but_the_carry_is_converted():
    """The two bases, pinned directly. `avg_settle` is compared against the quote
    (the gate converts it once); the carry rates are differenced against
    the compound interest actually paid, so they convert at the source. Getting
    this backwards understates an attacker's cost — an undercharge — and only at
    the high manipulated rates, where it matters most."""
    import math

    from adapters.morpho.adapter import MorphoAdapter, _err_from_util
    from adapters.morpho.persistence import persistence_avg_cc

    tgt_cc, u = 0.0413, 0.99
    rm = MorphoAdapter._rate_model(365, tgt_cc, fee=0.0)
    cc = persistence_avg_cc(tgt_cc, _err_from_util(u), 1.0)

    # A FULL-TERM hold, so this reproduces the pre-(u,H) values exactly: the hold
    # is the boundary case, not a separate branch.
    assert rm.avg_settle(u, 1.0, u) == pytest.approx(cc)            # left in CC
    assert rm.avg_borrow(u, 1.0) == pytest.approx(math.expm1(cc))   # converted
    assert rm.avg_supply(u, 1.0) == pytest.approx(math.expm1(cc * u))
    assert rm.avg_borrow(u, 1.0) > cc * 1.05   # the bases really do diverge here
    assert rm.cc_to_rate(cc) == pytest.approx(math.expm1(cc))


def test_morpho_market_fee_lowers_the_supply_carry():
    """Read live, not assumed 0: a fee'd market pays suppliers less, so crashing it
    costs the attacker MORE and the crash-side charge should fall accordingly."""
    from adapters.morpho.adapter import MorphoAdapter

    free = MorphoAdapter._rate_model(30, 0.0413, fee=0.0)
    fee_d = MorphoAdapter._rate_model(30, 0.0413, fee=0.25)
    h = 30 / 365.0
    assert fee_d.avg_supply(0.9, h) < free.avg_supply(0.9, h)
    assert fee_d.avg_borrow(0.9, h) == pytest.approx(free.avg_borrow(0.9, h))


def test_surcharge_is_additive_not_a_replacement():
    """Composed onto the calibrated premium, never instead of it — the premium is
    fitted to pay LPs for rate risk and the gate does not do that job."""
    gate = {"swap_core": CORE, "mode": "enforce", "token_decimals": 6,
            "cost_multiplier": 1.0, "kairos_markets": {}}
    pools = {"fixed": PoolGroup({30: _pool(spot=5e7, seasoned=5e7)}),
             "floating": PoolGroup({})}
    (q,) = _apply(gate, pools)
    assert q.up_premium_apy > 0.01
    assert q.lo_premium_apy > 0.008          # floating pool missing → full-edge charge
    assert q.meta["tenor_days"] == 30        # the model's own meta survives


# ── observe mode: run the model, record it, leave the quote alone ─────
#
# `enabled: false` returns None in config and the adapter never computes, so "off"
# produces no observation at all. Observe is the third state that lets the gate be
# watched against real pools before it moves a price. These pin that it is a
# reporting switch and nothing more.

def _observe_pools():
    return {"fixed": PoolGroup({30: _pool(spot=5e7, seasoned=5e7)}),
            "floating": PoolGroup({30: _pool(rate_type=1, spot=5e7, seasoned=5e7)})}


def test_observe_records_a_charge_without_applying_it():
    """The quote must be identical to an ungated one while the charge it WOULD have
    made is archived — otherwise there is nothing to review before enforcing."""
    (q,) = _apply({"swap_core": CORE, "mode": "observe", "token_decimals": 6,
                   "cost_multiplier": 1.0,
                   "kairos_markets": {}}, _observe_pools())
    c = q.meta["settlement_gate"]
    assert c["up"] > 0.0, "the model must actually run, not short-circuit"
    assert q.up_premium_apy == pytest.approx(0.01)     # untouched
    assert q.lo_premium_apy == pytest.approx(0.008)    # untouched
    assert c["mode"] == "observe"


def test_observe_and_enforce_compute_the_same_charge():
    """The mode may only change whether the number is applied. If it changed the
    number, an observation period would be measuring something we never ship."""
    def charge(mode):
        (q,) = _apply({"swap_core": CORE, "mode": mode, "token_decimals": 6,
                       "cost_multiplier": 1.0,
                       "kairos_markets": {}}, _observe_pools())
        return q.meta["settlement_gate"]["up"], q.meta["settlement_gate"]["lo"]

    assert charge("observe") == charge("enforce")


def test_the_archive_says_which_mode_produced_the_charge():
    """A recorded surcharge that does not say whether it was applied cannot be read
    back — the same tick means opposite things in the two modes."""
    for mode in ("observe", "enforce"):
        (q,) = _apply({"swap_core": CORE, "mode": mode, "token_decimals": 6,
                       "cost_multiplier": 1.0,
                       "kairos_markets": {}}, _observe_pools())
        assert q.meta["settlement_gate"]["mode"] == mode


def test_mode_defaults_to_enforce(monkeypatch):
    """An existing config with no `mode` key keeps exactly its current behaviour."""
    monkeypatch.setenv("SWAP_CORE_MAINNET", CORE)
    g = cfg_mod._settlement_gate(_gate_row(), "k", "mainnet", TENORS)
    assert g["mode"] == "enforce"


def test_observe_mode_resolves_through_config(monkeypatch):
    monkeypatch.setenv("SWAP_CORE_MAINNET", CORE)
    g = cfg_mod._settlement_gate(_gate_row(mode="observe"), "k", "mainnet", TENORS)
    assert g["mode"] == "observe"


def test_an_unknown_mode_fails_closed_at_import(monkeypatch):
    """A typo'd mode must not silently resolve to either behaviour — one of them
    posts a charge nobody reviewed, the other skips a defence someone thought was on."""
    monkeypatch.setenv("SWAP_CORE_MAINNET", CORE)
    with pytest.raises(ValueError, match="settlementGate.mode"):
        cfg_mod._settlement_gate(_gate_row(mode="warn"), "k", "mainnet", TENORS)


# ── the two rate bases ────────────────────────────────────────────────
#
# A market pair quotes off TWO oracles: BUY_FIXED gets the COMPOUNDED (bumped)
# quote, BUY_FLOATING the raw twin. `up` is a charged-basis delta, `lo` a CC one.
# The gate mixed them in three places and every test in this file still passed,
# because the fixtures above are single-basis and the gap is ~2bp at today's rates.
# These are the tests that fail on the old code.

def test_the_bid_is_rebuilt_from_the_raw_twin_not_the_bumped_base():
    """`lo` is a CC delta always, so the floating side's quote is `base_cc − lo`.
    Subtracting it from the compounded quote overstates the bid, and the crash edge
    inherits that error in full."""
    gate = {"swap_core": CORE, "mode": "enforce", "token_decimals": 6,
            "cost_multiplier": 1.0, "kairos_markets": {}}
    pools = {"fixed": PoolGroup({30: _pool(spot=5e7, seasoned=5e7)}),
             "floating": PoolGroup({30: _pool(rate_type=1, spot=5e7, seasoned=5e7)})}

    def crash(base, compounded):
        a = _StubAdapter(network="mainnet", oracle="", tenors_days=(30,),
                         settlement_gate=gate)
        (q,) = a.apply_settlement_gate(
            _QUOTES, pools=pools, base_by_tenor={30: base},
            base_compounded=compounded, underlying_supply=1e9,
            underlying_borrow=8.5e8, available_liquidity=1.5e8,
            rates_for=lambda d: _live_rates(),
        )
        return q.meta["settlement_gate"]["crash"]

    # Asserted as an EQUIVALENCE rather than on the edge: the scan reports the level
    # minimising break-even notional, so moving the bid moves which level wins and
    # the reported edge is not comparable across runs.
    inverted = crash(0.06, compounded=True)            # must invert the bump itself
    handed_raw = crash(_rate_to_cc(0.06, 30), False)   # same bid, supplied directly
    assert inverted == handed_raw, "a compounded quote was not taken back to CC"

    old = crash(0.06, compounded=False)                # the previous behaviour
    assert inverted != old, "the test cannot distinguish the bug from the fix"
    assert inverted["breakeven_notional"] > old["breakeven_notional"], \
        "the raw bid is lower, so a crash must need a LARGER position to pay"


def test_a_raw_oracle_leaves_both_sides_alone():
    """The conversion may only fire on a compounded quote. On a raw one the two
    bases coincide and nothing may move."""
    gate = {"swap_core": CORE, "mode": "enforce", "token_decimals": 6,
            "cost_multiplier": 1.0, "kairos_markets": {}}
    a = _StubAdapter(network="mainnet", oracle="", tenors_days=(30,),
                     settlement_gate=gate)
    (q,) = a.apply_settlement_gate(
        _QUOTES, pools={"fixed": PoolGroup({}), "floating": PoolGroup({})},
        base_by_tenor={30: 0.06}, base_compounded=False, underlying_supply=1e9,
        underlying_borrow=8.5e8, available_liquidity=1.5e8,
        rates_for=lambda d: _live_rates(),
    )
    c = q.meta["settlement_gate"]
    settle = _live_rates().avg_settle(c["crash"]["u"], c["crash"]["hold_fraction"] * 30 / 365,
                                     8.5e8 / 1e9)
    assert c["crash"]["edge"] == pytest.approx(0.052 - settle)


@pytest.mark.parametrize("side", ["borrow", "supply"])
def test_aave_converts_the_settle_rate_into_the_fixed_sides_basis(side):
    """Aave passed the IDENTITY here, comparing a CC realized rate against a bumped
    offer — an undercharge of the whole base-level bump (~2bp at 90d on a 4% base,
    321bp at 50%). Morpho always had it; Aave did not."""
    from data.aave_live import IRMParams
    from adapters.aave.adapter import AaveAdapter

    ad = AaveAdapter(network="mainnet", oracle="0x0", tenors_days=(30, 90),
                     side=side, market_id="0x" + "00" * 32)
    irm = IRMParams(u_kink=0.92, slope1=0.04, slope2=0.10, base_rate=0.0,
                    irm_address="0x0")
    for d in (30, 90):
        m = ad._rate_model(d, irm, rf=0.1)
        assert m.cc_to_rate(0.04) == pytest.approx(_cc_to_rate_ref(0.04, d))
        assert m.cc_to_rate(0.04) > 0.04, "the bump must actually be applied"
    # …and it is tenor-dependent, which the old single-model factory could not be.
    assert ad._rate_model(90, irm, rf=0.1).cc_to_rate(0.04) > \
        ad._rate_model(30, irm, rf=0.1).cc_to_rate(0.04)


def test_aave_carry_is_charged_basis_so_the_cost_is_exact():
    """In charged basis `X·(rate(u*) − rate(u0))·years` is EXACTLY the compound
    interest the attacker pays, because charged = (e^(r·t) − 1)/t. Leaving the carry
    in CC understates that cost — an undercharge, at exactly the high manipulated
    rates where the two bases diverge."""
    from data.aave_live import IRMParams
    from adapters.aave.adapter import AaveAdapter
    from models.risk_premium import borrow_rate

    ad = AaveAdapter(network="mainnet", oracle="0x0", tenors_days=(90,),
                     side="borrow", market_id="0x" + "00" * 32)
    irm = IRMParams(u_kink=0.92, slope1=0.04, slope2=0.10, base_rate=0.0,
                    irm_address="0x0")
    m = ad._rate_model(90, irm, rf=0.1)
    cc = borrow_rate(0.99, irm.u_kink, irm.base_rate, irm.slope1, irm.slope2)
    h = 90 / 365.0
    assert m.avg_borrow(0.99, h) == pytest.approx(_cc_to_rate_ref(cc, 90))
    assert m.avg_borrow(0.99, h) > cc
    # the SETTLE rate stays in CC — the gate bumps it itself, on one side only
    assert m.avg_settle(0.99, h, 0.99) == pytest.approx(cc)


# ── the protocol where the hold is NOT the whole term ─────────────────
#
# Morpho's anchor ratchets and does NOT spring back on release, so a short push buys a
# permanent elevation: the attacker pays for the days they hold and collects for the
# whole term. Pinning H = T under-charged this market by 2.9x at 90d and 16.4x at 365d
# (GATE.md §4a). These pin that the scan now finds it.

_M_TGT_CC = 0.0393                        # rateAtTarget, cbBTC/USDC-like
_M_S, _M_B = 304e6, 277e6                 # supply / borrow, u = 0.911 (above target)
_M_AL = _M_S - _M_B


def _morpho_worst(tenor_days, premium=0.0120):
    """The scan against a quote that already prices the HONEST drift — otherwise the
    market's own ratchet reads as an attack and every hold looks free."""
    from adapters.morpho.adapter import MorphoAdapter
    from models.settlement_gate import worst_settlement_edge

    m = MorphoAdapter._rate_model(tenor_days, _M_TGT_CC, fee=0.0)
    u0 = _M_B / _M_S
    offer = m.cc_to_rate(m.avg_settle(u0, tenor_days / 365.0, u0)) + premium
    return worst_settlement_edge(_M_S, _M_B, _M_AL, tenor_days, offer, -1.0,
                                 m.avg_settle, m.avg_borrow, m.avg_supply,
                                 m.cc_to_rate)["spike"]


def test_morpho_at_one_day_still_holds_for_the_whole_term():
    """Too little time for the anchor to move, so Morpho behaves like a fixed curve
    and the old assumption happens to be right. The boundary, not a special case."""
    assert _morpho_worst(1)["hold_fraction"] == pytest.approx(1.0)


@pytest.mark.parametrize("tenor", [60, 90, 180, 365])
def test_morpho_at_long_tenors_prefers_a_partial_hold(tenor):
    """The attacker stops paying carry long before the swap settles, and the ratcheted
    anchor keeps paying them. This is the case the old `days = tenor` call missed."""
    assert _morpho_worst(tenor)["hold_fraction"] < 0.75


@pytest.mark.parametrize("tenor", [90, 365])
def test_assuming_a_full_term_hold_would_understate_the_morpho_threat(tenor):
    """The regression this whole change exists to prevent: the scanned optimum must
    need materially LESS notional than the full-term hold at the same level."""
    w = _morpho_worst(tenor)
    from adapters.morpho.adapter import MorphoAdapter
    from models.settlement_gate import cost_to_hold, YEAR_DAYS

    m = MorphoAdapter._rate_model(tenor, _M_TGT_CC, fee=0.0)
    u0 = _M_B / _M_S
    offer = m.cc_to_rate(m.avg_settle(u0, tenor / 365.0, u0)) + 0.0120
    # the same level, but held for the whole term — what the gate used to assume
    full = cost_to_hold(_M_S, _M_B, _M_AL, w["u"], tenor,
                        m.avg_borrow, m.avg_supply)
    edge_full = m.cc_to_rate(m.avg_settle(w["u"], tenor / 365.0, u0)) - offer
    n_full = full["cost"] / (edge_full * tenor / YEAR_DAYS)
    assert w["breakeven_notional"] < n_full, "the scan found nothing the pin missed"


def test_a_fixed_curves_carry_ignores_the_hold_but_its_settle_dilutes():
    """The two windows, on the protocol where they are easiest to check. Aave's rate
    at a level is the same however long you stand there, so the carry rate does not
    move with the hold; the settlement AVERAGE does, by exactly H/T, because the rate
    snaps back the instant the attacker stops. Morpho breaks both halves — GATE.md §4a."""
    from data.aave_live import IRMParams
    from adapters.aave.adapter import AaveAdapter
    from models.risk_premium import borrow_rate

    ad = AaveAdapter(network="mainnet", oracle="0x0", tenors_days=(90,),
                     side="borrow", market_id="0x" + "00" * 32)
    irm = IRMParams(u_kink=0.92, slope1=0.04, slope2=0.10, base_rate=0.0,
                    irm_address="0x0")
    m = ad._rate_model(90, irm, rf=0.1)
    T, u, u0 = 90 / 365.0, 0.99, 0.90

    # carry: converted over the HOLD, so it moves with the hold only through the
    # basis conversion, never through the curve
    cc = borrow_rate(u, irm.u_kink, irm.base_rate, irm.slope1, irm.slope2)
    for frac in (0.25, 0.5, 1.0):
        assert m.avg_borrow(u, T * frac) == pytest.approx(
            _cc_to_rate_ref(cc, 90 * frac))

    # settle: the plain H/T dilution between the held level and the honest one
    cc0 = borrow_rate(u0, irm.u_kink, irm.base_rate, irm.slope1, irm.slope2)
    for frac in (0.0, 0.25, 0.5, 1.0):
        assert m.avg_settle(u, T * frac, u0) == pytest.approx(
            frac * cc + (1 - frac) * cc0)


# ── the budget's economic identity, across a HETEROGENEOUS group ──────
#
# The tests above pin the budget's shape. This pins the reason it is that shape:
# under the per-market rule, the attacker's total payoff across every market the
# ONE manipulation reaches lands exactly on the cost of the manipulation. Markets
# with different base rates, tenors, leverage and edges all in the same group.
#
# That was worth proving rather than asserting: the derivation factors YEAR/base
# out of a sum, which LOOKS like it needs a base rate common to the group — and the
# group deliberately mixes borrow markets with supply markets, which have different
# base rates. It cancels because each market's charge is expressed in its own base,
# and the per-market shares C·mult/(D·T) sum to exactly 1 by construction of D.

YEAR = 365.0
_GROUP = (
    # name        C          mult   T     base     edge
    ("borrow-30", 250_000.0, 1.0,   30,   0.0398,  0.0124),
    ("borrow-60", 400_000.0, 2.0,   60,   0.0398,  0.0131),
    ("borrow-90", 900_000.0, 1.0,   90,   0.0398,  0.0153),
    ("supply-30", 120_000.0, 1.0,   30,   0.0328,  0.0090),   # different base rate
    ("supply-90", 700_000.0, 4.0,   90,   0.0328,  0.0110),
)
_MANIPULATION_COST = 89_100.0          # paid ONCE, collected in all five


def _budget():
    return sum(C * mult / T for _n, C, mult, T, _b, _e in _GROUP)


def _charge_for(name, C, mult, T, base, edge, cost=_MANIPULATION_COST):
    return max(0.0, edge - base * cost / (_budget() * T))


def _payoff(cost=_MANIPULATION_COST, skip=(), p_scale=1.0):
    """Attacker's total take across the group under the rule the code applies.

    `skip` names markets that do NOT charge — an unenabled gate, or a market nobody
    declared. They still let the attacker open notional; they just do not defend.
    `p_scale` shaves every charge, to check the identity is tight rather than merely
    generous."""
    total = 0.0
    for name, C, mult, T, base, edge in _GROUP:
        p = 0.0 if name in skip else _charge_for(name, C, mult, T, base, edge, cost) * p_scale
        notional = C * mult * YEAR / (base * T)
        total += notional * (edge - p) * T / YEAR
    return total


def test_the_shares_of_one_manipulation_sum_to_exactly_one():
    D = _budget()
    shares = sum(C * mult / (D * T) for _n, C, mult, T, _b, _e in _GROUP)
    assert shares == pytest.approx(1.0, abs=1e-12)


def test_the_group_charge_zeroes_the_attacker_across_different_base_rates():
    """The identity, reconstructed rather than restated: five markets, two base
    rates, four leverage/tenor combinations, one manipulation. Total payoff must land
    exactly on the cost, so the attack nets zero."""
    assert _payoff() == pytest.approx(_MANIPULATION_COST, rel=1e-12)


def test_shaving_the_group_charge_by_a_hair_lets_the_attack_pay():
    """Guards the test above against passing on a charge that is merely large."""
    assert _payoff(p_scale=0.99) > _MANIPULATION_COST


def test_a_market_that_does_not_charge_leaks_exactly_what_it_would_have_charged():
    """THE OPERATIONAL RISK, and the reason group membership is a config invariant.
    The shares sum to one only if EVERY market in the group applies the rule. One
    with its gate off — or live on-chain but in nobody's `group_markets` — still lets
    the attacker open notional while defending none of it. The attacker keeps exactly
    the charge that market would have made, and the attack goes profitable.

    Nothing validates this today; see `review/GATE.md` §8."""
    for name, C, mult, T, base, edge in _GROUP:
        leaked = _payoff(skip=(name,))
        assert leaked > _MANIPULATION_COST, name          # the attack now pays
        notional = C * mult * YEAR / (base * T)
        would_have_charged = notional * _charge_for(name, C, mult, T, base, edge) * T / YEAR
        assert (leaked - _MANIPULATION_COST) == pytest.approx(
            would_have_charged, rel=1e-9), name


# ── group membership is a CROSS-ROW invariant ─────────────────────────
#
# `_settlement_gate` sees one row at a time and cannot check this. The tests above
# show what it costs when it is wrong: the attacker keeps exactly the charge the
# missing market would have made.

RESERVE = "0x" + "de" * 20          # one Aave reserve, shared by borrow and supply


def _row(key, quoted, group, gated=True, market_id=RESERVE):
    """One config row. `market_id` is the UNDERLYING pool (an Aave reserve address),
    shared by default — the borrow and supply rows of one reserve, which is the shape
    the cross-row invariant exists for."""
    return {"key": key, "market": "aave", "network": "mainnet", "marketId": market_id,
            "settlement_gate": ({
                "kairos_markets": {"fixed": quoted, "floating": {}},
                "group_markets": {"fixed": tuple(group), "floating": ()},
            } if gated else None)}


A1, A2, B1 = "0x" + "aa" * 32, "0x" + "ab" * 32, "0x" + "bb" * 32


def test_a_consistent_pair_of_groups_passes():
    """Each row quotes its own markets and counts the other's. Shares sum to 1."""
    cfg_mod._validate_gate_groups([
        _row("borrow", {30: A1, 60: A2}, [B1]),
        _row("supply", {30: B1}, [A1, A2]),
    ])


def test_a_group_id_nobody_quotes_raises():
    """It would open attacker notional while defending none of it."""
    with pytest.raises(ValueError, match="no active gated market quotes it"):
        cfg_mod._validate_gate_groups([
            _row("borrow", {30: A1}, [B1]),
            _row("supply", {30: B1}, [A1], gated=False),
        ])


def test_one_sided_group_declarations_raise():
    """`borrow` counts `supply`'s market but `supply` does not count `borrow`'s, so
    the two compute different budgets and the shares stop summing to 1."""
    with pytest.raises(ValueError, match="different budgets"):
        cfg_mod._validate_gate_groups([
            _row("borrow", {30: A1, 60: A2}, [B1]),
            _row("supply", {30: B1}, [A1]),          # A2 missing
        ])


def test_a_lone_gated_market_needs_no_group():
    """One market cannot be inconsistent with anyone — and the shipped config is
    this case until a second market is enabled."""
    cfg_mod._validate_gate_groups([_row("borrow", {30: A1}, [])])
    cfg_mod._validate_gate_groups([])


def test_the_shipped_config_passes_its_own_invariant():
    import schedules
    from handler import _resolve_entry

    root = Path(__file__).resolve().parent.parent / "deploy"
    for f in sorted(root.glob("schedules.*.json")):
        gated = []
        for ch in schedules.chains(schedules.load(f)):
            for raw in ch["entries"]:
                e = _resolve_entry(ch["network"], raw)
                if e["settlement_gate"]:
                    gated.append(e)
        cfg_mod._validate_gate_groups(gated)


# ── …and the case reachability cannot see: rows that name NOBODY ──────
#
# An empty `group_markets` is what a fresh config row ships with, so the failure
# mode is "we forgot", not "we got it wrong". Two rows on one Aave reserve compute
# half the budget each and the attacker keeps one whole manipulation cost.

def test_two_rows_on_one_reserve_that_ignore_each_other_raise():
    with pytest.raises(ValueError, match="silently halves the charge"):
        cfg_mod._validate_gate_groups([
            _row("borrow", {30: A1}, []),
            _row("supply", {30: B1}, []),
        ])


def test_naming_the_peer_satisfies_it():
    cfg_mod._validate_gate_groups([
        _row("borrow", {30: A1}, [B1]),
        _row("supply", {30: B1}, [A1]),
    ])


def test_the_error_names_the_ids_that_are_missing():
    """Actionable, because the fix is to paste them into `group_markets`. Both of the
    peer's tenors are named, not just the first one found."""
    with pytest.raises(ValueError, match=A2):
        cfg_mod._validate_gate_groups([
            _row("borrow", {30: B1}, []),
            _row("supply", {30: A1, 60: A2}, []),
        ])


def test_rows_on_DIFFERENT_underlyings_are_not_required_to_pair():
    """Aave USDC and Morpho cbBTC/USDC are separate pools — one manipulation of one
    does not reach the other, so pairing them would over-charge both."""
    cfg_mod._validate_gate_groups([
        _row("aave", {30: A1}, []),
        _row("morpho", {30: B1}, [], market_id="0x" + "cc" * 20),
    ])


def test_the_same_reserve_on_two_networks_is_two_groups():
    """Same asset, different chain: the utilizations are independent."""
    rows = [_row("mainnet", {30: A1}, []), _row("base", {30: B1}, [])]
    rows[1]["network"] = "base"
    cfg_mod._validate_gate_groups(rows)


def test_the_shipped_config_pins_every_gate_to_observe():
    """The launch decision (review/GATE.md §0) is to watch the gate against real pools
    before it moves a price. `mode` DEFAULTS TO ENFORCE in code, so leaving it unset
    would enforce the moment someone flips `enabled` at deploy — the decision has to
    live in the config, not only in a document. Changing this is a deliberate act."""
    for label, raw in _shipped_entries():
        g = raw.get("settlementGate")
        if g:
            assert g.get("mode") == "observe", label


# ── review findings, 2026-08-17 ───────────────────────────────────────
#
# Four holes an automated reviewer found on the draft PR that this suite did not.
# Each was silent, each under-charged or under-alerted, and each passed the whole
# suite before the fix — which is the only reason they survived this long.

def test_a_repeated_group_market_id_is_rejected(monkeypatch):
    """`test_a_market_in_both_lists_would_be_counted_twice` catches the id appearing
    in kairos_markets AND group_markets. It does not catch the id appearing twice
    inside group_markets, which double-counts in exactly the same way — and that one
    SHRINKS the surcharge, so it errs against the LP."""
    monkeypatch.setenv("SWAP_CORE_MAINNET", CORE)
    row = _gate_row()
    other = "0x" + "77" * 32
    row["group_markets"]["fixed"] = [other, other]
    with pytest.raises(ValueError, match="repeats"):
        cfg_mod._settlement_gate(row, "k", "mainnet", TENORS)


def test_a_repeated_group_market_id_is_rejected_in_any_casing(monkeypatch):
    """Kairos ids are bytes32 hex, so `0xAA…` and `0xaa…` are one market to the chain
    and two strings to Python. An exact-match duplicate check therefore misses a
    hand-authored config that mixes casing, and the id gets counted twice in the
    duration budget — the same silent under-charge the exact-match case guards."""
    monkeypatch.setenv("SWAP_CORE_MAINNET", CORE)
    row = _gate_row()
    other = "0x" + "77" * 32
    row["group_markets"]["fixed"] = [other, other.upper()]
    with pytest.raises(ValueError, match="repeats"):
        cfg_mod._settlement_gate(row, "k", "mainnet", TENORS)


def test_a_market_in_both_lists_is_rejected_in_any_casing(monkeypatch):
    """Same normalization, the cross-list half: quoted in kairos_markets and listed
    again in group_markets, differing only in case. `_validate_gate_groups` already
    compared case-folded; this per-row check did not, so the two disagreed about what
    counted as the same market."""
    monkeypatch.setenv("SWAP_CORE_MAINNET", CORE)
    row = _gate_row()
    row["group_markets"]["fixed"] = [FIXED_ID.upper()]
    with pytest.raises(ValueError, match="BOTH"):
        cfg_mod._settlement_gate(row, "k", "mainnet", TENORS)


def test_a_terminated_market_does_not_enlarge_the_budget():
    """A terminated market takes no new swaps, so an attacker cannot collect there.
    Counting it enlarges D, and a larger D means a smaller charge on every OTHER
    tenor — the market least attackable would subsidise the defence of the rest."""
    live = _pool(term_days=30)
    dead = KairosPool(market_id="0x" + "88" * 32, spot=1e6, seasoned=1e6, locked=0.0,
                      leverage_multiplier=1.0, swap_term_days=30, rate_type=0,
                      terminated=True)
    assert duration_weighted_collateral([live, dead]) == duration_weighted_collateral([live])
