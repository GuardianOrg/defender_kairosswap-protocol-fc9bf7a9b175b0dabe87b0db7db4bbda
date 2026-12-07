"""
Configuration for the Fixed Rate Pricing Oracle Lambda.
All external addresses, pool IDs, model parameters, and AWS resource paths.
"""

import os
import json
import logging
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Set

import boto3

logger = logging.getLogger(__name__)

# ============ AWS ============

SECRET_NAME = os.environ.get("SECRET_NAME", "kairos/lambda/crank-oracles/dev")
AWS_REGION = os.environ.get("AWS_REGION", "us-east-1")
S3_BUCKET = os.environ.get("S3_CACHE_BUCKET", "kairos-pricing-oracle")
S3_CACHE_PREFIX = "cache/"
S3_FORECAST_PREFIX = "forecasts/"

# KMS oracle signer key ID (set via env var or Secrets Manager)
KMS_ORACLE_SIGNER_KEY_ID = os.environ.get("KMS_ORACLE_SIGNER_KEY_ID", "")

# ============ Secrets (populated at runtime) ============

_secrets_cache: Optional[Dict[str, str]] = None


def get_secrets() -> Dict[str, str]:
    """Fetch secrets from AWS Secrets Manager with caching."""
    global _secrets_cache
    if _secrets_cache is not None:
        return _secrets_cache

    client = boto3.client("secretsmanager", region_name=AWS_REGION)
    response = client.get_secret_value(SecretId=SECRET_NAME)
    _secrets_cache = json.loads(response["SecretString"])
    return _secrets_cache


def get_rpc_url(network: str = "base") -> str:
    """Get archive RPC URL for a given network from secrets."""
    secrets = get_secrets()
    key = f"ETH_NODE_URL_{network.upper()}"
    url = secrets.get(key, os.environ.get(key, ""))
    if not url:
        raise ValueError(f"No RPC URL found for network '{network}' (key: {key})")
    return url


# Public RPCs (full nodes, not archive). When is_archive=True these are
# dropped from the candidate list so archive reads either succeed via
# QuikNode/Alchemy or fail loudly — never silently hit a non-archive
# node and return wrong historical state.
_PUBLIC_RPCS: Dict[str, List[str]] = {
    "mainnet": ["https://ethereum-rpc.publicnode.com", "https://eth.llamarpc.com"],
    "base": ["https://mainnet.base.org", "https://base-rpc.publicnode.com"],
}

_ALCHEMY_SUBDOMAINS: Dict[str, str] = {
    "mainnet": "eth-mainnet",
    "base": "base-mainnet",
}


def _alchemy_url(network: str) -> Optional[str]:
    key = os.environ.get("ALCHEMY_API_KEY", "")
    if not key:
        try:
            key = get_secrets().get("ALCHEMY_API_KEY", "")
        except Exception as e:
            logger.warning("Could not read ALCHEMY_API_KEY from Secrets Manager: %s", e)
            return None
    sub = _ALCHEMY_SUBDOMAINS.get(network)
    if not key or not sub:
        return None
    return f"https://{sub}.g.alchemy.com/v2/{key}"


def get_rpc_urls(network: str = "base", is_archive: bool = False) -> List[tuple]:
    """Ordered RPC candidates as (url, tier_name) tuples.
    Tiers: "primary (QuikNode)" -> "Alchemy" -> "public RPC".

    With is_archive=True, the public tier is dropped because public RPCs are
    full nodes — historical reads past ~128 blocks fail silently or wrong.

    Any error fetching the primary URL (Secrets Manager outage, IAM denial,
    transient network) is logged and treated as "primary unavailable", so
    Alchemy/public can still be tried — the whole point of the fallback.

    Tier metadata is attached to each URL rather than inferred from list
    index, so a missing primary doesn't shift labels (a fallback to Alchemy
    is still labeled "Alchemy" even when the primary is absent)."""
    candidates: List[tuple] = []
    try:
        candidates.append((get_rpc_url(network), "primary (QuikNode)"))
    except Exception as e:
        logger.warning("Primary RPC URL unavailable for '%s': %s", network, e)
    alc = _alchemy_url(network)
    if alc:
        candidates.append((alc, "Alchemy"))
    if not is_archive:
        for url in _PUBLIC_RPCS.get(network, []):
            candidates.append((url, "public RPC"))
    if not candidates:
        raise ValueError(f"No RPC URLs available for network '{network}'")
    return candidates


