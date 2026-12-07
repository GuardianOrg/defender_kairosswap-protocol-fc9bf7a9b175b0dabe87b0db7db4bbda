"""Morpho Blue adapter: raw market_state_1h, derived panel_1h.

Raw stores the UNPROJECTED market struct exactly as read (plus the IRM's
per-second rate and rateAtTarget) — the immutable facts. The accrual replay
(`_accrueInterest`, verified bit-for-bit against on-chain AccrueInterest
events) is a DERIVATION: derived/panel_1h projects totals to each sample
instant. A replay change is a derivation_version bump + rebuild, never a
refetch.

Caveat: rateAtTarget is the stored value as of lastUpdate, not projected to
the sample instant (documented in handbook data.md).
"""

from __future__ import annotations

import logging
import math
from functools import partial
from pathlib import Path

import pandas as pd
import pyarrow as pa
from web3 import Web3

from .. import sampler, store, validate
from ..chain import Rpc, call_with_retry
from ..registry import MarketConfig
from ..sampler import PRE_MARKET

logger = logging.getLogger(__name__)

WAD = 10**18
INDEX_SCALE = 10**27          # share-price scaling, matches CumulativeIndexBorrowMorpho
VIRTUAL_ASSETS = 1            # Morpho SharesMathLib offsets
VIRTUAL_SHARES = 10**6
SECONDS_PER_YEAR = 365 * 86400

PANEL_DERIVATION_VERSION = "morpho-accrue-v1"

# ── ABIs ─────────────────────────────────────────────────────────────────────

MORPHO_ABI = [
    {"inputs": [{"name": "id", "type": "bytes32"}], "name": "market",
     "outputs": [{"name": "totalSupplyAssets", "type": "uint128"},
                 {"name": "totalSupplyShares", "type": "uint128"},
                 {"name": "totalBorrowAssets", "type": "uint128"},
                 {"name": "totalBorrowShares", "type": "uint128"},
                 {"name": "lastUpdate", "type": "uint128"},
                 {"name": "fee", "type": "uint128"}],
     "stateMutability": "view", "type": "function"},
    {"inputs": [{"name": "id", "type": "bytes32"}], "name": "idToMarketParams",
     "outputs": [{"name": "loanToken", "type": "address"},
                 {"name": "collateralToken", "type": "address"},
                 {"name": "oracle", "type": "address"},
                 {"name": "irm", "type": "address"},
                 {"name": "lltv", "type": "uint256"}],
     "stateMutability": "view", "type": "function"},
]

IRM_ABI = [
    {"inputs": [
        {"components": [{"name": "loanToken", "type": "address"},
                        {"name": "collateralToken", "type": "address"},
                        {"name": "oracle", "type": "address"},
                        {"name": "irm", "type": "address"},
                        {"name": "lltv", "type": "uint256"}],
         "name": "marketParams", "type": "tuple"},
        {"components": [{"name": "totalSupplyAssets", "type": "uint128"},
                        {"name": "totalSupplyShares", "type": "uint128"},
                        {"name": "totalBorrowAssets", "type": "uint128"},
                        {"name": "totalBorrowShares", "type": "uint128"},
                        {"name": "lastUpdate", "type": "uint128"},
                        {"name": "fee", "type": "uint128"}],
         "name": "market", "type": "tuple"}],
     "name": "borrowRateView",
     "outputs": [{"name": "", "type": "uint256"}], "stateMutability": "view", "type": "function"},
    {"inputs": [{"name": "id", "type": "bytes32"}], "name": "rateAtTarget",
     "outputs": [{"name": "", "type": "int256"}], "stateMutability": "view", "type": "function"},
]

# ── Schemas ──────────────────────────────────────────────────────────────────

TS = pa.timestamp("ns", tz="UTC")

MARKET_STATE_SCHEMA = pa.schema([
    ("block_number", pa.int64()),
    ("timestamp", TS),
    ("totalSupplyAssets", pa.string()),        # raw stored struct — unprojected
    ("totalSupplyShares", pa.string()),
    ("totalBorrowAssets", pa.string()),
    ("totalBorrowShares", pa.string()),
    ("lastUpdate", pa.int64()),
    ("fee", pa.string()),
    ("borrowRatePerSecondWad", pa.string()),   # borrowRateView at this block
    ("rateAtTarget", pa.string()),             # stored value as of lastUpdate
])

PANEL_SCHEMA = pa.schema([
    ("block_number", pa.int64()),
    ("timestamp", TS),
    ("totalSupplyAssets", pa.string()),        # LIVE (accrual-projected)
    ("totalSupplyShares", pa.string()),
    ("totalBorrowAssets", pa.string()),
    ("totalBorrowShares", pa.string()),
    ("lastUpdate", pa.int64()),
    ("fee", pa.string()),
    ("borrowIndexLazy", pa.string()),
    ("borrowIndexLive", pa.string()),
    ("utilization", pa.float64()),
    ("borrowRatePerSecondWad", pa.string()),
    ("borrowRateApr", pa.float64()),           # simple: rate × year
    ("borrowApy", pa.float64()),               # continuously compounded (Morpho UI)
    ("rateAtTarget", pa.string()),
    ("apyAtTarget", pa.float64()),             # expm1(rateAtTarget × year)
])

