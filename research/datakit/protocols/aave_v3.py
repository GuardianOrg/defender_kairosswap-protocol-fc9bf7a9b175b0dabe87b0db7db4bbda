"""Aave V3 adapter: raw indices_1h / liquidity_1h / irm_regimes, derived panel_1h.

See handbook protocol.md for address verification and design rationale.

  - indices_1h: two single-word Pool-proxy views, stable across V3.0→V3.3
    (sidesteps getReserveData struct churn).
  - liquidity_1h: variableDebt.totalSupply + availableLiquidity, where available
    liquidity mirrors what the IRM itself used at each block — V3.2+ virtual
    balance, aToken balance before (recorded in liquidity_source).
  - irm_regimes: event-triggered, read-verified regime timeline; full rescan
    every run (cheap, and a stale regime cache would poison everything).
  - reserve_factors: same shape, from ReserveFactorChanged. RF scales the SUPPLY
    rate (r_s = r_b(u)·u·(1−RF)) but not the borrow rate, and comes from a
    different event than the IRM params, so it is its own dataset.
  - panel_1h (derived): joined per-market view — indices + liquidity +
    utilization (v / (v + available)) + the IRM regime and RF live at each block.
"""

from __future__ import annotations

import logging
from functools import partial
from pathlib import Path

import numpy as np
import pandas as pd
import pyarrow as pa
from eth_utils import keccak
from web3 import Web3

from .. import sampler, store, validate
from ..chain import (
    Rpc, call_with_retry, is_not_deployed, is_revert, pad_addr_topic,
)
from ..registry import MarketConfig
from ..sampler import PRE_MARKET

logger = logging.getLogger(__name__)

RAY = 10**27
WAD = 10**18
ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"

PANEL_DERIVATION_VERSION = "aave-panel-v2"   # v2 adds reserve_factor

# ── ABIs ─────────────────────────────────────────────────────────────────────

POOL_ABI = [
    {"inputs": [{"name": "asset", "type": "address"}], "name": "getReserveNormalizedVariableDebt",
     "outputs": [{"name": "", "type": "uint256"}], "stateMutability": "view", "type": "function"},
    {"inputs": [{"name": "asset", "type": "address"}], "name": "getReserveNormalizedIncome",
     "outputs": [{"name": "", "type": "uint256"}], "stateMutability": "view", "type": "function"},
    {"inputs": [{"name": "asset", "type": "address"}], "name": "getVirtualUnderlyingBalance",
     "outputs": [{"name": "", "type": "uint256"}], "stateMutability": "view", "type": "function"},
    {"inputs": [{"name": "asset", "type": "address"}], "name": "getConfiguration",
     "outputs": [{"components": [{"name": "data", "type": "uint256"}], "name": "", "type": "tuple"}],
     "stateMutability": "view", "type": "function"},
]

ERC20_ABI = [
    {"inputs": [{"name": "account", "type": "address"}], "name": "balanceOf",
     "outputs": [{"name": "", "type": "uint256"}], "stateMutability": "view", "type": "function"},
    {"inputs": [], "name": "totalSupply",
     "outputs": [{"name": "", "type": "uint256"}], "stateMutability": "view", "type": "function"},
]

ADDRESSES_PROVIDER_ABI = [
    {"inputs": [], "name": "getPoolConfigurator",
     "outputs": [{"name": "", "type": "address"}], "stateMutability": "view", "type": "function"},
]

POOL_CONFIGURATOR_EVENTS_ABI = [
    {"anonymous": False,
     "inputs": [{"indexed": True, "name": "asset", "type": "address"},
                {"indexed": False, "name": "oldStrategy", "type": "address"},
                {"indexed": False, "name": "newStrategy", "type": "address"}],
     "name": "ReserveInterestRateStrategyChanged", "type": "event"},
    {"anonymous": False,
     "inputs": [{"indexed": True, "name": "asset", "type": "address"},
                {"indexed": False, "name": "oldReserveFactor", "type": "uint256"},
                {"indexed": False, "name": "newReserveFactor", "type": "uint256"}],
     "name": "ReserveFactorChanged", "type": "event"},
]

