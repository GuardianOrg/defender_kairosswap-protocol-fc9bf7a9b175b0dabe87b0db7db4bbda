"""Multicall3 `aggregate3` encoding for same-block call batches.

Multicall3 executes inside one eth_call, so it can only fold calls that read the
SAME block. A sub-call's `returnData` on success is exactly the bytes a direct
eth_call of that call returns; on failure it is the revert data, with
`success=False` instead of an RPC error.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Sequence

from eth_abi import decode as abi_decode
from eth_abi import encode as abi_encode
from web3 import Web3

if TYPE_CHECKING:                        # data.quorum imports this module
    from data.quorum import QuorumCall

# Same address on every EVM chain it is deployed to (mainnet, Base, Sepolia, …).
MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11"

_SEL_AGGREGATE3 = bytes(Web3.keccak(text="aggregate3((address,bool,bytes)[])")[:4])


def aggregate3_calldata(calls: Sequence["QuorumCall"]) -> str:
    """`aggregate3` calldata for `calls`, every one with allowFailure=true, so a
    reverting member reports `success=False` rather than reverting the batch."""
    members = [
        (Web3.to_checksum_address(c.to), True, bytes.fromhex(c.data.removeprefix("0x")))
        for c in calls
    ]
    return "0x" + (_SEL_AGGREGATE3 + abi_encode(["(address,bool,bytes)[]"], [members])).hex()


def decode_aggregate3(response: bytes, n_calls: int) -> list[tuple[bool, bytes]]:
    """`(success, returnData)` per member, in call order. Raises ValueError when
    the response does not hold exactly `n_calls` results."""
    (results,) = abi_decode(["(bool,bytes)[]"], response)
    if len(results) != n_calls:
        raise ValueError(f"aggregate3 returned {len(results)} results for {n_calls} calls")
    return [(bool(ok), bytes(data)) for ok, data in results]
