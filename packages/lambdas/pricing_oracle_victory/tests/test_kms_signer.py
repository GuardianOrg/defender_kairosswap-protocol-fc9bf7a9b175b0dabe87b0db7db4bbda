"""output/kms_signer — transaction signing, both envelopes, against real eth_account.

The KMS call is the only thing faked: a local secp256k1 key signs the digest and
returns (r, s) exactly as KMS would. Everything else — the hash, low-S
normalization, y-parity recovery, and the final envelope — is the production
code, and the result is decoded by `eth_account` itself to prove the sender.

Why this exists: the type-2 branch called a method that does not exist on
`TypedTransaction`, and nothing noticed until the poster's first live EIP-1559
post failed on mainnet (2026-09-08). The legacy branch had been the only one
ever exercised.
"""

from __future__ import annotations

import pytest
from eth_account import Account
from eth_keys import keys

from output import kms_signer
from output.kms_signer import KmsSigner

PRIV = keys.PrivateKey(b"\x11" * 32)
ADDRESS = PRIV.public_key.to_checksum_address()
TO = "0x345Bb29e5031e3097459102b32c458a865cD6B20"


@pytest.fixture
def signer(monkeypatch):
    s = KmsSigner.__new__(KmsSigner)
    s._kms_key_id = "fake"
    monkeypatch.setattr(s, "get_ethereum_address", lambda: ADDRESS)

    def _sign(digest: bytes):
        sig = PRIV.sign_msg_hash(digest)
        return sig.r, sig.s

    monkeypatch.setattr(s, "_kms_sign", _sign)
    return s


def test_a_type2_transaction_encodes_and_recovers_the_signer(signer):
    tx = {
        "from": ADDRESS, "type": 2, "chainId": 1, "nonce": 119, "gas": 223_107,
        "maxFeePerGas": 1_128_657_118, "maxPriorityFeePerGas": 10_000_000,
        "to": TO, "value": 0, "data": "0x1234",
    }
    raw = signer.sign_transaction(tx, 1)
    assert raw[0] == 0x02, "EIP-2718 envelope: first byte is the tx type"
    assert Account.recover_transaction(raw) == ADDRESS


def test_a_legacy_transaction_still_encodes_and_recovers_the_signer(signer):
    tx = {"from": ADDRESS, "chainId": 8453, "nonce": 7, "gas": 200_000,
          "gasPrice": 2_000_000_000, "to": TO, "value": 0, "data": "0x1234"}
    raw = signer.sign_transaction(tx, 8453)
    assert raw[0] >= 0xC0, "legacy: bare RLP list"
    assert Account.recover_transaction(raw) == ADDRESS


def test_low_s_is_enforced_on_the_typed_path(signer, monkeypatch):
    """A high-S signature from KMS must be normalized before recovery/encoding."""
    def _high_s(digest: bytes):
        sig = PRIV.sign_msg_hash(digest)
        s = sig.s if sig.s > kms_signer.SECP256K1_HALF_N else kms_signer.SECP256K1_N - sig.s
        return sig.r, s

    monkeypatch.setattr(signer, "_kms_sign", _high_s)
    tx = {"from": ADDRESS, "type": 2, "chainId": 1, "nonce": 1, "gas": 21_000,
          "maxFeePerGas": 10**9, "maxPriorityFeePerGas": 10**6, "to": TO, "value": 0, "data": "0x"}
    assert Account.recover_transaction(signer.sign_transaction(tx, 1)) == ADDRESS
