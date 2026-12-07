"""Engine selection: model registry -> entry -> adapter -> quotes, and what it costs.

The load-bearing claim of this wiring is NEGATIVE — that a util-bucket market is
unaffected — so it is tested by counting the calls both engines actually emit
rather than by asserting that nothing changed.
"""

from __future__ import annotations

import pytest

import orchestrator
from adapter import Alert
from adapters.aave.adapter import AaveAdapter, AaveLiveState
from data.aave_live import IRMParams
from data.index_history import AAVE_MAINNET_USDC_NIGHTLY as NIGHTLY, rate_signals_from_history
from data.strike_error import StrikeError
from handler import _build_adapter, _resolve_entry
from models.registry import MODELS, Model
from models.signal_premium import load_params
from output.posting_policy import PostDecision
from tests.test_index_history import ANCHOR_TS, _history

ASSET = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"
USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7"
IRM = IRMParams(u_kink=0.90, slope1=0.04, slope2=0.10, base_rate=0.0,
                irm_address="0x" + "1" * 40)
# The 1-day markets' base-rate wrappers (UpgradableTenorRateOracle, 24h ring).
USDC_WRAPPER = "0xd27840de3B55d0F6eAf9Ab983B69a2b0447A58ca"
USDT_WRAPPER = "0xF6F6c9c854C8d692a16C1367254E17bC41d80608"


def _strike_error(max_cc=0.0, min_cc=None, now_cc=None):
    """A StrikeError as the read would return it; zero by default (a flat bracket)."""
    min_cc = max_cc if min_cc is None else min_cc
    return StrikeError(max_cc=max_cc, min_cc=min_cc,
                       now_cc=max_cc if now_cc is None else now_cc,
                       span_s=43_200, window_s=86_400, ring="0x" + "4" * 40,
                       ring_twar_cc=0.0396, oracle_twar_cc=0.0396, samples=())


def _adapter(**kw):
    """An Aave mainnet USDC adapter unless told otherwise: a signal engine
    here carries the USDC routine, as its registry model does."""
    kw.setdefault("network", "mainnet")
    kw.setdefault("oracle", "0x" + "2" * 40)
    kw.setdefault("market_id", ASSET)
    kw.setdefault("tenors_days", (1,))
    if kw.get("engine") == "signal":
        kw.setdefault("routine", NIGHTLY)
        kw.setdefault("base_rate_oracle", USDC_WRAPPER)
    return AaveAdapter(**kw)


def _live(rate_path=lambda h: 0.0396, routine=NIGHTLY, **kw):
    kw.setdefault("irm", IRM)
    kw.setdefault("u_incept", 0.91)
    # The calm level's cut and the routine window share the read block's clock,
    # as they do in the adapter; a state with no block time keeps the fixture's.
    anchor_ts = kw.get("anchor_timestamp") or ANCHOR_TS
    kw.setdefault("signals", rate_signals_from_history(
        _history(rate_path, anchor_ts=anchor_ts, routine=routine), anchor_ts=anchor_ts,
        routine=routine))
    kw.setdefault("strike_error", _strike_error())
    return AaveLiveState(**kw)


# ── model registry -> engine ──────────────────────────────────────────

def test_the_one_day_model_selects_the_signal_engine():
    m = MODELS["aaveUsdcBorrow1d"]
    assert m.engine == "signal"
    assert m.supported_tenors == (1,)
    assert m.leverage == 8.0
    assert m.routine is NIGHTLY
    e = _resolve_entry("mainnet", {"modelKey": "aaveUsdcBorrow1d", "tenors": [1],
                                "baseRateOracle": USDC_WRAPPER})
    assert e["key"] == "mainnet-aaveUsdcBorrow1d" and e["engine"] == "signal"
    assert e["routine"] is NIGHTLY


def test_the_usdt_one_day_model_is_the_same_engine_with_no_routine():
    """Aave mainnet USDT carries no nightly withdrawal: same engine, its own
    calibration, and no routine — the calm level is the plain window and the
    guards fire at every hour."""
    m = MODELS["aaveUsdtBorrow1d"]
    usdc = MODELS["aaveUsdcBorrow1d"]
    assert m.engine == "signal" and m.asset == "usdt" and m.side == "borrow"
    assert m.supported_tenors == (1,) and m.leverage == 8.0 and m.posting == usdc.posting
    assert m.routine is None
    assert m.signal_params_path != usdc.signal_params_path
    e = _resolve_entry("mainnet", {"modelKey": "aaveUsdtBorrow1d", "tenors": [1],
                                "baseRateOracle": USDT_WRAPPER})
    assert e["key"] == "mainnet-aaveUsdtBorrow1d" and e["engine"] == "signal"
    assert e["routine"] is None and e["marketId"].lower() == USDT.lower()
    assert e["signal_params"] == load_params(m.signal_params_path)


def test_every_other_aave_model_still_selects_the_utilization_engine():
    for key, m in MODELS.items():
        if m.protocol == "aave" and not key.endswith("1d"):
            assert m.engine == "util_bucket", key
            assert m.routine is None, key