STRATEGY_V30_ABI = [
    {"name": "OPTIMAL_USAGE_RATIO", "inputs": [], "outputs": [{"name": "", "type": "uint256"}], "stateMutability": "view", "type": "function"},
    {"name": "getBaseVariableBorrowRate", "inputs": [], "outputs": [{"name": "", "type": "uint256"}], "stateMutability": "view", "type": "function"},
    {"name": "getVariableRateSlope1", "inputs": [], "outputs": [{"name": "", "type": "uint256"}], "stateMutability": "view", "type": "function"},
    {"name": "getVariableRateSlope2", "inputs": [], "outputs": [{"name": "", "type": "uint256"}], "stateMutability": "view", "type": "function"},
]

STRATEGY_V31_ABI = [
    {"name": "getInterestRateData",
     "inputs": [{"name": "reserve", "type": "address"}],
     "outputs": [{"components": [{"name": "optimalUsageRatio", "type": "uint256"},
                                 {"name": "baseVariableBorrowRate", "type": "uint256"},
                                 {"name": "variableRateSlope1", "type": "uint256"},
                                 {"name": "variableRateSlope2", "type": "uint256"}],
                  "name": "", "type": "tuple"}],
     "stateMutability": "view", "type": "function"},
]

TOPIC_STRATEGY_CHANGED = (
    "0x" + keccak(text="ReserveInterestRateStrategyChanged(address,address,address)").hex()
)
TOPIC_RATE_DATA_UPDATE = (
    "0x" + keccak(text="RateDataUpdate(address,uint256,uint256,uint256,uint256)").hex()
)
TOPIC_RESERVE_FACTOR_CHANGED = (
    "0x" + keccak(text="ReserveFactorChanged(address,uint256,uint256)").hex()
)

# ReserveConfigurationMap bit layout: reserveFactor occupies bits 64-79 (bps).
_RF_BIT_OFFSET = 64
_RF_BIT_MASK = 0xFFFF
_BPS = 10_000.0

# ── Schemas ──────────────────────────────────────────────────────────────────

TS = pa.timestamp("ns", tz="UTC")

INDICES_SCHEMA = pa.schema([
    ("block_number", pa.int64()),
    ("timestamp", TS),
    ("variableBorrowIndex", pa.string()),     # RAY uint256 as decimal string
    ("liquidityIndex", pa.string()),
])

LIQUIDITY_SCHEMA = pa.schema([
    ("block_number", pa.int64()),
    ("timestamp", TS),
    ("total_variable_debt", pa.string()),
    ("available_liquidity", pa.string()),
    ("liquidity_source", pa.string()),        # "virtual" (V3.2+) | "atoken"
])

REGIMES_SCHEMA = pa.schema([
    ("regime_idx", pa.int64()),
    ("start_block", pa.int64()),
    ("end_block", pa.int64()),
    ("start_timestamp", TS),
    ("u_kink", pa.float64()),
    ("base_rate", pa.float64()),
    ("slope1", pa.float64()),
    ("slope2", pa.float64()),
    ("strategy_address", pa.string()),
])

RESERVE_FACTORS_SCHEMA = pa.schema([
    ("rf_idx", pa.int64()),
    ("start_block", pa.int64()),
    ("end_block", pa.int64()),
    ("start_timestamp", TS),
    ("reserve_factor", pa.float64()),         # fraction, e.g. 0.10
])

PANEL_SCHEMA = pa.schema([
    ("block_number", pa.int64()),
    ("timestamp", TS),
    ("variableBorrowIndex", pa.string()),
    ("liquidityIndex", pa.string()),
    ("total_variable_debt", pa.string()),
    ("available_liquidity", pa.string()),
    ("liquidity_source", pa.string()),
    ("utilization", pa.float64()),
    ("regime_idx", pa.int64()),               # IRM regime live at this block
    ("u_kink", pa.float64()),
    ("base_rate", pa.float64()),
    ("slope1", pa.float64()),
    ("slope2", pa.float64()),
    ("reserve_factor", pa.float64()),         # RF live at this block (supply map input)
])