def get_signing_key() -> str:
    """Get the oracle owner mnemonic seed for on-chain posting.
    Deprecated: use get_kms_key_id() for KMS-based signing.
    """
    secrets = get_secrets()
    return secrets.get("INSECURE_TEST_SEED", os.environ.get("INSECURE_TEST_SEED", ""))


def get_kms_key_id() -> str:
    """Get the KMS key ID for oracle forecast signing."""
    if KMS_ORACLE_SIGNER_KEY_ID:
        return KMS_ORACLE_SIGNER_KEY_ID
    secrets = get_secrets()
    return secrets.get("KMS_ORACLE_SIGNER_KEY_ID", "")


def get_fred_api_key() -> str:
    """Get FRED (St. Louis Fed) API key."""
    secrets = get_secrets()
    return secrets.get("ST_LOUIS_FED_API_KEY", os.environ.get("ST_LOUIS_FED_API_KEY", ""))


# ============ Network Configuration ============

NETWORK_CONFIGS: Dict[str, Dict] = {
    "base": {
        "chain_id": 8453,
        "rpc_key": "ETH_NODE_URL_BASE",
        "blocks_per_day": 43200,  # ~2s block time
    },
    "mainnet": {
        "chain_id": 1,
        "rpc_key": "ETH_NODE_URL_MAINNET",
        "blocks_per_day": 7200,  # ~12s block time
    },
}


# ============ Protocol Types ============


class ProtocolType:
    """Protocol type identifiers for market dispatch."""

    AAVE_V3 = "aave_v3"
    MORPHO = "morpho"
    COMPOUND_V3 = "compound_v3"
    ETH_STAKING = "eth_staking"

    ALL: Set[str] = {AAVE_V3, MORPHO, COMPOUND_V3, ETH_STAKING}


# ============ Market Configuration ============

@dataclass
class MarketConfig:
    """Configuration for a single rate market to forecast."""

    rate_name: str
    network: str
    chain_id: int
    protocol_type: str  # ProtocolType value

    # DefiLlama pool UUID
    defillama_pool_id: str

    # FixedRatePricingOracle contract (set after deployment)
    oracle_address: str

    # RiskRateOracle contract (set after deployment)
    risk_oracle_address: str = ""

    # Protocol-specific contract addresses for archive RPC
    protocol_addresses: Dict[str, str] = field(default_factory=dict)

    @property
    def is_morpho(self) -> bool:
        """Backward-compat property."""
        return self.protocol_type == ProtocolType.MORPHO


# Aave V3 contract addresses by network
AAVE_V3_ADDRESSES = {
    "base": {
        "data_provider": "0x2d8A3C5677189723C4cB8873CfC9C8976FDF38Ac",
        "pool": "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5",
        "usdc": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    },
    "mainnet": {
        "data_provider": "0x497a1994c46d4f6C864904A9f1fac6328Cb7C8a6",
        "pool": "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2",
        "usdc": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    },
}

# Morpho Blue addresses by network (same address, different market IDs)
MORPHO_ADDRESSES = {
    "base": {
        "morpho": "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
        "market_id": "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836",
        "usdc": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    },
    "mainnet": {
        "morpho": "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
        "market_id": "",  # Set when adding mainnet Morpho markets
        "usdc": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    },
}

