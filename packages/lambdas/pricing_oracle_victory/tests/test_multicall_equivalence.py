"""scripts/multicall_equivalence.py — the replay comparison, against a fake chain.

The live harness only means something if it can fail, so every finding kind it
reports has a positive control here — and so does the line between a real
mismatch and a provider that failed to answer.
"""

from __future__ import annotations

import importlib.util
from pathlib import Path
from types import SimpleNamespace

import pytest
from eth_abi import decode as abi_decode
from eth_abi import encode as abi_encode
from requests.exceptions import ReadTimeout
from web3.exceptions import ContractLogicError

from data.multicall import MULTICALL3
from data.quorum import QuorumCall

_SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "multicall_equivalence.py"
_spec = importlib.util.spec_from_file_location("multicall_equivalence", _SCRIPT)
harness = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(harness)

A = "0x" + "11" * 20
B = "0x" + "22" * 20
REVERT = object()
TIMEOUT = object()

UNIBLOCK_UPSTREAM_ERROR = {
    "code": 3,
    "message": "execution reverted: Errors from the following providers prevented the "
               "request from being fulfilled: Chainstack.",
    "data": {"Chainstack": {"error": {"message": "We are unable to connect to the node"}}},
}


@pytest.fixture(autouse=True)
def _no_sleep(monkeypatch):
    monkeypatch.setattr(harness, "_sleep", lambda s: None)


class _Chain:
    """One table behind both transports: the raw provider (`make_request`, what
    the reference and aggregate3 passes use) and `eth.call` (what execute_calls
    uses). `flaky[key] = n` makes that read time out n times, then answer."""

    def __init__(self, table, *, sender_dependent=(), aggregate_error=None, flaky=None):
        self.table = table
        self.sender_dependent = {a.lower() for a in sender_dependent}
        self.aggregate_error = aggregate_error
        self.flaky = dict(flaky or {})
        self.aggregate_calls = 0

    def answer(self, to, data, block, *, via_multicall=False):
        key = (to.lower(), data, block)
        if self.flaky.get(key, 0) > 0:
            self.flaky[key] -= 1
            return TIMEOUT
        value = self.table[key]
        if via_multicall and to.lower() in self.sender_dependent and value not in (REVERT, TIMEOUT):
            return b"\xff" * 32                  # answers differently to msg.sender=Multicall3
        return value

    def make_request(self, method, params):
        assert method == "eth_call"
        tx, block = params[0], int(params[1], 16)
        if tx["to"].lower() == MULTICALL3.lower():
            self.aggregate_calls += 1
            if self.aggregate_error is not None:
                return {"jsonrpc": "2.0", "id": 1, "error": self.aggregate_error}
            (members,) = abi_decode(["(address,bool,bytes)[]"], bytes.fromhex(tx["data"][2:])[4:])
            results = []
            for target, _allow, calldata in members:
                r = self.answer(target, "0x" + calldata.hex(), block, via_multicall=True)
                if r is TIMEOUT:
                    raise ReadTimeout("read timed out")
                results.append((False, b"\x08\xc3\x79\xa0") if r is REVERT else (True, r))
            return {"result": "0x" + abi_encode(["(bool,bytes)[]"], [results]).hex()}
        r = self.answer(tx["to"], tx["data"], block)
        if r is TIMEOUT:
            raise ReadTimeout("read timed out")
        if r is REVERT:
            return {"error": {"code": 3, "message": "execution reverted"}}
        return {"result": "0x" + r.hex()}

    def eth_call(self, tx, block_identifier=None):
        r = self.answer(tx["to"], tx["data"], block_identifier)
        if r is TIMEOUT:
            raise ReadTimeout("read timed out")
        if r is REVERT:
            raise ContractLogicError("execution reverted")
        return r


def _provider(chain):
    w3 = SimpleNamespace(provider=SimpleNamespace(make_request=chain.make_request),
                         eth=SimpleNamespace(call=chain.eth_call))
    return SimpleNamespace(w3=w3, url_redacted="fake")


def _table():
    return {
        (A.lower(), "0x01", 100): b"\x01" * 32,
        (B.lower(), "0x02", 100): b"\x02" * 32,
        (A.lower(), "0x01", 90): b"\x03" * 32,
        (B.lower(), "0x02", 90): b"\x04" * 32,
        (B.lower(), "0x03", 100): REVERT,
    }


def _batch(*specs):
    return {"calls": [QuorumCall(to=to, data=data, block=blk) for to, data, blk in specs]}


