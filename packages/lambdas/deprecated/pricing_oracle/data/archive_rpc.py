"""
Archive RPC client for fetching high-frequency intraday rate data.
Calls Aave V3 getReserveData() and Morpho borrowRateView() at historical blocks.
Supplements DefiLlama daily data with hourly granularity for recent 30 days.
"""

import logging
from dataclasses import dataclass
from datetime import datetime
from typing import Dict, List, Tuple

import pandas as pd
from web3 import Web3

from rpc import make_web3_with_fallback

logger = logging.getLogger(__name__)


@dataclass
class RpcFetchResult:
    """Wraps RPC fetch output with error metadata for upstream alerting."""

    df: pd.DataFrame
    errors: int
    total_blocks: int

    @property
    def failure_rate(self) -> float:
        return self.errors / self.total_blocks if self.total_blocks > 0 else 0.0

# ============ ABIs ============

AAVE_DATA_PROVIDER_ABI = [
    {
        "inputs": [{"name": "asset", "type": "address"}],
        "name": "getReserveData",
        "outputs": [
            {"name": "unbacked", "type": "uint256"},
            {"name": "accruedToTreasuryScaled", "type": "uint256"},
            {"name": "totalAToken", "type": "uint256"},
            {"name": "totalStableDebt", "type": "uint256"},
            {"name": "totalVariableDebt", "type": "uint256"},
            {"name": "liquidityRate", "type": "uint256"},
            {"name": "variableBorrowRate", "type": "uint256"},
            {"name": "stableBorrowRate", "type": "uint256"},
            {"name": "averageStableBorrowRate", "type": "uint256"},
            {"name": "liquidityIndex", "type": "uint256"},
            {"name": "variableBorrowIndex", "type": "uint256"},
            {"name": "lastUpdateTimestamp", "type": "uint40"},
        ],
        "stateMutability": "view",
        "type": "function",
    }
]

MORPHO_ABI = [
    {
        "inputs": [{"name": "id", "type": "bytes32"}],
        "name": "market",
        "outputs": [
            {"name": "totalSupplyAssets", "type": "uint128"},
            {"name": "totalSupplyShares", "type": "uint128"},
            {"name": "totalBorrowAssets", "type": "uint128"},
            {"name": "totalBorrowShares", "type": "uint128"},
            {"name": "lastUpdate", "type": "uint128"},
            {"name": "fee", "type": "uint128"},
        ],
        "stateMutability": "view",
        "type": "function",
    },
    {
        "inputs": [{"name": "id", "type": "bytes32"}],
        "name": "idToMarketParams",
        "outputs": [
            {"name": "loanToken", "type": "address"},
            {"name": "collateralToken", "type": "address"},
            {"name": "oracle", "type": "address"},
            {"name": "irm", "type": "address"},
            {"name": "lltv", "type": "uint256"},
        ],
        "stateMutability": "view",
        "type": "function",
    },
]

MORPHO_IRM_ABI = [
    {
        "inputs": [
            {
                "components": [
                    {"name": "loanToken", "type": "address"},
                    {"name": "collateralToken", "type": "address"},
                    {"name": "oracle", "type": "address"},
                    {"name": "irm", "type": "address"},
                    {"name": "lltv", "type": "uint256"},
                ],
                "name": "marketParams",
                "type": "tuple",
            },
            {
                "components": [
                    {"name": "totalSupplyAssets", "type": "uint128"},
                    {"name": "totalSupplyShares", "type": "uint128"},
                    {"name": "totalBorrowAssets", "type": "uint128"},
                    {"name": "totalBorrowShares", "type": "uint128"},
                    {"name": "lastUpdate", "type": "uint128"},
                    {"name": "fee", "type": "uint128"},
                ],
                "name": "market",
                "type": "tuple",
            },
        ],
        "name": "borrowRateView",
        "outputs": [{"name": "", "type": "uint256"}],
        "stateMutability": "view",
        "type": "function",
    }
]

# Aave rates are in RAY (1e27). Convert to WAD (1e18).
RAY = 10**27
WAD = 10**18
SECONDS_PER_YEAR = 365 * 86400


def _ray_to_wad(ray_value: int) -> int:
    """Convert Aave RAY format (1e27) to WAD format (1e18)."""
    return ray_value * WAD // RAY


def _morpho_rate_to_annual_wad(per_second_rate: int) -> int:
    """
    Convert Morpho per-second rate to annualized WAD.
    Morpho borrowRateView returns rate per second in WAD (1e18).
    Annual rate = per_second_rate * SECONDS_PER_YEAR
    """
    return per_second_rate * SECONDS_PER_YEAR


