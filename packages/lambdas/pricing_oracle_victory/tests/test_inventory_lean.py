"""Inventory lean — the arithmetic, the open-book read, the config, and the
composition onto a real Aave quote.

Two statements run through every test here: a market that did NOT opt in is
bit-identical to today (same objects out), and a market that did moves the pair
by exactly slope × state — price impact read off the book alone, in the direction
that brings the offsetting swap in, with no ceiling on the crowded side and a
clamp at zero on the empty one.
"""

import json
from pathlib import Path

import pytest
from eth_abi import decode as abi_decode, encode as abi_encode

import config as cfg_mod
import orchestrator
from adapter import ProtocolAdapter, Quote
from data.kairos_book import (
    SECONDS_IN_YEAR,
    KairosBook,
    _SEL_QUEUE_ENTRY,
    _SEL_QUEUE_STATE,
    _SEL_SWAP_POSITION,
    _SWAP_POSITION_TYPES,
    book_from_positions,
    decode_positions,
    decode_queue_entries,
    decode_queue_states,
    position_calls,
    queue_entry_calls,
    queue_state_calls,
    read_books,
)
from data.kairos_pool import KairosPool, PoolGroup
from models.inventory_lean import (
    LeanParams,
    book_state,
    capacity,
    lean_for_tenor,
    lean_size,
)
from monitoring.digest import summarise
from output.posting_policy import PostDecision

FIXED_ID = "0x" + "11" * 32
FLOAT_ID = "0x" + "22" * 32
CORE = "0x" + "33" * 20
NOW = 1_700_000_000
TERM_S = 30 * 86400


# ── the arithmetic ────────────────────────────────────────────────────

def test_lean_is_slope_times_state_with_no_ceiling():
    # 10 bp per 1% of the crowded pool: linear in the state, clamped only where
    # the state itself is (a locked book), so a locked book leans slope × 100.
    p = LeanParams()
    assert lean_size(0.0, p) == 0.0
    assert lean_size(0.01, p) == pytest.approx(0.0010)     # 1% sold → 10 bp
    assert lean_size(0.10, p) == pytest.approx(0.0100)     # 10% sold → 100 bp
    assert lean_size(0.85, p) == pytest.approx(0.0850)
    assert lean_size(1.0, p) == pytest.approx(0.1000)      # locked → 1,000 bp
    assert lean_size(1.7, p) == pytest.approx(0.1000)      # state clamped at lock


def test_lean_takes_the_configured_slope():
    p = LeanParams(slope_bp_per_pct=25.0)
    assert lean_size(0.04, p) == pytest.approx(0.0100)     # 4% × 25 bp = 100 bp
    assert lean_size(1.0, p) == pytest.approx(0.2500)


@pytest.mark.parametrize("bad", [0.0, -1.0, 50.01, 500.0, float("nan"), float("inf"), True])
def test_params_reject_an_illegal_slope(bad):
    with pytest.raises(ValueError):
        LeanParams(slope_bp_per_pct=bad)


def test_capacity_is_collateral_times_leverage_over_base_rate():
    # SwapFormulas.calculateLPCollateral: collateral = notional × rate × term / leverage,
    # so notional·years = collateral × leverage / rate.
    assert capacity(1_000.0, 10.0, 0.05) == pytest.approx(200_000.0)
    assert capacity(0.0, 10.0, 0.05) == 0.0
    assert capacity(1_000.0, 0.0, 0.05) == 0.0


def test_capacity_uses_the_contracts_effective_rate_below_one_bp():
    # SwapFormulas.effectiveRate floors |rate| at MIN_RATE = 1e-4, so a 1e-6 base
    # backs the same notional as a 1 bp base — not 100× more — and a zero or
    # negative base is a valid, bounded input, not a missing one.
    at_floor = capacity(1_000.0, 10.0, 1e-4)
    assert at_floor == pytest.approx(1_000.0 * 10.0 / 1e-4)
    assert capacity(1_000.0, 10.0, 1e-6) == at_floor
    assert capacity(1_000.0, 10.0, 0.0) == at_floor
    assert capacity(1_000.0, 10.0, -0.02) == capacity(1_000.0, 10.0, 0.02)
    assert capacity(1_000.0, 10.0, float("nan")) == 0.0


def test_state_is_net_over_the_crowded_pools_capacity():
    assert book_state(100.0, 20.0, 200.0, 50.0) == (pytest.approx(0.4), "fixed")
    assert book_state(20.0, 100.0, 200.0, 50.0) == (pytest.approx(-1.0), "floating")  # clamped
    assert book_state(50.0, 50.0, 200.0, 50.0) == (0.0, None)
    assert book_state(10.0, 0.0, 0.0, 50.0) == (1.0, "fixed")    # no capacity reads as locked


