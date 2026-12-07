"""Cross-checks the L-11 observed-at EIP-712 digest in `output.kms_signer`.

`encode_typed_data` (eth_account) is an independent EIP-712 implementation. If the
hand-rolled digest builder in kms_signer agrees with it, the field ordering, types and
domain separator are correct EIP-712 — which is what the on-chain `_verifySignatures`
recovers against.

What this canNOT show is that the schema is *this contract's* schema: the domain name,
version and field names below come from the same Python constants the builder uses, so
a drift from `RiskRateOracle.sol` would move both sides together. That half is pinned
in `test_signing_against_contract.py`, which reads the Solidity source. The two are
complementary and neither replaces the other.
"""

from eth_account.messages import encode_typed_data
from eth_utils import keccak

from output.kms_signer import (
    RISK_PREMIUM_EIP712_NAME,
    RISK_PREMIUM_EIP712_VERSION,
    _compute_risk_premium_eip712_digest,
    _encode_packed_int256_array,
    _encode_packed_uint256_array,
)

ORACLE = "0x00000000000000000000000000000000000000A1"
CHAIN_ID = 8453

_EIP712_DOMAIN = [
    {"name": "name", "type": "string"},
    {"name": "version", "type": "string"},
    {"name": "chainId", "type": "uint256"},
    {"name": "verifyingContract", "type": "address"},
]


def _digest(types, primary_type, domain, message):
    """EIP-712 digest via eth_account — the independent reference implementation."""
    full = {
        "types": {"EIP712Domain": _EIP712_DOMAIN, primary_type: types},
        "primaryType": primary_type,
        "domain": domain,
        "message": message,
    }
    sm = encode_typed_data(full_message=full)
    return keccak(b"\x19" + sm.version + sm.header + sm.body)


def test_risk_premium_observed_at_digest_matches_independent_encoding():
    # H-02: the digest binds `observedAt` and does NOT bind any nonce.
    tenors = [7 * 86400, 30 * 86400]
    up = [int(0.02e18), int(0.03e18)]
    lo = [int(0.01e18), int(0.015e18)]
    deadline, observed_at = 1_900_000_600, 1_900_000_000

    got = _compute_risk_premium_eip712_digest(
        ORACLE, CHAIN_ID, deadline, tenors, up, lo, observed_at
    )
    expected = _digest(
        [
            {"name": "deadline", "type": "uint256"},
            {"name": "observedAt", "type": "uint256"},
            {"name": "tenorsHash", "type": "bytes32"},
            {"name": "upRatesHash", "type": "bytes32"},
            {"name": "loRatesHash", "type": "bytes32"},
        ],
        "RiskPremiumUpdate",
        {
            "name": RISK_PREMIUM_EIP712_NAME,
            "version": RISK_PREMIUM_EIP712_VERSION,
            "chainId": CHAIN_ID,
            "verifyingContract": ORACLE,
        },
        {
            "deadline": deadline,
            "observedAt": observed_at,
            "tenorsHash": keccak(_encode_packed_uint256_array(tenors)),
            "upRatesHash": keccak(_encode_packed_int256_array(up)),
            "loRatesHash": keccak(_encode_packed_int256_array(lo)),
        },
    )
    assert got == expected
