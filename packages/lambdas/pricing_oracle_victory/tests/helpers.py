"""Shared test builders.

`index_samples_for` exists because the base-rate oracle is no longer the only
route to the pricing state: since fallback B was removed, an `AaveLiveState`
carrying neither `base_by_tenor` nor `index_samples` has no state at all and
the adapter refuses to quote. Tests that are about something else entirely
(rf plumbing, meta fields, gate wiring) still need SOME state, and this is the
cheapest honest way to give them one — real index arithmetic, not a stub.

`serve_aggregate3` exists because the executor folds same-block calls into one
Multicall3 aggregate3: fakes that answer per call need it unpacked.
"""

import math

from eth_abi import decode as abi_decode
from eth_abi import encode as abi_encode

from data.aave_live import SECONDS_IN_YEAR
from data.multicall import MULTICALL3
from models.risk_premium import borrow_rate, supply_rate

RAY = 10**27


def index_samples_for(u, irm, *, rf=0.0, hours=12, t0=1_700_000_000,
                      first_block=100, blocks_per_hour=300):
    """`index_samples` whose reconstruction inverts back to exactly `u`.

    Both indices are grown at their own side's rate over `hours`, so the same
    tuple serves a borrow adapter and a supply adapter and each recovers `u`.
    """
    r_b = borrow_rate(u, irm.u_kink, irm.base_rate, irm.slope1, irm.slope2)
    r_s = supply_rate(u, irm.u_kink, irm.base_rate, irm.slope1, irm.slope2, rf)
    dt = hours * 3600
    # (block, liquidityIndex, variableBorrowIndex, lastUpdateTimestamp)
    return (
        (first_block, RAY, RAY, t0),
        (first_block + hours * blocks_per_hour,
         int(RAY * math.exp(r_s * dt / SECONDS_IN_YEAR)),
         int(RAY * math.exp(r_b * dt / SECONDS_IN_YEAR)),
         t0 + dt),
    )


def serve_aggregate3(responder, to, data, block):
    """`responder(to, data, block)`, except that an aggregate3 to MULTICALL3 is
    answered member by member through the same responder; a member whose
    responder raises reports `success=False`, as a reverting call does."""
    if to.lower() != MULTICALL3.lower():
        return responder(to, data, block)
    (members,) = abi_decode(["(address,bool,bytes)[]"], bytes.fromhex(data[2:])[4:])
    results = []
    for target, _allow_failure, calldata in members:
        try:
            results.append((True, bytes(responder(target, "0x" + calldata.hex(), block))))
        except Exception:  # noqa: BLE001 — a failing member, like a revert on chain
            results.append((False, b""))
    return abi_encode(["(bool,bytes)[]"], [results])
