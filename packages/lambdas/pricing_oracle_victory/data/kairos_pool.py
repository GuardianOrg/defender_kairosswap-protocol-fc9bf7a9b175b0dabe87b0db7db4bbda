"""Kairos SwapCore per-market pool reader — the C_pool input to the settlement gate.

The gate in `models/settlement_gate.py` charges against the largest notional the LP
pool can back, so it needs Kairos's OWN pool depth, per (side, tenor). Every other
read in this lambda looks at the underlying protocol; this one looks at us.

Two values per Kairos market, both off SwapCore:

    markets(bytes32)  -> … pool.totalCollateral …   the spot depth
                         (and the market's utilization-fee curve, for the discount)
    utilAcc(bytes32)  -> (avgTotalCollateral, lastUpdate)

and `UTIL_AVG_WINDOW()` once, to season the EMA to the read block exactly as
`SwapFormulas.projectUtilAvg` does on-chain (a linear blend toward the spot value
by elapsed/window — reproduced here rather than approximated, so the off-chain
C_pool and the on-chain accumulator cannot drift).

WHY THE FULL `markets` TUPLE. The pool is field 9 of a 22-field public getter, so
the whole struct comes back regardless. Decoding all of it is free and buys three
checks that turn a mistyped config id into a loud failure instead of a wrong
quote: the market must EXIST, its `swapTerm` must be the tenor we think we are
pricing, and its `rateType` must be the side we think we are defending. A bytes32
that names some other market would otherwise read as a perfectly plausible pool.

UNITS. `pool.totalCollateral` is in the market's swapToken decimals. The gate
compares it against a manipulation cost denominated in the UNDERLYING protocol's
token, so the two must be the same asset — USDC on every launch market. Callers
normalize both with the same `token_decimals`; a market whose swapToken is not the
protocol's loan token must not enable the gate.
"""

from __future__ import annotations

from dataclasses import dataclass
from functools import partial
from typing import Callable, Optional, Sequence

from eth_abi import decode as abi_decode
from eth_abi import encode as abi_encode
from web3 import Web3

from data.quorum import QuorumCall, execute_calls

WAD = 10**18

Executor = Callable[[Sequence[QuorumCall]], Sequence[bytes]]

# SwapCore public getters. `markets` is the auto-generated getter for
# mapping(bytes32 => Types.Market) — 22 static fields, the Pool struct inline at
# index 9 (see interfaces/Types.sol).
_SEL_MARKETS = bytes(Web3.keccak(text="markets(bytes32)")[:4])
_SEL_UTIL_ACC = bytes(Web3.keccak(text="utilAcc(bytes32)")[:4])
_SEL_UTIL_WINDOW = bytes(Web3.keccak(text="UTIL_AVG_WINDOW()")[:4])

_MARKET_RETURN_TYPES = [
    "address",                      # 0  baseSwapRateOracle
    "address",                      # 1  referenceRateOracle
    "address",                      # 2  swapToken
    "uint64",                       # 3  leverageMultiplier (WAD)
    "uint32",                       # 4  swapTerm (seconds)
    "uint8",                        # 5  rateType
    "uint32",                       # 6  numBuckets
    "bool",                         # 7  exists
    "bytes32",                      # 8  correspondingMarketId
    "(uint256,uint256,uint256)",    # 9  pool (totalShares, totalCollateral, lockedCollateral)
    "uint256",                      # 10 utilFeeSlopeWad
    "uint256",                      # 11 kinkUtilization
    "uint256",                      # 12 maxKinkFeeWad
    "bool",                         # 13 earlyExitAllowed
    "uint256",                      # 14 earlyExitFee
    "uint256",                      # 15 liquidationIncentive
    "bool",                         # 16 terminated
    "address",                      # 17 marketOwner
    "uint32",                       # 18 bucketInterval
    "address",                      # 19 riskPremiumOracle
    "bool",                         # 20 lpWhitelistEnabled
    "uint88",                       # 21 minCollateral
]
_IDX_LEVERAGE, _IDX_TERM, _IDX_RATE_TYPE, _IDX_EXISTS, _IDX_POOL = 3, 4, 5, 7, 9
_IDX_FEE_SLOPE, _IDX_KINK, _IDX_MAX_KINK_FEE = 10, 11, 12
_IDX_TERMINATED = 16

