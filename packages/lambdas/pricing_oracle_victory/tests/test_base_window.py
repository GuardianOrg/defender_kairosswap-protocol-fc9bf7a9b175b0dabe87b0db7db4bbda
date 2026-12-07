"""Per-tenor baseRate window — which stretch of rate history a tenor's premium
is priced off.

The premium is added to a baseRate, and the utilization it is keyed off is
implied from the same averaged rate, so both must average over the same window.
Markets on one RiskRateOracle no longer share one: mainnet 30d strikes on the
12h ring, 60d/90d on the 24h ring. An entry declares the exceptions
(`baseWindowHours`), and those tenors are priced off a rate measured over their
own window. Everything undeclared behaves, and reads, exactly as before.

Both sides run through the same grouping, so every pricing and read test here
runs for the borrow adapter AND the supply adapter. Supply differs only in
which index the window is measured on (liquidityIndex), which map inverts it
(the supply map, with the live reserve factor) and which engine prices it.
"""

import math
from pathlib import Path

import pytest

import handler
from adapters.aave.adapter import AaveAdapter, AaveLiveState
from data.aave_live import SECONDS_IN_YEAR, AavePoolConfig, IRMParams, read_index_sample
from models.irm_transition import Curve, IrmTransition
from models.risk_premium import (
    borrow_rate,
    compute_risk_premiums,
    compute_supply_risk_premiums,
    load_premium_table,
    supply_rate,
)
from tests.helpers import index_samples_for

TABLE_PATH = Path(__file__).resolve().parents[1] / "models" / "premium_table_aave_mainnet_usdc.json"
U_KINK, R0, R1, R2 = 0.92, 0.0, 0.04, 0.10
RF = 0.10
TENORS = (1, 30, 60, 90, 180, 365)
WINDOWS = {60: 24, 90: 24}
# The supply market's shape: no 12h legacy, every calibrated tenor on 24h.
SUPPLY_TENORS = (30, 60, 90, 180, 365)
ALL_24H = {30: 24, 60: 24, 90: 24}
BPH = 300
POOL_CFG = AavePoolConfig(pool_revision=11, premium_to_protocol=10000,
                          premium_total=5, reserve_factor=int(RF * 10_000))


@pytest.fixture(params=["borrow", "supply"])
def side(request):
    return request.param


@pytest.fixture(scope="module")
def tables():
    return {s: load_premium_table(TABLE_PATH, side=s) for s in ("borrow", "supply")}


def _irm():
    return IRMParams(u_kink=U_KINK, slope1=R1, slope2=R2, base_rate=R0, irm_address="0x0")


def _adapter(windows=None, side="borrow", tenors=TENORS, **kw):
    return AaveAdapter(network="mainnet", oracle="0x0", market_id="0x" + "ab" * 20,
                       tenors_days=list(tenors), base_window_hours=windows, side=side, **kw)


def _far_end(samples, u, hours):
    """The index sample `hours` before the newest of `samples`, each index grown
    at its own side's rate for `u` — so the rate measured across that window
    inverts to `u` through either side's map."""
    block, liq, var, ts = max(samples, key=lambda s: s[0])
    dt = hours * 3600
    r_b = borrow_rate(u, U_KINK, R0, R1, R2)
    r_s = supply_rate(u, U_KINK, R0, R1, R2, RF)
    return (block - hours * BPH,
            int(liq / math.exp(r_s * dt / SECONDS_IN_YEAR)),
            int(var / math.exp(r_b * dt / SECONDS_IN_YEAR)),
            ts - dt)


def _live(u12, u24=None, **kw):
    samples = index_samples_for(u12, _irm(), rf=RF)
    ends = {24: _far_end(samples, u24, 24)} if u24 is not None else {}
    return AaveLiveState(irm=_irm(), u_incept=0.5, index_samples=samples,
                         index_ends=ends, pool_cfg=POOL_CFG, **kw)


def _engine(u, tenors, table, side, transition=None):
    """{(tenor, side): premium} straight from the side's model at utilization `u`."""
    if side == "supply":
        quotes = compute_supply_risk_premiums(u_incept=u, u_kink=U_KINK, r0=R0, r1=R1, r2=R2,
                                              rf=RF, premium_table=table, tenors_days=tenors,
                                              transition=transition)
    else:
        quotes = compute_risk_premiums(u_incept=u, u_kink=U_KINK, r1=R1, r2=R2,
                                       premium_table=table, tenors_days=tenors,
                                       transition=transition)
    out = {}
    for q in quotes:
        out[q["tenor_days"], "up"] = q["up_premium_apy"]
        out[q["tenor_days"], "lo"] = q["lo_premium_apy"]
    return out


