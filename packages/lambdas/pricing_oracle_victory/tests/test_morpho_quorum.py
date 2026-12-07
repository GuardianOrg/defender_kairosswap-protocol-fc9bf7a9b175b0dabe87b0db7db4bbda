"""Quorum-drivable Morpho reads (data/morpho_reads).

Morpho pricing inputs — utilization, the rateAtTarget anchor, the bound IRM —
feed an on-chain post, so they must read through the same executor contract as
Aave's (`run(calls) -> responses`), pinned to one anchor block and cross-checked
across providers. These tests exercise the pure builder/parser layer through a
fake executor (no RPC), the parity of the parsers with morpho_live's math, and
the fail-closed IRM-identity guard.
"""

import math

import pytest
from eth_abi import encode as abi_encode
from web3 import Web3

import data.morpho_reads as mr
from data.morpho_live import _target_cc_from_rate

MORPHO = "0x" + "bb" * 20
MARKET_ID = "0x" + "ab" * 32
CANON_IRM = Web3.to_checksum_address("0x" + "cd" * 20)


def _params_bytes(irm):
    return abi_encode(mr._MARKET_PARAMS_TYPES,
                      ["0x" + "11" * 20, "0x" + "22" * 20, "0x" + "33" * 20, irm, 860_000_000_000_000_000])


def _market_bytes(tsa, tba, last_update=1):
    return abi_encode(mr._MARKET_TYPES, [tsa, 0, tba, 0, last_update, 0])


def _recording_run(responses_by_batch):
    """Executor that returns queued responses per call() and records the calls."""
    seen = []
    batches = list(responses_by_batch)

    def run(calls):
        seen.append(list(calls))
        return batches.pop(0)

    run.seen = seen  # type: ignore[attr-defined]
    return run


# ── bound IRM + fail-closed identity guard ────────────────────────────
def test_read_irm_resolves_and_pins_to_anchor():
    run = _recording_run([[_params_bytes(str(CANON_IRM))]])
    irm = mr.read_irm(run, MORPHO, MARKET_ID, expected_irm=str(CANON_IRM))
    assert irm == CANON_IRM
    call = run.seen[0][0]
    assert call.to == MORPHO
    assert call.data.startswith("0x" + mr._SEL_ID_TO_MARKET_PARAMS.hex())
    assert call.block is None  # → the quorum anchor


def test_read_irm_fails_closed_on_non_canonical():
    other = "0x" + "ee" * 20
    run = _recording_run([[_params_bytes(other)]])
    with pytest.raises(RuntimeError, match="canonical"):
        mr.read_irm(run, MORPHO, MARKET_ID, expected_irm=str(CANON_IRM))


def test_decode_irm_address_rejects_zero():
    with pytest.raises(ValueError, match="no IRM"):
        mr.decode_irm_address(_params_bytes("0x" + "00" * 20), MARKET_ID)


# ── rateAtTarget anchor ───────────────────────────────────────────────
def test_read_target_cc_matches_morpho_live_math():
    rate = 1_585_489_599
    run = _recording_run([[abi_encode(["int256"], [rate])]])
    tgt_cc = mr.read_target_cc(run, str(CANON_IRM), MARKET_ID)
    assert tgt_cc == _target_cc_from_rate(rate)
    call = run.seen[0][0]
    assert call.to == str(CANON_IRM)
    assert call.block is None  # → the quorum anchor


def test_decode_target_cc_rejects_cold_start():
    with pytest.raises(RuntimeError, match="cold start"):
        mr.decode_target_cc(abi_encode(["int256"], [0]))


# ── utilization window ────────────────────────────────────────────────
def test_u_incept_calls_walk_carries_explicit_blocks():
    calls, blocks = mr.u_incept_calls(MORPHO, MARKET_ID, anchor_block=10_000,
                                      hours=3, blocks_per_hour=300)
    assert blocks == [10_000, 9_700, 9_400]
    assert [c.block for c in calls] == blocks   # each sample pinned to its own block
    assert all(c.data.startswith("0x" + mr._SEL_MARKET.hex()) for c in calls)


