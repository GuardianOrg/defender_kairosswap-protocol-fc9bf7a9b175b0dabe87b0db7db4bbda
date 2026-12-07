"""Quorum-drivable Morpho Blue reads for the risk-premium Lambda.

The mirror of `data/aave_live.py`'s split, for Morpho: pure calldata builders +
byte parsers, and `read_*` flows written against an executor `run(calls) ->
responses` so the adapter can hand them the quorum executor (every batch
cross-checked across independent providers at one pinned anchor block). A Morpho
premium feeds an on-chain post exactly like an Aave one, so its pricing inputs —
utilization, the rateAtTarget anchor, the per-tenor baseRate — must be readable
through the quorum too, not a single liveness-probed provider.

This is a NEW module rather than a rewrite of `data/morpho_live.py`: the pure
math (`_target_cc_from_rate`, `assert_canonical_irm`, `_market_id_bytes`) is
reused by import, and `morpho_live.fetch_live` stays as the single-provider
convenience the off-mode adapter path and ad-hoc scripts use.

  market_params_call / decode_irm_address    → the market's bound IRM
  market_call / decode_market_util           → one utilization sample
  u_incept_calls / decode_u_incept           → the 24h averaged utilization
  rate_at_target_call / decode_target_cc     → rateAtTarget anchor, per-year CC

  read_irm / read_u_incept / read_target_cc — the flows over an executor.
"""

from __future__ import annotations

import logging
import math
from dataclasses import dataclass
from functools import partial
from typing import Callable, Optional, Sequence

from eth_abi import decode as abi_decode
from eth_abi import encode as abi_encode
from web3 import Web3

from data.morpho_live import (
    _market_id_bytes,
    _target_cc_from_rate,
    assert_canonical_irm,
)
from data.quorum import QuorumCall, execute_calls

logger = logging.getLogger(__name__)

# Executor signature shared with the adapter (see data/aave_live.py): run a
# batch of QuorumCalls and return the raw response bytes in call order.
Executor = Callable[[Sequence[QuorumCall]], Sequence[bytes]]


# ── selectors + return layouts ────────────────────────────────────────
def _selector(signature: str) -> bytes:
    return bytes(Web3.keccak(text=signature)[:4])


_SEL_ID_TO_MARKET_PARAMS = _selector("idToMarketParams(bytes32)")
_SEL_MARKET = _selector("market(bytes32)")
_SEL_RATE_AT_TARGET = _selector("rateAtTarget(bytes32)")

# MarketParams struct: (loanToken, collateralToken, oracle, irm, lltv) — static,
# so it decodes as a flat field list; irm is field 3.
_MARKET_PARAMS_TYPES = ["address", "address", "address", "address", "uint256"]
_IRM_IDX = 3

# MarketState struct: six uint128 (totalSupplyAssets, totalSupplyShares,
# totalBorrowAssets, totalBorrowShares, lastUpdate, fee).
_MARKET_TYPES = ["uint128"] * 6
_TSA_IDX, _TBA_IDX, _LAST_UPDATE_IDX, _FEE_IDX = 0, 2, 4, 5


def _calldata(selector: bytes, arg_types: Sequence[str] = (), args: Sequence = ()) -> str:
    return "0x" + (selector + abi_encode(list(arg_types), list(args))).hex()


def _id_arg(market_id: str) -> list:
    return [_market_id_bytes(market_id)]


# ── bound IRM (immutable on Morpho Blue) ──────────────────────────────
def market_params_call(morpho_addr: str, market_id: str) -> QuorumCall:
    """Morpho.idToMarketParams(id) — decoded for the bound IRM address."""
    return QuorumCall(
        to=morpho_addr,
        data=_calldata(_SEL_ID_TO_MARKET_PARAMS, ["bytes32"], _id_arg(market_id)),
    )


def decode_irm_address(response: bytes, market_id: str) -> str:
    params = abi_decode(_MARKET_PARAMS_TYPES, response)
    irm_addr = params[_IRM_IDX]
    if int(irm_addr, 16) == 0:
        raise ValueError(f"market {market_id} has no IRM at head — verify the market id")
    return Web3.to_checksum_address(irm_addr)


