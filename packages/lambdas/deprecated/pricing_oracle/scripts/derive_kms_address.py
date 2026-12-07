#!/usr/bin/env python3
"""
Derive the Ethereum address from an AWS KMS secp256k1 key.

Usage:
    python3 derive_kms_address.py <KEY_ID_OR_ALIAS>
    python3 derive_kms_address.py alias/kairos-oracle-signer
    python3 derive_kms_address.py abcd1234-5678-...

The derived address is the one to:
  - Register as an authorized signer in the oracle contract
  - Fund with ETH for gas on the target chain
"""

import sys

import boto3
from eth_utils import keccak, to_checksum_address


def parse_der_public_key(der_bytes: bytes) -> bytes:
    """Extract the 65-byte uncompressed EC point from DER-encoded SubjectPublicKeyInfo."""
    # The uncompressed point (04 || x || y) is always the last 65 bytes
    # of the DER-encoded SubjectPublicKeyInfo for secp256k1
    if len(der_bytes) < 65:
        raise ValueError("DER public key too short")
    uncompressed = der_bytes[-65:]
    if uncompressed[0] != 0x04:
        raise ValueError(f"Expected 0x04 prefix, got 0x{uncompressed[0]:02x}")
    return uncompressed


def derive_address(key_id: str, profile: str = "kairos", region: str = "us-east-1") -> str:
    """Derive the Ethereum address from a KMS key."""
    session = boto3.Session(profile_name=profile, region_name=region)
    kms = session.client("kms")

    response = kms.get_public_key(KeyId=key_id)

    # Verify it's a secp256k1 key
    spec = response.get("KeySpec", "")
    if spec != "ECC_SECG_P256K1":
        raise ValueError(f"Key is {spec}, expected ECC_SECG_P256K1")

    der_public_key = response["PublicKey"]
    uncompressed_point = parse_der_public_key(der_public_key)

    # Ethereum address = last 20 bytes of keccak256(x || y)
    # Strip the 0x04 prefix, leaving 64 bytes
    address_bytes = keccak(uncompressed_point[1:])[-20:]
    return to_checksum_address(address_bytes)


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("Usage: python3 derive_kms_address.py <KEY_ID_OR_ALIAS>")
        print("       python3 derive_kms_address.py alias/kairos-oracle-signer")
        sys.exit(1)

    key_id = sys.argv[1]
    address = derive_address(key_id)

    print(f"\nKMS Key:           {key_id}")
    print(f"Ethereum Address:  {address}")
    print(f"\nExport for deployment:")
    print(f"  export KMS_ORACLE_SIGNER_ADDRESS={address}")
    print(f"  export KMS_ORACLE_SIGNER_KEY_ID={key_id}")