def test_lean_surcharges_the_crowded_side_and_discounts_the_empty_one():
    r = lean_for_tenor(state=0.05, crowded="fixed", params=LeanParams())
    assert r["slope_bp_per_pct"] == 10.0
    assert r["lean"] == pytest.approx(0.005)        # 5% sold × 10 bp = 50 bp
    assert r["up"] == pytest.approx(+0.005) and r["lo"] == pytest.approx(-0.005)
    r = lean_for_tenor(state=-0.05, crowded="floating", params=LeanParams())
    assert r["lean"] == pytest.approx(0.005)
    assert r["up"] == pytest.approx(-0.005) and r["lo"] == pytest.approx(+0.005)


def test_even_book_leans_nothing():
    r = lean_for_tenor(state=0.0, crowded=None, params=LeanParams())
    assert r == {"state": 0.0, "crowded": None, "slope_bp_per_pct": 10.0,
                 "lean": 0.0, "up": 0.0, "lo": 0.0}


def test_lean_rejects_a_bad_state_or_side():
    with pytest.raises(ValueError):
        lean_for_tenor(state=float("nan"), crowded="fixed", params=LeanParams())
    with pytest.raises(ValueError):
        lean_for_tenor(state=0.5, crowded="up", params=LeanParams())


# ── the open-book read ────────────────────────────────────────────────

def _position(*, market=FIXED_ID, settled=False, notional=1_000 * 10**6, entry=NOW - 10 * 86400):
    zero = "0x" + "00" * 20
    return abi_encode(_SWAP_POSITION_TYPES, [
        bytes.fromhex(market[2:]), zero, settled, False, 0, notional, 0, 0, entry, 0, 0, 0, 0, 0,
    ])


def _sid(i):
    return "0x" + f"{i:064x}"


def test_call_batches_use_swapcores_selectors():
    (c,) = queue_state_calls(CORE, [FIXED_ID])
    assert bytes.fromhex(c.data[2:])[:4] == _SEL_QUEUE_STATE
    assert abi_decode(["bytes32"], bytes.fromhex(c.data[2:])[4:])[0] == bytes.fromhex(FIXED_ID[2:])
    calls = queue_entry_calls(CORE, FIXED_ID, 3, 5)
    assert [abi_decode(["bytes32", "uint256"], bytes.fromhex(c.data[2:])[4:])[1] for c in calls] == [3, 4]
    assert all(bytes.fromhex(c.data[2:])[:4] == _SEL_QUEUE_ENTRY for c in calls)
    (c,) = position_calls(CORE, [_sid(7)])
    assert bytes.fromhex(c.data[2:])[:4] == _SEL_SWAP_POSITION
    assert queue_entry_calls(CORE, FIXED_ID, 5, 5) == []


def test_decoders_read_the_abi():
    assert decode_queue_states([abi_encode(["uint256", "uint256"], [5, 3])]) == [(5, 3)]
    with pytest.raises(ValueError):
        decode_queue_states([abi_encode(["uint256", "uint256"], [3, 5])])
    assert decode_queue_entries([abi_encode(["bytes32"], [bytes.fromhex(_sid(9)[2:])])]) == [_sid(9)]
    (p,) = decode_positions([_position(notional=5)])
    assert p[5] == 5


def test_book_weighs_open_swaps_by_notional_times_remaining_term():
    positions = decode_positions([
        _position(notional=1_000 * 10**6, entry=NOW - 10 * 86400),      # 20d left
        _position(notional=2_000 * 10**6, entry=NOW - 25 * 86400),      # 5d left
        _position(notional=9_000 * 10**6, settled=True),                # early-exited: out
        _position(notional=4_000 * 10**6, entry=NOW - 40 * 86400),      # past maturity: 0 weight
    ])
    b = book_from_positions(FIXED_ID, [_sid(i) for i in range(4)], positions,
                            queue_length=4, pointer=0, term_s=TERM_S, now_ts=NOW, token_decimals=6)
    assert b.open_count == 3
    assert b.open_notional == pytest.approx(7_000.0)
    assert b.notional_years == pytest.approx(
        (1_000 * 20 * 86400 + 2_000 * 5 * 86400) / SECONDS_IN_YEAR)
    assert b.swaps[0].maturity_ts == NOW - 10 * 86400 + TERM_S


def test_a_position_on_another_market_raises():
    with pytest.raises(ValueError, match="disagree"):
        book_from_positions(FIXED_ID, [_sid(1)], decode_positions([_position(market=FLOAT_ID)]),
                            queue_length=1, pointer=0, term_s=TERM_S, now_ts=NOW, token_decimals=6)