def _quoted(adapter, live):
    out = {}
    for q in adapter.compute_quotes(live):
        out[q.tenor_days, "up"] = q.up_premium_apy
        out[q.tenor_days, "lo"] = q.lo_premium_apy
    return out


# ── which window a tenor takes ────────────────────────────────────────

def test_every_tenor_defaults_to_the_twelve_hour_window(side):
    a = _adapter(side=side)
    assert {t: a.window_hours(t) for t in TENORS} == dict.fromkeys(TENORS, 12)
    assert a._extra_windows() == []


def test_declared_tenors_take_their_window_and_prior_priced_tenors_follow_the_anchor(side):
    """180d/365d are priced off the 90d cells, so they take 90d's window too —
    otherwise cells read at one state would be looked up with another."""
    a = _adapter(WINDOWS, side=side)
    assert {t: a.window_hours(t) for t in TENORS} == {
        1: 12, 30: 12, 60: 24, 90: 24, 180: 24, 365: 24,
    }
    assert a._extra_windows() == [24]


def test_an_entry_can_put_every_tenor_on_one_declared_window(side):
    """The supply market's shape: no tenor left on the default, so the default
    window is never read or priced."""
    a = _adapter(ALL_24H, side=side, tenors=SUPPLY_TENORS)
    assert {t: a.window_hours(t) for t in SUPPLY_TENORS} == dict.fromkeys(SUPPLY_TENORS, 24)
    assert a._extra_windows() == [24]


@pytest.mark.parametrize("windows, kw, match", [
    ({60: 48}, {}, "expected one of"),
    ({7: 24}, {}, "not one of this entry's tenors"),
    ({180: 24}, {}, "90d anchor"),
    (WINDOWS, {"base_rate_oracle": "0x" + "cd" * 20}, "single window"),
])
def test_a_bad_declaration_fails_the_entry_at_build(side, windows, kw, match):
    with pytest.raises(ValueError, match=match):
        _adapter(windows, side=side, **kw)


def test_the_signal_engine_takes_no_window_declaration():
    with pytest.raises(ValueError, match="utilization engine only"):
        AaveAdapter(network="mainnet", oracle="0x0", market_id="0x" + "ab" * 20,
                    tenors_days=[1], engine="signal", base_window_hours={1: 24},
                    base_rate_oracle="0x" + "cd" * 20)


# ── pricing ───────────────────────────────────────────────────────────

def test_each_tenor_is_priced_off_the_rate_over_its_own_window(side, tables):
    """The whale's hour sits inside the 24h window and outside the 12h one: the
    two windows imply different utilizations, and each tenor must follow its own."""
    u12, u24 = 0.88, 0.93
    table = tables[side]
    got = _quoted(_adapter(WINDOWS, side=side), _live(u12, u24))
    want = {**_engine(u12, [1, 30], table, side), **_engine(u24, [60, 90, 180, 365], table, side)}
    assert got == pytest.approx(want, rel=1e-9)
    assert got[60, "up"] != pytest.approx(_engine(u12, [60], table, side)[60, "up"], rel=1e-6)


def test_every_tenor_on_one_declared_window_prices_off_that_window_alone(side, tables):
    """With nothing on the default window, the 12h samples must not leak into any
    quote: every tenor follows the 24h state, and the 12h state is irrelevant."""
    u12, u24 = 0.88, 0.93
    a = _adapter(ALL_24H, side=side, tenors=SUPPLY_TENORS)
    got = _quoted(a, _live(u12, u24))
    assert got == pytest.approx(_engine(u24, SUPPLY_TENORS, tables[side], side), rel=1e-9)
    assert got == pytest.approx(_quoted(a, _live(0.80, u24)), rel=1e-12)
    assert [q.meta["base_window_hours"] for q in a.compute_quotes(_live(u12, u24))] == [24] * 5


def test_quotes_come_back_in_the_entrys_tenor_order(side):
    """The post sends one value per on-chain bucket, positionally."""
    quotes = _adapter(WINDOWS, side=side).compute_quotes(_live(0.88, 0.93))
    assert [q.tenor_days for q in quotes] == list(TENORS)
    assert [q.meta["base_window_hours"] for q in quotes] == [12, 12, 24, 24, 24, 24]


