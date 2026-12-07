"""Session 12 — the signature the contract will actually recover.

`test_observed_at_digest.py` already cross-checks the digest against
`eth_account`'s independent EIP-712 encoder. That proves the hand-rolled builder is
*correct EIP-712*. It does not prove it is **this contract's** EIP-712: the domain
name, the version and every field name are fed to both sides from the same Python
constants, so if those drifted from `RiskRateOracle.sol` the two would drift
together and the test would stay green.

So the first half here pins the Python constants to the Solidity source. The second
half drives `_kms_sign → low-S → _recover_v` with a fake KMS backed by a real local
key, and checks the assembled 65 bytes recover to the signer — the same `ecrecover`
`BaseTimelockedOracle._verifySignatures` performs.

Nothing here calls AWS.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest
from eth_keys import keys as eth_keys
from eth_utils import keccak

from output import kms_signer as ks

_SOL = (Path(__file__).resolve().parents[3] / "hardhat" / "contracts"
        / "oracles" / "RiskRateOracle.sol")


def _solidity_source() -> str:
    if not _SOL.is_file():
        pytest.skip("hardhat contracts not present")
    return _SOL.read_text()


# ── the Python constants vs the Solidity source ───────────────────────

def test_the_typehash_string_is_the_contract_s_typehash_string():
    """`RISK_PREMIUM_UPDATE_TYPEHASH` is a hash of a string literal that exists in two
    repos. A field renamed or reordered on the Solidity side changes the typehash,
    every signature stops recovering to an authorized signer, and every post reverts
    `UnauthorizedSigner` — which reads like a key problem, not a schema one."""
    m = re.search(r'"(RiskPremiumUpdate\([^"]*\))"', _solidity_source())
    assert m, "could not find the typehash string in RiskRateOracle.sol"
    assert keccak(text=m.group(1)) == ks.RISK_PREMIUM_UPDATE_TYPEHASH, (
        f"contract signs {m.group(1)!r}; the lambda signs a different string"
    )


def test_the_domain_name_and_version_are_the_contract_s():
    """The domain separator mixes in the EIP712 name and version passed to the
    `BaseTimelockedOracle` constructor. They are string literals at the bottom of
    RiskRateOracle's constructor call and nothing else references them."""
    src = _solidity_source()
    m = re.search(r'"(KairosRiskPremiumOracle)"\s*,\s*"([^"]+)"', src)
    assert m, "could not find the EIP712 domain literals in RiskRateOracle.sol"
    assert (ks.RISK_PREMIUM_EIP712_NAME, ks.RISK_PREMIUM_EIP712_VERSION) == m.groups()


def test_the_signed_field_order_matches_the_struct_hash_in_the_contract():
    """`abi.encode(TYPEHASH, deadline, observedAt, tenorsHash, upRatesHash,
    loRatesHash)` — the ORDER is part of the digest. Reordering two same-typed fields
    is invisible to every other check in this suite. H-02 removed `forecastNonce` from
    this list; the assertion below is what catches the next such change."""
    m = re.search(r'"RiskPremiumUpdate\(([^"]*)\)"', _solidity_source())
    fields = [p.strip().split(" ")[-1] for p in m.group(1).split(",")]
    assert fields == ["deadline", "observedAt", "tenorsHash",
                      "upRatesHash", "loRatesHash"]


# ── the signature bytes ───────────────────────────────────────────────

_PRIV = eth_keys.PrivateKey(bytes.fromhex(
    "4c0883a69102937d6231471b5dbb6204fe512961708279e6d13b3a4e2b1b98c1"))


def _der(r: int, s: int) -> bytes:
    """DER-encode (r, s) the way KMS returns them, including the leading zero byte
    DER requires when the high bit of the first byte is set."""
    def _int(v: int) -> bytes:
        b = v.to_bytes(32, "big").lstrip(b"\x00") or b"\x00"
        if b[0] & 0x80:
            b = b"\x00" + b
        return b"\x02" + bytes([len(b)]) + b

    body = _int(r) + _int(s)
    return b"\x30" + bytes([len(body)]) + body