class _Core:
    """A SwapCore that answers the three getters off a scripted book: {market:
    (queue, pointer, {swapId: position bytes})}. Records every batch so the test
    can pin the round trips."""

    def __init__(self, books):
        self.books = books
        self.batches = []

    def run(self, calls):
        self.batches.append(len(calls))
        out = []
        for c in calls:
            raw = bytes.fromhex(c.data[2:])
            sel, args = raw[:4], raw[4:]
            if sel == _SEL_QUEUE_STATE:
                (mid,) = abi_decode(["bytes32"], args)
                queue, pointer, _ = self.books["0x" + mid.hex()]
                out.append(abi_encode(["uint256", "uint256"], [len(queue), pointer]))
            elif sel == _SEL_QUEUE_ENTRY:
                mid, i = abi_decode(["bytes32", "uint256"], args)
                queue, _, _ = self.books["0x" + mid.hex()]
                out.append(abi_encode(["bytes32"], [bytes.fromhex(queue[i][2:])]))
            elif sel == _SEL_SWAP_POSITION:
                (sid,) = abi_decode(["bytes32"], args)
                for _, _, positions in self.books.values():
                    if "0x" + sid.hex() in positions:
                        out.append(positions["0x" + sid.hex()])
                        break
                else:
                    raise AssertionError("unknown swap")
            else:
                raise AssertionError("unexpected selector")
        return out


def test_read_books_is_three_round_trips_for_any_number_of_markets():
    core = _Core({
        FIXED_ID: ([_sid(1), _sid(2), _sid(3)], 1,
                   {_sid(2): _position(notional=100 * 10**6),
                    _sid(3): _position(notional=200 * 10**6, settled=True)}),
        FLOAT_ID: ([_sid(4)], 0, {_sid(4): _position(market=FLOAT_ID, notional=50 * 10**6)}),
    })
    books = read_books(core.run, CORE, {FIXED_ID: TERM_S, FLOAT_ID: TERM_S}, NOW, 6)
    assert core.batches == [2, 3, 3]                    # states, entries past the pointer, positions
    assert books[FIXED_ID].open_count == 1 and books[FIXED_ID].open_notional == pytest.approx(100.0)
    assert books[FIXED_ID].queue_length == 3 and books[FIXED_ID].pointer == 1
    assert books[FLOAT_ID].open_count == 1 and books[FLOAT_ID].open_notional == pytest.approx(50.0)


def test_read_books_on_settled_queues_issues_no_entry_or_position_calls():
    core = _Core({FIXED_ID: ([_sid(1)], 1, {}), FLOAT_ID: ([], 0, {})})
    books = read_books(core.run, CORE, {FIXED_ID: TERM_S, FLOAT_ID: TERM_S}, NOW, 6)
    assert core.batches == [2]
    assert books[FIXED_ID].notional_years == 0.0 and books[FLOAT_ID].open_count == 0


def test_read_books_with_no_markets_reads_nothing():
    assert read_books(lambda calls: pytest.fail("no call expected"), CORE, {}, NOW, 6) == {}


# ── the config ────────────────────────────────────────────────────────

TENORS = (1, 30, 90)
IDS = {"fixed": {"30": FIXED_ID, "90": FIXED_ID}, "floating": {"30": FLOAT_ID, "90": FLOAT_ID}}
GATE = {"swap_core": CORE, "mode": "observe", "token_decimals": 6, "cost_multiplier": 1.0,
        "kairos_markets": {"fixed": {1: FIXED_ID, 30: FIXED_ID, 90: FIXED_ID},
                           "floating": {1: FLOAT_ID, 30: FLOAT_ID, 90: FLOAT_ID}},
        "group_markets": {"fixed": [], "floating": []}}


def _lean_row(**over):
    row = {"enabled": True, "tenors": [30], "kairos_markets": IDS}
    row.update(over)
    return row


@pytest.fixture
def core_env(monkeypatch):
    monkeypatch.setenv("SWAP_CORE_MAINNET", CORE)


def test_no_block_means_no_lean(core_env):
    assert cfg_mod._inventory_lean(None, "k", "mainnet", TENORS) is None
    assert cfg_mod._inventory_lean({}, "k", "mainnet", TENORS) is None
    assert cfg_mod._inventory_lean(_lean_row(enabled=False), "k", "mainnet", TENORS) is None


def test_lean_stands_without_the_gate(core_env):
    lean = cfg_mod._inventory_lean(_lean_row(), "k", "mainnet", TENORS, gate=None)
    assert lean["kairos_markets"] == {"fixed": {30: FIXED_ID}, "floating": {30: FLOAT_ID}}


def test_lean_needs_swap_core(monkeypatch):
    monkeypatch.delenv("SWAP_CORE_MAINNET", raising=False)
    with pytest.raises(ValueError, match="SWAP_CORE_MAINNET"):
        cfg_mod._inventory_lean(_lean_row(), "k", "mainnet", TENORS)