RAW_DATASETS = ("indices_1h", "liquidity_1h", "irm_regimes", "reserve_factors")
DERIVED_DATASETS = ("panel_1h",)


def _grid_checks(market: MarketConfig) -> list[validate.Check]:
    return [validate.no_nulls(), validate.gapless_grid(market.grid_interval_blocks)]


def _checks_for(market: MarketConfig, dataset: str) -> list[validate.Check]:
    if dataset == "indices_1h":
        return _grid_checks(market) + [
            validate.monotone_uint_column("variableBorrowIndex", RAY),
            validate.monotone_uint_column("liquidityIndex", RAY),
        ]
    if dataset == "liquidity_1h":
        return _grid_checks(market) + [
            validate.one_way_switch("liquidity_source", "atoken", "virtual"),
        ]
    if dataset == "irm_regimes":
        return [validate.no_nulls(), validate.contiguous_ranges()]
    if dataset == "reserve_factors":
        return [validate.no_nulls(), validate.contiguous_ranges(),
                validate.bounded_float("reserve_factor", 0.0, 1.0)]
    if dataset == "panel_1h":
        return _grid_checks(market) + [
            validate.monotone_uint_column("variableBorrowIndex", RAY),
            validate.monotone_uint_column("liquidityIndex", RAY),
            validate.bounded_float("utilization", 0.0, 1.0),
            validate.bounded_float("reserve_factor", 0.0, 1.0),
            validate.one_way_switch("liquidity_source", "atoken", "virtual"),
        ]
    raise KeyError(dataset)


# ── Per-block raw readers ────────────────────────────────────────────────────


def _fetch_indices_block(rpc: Rpc, pool, reserve: str, block: int) -> dict | None:
    try:
        borrow_idx = call_with_retry(
            lambda: pool.functions.getReserveNormalizedVariableDebt(reserve).call(block_identifier=block))
        supply_idx = call_with_retry(
            lambda: pool.functions.getReserveNormalizedIncome(reserve).call(block_identifier=block))
        ts = rpc.block_timestamp(block)
    except Exception as e:
        logger.warning(f"  Block {block} indices failed: {e}")
        return None
    return {
        "block_number": block,
        "timestamp": pd.Timestamp(ts, unit="s", tz="UTC"),
        "variableBorrowIndex": str(borrow_idx),
        "liquidityIndex": str(supply_idx),
    }


def _fetch_liquidity_block(rpc: Rpc, pool, usdc, vdebt, reserve: str, atoken: str, block: int):
    try:
        v = call_with_retry(lambda: vdebt.functions.totalSupply().call(block_identifier=block))
    except Exception as e:
        if is_not_deployed(e):
            return PRE_MARKET
        logger.warning(f"  Block {block} variableDebt failed: {e}")
        return None

    # availableLiquidity: V3.2+ virtual balance first, else aToken-held reserve.
    try:
        avail = call_with_retry(
            lambda: pool.functions.getVirtualUnderlyingBalance(reserve).call(block_identifier=block))
        source = "virtual"
    except Exception as e:
        if not (is_revert(e) or is_not_deployed(e)):
            # Unexpected (likely transient): skip — a fallback here would
            # mislabel liquidity_source; a raise would kill the run.
            logger.warning(f"  Block {block} virtual balance failed: {e}")
            return None
        try:
            avail = call_with_retry(
                lambda: usdc.functions.balanceOf(atoken).call(block_identifier=block))
        except Exception as e2:
            if is_not_deployed(e2):
                return PRE_MARKET
            logger.warning(f"  Block {block} aToken balance failed: {e2}")
            return None
        source = "atoken"

    try:
        ts = rpc.block_timestamp(block)
    except Exception as e:
        logger.warning(f"  Block {block} timestamp failed: {e}")
        return None

    return {
        "block_number": block,
        "timestamp": pd.Timestamp(ts, unit="s", tz="UTC"),
        "total_variable_debt": str(v),
        "available_liquidity": str(avail),
        "liquidity_source": source,
    }


