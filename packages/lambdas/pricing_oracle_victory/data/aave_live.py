"""
Live Aave V3 reader for the risk premium Lambda.

Split into two halves so the quorum primitive (data/quorum.py) can own all
network I/O:

  encode / decode — pure functions that construct raw calldata
    (`QuorumCall`s) and parse raw response bytes. No Web3 objects, no I/O;
    this is the protocol-specific layer `fetch_quorum_response_rpc` stays
    agnostic of.

  read_irm_params(run, pool, asset)      → IRMParams
  read_u_incept(run, pool, dp, asset, anchor_block, …) → UIncept
    — the Aave read flows, written against an executor `run(calls) ->
    responses` rather than a Web3 client. The adapter passes the quorum
    executor (every batch cross-checked across providers at one pinned
    block) or a plain single-provider executor (legacy `off` mode).

  fetch_irm_params(w3, …) / fetch_u_incept(w3, …)
    — thin single-provider conveniences over the same flows, kept for
    RPC_QUORUM_MODE=off and ad-hoc scripts (scripts/replay_u_incept.py).

The utilization formula mirrors research/aave/v1/pricing.ipynb cell 3 and
research/aave/v1/scripts/fetch_utilization.py — calibration and live read
must use the same formula.
"""

from __future__ import annotations

import logging
import math
from dataclasses import dataclass, replace
from functools import partial
from typing import Callable, Optional, Sequence

from eth_abi import decode as abi_decode
from eth_abi import encode as abi_encode
from eth_abi.exceptions import DecodingError
from web3 import Web3

from data.quorum import CallFailedError, QuorumCall, execute_calls

logger = logging.getLogger(__name__)

RAY = 10**27
WAD = 10**18
SECONDS_PER_HOUR = 3600

# Executor signature shared with the adapter: run a batch of QuorumCalls and
# return the raw response bytes in call order, raising CallFailedError when a
# call cannot be executed.
Executor = Callable[[Sequence[QuorumCall]], Sequence[bytes]]

# ── Aave V3 deployments (source: @bgd-labs/aave-address-book) ──────────
# Per-network Pool + PoolDataProvider, resolved by a market's `network` so the
# adapter reads the right contracts. Addresses mirror the address-book the
# hardhat tasks use (AaveV3{Ethereum,Base}.POOL / .AAVE_PROTOCOL_DATA_PROVIDER) —
# immutable, so pinned as constants. The reserve asset is the market's
# `marketId` (per config row), so it is deliberately NOT in this map.
#
# NOTE: getReserveData is read by field position (idx 4 = totalVariableDebt).
# The mainnet DataProvider below is verified on-chain to match that layout; if
# Aave ships a DataProvider with a different shape, the decode below needs
# updating. Base shares the same interface — confirm with a Base read first.
AAVE_DEPLOYMENTS = {
    "mainnet": {
        "pool": "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2",
        "data_provider": "0x0a16f2FCC0D44FaE41cc54e079281D84A363bECD",
        "blocks_per_hour": 300,    # ~12s blocks
    },
    "base": {
        "pool": "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5",
        "data_provider": "0x0F43731EB8d45A581f4a36DD74F5f358bc90C73A",
        "blocks_per_hour": 1800,   # ~2s blocks
    },
}

# Default block cadence for the u_incept walk when a caller passes none; the
# adapter always passes the per-network value from AAVE_DEPLOYMENTS.
SOURCE_BLOCKS_PER_HOUR = AAVE_DEPLOYMENTS["mainnet"]["blocks_per_hour"]


# ── selectors + return layouts (replaces the old ABI dicts) ──────────────
# Calldata is hand-encoded (4-byte selector + abi-encoded args) so the
# construction is a pure function the quorum primitive can execute anywhere.

def _selector(signature: str) -> bytes:
    return bytes(Web3.keccak(text=signature)[:4])


