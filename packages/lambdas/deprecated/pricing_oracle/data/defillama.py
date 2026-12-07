"""
DefiLlama /yields API client.
Fetches historical daily rate data for DeFi lending pools.
Primary data source for long-horizon CIR calibration (365+ days of daily data).
"""

import logging
from datetime import datetime, timezone
from typing import Dict, List, Optional

import pandas as pd
import requests

from config import DEFILLAMA_BASE_URL, DEFILLAMA_POOL_IDS

logger = logging.getLogger(__name__)

# Rate limit: DefiLlama is free but be respectful
REQUEST_TIMEOUT = 30

# In-memory cache for /lendBorrow response (fetched once per Lambda invocation)
_lend_borrow_cache: Optional[List[dict]] = None


def fetch_pool_history(pool_id: str, pool_name: str = "") -> pd.DataFrame:
    """
    Fetch historical daily yield data for a specific pool from DefiLlama.

    GET https://yields.llama.fi/chart/{pool_id}

    Returns DataFrame with columns:
        timestamp (datetime), apy (float), apy_base (float), tvl_usd (float)

    The APY values are in percentage form (e.g., 5.2 = 5.2%).
    """
    if not pool_id:
        logger.warning(f"No pool ID configured for '{pool_name}', skipping")
        return pd.DataFrame()

    url = f"{DEFILLAMA_BASE_URL}/chart/{pool_id}"
    logger.info(f"Fetching DefiLlama history for {pool_name or pool_id}")

    try:
        response = requests.get(url, timeout=REQUEST_TIMEOUT)
        response.raise_for_status()
        data = response.json()

        if data.get("status") != "success" or not data.get("data"):
            logger.warning(f"DefiLlama returned no data for pool {pool_id}")
            return pd.DataFrame()

        records = []
        for point in data["data"]:
            records.append(
                {
                    "timestamp": pd.to_datetime(point["timestamp"]),
                    "apy": point.get("apy", 0.0),
                    "apy_base": point.get("apyBase", 0.0),
                    "apy_reward": point.get("apyReward", 0.0),
                    "tvl_usd": point.get("tvlUsd", 0.0),
                    "apy_base_7d": point.get("apyBase7d"),
                }
            )

        df = pd.DataFrame(records)
        df = df.sort_values("timestamp").reset_index(drop=True)

        logger.info(
            f"  DefiLlama {pool_name}: {len(df)} daily points, "
            f"range {df['timestamp'].min()} to {df['timestamp'].max()}"
        )
        return df

    except requests.RequestException as e:
        logger.error(f"DefiLlama request failed for {pool_id}: {e}")
        return pd.DataFrame()


def fetch_all_configured_pools() -> Dict[str, pd.DataFrame]:
    """
    Fetch historical data for all configured pools.

    Returns dict: pool_name -> DataFrame
    """
    results = {}
    for pool_name, pool_id in DEFILLAMA_POOL_IDS.items():
        df = fetch_pool_history(pool_id, pool_name)
        if not df.empty:
            results[pool_name] = df
    return results


def discover_pool_id(project: str, chain: str, symbol: str) -> Optional[str]:
    """
    Discover a pool UUID from the DefiLlama /pools endpoint.
    Useful for finding pool IDs for new markets.

    Args:
        project: Protocol name (e.g., "aave-v3", "morpho-blue")
        chain: Chain name (e.g., "Base", "Ethereum")
        symbol: Pool symbol (e.g., "USDC")
    """
    url = f"{DEFILLAMA_BASE_URL}/pools"
    logger.info(f"Discovering pool ID: project={project}, chain={chain}, symbol={symbol}")

    try:
        response = requests.get(url, timeout=REQUEST_TIMEOUT)
        response.raise_for_status()
        data = response.json()

        pools = data.get("data", [])
        matches = [
            p
            for p in pools
            if p.get("project", "").lower() == project.lower()
            and p.get("chain", "").lower() == chain.lower()
            and symbol.lower() in p.get("symbol", "").lower()
        ]

        if matches:
            best = matches[0]
            logger.info(
                f"  Found pool: {best['pool']} — {best['project']} {best['symbol']} "
                f"on {best['chain']} (TVL: ${best.get('tvlUsd', 0):,.0f})"
            )
            return best["pool"]
        else:
            logger.warning(f"  No matching pool found for {project}/{chain}/{symbol}")
            return None

    except requests.RequestException as e:
        logger.error(f"DefiLlama /pools request failed: {e}")
        return None


def fetch_current_borrow_rate(pool_id: str) -> Optional[float]:
    """
    Fetch the current borrow rate (apyBaseBorrow) for a pool from DefiLlama /lendBorrow.

    The /lendBorrow endpoint returns a snapshot of all lending pools with both
    supply and borrow rates. We cache the full response in-memory since a single
    Lambda invocation processes multiple markets.

    Returns borrow APY as a percentage (e.g., 3.0 = 3.0%), or None if unavailable.
    """
    global _lend_borrow_cache

    if _lend_borrow_cache is None:
        url = f"{DEFILLAMA_BASE_URL}/lendBorrow"
        logger.info("Fetching DefiLlama /lendBorrow for borrow rates")
        try:
            response = requests.get(url, timeout=REQUEST_TIMEOUT)
            response.raise_for_status()
            _lend_borrow_cache = response.json()
        except requests.RequestException as e:
            logger.warning(f"DefiLlama /lendBorrow request failed: {e}")
            _lend_borrow_cache = []
            return None

    for pool in _lend_borrow_cache:
        if pool.get("pool") == pool_id:
            borrow_rate = pool.get("apyBaseBorrow")
            if borrow_rate is not None and borrow_rate > 0:
                logger.info(f"  DefiLlama borrow rate for {pool_id}: {borrow_rate:.2f}%")
                return float(borrow_rate)
            return None

    logger.warning(f"Pool {pool_id} not found in /lendBorrow response")
    return None


def apy_to_apr_wad(apy_percent: float) -> int:
    """
    Convert APY percentage (e.g., 5.2) to APR in WAD format (int256).

    For DeFi borrow rates, APY ≈ APR for non-compounding protocols.
    For compounding protocols: APR = n * ((1 + APY/100)^(1/n) - 1) * 100
    where n = periods per year. For simplicity and small rates, APY ≈ APR.

    Returns WAD: e.g., 5.2% → 0.052e18 = 52000000000000000
    """
    import math
    if math.isnan(apy_percent):
        return 0
    apr_decimal = apy_percent / 100.0
    return int(apr_decimal * 1e18)