# ── IRM regime timeline (event-triggered, read-verified; full rescan) ────────


def _ray_to_wad(x: int) -> int:
    return x * WAD // RAY


def _read_v30(rpc: Rpc, strategy: str, block: int) -> dict | None:
    c = rpc.contract(strategy, STRATEGY_V30_ABI)
    try:
        opt = call_with_retry(lambda: c.functions.OPTIMAL_USAGE_RATIO().call(block_identifier=block), retry_all=True)
        base = call_with_retry(lambda: c.functions.getBaseVariableBorrowRate().call(block_identifier=block), retry_all=True)
        s1 = call_with_retry(lambda: c.functions.getVariableRateSlope1().call(block_identifier=block), retry_all=True)
        s2 = call_with_retry(lambda: c.functions.getVariableRateSlope2().call(block_identifier=block), retry_all=True)
    except Exception as e:
        if not (is_revert(e) or is_not_deployed(e)):
            raise
        return None
    return {"opt": _ray_to_wad(opt), "base": _ray_to_wad(base),
            "s1": _ray_to_wad(s1), "s2": _ray_to_wad(s2),
            "strategy": Web3.to_checksum_address(strategy)}


def _read_v31(rpc: Rpc, strategy: str, reserve: str, block: int) -> dict | None:
    c = rpc.contract(strategy, STRATEGY_V31_ABI)
    try:
        d = call_with_retry(
            lambda: c.functions.getInterestRateData(
                Web3.to_checksum_address(reserve)).call(block_identifier=block),
            retry_all=True)
    except Exception as e:
        # Only "not a V3.1 contract" signals may mean None; a persistent infra
        # error must raise, or the RateDataUpdate scan gets silently skipped
        # and regimes go missing without a trace.
        if not (is_revert(e) or is_not_deployed(e)):
            raise
        return None
    return {"opt": _ray_to_wad(d[0]), "base": _ray_to_wad(d[1]),
            "s1": _ray_to_wad(d[2]), "s2": _ray_to_wad(d[3]),
            "strategy": Web3.to_checksum_address(strategy)}


def _read_strategy(rpc: Rpc, strategy: str, reserve: str, block: int) -> dict:
    p = _read_v31(rpc, strategy, reserve, block)
    if p is None:
        p = _read_v30(rpc, strategy, block)
    if p is None:
        raise RuntimeError(f"strategy {strategy} at block {block} exposed neither V3.0 nor V3.1 ABI")
    return p


def _rate_data_update_blocks(rpc: Rpc, strategy: str, reserve: str, from_block: int, to_block: int) -> list[int]:
    if from_block > to_block:
        return []
    logs = rpc.get_logs_chunked(
        strategy, [TOPIC_RATE_DATA_UPDATE, pad_addr_topic(reserve)], from_block, to_block)
    return sorted({log["blockNumber"] for log in logs})


def _configurator_for_scan(provider, market: MarketConfig, from_block: int) -> str:
    """PoolConfigurator address for a full-history event scan, with the
    stability assumption CHECKED rather than assumed: the configurator is a
    proxy whose address is stable across Aave upgrades (implementations swap
    behind it — verified across this market's full history). If the pointer at
    the scan start differs from today's, a single-address scan would silently
    miss events emitted by the earlier configurator — refuse to build."""
    configurator = call_with_retry(
        lambda: provider.functions.getPoolConfigurator().call(), retry_all=True)
    at_start = call_with_retry(
        lambda: provider.functions.getPoolConfigurator().call(block_identifier=from_block),
        retry_all=True)
    if at_start != configurator:
        raise RuntimeError(
            f"{market.key}: PoolConfigurator moved ({at_start} at block {from_block} "
            f"vs {configurator} now) — scan must union both addresses")
    return configurator