# Types.RateType: 0 = sell floating / BUY FIXED, 1 = sell fixed / BUY FLOATING.
RATE_TYPE_FIXED = 0
RATE_TYPE_FLOATING = 1
_RATE_TYPE_FOR_SIDE = {"fixed": RATE_TYPE_FIXED, "floating": RATE_TYPE_FLOATING}


@dataclass(frozen=True)
class KairosPool:
    """One Kairos market's pool depth, in whole swap tokens.

    `spot` and `seasoned` are handed to `settlement_gate.pool_collateral_ratchet`
    by the caller rather than combined here — the ratchet direction is a gate
    policy decision and is stated once, in the module that depends on it.
    """

    market_id: str
    spot: float                 # pool.totalCollateral
    seasoned: float             # utilAcc EMA, projected to the read block
    locked: float               # pool.lockedCollateral (diagnostics)
    leverage_multiplier: float  # WAD → plain multiple (1.0 = no leverage)
    swap_term_days: float
    rate_type: int
    terminated: bool
    # The market's utilization-fee curve (WADs divided out), for the fee discount:
    # `utilFeeSlopeWad`, `kinkUtilization`, `maxKinkFeeWad`.
    util_fee_slope: float = 0.0
    kink_utilization: float = 0.0
    max_kink_fee: float = 0.0


@dataclass(frozen=True)
class PoolGroup:
    """One side's manipulation group: what this row quotes, plus what it doesn't.

    `quoted` are the markets this config row prices (keyed by tenor so charges can
    be mapped back onto its quotes). `group` is every OTHER Kairos market the same
    manipulation pays off in — the Aave supply markets when pricing Aave borrow,
    since one push on utilization moves both rates at once.

    Both feed the duration-weighted budget; only `quoted` receives a charge here.
    The other rows quote themselves and compute the same budget independently.
    """

    quoted: dict                      # {tenor_days: KairosPool}
    group: tuple = ()                 # (KairosPool, …)


def _calldata(selector: bytes, arg_types: Sequence[str] = (), args: Sequence = ()) -> str:
    payload = abi_encode(list(arg_types), list(args)) if arg_types else b""
    return "0x" + (selector + payload).hex()


def _id_arg(market_id: str) -> bytes:
    raw = bytes.fromhex(market_id[2:] if market_id.startswith("0x") else market_id)
    if len(raw) != 32:
        raise ValueError(f"kairos market id must be 32 bytes, got {len(raw)}: {market_id!r}")
    return raw


def pool_state_calls(swap_core: str, market_ids: Sequence[str]) -> list[QuorumCall]:
    """`UTIL_AVG_WINDOW()` once, then (markets, utilAcc) per id — in that order.

    One batch so every pool in the tick is read at the same pinned anchor as the
    protocol state it will be compared against.
    """
    core = Web3.to_checksum_address(swap_core)
    calls = [QuorumCall(to=core, data=_calldata(_SEL_UTIL_WINDOW))]
    for mid in market_ids:
        arg = _id_arg(mid)
        calls.append(QuorumCall(to=core, data=_calldata(_SEL_MARKETS, ["bytes32"], [arg])))
        calls.append(QuorumCall(to=core, data=_calldata(_SEL_UTIL_ACC, ["bytes32"], [arg])))
    return calls


def project_util_avg(avg: float, last: int, spot: float, window: int, now_ts: int) -> float:
    """`SwapFormulas.projectUtilAvg`, in floats. Cold start (last == 0) and a fully
    elapsed window both season to spot; otherwise blend toward spot by elapsed/window."""
    if last == 0 or window <= 0:
        return spot
    elapsed = now_ts - last
    if elapsed >= window:
        return spot
    if elapsed <= 0:
        return avg
    return avg + (spot - avg) * (elapsed / window)


