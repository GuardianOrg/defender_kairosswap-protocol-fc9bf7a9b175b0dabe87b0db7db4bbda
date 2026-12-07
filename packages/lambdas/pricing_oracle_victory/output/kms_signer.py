"""
AWS KMS secp256k1 signer for the dual-sided risk-premium oracle.

Signs `RiskPremiumUpdate` payloads with an HSM-backed KMS key (ECC_SECG_P256K1).
The private key never leaves the HSM — signing happens via KMS API calls.

    signer = KmsSigner(kms_key_id="alias/kairos-oracle-signer")
    address = signer.get_ethereum_address()
    signature = signer.sign_risk_premium_update(
        oracle_address=..., chain_id=8453, deadline=...,
        tenors=[...], up_rates=[...], lo_rates=[...], observed_at=...,
    )

ONE signing schema, deliberately. This file previously carried three — the
dual-sided one above plus `ForecastUpdate` and the single-rate `RiskRateUpdate`,
inherited from the retired `pricing_oracle` lambda that its header told us to stay
in sync with. That lambda was retired on 2026-07-01 (`deprecated/pricing_oracle/`,
built by no workflow) and the two copies had long since diverged anyway, so the
instruction protected nothing. The removed `ForecastUpdate` path in particular
signed a PRE-L-11 schema — no signer-attested `observedAt` — whenever it was called
with `observed_at=None`, which made a closed audit finding one argument away in the
one file whose entire job is producing signatures. Unreachable is not the same as
absent. Re-add a schema only when something actually posts it.
"""

import logging
from typing import Optional, Tuple

import boto3
from eth_abi import encode as abi_encode
from eth_keys import keys as eth_keys
from eth_utils import keccak, to_checksum_address

logger = logging.getLogger(__name__)

# secp256k1 curve order
SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
SECP256K1_HALF_N = SECP256K1_N // 2

# EIP-712 constants (must match the Solidity contract — pinned against
# RiskRateOracle.sol by tests/test_signing_against_contract.py).
EIP712_DOMAIN_TYPEHASH = keccak(
    b"EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
)

# Dual-sided RiskRateOracle (postRiskPremiums) EIP-712 constants.
# Typehash carries a signer-attested `observedAt` (audit L-11) and NO nonce (H-02):
# the digest must not bind to the confirmation-dependent on-chain forecastNonce.
RISK_PREMIUM_UPDATE_TYPEHASH = keccak(
    b"RiskPremiumUpdate(uint256 deadline,uint256 observedAt,bytes32 tenorsHash,bytes32 upRatesHash,bytes32 loRatesHash)"
)
RISK_PREMIUM_EIP712_NAME = "KairosRiskPremiumOracle"
RISK_PREMIUM_EIP712_VERSION = "1"


