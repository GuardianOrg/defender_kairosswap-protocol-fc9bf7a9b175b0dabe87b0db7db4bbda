"""MorphoBenchmarkAdapter — the runtime around the benchmark combiner.

Under test:
1. BLEND READ. The contract's member ids, caps and checkpoint weights decode from
   real ABI-encoded responses; an unsettled composite or invalid caps refuse.
2. REGISTRY + HANDLER. The benchmark model validates its members, resolves each
   member's market id on the chain, and builds the adapter through handler.ADAPTERS.
3. TICK. fetch_live_state reads every member through ONE executor, prices at the
   CONTRACT's checkpoint weights, refuses a chain whose members or caps differ
   from the registry, drops an exiled member and pages it.
4. GATE. One member at weight 1 reduces exactly to the single-market Morpho gate;
   with three members the charges are the sum of per-member charges.
5. ALERTS. Weight drift, stress floor open, exiled member.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from eth_abi import encode as abi_encode

import adapters.morpho.benchmark_adapter as mod
from adapter import Quote
from adapters.morpho.adapter import _anchor_mean_factor, _err_from_util, _f_curve, implied_util, load_premium_table
from adapters.morpho.benchmark import MarketLeg, compute_benchmark_premiums
from adapters.morpho.benchmark_adapter import (
    BenchmarkLiveState,
    BenchmarkMember,
    MorphoBenchmarkAdapter,
    WEIGHT_DRIFT_ALERT,
)
from data.morpho_blend_reads import BlendConfig, blend_config_calls, decode_blend_config
from data.morpho_reads import MarketTotals
from data.tenor_oracle import BaseQuote
from models.registry import MODELS, Member, Model
from tests.test_settlement_wiring import _both_pools, _gate_cfg

MODELS_DIR = Path(__file__).resolve().parents[1] / "models"
TABLES = {
    "cbbtc": MODELS_DIR / "premium_table_morpho_mainnet_cbbtc_usdc.json",
    "wbtc": MODELS_DIR / "premium_table_morpho_mainnet_wbtc_usdc.json",
    "wsteth": MODELS_DIR / "premium_table_morpho_mainnet_wsteth_usdc.json",
}
IDS = {
    "cbbtc": "0x" + "aa" * 32,
    "wbtc": "0x" + "bb" * 32,
    "wsteth": "0x" + "cc" * 32,
}
CAPS = {"cbbtc": None, "wbtc": 0.45, "wsteth": 0.15}
BLEND = "0x" + "1d" * 20
RING = "0x" + "2e" * 20
WAD = 10**18


def _members(keys=("cbbtc", "wbtc", "wsteth")):
    return [BenchmarkMember(key=k, market_id=IDS[k], table_path=TABLES[k], cap=CAPS[k]) for k in keys]


def _adapter(**over):
    kw = dict(network="mainnet", oracle="0x0", tenors_days=(30,), market_id=BLEND,
              members=_members(), base_rate_oracle=RING)
    kw.update(over)
    return MorphoBenchmarkAdapter(**kw)


def _blend(weights=(0.685, 0.262, 0.053), caps=(None, 0.45, 0.15), ids=None):
    return BlendConfig(market_ids=tuple(ids or (IDS["cbbtc"], IDS["wbtc"], IDS["wsteth"])),
                       caps=caps, checkpoint_weights=weights, stored_indices=(1, 1, 1))


# ── 1. blend read ─────────────────────────────────────────────────────────────

def _encode_blend(ids, cap1, cap2, weights):
    out = [abi_encode(["bytes32"], [bytes.fromhex(i[2:])]) for i in ids]
    out += [abi_encode(["uint64"], [int(cap1 * WAD)]), abi_encode(["uint64"], [int(cap2 * WAD)])]
    ws = [int(round(w * WAD)) for w in weights]
    ws[0] = WAD - sum(ws[1:])                      # the contract's exact remainder
    out += [abi_encode(["uint192", "uint64"], [10**27, w]) for w in ws]
    return out


def test_blend_config_decodes_real_abi():
    calls = blend_config_calls(BLEND)
    assert len(calls) == 8 and all(c.block is None for c in calls)   # pinned to the anchor
    cfg = decode_blend_config(_encode_blend(
        [IDS["cbbtc"], IDS["wbtc"], IDS["wsteth"]], 0.45, 0.15, (0.685, 0.262, 0.053)))
    assert cfg.market_ids == (IDS["cbbtc"], IDS["wbtc"], IDS["wsteth"])
    assert cfg.caps == (None, 0.45, 0.15)
    assert cfg.checkpoint_weights == pytest.approx((0.685, 0.262, 0.053))
    assert sum(cfg.checkpoint_weights) == pytest.approx(1.0, abs=1e-12)


def test_blend_config_refuses_unsettled_weights_and_bad_caps():
    resp = _encode_blend([IDS["cbbtc"], IDS["wbtc"], IDS["wsteth"]], 0.45, 0.15, (0.685, 0.262, 0.053))
    resp[5] = abi_encode(["uint192", "uint64"], [10**27, int(0.5 * WAD)])   # Σ ≠ 1
    with pytest.raises(RuntimeError, match="not 1"):
        decode_blend_config(resp)
    with pytest.raises(RuntimeError, match=">= 1"):
        decode_blend_config(_encode_blend([IDS["cbbtc"], IDS["wbtc"], IDS["wsteth"]],
                                          0.6, 0.45, (0.685, 0.262, 0.053)))


# ── 2. registry + handler ─────────────────────────────────────────────────────

def test_registry_benchmark_model_is_valid_and_loads_every_member_table():
    m = MODELS["morphoBenchmarkUsdcBorrow"]
    assert m.engine == "benchmark" and m.protocol == "morpho_benchmark"
    assert [x.key for x in m.members] == ["cbbtc", "wbtc", "wsteth"]
    assert m.members[0].cap is None and (m.members[1].cap, m.members[2].cap) == (0.45, 0.15)
    for x in m.members:
        assert load_premium_table(x.table_path)["_by_tenor"]


@pytest.mark.parametrize("members, match", [
    ((), "at least two"),
    ((Member("a", "x", TABLES["cbbtc"], 0.45), Member("b", "y", TABLES["wbtc"], None)), "listed first"),
    ((Member("a", "x", TABLES["cbbtc"], None), Member("b", "y", TABLES["wbtc"], None)), "exactly one uncapped"),
    ((Member("a", "x", TABLES["cbbtc"], None), Member("b", "y", TABLES["wbtc"], 0.6),
      Member("c", "z", TABLES["wsteth"], 0.5)), "sum below 1"),
    ((Member("a", "x", TABLES["cbbtc"], None), Member("a", "y", TABLES["wbtc"], 0.4)), "duplicate"),
    ((Member("a", "x", TABLES["cbbtc"], None), Member("b", "y", TABLES["wbtc"].with_name("nope.json"), 0.4)), "missing"),
])
def test_registry_rejects_bad_benchmark_members(members, match):
    with pytest.raises((ValueError, FileNotFoundError), match=match):
        Model(key="x", protocol="morpho_benchmark", asset="benchmark-usdc", side="borrow",
              engine="benchmark", supported_tenors=(30,), members=members)


def test_handler_resolves_members_on_the_chain_and_builds_the_adapter(monkeypatch):
    import config
    import handler
    assets = dict(config.NETWORKS["mainnet"]["assets"])
    assets["benchmark-usdc"] = BLEND
    monkeypatch.setitem(config.NETWORKS["mainnet"], "assets", assets)
    entry = handler._resolve_entry("mainnet", {
        "riskPremiumContract": "0x" + "3f" * 20, "modelKey": "morphoBenchmarkUsdcBorrow",
        "tenors": [30], "baseRateOracle": RING,
    })
    assert entry["market"] == "morpho_benchmark" and entry["marketId"] == BLEND
    assert [m.key for m in entry["members"]] == ["cbbtc", "wbtc", "wsteth"]
    assert entry["members"][1].market_id == config.NETWORKS["mainnet"]["assets"]["wbtc-usdc"]
    ad = handler._build_adapter(entry)
    assert isinstance(ad, MorphoBenchmarkAdapter)
    assert ad.blend == BLEND and ad.base_rate_oracle == RING
    assert ad.name == "mainnet-morphoBenchmarkUsdcBorrow"


def test_adapter_constructor_validation():
    with pytest.raises(ValueError, match="marketId"):
        _adapter(market_id="")
    with pytest.raises(ValueError, match="member 0"):
        _adapter(members=list(reversed(_members())))
    with pytest.raises(ValueError, match="at least two"):
        _adapter(members=_members(("cbbtc",)))
    with pytest.raises(NotImplementedError, match="borrow"):
        _adapter(side="supply")


# ── 3. the tick ───────────────────────────────────────────────────────────────

class _Anchor:
    number, timestamp = 777, 1_800_000_000


class _FakeReader:
    def __init__(self, *a, **k):
        self.anchor, self.label = None, ""

    def run(self, calls):
        raise AssertionError("read_* are stubbed; run() not expected")


def _stub_reads(monkeypatch, *, blend=None, tgt=(0.045, 0.038, 0.052), u=(0.93, 0.90, 0.86),
                borrow=(6.85e8, 2.62e8, 0.53e8), base=None, mode="require"):
    """Stub every chain read; pin the reader; return the executor spy."""
    monkeypatch.setattr(mod, "rpc_quorum_mode", lambda *a, **k: mode)
    monkeypatch.setattr(mod, "QuorumReader", _FakeReader)
    runs = []

    def blend_read(run, addr):
        runs.append(run)
        # the first read pins the anchor, as the real reader does
        if isinstance(run.__self__ if hasattr(run, "__self__") else None, _FakeReader):
            run.__self__.anchor, run.__self__.label = _Anchor(), "2-of-2"
        assert addr == BLEND
        return blend or _blend()

    by_id = {IDS[k]: i for i, k in enumerate(("cbbtc", "wbtc", "wsteth"))}
    monkeypatch.setattr(mod, "read_blend_config", blend_read)
    monkeypatch.setattr(mod, "read_irm", lambda run, morpho, mid, expected_irm="": "0xIRM")
    monkeypatch.setattr(mod, "read_target_cc", lambda run, irm, mid: tgt[by_id[mid]])
    # A 24h TWAR that implies utilization u exactly: the realized window average
    # carries the anchor's drift over the window, which the inversion undoes.
    def twar(run, morpho, mid, anchor_block, anchor_ts, blocks_per_hour=300):
        i = by_id[mid]
        assert anchor_block == 777 and anchor_ts == _Anchor.timestamp
        e = _err_from_util(u[i])
        return tgt[i] * _f_curve(e) * _anchor_mean_factor(e, 24.0), 24 * 3600
    monkeypatch.setattr(mod, "read_twar_cc", twar)
    monkeypatch.setattr(mod, "read_market_totals",
                        lambda run, morpho, mid, dec: MarketTotals(
                            total_supply=borrow[by_id[mid]] / 0.9, total_borrow=borrow[by_id[mid]],
                            available_liquidity=borrow[by_id[mid]] / 9, fee=0.0))
    monkeypatch.setattr(mod, "read_base_rates",
                        lambda run, oracle, tenors: base or BaseQuote(by_tenor={30: 0.0417}, compounded=True))
    return runs


def test_tick_prices_at_the_contracts_checkpoint_weights(monkeypatch):
    _stub_reads(monkeypatch)
    ad = _adapter()
    live = ad.fetch_live_state(will_write=True)
    assert live.quorum == "2-of-2" and live.anchor_block == 777
    assert [l.key for l in live.legs] == ["cbbtc", "wbtc", "wsteth"]
    assert live.weights == pytest.approx((0.685, 0.262, 0.053))
    assert live.live_shares == pytest.approx((0.685, 0.262, 0.053), abs=1e-9)
    assert [l.cap for l in live.legs] == [None, 0.45, 0.15]
    # implied err round-trips the stubbed utilization exactly
    for l, uu in zip(live.legs, (0.93, 0.90, 0.86)):
        assert l.err == pytest.approx(_err_from_util(uu), abs=1e-9)
    (q,) = ad.compute_quotes(live)
    want = compute_benchmark_premiums(list(live.legs), live.base_by_tenor, (30,),
                                      base_compounded=True, weights=list(live.weights))[0]
    assert q.up_premium_apy == want["up"] and q.lo_premium_apy == want["lo"]
    assert q.meta["weights"] == dict(zip(("cbbtc", "wbtc", "wsteth"), live.weights))
    assert q.meta["live_shares"]["wbtc"] == pytest.approx(0.262, abs=1e-9)


def test_tick_uses_checkpoint_weights_not_live_shares(monkeypatch):
    """Live borrow says 60/30/10 but the last checkpoint stored 68.5/26.2/5.3: the
    quote is struck at the checkpoint (what settlement uses until the next poke)."""
    _stub_reads(monkeypatch, borrow=(6e8, 3e8, 1e8))
    live = _adapter().fetch_live_state()
    assert live.weights == pytest.approx((0.685, 0.262, 0.053))
    assert live.live_shares == pytest.approx((0.6, 0.3, 0.1))


def test_tick_refuses_when_chain_members_differ_from_the_registry(monkeypatch):
    _stub_reads(monkeypatch, blend=_blend(ids=(IDS["cbbtc"], IDS["wsteth"], IDS["wbtc"])))
    with pytest.raises(RuntimeError, match="differ from the registry"):
        _adapter().fetch_live_state()


def test_tick_refuses_when_chain_caps_differ_from_the_registry(monkeypatch):
    _stub_reads(monkeypatch, blend=_blend(caps=(None, 0.40, 0.15)))
    with pytest.raises(RuntimeError, match="cap on chain"):
        _adapter().fetch_live_state()


def test_exiled_member_is_dropped_and_paged(monkeypatch):
    _stub_reads(monkeypatch, blend=_blend(weights=(0.92, 0.0, 0.08)))
    ad = _adapter()
    live = ad.fetch_live_state()
    assert [l.key for l in live.legs] == ["cbbtc", "wsteth"]
    assert live.weights == pytest.approx((0.92, 0.08)) and live.exiled == ("wbtc",)
    quotes = ad.compute_quotes(live)
    kinds = {a.kind: a for a in ad.detect_anomalies(live, quotes)}
    assert "member_exiled" in kinds and kinds["member_exiled"].detail["member"] == "wbtc"
    assert quotes[0].meta["exiled"] == ["wbtc"]


def test_tick_fails_closed_without_the_ring_address():
    with pytest.raises(NotImplementedError, match="baseRate ring"):
        _adapter(base_rate_oracle=None).fetch_live_state()


def test_off_mode_pins_the_head_block(monkeypatch):
    _stub_reads(monkeypatch, mode="off")

    class _W3:
        class eth:
            @staticmethod
            def get_block(_):
                return {"number": 777, "timestamp": _Anchor.timestamp}
    monkeypatch.setattr(mod, "make_web3_with_fallback", lambda *a, **k: _W3())
    live = _adapter().fetch_live_state()
    assert live.quorum == "off" and live.anchor_block == 777


# ── 4. gate ───────────────────────────────────────────────────────────────────

def _live(ad, legs, weights, base=None, pools=None, totals=None):
    return BenchmarkLiveState(
        legs=tuple(legs), weights=tuple(weights), live_shares=tuple(weights),
        base_by_tenor=base or {30: 0.0417}, base_compounded=True,
        totals=totals if totals is not None else {
            l.key: MarketTotals(total_supply=5e8, total_borrow=4.5e8,
                                available_liquidity=5e7, fee=0.0) for l in legs},
        kairos_pools=pools if pools is not None else _both_pools(),
    )


def test_single_member_gate_reduces_to_the_morpho_gate():
    """One leg at weight 1, no cap: the benchmark's per-member gate IS the
    single-market Morpho gate — same charges, same composed quote."""
    from adapters.morpho.adapter import MorphoAdapter, MorphoLiveState
    tbl = load_premium_table(TABLES["cbbtc"])
    # The single-market adapter prices off the utilization IMPLIED by its base
    # quote (never the sampled mean); give the leg that same state.
    u_impl = implied_util({30: 0.0417}, 0.0413, base_compounded=True, tenors_days=(30,))
    leg = MarketLeg(key="cbbtc", err=_err_from_util(u_impl), tgt_cc=0.0413, borrow=4.5e8, table=tbl)
    bench = _adapter(members=[BenchmarkMember("cbbtc", IDS["cbbtc"], TABLES["cbbtc"], None),
                              BenchmarkMember("wbtc", IDS["wbtc"], TABLES["wbtc"], 0.45)],
                     settlement_gate=_gate_cfg())
    (qb,) = bench.compute_quotes(_live(bench, [leg], [1.0]))
    # The benchmark posts without the composition's minimum width and posted
    # kink anchor (not ported yet), so the single-market side runs with the
    # floor off; with it off the posted anchor is inert and the two agree.
    single = MorphoAdapter(network="mainnet", oracle="0x0", tenors_days=(30,),
                           market_id=IDS["cbbtc"], table_path=TABLES["cbbtc"],
                           settlement_gate=_gate_cfg(), min_width=0.0)
    (qs,) = single.compute_quotes(MorphoLiveState(
        u_incept=0.9039, tgt_cc=0.0413, base_by_tenor={30: 0.0417}, base_compounded=True,
        totals=MarketTotals(total_supply=5e8, total_borrow=4.5e8, available_liquidity=5e7, fee=0.0),
        kairos_pools=_both_pools()))
    cb, cs = qb.meta["settlement_gate"], qs.meta["settlement_gate"]
    assert cb["up"] == pytest.approx(cs["up"], rel=1e-9) and cb["lo"] == pytest.approx(cs["lo"], rel=1e-9)
    assert qb.up_premium_apy == pytest.approx(qs.up_premium_apy, rel=1e-9)
    assert qb.lo_premium_apy == pytest.approx(qs.lo_premium_apy, rel=1e-9)


def test_three_member_gate_is_the_sum_of_per_member_charges():
    ad = _adapter(settlement_gate=_gate_cfg())
    legs = [MarketLeg(key=k, err=_err_from_util(uu), tgt_cc=t, borrow=b,
                      table=load_premium_table(TABLES[k]), cap=CAPS[k])
            for k, uu, t, b in (("cbbtc", 0.93, 0.045, 6.85e8), ("wbtc", 0.97, 0.038, 2.62e8),
                                ("wsteth", 0.86, 0.052, 0.53e8))]
    (q,) = ad.compute_quotes(_live(ad, legs, (0.685, 0.262, 0.053)))
    c = q.meta["settlement_gate"]
    per = c["per_member"]
    assert set(per) == {"cbbtc", "wbtc", "wsteth"}
    assert c["up"] == pytest.approx(sum(per[k]["up"] for k in per))
    assert c["lo"] == pytest.approx(sum(per[k]["lo"] for k in per))
    assert c["mode"] == "enforce"
    ungated = _adapter().compute_quotes(_live(_adapter(), legs, (0.685, 0.262, 0.053)))[0]
    assert q.up_premium_apy == pytest.approx(ungated.up_premium_apy + c["up"])
    assert q.lo_premium_apy == pytest.approx(ungated.lo_premium_apy + c["lo"])


def test_gate_credits_the_premium_once_across_members():
    """Review P1. Each member is measured against ITS SHARE of the premium
    (checkpoint weight × premium over the honest benchmark settle), so the
    shares sum to the premium exactly once. Measured against the full quote,
    two members each moved a little less than the premium showed no edge while
    together leaving part of it uncovered."""
    from models.risk_premium import rate_to_cc
    from adapters.morpho.persistence import persistence_avg_cc
    ad = _adapter(settlement_gate=_gate_cfg())
    legs = [MarketLeg(key=k, err=_err_from_util(uu), tgt_cc=t, borrow=b,
                      table=load_premium_table(TABLES[k]), cap=CAPS[k])
            for k, uu, t, b in (("cbbtc", 0.93, 0.045, 6.85e8), ("wbtc", 0.95, 0.038, 2.62e8),
                                ("wsteth", 0.86, 0.052, 0.53e8))]
    w = (0.685, 0.262, 0.053)
    live = _live(ad, legs, w)
    seen = []
    real = ad.settlement_charges

    def spy(quotes, **kw):
        seen.append(quotes[0])
        return real(quotes, **kw)
    ad.settlement_charges = spy
    (q,) = ad.compute_quotes(live)
    base = live.base_by_tenor[30]
    base_cc = rate_to_cc(base, 30)
    # the benchmark quote the member quotes are shares of
    ungated = _adapter().compute_quotes(_live(_adapter(), legs, w))[0]
    offer_cc = rate_to_cc(base + ungated.up_premium_apy, 30)
    bid_cc = base_cc - ungated.lo_premium_apy
    honest = sum(wi * persistence_avg_cc(l.tgt_cc, l.err, 30 / 365) for wi, l in zip(w, legs))
    assert q.meta["settlement_gate"]["honest_cc"] == pytest.approx(honest)
    up_shares = [rate_to_cc(base + mq.up_premium_apy, 30) - honest for mq in seen]
    lo_shares = [honest - (base_cc - mq.lo_premium_apy) for mq in seen]
    for wi, up_i, lo_i in zip(w, up_shares, lo_shares):
        assert up_i == pytest.approx(wi * (offer_cc - honest), abs=1e-12)
        assert lo_i == pytest.approx(wi * (honest - bid_cc), abs=1e-12)
    assert sum(up_shares) == pytest.approx(offer_cc - honest, abs=1e-12)
    assert sum(lo_shares) == pytest.approx(honest - bid_cc, abs=1e-12)
    assert sum(m["premium_share"] for m in q.meta["settlement_gate"]["per_member"].values()) == pytest.approx(1.0)


def test_gate_stress_weights_sum_to_one_and_do_not_inflate_the_settle():
    """Review P2. Lifting a capped member to its cap lowers the absorber by the
    same amount; the absorber itself is never lifted. At the honest state the
    modelled benchmark settle is a convex combination of the members' honest
    paths — never above the highest of them."""
    from adapters.morpho.persistence import persistence_avg_cc
    ad = _adapter(settlement_gate=_gate_cfg())
    legs = [MarketLeg(key=k, err=_err_from_util(uu), tgt_cc=t, borrow=b,
                      table=load_premium_table(TABLES[k]), cap=CAPS[k])
            for k, uu, t, b in (("cbbtc", 0.93, 0.045, 6.85e8), ("wbtc", 0.95, 0.038, 2.62e8),
                                ("wsteth", 0.86, 0.052, 0.53e8))]
    w = (0.685, 0.262, 0.053)
    live = _live(ad, legs, w)
    models = {}
    real = ad._member_rate_model

    def spy(d, leg, fw, others, fee):
        rm = real(d, leg, fw, others, fee)
        models[leg.key] = (fw, others, rm)
        return rm
    ad._member_rate_model = spy
    (q,) = ad.compute_quotes(live)
    per = q.meta["settlement_gate"]["per_member"]
    assert per["wbtc"]["stress_weights"] == pytest.approx({"cbbtc": 0.685 - (0.45 - 0.262), "wbtc": 0.45, "wsteth": 0.053})
    assert per["wsteth"]["stress_weights"] == pytest.approx({"cbbtc": 0.685 - (0.15 - 0.053), "wbtc": 0.262, "wsteth": 0.15})
    assert per["cbbtc"]["stress_weights"] == pytest.approx(dict(zip(("cbbtc", "wbtc", "wsteth"), w)))
    for k in per:
        assert sum(per[k]["stress_weights"].values()) == pytest.approx(1.0)
    honest = {l.key: persistence_avg_cc(l.tgt_cc, l.err, 30 / 365) for l in legs}
    for k, (fw, others, rm) in models.items():
        leg = next(l for l in legs if l.key == k)
        u_h = _util_from_err_local(leg.err)
        settle_h = rm.avg_settle(u_h, 0.0, u_h)
        assert min(honest.values()) - 1e-12 <= settle_h <= max(honest.values()) + 1e-12
        assert settle_h == pytest.approx(fw * honest[k] + sum(wj * honest[l.key] for wj, l in others))


def _util_from_err_local(err):
    from adapters.morpho.adapter import _util_from_err
    return _util_from_err(err)


def test_gate_without_totals_is_not_silently_skipped():
    ad = _adapter(settlement_gate=_gate_cfg())
    legs = [MarketLeg(key="cbbtc", err=0.0, tgt_cc=0.045, borrow=1.0, table=load_premium_table(TABLES["cbbtc"]))]
    with pytest.raises(RuntimeError, match="refusing to quote ungated"):
        ad.compute_quotes(_live(ad, legs, [1.0], totals={}))


def test_member_rate_model_scales_the_attacked_member_by_its_floor_weight():
    """Attacking member m moves the benchmark settle by fw_m × m's own move; the
    other members sit on their honest persistence paths; carry is m's own."""
    from adapters.morpho.adapter import MorphoAdapter
    from adapters.morpho.persistence import persistence_avg_cc
    tbl = load_premium_table(TABLES["cbbtc"])
    m = MarketLeg(key="wbtc", err=0.2, tgt_cc=0.04, borrow=1.0, table=tbl, cap=0.45)
    o = MarketLeg(key="cbbtc", err=0.0, tgt_cc=0.05, borrow=1.0, table=tbl)
    rm = MorphoBenchmarkAdapter._member_rate_model(30, m, 0.45, [(0.55, o)], fee=0.0)
    own = MorphoAdapter._rate_model(30, 0.04, 0.0)
    t = 30 / 365
    assert rm.avg_settle(0.99, 10 / 365, 0.92) == pytest.approx(
        0.45 * own.avg_settle(0.99, 10 / 365, 0.92) + 0.55 * persistence_avg_cc(0.05, 0.0, t))
    assert rm.avg_borrow(0.99, 10 / 365) == own.avg_borrow(0.99, 10 / 365)