def read_irm(run: Executor, morpho_addr: str, market_id: str, expected_irm: str = "") -> str:
    """Resolve the market's bound IRM through `run` and fail closed unless it is
    the chain's canonical AdaptiveCurveIrm (the premium table assumes U*=0.90/C=4)."""
    (resp,) = run([market_params_call(morpho_addr, market_id)])
    irm_addr = decode_irm_address(resp, market_id)
    assert_canonical_irm(irm_addr, expected_irm, market_id)
    return irm_addr


# ── rateAtTarget anchor ───────────────────────────────────────────────
def rate_at_target_call(irm_addr: str, market_id: str) -> QuorumCall:
    """AdaptiveCurveIrm.rateAtTarget(id) — the STORED per-second WAD rate, as
    of the market's last accrual. MorphoBaseRateV1 projects it to the block
    before use; so does the adapter (`MorphoAdapter._project_anchor`, off the
    `market()` totals read at the same anchor)."""
    return QuorumCall(
        to=irm_addr,
        data=_calldata(_SEL_RATE_AT_TARGET, ["bytes32"], _id_arg(market_id)),
    )


def decode_target_cc(response: bytes) -> float:
    rate = abi_decode(["int256"], response)[0]
    if rate == 0:
        raise RuntimeError("rateAtTarget == 0 — IRM untouched for this market (cold start)")
    return _target_cc_from_rate(rate)


def read_target_cc(run: Executor, irm_addr: str, market_id: str) -> float:
    """tgt_cc = rateAtTarget · YEAR / 1e18 (per-year CC, exact — M-05), read
    through `run`: the STORED anchor, which the caller projects to the block.
    Same on-chain call as the pre-M-05 apyAtTarget read; only the decode
    differs, since the premium engine now works in CC space."""
    (resp,) = run([rate_at_target_call(irm_addr, market_id)])
    return decode_target_cc(resp)


# ── utilization window ────────────────────────────────────────────────
def market_call(morpho_addr: str, market_id: str, block: Optional[int] = None) -> QuorumCall:
    """Morpho.market(id) at `block` (None → the pinned anchor) for one
    (totalSupplyAssets, totalBorrowAssets, lastUpdate) utilization sample."""
    return QuorumCall(
        to=morpho_addr,
        data=_calldata(_SEL_MARKET, ["bytes32"], _id_arg(market_id)),
        block=block,
    )


def u_incept_calls(morpho_addr: str, market_id: str, anchor_block: int,
                   hours: int = 24, blocks_per_hour: int = 300) -> tuple:
    """Build the hourly Morpho.market(id) batch walking back from `anchor_block`.
    Returns (calls, blocks) — one call per entry of `blocks`, in order."""
    if hours < 1:
        raise ValueError("hours must be >= 1")
    blocks: list[int] = []
    for h in range(hours):
        block = anchor_block - h * blocks_per_hour
        if block < 0:
            logger.warning("u_incept window below genesis at h=%d — truncating", h)
            break
        blocks.append(int(block))
    calls = [market_call(morpho_addr, market_id, block=b) for b in blocks]
    return calls, blocks


def decode_u_incept(responses: Sequence[bytes], blocks: Sequence[int]) -> float:
    """Mean utilization (totalBorrowAssets / totalSupplyAssets) over the sampled
    blocks, skipping pre-creation / empty snapshots (matches morpho_live)."""
    samples: list[float] = []
    for i, block in enumerate(blocks):
        m = abi_decode(_MARKET_TYPES, responses[i])
        tsa, tba, last_update = m[_TSA_IDX], m[_TBA_IDX], m[_LAST_UPDATE_IDX]
        if last_update == 0 or tsa == 0:        # pre-creation / empty market
            continue
        samples.append(tba / tsa)
    if not samples:
        raise RuntimeError(
            f"no valid utilization samples in {len(blocks)}h window "
            f"(anchor {blocks[0] if blocks else '?'})"
        )
    if len(samples) < len(blocks):
        logger.warning("u_incept averaged from %d/%d samples", len(samples), len(blocks))
    return sum(samples) / len(samples)