def _read_reserve_factor(rpc: Rpc, pool, reserve: str, block: int) -> float:
    """RF at `block` from Pool.getConfiguration bits 64-79 (bps → fraction)."""
    cfg = call_with_retry(
        lambda: pool.functions.getConfiguration(reserve).call(block_identifier=block),
        retry_all=True)
    data = cfg[0] if isinstance(cfg, (list, tuple)) else cfg
    return ((int(data) >> _RF_BIT_OFFSET) & _RF_BIT_MASK) / _BPS


def build_reserve_factors(rpc: Rpc, pool, market: MarketConfig,
                          to_block: int | None = None) -> pd.DataFrame:
    """Full-history reserve-factor timeline, same shape as `build_regimes`.

    RF enters the SUPPLY rate identity (r_s = r_b(u)·u·(1−RF)) but not the borrow
    rate, so it lives in its own dataset: different source event
    (`ReserveFactorChanged` on the PoolConfigurator, not the IRM strategy) and a
    different cadence from the IRM params.

    Event-derived and read-verified at each segment start. The listing event is
    included deliberately — it is what sets the initial RF, and excluding it would
    leave the head of the series unattributed.
    """
    addrs = market.protocol_addresses
    reserve = Web3.to_checksum_address(addrs["reserve"])
    from_block = market.listing_block
    if from_block is None:
        raise RuntimeError(f"{market.key}: reserve_factors needs listing_block in markets.toml")
    if to_block is None:
        to_block = rpc.head_block()

    provider = rpc.contract(addrs["addresses_provider"], ADDRESSES_PROVIDER_ABI)
    configurator = _configurator_for_scan(provider, market, from_block)

    logs = rpc.get_logs_chunked(
        configurator, [TOPIC_RESERVE_FACTOR_CHANGED, pad_addr_topic(reserve)],
        from_block, to_block)
    evt = rpc.w3.eth.contract(abi=POOL_CONFIGURATOR_EVENTS_ABI).events.ReserveFactorChanged()
    changes = sorted(
        ({"block_number": e["blockNumber"],
          "new": evt.process_log(e)["args"]["newReserveFactor"]} for e in logs),
        key=lambda x: x["block_number"])
    logger.info(f"ReserveFactorChanged for {reserve}: {len(changes)}")
    if not changes:
        raise RuntimeError(
            f"No ReserveFactorChanged events for {reserve} in [{from_block}, {to_block}] "
            "— the listing event must be in the scan window")

    rows = []
    for idx, ev in enumerate(changes):
        start_block = ev["block_number"]
        end_block = changes[idx + 1]["block_number"] - 1 if idx + 1 < len(changes) else to_block
        # Read-verify: the event's newReserveFactor must match live state at the
        # block it took effect (guards against a mis-decoded or reordered log).
        live = _read_reserve_factor(rpc, pool, reserve, start_block)
        if abs(live - ev["new"] / _BPS) > 1e-12:
            raise RuntimeError(
                f"{market.key}: RF event at {start_block} says {ev['new'] / _BPS} but "
                f"chain reads {live} — refusing to write an unverified timeline")
        ts = rpc.block_timestamp(start_block, retry_all=True)
        rows.append({
            "rf_idx": idx,
            "start_block": start_block,
            "end_block": end_block,
            "start_timestamp": pd.Timestamp(ts, unit="s", tz="UTC"),
            "reserve_factor": live,
        })
    return pd.DataFrame(rows)


