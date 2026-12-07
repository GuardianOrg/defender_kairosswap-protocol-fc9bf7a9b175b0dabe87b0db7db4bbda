"""datakit — shared data layer for research/data/.

Declarative market registry (research/markets.toml) + shared RPC/grid/storage/
validation, with raw/derived parquet separation and manifest provenance.

    python -m datakit fetch aave_mainnet_usdc
    python -m datakit derive aave_mainnet_usdc
    python -m datakit validate --all
    python -m datakit export-csv aave_mainnet_usdc
    python -m datakit status

Raw datasets are immutable on-chain facts (fetched once, append-only).
Derived datasets are pure, versioned functions over raw (rebuilt in seconds).
See research/data/README.md.
"""

__version__ = "0.1.0"