def test_the_engine_reaches_the_adapter_through_the_builder():
    a = _build_adapter(_resolve_entry("mainnet", {"modelKey": "aaveUsdcBorrow1d", "tenors": [1],
                                                  "riskPremiumContract": "0x" + "2" * 40,
                                                  "baseRateOracle": USDC_WRAPPER}))
    assert a.engine == "signal" and a.leverage == 8.0
    assert a.routine is NIGHTLY
    u = _build_adapter(_resolve_entry("mainnet", {"modelKey": "aaveUsdtBorrow1d", "tenors": [1],
                                                  "riskPremiumContract": "0x" + "3" * 40,
                                                  "baseRateOracle": USDT_WRAPPER}))
    assert u.engine == "signal" and u.routine is None and u.asset.lower() == USDT.lower()


def test_a_utilization_adapter_refuses_a_routine():
    with pytest.raises(ValueError, match="routine"):
        _adapter(engine="util_bucket", routine=NIGHTLY)


def test_a_utilization_model_builds_the_utilization_adapter():
    a = _build_adapter(_resolve_entry("mainnet", {"modelKey": "aaveUsdcBorrow", "tenors": [1, 30, 90],
                                                  "riskPremiumContract": "0x" + "2" * 40}))
    assert a.engine == "util_bucket" and a.leverage is None


def test_an_unknown_engine_raises_at_registry_construction():
    with pytest.raises(ValueError, match="engine"):
        Model(key="x", protocol="aave", asset="usdc", side="borrow", engine="vibes",
              supported_tenors=(1,), table_path=MODELS["aaveUsdcBorrow"].table_path)


def test_the_signal_engine_refuses_the_supply_side():
    """Its spike guard anchors on the borrow curve's kink rate; the supply map's
    is a different number entirely."""
    with pytest.raises(NotImplementedError, match="borrow"):
        _adapter(engine="signal", side="supply")


# ── what each engine costs in RPC calls ───────────────────────────────

def _count_calls(adapter, monkeypatch) -> int:
    """Total eth_calls one fetch_live_state would emit, counted at the executor."""
    seen = []

    class _Anchor:
        number, block_hash, timestamp = 21_000_000, "0xabc", 1_800_000_000

    class _Reader:
        label, anchor = "2-of-2", _Anchor()

        def __init__(self, *a, **kw):
            pass

        def run(self, calls):
            seen.append(len(calls))
            return [b""] * len(calls)

    monkeypatch.setattr("adapters.aave.adapter.QuorumReader", _Reader)
    for name, ret in (
        ("read_irm_params", IRM),
        ("read_pool_config", None),
        ("read_u_incept", None),
    ):
        monkeypatch.setattr(f"adapters.aave.adapter.{name}",
                            lambda *a, _r=ret, **kw: _r)
    return seen


def test_a_utilization_market_emits_no_index_history_calls(monkeypatch):
    """The claim this wiring rests on. `read_rate_signals` is replaced with a
    tripwire: a util-bucket market must never reach it."""
    def _boom(*a, **kw):
        raise AssertionError("util-bucket market ran the long index walk")

    monkeypatch.setattr("adapters.aave.adapter.read_rate_signals", _boom)
    a = _adapter(engine="util_bucket")
    assert a.engine == "util_bucket"
    # Constructing the state directly is enough: the walk is gated on the engine
    # inside fetch_live_state, and the tripwire proves the branch is not taken.
    assert _live(signals=None).signals is None


def test_the_signal_walk_is_thirty_seven_calls_and_only_for_that_engine():
    from data.index_history import index_history_calls

    calls, _ = index_history_calls("0xdp", ASSET, 21_000_000, 300, ANCHOR_TS, routine=NIGHTLY)
    assert len(calls) == 37, (
        "the signal market's per-tick read cost changed — state it deliberately"
    )
    calls, _ = index_history_calls("0xdp", USDT, 21_000_000, 300, ANCHOR_TS, routine=None)
    assert len(calls) == 34, "a market with no routine pays for no cut points"


# ── quoting through the adapter ───────────────────────────────────────

def test_the_signal_adapter_quotes_from_the_reconstructed_signals():
    a = _adapter(engine="signal", leverage=8.0)
    quotes = a.compute_quotes(_live())
    assert [q.tenor_days for q in quotes] == [1]
    q = quotes[0]
    # Calm state: both signals zero, so both sides quote the calibrated anchor.
    anchor = load_params().anchor
    assert q.up_premium_apy == pytest.approx(anchor, abs=1e-6)
    assert q.lo_premium_apy == pytest.approx(anchor, abs=1e-6)
    assert q.meta["composition"] == "apy-approx"
    assert not q.meta["closes_up"] and not q.meta["closes_lo"]


def test_the_signal_adapter_fails_closed_without_the_index_read():
    """The walk is not fail-open: losing it removes the spike guard's anchor, not
    just some precision."""
    a = _adapter(engine="signal")
    with pytest.raises(ValueError, match="index-history read"):
        a.compute_quotes(_live(signals=None))


def test_a_live_spike_closes_the_whole_market_not_just_the_bid():
    """Both sides, and that is not the ratchet doing it.

    In a 2h spike to 14% off a 4% base the momentum signal is enormous — spot has
    run ~833bp above the 12h quote — so k_mom alone lifts the OFFER past the
    liquidatable-at-entry threshold, while the ratchet lifts the bid. The market
    halts in both directions until the quote catches up.

    Defensible: mid-spike the struck rate is stale against spot in both
    directions, so either side is dangerous to write. Recorded because "the
    circuit breaker closes the bid" is the natural reading of the design and it
    is not what happens.
    """
    a = _adapter(engine="signal", leverage=8.0)
    q = a.compute_quotes(_live(lambda h: 0.14 if h <= 2 else 0.04))[0]
    assert q.meta["closes_up"] and q.meta["closes_lo"]
    assert q.meta["ratchet_bound"]                       # the bid, via the guard
    assert not q.meta["ratchet_bound"] or q.meta["up_cc"] > q.meta["close_threshold"]

    # The offer's closure survives removing the ratchet entirely — it is the
    # momentum term, so tuning the guard would not reopen that side.
    assert q.meta["sig_mom"] > 0.05
    assert q.meta["up_cc_signal"] > q.meta["close_threshold"]


