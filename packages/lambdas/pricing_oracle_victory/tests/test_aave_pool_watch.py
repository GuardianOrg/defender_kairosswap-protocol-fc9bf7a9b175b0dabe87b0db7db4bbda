"""Aave pool/reserve config watcher — the runtime counterpart to the
CumulativeIndexSupplyAave constructor guard (#1003).

Covers the pure pieces: the read decode, the divergence check, and the vetted
baseline. Slack rendering and the adapter wiring are exercised by the live
smoke run, not here.
"""

from eth_abi import encode as abi_encode

from data.aave_live import (
    AavePoolConfig,
    acknowledged_pool_config,
    decode_pool_config,
    read_pool_config,
)
from monitoring.anomaly import aave_pool_diverged

USDC_MAINNET = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"
BASELINE = {
    "pool_revision": 11,
    "premium_to_protocol": 10000,
    "premium_total": 5,
    "reserve_factor": 1000,
}


def _responses(revision, to_protocol, total, reserve_factor):
    """Craft the four eth_call return words `pool_config_calls` expects:
    POOL_REVISION (uint256), the two premiums (uint128), and the
    getReserveConfigurationData struct (5 uint256 + 5 bool, reserveFactor @ idx4)."""
    return [
        abi_encode(["uint256"], [revision]),
        abi_encode(["uint128"], [to_protocol]),
        abi_encode(["uint128"], [total]),
        abi_encode(
            ["uint256"] * 5 + ["bool"] * 5,
            [6, 7500, 7800, 10450, reserve_factor, True, True, False, True, False],
        ),
    ]


def test_decode_pool_config_reads_every_field():
    cfg = decode_pool_config(_responses(11, 10000, 5, 1000))
    assert cfg == AavePoolConfig(
        pool_revision=11, premium_to_protocol=10000, premium_total=5, reserve_factor=1000
    )


def test_read_pool_config_batches_four_calls_through_executor():
    seen = {}

    def run(calls):
        seen["n"] = len(calls)
        return _responses(11, 10000, 5, 1000)

    cfg = read_pool_config(run, USDC_MAINNET, USDC_MAINNET, USDC_MAINNET)
    assert seen["n"] == 4  # 3 pool getters + reserve config
    assert cfg.pool_revision == 11 and cfg.reserve_factor == 1000


def test_diverged_empty_on_exact_match():
    assert aave_pool_diverged(dict(BASELINE), BASELINE) == []


def test_diverged_flags_each_changed_field_sorted():
    live = dict(BASELINE, premium_to_protocol=9000, reserve_factor=1500)
    assert aave_pool_diverged(live, BASELINE) == ["premium_to_protocol", "reserve_factor"]


def test_diverged_ignores_fields_absent_from_baseline():
    # a partial baseline must not false-alarm on a field it doesn't list
    assert aave_pool_diverged(dict(BASELINE, extra=1), {"pool_revision": 11}) == []


def test_acknowledged_baseline_seeded_and_case_insensitive():
    assert acknowledged_pool_config("mainnet", USDC_MAINNET) == BASELINE
    assert acknowledged_pool_config("mainnet", USDC_MAINNET.lower()) == BASELINE
    assert acknowledged_pool_config("base", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913") == BASELINE
    assert acknowledged_pool_config("mainnet", "0xdeadbeef") is None