def test_an_entry_without_a_declaration_is_untouched_by_a_far_end_sample(side, tables):
    """Same quotes and the same meta keys as before windows existed."""
    a = _adapter(side=side)
    with_end, without = _live(0.88, 0.93), _live(0.88)
    assert _quoted(a, with_end) == _quoted(a, without)
    assert _quoted(a, without) == pytest.approx(_engine(0.88, TENORS, tables[side], side), rel=1e-9)
    assert all("base_window_hours" not in q.meta for q in a.compute_quotes(without))


def test_a_declared_window_without_its_far_end_refuses_to_quote(side):
    """No second route: the 12h rate must never stand in for the 24h one."""
    with pytest.raises(ValueError, match="no implied utilization"):
        _adapter(WINDOWS, side=side).compute_quotes(_live(0.88))


def test_a_curve_change_is_applied_per_window(side):
    """A change 18h ago is inside the 24h window and outside the 12h one, so only
    the 24h tenors are priced off the blended curve."""
    old = Curve(u_kink=0.90, r0=R0, r1=0.05, r2=R2)
    new = Curve(u_kink=U_KINK, r0=R0, r1=R1, r2=R2)
    tr = IrmTransition(old=old, new=new, w=0.75)
    live = _live(0.88, 0.88, transitions={24: tr})
    got = _quoted(_adapter(WINDOWS, side=side), live)
    plain = _quoted(_adapter(WINDOWS, side=side), _live(0.88, 0.88))
    for s in ("up", "lo"):
        assert got[30, s] == plain[30, s]
    assert (got[60, "up"], got[60, "lo"]) != (plain[60, "up"], plain[60, "lo"])


def test_a_reserve_factor_change_inside_the_window_reaches_only_the_supply_side(tables):
    """RF is not an IRM parameter but it is a rate parameter: a move inside the
    24h window must reach the 24h supply quotes (the stale-rich bid widens, and
    the state is re-inferred through the blended supply map) and leave the 12h
    group and the whole borrow side alone."""
    curve = Curve(u_kink=U_KINK, r0=R0, r1=R1, r2=R2)
    tr = IrmTransition(old=curve, new=curve, w=0.5, old_rf=0.05, new_rf=RF)
    for s in ("borrow", "supply"):
        got = _quoted(_adapter(WINDOWS, side=s), _live(0.88, 0.88, transitions={24: tr}))
        plain = _quoted(_adapter(WINDOWS, side=s), _live(0.88, 0.88))
        for k in ((30, "up"), (30, "lo")):
            assert got[k] == plain[k]                            # 12h group: no transition
        if s == "borrow":
            assert got == pytest.approx(plain, rel=1e-12)   # blended inverse, same curve
        else:
            assert got[60, "lo"] > plain[60, "lo"]              # RF rose: bid stale-rich


# ── reads ─────────────────────────────────────────────────────────────

def _stub_reads(monkeypatch, far_reads, transition_windows):
    class _Anchor:
        number, block_hash, timestamp = 21_000_000, "0xabc", 1_800_000_000

    class _Reader:
        label, anchor = "2-of-2", _Anchor()

        def __init__(self, *a, **kw):
            pass

        def run(self, calls):
            return [b""] * len(calls)

    class _U:
        u_incept, samples, head_block = 0.9, (), _Anchor.number
        index_samples = index_samples_for(0.9, _irm(), rf=RF)

    monkeypatch.setenv("RPC_QUORUM_MODE", "require")
    monkeypatch.setattr("adapters.aave.adapter.QuorumReader", _Reader)
    monkeypatch.setattr("adapters.aave.adapter.read_irm_params", lambda *a, **kw: _irm())
    monkeypatch.setattr("adapters.aave.adapter.read_pool_config", lambda *a, **kw: POOL_CFG)
    monkeypatch.setattr("adapters.aave.adapter.read_u_incept", lambda *a, **kw: _U())

    def _far(run, dp, asset, block):
        far_reads.append(block)
        return (block, 10**27, 10**27, 1)

    monkeypatch.setattr("adapters.aave.adapter.read_index_sample", _far)
    monkeypatch.setattr(
        AaveAdapter, "_detect_transition",
        lambda self, run, anchor, hours=12: transition_windows.append(hours),
    )
    return _Anchor.number


