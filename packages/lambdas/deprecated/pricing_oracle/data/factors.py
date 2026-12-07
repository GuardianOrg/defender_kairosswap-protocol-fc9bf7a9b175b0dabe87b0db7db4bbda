"""
Factor data fetchers: BTC volatility, FRED macro rates, USDC supply.
These provide exogenous signals for regime detection and cross-rate dynamics.
"""

import logging
from datetime import datetime, timedelta, timezone
from typing import Optional

import numpy as np
import pandas as pd
import requests
from web3 import Web3

from config import AAVE_V3_ADDRESSES, BINANCE_API_URL, COINGECKO_API_URL, FRED_API_URL, get_fred_api_key
from rpc import make_web3_with_fallback

logger = logging.getLogger(__name__)

REQUEST_TIMEOUT = 15


def fetch_btc_price_history(days: int = 90) -> pd.DataFrame:
    """
    Fetch BTC daily prices for volatility calculation.
    Uses CoinGecko (works from US IPs), falls back to Binance.

    Returns DataFrame: timestamp, close
    """
    # CoinGecko — works from US-based Lambda
    try:
        url = f"{COINGECKO_API_URL}/coins/bitcoin/market_chart"
        params = {"vs_currency": "usd", "days": min(days, 365), "interval": "daily"}
        response = requests.get(url, params=params, timeout=REQUEST_TIMEOUT)
        response.raise_for_status()
        data = response.json()

        records = []
        for ts_ms, price in data["prices"]:
            records.append(
                {"timestamp": pd.Timestamp(ts_ms, unit="ms", tz="UTC"), "close": float(price)}
            )

        df = pd.DataFrame(records)
        logger.info(f"CoinGecko BTC: {len(df)} daily prices fetched")
        return df

    except requests.RequestException as e:
        logger.warning(f"CoinGecko request failed: {e}, trying Binance fallback")

    # Binance fallback (blocked from US IPs but works locally)
    try:
        url = f"{BINANCE_API_URL}/klines"
        params = {"symbol": "BTCUSDT", "interval": "1d", "limit": min(days, 1000)}
        response = requests.get(url, params=params, timeout=REQUEST_TIMEOUT)
        response.raise_for_status()
        klines = response.json()

        records = []
        for k in klines:
            records.append(
                {"timestamp": pd.Timestamp(k[0], unit="ms", tz="UTC"), "close": float(k[4])}
            )

        df = pd.DataFrame(records)
        logger.info(f"Binance BTC: {len(df)} daily candles fetched")
        return df

    except requests.RequestException as e:
        logger.error(f"BTC price fetch failed (both sources): {e}")
        return pd.DataFrame()


def calculate_btc_realized_vol(btc_prices: pd.DataFrame, window: int = 30) -> Optional[float]:
    """
    Calculate BTC 30-day realized volatility (annualized).

    Args:
        btc_prices: DataFrame with 'close' column
        window: Rolling window in days

    Returns:
        Annualized volatility as a decimal (e.g., 0.65 = 65%)
    """
    if btc_prices.empty or len(btc_prices) < window + 1:
        return None

    log_returns = np.log(btc_prices["close"] / btc_prices["close"].shift(1)).dropna()
    if len(log_returns) < window:
        return None

    rolling_std = log_returns.iloc[-window:].std()
    annualized_vol = rolling_std * np.sqrt(365)
    return float(annualized_vol)


def fetch_fred_series(series_id: str, lookback_days: int = 365) -> pd.DataFrame:
    """
    Fetch a FRED time series.

    Args:
        series_id: FRED series identifier (e.g., "FEDFUNDS", "DGS10")
        lookback_days: Days of history

    Returns DataFrame: timestamp, value
    """
    api_key = get_fred_api_key()
    if not api_key:
        logger.warning("No FRED API key configured, skipping FRED data")
        return pd.DataFrame()

    start_date = (datetime.now(timezone.utc) - timedelta(days=lookback_days)).strftime("%Y-%m-%d")

    params = {
        "series_id": series_id,
        "api_key": api_key,
        "file_type": "json",
        "observation_start": start_date,
        "sort_order": "asc",
    }

    try:
        response = requests.get(FRED_API_URL, params=params, timeout=REQUEST_TIMEOUT)
        response.raise_for_status()
        data = response.json()

        records = []
        for obs in data.get("observations", []):
            if obs["value"] != ".":  # FRED uses "." for missing data
                records.append(
                    {
                        "timestamp": pd.to_datetime(obs["date"]),
                        "value": float(obs["value"]),
                    }
                )

        df = pd.DataFrame(records)
        logger.info(f"FRED {series_id}: {len(df)} observations fetched")
        return df

    except requests.RequestException as e:
        logger.error(f"FRED request failed for {series_id}: {e}")
        return pd.DataFrame()