def build_regimes(rpc: Rpc, market: MarketConfig, to_block: int | None = None) -> pd.DataFrame:
    """Full-history regime timeline. from_block = listing_block (scan-window rule:
    must be at or before the market's first strategy assignment)."""
    addrs = market.protocol_addresses
    reserve = Web3.to_checksum_address(addrs["reserve"])
    from_block = market.listing_block
    if from_block is None:
        raise RuntimeError(f"{market.key}: irm_regimes needs listing_block in markets.toml")
    if to_block is None:
        to_block = rpc.head_block()

    provider = rpc.contract(addrs["addresses_provider"], ADDRESSES_PROVIDER_ABI)
    configurator = _configurator_for_scan(provider, market, from_block)
    logger.info(f"PoolConfigurator: {configurator}")

    logs = rpc.get_logs_chunked(
        configurator, [TOPIC_STRATEGY_CHANGED, pad_addr_topic(reserve)], from_block, to_block)
    evt = rpc.w3.eth.contract(abi=POOL_CONFIGURATOR_EVENTS_ABI).events.ReserveInterestRateStrategyChanged()
    changes = sorted(
        ({"block_number": e["blockNumber"],
          "old_strategy": evt.process_log(e)["args"]["oldStrategy"],
          "new_strategy": evt.process_log(e)["args"]["newStrategy"]} for e in logs),
        key=lambda x: x["block_number"])
    logger.info(f"Strategy changes for {reserve}: {len(changes)}")
    if not changes:
        raise RuntimeError(
            f"No ReserveInterestRateStrategyChanged events for {reserve} in "
            f"[{from_block}, {to_block}] — cannot discover strategy from events alone")

    segments: list[tuple[int, str]] = []
    if changes[0]["old_strategy"].lower() != ZERO_ADDRESS:
        segments.append((from_block, changes[0]["old_strategy"]))
    for ev in changes:
        segments.append((ev["block_number"], ev["new_strategy"]))

    # Candidates: (regime_start_block, read_block, strategy)
    cands: list[tuple[int, int, str]] = []
    for i, (seg_start, strategy) in enumerate(segments):
        seg_end = segments[i + 1][0] - 1 if i + 1 < len(segments) else to_block

        # V3.1+ segments can have in-place edits. Probe at seg_end (segment 0's
        # strategy, recovered from old_strategy, may not be deployed at seg_start).
        edits: list[int] = []
        if _read_v31(rpc, strategy, reserve, seg_end) is not None:
            edits = _rate_data_update_blocks(rpc, strategy, reserve, seg_start + 1, seg_end)

        # Segment 0 may start before its strategy is deployed → read later, but
        # before the first in-place edit so the head slice gets pre-edit params.
        if i > 0:
            read_block = seg_start
        else:
            read_block = edits[0] - 1 if edits else seg_end
        cands.append((seg_start, read_block, strategy))
        cands.extend((b, b, strategy) for b in edits)

    cands.sort(key=lambda t: t[0])
    logger.info(f"Candidate change blocks: {len(cands)}")

    # Read live params at each candidate; drop consecutive no-ops.
    entries: list[tuple[int, dict]] = []
    for regime_start, read_block, strategy in cands:
        entries.append((regime_start, _read_strategy(rpc, strategy, reserve, read_block)))
    dedup: list[tuple[int, dict]] = []
    for e in entries:
        key = (e[1]["opt"], e[1]["base"], e[1]["s1"], e[1]["s2"])
        prev = (dedup[-1][1]["opt"], dedup[-1][1]["base"], dedup[-1][1]["s1"], dedup[-1][1]["s2"]) if dedup else None
        if prev == key:
            continue
        dedup.append(e)

    rows = []
    for idx, (start_block, p) in enumerate(dedup):
        end_block = dedup[idx + 1][0] - 1 if idx + 1 < len(dedup) else to_block
        ts = rpc.block_timestamp(start_block, retry_all=True)
        rows.append({
            "regime_idx": idx,
            "start_block": start_block,
            "end_block": end_block,
            "start_timestamp": pd.Timestamp(ts, unit="s", tz="UTC"),
            "u_kink": p["opt"] / WAD,
            "base_rate": p["base"] / WAD,
            "slope1": p["s1"] / WAD,
            "slope2": p["s2"] / WAD,
            "strategy_address": p["strategy"],
        })
    return pd.DataFrame(rows)


# ── Public interface ─────────────────────────────────────────────────────────