def test_a_declared_window_costs_one_read_at_its_far_end(side, monkeypatch):
    """One far-end read per window: the default's and the declared one's."""
    far_reads, checked = [], []
    anchor = _stub_reads(monkeypatch, far_reads, checked)
    a = _adapter(WINDOWS, side=side)
    live = a.fetch_live_state(will_write=True)
    bph = a._dep["blocks_per_hour"]
    assert far_reads == [anchor - 12 * bph, anchor - 24 * bph]
    assert sorted(checked) == [12, 24]
    assert set(live.index_ends) == {12, 24} and set(live.transitions) == {24}


def test_an_undeclared_entry_reads_only_the_default_windows_far_end(side, monkeypatch):
    """Every entry reads its window's far end, since the walk's oldest sample
    is an hour short of it; an undeclared entry reads nothing else."""
    far_reads, checked = [], []
    anchor = _stub_reads(monkeypatch, far_reads, checked)
    a = _adapter(side=side)
    live = a.fetch_live_state(will_write=True)
    assert far_reads == [anchor - 12 * a._dep["blocks_per_hour"]] and checked == [12]
    assert set(live.index_ends) == {12} and live.transitions == {}


def test_the_default_window_is_priced_off_its_own_far_end_not_the_walks_oldest_sample(side, tables):
    """The walk samples the anchor and the 11 hours before it. With a far-end
    sample at 12h, the state comes from that sample; without one (a hand-built
    state) it falls back to the walk's ends."""
    live = _live(0.88)
    a = _adapter(side=side)
    from_walk = _quoted(a, live)
    live.index_ends[12] = _far_end(live.index_samples, 0.87, 12)
    from_far_end = _quoted(a, live)
    assert from_far_end != from_walk
    assert from_walk == pytest.approx(_engine(0.88, TENORS, tables[side], side), rel=1e-9)


def test_the_far_end_read_decodes_the_same_tuple_the_walk_collects():
    from eth_abi import encode as abi_encode
    from data.aave_live import (_DP_RESERVE_DATA_TYPES, _LAST_UPDATE_TS_IDX,
                                _LIQUIDITY_INDEX_IDX, _VARIABLE_BORROW_INDEX_IDX)
    values = [0] * len(_DP_RESERVE_DATA_TYPES)
    values[_LIQUIDITY_INDEX_IDX], values[_VARIABLE_BORROW_INDEX_IDX] = 11, 22
    values[_LAST_UPDATE_TS_IDX] = 33
    seen = []

    def run(calls):
        seen.extend(calls)
        return [abi_encode(_DP_RESERVE_DATA_TYPES, values)]

    assert read_index_sample(run, "0x" + "11" * 20, "0x" + "ab" * 20, 777) == (777, 11, 22, 33)
    assert [c.block for c in seen] == [777]


# ── the entry field ───────────────────────────────────────────────────

MODEL_KEYS = {"borrow": "aaveUsdcBorrow", "supply": "aaveUsdcSupply"}


def _entry(side="borrow", **kw):
    return {"riskPremiumContract": "0x" + "12" * 20, "modelKey": MODEL_KEYS[side],
            "tenors": list(TENORS), **kw}


def test_the_handler_reads_json_string_keys_into_the_adapter(side):
    resolved = handler._resolve_entry("mainnet", _entry(side, baseWindowHours={"60": 24, "90": 24}))
    assert resolved["base_window_hours"] == WINDOWS
    built = handler._build_adapter(resolved)
    assert built.side == side
    assert built.window_hours(365) == 24


def test_an_entry_without_the_field_resolves_to_no_windows(side):
    assert handler._resolve_entry("mainnet", _entry(side))["base_window_hours"] == {}


@pytest.mark.parametrize("value, match", [
    ([60, 90], "must be an object"),
    ({"sixty": 24}, "not a tenor in days"),
    ({"60": 24.0}, "whole number of hours"),
    ({"60": True}, "whole number of hours"),
    ({"60": 48}, "expected one of"),
    ({"180": 24}, "90d anchor"),
])
def test_a_malformed_field_fails_validation_before_any_rpc(side, value, match):
    with pytest.raises(ValueError, match=match):
        handler._resolve_entry("mainnet", _entry(side, baseWindowHours=value))


def test_the_one_day_signal_entry_rejects_the_field():
    with pytest.raises(ValueError, match="utilization engine only"):
        handler._resolve_entry("mainnet", {
            "riskPremiumContract": "0x" + "12" * 20, "modelKey": "aaveUsdcBorrow1d",
            "tenors": [1], "baseWindowHours": {"1": 24}, "baseRateOracle": "0x" + "cd" * 20,
        })
