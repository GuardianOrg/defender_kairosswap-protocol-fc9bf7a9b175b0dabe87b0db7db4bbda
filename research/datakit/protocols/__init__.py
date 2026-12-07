"""Protocol adapters. Each module exposes the same functional interface:

    RAW_DATASETS / DERIVED_DATASETS: metadata for status/validate
    fetch(market, dataset=None, ...)   → FetchResult list
    derive(market, dataset=None)       → written dataset names
    validate_stored(market)            → re-run invariants on stored parquet
    export_csv(market, out_dir=None)   → human-readable CSV exports, returns paths
"""

from importlib import import_module

_MODULES = {
    "aave_v3": "datakit.protocols.aave_v3",
    "morpho_blue": "datakit.protocols.morpho_blue",
}


def for_market(market):
    return import_module(_MODULES[market.protocol])