# Compound V3 (Comet) addresses by network
COMPOUND_V3_ADDRESSES = {
    "mainnet": {
        "comet_usdc": "0xc3d688B66703497DAA19211EEdff47f25384cdc3",  # cUSDCv3
        "usdc": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    },
    "base": {
        "comet_usdc": "0xb125E6687d4313864e53df431d5425969c15Eb2F",  # cUSDCv3 on Base
        "usdc": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    },
}

# ETH Staking addresses/config (no pool_address — uses beacon chain + execution layer data)
# Rate data is always sourced from mainnet; Base entry mirrors mainnet addresses.
STAKING_ADDRESSES = {
    "mainnet": {
        "lido_steth": "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84",
        "wsteth": "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0",
    },
    "base": {
        "lido_steth": "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84",
        "wsteth": "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0",
    },
}

# ============ Market Definitions (multi-network) ============
#
# Each protocol defines per-network config:
#   (env_var_for_pool_id, default_pool_id, env_var_for_oracle, default_oracle)
#
# To activate a market on a new network, add the network key here and set
# the oracle address env var in deploy.sh. Markets with empty defillama_pool_id
# rely on RPC-only data. Markets with empty oracle_address are skipped in
# production but run in dry-run mode.

_PROTOCOL_DEFS: List[Dict] = [
    {
        "rate_name": "aave_usdc",
        "protocol_type": ProtocolType.AAVE_V3,
        "addresses": AAVE_V3_ADDRESSES,
        "networks": {
            "base": {
                "pool_env": "DEFILLAMA_POOL_AAVE_USDC_BASE",
                "pool_default": "7e0661bf-8cf3-45e6-9424-31916d4c7b84",
                "oracle_env": "ORACLE_ADDRESS_AAVE_USDC_BASE",
                "oracle_default": "0x49e2e90b07B8959f3182AA859FC56BA66Ae7FAa1",
                "risk_oracle_env": "RISK_ORACLE_ADDRESS_AAVE_USDC_BASE",
                "risk_oracle_default": "",
            },
            "mainnet": {
                "pool_env": "DEFILLAMA_POOL_AAVE_USDC_MAINNET",
                "pool_default": "aa70268e-4b52-42bf-a116-608b370f9501",
                "oracle_env": "ORACLE_ADDRESS_AAVE_USDC_MAINNET",
                "oracle_default": "",
                "risk_oracle_env": "RISK_ORACLE_ADDRESS_AAVE_USDC_MAINNET",
                "risk_oracle_default": "",
            },
        },
    },
    {
        "rate_name": "morpho_usdc_cbbtc",
        "protocol_type": ProtocolType.MORPHO,
        "addresses": MORPHO_ADDRESSES,
        "networks": {
            "base": {
                "pool_env": "DEFILLAMA_POOL_MORPHO_CBBTC_BASE",
                "pool_default": "7d33d57d-36dc-414b-9538-22a223250468",
                "oracle_env": "ORACLE_ADDRESS_MORPHO_USDC_CBBTC_BASE",
                "oracle_default": "0x193A8461E0dBC12FCC1D49b163f93a6Ed297c8cb",
                "risk_oracle_env": "RISK_ORACLE_ADDRESS_MORPHO_USDC_CBBTC_BASE",
                "risk_oracle_default": "",
            },
            "mainnet": {
                "pool_env": "DEFILLAMA_POOL_MORPHO_CBBTC_MAINNET",
                "pool_default": "",  # Set when mainnet Morpho market is identified
                "oracle_env": "ORACLE_ADDRESS_MORPHO_USDC_CBBTC_MAINNET",
                "oracle_default": "",
                "risk_oracle_env": "RISK_ORACLE_ADDRESS_MORPHO_USDC_CBBTC_MAINNET",
                "risk_oracle_default": "",
            },
        },
    },
    {
        "rate_name": "compound_usdc",
        "protocol_type": ProtocolType.COMPOUND_V3,
        "addresses": COMPOUND_V3_ADDRESSES,
        "networks": {
            "base": {
                "pool_env": "DEFILLAMA_POOL_COMPOUND_USDC_BASE",
                "pool_default": "0c8567f8-ba5b-41ad-80de-00a71895eb19",
                "oracle_env": "ORACLE_ADDRESS_COMPOUND_USDC_BASE",
                "oracle_default": "0xB6E2a64EC85f133f72d86708475f49d2fd861bE4",
                "risk_oracle_env": "RISK_ORACLE_ADDRESS_COMPOUND_USDC_BASE",
                "risk_oracle_default": "",
            },
            "mainnet": {
                "pool_env": "DEFILLAMA_POOL_COMPOUND_USDC_MAINNET",
                "pool_default": "7da72d09-56ca-4ec5-a45f-59114353e487",
                "oracle_env": "ORACLE_ADDRESS_COMPOUND_USDC_MAINNET",
                "oracle_default": "",
                "risk_oracle_env": "RISK_ORACLE_ADDRESS_COMPOUND_USDC_MAINNET",
                "risk_oracle_default": "",
            },
        },
    },
    {
        "rate_name": "eth_staking",
        "protocol_type": ProtocolType.ETH_STAKING,
        "addresses": STAKING_ADDRESSES,
        "networks": {
            "base": {
                "pool_env": "DEFILLAMA_POOL_LIDO_STETH",
                "pool_default": "747c1d2a-c668-4682-b9f9-296708a3dd90",  # Same rate — sourced from mainnet
                "oracle_env": "ORACLE_ADDRESS_ETH_STAKING_BASE",
                "oracle_default": "0x0e7b32B5a57E89029Fb2695EE1Ba63d8Ce5F3C6d",
                "risk_oracle_env": "RISK_ORACLE_ADDRESS_ETH_STAKING_BASE",
                "risk_oracle_default": "",
            },
            "mainnet": {
                "pool_env": "DEFILLAMA_POOL_LIDO_STETH",
                "pool_default": "747c1d2a-c668-4682-b9f9-296708a3dd90",
                "oracle_env": "ORACLE_ADDRESS_ETH_STAKING_MAINNET",
                "oracle_default": "",
                "risk_oracle_env": "RISK_ORACLE_ADDRESS_ETH_STAKING_MAINNET",
                "risk_oracle_default": "",
            },
        },
    },
]