def test_decode_u_incept_averages_and_skips_empty():
    # tsa=100/tba=90 → 0.9; a tsa=0 snapshot (pre-creation) is skipped.
    good, empty = _market_bytes(100, 90), _market_bytes(0, 0, last_update=0)
    assert mr.decode_u_incept([good, good, empty], [3, 2, 1]) == pytest.approx(0.9)


def test_decode_u_incept_raises_when_all_empty():
    empty = _market_bytes(0, 0, last_update=0)
    with pytest.raises(RuntimeError, match="no valid utilization"):
        mr.decode_u_incept([empty, empty], [2, 1])


def test_read_u_incept_end_to_end_through_executor():
    run = _recording_run([[_market_bytes(100, 80), _market_bytes(100, 90)]])
    u = mr.read_u_incept(run, MORPHO, MARKET_ID, anchor_block=5_000,
                         hours=2, blocks_per_hour=300)
    assert u == pytest.approx((0.8 + 0.9) / 2)


# ── fail-closed: primary reads propagate executor failures ────────────
def test_reads_propagate_executor_failure():
    """utilization / apy / irm are PRIMARY inputs — a quorum failure must
    surface (fail closed at the adapter), never degrade like the aux baseRate."""
    def boom(calls):
        raise RuntimeError("providers disagreed")

    for call in (
        lambda: mr.read_irm(boom, MORPHO, MARKET_ID),
        lambda: mr.read_target_cc(boom, str(CANON_IRM), MARKET_ID),
        lambda: mr.read_u_incept(boom, MORPHO, MARKET_ID, anchor_block=1, hours=1),
    ):
        with pytest.raises(RuntimeError, match="disagreed"):
            call()


# ── adapter wiring: fetch_live_state routes through the quorum ─────────
def _throw(exc):
    def f(*a, **k):
        raise exc
    return f


from data.strike_error import StrikeError as _StrikeError

from data.morpho_reads import MarketTotals as _MarketTotals
_TOTALS = _MarketTotals(total_supply=1e8, total_borrow=8e7, available_liquidity=2e7, fee=0.0,
                        last_update=1_800_000_000)     # accrued at the stubbed block: no projection
_STRIKE = _StrikeError(max_cc=0.0, min_cc=0.0, now_cc=0.0, span_s=6 * 3600, window_s=24 * 3600,
                       ring="0x" + "4" * 40, ring_twar_cc=0.04, oracle_twar_cc=0.04, samples=())