class KmsSigner:
    """AWS KMS-backed Ethereum signer for oracle forecast updates."""

    def __init__(self, kms_key_id: str, region: str = "us-east-1"):
        self._kms_key_id = kms_key_id
        self._kms = boto3.client("kms", region_name=region)
        self._address: Optional[str] = None
        self._public_key_bytes: Optional[bytes] = None

    def get_ethereum_address(self) -> str:
        """
        Derive the Ethereum address from the KMS public key.
        Result is cached after the first call.
        """
        if self._address is not None:
            return self._address

        response = self._kms.get_public_key(KeyId=self._kms_key_id)
        der_public_key = response["PublicKey"]

        # Parse DER-encoded SubjectPublicKeyInfo to extract the 65-byte
        # uncompressed EC point (04 || x || y)
        uncompressed_point = _parse_der_public_key(der_public_key)

        # Ethereum address = last 20 bytes of keccak256(x || y)
        # Strip the 0x04 prefix (1 byte), leaving 64 bytes of x || y
        address_bytes = keccak(uncompressed_point[1:])[-20:]
        self._address = to_checksum_address(address_bytes)
        self._public_key_bytes = uncompressed_point

        logger.info(f"KMS signer address: {self._address}")
        return self._address

    def sign_risk_premium_update(
        self,
        oracle_address: str,
        chain_id: int,
        deadline: int,
        tenors: list,
        up_rates: list,
        lo_rates: list,
        observed_at: int,
    ) -> bytes:
        """
        Sign an EIP-712 RiskPremiumUpdate (dual-sided) and return the 65-byte signature.

        Matches `RiskRateOracle.RISK_PREMIUM_UPDATE_TYPEHASH`. Both rate vectors
        are signed together so the upper/lower pair is atomic — a partial post
        cannot exist on chain.

        Args:
            oracle_address: The RiskRateOracle contract address.
            chain_id: Target chain ID.
            deadline: Unix timestamp after which the signature expires.
            tenors: Tenor bucket durations in seconds.
            up_rates: Upper premium per tenor (WAD as int).
            lo_rates: Lower premium per tenor (WAD as int).
            observed_at: Signer-attested observation time (unix seconds), bound into
                the digest per audit L-11. This is also the ordering/replay key —
                the digest deliberately does NOT bind the on-chain nonce (H-02).

        Returns:
            65-byte signature: r (32) + s (32) + v (1).
        """
        digest = _compute_risk_premium_eip712_digest(
            oracle_address, chain_id, deadline, tenors, up_rates, lo_rates,
            observed_at,
        )

        r, s = self._kms_sign(digest)
        if s > SECP256K1_HALF_N:
            s = SECP256K1_N - s

        address = self.get_ethereum_address()
        v = _recover_v(digest, r, s, address)

        sig = r.to_bytes(32, "big") + s.to_bytes(32, "big") + bytes([v])
        logger.info(f"Signed risk premium update: observed_at={observed_at}, deadline={deadline}")
        return sig

    def sign_transaction(self, unsigned_tx: dict, chain_id: int) -> bytes:
        """
        Sign a raw Ethereum transaction using KMS.

        Supports both legacy (gasPrice) and EIP-1559 (maxFeePerGas) transactions.

        Args:
            unsigned_tx: Transaction dict (to, value, data, nonce, gas, gasPrice/maxFeePerGas, chainId)
            chain_id: Chain ID for EIP-155 (legacy) or inclusion in typed payload (EIP-1559)

        Returns:
            Signed transaction bytes ready for send_raw_transaction()
        """
        tx_for_signing = {k: v for k, v in unsigned_tx.items() if k != "from"}

        is_typed = (
            "maxFeePerGas" in tx_for_signing
            or "maxPriorityFeePerGas" in tx_for_signing
            or tx_for_signing.get("type") in (1, 2, "0x1", "0x2")
        )

        if is_typed:
            # Typed transactions require chainId in the payload itself
            if "chainId" not in tx_for_signing:
                tx_for_signing["chainId"] = chain_id
            return self._sign_typed_transaction(tx_for_signing)
        else:
            return self._sign_legacy_transaction(tx_for_signing, chain_id)

    def _sign_legacy_transaction(self, tx_for_signing: dict, chain_id: int) -> bytes:
        """Sign a legacy (type 0) transaction using EIP-155."""
        from eth_account._utils.legacy_transactions import (
            serializable_unsigned_transaction_from_dict,
            encode_transaction,
        )

        unsigned = serializable_unsigned_transaction_from_dict(tx_for_signing)
        tx_hash = unsigned.hash()

        r, s = self._kms_sign(tx_hash)
        if s > SECP256K1_HALF_N:
            s = SECP256K1_N - s

        address = self.get_ethereum_address()
        v_raw = _recover_v(tx_hash, r, s, address)
        v = (chain_id * 2 + 35) + (v_raw - 27)

        return encode_transaction(unsigned, (v, r, s))

    def _sign_typed_transaction(self, tx_for_signing: dict) -> bytes:
        """Sign an EIP-1559 (type 2) or EIP-2930 (type 1) typed transaction.

        Encoding goes through eth_account's own `encode_transaction`, the same
        helper `Account.sign_transaction` uses: it re-builds the typed
        transaction with (v, r, s) and emits the `0x02 || rlp(...)` envelope.
        (An earlier version called a `vrs_encode` method that does not exist
        on TypedTransaction — the path was never exercised until the poster
        started sending type-2 transactions; pinned by tests/test_kms_signer.py.)
        """
        from eth_account._utils.signing import encode_transaction
        from eth_account._utils.typed_transactions import TypedTransaction

        typed_tx = TypedTransaction.from_dict(tx_for_signing)
        tx_hash = typed_tx.hash()

        r, s = self._kms_sign(tx_hash)
        if s > SECP256K1_HALF_N:
            s = SECP256K1_N - s

        # Typed transactions carry y_parity: v = 0 or 1 (not 27/28)
        address = self.get_ethereum_address()
        v_raw = _recover_v(tx_hash, r, s, address)
        v = v_raw - 27

        return encode_transaction(typed_tx, (v, r, s))

    def _kms_sign(self, digest: bytes) -> Tuple[int, int]:
        """
        Sign a 32-byte digest using KMS and return (r, s).

        KMS is called with MessageType=DIGEST so it treats the input
        as a pre-hashed digest and signs directly with ECDSA over secp256k1.
        """
        response = self._kms.sign(
            KeyId=self._kms_key_id,
            Message=digest,
            MessageType="DIGEST",
            SigningAlgorithm="ECDSA_SHA_256",
        )

        der_signature = response["Signature"]
        r, s = _parse_der_signature(der_signature)
        return r, s


# ============ EIP-712 Digest Computation ============