def test_lean_refuses_the_signal_engine(core_env):
    with pytest.raises(ValueError, match="signal"):
        cfg_mod._inventory_lean(_lean_row(), "k", "mainnet", TENORS, engine="signal")


@pytest.mark.parametrize("tenors", [None, [], [60], [1], ["30"], [30, 30]])
def test_lean_tenors_must_be_quoted_term_tenors(core_env, tenors):
    with pytest.raises(ValueError):
        cfg_mod._inventory_lean(_lean_row(tenors=tenors), "k", "mainnet", TENORS)


def test_lean_tenor_needs_both_markets(core_env):
    with pytest.raises(ValueError, match="floating id for tenor 30d"):
        cfg_mod._inventory_lean(_lean_row(kairos_markets={"fixed": {"30": FIXED_ID}}),
                                "k", "mainnet", TENORS)
    with pytest.raises(ValueError, match="fixed id for tenor 90d"):
        cfg_mod._inventory_lean(_lean_row(tenors=[30, 90], kairos_markets={
            "fixed": {"30": FIXED_ID}, "floating": {"30": FLOAT_ID, "90": FLOAT_ID}}),
            "k", "mainnet", TENORS)


def test_lean_rejects_the_same_market_on_both_sides(core_env):
    with pytest.raises(ValueError, match="both sides"):
        cfg_mod._inventory_lean(_lean_row(kairos_markets={
            "fixed": {"30": FIXED_ID}, "floating": {"30": FIXED_ID.upper()}}),
            "k", "mainnet", TENORS)


def test_lean_ids_must_agree_with_the_gates(core_env):
    assert cfg_mod._inventory_lean(_lean_row(), "k", "mainnet", TENORS, gate=GATE) is not None
    swapped = {"fixed": {"30": FLOAT_ID}, "floating": {"30": FIXED_ID}}
    with pytest.raises(ValueError, match="must agree"):
        cfg_mod._inventory_lean(_lean_row(kairos_markets=swapped), "k", "mainnet", TENORS, gate=GATE)


def test_lean_rejects_a_bad_mode_a_bad_slope_and_the_old_ladder_keys(core_env):
    with pytest.raises(ValueError, match="mode"):
        cfg_mod._inventory_lean(_lean_row(mode="on"), "k", "mainnet", TENORS)
    for bad in (0, -5, 500, "ten"):
        with pytest.raises(ValueError):
            cfg_mod._inventory_lean(_lean_row(slopeBpPerPct=bad), "k", "mainnet", TENORS)
    # A schedule still carrying the width-fraction ladder fails at build.
    for stale in ({"kink": 0.85}, {"fractionAtKink": 0.5}, {"fractionAtLock": 1.0}):
        with pytest.raises(ValueError, match="slopeBpPerPct"):
            cfg_mod._inventory_lean(_lean_row(**stale), "k", "mainnet", TENORS)


def test_lean_resolves_with_enforce_and_the_default_slope(core_env):
    lean = cfg_mod._inventory_lean(_lean_row(tenors=[90, 30]), "k", "mainnet", TENORS)
    assert lean == {"swap_core": CORE, "mode": "enforce", "token_decimals": 6,
                    "tenors": (90, 30),
                    "kairos_markets": {"fixed": {90: FIXED_ID, 30: FIXED_ID},
                                       "floating": {90: FLOAT_ID, 30: FLOAT_ID}},
                    "params": {"slope_bp_per_pct": 10.0}}
    lean = cfg_mod._inventory_lean(_lean_row(mode="Observe", slopeBpPerPct=25),
                                   "k", "mainnet", TENORS)
    assert lean["mode"] == "observe"
    assert lean["params"] == {"slope_bp_per_pct": 25.0}


def test_shipped_lean_blocks_enforce_at_slope_2(core_env):
    """Every shipped lean block builds, names a distinct pair per tenor, and
    enforces at slope 2 on the three term tenors. Enforced ahead of the buy
    rate limit on mainnet, decided 2026-11-03: the pools are small enough that
    the most a buyer can take at one posted price is the pool itself. Slope 2,
    decided 2026-11-04: under the audited contracts the empty side stops at
    zero premium, so the lean protects a tilted book rather than attracting
    the offsetting trade; one 25% bite moves the pair 50bp, inside the width."""
    root = Path(__file__).resolve().parent.parent / "deploy"
    seen = 0
    for f in sorted(root.glob("schedules.*.json")):
        for net, ch in json.loads(f.read_text())["chains"].items():
            for raw in ch.get("oracles") or []:
                blk = raw.get("inventoryLean") or {}
                if not blk.get("enabled", False):
                    continue
                seen += 1
                assert net == "mainnet", f"{f.name}:{net}"
                lean = cfg_mod._inventory_lean(blk, raw["modelKey"], net, raw["tenors"])
                assert lean["mode"] == "enforce", f"{f.name}:{raw['modelKey']}"
                assert lean["params"] == {"slope_bp_per_pct": 2.0}
                assert lean["tenors"] == (30, 60, 90)
                ids = [lean["kairos_markets"][side][t] for t in lean["tenors"] for side in ("fixed", "floating")]
                assert len(set(i.lower() for i in ids)) == 6, f"{f.name}:{raw['modelKey']} repeats an id"
    assert seen == 4            # USDC + USDT, prod + dev