def decode_pool_states(
    responses: Sequence[bytes],
    market_ids: Sequence[str],
    now_ts: int,
    token_decimals: int,
) -> dict[str, KairosPool]:
    """Parse `pool_state_calls` responses into {market_id: KairosPool}.

    Raises on a market that does not exist — a bytes32 typo must never be read as
    an empty (and therefore maximally protective, zero-surcharge) pool.
    """
    (window,) = abi_decode(["uint256"], responses[0])
    scale = float(10**token_decimals)
    out: dict[str, KairosPool] = {}
    for i, mid in enumerate(market_ids):
        fields = abi_decode(_MARKET_RETURN_TYPES, responses[1 + 2 * i])
        if not fields[_IDX_EXISTS]:
            raise ValueError(
                f"kairos market {mid} does not exist on SwapCore — refusing to size "
                "the settlement gate off a market that isn't there"
            )
        _shares, total_collateral, locked = fields[_IDX_POOL]
        avg, last = abi_decode(["uint256", "uint64"], responses[2 + 2 * i])
        spot = total_collateral / scale
        out[mid] = KairosPool(
            market_id=mid,
            spot=spot,
            seasoned=project_util_avg(avg / scale, int(last), spot, int(window), now_ts),
            locked=locked / scale,
            leverage_multiplier=fields[_IDX_LEVERAGE] / WAD,
            swap_term_days=fields[_IDX_TERM] / 86400.0,
            rate_type=int(fields[_IDX_RATE_TYPE]),
            terminated=bool(fields[_IDX_TERMINATED]),
            util_fee_slope=fields[_IDX_FEE_SLOPE] / WAD,
            kink_utilization=fields[_IDX_KINK] / WAD,
            max_kink_fee=fields[_IDX_MAX_KINK_FEE] / WAD,
        )
    return out


def check_market(pool: KairosPool, *, side: str, tenor_days: int, tolerance_days: float = 0.5) -> None:
    """Assert the configured id really is this (side, tenor). Called after decode so
    a copy-paste between the fixed and floating column, or between tenors, fails the
    tick instead of sizing one side's charge off the other side's depth."""
    want = _RATE_TYPE_FOR_SIDE.get(side)
    if want is None:
        raise ValueError(f"kairos side must be 'fixed' or 'floating', got {side!r}")
    if pool.rate_type != want:
        raise ValueError(
            f"kairos market {pool.market_id} has rateType={pool.rate_type}, expected "
            f"{want} for side {side!r} — the configured id is the other side of the pair"
        )
    if abs(pool.swap_term_days - tenor_days) > tolerance_days:
        raise ValueError(
            f"kairos market {pool.market_id} has swapTerm={pool.swap_term_days:.3f}d, "
            f"expected {tenor_days}d — the configured id is a different tenor"
        )


def read_pool_states(
    run: Executor,
    swap_core: str,
    market_ids: Sequence[str],
    now_ts: int,
    token_decimals: int,
) -> dict[str, KairosPool]:
    """Pool depths through an executor `run` — the quorum executor (cross-checked at
    the pinned anchor) or a single-provider one."""
    ids = list(market_ids)
    if not ids:
        return {}
    responses = run(pool_state_calls(swap_core, ids))
    return decode_pool_states(responses, ids, now_ts, token_decimals)


def fetch_pool_states(
    w3: Web3,
    swap_core: str,
    market_ids: Sequence[str],
    now_ts: Optional[int] = None,
    token_decimals: int = 6,
) -> dict[str, KairosPool]:
    """Single-provider convenience over `read_pool_states` (latest block), for
    RPC_QUORUM_MODE=off and ad-hoc scripts."""
    if now_ts is None:
        now_ts = int(w3.eth.get_block("latest")["timestamp"])
    return read_pool_states(partial(execute_calls, w3), swap_core, market_ids,
                            now_ts, token_decimals)