def _build_markets() -> List[MarketConfig]:
    """Build MARKETS list from protocol definitions × networks."""
    markets = []
    for proto in _PROTOCOL_DEFS:
        for network, net_cfg in proto["networks"].items():
            if network not in NETWORK_CONFIGS:
                logger.warning(f"Unknown network '{network}' in {proto['rate_name']}, skipping")
                continue
            if network not in proto["addresses"]:
                logger.warning(f"No addresses for {proto['rate_name']}@{network}, skipping")
                continue
            markets.append(MarketConfig(
                rate_name=proto["rate_name"],
                network=network,
                chain_id=NETWORK_CONFIGS[network]["chain_id"],
                protocol_type=proto["protocol_type"],
                defillama_pool_id=os.environ.get(net_cfg["pool_env"], net_cfg["pool_default"]),
                oracle_address=os.environ.get(net_cfg["oracle_env"], net_cfg["oracle_default"]),
                risk_oracle_address=os.environ.get(net_cfg.get("risk_oracle_env", ""), net_cfg.get("risk_oracle_default", "")),
                protocol_addresses=proto["addresses"][network],
            ))
    return markets


MARKETS: List[MarketConfig] = _build_markets()

# Legacy flat dicts (kept for backward compat with defillama.py fetch_all_configured_pools)
DEFILLAMA_POOL_IDS: Dict[str, str] = {
    m.rate_name + "_" + m.network: m.defillama_pool_id for m in MARKETS
}
# Factor pools (competing yields for regime detection)
DEFILLAMA_POOL_IDS.update({
    "susde": "66985a81-9c51-46ca-9977-42b4fe7bc6df",
    "spark_dai": os.environ.get("DEFILLAMA_POOL_SPARK_DAI", ""),
})