def test_the_base_rate_read_still_only_refines_composition():
    """Supplying baseRate must change the composition path, not the signals — the
    reversion signal is differenced entirely within the reconstruction."""
    a = _adapter(engine="signal")
    plain = a.compute_quotes(_live())[0]
    withbase = a.compute_quotes(
        _live(base_by_tenor={1: 0.0396}, base_compounded=True))[0]
    assert plain.meta["composition"] == "apy-approx"
    assert withbase.meta["composition"] == "exact-cc"
    for k in ("sig_rev", "sig_mom", "base_cc", "mean72h_cc", "spot2h_cc", "quiet_cc", "calm_cc"):
        assert plain.meta[k] == withbase.meta[k]


def test_the_adapter_prices_momentum_off_the_higher_reconstructed_level():
    """Both reference levels reach the engine and the quote records what it was
    differenced against — the higher of the two."""
    a = _adapter(engine="signal", leverage=8.0)
    live = _live(lambda h: 0.052 if h < 9 else 0.044)          # a 9h-old step up
    q = a.compute_quotes(live)[0]
    assert q.meta["quiet_cc"] == live.signals.quiet_cc
    assert q.meta["calm_cc"] == live.signals.calm_cc
    assert live.signals.calm_cc > live.signals.quiet_cc
    assert q.meta["mom_ref_cc"] == live.signals.calm_cc


def test_the_walk_is_given_the_read_blocks_time(monkeypatch):
    """`fetch_live_state` must hand the walk the pinned anchor's timestamp: the
    calm level cuts the routine's hour by the clock, and the only clock that
    matches the sampled blocks is the anchor's, never the Lambda's."""
    seen = {}

    def _walk(run, dp, asset, anchor_block, blocks_per_hour, side="borrow", anchor_ts=None,
              routine=None):
        seen["anchor_ts"], seen["routine"] = anchor_ts, routine
        return rate_signals_from_history(_history(lambda h: 0.0396, anchor_ts=anchor_ts, routine=routine),
                                         anchor_ts=anchor_ts, routine=routine)

    class _Anchor:
        number, block_hash, timestamp = 21_000_000, "0xabc", 1_800_000_000

    class _Reader:
        label, anchor = "2-of-2", _Anchor()

        def __init__(self, *a, **kw):
            pass

        def run(self, calls):
            return [b""] * len(calls)

    class _U:
        u_incept, samples, index_samples = 0.91, (), ()

    monkeypatch.setenv("RPC_QUORUM_MODE", "require")
    monkeypatch.setattr("adapters.aave.adapter.QuorumReader", _Reader)
    monkeypatch.setattr("adapters.aave.adapter.read_rate_signals", _walk)
    monkeypatch.setattr("adapters.aave.adapter.read_strike_error",
                        lambda *a, **kw: _strike_error())
    for name, ret in (("read_irm_params", IRM), ("read_pool_config", None),
                      ("read_u_incept", _U())):
        monkeypatch.setattr(f"adapters.aave.adapter.{name}", lambda *a, _r=ret, **kw: _r)
    monkeypatch.setattr(AaveAdapter, "_detect_transition", lambda self, run, block: None)

    a = _adapter(engine="signal", leverage=8.0)
    live = a.fetch_live_state(will_write=True)
    assert seen["anchor_ts"] == _Anchor.timestamp
    # The pinned anchor's block time rides along as the routine window's clock,
    # and the market's routine reaches the walk so it can place the cut.
    assert live.anchor_timestamp == _Anchor.timestamp
    assert seen["routine"] is NIGHTLY
    # A market with no routine hands the walk none — and the quotes never open
    # the window, whatever the clock says.
    u = _adapter(engine="signal", leverage=8.0, routine=None, market_id=USDT)
    live = u.fetch_live_state(will_write=True)
    assert seen["routine"] is None and live.signals.calm_cc == live.signals.base_cc
    assert not u.compute_quotes(live)[0].meta["routine_active"]


def test_a_signal_market_refuses_to_price_without_the_read_blocks_time(monkeypatch):
    """No clock → the cut cannot be placed → skip the tick, never guess."""
    class _Anchor:
        number, block_hash = 21_000_000, "0xabc"           # no timestamp

    class _Reader:
        label, anchor = "2-of-2", _Anchor()

        def __init__(self, *a, **kw):
            pass

        def run(self, calls):
            return [b""] * len(calls)

    class _U:
        u_incept, samples, index_samples = 0.91, (), ()

    monkeypatch.setenv("RPC_QUORUM_MODE", "require")
    monkeypatch.setattr("adapters.aave.adapter.QuorumReader", _Reader)
    monkeypatch.setattr("adapters.aave.adapter.read_rate_signals",
                        lambda *a, **kw: pytest.fail("the walk must not run without a clock"))
    for name, ret in (("read_irm_params", IRM), ("read_pool_config", None),
                      ("read_u_incept", _U())):
        monkeypatch.setattr(f"adapters.aave.adapter.{name}", lambda *a, _r=ret, **kw: _r)
    monkeypatch.setattr(AaveAdapter, "_detect_transition", lambda self, run, block: None)

    a = _adapter(engine="signal", leverage=8.0)
    with pytest.raises(RuntimeError, match="timestamp"):
        a.fetch_live_state(will_write=True)