def fetch(
    market: MarketConfig,
    dataset: str | None = None,
    *,
    lookback_days: int | None = None,
    end_days_ago: int = 0,
    max_workers: int = 16,
) -> list[sampler.FetchResult]:
    rpc = Rpc(market.rpc_url())
    addrs = market.protocol_addresses
    pool = rpc.contract(addrs["pool"], POOL_ABI)
    usdc = rpc.contract(addrs["reserve"], ERC20_ABI)
    vdebt = rpc.contract(addrs["vdebt"], ERC20_ABI)
    reserve = Web3.to_checksum_address(addrs["reserve"])
    atoken = Web3.to_checksum_address(addrs["atoken"])

    targets = [dataset] if dataset else list(RAW_DATASETS)
    results: list[sampler.FetchResult] = []
    for ds in targets:
        if ds == "indices_1h":
            results.append(sampler.sample_grid(
                rpc, market, ds,
                partial(_fetch_indices_block, rpc, pool, reserve),
                INDICES_SCHEMA, _checks_for(market, ds),
                lookback_days=lookback_days, end_days_ago=end_days_ago,
                max_workers=max_workers, floor_block=market.listing_block))
        elif ds == "liquidity_1h":
            results.append(sampler.sample_grid(
                rpc, market, ds,
                partial(_fetch_liquidity_block, rpc, pool, usdc, vdebt, reserve, atoken),
                LIQUIDITY_SCHEMA, _checks_for(market, ds),
                lookback_days=lookback_days, end_days_ago=end_days_ago,
                max_workers=max_workers, floor_block=market.listing_block))
        elif ds == "irm_regimes":
            head = rpc.head_block()
            df = build_regimes(rpc, market, to_block=head)
            validate.run_checks(df, _checks_for(market, ds), context=f"{market.key}/irm_regimes")
            store.write_dataset(
                df, market.raw_dir, ds, REGIMES_SCHEMA, market.key,
                head_block=head, invariants_passed=True,
                notes="full rescan each run (not incremental) — deliberate")
            results.append(sampler.FetchResult(ds, len(df), len(df), 0, 0, len(df)))
        elif ds == "reserve_factors":
            head = rpc.head_block()
            df = build_reserve_factors(rpc, pool, market, to_block=head)
            validate.run_checks(df, _checks_for(market, ds), context=f"{market.key}/reserve_factors")
            store.write_dataset(
                df, market.raw_dir, ds, RESERVE_FACTORS_SCHEMA, market.key,
                head_block=head, invariants_passed=True,
                notes="full rescan each run (not incremental) — deliberate")
            results.append(sampler.FetchResult(ds, len(df), len(df), 0, 0, len(df)))
        else:
            raise KeyError(f"unknown aave_v3 dataset {ds!r}")
    return results


def _utilization_of(liq: pd.DataFrame) -> list[float]:
    return [
        (int(v) / (int(v) + int(a)) if (int(v) + int(a)) > 0 else 0.0)
        for v, a in zip(liq["total_variable_debt"], liq["available_liquidity"])
    ]