def _compute_risk_premium_eip712_digest(
    oracle_address: str,
    chain_id: int,
    deadline: int,
    tenors: list,
    up_rates: list,
    lo_rates: list,
    observed_at: int,
) -> bytes:
    """Compute the EIP-712 typed data hash for a RiskPremiumUpdate (dual-sided).

    Binds the signer-attested `observed_at` into the digest (audit L-11). Does NOT
    bind the on-chain forecastNonce (H-02) — ordering is enforced by observed_at.
    """
    domain_separator = keccak(
        abi_encode(
            ["bytes32", "bytes32", "bytes32", "uint256", "address"],
            [
                EIP712_DOMAIN_TYPEHASH,
                keccak(RISK_PREMIUM_EIP712_NAME.encode()),
                keccak(RISK_PREMIUM_EIP712_VERSION.encode()),
                chain_id,
                oracle_address,
            ],
        )
    )
    tenors_hash = keccak(_encode_packed_uint256_array(tenors))
    up_rates_hash = keccak(_encode_packed_int256_array(up_rates))
    lo_rates_hash = keccak(_encode_packed_int256_array(lo_rates))

    struct_hash = keccak(
        abi_encode(
            ["bytes32", "uint256", "uint256", "bytes32", "bytes32", "bytes32"],
            [
                RISK_PREMIUM_UPDATE_TYPEHASH,
                deadline,
                observed_at,
                tenors_hash,
                up_rates_hash,
                lo_rates_hash,
            ],
        )
    )
    return keccak(b"\x19\x01" + domain_separator + struct_hash)


def _encode_packed_uint256_array(values: list) -> bytes:
    """Equivalent to Solidity's abi.encodePacked(uint256[])."""
    return b"".join(v.to_bytes(32, "big") for v in values)


def _encode_packed_int256_array(values: list) -> bytes:
    """Equivalent to Solidity's abi.encodePacked(int256[])."""
    return b"".join(
        v.to_bytes(32, "big", signed=True) for v in values
    )


# ============ DER Parsing ============


def _parse_der_signature(der_bytes: bytes) -> Tuple[int, int]:
    """
    Parse a DER-encoded ECDSA signature into (r, s) integers.

    DER format: 30 <total_len> 02 <r_len> <r_bytes> 02 <s_len> <s_bytes>
    """
    if der_bytes[0] != 0x30:
        raise ValueError("Invalid DER signature: missing SEQUENCE tag")

    offset = 2  # skip SEQUENCE tag and length

    # Parse r
    if der_bytes[offset] != 0x02:
        raise ValueError("Invalid DER signature: missing INTEGER tag for r")
    offset += 1
    r_len = der_bytes[offset]
    offset += 1
    r_bytes = der_bytes[offset : offset + r_len]
    offset += r_len

    # Parse s
    if der_bytes[offset] != 0x02:
        raise ValueError("Invalid DER signature: missing INTEGER tag for s")
    offset += 1
    s_len = der_bytes[offset]
    offset += 1
    s_bytes = der_bytes[offset : offset + s_len]

    # Strip leading zero bytes (DER integer encoding pads if high bit set)
    r = int.from_bytes(r_bytes, "big")
    s = int.from_bytes(s_bytes, "big")

    return r, s


def _parse_der_public_key(der_bytes: bytes) -> bytes:
    """
    Parse a DER-encoded SubjectPublicKeyInfo to extract the uncompressed
    EC point (65 bytes: 04 || x || y).

    For secp256k1 keys from AWS KMS, the 88-byte DER structure is:
    SEQUENCE { SEQUENCE { OID, OID }, BIT STRING { 0x00, 0x04, x(32), y(32) } }
    The uncompressed point is always the last 65 bytes.
    """
    if len(der_bytes) < 65:
        raise ValueError("DER public key too short")
    uncompressed = der_bytes[-65:]
    if uncompressed[0] != 0x04:
        raise ValueError(f"Expected 0x04 prefix, got 0x{uncompressed[0]:02x}")
    return uncompressed


# ============ V Recovery ============


def _recover_v(digest: bytes, r: int, s: int, expected_address: str) -> int:
    """
    Recover the v value (27 or 28) by trying both and comparing
    the recovered address against the expected KMS-derived address.

    eth_keys uses v=0/1 internally; Ethereum transactions use v=27/28.
    """
    for v_raw in (0, 1):
        try:
            sig = eth_keys.Signature(
                vrs=(v_raw, r, s)
            )
            recovered_key = sig.recover_public_key_from_msg_hash(digest)
            recovered_addr = recovered_key.to_checksum_address()
            if recovered_addr.lower() == expected_address.lower():
                return v_raw + 27  # Convert to Ethereum v (27/28)
        except Exception:
            continue

    raise ValueError(
        f"Could not recover v for address {expected_address}. "
        "The KMS key may not be secp256k1 or the digest is incorrect."
    )
