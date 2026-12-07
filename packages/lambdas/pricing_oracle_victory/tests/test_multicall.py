"""Multicall3 aggregate3: encode/decode (data/multicall.py) and how
data.quorum.execute_calls folds same-block calls through it."""

from types import SimpleNamespace

import pytest
from eth_abi import decode as abi_decode
from eth_abi import encode as abi_encode
from web3 import Web3

import data.quorum as quorum_mod
from data.multicall import MULTICALL3, aggregate3_calldata, decode_aggregate3
from data.quorum import CallFailedError, QuorumCall, execute_calls
from tests.helpers import serve_aggregate3

A = "0x" + "11" * 20
B = "0x" + "22" * 20


def test_calldata_encodes_every_member_with_allow_failure():
    calls = [QuorumCall(to=A, data="0xdeadbeef", block=7), QuorumCall(to=B, data="0x", block=7)]
    data = bytes.fromhex(aggregate3_calldata(calls)[2:])
    assert data[:4] == Web3.keccak(text="aggregate3((address,bool,bytes)[])")[:4]
    (members,) = abi_decode(["(address,bool,bytes)[]"], data[4:])
    assert [(m[0].lower(), m[1], m[2]) for m in members] == [
        (A, True, bytes.fromhex("deadbeef")),
        (B, True, b""),
    ]


def test_decode_keeps_order_and_failure_flags():
    blob = abi_encode(["(bool,bytes)[]"], [[(True, b"\x01" * 32), (False, b"\x08\xc3\x79\xa0")]])
    assert decode_aggregate3(blob, 2) == [(True, b"\x01" * 32), (False, b"\x08\xc3\x79\xa0")]


def test_decode_rejects_a_result_count_mismatch():
    blob = abi_encode(["(bool,bytes)[]"], [[(True, b"")]])
    with pytest.raises(ValueError, match="1 results for 2 calls"):
        decode_aggregate3(blob, 2)


# ── execute_calls ───────────────────────────────────────────────────────

class _Reverted(Exception):
    pass


def _answer(to, data, block):
    """A deterministic chain: every call answers its own (to, data, block);
    selector 0xdead reverts."""
    if data.startswith("0xdead"):
        raise _Reverted(f"execution reverted ({to}, {block})")
    return Web3.keccak(text=f"{to.lower()}|{data}|{block}")


class _W3:
    """Records every eth_call; `on_multicall` overrides the aggregate3 answer."""

    def __init__(self, on_multicall=None, answer=_answer, member_answer=None):
        self.requests: list[tuple] = []
        self._answer = answer
        self._member_answer = member_answer or answer
        self._on_multicall = on_multicall
        self.eth = SimpleNamespace(call=self._call)

    def _call(self, tx, block_identifier=None):
        is_mc = tx["to"].lower() == MULTICALL3.lower()
        self.requests.append(("multicall" if is_mc else "direct", block_identifier, tx.get("gas")))
        if is_mc:
            if self._on_multicall is not None:
                return self._on_multicall(tx, block_identifier)
            return serve_aggregate3(self._member_answer, tx["to"], tx["data"], block_identifier)
        return self._answer(tx["to"], tx["data"], block_identifier)


def _calls(*specs):
    return [QuorumCall(to=to, data=data, block=blk) for to, data, blk in specs]


def _expected(calls):
    return tuple(bytes(_answer(c.to, c.data, c.block)) for c in calls)


def test_same_block_calls_fold_and_order_survives_mixed_blocks():
    calls = _calls((A, "0x01", 5), (B, "0x02", 6), (A, "0x03", 5), (B, "0x04", 6), (A, "0x05", 7))
    w3 = _W3()
    assert execute_calls(w3, calls) == _expected(calls)
    assert [r[:2] for r in w3.requests] == [("multicall", 5), ("multicall", 6), ("direct", 7)]


def test_calls_without_a_block_share_the_default_block():
    calls = [QuorumCall(to=A, data="0x01"), QuorumCall(to=B, data="0x02")]
    w3 = _W3()
    assert execute_calls(w3, calls, default_block=42) == tuple(
        bytes(_answer(c.to, c.data, 42)) for c in calls)
    assert [r[:2] for r in w3.requests] == [("multicall", 42)]


def test_large_groups_are_chunked():
    n = 2 * quorum_mod.MULTICALL_MAX_CALLS + 7
    calls = _calls(*[(A, f"0x{i:04x}", 9) for i in range(n)])
    w3 = _W3()
    assert execute_calls(w3, calls) == _expected(calls)
    assert [r[0] for r in w3.requests] == ["multicall"] * 3


def test_the_multicall_carries_explicit_gas_and_direct_calls_do_not():
    calls = _calls((A, "0x01", 5), (B, "0x02", 5), (A, "0x03", 6))
    w3 = _W3()
    execute_calls(w3, calls)
    assert w3.requests == [("multicall", 5, quorum_mod.MULTICALL_GAS), ("direct", 6, None)]


def test_a_reverting_member_is_rerun_directly_and_raises_its_own_error():
    calls = _calls((A, "0x01", 5), (B, "0xdead", 5), (A, "0x03", 5))
    w3 = _W3()
    with pytest.raises(CallFailedError) as exc:
        execute_calls(w3, calls)
    assert exc.value.detail["call_index"] == 1
    assert isinstance(exc.value.__cause__, _Reverted)       # the direct call's own error
    assert [r[0] for r in w3.requests] == ["multicall", "direct"]


def test_the_first_failure_by_index_is_the_one_raised():
    calls = _calls((A, "0x01", 6), (B, "0xdead", 6), (A, "0xdead", 5), (B, "0x02", 5))
    with pytest.raises(CallFailedError) as exc:
        execute_calls(_W3(), calls)
    assert exc.value.detail["call_index"] == 1


def test_a_member_that_fails_only_inside_the_multicall_takes_the_direct_answer():
    def starved(to, data, block):         # e.g. out of gas in the shared pool
        if data == "0x02":
            raise _Reverted("out of gas")
        return _answer(to, data, block)

    calls = _calls((A, "0x01", 5), (B, "0x02", 5))
    w3 = _W3(member_answer=starved)
    assert execute_calls(w3, calls) == _expected(calls)
    assert [r[0] for r in w3.requests] == ["multicall", "direct"]


@pytest.mark.parametrize("on_multicall", [
    pytest.param(lambda tx, blk: (_ for _ in ()).throw(TimeoutError("read timed out")),
                 id="transport-error"),
    pytest.param(lambda tx, blk: abi_encode(["(bool,bytes)[]"], [[(True, b"\x01")]]),
                 id="wrong-result-count"),
    pytest.param(lambda tx, blk: b"\x00\x01", id="undecodable"),
])
def test_a_failed_multicall_falls_back_to_direct_calls(on_multicall):
    calls = _calls((A, "0x01", 5), (B, "0x02", 5))
    w3 = _W3(on_multicall=on_multicall)
    assert execute_calls(w3, calls) == _expected(calls)
    assert [r[0] for r in w3.requests] == ["multicall", "direct", "direct"]


def test_empty_return_data_is_a_success_not_a_missing_answer():
    def empty(to, data, block):
        return b"" if data == "0x01" else _answer(to, data, block)

    calls = _calls((A, "0x01", 5), (B, "0x02", 5))
    w3 = _W3(answer=empty)
    assert execute_calls(w3, calls) == (b"", bytes(_answer(B, "0x02", 5)))
    assert [r[0] for r in w3.requests] == ["multicall"]