_SEL_GET_RESERVE_DATA = _selector("getReserveData(address)")
_SEL_GET_VIRTUAL_BALANCE = _selector("getVirtualUnderlyingBalance(address)")
_SEL_OPTIMAL_USAGE_RATIO = _selector("OPTIMAL_USAGE_RATIO()")
_SEL_VARIABLE_SLOPE1 = _selector("getVariableRateSlope1()")
_SEL_VARIABLE_SLOPE2 = _selector("getVariableRateSlope2()")
_SEL_BASE_VARIABLE_RATE = _selector("getBaseVariableBorrowRate()")
_SEL_GET_INTEREST_RATE_DATA = _selector("getInterestRateData(address)")
_SEL_POOL_REVISION = _selector("POOL_REVISION()")
_SEL_FLASHLOAN_PREMIUM_TOTAL = _selector("FLASHLOAN_PREMIUM_TOTAL()")
_SEL_FLASHLOAN_PREMIUM_TO_PROTOCOL = _selector("FLASHLOAN_PREMIUM_TO_PROTOCOL()")
_SEL_GET_RESERVE_CONFIG_DATA = _selector("getReserveConfigurationData(address)")

# Pool.getReserveData returns a static struct (encoded inline, so it decodes
# as a flat field list); interestRateStrategyAddress is field 11.
_POOL_RESERVE_DATA_TYPES = [
    "uint256",   # configuration
    "uint128",   # liquidityIndex
    "uint128",   # currentLiquidityRate
    "uint128",   # variableBorrowIndex
    "uint128",   # currentVariableBorrowRate
    "uint128",   # currentStableBorrowRate
    "uint40",    # lastUpdateTimestamp
    "uint16",    # id
    "address",   # aTokenAddress
    "address",   # stableDebtTokenAddress
    "address",   # variableDebtTokenAddress
    "address",   # interestRateStrategyAddress   ← idx 11
    "uint128",   # accruedToTreasury
    "uint128",   # unbacked
    "uint128",   # isolationModeTotalDebt
]
_IRM_ADDRESS_IDX = 11

# PoolDataProvider.getReserveData — flat outputs; totalVariableDebt is field 4.
_DP_RESERVE_DATA_TYPES = [
    "uint256",   # unbacked
    "uint256",   # accruedToTreasuryScaled
    "uint256",   # totalAToken
    "uint256",   # totalStableDebt
    "uint256",   # totalVariableDebt              ← idx 4
    "uint256",   # liquidityRate
    "uint256",   # variableBorrowRate
    "uint256",   # stableBorrowRate
    "uint256",   # averageStableBorrowRate
    "uint256",   # liquidityIndex
    "uint256",   # variableBorrowIndex
    "uint40",    # lastUpdateTimestamp
]
_TOTAL_VARIABLE_DEBT_IDX = 4
# The two cumulative indices, plus the timestamp they were last accrued to. All
# three come out of the SAME getReserveData response, which is what makes the
# realized-rate reconstruction below exact: elapsed time is the reserve's own
# accrual clock, not a block-count estimate (post-merge slots are nominally 12s
# but missed slots make block counting ~0.5% short over 12h — enough to move the
# implied utilization by half a percentage point below the kink).
_LIQUIDITY_INDEX_IDX = 9
_VARIABLE_BORROW_INDEX_IDX = 10
_LAST_UPDATE_TS_IDX = 11

# The protocol's year, matching SwapCore's YEAR and IndexBaseRateV1's
# SECONDS_IN_YEAR — 365 days, no leap-second handling. The reconstruction below
# must annualize the same way the oracle it stands in for does.
SECONDS_IN_YEAR = 365 * 24 * 3600

# DefaultReserveInterestRateStrategyV2.getInterestRateData — static struct of
# four uint256: (optimalUsageRatio, baseVariableBorrowRate, slope1, slope2).
_IRM_V31_DATA_TYPES = ["uint256", "uint256", "uint256", "uint256"]

# PoolDataProvider.getReserveConfigurationData — flat outputs; reserveFactor is
# field 4 (bps). Positions 0-4 uint256, 5-9 bool.
_RESERVE_CONFIG_DATA_TYPES = ["uint256"] * 5 + ["bool"] * 5
_RESERVE_FACTOR_IDX = 4