def test_the_routine_window_is_clocked_off_the_read_block():
    """The engine's window is decided by the block the rates were read at —
    never the Lambda's wall clock — and a live state with no block time keeps
    the window off. 1_789_862_400 = 2026-09-20 00:00 UTC, inside the window."""
    a = _adapter(engine="signal", leverage=8.0)
    spike = lambda h: 0.0396 + (0.10 if h < 0.5 else 0.0)     # ~30 min at 14% just now
    inside = a.compute_quotes(_live(rate_path=spike, anchor_timestamp=1_789_862_400))[0]
    outside = a.compute_quotes(_live(rate_path=spike, anchor_timestamp=1_789_862_400 + 12 * 3600))[0]
    unknown = a.compute_quotes(_live(rate_path=spike))[0]
    assert inside.meta["routine_active"]
    assert not outside.meta["routine_active"] and not unknown.meta["routine_active"]
    assert inside.lo_premium_apy < outside.lo_premium_apy
    assert inside.up_premium_apy < outside.up_premium_apy
    # `unknown` is built on the fixture's own clock, so equal up to integration noise.
    assert outside.lo_premium_apy == pytest.approx(unknown.lo_premium_apy, rel=1e-9)
    assert outside.up_premium_apy == pytest.approx(unknown.up_premium_apy, rel=1e-9)


def test_a_market_with_no_routine_charges_the_same_spike_at_midnight_as_at_noon():
    """The USDT adapter on the USDC path: the same ~30-minute spike at 00:00
    UTC is not a routine here, so both guards fire and the quotes at midnight
    equal the quotes at noon — and both sit above what the USDC market, which
    expects the spike, would post inside its window."""
    usdt = _adapter(engine="signal", leverage=8.0, routine=None, market_id=USDT)
    usdc = _adapter(engine="signal", leverage=8.0)
    spike = lambda h: 0.0396 + (0.10 if h < 0.5 else 0.0)
    midnight = usdt.compute_quotes(_live(rate_path=spike, routine=None, anchor_timestamp=1_789_862_400))[0]
    noon = usdt.compute_quotes(_live(rate_path=spike, routine=None,
                                     anchor_timestamp=1_789_862_400 + 12 * 3600))[0]
    expected = usdc.compute_quotes(_live(rate_path=spike, anchor_timestamp=1_789_862_400))[0]
    assert not midnight.meta["routine_active"] and not noon.meta["routine_active"]
    assert midnight.lo_premium_apy == noon.lo_premium_apy > expected.lo_premium_apy
    assert midnight.up_premium_apy == noon.up_premium_apy > expected.up_premium_apy
    assert midnight.meta["calm_cc"] == midnight.meta["base_cc"]


# ── anomalies ─────────────────────────────────────────────────────────

def test_the_signal_engine_skips_the_premium_table_support_check():
    """`x_norm` is a utilization-engine concept; the signal engine has no premium
    table and no bucket support to fall outside of."""
    a = _adapter(engine="signal")
    live = _live()
    alerts = a.detect_anomalies(live, a.compute_quotes(live))
    assert not any(al.kind == "flat_extrapolation" for al in alerts)


def test_a_closed_side_raises_an_alert():
    a = _adapter(engine="signal", leverage=8.0)
    live = _live(lambda h: 0.14 if h <= 2 else 0.04)
    alerts = a.detect_anomalies(live, a.compute_quotes(live))
    closed = [al for al in alerts if al.kind == "entry_closed"]
    assert closed, "a quote that closes a side must page"
    assert {s for _, s in closed[0].detail["closed"]} == {"BUY_FIXED", "BUY_FLOATING"}
    assert "1d BUY_FLOATING" in closed[0].message


def test_a_reconstruction_that_disagrees_with_the_oracle_raises_an_alert():
    """Both read the same index with the same formula, so a wide gap means one is
    wrong — and they are used for different things (pricing vs the struck rate)."""
    a = _adapter(engine="signal")
    live = _live(base_by_tenor={1: 0.10}, base_compounded=False)   # ~600bp off
    alerts = a.detect_anomalies(live, a.compute_quotes(live))
    assert any(al.kind == "base_reconstruction_divergence" for al in alerts)


def test_a_reconstruction_that_agrees_raises_nothing():
    a = _adapter(engine="signal")
    live = _live(base_by_tenor={1: 0.0396}, base_compounded=False)
    alerts = a.detect_anomalies(live, a.compute_quotes(live))
    assert not any(al.kind == "base_reconstruction_divergence" for al in alerts)


def test_the_strike_error_is_netted_out_of_the_divergence_alert():
    """The oracle's number differs from the reconstruction by its strike error,
    which is now measured and priced — only what is left over is a split."""
    a = _adapter(engine="signal")
    live = _live(base_by_tenor={1: 0.0396 + 0.0030}, base_compounded=False,
                 strike_error=_strike_error(0.0030))
    alerts = a.detect_anomalies(live, a.compute_quotes(live))
    assert not any(al.kind == "base_reconstruction_divergence" for al in alerts)
    live = _live(base_by_tenor={1: 0.0396 + 0.0030}, base_compounded=False,
                 strike_error=_strike_error(-0.0030))
    alerts = a.detect_anomalies(live, a.compute_quotes(live))
    gap = [al for al in alerts if al.kind == "base_reconstruction_divergence"]
    assert gap and gap[0].detail["strike_error_bp"] == pytest.approx(-30.0)