# ── the composition, through the real Aave engine ─────────────────────

def _pool(market_id, rate_type, seasoned, leverage=10.0):
    return KairosPool(market_id=market_id, spot=seasoned, seasoned=seasoned, locked=0.0,
                      leverage_multiplier=leverage, swap_term_days=30, rate_type=rate_type,
                      terminated=False)


def _pair(fixed=1e6, floating=1e6):
    """The lean's own pair read: {tenor: {side: KairosPool}}."""
    return {30: {"fixed": _pool(FIXED_ID, 0, fixed), "floating": _pool(FLOAT_ID, 1, floating)}}


def _gate_pools(fixed=1e6, floating=1e6):
    return {"fixed": PoolGroup({30: _pool(FIXED_ID, 0, fixed)}),
            "floating": PoolGroup({30: _pool(FLOAT_ID, 1, floating)})}


def _book(market_id, notional_years, count=1):
    return KairosBook(market_id=market_id, queue_length=count, pointer=0, open_count=count,
                      open_notional=notional_years * 12.0, notional_years=notional_years)


def _books(fixed=0.0, floating=0.0):
    return {FIXED_ID: _book(FIXED_ID, fixed), FLOAT_ID: _book(FLOAT_ID, floating)}


def _lean_cfg(mode="enforce", **params):
    p = {"slope_bp_per_pct": 10.0, **params}
    return {"swap_core": CORE, "mode": mode, "token_decimals": 6, "tenors": (30,),
            "kairos_markets": {"fixed": {30: FIXED_ID}, "floating": {30: FLOAT_ID}}, "params": p}


def _aave(gate_mode=None, lean=None):
    """No gate unless `gate_mode` is given: the lean stands alone."""
    from adapters.aave.adapter import AaveAdapter
    gate = None if gate_mode is None else {
        **GATE, "mode": gate_mode,
        "kairos_markets": {"fixed": {30: FIXED_ID}, "floating": {30: FLOAT_ID}}}
    return AaveAdapter(network="mainnet", oracle="0x0", tenors_days=(30,),
                       market_id="0x" + "ab" * 20, settlement_gate=gate, inventory_lean=lean)


def _live(pair, books, base=0.05, gate_pools=None, base_compounded=False):
    from adapters.aave.adapter import AaveLiveState
    from data.aave_live import AavePoolConfig, IRMParams
    irm = IRMParams(u_kink=0.92, slope1=0.055, slope2=0.60, base_rate=0.0, irm_address="0x0")
    pool_cfg = AavePoolConfig(pool_revision=1, premium_to_protocol=0, premium_total=0,
                              reserve_factor=1000)
    return AaveLiveState(irm=irm, u_incept=0.80, pool_cfg=pool_cfg, base_by_tenor={30: base},
                         base_compounded=base_compounded,
                         samples=((1, 900_000_000 * 10**6, 100_000_000 * 10**6),),
                         kairos_pools=gate_pools or {}, kairos_lean_pools=pair, kairos_books=books)


def _width(q, side):
    return sum(q.meta["parts"][side]["width"].values())


def test_no_lean_is_a_literal_no_op():
    ad = _aave()
    quotes = ad.compute_quotes(_live({}, {}))
    assert ad.apply_inventory_lean(quotes, pools=_pair(), books={}, base_by_tenor={30: 0.05}) is quotes


def test_observe_records_the_state_without_moving_the_quote():
    # capacity = 1e6 × 10 / 0.05 = 2e8 notional·years; fixed book at 0.02 of it.
    books = _books(fixed=0.02 * 2e8, floating=0.0)
    (p,) = _aave().compute_quotes(_live({}, {}))
    (q,) = _aave(lean=_lean_cfg("observe")).compute_quotes(_live(_pair(), books))
    assert (q.up_premium_apy, q.lo_premium_apy) == (p.up_premium_apy, p.lo_premium_apy)
    il = q.meta["inventory_lean"]
    assert il["mode"] == "observe" and il["crowded"] == "fixed"
    assert il["state"] == pytest.approx(0.02) and il["slope_bp_per_pct"] == 10.0
    assert il["lean"] == pytest.approx(0.0020)           # 2% sold × 10 bp = 20 bp
    assert il["clamp"] == {"up": 0.0, "lo": 0.0}