def _calldata(selector: bytes, arg_types: Sequence[str] = (), args: Sequence = ()) -> str:
    return "0x" + (selector + abi_encode(list(arg_types), list(args))).hex()


# ── IRM params ────────────────────────────────────────────────────────

@dataclass
class IRMParams:
    u_kink: float          # OPTIMAL_USAGE_RATIO — RAY → float in [0,1]
    slope1: float          # variableRateSlope1 — RAY → float (APR-cc)
    slope2: float          # variableRateSlope2 — RAY → float (APR-cc)
    base_rate: float       # baseVariableBorrowRate (r0) — RAY → float (APR-cc)
    irm_address: str       # active strategy at the queried block


def irm_address_call(pool_address: str, asset: str) -> QuorumCall:
    """Pool.getReserveData(asset) — decoded for interestRateStrategyAddress."""
    return QuorumCall(
        to=pool_address,
        data=_calldata(_SEL_GET_RESERVE_DATA, ["address"], [Web3.to_checksum_address(asset)]),
    )


def decode_irm_address(response: bytes) -> str:
    reserve = abi_decode(_POOL_RESERVE_DATA_TYPES, response)
    return Web3.to_checksum_address(reserve[_IRM_ADDRESS_IDX])


def irm_v30_calls(irm_address: str) -> list:
    """DefaultReserveInterestRateStrategy (V3.0) — four individual getters."""
    return [
        QuorumCall(to=irm_address, data=_calldata(_SEL_OPTIMAL_USAGE_RATIO)),
        QuorumCall(to=irm_address, data=_calldata(_SEL_VARIABLE_SLOPE1)),
        QuorumCall(to=irm_address, data=_calldata(_SEL_VARIABLE_SLOPE2)),
        QuorumCall(to=irm_address, data=_calldata(_SEL_BASE_VARIABLE_RATE)),
    ]


def decode_irm_v30(responses: Sequence[bytes], irm_address: str) -> IRMParams:
    u_kink_ray, s1_ray, s2_ray, base_ray = (
        abi_decode(["uint256"], r)[0] for r in responses
    )
    return IRMParams(
        u_kink=u_kink_ray / RAY, slope1=s1_ray / RAY, slope2=s2_ray / RAY,
        base_rate=base_ray / RAY, irm_address=irm_address,
    )


def irm_v31_calls(irm_address: str, asset: str) -> list:
    """DefaultReserveInterestRateStrategyV2 (V3.1+) — single struct read."""
    return [QuorumCall(
        to=irm_address,
        data=_calldata(_SEL_GET_INTEREST_RATE_DATA, ["address"],
                       [Web3.to_checksum_address(asset)]),
    )]


def decode_irm_v31(response: bytes, irm_address: str) -> IRMParams:
    u_kink_ray, base_ray, s1_ray, s2_ray = abi_decode(_IRM_V31_DATA_TYPES, response)
    return IRMParams(
        u_kink=u_kink_ray / RAY, slope1=s1_ray / RAY, slope2=s2_ray / RAY,
        base_rate=base_ray / RAY, irm_address=irm_address,
    )


def read_irm_params(run: Executor, pool_address: str, asset: str) -> IRMParams:
    """Read the live (u_kink, slope1, slope2, base_rate) for `asset` through
    `run`. Tries the V3.0 immutable getters first; a strategy that reverts on
    them (or returns undecodable bytes) falls back to the V3.1 reserve lookup.
    `base_rate` (r0) is not used in BORROW pricing — borrow premiums are a
    spread over the on-chain baseRate — but it IS a supply pricing input
    (the supply channel slopes and re-anchor drift consume the live r_b(u),
    which includes r0); the IRM-drift alert covers it for both sides.

    Only CallFailedError / DecodingError trigger the fallback: an integrity
    failure from the quorum executor (mismatch, stale anchor) must propagate,
    never be retried into.
    """
    (reserve_raw,) = run([irm_address_call(pool_address, asset)])
    irm_addr = decode_irm_address(reserve_raw)
    try:
        return decode_irm_v30(run(irm_v30_calls(irm_addr)), irm_addr)
    except (CallFailedError, DecodingError):
        # V3.1 — single struct read keyed on reserve.
        (data_raw,) = run(irm_v31_calls(irm_addr, asset))
        return decode_irm_v31(data_raw, irm_addr)