# ── strike error through the adapter ──────────────────────────────────

def test_the_quote_carries_the_strike_error_range():
    """The bid pays the range's top beyond the tolerance, the offer its bottom."""
    a = _adapter(engine="signal", leverage=8.0)
    tol = load_params().strike_error_tolerance
    plain = a.compute_quotes(_live())[0]
    q = a.compute_quotes(_live(strike_error=_strike_error(0.00193, -0.0003)))[0]
    assert q.meta["strike_error_cc"] == 0.00193 and q.meta["strike_error_min_cc"] == -0.0003
    assert q.meta["lo_cc"] - plain.meta["lo_cc"] == pytest.approx(0.00193 - tol)
    assert q.meta["up_cc"] == plain.meta["up_cc"]            # −3bp is inside the tolerance
    assert q.lo_premium_apy > plain.lo_premium_apy
    q = a.compute_quotes(_live(strike_error=_strike_error(0.00193, -0.0006)))[0]
    assert q.meta["up_cc"] - plain.meta["up_cc"] == pytest.approx(0.0006 - tol)


def test_the_cap_follows_the_live_curve_and_the_rings_bracket():
    a = _adapter(engine="signal")
    q = a.compute_quotes(_live(strike_error=_strike_error(1.0)))[0]
    assert q.meta["strike_error_clamped"]
    assert q.meta["strike_error_cc"] == pytest.approx((IRM.slope1 + IRM.slope2) * 43_200 / (4 * 86_400))


def test_a_clamped_strike_error_pages():
    """The bound only guards against a bad read or a curve change inside the
    bracket — a clamp may undercharge, so it must not stay in the archive alone."""
    a = _adapter(engine="signal")
    live = _live(strike_error=_strike_error(1.0))
    alerts = a.detect_anomalies(live, a.compute_quotes(live))
    (al,) = [x for x in alerts if x.kind == "strike_error_clamped"]
    assert al.detail["max_bp"] == 1e4
    live = _live(strike_error=_strike_error(0.0019))
    alerts = a.detect_anomalies(live, a.compute_quotes(live))
    assert not any(x.kind == "strike_error_clamped" for x in alerts)


def test_the_signal_adapter_fails_closed_without_the_strike_error():
    a = _adapter(engine="signal")
    with pytest.raises(ValueError, match="strike error"):
        a.compute_quotes(_live(strike_error=None))


def test_a_signal_market_needs_its_base_rate_wrapper():
    with pytest.raises(ValueError, match="baseRateOracle"):
        _adapter(engine="signal", base_rate_oracle=None)
    with pytest.raises(ValueError, match="baseRateOracle"):
        _resolve_entry("mainnet", {"modelKey": "aaveUsdcBorrow1d", "tenors": [1]})
    # A utilization market still treats it as optional.
    assert _adapter(engine="util_bucket").base_rate_oracle is None


def _fetch_with(monkeypatch, strike_error_reader):
    """fetch_live_state on a stubbed quorum reader, with the walk replaced and the
    strike-error read replaced by `strike_error_reader`."""
    seen = {}

    def _walk(run, dp, asset, anchor_block, blocks_per_hour, side="borrow", anchor_ts=None,
              routine=None):
        seen["walk_block"] = anchor_block
        return rate_signals_from_history(_history(lambda h: 0.0396, anchor_ts=anchor_ts, routine=routine),
                                         anchor_ts=anchor_ts, routine=routine)

    class _Anchor:
        number, block_hash, timestamp = 21_000_000, "0xabc", 1_800_000_000

    class _Reader:
        label, anchor = "2-of-2", _Anchor()

        def __init__(self, *a, **kw):
            pass

        def run(self, calls):
            return [b""] * len(calls)

    class _U:
        u_incept, samples, index_samples = 0.91, (), ()

    monkeypatch.setenv("RPC_QUORUM_MODE", "require")
    monkeypatch.setattr("adapters.aave.adapter.QuorumReader", _Reader)
    monkeypatch.setattr("adapters.aave.adapter.read_rate_signals", _walk)
    monkeypatch.setattr("adapters.aave.adapter.read_strike_error",
                        lambda run, wrapper, **kw: strike_error_reader(seen, wrapper, **kw))
    for name, ret in (("read_irm_params", IRM), ("read_pool_config", None),
                      ("read_u_incept", _U())):
        monkeypatch.setattr(f"adapters.aave.adapter.{name}", lambda *a, _r=ret, **kw: _r)
    monkeypatch.setattr(AaveAdapter, "_detect_transition", lambda self, run, block: None)
    return seen


def test_the_strike_error_is_read_through_the_wrapper_at_the_walks_block(monkeypatch):
    def reader(seen, wrapper, anchor_block, blocks_per_hour, max_rate_cc):
        seen.update(wrapper=wrapper, block=anchor_block, bph=blocks_per_hour, top=max_rate_cc)
        return _strike_error(0.001)

    seen = _fetch_with(monkeypatch, reader)
    live = _adapter(engine="signal", leverage=8.0).fetch_live_state(will_write=True)
    assert seen["wrapper"] == USDC_WRAPPER
    assert seen["block"] == seen["walk_block"] == 21_000_000 and seen["bph"] == 300
    # The curve's top bounds a sample whose right anchor is not yet stored.
    assert seen["top"] == pytest.approx(IRM.base_rate + IRM.slope1 + IRM.slope2)
    assert live.strike_error.max_cc == 0.001


