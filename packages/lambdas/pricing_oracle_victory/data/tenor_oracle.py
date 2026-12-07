"""Generic per-tenor baseRate reader for ITenorRateOracle contracts.

Protocol-agnostic (nothing Morpho/Aave about a `getRates` batch read) — promoted
out of `data/morpho_live.py` once the Aave adapter became a second consumer
(exact-CC premium composition needs the per-tenor baseRate the swap contract
will add the posted premium to).

The read targets whatever address the market's SwapCore row stores as
`baseSwapRateOracle` — for Aave that is the `UpgradableTenorRateOracle` wrapper
(so a governance retarget keeps the lambda consistent automatically), for
Morpho the PR#830 `MorphoBaseRateV1` (behind its wrapper once deployed).

Split like `data/aave_live.py` so the quorum primitive can own the I/O:

  base_rates_call / decode_base_rates — pure calldata builder + byte parser.
  read_base_rates(run, …)            — the flow, written against an executor
    `run(calls) -> responses`, so the adapter can pass the quorum executor
    (cross-checked across providers at one pinned block) or a plain
    single-provider one. A baseRate feeds an on-chain post, so the read must
    be able to go through the quorum like every other pricing input.
  fetch_base_rates(w3, …)            — single-provider convenience (off mode).

QUOTE SHAPE. A rate alone does not say what basis it is in, so every read also
carries `isCompoundedTenorQuote()`. `Utils.probeOraclesForMarketCreation` fixes the
rule at market creation: an oracle attests `true` in exactly one slot — the
`Cumulative` BUY_FIXED one, where it serves the bumped
`(e^(r·T/YEAR) − 1)·YEAR/T` quote — and `false` (or nothing at all) everywhere
else, where the un-bumped rate is the only correct shape. That one boolean is
what tells the pricing model whether the number it just read is a compounded
quote to be inverted or a CC rate to be used directly; composing against the
wrong one is wrong at every tenor at once and looks like nothing.

Both calls go in ONE batch on purpose. An oracle that does not implement the
attestation reverts, the batch fails, and the caller degrades to the standalone
approximation — which is the safe outcome, because "shape unknown" must never
resolve to a guess.
"""

from __future__ import annotations

from dataclasses import dataclass
from functools import partial
from typing import Callable, Sequence

from eth_abi import decode as abi_decode
from eth_abi import encode as abi_encode
from web3 import Web3

from data.quorum import QuorumCall, execute_calls

WAD = 10**18

# Executor signature shared with the adapter (see data/aave_live.py): run a
# batch of QuorumCalls and return the raw response bytes in call order.
Executor = Callable[[Sequence[QuorumCall]], Sequence[bytes]]

# ITenorRateOracle.getRates(uint256[] tenorSeconds) -> (int256[] rates, bool isValid)
_SEL_GET_RATES = bytes(Web3.keccak(text="getRates(uint256[])")[:4])
_GET_RATES_RETURN_TYPES = ["int256[]", "bool"]

# ICompoundedTenorQuote.isCompoundedTenorQuote() -> bool
_SEL_IS_COMPOUNDED = bytes(Web3.keccak(text="isCompoundedTenorQuote()")[:4])


@dataclass(frozen=True)
class BaseQuote:
    """One base-rate oracle's per-tenor quote, together with its basis.

    `compounded=True`  — bumped: `rate(T) = (e^(cc·T/YEAR) − 1)·YEAR/T`, so the CC
                         rate behind it is `log1p(rate·t)/t`.
    `compounded=False` — raw: the number IS the CC rate, charged linearly.
    """

    by_tenor: dict
    compounded: bool


def base_rates_call(oracle_addr: str, tenors_days) -> QuorumCall:
    """One raw eth_call for getRates([tenorSeconds…]). `block=None` lets the
    quorum executor pin it to the tick's anchor block."""
    secs = [int(d) * 86400 for d in tenors_days]
    data = "0x" + (_SEL_GET_RATES + abi_encode(["uint256[]"], [secs])).hex()
    return QuorumCall(to=Web3.to_checksum_address(oracle_addr), data=data)


def decode_base_rates(response: bytes, tenors_days) -> dict:
    """Parse getRates → {tenor_days: baseRate(T)} in the charged basis SwapCore
    composes with (notional·rate·T/YEAR). Raises when the oracle flags the batch
    stale/cold (isValid=false) — the caller's fail-open boundary decides what to
    do about it."""
    rates, is_valid = abi_decode(_GET_RATES_RETURN_TYPES, response)
    if not is_valid:
        raise RuntimeError("tenor baseRate oracle returned isValid=false (stale/cold)")
    return {int(d): rates[i] / WAD for i, d in enumerate(tenors_days)}


def compounded_quote_call(oracle_addr: str) -> QuorumCall:
    """One raw eth_call for isCompoundedTenorQuote(), pinned like the rates read."""
    return QuorumCall(
        to=Web3.to_checksum_address(oracle_addr), data="0x" + _SEL_IS_COMPOUNDED.hex()
    )


def decode_compounded_quote(response: bytes) -> bool:
    """Parse isCompoundedTenorQuote() → the basis flag on `BaseQuote`."""
    (compounded,) = abi_decode(["bool"], response)
    return bool(compounded)


def read_base_rates(run: Executor, oracle_addr: str, tenors_days) -> BaseQuote:
    """baseRate(T) per tenor-days AND its basis, through an executor `run` — the
    quorum executor (cross-checked at the pinned anchor) or a single-provider one.

    One batch, so both come from the same block and an unattested oracle takes the
    rates down with it rather than leaving the basis to be assumed."""
    rates_resp, shape_resp = run(
        [base_rates_call(oracle_addr, tenors_days), compounded_quote_call(oracle_addr)]
    )
    return BaseQuote(
        by_tenor=decode_base_rates(rates_resp, tenors_days),
        compounded=decode_compounded_quote(shape_resp),
    )


def fetch_base_rates(w3: Web3, oracle_addr: str, tenors_days) -> BaseQuote:
    """Single-provider convenience over read_base_rates (latest block), kept for
    RPC_QUORUM_MODE=off and ad-hoc scripts."""
    return read_base_rates(partial(execute_calls, w3), oracle_addr, tenors_days)
