"""Reads against the benchmark's on-chain object — `CumulativeIndexBorrowMorphoBlend`
(PR #1188): which three Morpho markets it blends, the weight caps it enforces,
and the weights stored at its last checkpoint.

Why the lambda reads these rather than carrying them in config: the settlement
index and the premium must describe ONE object. Member ids and caps are
immutables the contract was deployed with, and the checkpoint weights are what
settlement will use from here until the next poke. Config still lists the
members (so the registry can bind a table and a cap to each), and the adapter
refuses the tick if the chain disagrees with it — a redeploy that reordered or
swapped a member must not be priced with the old tables.

All calls are raw eth_calls through the quorum executor at the tick's pinned
anchor, like every other read on the posting path.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Sequence

from eth_abi import decode as abi_decode
from web3 import Web3

from data.morpho_reads import _calldata, _selector
from data.quorum import QuorumCall

Executor = object  # Callable[[Sequence[QuorumCall]], Sequence[bytes]]

WAD = 10**18

_SEL_MARKET_ID = [_selector("marketId0()"), _selector("marketId1()"), _selector("marketId2()")]
_SEL_CAP1 = _selector("cap1()")
_SEL_CAP2 = _selector("cap2()")
_SEL_MEMBER_STATE = _selector("memberState(uint256)")

N_MEMBERS = 3


@dataclass(frozen=True)
class BlendConfig:
    """The blend as the chain describes it at the anchor.

    `market_ids` in member order (0 is the uncapped absorber), `caps` as
    fractions with None for member 0, `checkpoint_weights` as fractions
    (Σ == 1 by the contract's construction; a member at 0 has been exiled)."""

    market_ids: tuple            # 0x-hex bytes32, member order
    caps: tuple                  # (None, cap1, cap2)
    checkpoint_weights: tuple    # fractions, member order
    stored_indices: tuple        # per-member stored index (RAY) — provenance only


def blend_config_calls(blend_addr: str) -> list:
    to = Web3.to_checksum_address(blend_addr)
    calls = [QuorumCall(to=to, data=_calldata(sel)) for sel in _SEL_MARKET_ID]
    calls += [QuorumCall(to=to, data=_calldata(_SEL_CAP1)),
              QuorumCall(to=to, data=_calldata(_SEL_CAP2))]
    calls += [QuorumCall(to=to, data=_calldata(_SEL_MEMBER_STATE, ["uint256"], [i]))
              for i in range(N_MEMBERS)]
    return calls


def decode_blend_config(responses: Sequence[bytes]) -> BlendConfig:
    ids = tuple("0x" + abi_decode(["bytes32"], responses[i])[0].hex() for i in range(N_MEMBERS))
    cap1 = abi_decode(["uint64"], responses[3])[0] / WAD
    cap2 = abi_decode(["uint64"], responses[4])[0] / WAD
    if cap1 + cap2 >= 1.0:
        raise RuntimeError(f"blend caps {cap1} + {cap2} >= 1 — not a valid blend, refusing")
    states = [abi_decode(["uint192", "uint64"], responses[5 + i]) for i in range(N_MEMBERS)]
    weights = tuple(s[1] / WAD for s in states)
    total = sum(weights)
    if abs(total - 1.0) > 1e-9:
        raise RuntimeError(
            f"blend checkpoint weights sum to {total:.12f}, not 1 — the composite is "
            "not in a settled state, refusing to price against it"
        )
    return BlendConfig(
        market_ids=ids,
        caps=(None, cap1, cap2),
        checkpoint_weights=weights,
        stored_indices=tuple(int(s[0]) for s in states),
    )


def read_blend_config(run: Executor, blend_addr: str) -> BlendConfig:
    """Member ids, caps and checkpoint weights of the blend at the pinned anchor."""
    return decode_blend_config(run(blend_config_calls(blend_addr)))