class _FakeKms:
    """Stands in for boto3's KMS client: signs with a local key, answers in the
    shapes the real API uses (DER signature, DER SubjectPublicKeyInfo)."""

    def __init__(self, force_high_s: bool = False):
        self.force_high_s = force_high_s

    def get_public_key(self, KeyId):  # noqa: N803 — boto3's casing
        # SPKI wrapper contents are ignored; the parser takes the trailing 65 bytes.
        return {"PublicKey": b"\x00" * 23 + b"\x04" + _PRIV.public_key.to_bytes()}

    def sign(self, KeyId, Message, MessageType, SigningAlgorithm):  # noqa: N803
        sig = _PRIV.sign_msg_hash(Message)
        r, s = sig.r, sig.s
        if self.force_high_s:
            s = ks.SECP256K1_N - s
        return {"Signature": _der(r, s)}


def _signer(force_high_s: bool = False) -> ks.KmsSigner:
    s = ks.KmsSigner.__new__(ks.KmsSigner)
    s._kms_key_id = "fake"
    s._kms = _FakeKms(force_high_s)
    s._address = None
    s._public_key_bytes = None
    return s


def test_the_address_derived_from_the_kms_public_key_is_the_signer_s():
    assert _signer().get_ethereum_address() == _PRIV.public_key.to_checksum_address()


@pytest.mark.parametrize("high_s", [False, True], ids=["low-s", "high-s"])
def test_the_assembled_signature_recovers_to_the_signer(high_s):
    """The whole point of the module. `_verifySignatures` does `ECDSA.recover(digest,
    sig)` and compares against its authorized set — so the 65 bytes must recover, and
    must do so whether or not KMS handed back a high-S signature. eth_keys never
    produces high-S, so that branch is only reachable with a fake that forces it."""
    signer = _signer(high_s)
    address = signer.get_ethereum_address()
    sig = signer.sign_risk_premium_update(
        oracle_address="0x00000000000000000000000000000000000000A1",
        chain_id=8453, deadline=1_900_000_600,
        tenors=[86400, 2592000], up_rates=[int(6e16), int(9e16)],
        lo_rates=[int(5e15), int(8e15)], observed_at=1_900_000_000,
    )
    assert len(sig) == 65
    r, s, v = int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:64], "big"), sig[64]
    assert v in (27, 28)
    assert s <= ks.SECP256K1_HALF_N, "high-S signature — OZ's ECDSA.recover rejects it"

    digest = ks._compute_risk_premium_eip712_digest(
        "0x00000000000000000000000000000000000000A1", 8453, 1_900_000_600,
        [86400, 2592000], [int(6e16), int(9e16)], [int(5e15), int(8e15)], 1_900_000_000,
    )
    recovered = eth_keys.Signature(vrs=(v - 27, r, s)).recover_public_key_from_msg_hash(digest)
    assert recovered.to_checksum_address() == address


def test_the_digest_binds_the_rates():
    """Same deadline, same tenors, one different premium — the signature must differ,
    or a signature could be lifted onto a different curve."""
    signer = _signer()
    common = dict(oracle_address="0x00000000000000000000000000000000000000A1",
                  chain_id=8453, deadline=1_900_000_600,
                  tenors=[86400], observed_at=1_900_000_000)
    a = signer.sign_risk_premium_update(up_rates=[int(6e16)], lo_rates=[int(5e15)], **common)
    b = signer.sign_risk_premium_update(up_rates=[int(7e16)], lo_rates=[int(5e15)], **common)
    assert a != b


def test_a_key_that_is_not_the_cached_address_fails_before_broadcast(monkeypatch):
    """`_recover_v` is the last local gate: if KMS signs with a key that does not match
    the derived address, it raises instead of returning bytes we would broadcast and
    watch revert `UnauthorizedSigner` on chain."""
    signer = _signer()
    signer.get_ethereum_address()
    signer._address = "0x000000000000000000000000000000000000dEaD"
    with pytest.raises(ValueError, match="Could not recover v"):
        signer.sign_risk_premium_update(
            oracle_address="0x00000000000000000000000000000000000000A1",
            chain_id=8453, deadline=1_900_000_600,
            tenors=[86400], up_rates=[int(6e16)], lo_rates=[int(5e15)],
            observed_at=1_900_000_000,
        )


# ── DER parsing ───────────────────────────────────────────────────────

def test_der_parsing_survives_the_leading_zero_pad():
    """DER prepends a zero byte when the high bit of the first content byte is set, so
    r and s are 32 or 33 bytes depending on their value. Both must parse."""
    r = 0xFF << 248 | 1          # high bit set → 33-byte DER integer
    s = 0x01 << 248 | 1          # high bit clear → 32 bytes
    assert ks._parse_der_signature(_der(r, s)) == (r, s)