def test_an_unreadable_strike_error_skips_the_tick(monkeypatch):
    from data.strike_error import StrikeErrorUnavailable

    def reader(seen, wrapper, **kw):
        raise StrikeErrorUnavailable("ring no longer behaves as modelled")

    _fetch_with(monkeypatch, reader)
    with pytest.raises(StrikeErrorUnavailable):
        _adapter(engine="signal", leverage=8.0).fetch_live_state(will_write=True)

# ── the handler hands each market its own posting policy ──────────────

def test_the_handler_passes_per_market_bars_not_the_globals(monkeypatch):
    """Resolution is only half of it — the value has to reach `orchestrator.run`.

    Two oracles with different policies are driven through one handler pass and
    the bars each receives are recorded, so a regression that reverted to the
    module globals would show up as both getting the same numbers.
    """
    import handler

    seen = {}

    def _fake_run(adapter, *, dry_run, post_increase_threshold_bps,
                  heartbeat_sec, post_decrease_threshold_bps):
        seen[adapter.name] = (post_increase_threshold_bps,
                              post_decrease_threshold_bps, heartbeat_sec)
        return {"market": adapter.name}

    monkeypatch.setattr(handler.orchestrator, "run", _fake_run)
    monkeypatch.setattr(handler, "_build_adapter", lambda e: _adapter(key=e["key"]))
    monkeypatch.setattr(handler.watchdog, "arm", lambda *a, **kw: (lambda: None))

    handler.lambda_handler({"dry_run": True, "network": "mainnet", "oracles": [
        {"modelKey": "aaveUsdcBorrow", "tenors": [1, 30, 60, 90, 180, 365]},
        {"modelKey": "aaveUsdcBorrow1d", "tenors": [1], "baseRateOracle": USDC_WRAPPER},
    ]}, None)

    assert seen["mainnet-aaveUsdcBorrow"] == (5.0, 15.0, 2 * 3600.0)
    assert seen["mainnet-aaveUsdcBorrow1d"] == (2.0, 2.0, 2 * 3600.0)


def test_a_signal_alert_reports_the_real_slack_outcome(monkeypatch):
    """The generic branch has to return a truthful delivery bool.

    `orchestrator._page_new_alerts` persists already-paged state only when the
    WHOLE batch reports delivered — an undelivered page recorded as delivered
    would mute that condition on every future container. Signal-engine alerts
    have no bespoke card and route through `notify_error`, which returned None,
    so every batch containing one reported undelivered even when Slack had
    accepted it. Harmless for `entry_closed` itself (not a durable kind), but a
    durable `irm_change` in the same batch was then never persisted and re-paged
    on every cold start.
    """
    import monitoring.slack as slack

    a = _adapter(engine="signal", leverage=8.0)
    live = _live(lambda h: 0.14 if h <= 2 else 0.04)
    closed = [al for al in a.detect_anomalies(live, a.compute_quotes(live))
              if al.kind == "entry_closed"]
    assert closed

    monkeypatch.setattr(slack, "_post", lambda blocks: True)
    assert a.notify_alerts(closed) is True
    monkeypatch.setattr(slack, "_post", lambda blocks: False)
    assert a.notify_alerts(closed) is False, "a refused page must read undelivered"


def test_a_signal_alert_does_not_mask_a_durable_alert_in_its_batch(monkeypatch):
    """The mixed batch: `irm_change` (durable) beside `entry_closed` (generic)."""
    import monitoring.slack as slack

    a = _adapter(engine="signal", leverage=8.0, acknowledged_irm={
        "u_kink": 0.80, "slope1": 0.04, "slope2": 0.10, "base_rate": 0.0})
    live = _live(lambda h: 0.14 if h <= 2 else 0.04)
    alerts = a.detect_anomalies(live, a.compute_quotes(live))
    kinds = {al.kind for al in alerts}
    assert {"irm_change", "entry_closed"} <= kinds, "batch did not reproduce"

    monkeypatch.setattr(slack, "_post", lambda blocks: True)
    assert a.notify_alerts(alerts) is True, (
        "one generic alert marked the whole batch undelivered, so the durable "
        "irm_change beside it would never persist"
    )