def fetch_usdc_total_supply(network: str = "base") -> Optional[int]:
    """
    Fetch current USDC totalSupply on Base via RPC.
    Used as a stablecoin health signal. Latest-state read; full fallback chain.
    """
    erc20_abi = [
        {
            "inputs": [],
            "name": "totalSupply",
            "outputs": [{"name": "", "type": "uint256"}],
            "stateMutability": "view",
            "type": "function",
        }
    ]

    try:
        w3 = make_web3_with_fallback(network)
        contract = w3.eth.contract(
            address=Web3.to_checksum_address(AAVE_V3_ADDRESSES["base"]["usdc"]), abi=erc20_abi
        )
        supply = contract.functions.totalSupply().call()
        logger.info(f"USDC total supply on Base: {supply / 1e6:,.0f}")
        return supply

    except Exception as e:
        logger.error(f"Failed to fetch USDC supply: {e}")
        return None


def fetch_protocol_tvl(slug: str, lookback_days: int = 90) -> Optional[pd.DataFrame]:
    """
    Fetch historical TVL for a protocol from DefiLlama.

    Uses the /protocol/{slug} endpoint which returns daily TVL data.

    Args:
        slug: DefiLlama protocol slug (e.g., "aave-v3", "morpho")
        lookback_days: Number of days of history to return

    Returns DataFrame with columns: timestamp, tvl_usd
    """
    url = f"https://api.llama.fi/protocol/{slug}"

    try:
        response = requests.get(url, timeout=REQUEST_TIMEOUT)
        response.raise_for_status()
        data = response.json()

        tvl_history = data.get("tvl", [])
        if not tvl_history:
            logger.warning(f"No TVL data for {slug}")
            return None

        records = []
        for point in tvl_history:
            records.append({
                "timestamp": pd.Timestamp(point["date"], unit="s", tz="UTC"),
                "tvl_usd": float(point.get("totalLiquidityUSD", 0)),
            })

        df = pd.DataFrame(records)
        df = df.sort_values("timestamp").reset_index(drop=True)

        # Filter to lookback window
        cutoff = pd.Timestamp.now(tz="UTC") - pd.Timedelta(days=lookback_days)
        df = df[df["timestamp"] >= cutoff].reset_index(drop=True)

        logger.info(f"DefiLlama TVL {slug}: {len(df)} daily points, latest=${df['tvl_usd'].iloc[-1]:,.0f}")
        return df

    except requests.RequestException as e:
        logger.error(f"DefiLlama TVL request failed for {slug}: {e}")
        return None


def compute_tvl_correlation(
    tvl1: pd.DataFrame,
    tvl2: pd.DataFrame,
    window: int = 30,
) -> Optional[float]:
    """
    Compute rolling TVL correlation between two protocols.

    Measures capital flow dynamics — high correlation suggests
    systemic market movement, low/negative suggests capital migration.

    Args:
        tvl1: DataFrame with timestamp, tvl_usd columns
        tvl2: DataFrame with timestamp, tvl_usd columns
        window: Rolling window in days

    Returns latest rolling correlation (-1 to 1), or None if insufficient data.
    """
    if tvl1 is None or tvl2 is None or tvl1.empty or tvl2.empty:
        return None

    # Merge on date
    df1 = tvl1[["timestamp", "tvl_usd"]].copy()
    df2 = tvl2[["timestamp", "tvl_usd"]].copy()
    df1["date"] = df1["timestamp"].dt.date
    df2["date"] = df2["timestamp"].dt.date

    merged = pd.merge(df1[["date", "tvl_usd"]], df2[["date", "tvl_usd"]],
                       on="date", suffixes=("_1", "_2"))

    if len(merged) < window + 1:
        return None

    # Compute log returns for correlation (more stationary)
    returns1 = np.log(merged["tvl_usd_1"] / merged["tvl_usd_1"].shift(1)).dropna()
    returns2 = np.log(merged["tvl_usd_2"] / merged["tvl_usd_2"].shift(1)).dropna()

    if len(returns1) < window:
        return None

    # Rolling correlation, return latest
    corr = returns1.iloc[-window:].corr(returns2.iloc[-window:])
    return float(corr) if np.isfinite(corr) else None