# ── 24h TWAR from the borrow index (benchmark per-market state) ───────
#
# Morpho stores no borrow index; (totalBorrowAssets + VIRTUAL_ASSETS) /
# (totalBorrowShares + VIRTUAL_SHARES) IS the index, and the stored totals are
# an EXACT observation of it at `lastUpdate` (accrual writes assets and leaves
# borrow shares untouched, and bad debt removes both at the pool ratio, so the
# ratio never jumps). Two stored snapshots therefore give the exact integral of
# the borrow rate between the two accrual times — no Taylor projection, no
# borrowRateView, nothing lazy to correct:
#
#     twar_cc = ln(I_now / I_past) · YEAR / (lastUpdate_now − lastUpdate_past)
#
# The window ends at the market's last touch rather than at the anchor itself;
# `max_staleness_sec` fails the read closed when that touch is too old to call
# the result a CURRENT 24h state, and `min_window_frac` refuses a window that
# collapsed because the market slept. This is the same construction the
# per-market baseRate oracle publishes (spotCc = ln(idx ratio)/window) — read
# straight from the source of truth for markets that have no deployed ring.
_VIRTUAL_ASSETS = 1
_VIRTUAL_SHARES = 10**6
_TBS_IDX = 3
_SECONDS_PER_YEAR = 365 * 86400


def decode_index_obs(response: bytes) -> tuple:
    """One stored borrow-index observation: (index, lastUpdate).

    Raises on a pre-creation or borrower-less market — an index with no borrow
    shares behind it is not evidence of a rate."""
    m = abi_decode(_MARKET_TYPES, response)
    tba, tbs, last_update = m[_TBA_IDX], m[_TBS_IDX], m[_LAST_UPDATE_IDX]
    if last_update == 0 or tbs == 0:
        raise RuntimeError("morpho market is pre-creation or has no borrow shares — no borrow index")
    return (tba + _VIRTUAL_ASSETS) / (tbs + _VIRTUAL_SHARES), int(last_update)


def twar_calls(morpho_addr: str, market_id: str, anchor_block: int,
               window_hours: int = 24, blocks_per_hour: int = 300) -> list:
    """The two market(id) snapshots bracketing the TWAR window: [anchor, past]."""
    past = anchor_block - window_hours * blocks_per_hour
    if past < 0:
        raise ValueError("TWAR window reaches below genesis")
    return [market_call(morpho_addr, market_id),
            market_call(morpho_addr, market_id, block=int(past))]


def decode_twar_cc(responses: Sequence[bytes], anchor_ts: int, *,
                   window_hours: int = 24,
                   max_staleness_sec: int = 6 * 3600,
                   min_window_frac: float = 0.5) -> tuple:
    """Realized per-year CC borrow rate over the trailing window, exact.

    Returns (twar_cc, window_sec) — the window that ACTUALLY elapsed between the
    two accrual observations, which the err inversion must integrate over (the
    honest range is ~12–30h, not exactly 24h).

    Fails closed — never a fallback value — when the observations cannot honestly
    describe a current `window_hours` state: last accrual too old, the two accrual
    times too close together for the ratio to be a window average, or the past
    observation so stale that the ratio averages a much LONGER period than asked
    for (a market idle for days before the past snapshot would otherwise pass the
    other guards and smuggle a multi-day mean in as a 24h TWAR)."""
    (i_now, lu_now) = decode_index_obs(responses[0])
    (i_past, lu_past) = decode_index_obs(responses[1])
    if anchor_ts - lu_now > max_staleness_sec:
        raise RuntimeError(
            f"morpho borrow index is stale ({anchor_ts - lu_now}s since last accrual "
            f"> {max_staleness_sec}s) — refusing to call it a current TWAR"
        )
    dt = lu_now - lu_past
    if dt < min_window_frac * window_hours * 3600:
        raise RuntimeError(
            f"TWAR window collapsed to {dt}s (< {min_window_frac:.0%} of "
            f"{window_hours}h) — the market slept through the window"
        )
    if dt > window_hours * 3600 + max_staleness_sec:
        raise RuntimeError(
            f"TWAR window stretched to {dt}s (> {window_hours}h + "
            f"{max_staleness_sec}s) — the past observation is too old for the "
            f"ratio to describe a {window_hours}h state"
        )
    if i_now < i_past:
        raise RuntimeError("borrow index decreased — impossible by construction, refusing")
    return math.log(i_now / i_past) * _SECONDS_PER_YEAR / dt, dt