# Competing yield pools for regime signal (pool_name -> DefiLlama pool ID)
# Only pools with known IDs are included
COMPETING_YIELD_POOLS: Dict[str, str] = {
    k: v for k, v in {
        "susde": "66985a81-9c51-46ca-9977-42b4fe7bc6df",
        "spark_dai": os.environ.get("DEFILLAMA_POOL_SPARK_DAI", ""),
    }.items() if v  # Filter out empty pool IDs
}

DEFILLAMA_BASE_URL = "https://yields.llama.fi"

# ============ External APIs ============

BINANCE_API_URL = "https://api.binance.com/api/v3"  # Blocked from US IPs (Lambda)
COINGECKO_API_URL = "https://api.coingecko.com/api/v3"
FRED_API_URL = "https://api.stlouisfed.org/fred/series/observations"

# FRED series IDs
FRED_FED_FUNDS = "FEDFUNDS"
FRED_TREASURY_10Y = "DGS10"

# ============ Tenor Configuration ============

TENOR_BUCKETS_SECONDS = [
    7 * 86400,    # 7 days
    14 * 86400,   # 14 days
    30 * 86400,   # 30 days
    60 * 86400,   # 60 days
    90 * 86400,   # 90 days
    180 * 86400,  # 180 days
    365 * 86400,  # 365 days
]

# ============ Model Parameters ============


@dataclass
class ModelConfig:
    """Configuration for the forecasting model ensemble."""

    # CIR model
    cir_calibration_window_days: int = 180  # Rolling window for Aave CIR calibration
    cir_morpho_window_days: int = 30  # Shorter window for Morpho (less history)
    cir_compound_window_days: int = 90  # Compound V3: moderate window
    cir_staking_window_days: int = 180  # ETH staking: long window (low vol, need more data)
    cir_theta_ew_halflife_hours: int = 720  # EW half-life for theta initial guess (30 days)

    # ARIMA/VAR
    arima_max_order: int = 5  # Max (p, d, q) for auto_arima search
    var_max_lags: int = 10  # Max lags for VAR model selection
    garch_p: int = 1
    garch_q: int = 1

    # Regime detection thresholds
    regime_vol_zscore_crisis: float = 2.0  # Z-score threshold for CRISIS regime
    regime_vol_zscore_trending: float = 1.0  # Z-score threshold for TRENDING regime
    regime_util_distance_threshold: float = 0.15  # Utilization distance for regime signal
    regime_btc_vol_crisis: float = 0.80  # BTC 30d annualized vol threshold

    # Ensemble / Monte Carlo
    mc_num_paths: int = int(os.environ.get("MC_NUM_PATHS", "5000"))  # Configurable via env var
    mc_dt_hours: int = 1  # Simulation time step in hours

    # Staking-specific MC overrides
    mc_staking_num_paths: int = 5_000  # Fewer paths for low-vol staking yields
    cir_staking_gamma_cap: float = 0.3  # Cap gamma for CIR on staking (low vol)

    # Archive RPC sampling
    archive_rpc_lookback_days: int = 14  # Days of intraday RPC data (30 for local, 14 for Lambda timeout)
    archive_rpc_sample_interval_blocks: int = 150  # ~1 block per ~5 min on Base (2s blocks)

    # Data source cross-validation
    cross_validation_max_divergence_bps: int = 50  # Alert if DefiLlama vs RPC diverge >50bp

    # Forecast confidence
    ci_lower_percentile: float = 5.0
    ci_upper_percentile: float = 95.0

    # Bias correction (post-ensemble)
    bias_correction_min_observations: int = 5
    bias_correction_dampening: float = 0.5
    bias_correction_decay_days: float = 90.0

    # Risk rate (LP win probability)
    lp_win_rate_percentile: float = float(os.environ.get("LP_WIN_RATE_PERCENTILE", "95.0"))

    def get_cir_window_days(self, protocol_type: str) -> int:
        """Get the CIR calibration window for a given protocol type."""
        return {
            ProtocolType.AAVE_V3: self.cir_calibration_window_days,
            ProtocolType.MORPHO: self.cir_morpho_window_days,
            ProtocolType.COMPOUND_V3: self.cir_compound_window_days,
            ProtocolType.ETH_STAKING: self.cir_staking_window_days,
        }.get(protocol_type, self.cir_calibration_window_days)

    def get_mc_num_paths(self, protocol_type: str) -> int:
        """Get MC path count for a given protocol type."""
        if protocol_type == ProtocolType.ETH_STAKING:
            return self.mc_staking_num_paths
        return self.mc_num_paths


