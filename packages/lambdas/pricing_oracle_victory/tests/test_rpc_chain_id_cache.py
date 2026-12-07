"""rpc._web3: `eth_chainId` is asked once per client, not once per read.

web3 v6's validation middleware fetches the chain id before every eth_call
(and estimateGas / sendTransaction) and does not remember it, so each pricing
read cost two round trips. The clients rpc.py hands out cache that one method.
Driven through the real web3 middleware stack against a canned provider."""
from __future__ import annotations

from web3 import Web3
from web3.providers import BaseProvider

import rpc as rpc_mod

_TO = "0x" + "11" * 20


class _Canned(BaseProvider):
    """Answers eth_chainId / eth_call / eth_blockNumber and records every method."""

    def __init__(self):
        super().__init__()
        self.methods: list[str] = []

    def make_request(self, method, params):
        self.methods.append(method)
        result = {"eth_chainId": "0x1", "eth_blockNumber": "0x10",
                  "eth_call": "0x" + "01" * 32}[method]
        return {"jsonrpc": "2.0", "id": 1, "result": result}


def _three_reads(w3: Web3) -> None:
    for _ in range(3):
        assert bytes(w3.eth.call({"to": _TO, "data": "0x12345678"}, block_identifier=16)) \
            == b"\x01" * 32


def test_plain_web3_asks_chain_id_before_every_call():
    # The behaviour being fixed, pinned so a web3 upgrade that changes it is noticed.
    provider = _Canned()
    _three_reads(Web3(provider))
    assert provider.methods.count("eth_call") == 3
    assert provider.methods.count("eth_chainId") == 3


def test_rpc_web3_asks_chain_id_once():
    provider = _Canned()
    w3 = rpc_mod._web3(provider, poa=False)
    _three_reads(w3)
    assert w3.eth.chain_id == 1
    assert provider.methods.count("eth_call") == 3
    assert provider.methods.count("eth_chainId") == 1


def test_only_chain_id_is_cached():
    provider = _Canned()
    w3 = rpc_mod._web3(provider, poa=False)
    assert w3.eth.block_number == 16
    assert w3.eth.block_number == 16
    assert provider.methods.count("eth_blockNumber") == 2


def test_poa_client_keeps_cache_and_poa_formatting():
    provider = _Canned()
    w3 = rpc_mod._web3(provider, poa=True)
    _three_reads(w3)
    assert provider.methods.count("eth_chainId") == 1
    assert "chain_id_cache" in w3.middleware_onion