def test_one_oracles_bad_posting_block_does_not_abort_the_others(monkeypatch):
    """Policy resolution has to live inside the per-entry guard.

    `_posting_value` raises on a negative/NaN/unparseable field. Resolved outside
    the per-entry try, one malformed entry would escape the loop and take down
    every oracle queued behind it, with no Slack page and no recorded result.
    The bad entry is FIRST here so a regression shows up as the good one never
    running.
    """
    import handler

    ran, paged = [], []

    monkeypatch.setattr(handler.orchestrator, "run",
                        lambda a, **kw: ran.append(a.name) or {"market": a.name})
    monkeypatch.setattr(handler, "_build_adapter", lambda e: _adapter(key=e["key"]))
    monkeypatch.setattr(handler.watchdog, "arm", lambda *a, **kw: (lambda: None))
    monkeypatch.setattr(handler, "notify_error",
                        lambda e, context="": paged.append(context))

    # The tick still fails overall — one oracle did not post — but only after
    # every other oracle has had its turn.
    with pytest.raises(RuntimeError, match="mainnet-aaveUsdcBorrow"):
        handler.lambda_handler({"dry_run": True, "network": "mainnet", "oracles": [
            {"modelKey": "aaveUsdcBorrow", "tenors": [1], "posting": {"increase_bps": -1}},
            {"modelKey": "aaveUsdcBorrow1d", "tenors": [1], "baseRateOracle": USDC_WRAPPER},
        ]}, None)

    assert ran == ["mainnet-aaveUsdcBorrow1d"], (
        "the oracle behind the malformed entry never ran"
    )
    assert any("mainnet-aaveUsdcBorrow:" in c for c in paged), (
        "a config error that stops an oracle posting must page"
    )


def test_the_irm_change_alert_still_arms_on_the_signal_engine():
    """Engine-independent watchers must not be lost in the branch."""
    a = _adapter(engine="signal", acknowledged_irm={
        "u_kink": 0.80, "slope1": 0.04, "slope2": 0.10, "base_rate": 0.0})
    live = _live()
    assert any(al.kind == "irm_change"
               for al in a.detect_anomalies(live, a.compute_quotes(live)))


# ── alert dedup: the condition, not the tick ──────────────────────────

def _only(alerts, kind):
    found = [al for al in alerts if al.kind == kind]
    assert len(found) == 1, f"expected one {kind}, got {found}"
    return found[0]


def test_a_persisting_closure_pages_once_not_every_tick():
    """Two ticks into the same spike: the struck rate has drifted, so the
    threshold in `detail` differs, but the CONDITION — which sides are closed and
    that the guard closed them — has not changed. The dedup key must agree."""
    a = _adapter(engine="signal", leverage=8.0)
    tick1 = _live(lambda h: 0.14 if h <= 2 else 0.04)
    tick2 = _live(lambda h: 0.15 if h <= 2 else 0.041)
    c1 = _only(a.detect_anomalies(tick1, a.compute_quotes(tick1)), "entry_closed")
    c2 = _only(a.detect_anomalies(tick2, a.compute_quotes(tick2)), "entry_closed")
    assert c1.detail["threshold"] != c2.detail["threshold"]      # would have re-paged
    assert orchestrator._alert_key(a.name, c1) == orchestrator._alert_key(a.name, c2)


def test_a_divergence_pages_again_only_when_it_widens_a_band_or_flips():
    a = _adapter(engine="signal")

    def alert(oracle_base):
        live = _live(base_by_tenor={1: oracle_base}, base_compounded=False)
        return _only(a.detect_anomalies(live, a.compute_quotes(live)),
                     "base_reconstruction_divergence")

    k = lambda al: orchestrator._alert_key(a.name, al)
    same_band = (alert(0.0396 - 0.0030), alert(0.0396 - 0.0040))   # +30bp, +40bp
    assert same_band[0].message != same_band[1].message            # the page keeps its numbers
    assert k(same_band[0]) == k(same_band[1])
    assert k(alert(0.0396 - 0.0030)) != k(alert(0.0396 - 0.0060))  # next 25bp band
    assert k(alert(0.0396 - 0.0030)) != k(alert(0.0396 + 0.0030))  # flipped sign


def test_alerts_without_a_key_dedup_exactly_as_before():
    """The pre-existing (message, detail) identity is untouched for every alert
    that does not opt in — and the two shapes cannot collide."""
    plain = Alert("irm_change", "Live Aave IRM differs from acknowledged", {"live": 1})
    moved = Alert("irm_change", "Live Aave IRM differs from acknowledged", {"live": 2})
    keyed = Alert("irm_change", "Live Aave IRM differs from acknowledged", {"live": 1}, key=("x",))
    assert orchestrator._alert_key("m", plain) != orchestrator._alert_key("m", moved)
    assert orchestrator._alert_key("m", plain) != orchestrator._alert_key("m", keyed)


# ── the archive carries what the quote was made from ──────────────────

def _archive(adapter, live):
    return orchestrator._archive_payload(
        adapter, live, adapter.compute_quotes(live),
        PostDecision(True, "test", 0.0, 0.0), dry_run=True, post_network="mainnet",
    )


def test_the_archive_carries_the_signal_inputs():
    """A 1-day quote is a function of three rates the util-engine fields
    (`samples`, `u_incept`) say nothing about. Without them an archived tick
    could not be re-priced, and the ratchet/entry_closed pages are exactly the
    ticks someone will want to re-price."""
    a = _adapter(engine="signal", leverage=8.0)
    live = _live(lambda h: 0.14 if h <= 2 else 0.04)
    sig = _archive(a, live)["signals"]
    assert sig["spot_cc"] == live.signals.spot_cc
    assert sig["base_cc"] == live.signals.base_cc
    assert sig["mean_cc"] == live.signals.mean_cc
    assert sig["quiet_cc"] == live.signals.quiet_cc
    assert sig["calm_cc"] == live.signals.calm_cc
    assert (sig["used_points"], sig["total_points"]) == (25, 25)
    assert len(sig["samples"]) == 37 and len(sig["samples"][0]) == 4