def _derive_panel(market: MarketConfig) -> None:
    """Joined per-market view: indices + liquidity + utilization + the IRM
    regime live at each block."""
    idx = store.read_dataset(market.raw_dir, "indices_1h")
    liq = store.read_dataset(market.raw_dir, "liquidity_1h")
    regimes = store.read_dataset(market.raw_dir, "irm_regimes")
    rfs = store.read_dataset(market.raw_dir, "reserve_factors")
    if idx.empty or liq.empty or regimes.empty or rfs.empty:
        raise RuntimeError(
            f"{market.key}: panel_1h needs indices_1h, liquidity_1h, irm_regimes and "
            "reserve_factors — fetch first")

    df = idx.merge(liq.drop(columns=["timestamp"]), on="block_number", how="inner")
    if len(df) != len(idx) or len(df) != len(liq):
        raise RuntimeError(
            f"{market.key}: indices_1h and liquidity_1h cover different blocks "
            f"({len(idx)} vs {len(liq)}, {len(df)} shared) — re-run fetch to align")
    df["utilization"] = _utilization_of(df)

    # Regime live at each block = last regime with start_block <= block. The
    # last regime extends past its recorded end_block (params only change on
    # events) — valid only up to the block the regime scan actually covered,
    # so refuse to extrapolate past the scan head (a governance change after
    # a stale scan would otherwise be silently attributed the old params).
    regimes_manifest = store.read_manifest(market.raw_dir, "irm_regimes") or {}
    scan_head = regimes_manifest.get("head_block")
    if scan_head is not None and int(df["block_number"].max()) > int(scan_head):
        raise RuntimeError(
            f"{market.key}: irm_regimes scan head ({scan_head}) is older than the grid "
            f"data ({int(df['block_number'].max())}) — re-run fetch to rescan regimes")
    starts = regimes["start_block"].to_numpy()
    pos = np.searchsorted(starts, df["block_number"].to_numpy(), side="right") - 1
    if (pos < 0).any():
        raise RuntimeError(f"{market.key}: panel_1h has blocks before the first IRM regime")
    for col in ("regime_idx", "u_kink", "base_rate", "slope1", "slope2"):
        df[col] = regimes[col].to_numpy()[pos]

    # RF live at each block — same last-start-before-block rule and the same
    # refusal to extrapolate past its own scan head.
    rf_manifest = store.read_manifest(market.raw_dir, "reserve_factors") or {}
    rf_head = rf_manifest.get("head_block")
    if rf_head is not None and int(df["block_number"].max()) > int(rf_head):
        raise RuntimeError(
            f"{market.key}: reserve_factors scan head ({rf_head}) is older than the grid "
            f"data ({int(df['block_number'].max())}) — re-run fetch to rescan RF")
    rf_starts = rfs["start_block"].to_numpy()
    rf_pos = np.searchsorted(rf_starts, df["block_number"].to_numpy(), side="right") - 1
    if (rf_pos < 0).any():
        raise RuntimeError(f"{market.key}: panel_1h has blocks before the first RF event")
    df["reserve_factor"] = rfs["reserve_factor"].to_numpy()[rf_pos]

    df = df[[f.name for f in PANEL_SCHEMA]]
    validate.run_checks(df, _checks_for(market, "panel_1h"), context=f"{market.key}/panel_1h")
    store.write_dataset(
        df, market.derived_dir, "panel_1h", PANEL_SCHEMA, market.key,
        derivation_version=PANEL_DERIVATION_VERSION, invariants_passed=True)


def derive(market: MarketConfig, dataset: str | None = None) -> list[str]:
    targets = [dataset] if dataset else list(DERIVED_DATASETS)
    written = []
    for ds in targets:
        if ds != "panel_1h":
            raise KeyError(f"unknown aave_v3 derived dataset {ds!r}")
        _derive_panel(market)
        written.append(ds)
    return written


def validate_stored(market: MarketConfig) -> list[str]:
    """Re-run invariants against stored parquet; returns validated dataset names."""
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
    """Human-readable CSV exports: the joined panel + the regime table."""
    out_dir = out_dir or market.data_dir
    paths = []

    panel = store.read_dataset(market.derived_dir, "panel_1h")
    if not panel.empty:
        raw = store.read_dataset(market.raw_dir, "indices_1h")
        if not raw.empty and panel["block_number"].max() < raw["block_number"].max():
            raise RuntimeError(
                f"{market.key}: derived/panel_1h is stale (raw is ahead) — run derive first")
        paths.append(store.export_csv(panel, out_dir / "panel_1h.csv"))

    regimes = store.read_dataset(market.raw_dir, "irm_regimes")
    if not regimes.empty:
        regimes = regimes.copy()
        regimes["start_timestamp"] = regimes["start_timestamp"].map(lambda t: t.isoformat())
        paths.append(store.export_csv(regimes, out_dir / "irm_regimes.csv"))
    rfs = store.read_dataset(market.raw_dir, "reserve_factors")
    if not rfs.empty:
        paths.append(store.export_csv(rfs, out_dir / "reserve_factors.csv"))

    return paths