def fetch_irm_params(
    w3: Web3,
    pool_address: str,
    asset: str,
    block_identifier: Optional[int] = None,
) -> IRMParams:
    """Single-provider convenience over read_irm_params (None → latest)."""
    default_block = block_identifier if block_identifier is not None else "latest"
    return read_irm_params(
        partial(execute_calls, w3, default_block=default_block),
        pool_address, asset,
    )


def irm_params_at(run: Executor, pool_address: str, asset: str, block: int) -> IRMParams:
    """`read_irm_params` pinned to a historical block.

    Wraps the caller's executor so every call it builds carries `block`. The
    quorum executor pins the tick's anchor by default, which is what we want for
    pricing — this is the one read that deliberately looks elsewhere.
    """
    def at_block(calls):
        return run([replace(c, block=block) for c in calls])

    return read_irm_params(at_block, pool_address, asset)


def _same_curve(a: IRMParams, b: IRMParams) -> bool:
    """Curve identity for change detection — the four priced parameters.

    Deliberately NOT the strategy address: Aave has redeployed the strategy
    contract without changing the numbers, and a repointing that leaves every
    parameter identical changes no rate and needs no transition handling.
    """
    return (a.u_kink == b.u_kink and a.slope1 == b.slope1
            and a.slope2 == b.slope2 and a.base_rate == b.base_rate)


def rate_state_at(run: Executor, pool_address: str, data_provider_address: str,
                  asset: str, block: int) -> tuple:
    """Every governance-set parameter that moves a rate, at `block`.

    That is the IRM curve AND the reserve factor. The reserve factor lives in the
    reserve CONFIGURATION, not the strategy contract, so a curve comparison alone
    misses it entirely — and it moves the supply rate (`~ borrow·u·(1-RF)`) while
    leaving the borrow rate untouched. Anything watching only the strategy would
    price straight through an RF change on the side it actually affects.
    """
    irm = irm_params_at(run, pool_address, asset, block)
    cfg = read_pool_config(
        lambda calls: run([replace(c, block=block) for c in calls]),
        pool_address, data_provider_address, asset,
    )
    return irm, cfg.reserve_factor


def _same_rate_state(a: tuple, b: tuple) -> bool:
    return _same_curve(a[0], b[0]) and a[1] == b[1]


def find_rate_change_block(
    run: Executor,
    pool_address: str,
    data_provider_address: str,
    asset: str,
    window_start_block: int,
    anchor_block: int,
) -> Optional[int]:
    """First block in `(window_start_block, anchor_block]` whose rate state — IRM
    curve or reserve factor — differs from the state at `window_start_block`, or
    None if nothing changed.

    Binary search rather than an event scan: it needs no event ABI (Aave has
    moved the rate parameters between contracts and emitters across v3.0/3.1/3.2,
    and the Risk Steward is a third writer), it reads only the getters the lambda
    already speaks, and it costs ~log2(window) probes on the rare tick where a
    change actually landed. Two probes on every other tick, which is the price of
    knowing there was nothing to handle.

    Finds the FIRST change if governance moved the curve more than once inside the
    window. That is the conservative end: it maximises `1-w`, so the level
    correction assumes the least-absorbed case.

    KNOWN BLIND SPOT, accepted. The search compares the window's two ENDPOINTS and
    returns None when they agree, so a curve that moved and moved BACK inside the
    window is invisible — the accrual really did happen under a different curve, and
    we price as if it had not. Closing it needs an event scan, which is precisely
    what this design avoids (Aave has moved the rate parameters between contracts
    and emitters across v3.0/3.1/3.2, and the Risk Steward is a third writer), so
    the cost of the fix is a permanent ABI dependency on a moving target. Accepted
    because the shape is implausible at the timescale that matters: governance
    proposals take days to execute and the window is 12h, so a there-and-back inside
    one window would take a Risk Steward acting twice in half a day. If that ever
    becomes routine, this is the assumption that breaks, and the IRM-change alert
    (`irm_change`, against the acknowledged baseline) is what would show it.
    """
    if anchor_block <= window_start_block:
        return None
    at = partial(rate_state_at, run, pool_address, data_provider_address, asset)
    before, after = at(window_start_block), at(anchor_block)
    if _same_rate_state(before, after):
        return None

    lo, hi = window_start_block, anchor_block      # state(lo) == before, state(hi) != before
    while hi - lo > 1:
        mid = (lo + hi) // 2
        if _same_rate_state(at(mid), before):
            lo = mid
        else:
            hi = mid
    return hi