def _kinds(findings):
    return [f["kind"] for f in findings]


# ── classification ──────────────────────────────────────────────────────

@pytest.mark.parametrize("error, expected", [
    ({"code": 3, "message": "execution reverted"}, "revert"),
    ({"code": 3, "message": "execution reverted", "data": "0x"}, "revert"),
    ({"code": -32000, "message": "execution reverted: E401"}, "revert"),
    (UNIBLOCK_UPSTREAM_ERROR, "transport"),
    ({"code": -32603, "message": "internal error"}, "transport"),
    ({"code": -32007, "message": "125/second request limit reached"}, "transport"),
])
def test_classify_rpc_error(error, expected):
    assert harness.classify_rpc_error(error) == expected


# ── agreement ───────────────────────────────────────────────────────────

def test_equivalent_chain_reports_nothing_and_groups_by_block():
    chain = _Chain(_table())
    batch = _batch((A, "0x01", 100), (A, "0x01", 90), (B, "0x02", 100), (B, "0x02", 90))
    res = harness.replay_batch(_provider(chain), batch)
    assert (res["mismatches"], res["inconclusive"]) == ([], [])
    assert (res["calls"], res["groups"]) == (4, 2)
    assert chain.aggregate_calls == 2


def test_a_revert_both_ways_matches_and_the_executor_fails_at_its_index():
    res = harness.replay_batch(_provider(_Chain(_table())),
                               _batch((A, "0x01", 100), (B, "0x03", 100)))
    assert (res["mismatches"], res["inconclusive"]) == ([], [])


def test_a_timeout_that_recovers_on_retry_is_not_a_finding():
    chain = _Chain(_table(), flaky={(A.lower(), "0x01", 100): 1})
    res = harness.replay_batch(_provider(chain), _batch((A, "0x01", 100), (B, "0x02", 100)))
    assert (res["mismatches"], res["inconclusive"]) == ([], [])


# ── positive controls: real mismatches ──────────────────────────────────

def test_sender_dependent_answer_is_a_mismatch():
    chain = _Chain(_table(), sender_dependent=[B])
    res = harness.replay_batch(_provider(chain), _batch((A, "0x01", 100), (B, "0x02", 100)))
    assert [(f["kind"], f.get("call")) for f in res["mismatches"]] == [("aggregate3_differs", 1)]


def test_a_multicall_that_itself_reverts_is_a_mismatch():
    chain = _Chain(_table(), aggregate_error={"code": 3, "message": "execution reverted"})
    res = harness.replay_batch(_provider(chain), _batch((A, "0x01", 100), (B, "0x02", 100)))
    assert _kinds(res["mismatches"]) == ["aggregate3_reverted"]


def test_executor_divergence_is_a_mismatch(monkeypatch):
    monkeypatch.setattr(harness, "execute_calls", lambda w3, calls: tuple(b"\x00" for _ in calls))
    res = harness.replay_batch(_provider(_Chain(_table())),
                               _batch((A, "0x01", 100), (B, "0x02", 100)))
    assert _kinds(res["mismatches"]) == ["executor_bytes_differ"]
    assert res["mismatches"][0]["calls"] == [0, 1]


def test_executor_swallowing_a_revert_is_a_mismatch(monkeypatch):
    monkeypatch.setattr(harness, "execute_calls", lambda w3, calls: tuple(b"" for _ in calls))
    res = harness.replay_batch(_provider(_Chain(_table())),
                               _batch((A, "0x01", 100), (B, "0x03", 100)))
    assert res["mismatches"] == [{"kind": "executor_succeeded", "expected_call_index": 1}]


# ── positive controls: provider failures are inconclusive, never mismatches ─

def test_uniblock_upstream_failure_on_the_multicall_is_inconclusive():
    chain = _Chain(_table(), aggregate_error=UNIBLOCK_UPSTREAM_ERROR)
    res = harness.replay_batch(_provider(chain), _batch((A, "0x01", 100), (B, "0x02", 100)))
    assert res["mismatches"] == []
    assert [(f["kind"], f["side"]) for f in res["inconclusive"]] == [("inconclusive", "aggregate3")]
    assert "Chainstack" in res["transport_samples"][0]
    assert chain.aggregate_calls == harness.TRANSPORT_ATTEMPTS