# ── 5. alerts ─────────────────────────────────────────────────────────────────

def test_weight_drift_pages_per_member_beyond_the_threshold():
    ad = _adapter()
    legs = [MarketLeg(key=k, err=0.0, tgt_cc=0.045, borrow=1.0, table=load_premium_table(TABLES[k]), cap=CAPS[k])
            for k in ("cbbtc", "wbtc", "wsteth")]
    live = BenchmarkLiveState(legs=tuple(legs), weights=(0.685, 0.262, 0.053),
                              live_shares=(0.60, 0.347, 0.053), base_by_tenor={30: 0.0417},
                              base_compounded=True)
    quotes = ad.compute_quotes(live)
    drift = [a for a in ad.detect_anomalies(live, quotes) if a.kind == "benchmark_weight_drift"]
    assert {a.detail["member"] for a in drift} == {"cbbtc", "wbtc"}
    assert all(abs(a.detail["checkpoint"] - a.detail["live"]) > WEIGHT_DRIFT_ALERT for a in drift)
    assert all(a.key == (a.detail["member"],) for a in drift)


def test_stress_floor_open_pages_the_member(monkeypatch):
    _stub_reads(monkeypatch, u=(0.90, 0.99, 0.90))
    ad = _adapter()
    live = ad.fetch_live_state()
    quotes = ad.compute_quotes(live)
    kinds = {a.kind: a for a in ad.detect_anomalies(live, quotes)}
    assert "stress_floor_binding" in kinds
    assert set(kinds["stress_floor_binding"].detail["members"]) == {"wbtc"}
    assert "benchmark_weight_drift" not in kinds


def test_calm_tick_pages_nothing(monkeypatch):
    _stub_reads(monkeypatch)
    ad = _adapter()
    live = ad.fetch_live_state()
    assert ad.detect_anomalies(live, ad.compute_quotes(live)) == []