def test_enforce_moves_the_pair_by_slope_times_state():
    books = _books(fixed=0.02 * 2e8, floating=0.0)
    (p,) = _aave().compute_quotes(_live({}, {}))
    (q,) = _aave(lean=_lean_cfg("enforce")).compute_quotes(_live(_pair(), books))
    lean = 0.0020
    assert p.lo_premium_apy > lean                        # the empty side is not clamped here
    assert q.up_premium_apy == pytest.approx(p.up_premium_apy + lean)
    assert q.lo_premium_apy == pytest.approx(p.lo_premium_apy - lean)
    # The spread is unchanged: the pair moved, it did not widen.
    assert q.up_premium_apy + q.lo_premium_apy == pytest.approx(p.up_premium_apy + p.lo_premium_apy)
    # Twice the state is twice the lean.
    (r,) = _aave(lean=_lean_cfg("enforce")).compute_quotes(_live(_pair(), _books(fixed=0.04 * 2e8)))
    assert r.up_premium_apy == pytest.approx(p.up_premium_apy + 2 * lean)


def test_the_lean_does_not_depend_on_the_widths():
    """The same book leans the same at any premium level: the slope reads the
    book, not the quote, so lowering the premium later leaves the lean alone."""
    books = _books(fixed=0.02 * 2e8, floating=0.0)
    (a,) = _aave(lean=_lean_cfg("observe")).compute_quotes(_live(_pair(), books))
    (b,) = _aave(lean=_lean_cfg("observe")).compute_quotes(_live(_pair(), books, base=0.05))
    (c,) = _aave(gate_mode="enforce", lean=_lean_cfg("observe")).compute_quotes(
        _live(_pair(), books, gate_pools=_gate_pools()))
    assert a.meta["inventory_lean"]["lean"] == b.meta["inventory_lean"]["lean"] \
        == c.meta["inventory_lean"]["lean"] == pytest.approx(0.0020)


def test_a_crowded_floating_pool_leans_the_other_way():
    books = _books(fixed=0.0, floating=0.02 * 2e8)
    (p,) = _aave().compute_quotes(_live({}, {}))
    (q,) = _aave(lean=_lean_cfg("enforce")).compute_quotes(_live(_pair(), books))
    lean = 0.0020
    assert q.meta["inventory_lean"]["crowded"] == "floating"
    assert q.up_premium_apy == pytest.approx(p.up_premium_apy - lean)
    assert q.lo_premium_apy == pytest.approx(p.lo_premium_apy + lean)


def test_the_crowded_side_has_no_ceiling_and_the_empty_side_clamps_at_zero():
    books = _books(fixed=5e8, floating=0.0)              # well past capacity: clamped to 1
    (p,) = _aave().compute_quotes(_live({}, {}))
    (q,) = _aave(lean=_lean_cfg("enforce")).compute_quotes(_live(_pair(), books))
    il = q.meta["inventory_lean"]
    assert il["state"] == 1.0 and il["lean"] == pytest.approx(0.10)   # slope × 100%
    # The crowded side carries the whole lean, well past the other side's width.
    assert q.up_premium_apy == pytest.approx(p.up_premium_apy + 0.10)
    assert q.up_premium_apy > p.up_premium_apy + p.lo_premium_apy
    # The empty side stops at zero and the clamp records what it gave back.
    assert q.lo_premium_apy == 0.0
    assert il["clamp"]["lo"] == pytest.approx(0.10 - p.lo_premium_apy)
    assert il["clamp"]["up"] == 0.0


def test_the_capacity_is_the_crowded_pools_own():
    """Only the crowded pool's depth sets the state; the empty pool's does not."""
    books = _books(fixed=0.85 * 2e8, floating=0.0)
    (a,) = _aave(lean=_lean_cfg("observe")).compute_quotes(_live(_pair(floating=1.0), books))
    (b,) = _aave(lean=_lean_cfg("observe")).compute_quotes(_live(_pair(floating=1e9), books))
    assert a.meta["inventory_lean"]["state"] == b.meta["inventory_lean"]["state"] == pytest.approx(0.85)
    (c,) = _aave(lean=_lean_cfg("observe")).compute_quotes(_live(_pair(fixed=2e6), books))
    assert c.meta["inventory_lean"]["state"] == pytest.approx(0.425)


def test_the_configured_slope_sets_the_impact():
    books = _books(fixed=0.02 * 2e8, floating=0.0)
    (q,) = _aave(lean=_lean_cfg("observe", slope_bp_per_pct=25.0)).compute_quotes(_live(_pair(), books))
    assert q.meta["inventory_lean"]["lean"] == pytest.approx(0.0050)   # 2% × 25 bp