def fetch_aave_rate_history(
    network: str,
    protocol_addresses: Dict[str, str],
    lookback_days: int = 30,
    sample_interval_blocks: int = 150,
    blocks_per_day: int = 43200,
) -> pd.DataFrame:
    """
    Fetch Aave V3 USDC borrow rate at historical blocks via archive RPC.

    Args:
        network: Network name (resolves to tiered archive RPC fallback).
        protocol_addresses: Dict with keys "data_provider" and "usdc"
        lookback_days: How many days back to sample
        sample_interval_blocks: Blocks between each sample
        blocks_per_day: Network-specific blocks per day

    Returns DataFrame with columns:
        block_number (int), timestamp (datetime), rate_wad (int),
        utilization (float), total_variable_debt (int)
    """
    data_provider_addr = protocol_addresses["data_provider"]
    usdc_addr = protocol_addresses["usdc"]

    w3 = make_web3_with_fallback(network, is_archive=True)
    contract = w3.eth.contract(
        address=Web3.to_checksum_address(data_provider_addr),
        abi=AAVE_DATA_PROVIDER_ABI,
    )

    current_block = w3.eth.block_number
    start_block = current_block - (lookback_days * blocks_per_day)

    sample_blocks = list(range(start_block, current_block, sample_interval_blocks))
    logger.info(
        f"Fetching Aave rate history: {len(sample_blocks)} samples "
        f"from block {start_block} to {current_block}"
    )

    records = []
    errors = 0
    for block_num in sample_blocks:
        try:
            result = contract.functions.getReserveData(
                Web3.to_checksum_address(usdc_addr)
            ).call(block_identifier=block_num)

            variable_borrow_rate = result[6]  # variableBorrowRate (RAY)
            total_variable_debt = result[4]
            total_atoken = result[2]

            total = total_variable_debt + total_atoken
            utilization = total_variable_debt / total if total > 0 else 0.0

            block_info = w3.eth.get_block(block_num)
            timestamp = datetime.utcfromtimestamp(block_info["timestamp"])

            records.append(
                {
                    "block_number": block_num,
                    "timestamp": pd.Timestamp(timestamp, tz="UTC"),
                    "rate_wad": _ray_to_wad(variable_borrow_rate),
                    "utilization": utilization,
                    "total_variable_debt": total_variable_debt,
                }
            )
        except Exception as e:
            errors += 1
            if errors <= 5:
                logger.warning(f"  Failed to fetch block {block_num}: {e}")
            continue

    if errors > 0:
        logger.warning(f"  {errors}/{len(sample_blocks)} blocks failed for Aave")

    df = pd.DataFrame(records)
    if not df.empty:
        df = df.sort_values("timestamp").reset_index(drop=True)
        logger.info(
            f"  Aave RPC: {len(df)} points, "
            f"range {df['timestamp'].min()} to {df['timestamp'].max()}"
        )
    return RpcFetchResult(df=df, errors=errors, total_blocks=len(sample_blocks))


def fetch_morpho_rate_history(
    network: str,
    protocol_addresses: Dict[str, str],
    lookback_days: int = 30,
    sample_interval_blocks: int = 150,
    blocks_per_day: int = 43200,
) -> pd.DataFrame:
    """
    Fetch Morpho Blue borrow rate at historical blocks via archive RPC.

    Args:
        network: Network name (resolves to tiered archive RPC fallback).
        protocol_addresses: Dict with keys "morpho" and "market_id"
        lookback_days: How many days back to sample
        sample_interval_blocks: Blocks between each sample
        blocks_per_day: Network-specific blocks per day

    Returns DataFrame with columns:
        block_number (int), timestamp (datetime), rate_wad (int),
        utilization (float), total_borrow (int)
    """
    morpho_addr = protocol_addresses["morpho"]
    market_id_hex = protocol_addresses["market_id"]

    w3 = make_web3_with_fallback(network, is_archive=True)
    morpho = w3.eth.contract(
        address=Web3.to_checksum_address(morpho_addr),
        abi=MORPHO_ABI,
    )

    # Get IRM address and market params (at current block)
    market_id_bytes = bytes.fromhex(market_id_hex[2:])
    market_params = morpho.functions.idToMarketParams(market_id_bytes).call()
    irm_address = market_params[3]

    irm_contract = w3.eth.contract(
        address=Web3.to_checksum_address(irm_address),
        abi=MORPHO_IRM_ABI,
    )

    current_block = w3.eth.block_number
    start_block = current_block - (lookback_days * blocks_per_day)
    sample_blocks = list(range(start_block, current_block, sample_interval_blocks))

    logger.info(
        f"Fetching Morpho rate history: {len(sample_blocks)} samples "
        f"from block {start_block} to {current_block}"
    )

    records = []
    errors = 0
    for block_num in sample_blocks:
        try:
            market_state = morpho.functions.market(market_id_bytes).call(
                block_identifier=block_num
            )
            total_supply = market_state[0]
            total_borrow = market_state[2]

            market_params_tuple = tuple(market_params)
            market_state_tuple = tuple(market_state)
            borrow_rate = irm_contract.functions.borrowRateView(
                market_params_tuple, market_state_tuple
            ).call(block_identifier=block_num)

            utilization = total_borrow / total_supply if total_supply > 0 else 0.0

            block_info = w3.eth.get_block(block_num)
            timestamp = datetime.utcfromtimestamp(block_info["timestamp"])

            records.append(
                {
                    "block_number": block_num,
                    "timestamp": pd.Timestamp(timestamp, tz="UTC"),
                    "rate_wad": _morpho_rate_to_annual_wad(borrow_rate),
                    "utilization": utilization,
                    "total_borrow": total_borrow,
                }
            )
        except Exception as e:
            errors += 1
            if errors <= 5:
                logger.warning(f"  Failed to fetch block {block_num}: {e}")
            continue

    if errors > 0:
        logger.warning(f"  {errors}/{len(sample_blocks)} blocks failed for Morpho")

    df = pd.DataFrame(records)
    if not df.empty:
        df = df.sort_values("timestamp").reset_index(drop=True)
        logger.info(
            f"  Morpho RPC: {len(df)} points, "
            f"range {df['timestamp'].min()} to {df['timestamp'].max()}"
        )
    return RpcFetchResult(df=df, errors=errors, total_blocks=len(sample_blocks))
