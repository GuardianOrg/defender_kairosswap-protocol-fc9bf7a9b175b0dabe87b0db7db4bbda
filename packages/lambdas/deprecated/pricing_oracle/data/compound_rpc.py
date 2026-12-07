"""
Archive RPC client for fetching Compound V3 (Comet) rate history.

Compound V3 uses a deterministic kink-based interest rate model:
- Below kink: rate = base + slope_low * utilization
- Above kink: rate = base + slope_low * kink + slope_high * (utilization - kink)

All rate data comes from the Comet contract's getUtilization() and getBorrowRate().
"""

import logging
from datetime import datetime
from typing import Dict

import pandas as pd
from web3 import Web3

from data.archive_rpc import RpcFetchResult
from rpc import make_web3_with_fallback

logger = logging.getLogger(__name__)

WAD = 10**18
SECONDS_PER_YEAR = 365 * 86400

# Compound V3 Comet ABI (minimal — only what we need)
COMET_ABI = [
    {
        "inputs": [],
        "name": "getUtilization",
        "outputs": [{"name": "", "type": "uint256"}],
        "stateMutability": "view",
        "type": "function",
    },
    {
        "inputs": [{"name": "utilization", "type": "uint256"}],
        "name": "getBorrowRate",
        "outputs": [{"name": "", "type": "uint64"}],
        "stateMutability": "view",
        "type": "function",
    },
    # Kink IRM parameters — stored directly on the Comet contract
    {
        "inputs": [],
        "name": "borrowPerSecondInterestRateBase",
        "outputs": [{"name": "", "type": "uint256"}],
        "stateMutability": "view",
        "type": "function",
    },
    {
        "inputs": [],
        "name": "borrowPerSecondInterestRateSlopeLow",
        "outputs": [{"name": "", "type": "uint256"}],
        "stateMutability": "view",
        "type": "function",
    },
    {
        "inputs": [],
        "name": "borrowPerSecondInterestRateSlopeHigh",
        "outputs": [{"name": "", "type": "uint256"}],
        "stateMutability": "view",
        "type": "function",
    },
    {
        "inputs": [],
        "name": "borrowKink",
        "outputs": [{"name": "", "type": "uint256"}],
        "stateMutability": "view",
        "type": "function",
    },
]


def _per_second_to_annual_wad(per_second_rate: int) -> int:
    """Convert Compound per-second rate (scaled 1e18) to annualized WAD."""
    return per_second_rate * SECONDS_PER_YEAR


def fetch_compound_rate_history(
    network: str,
    protocol_addresses: Dict[str, str],
    lookback_days: int = 30,
    sample_interval_blocks: int = 150,
    blocks_per_day: int = 7200,
) -> pd.DataFrame:
    """
    Fetch Compound V3 (Comet) borrow rate at historical blocks via archive RPC.

    Args:
        network: Network name (resolves to tiered archive RPC fallback).
        protocol_addresses: Dict with key "comet_usdc" (Comet proxy address)
        lookback_days: How many days back to sample
        sample_interval_blocks: Blocks between each sample
        blocks_per_day: Network-specific blocks per day (mainnet ~7200)

    Returns DataFrame with columns:
        block_number (int), timestamp (datetime), rate_wad (int),
        utilization (float)
    """
    comet_addr = protocol_addresses["comet_usdc"]

    w3 = make_web3_with_fallback(network, is_archive=True)
    comet = w3.eth.contract(
        address=Web3.to_checksum_address(comet_addr),
        abi=COMET_ABI,
    )

    current_block = w3.eth.block_number
    start_block = current_block - (lookback_days * blocks_per_day)

    sample_blocks = list(range(start_block, current_block, sample_interval_blocks))
    logger.info(
        f"Fetching Compound V3 rate history: {len(sample_blocks)} samples "
        f"from block {start_block} to {current_block}"
    )

    records = []
    errors = 0
    for block_num in sample_blocks:
        try:
            # getUtilization() returns a value scaled to 1e18
            utilization_raw = comet.functions.getUtilization().call(
                block_identifier=block_num
            )
            utilization = utilization_raw / 1e18

            # getBorrowRate(utilization) returns per-second rate scaled 1e18
            borrow_rate = comet.functions.getBorrowRate(utilization_raw).call(
                block_identifier=block_num
            )

            block_info = w3.eth.get_block(block_num)
            timestamp = datetime.utcfromtimestamp(block_info["timestamp"])

            records.append(
                {
                    "block_number": block_num,
                    "timestamp": pd.Timestamp(timestamp, tz="UTC"),
                    "rate_wad": _per_second_to_annual_wad(borrow_rate),
                    "utilization": utilization,
                }
            )
        except Exception as e:
            errors += 1
            if errors <= 5:
                logger.warning(f"  Failed to fetch block {block_num}: {e}")
            continue

    if errors > 0:
        logger.warning(f"  {errors}/{len(sample_blocks)} blocks failed for Compound V3")

    df = pd.DataFrame(records)
    if not df.empty:
        df = df.sort_values("timestamp").reset_index(drop=True)
        logger.info(
            f"  Compound V3 RPC: {len(df)} points, "
            f"range {df['timestamp'].min()} to {df['timestamp'].max()}"
        )
    return RpcFetchResult(df=df, errors=errors, total_blocks=len(sample_blocks))
