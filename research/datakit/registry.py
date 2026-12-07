"""Market registry: loads research/markets.toml into typed configs."""

from __future__ import annotations

import os
import sys

if sys.version_info < (3, 11):  # tomllib is stdlib from 3.11
    raise RuntimeError(
        f"datakit requires Python >= 3.11 (found {sys.version.split()[0]})"
    )

import tomllib
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

RESEARCH_DIR = Path(__file__).resolve().parents[1]
DATA_DIR = RESEARCH_DIR / "data"
MARKETS_TOML = RESEARCH_DIR / "markets.toml"


@dataclass(frozen=True)
class NetworkConfig:
    name: str
    chain_id: int
    rpc_key: str
    blocks_per_day: int


@dataclass(frozen=True)
class MarketConfig:
    key: str                      # registry key, e.g. "aave_mainnet_usdc"
    rate_name: str                # mirrors lambda config naming
    protocol: str                 # "aave_v3" | "morpho_blue"
    network: NetworkConfig
    path: str                     # leaf under research/data/
    grid_interval_blocks: int
    lookback_days: int | None     # None → full history since listing_block
    listing_block: int | None     # scan floor; None → protocol's own pre-market detection
    protocol_addresses: dict[str, str]

    @property
    def data_dir(self) -> Path:
        return DATA_DIR / self.path

    @property
    def raw_dir(self) -> Path:
        return self.data_dir / "raw"

    @property
    def derived_dir(self) -> Path:
        return self.data_dir / "derived"

    def rpc_url(self) -> str:
        load_dotenv(RESEARCH_DIR / ".env.local")
        url = os.environ.get(self.network.rpc_key, "")
        if not url:
            raise RuntimeError(
                f"{self.network.rpc_key} not set (checked env and {RESEARCH_DIR / '.env.local'})"
            )
        return url


def load_markets(toml_path: Path = MARKETS_TOML) -> dict[str, MarketConfig]:
    with open(toml_path, "rb") as f:
        cfg = tomllib.load(f)

    networks = {
        name: NetworkConfig(name=name, **net)
        for name, net in cfg.get("networks", {}).items()
    }

    markets: dict[str, MarketConfig] = {}
    for key, m in cfg.get("markets", {}).items():
        net = networks[m["network"]]
        markets[key] = MarketConfig(
            key=key,
            rate_name=m["rate_name"],
            protocol=m["protocol"],
            network=net,
            path=m["path"],
            grid_interval_blocks=m["grid_interval_blocks"],
            lookback_days=m.get("lookback_days"),
            listing_block=m.get("listing_block"),
            protocol_addresses=m["protocol_addresses"],
        )
    return markets


def get_market(selector: str) -> MarketConfig:
    """Resolve a market by registry key ("aave_mainnet_usdc") or data path ("aave/mainnet/usdc")."""
    markets = load_markets()
    if selector in markets:
        return markets[selector]
    by_path = {m.path: m for m in markets.values()}
    if selector in by_path:
        return by_path[selector]
    known = ", ".join(sorted(set(markets) | {m.path for m in markets.values()}))
    raise KeyError(f"unknown market {selector!r} — known: {known}")
