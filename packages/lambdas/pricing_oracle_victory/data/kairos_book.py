"""Kairos SwapCore open-swap book reader — the state input to the inventory lean.

The lean in `models/inventory_lean.py` prices how one-sided a tenor's open book is,
so it needs what each of the pair's two pools currently carries: every unsettled
swap's notional and its remaining term. Like `data/kairos_pool.py` this reads
Kairos itself, not the underlying protocol.

Three round trips per tick, all through the same executor (and so the same pinned
anchor block) as the pool depths they are weighed against:

    getExpiryQueueState(bytes32)        -> (length, pointer)
    getExpiryQueueEntry(bytes32, i)     -> swapId            for i in [pointer, length)
    swapPositions(bytes32)              -> the 14-field position tuple

The expiry queue holds every swap a market ever opened, in entry order; the
pointer is the first index that may still be unsettled (everything before it is
settled, `Utils.tryAdvanceExpiryPointer`). Entries at or past the pointer are
read and filtered on `settled == false`: an early exit settles a swap in place
without moving the pointer, so the flag, not the index, says what is open.

Maturity is `entryTimestamp + swapTerm`, the market's term from the pool read.
A swap past maturity but not yet settled carries no remaining term and so no
weight; it still holds collateral, which the pool read already counts.

STATELESS. Nothing is cached between ticks: the book is re-read in full at every
anchor, so a tick can never price off a stale copy of a book it did not see.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Sequence

from eth_abi import decode as abi_decode
from web3 import Web3

from data.kairos_pool import Executor, _calldata, _id_arg
from data.quorum import QuorumCall

SECONDS_IN_YEAR = 31_536_000   # SwapFormulas.SECONDS_IN_YEAR, 365 days

_SEL_QUEUE_STATE = bytes(Web3.keccak(text="getExpiryQueueState(bytes32)")[:4])
_SEL_QUEUE_ENTRY = bytes(Web3.keccak(text="getExpiryQueueEntry(bytes32,uint256)")[:4])
_SEL_SWAP_POSITION = bytes(Web3.keccak(text="swapPositions(bytes32)")[:4])

# Types.SwapPosition, as the auto-generated public getter returns it.
_SWAP_POSITION_TYPES = [
    "bytes32",   # 0  marketId
    "address",   # 1  userAddress
    "bool",      # 2  settled
    "bool",      # 3  isEarlyExit
    "uint256",   # 4  collateralBalance
    "uint256",   # 5  notionalAmount
    "int256",    # 6  baseRate
    "int256",    # 7  swapRate
    "uint256",   # 8  entryTimestamp
    "uint256",   # 9  entryFloatingIndex
    "uint256",   # 10 poolCollateralBacking
    "uint256",   # 11 utilFee
    "uint256",   # 12 riskPremium
    "uint256",   # 13 liquidationBounty
]
_IDX_MARKET, _IDX_SETTLED, _IDX_NOTIONAL, _IDX_ENTRY = 0, 2, 5, 8


@dataclass(frozen=True)
class OpenSwap:
    """One unsettled swap: notional in whole swap tokens, timestamps in seconds."""

    swap_id: str
    notional: float
    entry_ts: int
    maturity_ts: int


@dataclass(frozen=True)
class KairosBook:
    """One Kairos market's open book at the read block.

    `notional_years` is Σ notional × remaining term in years over the open swaps:
    the pool's exposure to a one-unit move in the rate, in notional·years, which
    is the unit the lean's state is measured in. `open_notional` and `open_count`
    are diagnostics for the archive.
    """

    market_id: str
    queue_length: int
    pointer: int
    open_count: int
    open_notional: float
    notional_years: float
    swaps: tuple = ()               # (OpenSwap, …), entry order


def queue_state_calls(swap_core: str, market_ids: Sequence[str]) -> list[QuorumCall]:
    core = Web3.to_checksum_address(swap_core)
    return [QuorumCall(to=core, data=_calldata(_SEL_QUEUE_STATE, ["bytes32"], [_id_arg(m)]))
            for m in market_ids]


def decode_queue_states(responses: Sequence[bytes]) -> list[tuple[int, int]]:
    """[(length, pointer)] in call order. A pointer past the length is a
    contract invariant violation and raises rather than reading as empty."""
    out = []
    for r in responses:
        length, pointer = abi_decode(["uint256", "uint256"], r)
        if pointer > length:
            raise ValueError(f"expiry queue pointer {pointer} past its length {length}")
        out.append((int(length), int(pointer)))
    return out


def queue_entry_calls(swap_core: str, market_id: str, pointer: int, length: int) -> list[QuorumCall]:
    core = Web3.to_checksum_address(swap_core)
    arg = _id_arg(market_id)
    return [QuorumCall(to=core, data=_calldata(_SEL_QUEUE_ENTRY, ["bytes32", "uint256"], [arg, i]))
            for i in range(pointer, length)]


def decode_queue_entries(responses: Sequence[bytes]) -> list[str]:
    return ["0x" + abi_decode(["bytes32"], r)[0].hex() for r in responses]


def position_calls(swap_core: str, swap_ids: Sequence[str]) -> list[QuorumCall]:
    core = Web3.to_checksum_address(swap_core)
    return [QuorumCall(to=core, data=_calldata(_SEL_SWAP_POSITION, ["bytes32"], [_id_arg(s)]))
            for s in swap_ids]


def decode_positions(responses: Sequence[bytes]) -> list[tuple]:
    return [abi_decode(_SWAP_POSITION_TYPES, r) for r in responses]


def book_from_positions(
    market_id: str,
    swap_ids: Sequence[str],
    positions: Sequence[tuple],
    *,
    queue_length: int,
    pointer: int,
    term_s: int,
    now_ts: int,
    token_decimals: int,
) -> KairosBook:
    """Fold the decoded positions of one market's queue tail into its book.

    Raises when a position names another market: the queue is per market, so a
    mismatch means the ids were paired wrongly, and a wrong pairing would weigh one
    tenor's swaps on another tenor's quote.
    """
    scale = float(10**token_decimals)
    want = _id_arg(market_id)
    swaps = []
    for sid, p in zip(swap_ids, positions):
        if bytes(p[_IDX_MARKET]) != want:
            raise ValueError(
                f"swap {sid} belongs to market 0x{bytes(p[_IDX_MARKET]).hex()}, not "
                f"{market_id} — the expiry queue and the position disagree"
            )
        if p[_IDX_SETTLED]:
            continue
        entry = int(p[_IDX_ENTRY])
        swaps.append(OpenSwap(swap_id=sid, notional=p[_IDX_NOTIONAL] / scale,
                              entry_ts=entry, maturity_ts=entry + int(term_s)))
    notional_years = sum(
        s.notional * max(0, s.maturity_ts - now_ts) / SECONDS_IN_YEAR for s in swaps
    )
    return KairosBook(
        market_id=market_id,
        queue_length=queue_length,
        pointer=pointer,
        open_count=len(swaps),
        open_notional=sum(s.notional for s in swaps),
        notional_years=notional_years,
        swaps=tuple(swaps),
    )


def read_books(
    run: Executor,
    swap_core: str,
    term_s_by_id: dict,
    now_ts: int,
    token_decimals: int,
) -> dict[str, KairosBook]:
    """{market_id: KairosBook} for every id in `term_s_by_id` ({id: swapTerm in
    seconds}), through the executor `run`: three batches, each one round trip
    whatever the number of markets, so every book is read at one anchor.
    """
    ids = list(term_s_by_id)
    if not ids:
        return {}
    states = decode_queue_states(run(queue_state_calls(swap_core, ids)))

    entry_calls: list[QuorumCall] = []
    spans: list[tuple[int, int]] = []          # per market: slice of entry_calls
    for mid, (length, pointer) in zip(ids, states):
        calls = queue_entry_calls(swap_core, mid, pointer, length)
        spans.append((len(entry_calls), len(entry_calls) + len(calls)))
        entry_calls.extend(calls)
    entries = decode_queue_entries(run(entry_calls)) if entry_calls else []
    swap_ids_by_market = {mid: entries[a:b] for mid, (a, b) in zip(ids, spans)}

    all_ids = [s for mid in ids for s in swap_ids_by_market[mid]]
    positions = decode_positions(run(position_calls(swap_core, all_ids))) if all_ids else []

    out: dict[str, KairosBook] = {}
    cursor = 0
    for mid, (length, pointer) in zip(ids, states):
        sids = swap_ids_by_market[mid]
        out[mid] = book_from_positions(
            mid, sids, positions[cursor:cursor + len(sids)],
            queue_length=length, pointer=pointer, term_s=int(term_s_by_id[mid]),
            now_ts=now_ts, token_decimals=token_decimals,
        )
        cursor += len(sids)
    return out