# ── Pool / reserve config guard ───────────────────────────────────────
# A cheap, quorum-verified snapshot of the Aave pool + reserve settings a
# supply-rate market's safety depends on. Watched each tick against a vetted
# baseline (ACKNOWLEDGED_POOL_CONFIG); any drift raises a Slack alert. The
# on-chain deploy-time guard is CumulativeIndexSupplyAave's constructor require
# (#1003) — a snapshot only; this is its runtime counterpart, catching a later
# change the constructor cannot see.
#
#   pool_revision        POOL_REVISION() — bumps on every Pool implementation
#                        upgrade, so it is the code-change signal.
#   premium_to_protocol  FLASHLOAN_PREMIUM_TO_PROTOCOL (bps of premium). Must be
#                        100% (10000): any LP share is cumulated into the supply
#                        index, letting a flash loan move the settlement oracle.
#                        Immutable in Aave v3.3+, but the pool is upgradeable.
#   premium_total        FLASHLOAN_PREMIUM_TOTAL (bps of loan) — scales any bump.
#   reserve_factor       getReserveConfigurationData(asset).reserveFactor (bps).
#                        Sets the supply/borrow split (supply ~ borrow*U*(1-RF)),
#                        the key economic input to a supply-rate quote.

@dataclass(frozen=True)
class AavePoolConfig:
    pool_revision: int         # POOL_REVISION()
    premium_to_protocol: int   # FLASHLOAN_PREMIUM_TO_PROTOCOL — bps of premium
    premium_total: int         # FLASHLOAN_PREMIUM_TOTAL — bps of loan
    reserve_factor: int        # reserveFactor — bps


def pool_config_calls(pool_address: str, data_provider_address: str, asset: str) -> list:
    """Four eth_calls — three pool getters + the reserve config read — all run
    through the quorum executor so a single lying provider cannot fake
    'nothing changed'. The impl address is deliberately NOT read here: it is an
    EIP-1967 storage slot (not an eth_call), and POOL_REVISION already signals
    every upgrade, so staying on the cross-verified call path is worth more than
    a weakly-verified out-of-quorum storage read."""
    return [
        QuorumCall(to=pool_address, data=_calldata(_SEL_POOL_REVISION)),
        QuorumCall(to=pool_address, data=_calldata(_SEL_FLASHLOAN_PREMIUM_TO_PROTOCOL)),
        QuorumCall(to=pool_address, data=_calldata(_SEL_FLASHLOAN_PREMIUM_TOTAL)),
        QuorumCall(
            to=data_provider_address,
            data=_calldata(_SEL_GET_RESERVE_CONFIG_DATA, ["address"],
                           [Web3.to_checksum_address(asset)]),
        ),
    ]


def decode_pool_config(responses: Sequence[bytes]) -> AavePoolConfig:
    (revision,) = abi_decode(["uint256"], responses[0])
    (to_protocol,) = abi_decode(["uint128"], responses[1])
    (total,) = abi_decode(["uint128"], responses[2])
    cfg = abi_decode(_RESERVE_CONFIG_DATA_TYPES, responses[3])
    return AavePoolConfig(
        pool_revision=revision,
        premium_to_protocol=to_protocol,
        premium_total=total,
        reserve_factor=cfg[_RESERVE_FACTOR_IDX],
    )


