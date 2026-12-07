"""
Data fetchers for ETH staking yield.

ETH staking yield has no utilization metric. It's driven by:
- Gas prices / MEV tips (execution layer rewards)
- Consensus rewards (issuance schedule)

Data sources:
- Gas prices: Archive RPC (eth_getBlockByNumber → baseFeePerGas)
- Staking yield history: DefiLlama yield API (Lido stETH)
"""

import logging
import math
from datetime import datetime, timedelta, timezone
from typing import Dict, Optional

import numpy as np
import pandas as pd
import requests

from config import DEFILLAMA_BASE_URL
from rpc import make_web3_with_fallback

logger = logging.getLogger(__name__)

REQUEST_TIMEOUT = 15


def fetch_gas_price_history(
    network: str = "mainnet",
    num_days: int = 180,
    sample_interval_blocks: int = 300,
    blocks_per_day: int = 7200,
) -> Optional[pd.DataFrame]:
    """
    Fetch historical base fee per gas from archive RPC.

    Uses eth_getBlockByNumber to read baseFeePerGas (EIP-1559).
    `network` resolves to the tiered archive RPC fallback (mainnet by default).

    Returns DataFrame: block_number, timestamp, base_fee_gwei
    Returns None if fetch fails.
    """
    try:
        w3 = make_web3_with_fallback(network, is_archive=True)
        current_block = w3.eth.block_number
        start_block = current_block - (num_days * blocks_per_day)

        sample_blocks = list(range(start_block, current_block, sample_interval_blocks))
        logger.info(f"Fetching gas price history: {len(sample_blocks)} samples")

        records = []
        errors = 0
        for block_num in sample_blocks:
            try:
                block = w3.eth.get_block(block_num)
                base_fee = block.get("baseFeePerGas", 0)
                timestamp = datetime.utcfromtimestamp(block["timestamp"])

                records.append({
                    "block_number": block_num,
                    "timestamp": pd.Timestamp(timestamp, tz="UTC"),
                    "base_fee_gwei": base_fee / 1e9,
                })
            except Exception as e:
                errors += 1
                if errors <= 5:
                    logger.warning(f"  Failed to fetch block {block_num}: {e}")
                continue

        if errors > 0:
            logger.warning(f"  {errors}/{len(sample_blocks)} blocks failed for gas prices")

        df = pd.DataFrame(records)
        if not df.empty:
            df = df.sort_values("timestamp").reset_index(drop=True)
            logger.info(f"  Gas prices: {len(df)} points, "
                       f"latest {df['base_fee_gwei'].iloc[-1]:.1f} gwei")
        return df

    except Exception as e:
        logger.error(f"Gas price history fetch failed: {e}")
        return None


def fetch_staking_yield_history(
    rpc_url: str,
    protocol_addresses: Dict[str, str],
    lookback_days: int = 30,
    sample_interval_blocks: int = 150,
    blocks_per_day: int = 7200,
) -> pd.DataFrame:
    """
    Fetch ETH staking yield history.

    Primary source: DefiLlama yield API for Lido stETH.
    Composite of consensus rewards + execution rewards (MEV/tips).

    Returns DataFrame with columns:
        block_number (int), timestamp (datetime), rate_wad (int),
        utilization (float — always None for staking)

    Note: block_number is synthetic (mapped from timestamps) since staking
    yield is not per-block data. utilization is set to None since staking
    has no utilization metric.
    """
    WAD = 10**18

    try:
        # Fetch from DefiLlama yield API for Lido stETH
        lido_pool_id = "747c1d2a-c668-4682-b9f9-296708a3dd90"
        url = f"{DEFILLAMA_BASE_URL}/chart/{lido_pool_id}"
        response = requests.get(url, timeout=REQUEST_TIMEOUT)
        response.raise_for_status()
        data = response.json()

        if not data.get("data"):
            logger.warning("No DefiLlama staking yield data returned")
            return pd.DataFrame()

        records = []
        for point in data["data"]:
            ts = pd.Timestamp(point["timestamp"], tz="UTC")
            apy = point.get("apy", 0)
            if apy is not None and apy > 0:
                # Convert APY (%) to continuous APR: APR = ln(1 + APY)
                apr_decimal = math.log(1 + apy / 100.0)
                rate_wad = int(apr_decimal * WAD)
                records.append({
                    "block_number": 0,  # Synthetic — no per-block data
                    "timestamp": ts,
                    "rate_wad": rate_wad,
                    "utilization": None,
                })

        df = pd.DataFrame(records)
        if not df.empty:
            df = df.sort_values("timestamp").reset_index(drop=True)
            # Filter to lookback window
            cutoff = pd.Timestamp.now(tz="UTC") - pd.Timedelta(days=lookback_days)
            df = df[df["timestamp"] >= cutoff].reset_index(drop=True)
            logger.info(
                f"  Staking yield: {len(df)} points, "
                f"range {df['timestamp'].min()} to {df['timestamp'].max()}"
            )
        return df

    except Exception as e:
        logger.error(f"Staking yield history fetch failed: {e}")
        return pd.DataFrame()