MODEL_CONFIG = ModelConfig()

# ============ Oracle Rate Bounds (circuit breakers) ============

ORACLE_MIN_RATE_WAD = int(0.00001 * 1e18)  # 0.001% — minimum plausible rate
ORACLE_MAX_RATE_WAD = int(1.0 * 1e18)       # 100% — maximum plausible rate

# ============ Oracle ABI ============

FIXED_RATE_PRICING_ORACLE_ABI = [
    {
        "inputs": [
            {"name": "tenors", "type": "uint256[]"},
            {"name": "baseRates", "type": "int256[]"},
            {"name": "ciLowers", "type": "int256[]"},
            {"name": "ciUppers", "type": "int256[]"},
            {"name": "stdDevs", "type": "uint256[]"},
            {"name": "deadline", "type": "uint256"},
            {"name": "signatures", "type": "bytes[]"},
        ],
        "name": "postForecasts",
        "outputs": [],
        "stateMutability": "nonpayable",
        "type": "function",
    },
    {
        "inputs": [],
        "name": "forecastNonce",
        "outputs": [{"name": "", "type": "uint256"}],
        "stateMutability": "view",
        "type": "function",
    },
    {
        "inputs": [{"name": "tenorSeconds", "type": "uint256"}],
        "name": "getBaseRate",
        "outputs": [
            {"name": "rate", "type": "int256"},
            {"name": "isValid", "type": "bool"},
        ],
        "stateMutability": "view",
        "type": "function",
    },
    {
        "inputs": [{"name": "tenorSeconds", "type": "uint256"}],
        "name": "getForecast",
        "outputs": [
            {
                "components": [
                    {"name": "baseRate", "type": "int256"},
                    {"name": "ciLower", "type": "int256"},
                    {"name": "ciUpper", "type": "int256"},
                    {"name": "stdDev", "type": "uint256"},
                    {"name": "updatedAt", "type": "uint256"},
                ],
                "name": "",
                "type": "tuple",
            }
        ],
        "stateMutability": "view",
        "type": "function",
    },
]

# ============ Risk Rate Oracle ABI ============

RISK_RATE_ORACLE_ABI = [
    {
        "inputs": [
            {"name": "tenors", "type": "uint256[]"},
            {"name": "riskRates", "type": "int256[]"},
            {"name": "deadline", "type": "uint256"},
            {"name": "signatures", "type": "bytes[]"},
        ],
        "name": "postRiskRates",
        "outputs": [],
        "stateMutability": "nonpayable",
        "type": "function",
    },
    {
        "inputs": [],
        "name": "forecastNonce",
        "outputs": [{"name": "", "type": "uint256"}],
        "stateMutability": "view",
        "type": "function",
    },
    {
        "inputs": [{"name": "tenorSeconds", "type": "uint256"}],
        "name": "getRiskRate",
        "outputs": [
            {"name": "rate", "type": "int256"},
            {"name": "isValid", "type": "bool"},
        ],
        "stateMutability": "view",
        "type": "function",
    },
]