def test_fetch_live_state_routes_all_reads_through_quorum(monkeypatch):
    """Every Morpho pricing input reads through the SAME pinned-anchor quorum
    executor (reader.run) — never make_web3_with_fallback — and a quorum failure
    fails the tick CLOSED (baseRate is primary here, so no fail-open)."""
    import adapters.morpho.adapter as mod

    monkeypatch.setattr(mod, "rpc_quorum_mode", lambda *a, **k: "require")

    class _Anchor:
        number, timestamp = 777, 1_800_000_000

    class _FakeReader:
        def __init__(self, *a, **k):
            self.anchor, self.label = _Anchor(), "2-of-2"

        def run(self, calls):  # real reads are stubbed below; run() shouldn't fire
            raise AssertionError("read_* are stubbed; run() not expected")

    monkeypatch.setattr(mod, "QuorumReader", _FakeReader)
    monkeypatch.setattr(mod, "make_web3_with_fallback",
                        _throw(AssertionError("single-provider path used in quorum mode")))

    runs = {}

    def _spy(key, retval):
        def f(run, *a, **k):
            runs[key] = run
            return retval
        return f

    from data.tenor_oracle import BaseQuote
    base = BaseQuote(by_tenor={1: 0.04, 30: 0.045}, compounded=True)
    monkeypatch.setattr(mod, "read_irm", _spy("irm", str(CANON_IRM)))
    monkeypatch.setattr(mod, "read_target_cc", _spy("tgt_cc", 0.05))
    monkeypatch.setattr(mod, "read_u_incept", _spy("u", 0.9))
    monkeypatch.setattr(mod, "read_base_rates", _spy("base", base))
    monkeypatch.setattr(mod, "read_strike_error", _spy("strike", _STRIKE))   # the blend ring's read, same executor
    monkeypatch.setattr(mod, "read_market_totals", _spy("totals", _TOTALS))   # the spot utilization, same anchor
    monkeypatch.setattr(mod, "read_twar_cc", _spy("twar", (0.056, 86_400)))   # the borrow index, the state's source

    ad = mod.MorphoAdapter(network="mainnet", oracle="0x0", tenors_days=(1, 30),
                           market_id=MARKET_ID, base_rate_oracle=str(CANON_IRM))
    live = ad.fetch_live_state()

    assert (live.u_incept, live.tgt_cc, live.base_by_tenor) == (0.9, 0.05, base.by_tenor)
    assert live.base_compounded is True     # the basis travels with the rates
    assert live.quorum == "2-of-2" and live.anchor_block == 777
    # all seven reads received the quorum reader's bound run — one coherent block.
    assert all(isinstance(getattr(r, "__self__", None), _FakeReader) for r in runs.values())
    assert set(runs) == {"irm", "tgt_cc", "u", "base", "strike", "totals", "twar"}
    assert live.u_spot == pytest.approx(0.8)      # the contract's projection input, read at the anchor
    # the state is the index TWAR over the elapsed window, solved against the
    # anchor projected to the block — not the published quotes, not the sampled mean
    assert live.twar == (0.056, 86_400)
    assert live.implied_u == pytest.approx(
        mod._util_from_err(mod._solve_err(0.056 / live.tgt_cc, 24.0)))
    assert live.implied_u != pytest.approx(live.u_incept)

    # fail-closed: an index that cannot describe a current 24h state skips the tick.
    monkeypatch.setattr(mod, "read_twar_cc", _throw(RuntimeError("morpho borrow index is stale")))
    with pytest.raises(RuntimeError, match="index is stale"):
        ad.fetch_live_state()
    monkeypatch.setattr(mod, "read_twar_cc", _spy("twar", (0.056, 86_400)))

    # fail-closed: a quorum failure on a primary input raises (no degrade to None).
    monkeypatch.setattr(mod, "read_base_rates", _throw(RuntimeError("quorum mismatch")))
    with pytest.raises(RuntimeError, match="quorum mismatch"):
        ad.fetch_live_state()


def test_the_index_state_is_solved_against_the_stored_anchor(monkeypatch):
    """The index window ends at the market's last accrual, where the stored
    rateAtTarget was written; the anchor projected to the block carries the
    drift over the idle hours since, which the window never saw. 99% held,
    accrued six hours before the block: solved against the stored anchor the
    state is the held one; against the projected anchor it would read about
    0.4pp low (review on this change)."""
    import adapters.morpho.adapter as mod
    from data.tenor_oracle import BaseQuote

    monkeypatch.setattr(mod, "rpc_quorum_mode", lambda *a, **k: "require")

    class _Anchor:
        number, timestamp = 777, 1_800_000_000

    class _FakeReader:
        def __init__(self, *a, **k):
            self.anchor, self.label = _Anchor(), "2-of-2"

        def run(self, calls):
            raise AssertionError("read_* are stubbed; run() not expected")

    monkeypatch.setattr(mod, "QuorumReader", _FakeReader)
    held = 0.99
    stored = 0.05
    idle = _MarketTotals(total_supply=1e8, total_borrow=held * 1e8, available_liquidity=1e6, fee=0.0,
                         last_update=_Anchor.timestamp - 6 * 3600)
    twar = stored * mod._f_curve(mod._err_from_util(held))     # the held rate over the window, in stored-anchor units
    monkeypatch.setattr(mod, "read_irm", lambda *a, **k: str(CANON_IRM))
    monkeypatch.setattr(mod, "read_target_cc", lambda *a, **k: stored)
    monkeypatch.setattr(mod, "read_u_incept", lambda *a, **k: held)
    monkeypatch.setattr(mod, "read_base_rates",
                        lambda *a, **k: BaseQuote(by_tenor={1: 0.06, 30: 0.06}, compounded=True))
    monkeypatch.setattr(mod, "read_strike_error", lambda *a, **k: _STRIKE)
    monkeypatch.setattr(mod, "read_market_totals", lambda *a, **k: idle)
    monkeypatch.setattr(mod, "read_twar_cc", lambda *a, **k: (twar, 86_400))

    ad = mod.MorphoAdapter(network="mainnet", oracle="0x0", tenors_days=(1, 30),
                           market_id=MARKET_ID, base_rate_oracle=str(CANON_IRM))
    live = ad.fetch_live_state()
    assert live.tgt_cc_stored == stored and live.tgt_cc > stored * 1.02    # projected over six idle hours at err 0.9
    want = mod._util_from_err(mod._solve_err(twar / stored, 24.0))
    assert live.implied_u == pytest.approx(want)
    low = mod._util_from_err(mod._solve_err(twar / live.tgt_cc, 24.0))
    assert want - low > 0.003                                              # the projected anchor would read it ~0.4pp low