def read_pool_config(run: Executor, pool_address: str, data_provider_address: str,
                     asset: str) -> AavePoolConfig:
    """Quorum-verified read of the pool/reserve config snapshot."""
    return decode_pool_config(
        run(pool_config_calls(pool_address, data_provider_address, asset))
    )


def fetch_pool_config(w3: Web3, pool_address: str, data_provider_address: str,
                      asset: str, block_identifier: Optional[int] = None) -> AavePoolConfig:
    """Single-provider convenience over read_pool_config (None → latest)."""
    default_block = block_identifier if block_identifier is not None else "latest"
    return read_pool_config(
        partial(execute_calls, w3, default_block=default_block),
        pool_address, data_provider_address, asset,
    )


# Acknowledged Aave pool/reserve config per (network, asset-lowercased) — the
# deploy-vetted snapshot the runtime watcher alerts against. Bump in a REVIEWED
# change to accept a legitimate Aave update: that review IS the acknowledgment
# gate (see monitoring.slack.notify_aave_pool_change), which is why the baseline
# lives in version-controlled code, not a runtime store. Values are on-chain
# reads verified at review time; premium_to_protocol is immutable at 100% on
# mainnet + Base v3.3+, the others are governance-settable.
#
# NOTE: this is one of TWO acknowledgment gates, deliberately in different
# places. The per-market IRM baseline is env-var config (config.py
# _acknowledged_irm_for — ops-tunable, market-level); this table is
# protocol-level and code-reviewed, keyed (network, asset) so every market on
# the same reserve shares one vetted snapshot. Keep both in mind when arming a
# new market.
ACKNOWLEDGED_POOL_CONFIG = {
    ("mainnet", "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"): {  # USDC
        "pool_revision": 11, "premium_to_protocol": 10000,
        "premium_total": 5, "reserve_factor": 1000,
    },
    ("mainnet", "0xdac17f958d2ee523a2206206994597c13d831ec7"): {  # USDT (read at block 25942609)
        "pool_revision": 11, "premium_to_protocol": 10000,
        "premium_total": 5, "reserve_factor": 1000,
    },
    ("base", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"): {      # USDC
        "pool_revision": 11, "premium_to_protocol": 10000,
        "premium_total": 5, "reserve_factor": 1000,
    },
}


def acknowledged_pool_config(network: str, asset: str) -> Optional[dict]:
    """Vetted baseline for (network, asset), or None when not configured (→ the
    pool-drift alert is disabled for that market, mirroring acknowledged_irm)."""
    return ACKNOWLEDGED_POOL_CONFIG.get((network, asset.lower()))


# ── Utilization snapshots ─────────────────────────────────────────────

@dataclass(frozen=True)
class UIncept:
    """Smoothed utilization plus the raw integers it was computed from.

    `samples` is `((block, total_variable_debt, virtual_underlying_balance), …)`
    — exactly what came back from the chain, untouched. The quorum layer has
    already byte-compared the responses across providers (identical inputs ⇒
    identical mean, so comparing raw bytes is strictly stronger than
    comparing the float), and the run archive persists them for forensics.
    """

    u_incept: float
    samples: tuple[tuple[int, int, int], ...]
    head_block: int
    # `(block, liquidityIndex, variableBorrowIndex, lastUpdateTimestamp)` per
    # sampled block — free, from the same getReserveData responses. Feeds
    # `realized_cc_from_indices`, the base-rate oracle's stand-in when the
    # oracle itself cannot be read. Defaulted so model-only test constructions
    # stay terse.
    index_samples: tuple[tuple[int, int, int, int], ...] = ()