def test_a_tick_that_fails_midway_keeps_its_batches_and_reports_the_failure(monkeypatch):
    class _Adapter:
        network = "mainnet"

        def fetch_live_state(self, *, will_write):
            reader = harness.QuorumReader("probe", "mainnet", False, "warn")
            reader.anchor = SimpleNamespace(number=100)
            reader.run([QuorumCall(to=A, data="0x01")])
            raise RuntimeError("RPC outage")

    monkeypatch.setattr(harness, "_build_adapter", lambda entry: _Adapter())
    monkeypatch.setattr(harness.QuorumReader, "run", lambda self, calls: (b"",) * len(calls))
    batches, error = harness.capture({"oracle": "", "tenors": [1]})
    assert [c.block for c in batches[0]["calls"]] == [100]
    assert error == "fetch_live_state raised RuntimeError: RPC outage"


def _fail_open_poster_run(pricing_pins: bool):
    """A QuorumReader.run where the poster's fail-open readers never reach a
    quorum (None, no anchor) and the pricing reader pins block 100 or not."""
    def run(self, calls):
        if ":oracle-" in self._name or not pricing_pins:
            return None
        self.anchor = SimpleNamespace(number=100)
        return (b"",) * len(calls)
    return run


class _PricingAdapter:
    network = "mainnet"

    def fetch_live_state(self, *, will_write):
        harness.QuorumReader("mainnet-k", "mainnet", False, "warn").run(
            [QuorumCall(to=A, data="0x01")])


def test_fail_open_poster_reads_replay_at_the_ticks_pricing_anchor(monkeypatch):
    monkeypatch.setattr(harness, "_build_adapter", lambda entry: _PricingAdapter())
    monkeypatch.setattr(harness.QuorumReader, "run", _fail_open_poster_run(pricing_pins=True))
    batches, error = harness.capture({"oracle": "0x" + "ab" * 20, "tenors": [1, 30]})
    assert error is None
    assert [(b["reader"], b["anchor_borrowed"]) for b in batches] == [
        ("mainnet-k", False), ("mainnet:oracle-gate", True), ("mainnet:oracle-clamp", True)]
    assert {c.block for b in batches for c in b["calls"]} == {100}


def test_a_batch_with_no_anchor_to_borrow_makes_the_capture_incomplete(monkeypatch):
    monkeypatch.setattr(harness, "_build_adapter", lambda entry: _PricingAdapter())
    monkeypatch.setattr(harness.QuorumReader, "run", _fail_open_poster_run(pricing_pins=False))
    batches, error = harness.capture({"oracle": "0x" + "ab" * 20, "tenors": [1]})
    assert batches == []
    assert "no anchor to replay 3 batch(es)" in error and "mainnet:oracle-gate" in error


def _row(key="k", capture_error=None, mismatches=(), inconclusive=(), batches=13, providers=True):
    replayed = {"p": {"mismatches": list(mismatches), "inconclusive": list(inconclusive)}}
    return {"key": key, "capture_error": capture_error, "batches": batches,
            "providers": replayed if providers else {}}


@pytest.mark.parametrize("report, code", [
    ([_row()], 0),
    ([_row("mainnet-a"), _row("mainnet-b")], 0),
    ([_row(mismatches=[{"kind": "aggregate3_differs"}])], 1),
    ([_row(capture_error="boom", mismatches=[{"kind": "aggregate3_differs"}])], 1),
    ([_row("base-a", providers=False), _row("mainnet-a", mismatches=[{"kind": "x"}])], 1),
    ([_row(capture_error="fetch_live_state raised RuntimeError: RPC outage")], 2),
    ([_row(inconclusive=[{"kind": "inconclusive"}])], 2),
    ([], 2),
    ([_row(providers=False)], 2),
    ([_row("mainnet-a"), _row("base-a", providers=False)], 2),
    ([_row("mainnet-a"), _row("base-a", batches=0)], 2),
], ids=["pass", "pass-two-entries", "mismatch", "mismatch-beats-partial",
        "mismatch-beats-unreplayed", "partial-capture", "inconclusive-read", "no-entries",
        "no-providers", "one-entry-unreplayed-beside-a-pass", "one-entry-with-no-batches"])
def test_verdict_never_passes_an_incomplete_proof(report, code):
    assert harness.verdict(report)[0] == code


def test_a_direct_read_that_keeps_timing_out_is_inconclusive():
    chain = _Chain(_table(), flaky={(A.lower(), "0x01", 100): 99})
    res = harness.replay_batch(_provider(chain), _batch((A, "0x01", 100), (B, "0x02", 100)))
    assert res["mismatches"] == []
    assert sorted(f["side"] for f in res["inconclusive"]) == ["aggregate3", "direct", "executor"]