def test_off_mode_uses_single_provider_fetch_live(monkeypatch):
    """RPC_QUORUM_MODE=off keeps the legacy single-provider read at the head."""
    import adapters.morpho.adapter as mod
    from data.tenor_oracle import BaseQuote

    class _Eth:
        block_number = 26_000_000

        @staticmethod
        def get_block(tag):
            assert tag == "latest"
            return {"number": 26_000_000, "timestamp": 1_800_000_000}

    class _W3:
        eth = _Eth()

    w3_stub = _W3()
    monkeypatch.setattr(mod, "rpc_quorum_mode", lambda *a, **k: "off")
    monkeypatch.setattr(mod, "make_web3_with_fallback", lambda *a, **k: w3_stub)
    monkeypatch.setattr(mod, "QuorumReader",
                        _throw(AssertionError("quorum reader built in off mode")))
    seen = {}

    def fake_fetch_live(w3, *a, **k):
        seen["w3"] = w3
        return 0.88, 0.04, BaseQuote(by_tenor={1: 0.03}, compounded=True)

    def fake_strike(run, wrapper, *, anchor_block, **k):
        seen["strike_block"] = anchor_block
        return _STRIKE

    monkeypatch.setattr(mod, "fetch_live", fake_fetch_live)
    monkeypatch.setattr(mod, "read_strike_error", fake_strike)
    monkeypatch.setattr(mod, "read_market_totals", lambda *a, **k: _TOTALS)

    def fake_twar(run, morpho, mid, anchor_block, anchor_ts, **k):
        seen["twar_block"], seen["twar_ts"] = anchor_block, anchor_ts
        return 0.044, 86_400

    monkeypatch.setattr(mod, "read_twar_cc", fake_twar)

    ad = mod.MorphoAdapter(network="mainnet", oracle="0x0", tenors_days=(1,),
                           market_id=MARKET_ID, base_rate_oracle=str(CANON_IRM))
    live = ad.fetch_live_state()
    assert seen["w3"] is w3_stub and seen["strike_block"] == 26_000_000   # the head, like every off-mode read
    assert live.strike_error is _STRIKE
    assert live.quorum == "off" and live.anchor_block is None
    assert (live.u_incept, live.tgt_cc, live.u_spot) == (0.88, 0.04, pytest.approx(0.8))
    assert (seen["twar_block"], seen["twar_ts"]) == (26_000_000, 1_800_000_000)   # the same head
    assert live.twar == (0.044, 86_400)
    assert live.implied_u == pytest.approx(mod._util_from_err(mod._solve_err(0.044 / 0.04, 24.0)))


def test_fetch_live_state_fails_closed_without_base_rate_oracle():
    """Unset PR#830 oracle → NotImplementedError before any RPC (market inactive)."""
    from adapters.morpho.adapter import MorphoAdapter

    ad = MorphoAdapter(network="mainnet", oracle="0x0", market_id=MARKET_ID)
    with pytest.raises(NotImplementedError):
        ad.fetch_live_state()