def u_incept_calls(
    pool_address: str,
    data_provider_address: str,
    asset: str,
    anchor_block: int,
    hours: int = 12,
    blocks_per_hour: Optional[int] = None,
) -> tuple:
    """Build the call batch for the utilization window: at each hourly block
    walking back from `anchor_block`, PoolDataProvider.getReserveData (for
    totalVariableDebt) and Pool.getVirtualUnderlyingBalance (for available
    liquidity). Every call carries its explicit historical block ≤ anchor.

    Returns (calls, blocks) — two calls per entry of `blocks`, in order.
    """
    if hours < 1:
        raise ValueError("hours must be >= 1")
    bph = blocks_per_hour if blocks_per_hour is not None else SOURCE_BLOCKS_PER_HOUR
    asset_cs = Web3.to_checksum_address(asset)
    dp_data = _calldata(_SEL_GET_RESERVE_DATA, ["address"], [asset_cs])
    pool_data = _calldata(_SEL_GET_VIRTUAL_BALANCE, ["address"], [asset_cs])

    blocks: list[int] = []
    for h in range(hours):
        block = anchor_block - h * bph
        if block < 0:
            logger.warning(
                "u_incept window extends below genesis at h=%d (anchor=%d, bph=%d) — truncating",
                h, anchor_block, bph,
            )
            break
        blocks.append(int(block))

    calls: list[QuorumCall] = []
    for block in blocks:
        calls.append(QuorumCall(to=data_provider_address, data=dp_data, block=block))
        calls.append(QuorumCall(to=pool_address, data=pool_data, block=block))
    return calls, blocks


def decode_u_incept(responses: Sequence[bytes], blocks: Sequence[int]) -> UIncept:
    """Mean utilization over the sampled blocks:

        util = totalVariableDebt / (availableLiquidity + totalVariableDebt)

    This matches the formula Aave V3.2+ IRM uses internally, and matches
    research/aave/v1/scripts/fetch_utilization.py — the calibration panel
    behind the premium table. The two MUST agree, otherwise the bucket lookup at
    pricing time disagrees with the bucket the calibrated quantiles came from.

    Note: `totalAToken` from PoolDataProvider is `aToken.totalSupply()`,
    which equals total deposits (= available + borrowed). Using it as a
    proxy for available liquidity double-counts borrows and yields ~half
    the true utilization. Don't.
    """
    samples: list = []
    index_samples: list = []
    utils: list[float] = []
    for i, block in enumerate(blocks):
        rd = abi_decode(_DP_RESERVE_DATA_TYPES, responses[2 * i])
        total_var_debt = rd[_TOTAL_VARIABLE_DEBT_IDX]
        (available,) = abi_decode(["uint256"], responses[2 * i + 1])
        # Captured even when the utilization sample is unusable: the indices are
        # a separate measurement off the same response and a zero denominator
        # says nothing about them.
        index_samples.append((
            int(block),
            int(rd[_LIQUIDITY_INDEX_IDX]),
            int(rd[_VARIABLE_BORROW_INDEX_IDX]),
            int(rd[_LAST_UPDATE_TS_IDX]),
        ))
        denom = available + total_var_debt
        if denom <= 0:
            logger.warning("zero denominator at block %d — skipping sample", block)
            continue
        samples.append((int(block), int(total_var_debt), int(available)))
        utils.append(total_var_debt / denom)

    if not utils:
        raise RuntimeError(
            f"no valid utilization samples in {len(blocks)}-block window ending block "
            f"{blocks[0] if blocks else '?'}",
        )
    if len(utils) < len(blocks):
        logger.warning(
            "u_incept averaged from %d/%d samples (some blocks unreadable)",
            len(utils), len(blocks),
        )
    return UIncept(
        u_incept=sum(utils) / len(utils),
        samples=tuple(samples),
        head_block=int(blocks[0]),
        index_samples=tuple(index_samples),
    )