RAW_DATASETS = ("market_state_1h",)
DERIVED_DATASETS = ("panel_1h",)


def _checks_for(market: MarketConfig, dataset: str) -> list[validate.Check]:
    base = [validate.no_nulls(), validate.gapless_grid(market.grid_interval_blocks)]
    if dataset == "market_state_1h":
        return base
    if dataset == "panel_1h":
        return base + [validate.bounded_float("utilization", 0.0, 1.0)]
    raise KeyError(dataset)


# ── Accrual replay (bit-for-bit port of Morpho's _accrueInterest) ────────────


def w_taylor_compounded(x: int) -> int:
    """3-term Taylor approx of e^x − 1 for x in WAD; matches Morpho MathLib."""
    first = x
    second = x * x // 2 // WAD
    third = second * x // 3 // WAD
    return first + second + third


def build_borrow_index(borrow_assets: int, borrow_shares: int) -> int:
    """Share-price borrow index: (assets+1)*1e27 / (shares+1e6)."""
    return (borrow_assets + VIRTUAL_ASSETS) * INDEX_SCALE // (borrow_shares + VIRTUAL_SHARES)


def accrue_market(
    total_supply_assets: int,
    total_supply_shares: int,
    total_borrow_assets: int,
    total_borrow_shares: int,
    fee: int,
    rate_per_sec_wad: int,
    elapsed: int,
) -> tuple[int, int, int, int]:
    """Replay Morpho Blue's `_accrueInterest` off-chain (Solidity rounding, exact)."""
    if elapsed <= 0 or total_borrow_assets == 0 or rate_per_sec_wad <= 0:
        return (total_supply_assets, total_supply_shares,
                total_borrow_assets, total_borrow_shares)

    interest = total_borrow_assets * w_taylor_compounded(rate_per_sec_wad * elapsed) // WAD
    total_borrow_assets += interest
    total_supply_assets += interest

    if fee != 0:
        fee_amount = interest * fee // WAD
        # toSharesDown(feeAmount, totalSupplyAssets - feeAmount, totalSupplyShares)
        fee_shares = (fee_amount * (total_supply_shares + VIRTUAL_SHARES)
                      // (total_supply_assets - fee_amount + VIRTUAL_ASSETS))
        total_supply_shares += fee_shares

    return (total_supply_assets, total_supply_shares,
            total_borrow_assets, total_borrow_shares)


# ── Raw fetch ────────────────────────────────────────────────────────────────


def _resolve_market(rpc: Rpc, market: MarketConfig):
    """Resolve immutable market params + IRM contract once (at head)."""
    addrs = market.protocol_addresses
    morpho = rpc.contract(addrs["morpho"], MORPHO_ABI)
    mid = addrs["market_id"].lower()
    mid_bytes = bytes.fromhex(mid[2:] if mid.startswith("0x") else mid)
    if len(mid_bytes) != 32:
        raise ValueError(f"market_id must be 32 bytes, got {len(mid_bytes)}")

    params = call_with_retry(lambda: morpho.functions.idToMarketParams(mid_bytes).call())
    loan, coll, oracle, irm_addr, lltv = params
    if int(irm_addr, 16) == 0:
        raise ValueError(f"Market {addrs['market_id']} not found at head — verify the id.")
    irm = rpc.contract(irm_addr, IRM_ABI)
    logger.info(
        f"Market 0x{mid_bytes.hex()}: loan={loan} coll={coll} irm={irm_addr} lltv={lltv}")
    return morpho, irm, mid_bytes, (loan, coll, oracle, irm_addr, lltv)


def _fetch_state_block(rpc: Rpc, morpho, irm, mid_bytes, params_tuple, block: int):
    try:
        m = call_with_retry(lambda: morpho.functions.market(mid_bytes).call(block_identifier=block))
    except Exception as e:
        logger.warning(f"  Block {block} market() failed: {e}")
        return None

    tsa, tss, tba, tbs, last_update, fee = m
    if last_update == 0:
        return PRE_MARKET

    try:
        rate = call_with_retry(
            lambda: irm.functions.borrowRateView(params_tuple, tuple(m)).call(block_identifier=block))
        rate_at_target = call_with_retry(
            lambda: irm.functions.rateAtTarget(mid_bytes).call(block_identifier=block))
        ts = rpc.block_timestamp(block)
    except Exception as e:
        logger.warning(f"  Block {block} IRM/get_block failed: {e}")
        return None

    return {
        "block_number": block,
        "timestamp": pd.Timestamp(ts, unit="s", tz="UTC"),
        "totalSupplyAssets": str(tsa),
        "totalSupplyShares": str(tss),
        "totalBorrowAssets": str(tba),
        "totalBorrowShares": str(tbs),
        "lastUpdate": last_update,
        "fee": str(fee),
        "borrowRatePerSecondWad": str(rate),
        "rateAtTarget": str(rate_at_target),
    }


# ── Public interface ─────────────────────────────────────────────────────────


def fetch(
    market: MarketConfig,
    dataset: str | None = None,
    *,
    lookback_days: int | None = None,
    end_days_ago: int = 0,
    max_workers: int = 16,
) -> list[sampler.FetchResult]:
    if dataset not in (None, "market_state_1h"):
        raise KeyError(f"unknown morpho_blue dataset {dataset!r}")
    rpc = Rpc(market.rpc_url())
    morpho, irm, mid_bytes, params_tuple = _resolve_market(rpc, market)
    return [sampler.sample_grid(
        rpc, market, "market_state_1h",
        partial(_fetch_state_block, rpc, morpho, irm, mid_bytes, params_tuple),
        MARKET_STATE_SCHEMA, _checks_for(market, "market_state_1h"),
        lookback_days=lookback_days, end_days_ago=end_days_ago,
        max_workers=max_workers, floor_block=market.listing_block)]


def derive(market: MarketConfig, dataset: str | None = None) -> list[str]:
    if dataset not in (None, "panel_1h"):
        raise KeyError(f"unknown morpho_blue derived dataset {dataset!r}")
    raw = store.read_dataset(market.raw_dir, "market_state_1h")
    if raw.empty:
        raise RuntimeError(f"{market.key}: raw/market_state_1h is empty — fetch first")

    rows = []
    for r in raw.itertuples(index=False):
        tsa, tss = int(r.totalSupplyAssets), int(r.totalSupplyShares)
        tba, tbs = int(r.totalBorrowAssets), int(r.totalBorrowShares)
        fee, rate = int(r.fee), int(r.borrowRatePerSecondWad)
        block_ts = int(r.timestamp.timestamp())
        elapsed = block_ts - int(r.lastUpdate)

        lazy_index = build_borrow_index(tba, tbs)
        l_tsa, l_tss, l_tba, l_tbs = accrue_market(tsa, tss, tba, tbs, fee, rate, elapsed)
        live_index = build_borrow_index(l_tba, l_tbs)

        rate_per_year = rate / WAD * SECONDS_PER_YEAR
        rows.append({
            "block_number": r.block_number,
            "timestamp": r.timestamp,
            "totalSupplyAssets": str(l_tsa),
            "totalSupplyShares": str(l_tss),
            "totalBorrowAssets": str(l_tba),
            "totalBorrowShares": str(l_tbs),
            "lastUpdate": r.lastUpdate,
            "fee": str(fee),
            "borrowIndexLazy": str(lazy_index),
            "borrowIndexLive": str(live_index),
            "utilization": (l_tba / l_tsa) if l_tsa > 0 else 0.0,
            "borrowRatePerSecondWad": str(rate),
            "borrowRateApr": rate_per_year,
            "borrowApy": math.expm1(rate_per_year),
            "rateAtTarget": r.rateAtTarget,
            "apyAtTarget": math.expm1(int(r.rateAtTarget) / WAD * SECONDS_PER_YEAR),
        })

    df = pd.DataFrame(rows)
    validate.run_checks(df, _checks_for(market, "panel_1h"), context=f"{market.key}/panel_1h")
    store.write_dataset(
        df, market.derived_dir, "panel_1h", PANEL_SCHEMA, market.key,
        derivation_version=PANEL_DERIVATION_VERSION, invariants_passed=True)
    return ["panel_1h"]


def validate_stored(market: MarketConfig) -> list[str]:
    validated = []
    for layer_dir, names in ((market.raw_dir, RAW_DATASETS), (market.derived_dir, DERIVED_DATASETS)):
        for ds in names:
            df = store.read_dataset(layer_dir, ds)
            if df.empty:
                continue
            validate.run_checks(df, _checks_for(market, ds), context=f"{market.key}/{ds}")
            validated.append(ds)
    return validated


def export_csv(market: MarketConfig, out_dir: Path | None = None) -> list[Path]:
    """Human-readable CSV export of derived/panel_1h."""
    out_dir = out_dir or market.data_dir
    panel = store.read_dataset(market.derived_dir, "panel_1h")
    if panel.empty:
        return []
    raw = store.read_dataset(market.raw_dir, "market_state_1h")
    if not raw.empty and panel["block_number"].max() < raw["block_number"].max():
        raise RuntimeError(
            f"{market.key}: derived/panel_1h is stale (raw is ahead) — run derive first")
    return [store.export_csv(panel, out_dir / "panel_1h.csv")]