def test_an_even_book_leans_nothing():
    books = _books(fixed=1e7, floating=1e7)
    (p,) = _aave().compute_quotes(_live({}, {}))
    (q,) = _aave(lean=_lean_cfg("enforce")).compute_quotes(_live(_pair(), books))
    assert (q.up_premium_apy, q.lo_premium_apy) == (p.up_premium_apy, p.lo_premium_apy)
    assert q.meta["inventory_lean"]["crowded"] is None


def test_a_tick_without_the_pair_posts_the_unleaned_quote_and_says_so():
    (p,) = _aave().compute_quotes(_live({}, {}))
    for pair, books in (({}, {}), (_pair(), {}), ({}, _books(fixed=1e7))):
        (q,) = _aave(lean=_lean_cfg("enforce")).compute_quotes(_live(pair, books))
        assert (q.up_premium_apy, q.lo_premium_apy) == (p.up_premium_apy, p.lo_premium_apy)
        assert q.meta["inventory_lean"]["skipped"] == "book_not_read"
        assert q.meta["inventory_lean"]["mode"] == "enforce"


def test_a_tick_without_a_base_rate_cannot_size_capacity():
    ad = _aave(lean=_lean_cfg("enforce"))
    (q,) = ad.compute_quotes(_live(_pair(), _books(fixed=1e7)))
    out = ad.apply_inventory_lean([q], pools=_pair(), books=_books(fixed=1e7), base_by_tenor={})
    assert out[0].meta["inventory_lean"]["skipped"] == "no_base_rate"


def test_a_zero_base_rate_still_leans_at_the_contracts_floor():
    # The contract backs notional at max(|rate|, 1e-4), so a zero base is a
    # readable state with a (large) finite capacity, not a skipped tick.
    ad = _aave(lean=_lean_cfg("enforce"))
    (q,) = ad.compute_quotes(_live(_pair(), _books(fixed=1e7)))
    out = ad.apply_inventory_lean([q], pools=_pair(), books=_books(fixed=1e7), base_by_tenor={30: 0.0})
    meta = out[0].meta["inventory_lean"]
    assert "skipped" not in meta
    assert meta["state"] == pytest.approx(
        1e7 / (_pair()[30]["fixed"].seasoned * _pair()[30]["fixed"].leverage_multiplier / 1e-4), abs=1e-9)


# ── the pair read, through SwapCore's getters ─────────────────────────

from data.kairos_pool import _MARKET_RETURN_TYPES, _SEL_MARKETS, _SEL_UTIL_ACC, _SEL_UTIL_WINDOW  # noqa: E402


def _market_response(*, total_collateral, term_days, rate_type, leverage=10 * 10**18):
    zero = "0x" + "00" * 20
    return abi_encode(_MARKET_RETURN_TYPES, [
        zero, zero, zero, leverage, int(term_days * 86400), rate_type, 0, True, b"\x00" * 32,
        (0, total_collateral, 0), 0, 0, 0, False, 0, 0, False, zero, 0, zero, False, 0,
    ])


class _SwapCore(_Core):
    """`_Core` plus the pool getters: {market: (collateral, term_days, rate_type)}."""

    def __init__(self, books, markets):
        super().__init__(books)
        self.markets = markets

    def run(self, calls):
        plain, out = [], {}
        for i, c in enumerate(calls):
            raw = bytes.fromhex(c.data[2:])
            sel, args = raw[:4], raw[4:]
            if sel == _SEL_UTIL_WINDOW:
                out[i] = abi_encode(["uint256"], [3600])
            elif sel == _SEL_MARKETS:
                (mid,) = abi_decode(["bytes32"], args)
                col, term, rt = self.markets["0x" + mid.hex()]
                out[i] = _market_response(total_collateral=col, term_days=term, rate_type=rt)
            elif sel == _SEL_UTIL_ACC:
                out[i] = abi_encode(["uint256", "uint64"], [0, 0])    # cold: seasons to spot
            else:
                plain.append((i, c))
        if plain:
            for (i, _), r in zip(plain, super().run([c for _, c in plain])):
                out[i] = r
        else:
            self.batches.append(len(calls))
        return [out[i] for i in range(len(calls))]


def test_read_kairos_lean_reads_the_pair_and_its_books_at_one_anchor():
    core = _SwapCore(
        books={FIXED_ID: ([_sid(1), _sid(2)], 1, {_sid(2): _position(notional=100 * 10**6)}),
               FLOAT_ID: ([], 0, {})},
        markets={FIXED_ID: (1_000 * 10**6, 30, 0), FLOAT_ID: (2_000 * 10**6, 30, 1)},
    )
    ad = _aave(lean=_lean_cfg())
    pools, books = ad.read_kairos_lean(core.run, NOW)
    assert core.batches == [5, 2, 1, 1]      # window + 2×(markets, utilAcc); states; entry; position
    assert pools[30]["fixed"].seasoned == pytest.approx(1_000.0)
    assert pools[30]["floating"].seasoned == pytest.approx(2_000.0)
    assert pools[30]["fixed"].leverage_multiplier == pytest.approx(10.0)
    assert books[FIXED_ID].open_count == 1 and books[FLOAT_ID].open_count == 0
    assert books[FIXED_ID].swaps[0].maturity_ts == NOW - 10 * 86400 + 30 * 86400