def realized_cc_from_indices(
    index_samples: Sequence[tuple[int, int, int, int]],
    side: str = "borrow",
) -> Optional[float]:
    """Realized continuously-compounded rate over the sampled window, from
    Aave's own cumulative indices. The base-rate oracle's stand-in.

    This is deliberately the SAME formula the oracle contract applies to the
    same index (`IndexBaseRateV1`):

        r = ln(index_new / index_old) · YEAR / elapsed

    so it is not a second, weaker estimate — it reads the source the oracle is
    a view over. That matters because the caller uses it only when the oracle
    is unreadable, and the alternative it replaces (the sampled mean
    utilization) is a quantity an attacker can both shape AND select.

    Robust to Aave's differing accrual styles: `liquidityIndex` accrues
    linearly between reserve updates and `variableBorrowIndex` compounds, but
    the log-ratio over the window is the realized growth rate of whichever
    index the oracle itself reads, so the two agree by construction.

    Elapsed time is `lastUpdateTimestamp`'s own difference, not a block count —
    both fields ride the same response, so the measurement is self-consistent.

    Returns None (caller decides, and the caller's only remaining option is to
    fail the tick) when the window carries no measurable accrual: fewer than
    two samples, no reserve update between the ends, or a non-increasing index.
    """
    if side not in ("borrow", "supply"):
        raise ValueError(f"side must be 'borrow' or 'supply', got {side!r}")
    if len(index_samples) < 2:
        return None
    idx = 2 if side == "borrow" else 1          # (block, liq, var, ts)
    oldest = min(index_samples, key=lambda s: s[0])
    newest = max(index_samples, key=lambda s: s[0])

    dt = newest[3] - oldest[3]
    if dt <= 0:
        logger.warning(
            "index reconstruction: no reserve update between blocks %d and %d "
            "(lastUpdateTimestamp identical) — cannot measure a rate",
            oldest[0], newest[0],
        )
        return None
    i_old, i_new = oldest[idx], newest[idx]
    if i_old <= 0 or i_new <= i_old:
        logger.warning(
            "index reconstruction: %s index did not increase over the window "
            "(%d → %d) — refusing to derive a rate",
            side, i_old, i_new,
        )
        return None
    return math.log(i_new / i_old) * SECONDS_IN_YEAR / dt


def read_index_sample(
    run: Executor,
    data_provider_address: str,
    asset: str,
    block: int,
) -> tuple[int, int, int, int]:
    """One `(block, liquidityIndex, variableBorrowIndex, lastUpdateTimestamp)`
    sample at `block` — the same tuple `decode_u_incept` collects per hour.

    `realized_cc_from_indices` measures a rate from the two ENDS of its window
    and nothing in between, so a window longer than the hourly utilization walk
    costs one extra getReserveData at its far end rather than a longer walk.
    """
    data = _calldata(_SEL_GET_RESERVE_DATA, ["address"], [Web3.to_checksum_address(asset)])
    (response,) = run([QuorumCall(to=data_provider_address, data=data, block=int(block))])
    rd = abi_decode(_DP_RESERVE_DATA_TYPES, response)
    return (
        int(block),
        int(rd[_LIQUIDITY_INDEX_IDX]),
        int(rd[_VARIABLE_BORROW_INDEX_IDX]),
        int(rd[_LAST_UPDATE_TS_IDX]),
    )


def read_u_incept(
    run: Executor,
    pool_address: str,
    data_provider_address: str,
    asset: str,
    anchor_block: int,
    hours: int = 12,
    blocks_per_hour: Optional[int] = None,
) -> UIncept:
    """Mean utilization over the past `hours` hourly snapshots ending at
    `anchor_block`, executed through `run`."""
    calls, blocks = u_incept_calls(
        pool_address, data_provider_address, asset,
        anchor_block=anchor_block, hours=hours, blocks_per_hour=blocks_per_hour,
    )
    return decode_u_incept(run(calls), blocks)


def fetch_u_incept(
    w3: Web3,
    pool_address: str,
    data_provider_address: str,
    asset: str,
    hours: int = 12,
    blocks_per_hour: Optional[int] = None,
    head_block: Optional[int] = None,
) -> UIncept:
    """Single-provider convenience over read_u_incept. `head_block` anchors
    the window at a specific block; None → the provider's live head."""
    head = int(head_block) if head_block is not None else int(w3.eth.block_number)
    return read_u_incept(
        partial(execute_calls, w3),
        pool_address, data_provider_address, asset,
        anchor_block=head, hours=hours, blocks_per_hour=blocks_per_hour,
    )