def read_twar_cc(run: Executor, morpho_addr: str, market_id: str,
                 anchor_block: int, anchor_ts: int, *,
                 window_hours: int = 24, blocks_per_hour: int = 300,
                 max_staleness_sec: int = 6 * 3600,
                 min_window_frac: float = 0.5) -> tuple:
    """Trailing-window realized CC borrow rate through the quorum executor.
    Returns (twar_cc, window_sec) — see `decode_twar_cc`."""
    responses = run(twar_calls(morpho_addr, market_id, anchor_block,
                               window_hours=window_hours,
                               blocks_per_hour=blocks_per_hour))
    return decode_twar_cc(responses, anchor_ts, window_hours=window_hours,
                          max_staleness_sec=max_staleness_sec,
                          min_window_frac=min_window_frac)


@dataclass(frozen=True)
class MarketTotals:
    """Spot pool size at the anchor, in whole loan tokens, + the market fee.

    `decode_u_incept` reduces the same struct to a utilization ratio, which throws
    away the SIZE — and size is exactly what a manipulation cost is denominated in.
    Morpho Blue holds no idle reserve, so available liquidity is supply − borrow.
    """

    total_supply: float
    total_borrow: float
    available_liquidity: float
    fee: float                      # WAD → fraction of interest taken from suppliers
    # The market's last accrual (Market.lastUpdate, unix s). MorphoBaseRateV1
    # projects the stored rateAtTarget over `block − lastUpdate` before it
    # blends and clamps; the lambda needs the same interval to reproduce the
    # anchor the contract priced with. 0 = not read (model-only constructions).
    last_update: int = 0


def decode_market_totals(response: bytes, token_decimals: int) -> MarketTotals:
    m = abi_decode(_MARKET_TYPES, response)
    if m[_LAST_UPDATE_IDX] == 0 or m[_TSA_IDX] == 0:
        raise RuntimeError("morpho market is empty or pre-creation — refusing to size off it")
    scale = float(10**token_decimals)
    supply, borrow = m[_TSA_IDX] / scale, m[_TBA_IDX] / scale
    return MarketTotals(
        total_supply=supply,
        total_borrow=borrow,
        available_liquidity=max(0.0, supply - borrow),
        fee=m[_FEE_IDX] / 1e18,
        last_update=int(m[_LAST_UPDATE_IDX]),
    )


def read_market_totals(run: Executor, morpho_addr: str, market_id: str,
                       token_decimals: int) -> MarketTotals:
    """Spot totals at the pinned anchor (block=None → the executor's anchor)."""
    (resp,) = run([market_call(morpho_addr, market_id)])
    return decode_market_totals(resp, token_decimals)


def read_u_incept(run: Executor, morpho_addr: str, market_id: str, anchor_block: int,
                  hours: int = 24, blocks_per_hour: int = 300) -> float:
    """Mean utilization over the past `hours` hourly snapshots ending at
    `anchor_block`, executed through `run`."""
    calls, blocks = u_incept_calls(
        morpho_addr, market_id, anchor_block=anchor_block,
        hours=hours, blocks_per_hour=blocks_per_hour,
    )
    return decode_u_incept(run(calls), blocks)


# ── single-provider conveniences (off mode / scripts) ─────────────────
def fetch_irm(w3: Web3, morpho_addr: str, market_id: str, expected_irm: str = "") -> str:
    return read_irm(partial(execute_calls, w3), morpho_addr, market_id, expected_irm)


def fetch_target_cc(w3: Web3, irm_addr: str, market_id: str) -> float:
    return read_target_cc(partial(execute_calls, w3), irm_addr, market_id)


def fetch_u_incept(w3: Web3, morpho_addr: str, market_id: str, anchor_block: int,
                   hours: int = 24, blocks_per_hour: int = 300) -> float:
    return read_u_incept(
        partial(execute_calls, w3), morpho_addr, market_id,
        anchor_block=anchor_block, hours=hours, blocks_per_hour=blocks_per_hour,
    )