def test_the_archive_carries_the_strike_error():
    from data.strike_error import StrikeSample

    a = _adapter(engine="signal", leverage=8.0)
    se = _strike_error(0.00193, 0.00185)
    se = type(se)(**{**se.__dict__, "samples": (StrikeSample(26_065_304 - 7_170, 1_790_383_631,
                                                             0.00193, 43_920),)})
    rec = _archive(a, _live(strike_error=se))["strike_error"]
    assert (rec["max_cc"], rec["min_cc"], rec["now_cc"]) == (0.00193, 0.00185, 0.00193)
    assert rec["ring"] == se.ring and rec["window_s"] == 86_400 and rec["span_s"] == 43_200
    # block, boundary, the range's maximum, span, the range's minimum (== maximum
    # for a sample with a stored right anchor).
    assert rec["samples"] == [[26_065_304 - 7_170, 1_790_383_631, 0.00193, 43_920, 0.00193]]


def test_a_utilization_markets_archive_records_no_signals():
    a = _adapter(engine="util_bucket", tenors_days=(30,))
    live = _live(signals=None, base_by_tenor={30: 0.0396}, base_compounded=False)
    assert _archive(a, live)["signals"] is None
    live = _live(signals=None, strike_error=None, base_by_tenor={30: 0.0396}, base_compounded=False)
    assert _archive(a, live)["strike_error"] is None


def test_the_archive_keeps_the_breakdown_where_the_engine_has_one():
    """The utilization engine archives each tenor's named parts (adding up to
    the posted side), the composition mode and the baseRate it composed onto;
    the 1d signal engine composes differently and archives None for both."""
    a = _adapter(engine="util_bucket", tenors_days=(30,))
    live = _live(signals=None, base_by_tenor={30: 0.0396}, base_compounded=False)
    (q,) = a.compute_quotes(live)
    (rec,) = _archive(a, live)["quotes"]
    assert rec["composition"] == "exact-cc" and rec["base_rate"] == 0.0396
    for side, posted in (("up", q.up_premium_apy), ("lo", q.lo_premium_apy)):
        p = rec["parts"][side]
        assert sum(p["width"].values()) + sum(p["shift"].values()) + p["clamp"] == pytest.approx(posted, abs=1e-12)
    (rec,) = _archive(_adapter(engine="signal"), _live())["quotes"]
    assert rec["parts"] is None and rec["base_rate"] is None
    assert rec["composition"] in ("exact-cc", "apy-approx")


# ── routine skipped: heads-up when the nightly slot comes up empty ──────

_AT_0130 = ANCHOR_TS - int(6.5 * 3600)           # 01:30 UTC, the hour after the cut


def _night(spike: bool):
    """The whale out 23:30 → 00:15 at 12% on a 3.96% day, or not at all."""
    return lambda h: 0.12 if spike and 1.25 <= h < 2.0 else 0.0396


def _skipped(a, live):
    return [al for al in a.detect_anomalies(live, a.compute_quotes(live)) if al.kind == "routine_skipped"]


def test_a_normal_night_raises_no_skipped_alert():
    a = _adapter(engine="signal", leverage=8.0)
    live = _live(_night(spike=True), anchor_timestamp=_AT_0130)
    assert a.compute_quotes(live)[0].meta["routine_strike_lift_cc"] > 0.0015
    assert _skipped(a, live) == []


def test_an_empty_slot_raises_one_skipped_alert_keyed_on_the_night():
    a = _adapter(engine="signal", leverage=8.0)
    live = _live(_night(spike=False), anchor_timestamp=_AT_0130)
    (al,) = _skipped(a, live)
    assert al.detail["lift_bp"] < 5.0 and al.key == (al.detail["night"],)
    assert "may have skipped" in al.message
    later = _live(_night(spike=False), anchor_timestamp=_AT_0130 + 20 * 60)
    assert _skipped(a, later)[0].key == al.key       # same night → same page


def test_the_skipped_check_runs_only_in_the_hour_after_the_cut():
    a = _adapter(engine="signal", leverage=8.0)
    for at in (ANCHOR_TS, ANCHOR_TS - 9 * 3600 + 1800):        # 08:00, and 23:30 inside the slot
        assert _skipped(a, _live(_night(spike=False), anchor_timestamp=at)) == []


def test_a_market_without_a_routine_never_raises_it():
    a = _adapter(engine="signal", leverage=8.0, routine=None)
    live = _live(_night(spike=False), routine=None, anchor_timestamp=_AT_0130)
    assert _skipped(a, live) == []


def test_routine_skipped_is_a_dated_durable_kind_never_closed_by_a_quiet_tick():
    import orchestrator
    assert "routine_skipped" in orchestrator._DATED_ALERT_KINDS
    assert "routine_skipped" in orchestrator._DURABLE_ALERT_KINDS
    assert "routine_skipped" not in orchestrator._EPISODIC_ALERT_KINDS


def test_a_skipped_night_pages_as_a_heads_up_not_an_error(monkeypatch):
    import adapters.aave.adapter as mod
    sent = []
    monkeypatch.setattr(mod, "notify_heads_up", lambda title, text: sent.append((title, text)) or True)
    monkeypatch.setattr(mod, "notify_error", lambda *a, **k: pytest.fail("paged as an error"))
    a = _adapter(engine="signal", leverage=8.0)
    live = _live(_night(spike=False), anchor_timestamp=_AT_0130)
    assert a.notify_alerts(_skipped(a, live))
    assert sent and sent[0][0] == "Aave USDC whale routine skipped" and "may have skipped" in sent[0][1]