def test_read_kairos_lean_refuses_a_swapped_pair():
    """An id on the wrong side fails the read (and so leans 0) rather than
    weighing one pool's book as the other's."""
    core = _SwapCore(books={FIXED_ID: ([], 0, {}), FLOAT_ID: ([], 0, {})},
                     markets={FIXED_ID: (1, 30, 1), FLOAT_ID: (1, 30, 0)})
    with pytest.raises(ValueError, match="other side"):
        _aave(lean=_lean_cfg()).read_kairos_lean(core.run, NOW)


def test_a_market_without_a_lean_reads_no_pair():
    ad = _aave()
    assert ad.read_kairos_lean(lambda calls: pytest.fail("no call expected"), NOW) == ({}, {})


# ── the archive and the digest ────────────────────────────────────────

def test_the_archive_carries_the_lean_and_the_books():
    books = _books(fixed=0.85 * 2e8, floating=0.0)
    ad = _aave(lean=_lean_cfg("observe"))
    live = _live(_pair(), books)
    quotes = ad.compute_quotes(live)
    rec = orchestrator._archive_payload(ad, live, quotes, PostDecision(False, "no-op", 0.0, 0.0),
                                        dry_run=True, post_network="mainnet")
    (q,) = rec["quotes"]
    assert q["inventory_lean"]["mode"] == "observe" and q["inventory_lean"]["state"] == pytest.approx(0.85)
    assert rec["kairos_books"][FIXED_ID]["notional_years"] == pytest.approx(0.85 * 2e8)
    assert "swaps" not in rec["kairos_books"][FIXED_ID]
    json.dumps(rec, default=str)


def test_a_market_without_a_lean_archives_no_lean_fields():
    ad = _aave()
    live = _live({}, {})
    rec = orchestrator._archive_payload(ad, live, ad.compute_quotes(live),
                                        PostDecision(False, "no-op", 0.0, 0.0),
                                        dry_run=True, post_network="mainnet")
    assert "inventory_lean" not in rec["quotes"][0] and rec["kairos_books"] == {}


def test_the_digest_prints_one_lean_line_per_market():
    from datetime import timezone
    from monitoring.digest import _render_market
    ticks = [
        (NOW, {"quotes": [{"tenor_days": 30, "up_premium_apy": 0.01, "lo_premium_apy": 0.008,
                           "inventory_lean": {"state": 0.4, "lean": 0.0003, "mode": "observe"}}]}),
        (NOW + 900, {"quotes": [{"tenor_days": 30, "up_premium_apy": 0.01, "lo_premium_apy": 0.008,
                                 "inventory_lean": {"state": -0.2, "lean": 0.0001, "mode": "observe"}}]}),
    ]
    s = summarise("m", ticks)
    assert s["tenors"][30]["lean"] == {"state": -0.2, "state_abs_max": 0.4, "lean": 0.0001, "mode": "observe"}
    text = _render_market(s, timezone.utc)
    assert "lean: 30d -0.20 (|max| 0.40) 1.0bp observe" in text
    plain = summarise("m", [(NOW, {"quotes": [{"tenor_days": 30, "up_premium_apy": 0.01,
                                                "lo_premium_apy": 0.008}]})])
    assert "lean" not in plain["tenors"][30] and "lean:" not in _render_market(plain, timezone.utc)


def test_floating_capacity_is_sized_on_the_raw_rate_when_the_base_is_compounded():
    # SwapCore sizes LP collateral on each market's own quote: bumped on the fixed
    # market, raw CC on the floating one. A bumped base must be un-bumped for the
    # floating pool or its capacity is understated and its state overstated.
    from models.risk_premium import rate_to_cc
    base = 0.05
    books = _books(fixed=0.0, floating=0.85 * 1e6 * 10.0 / rate_to_cc(base, 30))
    (q,) = _aave(lean=_lean_cfg("observe")).compute_quotes(
        _live(_pair(), books, base=base, base_compounded=True))
    assert q.meta["inventory_lean"]["state"] == pytest.approx(-0.85, abs=1e-9)
    (q_raw,) = _aave(lean=_lean_cfg("observe")).compute_quotes(
        _live(_pair(), books, base=base, base_compounded=False))
    assert abs(q_raw.meta["inventory_lean"]["state"]) > 0.85   # raw basis: no un-bump, smaller capacity
