"""
Live Morpho Blue reader for the risk-premium Lambda.

For a market (bytes32 id) on its network, reads the three inputs the Morpho
risk-premium model needs:

  fetch_u_incept(w3, morpho, market_id, hours=24, ...)
      → 24h backward-averaged utilization (totalBorrowAssets / totalSupplyAssets).
        Matches the API/calibration utilization. Interest accrued between
        interactions shifts the ratio by <1e-5 (it is added to numerator and
        denominator nearly equally), so it is intentionally NOT replayed here —
        far below any bucket boundary, and the 24h average smooths it.

  fetch_target_cc(w3, irm, market_id)
      → tgt_cc = rateAtTarget · YEAR / 1e18, the anchor's per-year
        CONTINUOUSLY-COMPOUNDED rate — exact, no Taylor (M-05). This is the
        stored slot MorphoBaseRateV1 feeds its `_projectRateAtTarget`, so
        rate_cc and baseRate share one anchor basis up to the contract's
        idle-interval projection (negligible for a continuously-accruing
        market; see fetch_target_cc). (The pre-M-05 conversion applied
        Morpho's 3-term Taylor once over a full year, which truncates e^x−1
        low — negligible at ~4% rates, ~16% relative at the IRM's 200% max.
        The calibration table is in the same CC units.)

  fetch_base_rates(w3, oracle, tenors_days)
      → baseRate(T) per tenor from the PR#830 ITenorRateOracle (getRates), already
        in SwapCore's simple-interest basis (charged notional·rate·T/YEAR).

Pure stdlib + web3 (no numpy/pandas).
Morpho Blue is a deterministic CREATE2 deploy — same address on mainnet and Base.
"""

from __future__ import annotations

import logging

from web3 import Web3

from data.tenor_oracle import fetch_base_rates  # noqa: F401  (re-export; promoted shared helper)

logger = logging.getLogger(__name__)

WAD = 10**18
SECONDS_PER_YEAR = 365 * 86400

# Morpho Blue core (same address on every chain it's deployed to — CREATE2).
# blocks_per_hour is the per-network cadence for the hourly utilization samples.
# `irm` is the chain's canonical Morpho AdaptiveCurveIrm — its U*=0.90 / C=4 are
# ConstantsLib `constant`s (compile-time, no getter), and the premium table is calibrated
# ONLY for those. We assert the market's bound IRM equals this, else fail closed (a
# market on a custom IRM would have a different U* and invalidate every quote).
MORPHO_DEPLOYMENTS = {
    "mainnet": {"morpho": "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb", "blocks_per_hour": 300,
                "irm": "0x870aC11D48B15DB9a138Cf899d20F13F79Ba00BC"},   # verified on-chain
    # Base canonical AdaptiveCurveIrm (verified via Morpho API). The ACTIVE Base
    # cbBTC/USDC 86%-LLTV market (oracle 0x663BECd…, ~$1.3B, ~89% util) is
    # 0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836 — use THIS
    # marketId for the Base row (NOT the empty same-pair/LLTV duplicates that exist
    # under a different oracle).
    "base":    {"morpho": "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb", "blocks_per_hour": 1800,
                "irm": "0x46415998764C29aB2a25CbeA6254146D50D22687"},
}

# ── ABIs (minimal) ────────────────────────────────────────────────────
_MORPHO_ABI = [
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

_IRM_ABI = [
    {"inputs": [{"name": "id", "type": "bytes32"}], "name": "rateAtTarget",
     "outputs": [{"name": "", "type": "int256"}],
     "stateMutability": "view", "type": "function"},
]


# ── helpers ───────────────────────────────────────────────────────────
def _market_id_bytes(market_id: str) -> bytes:
    s = market_id.lower()
    s = s[2:] if s.startswith("0x") else s
    if len(s) != 64:
        raise ValueError(f"market_id must be 32 bytes (64 hex chars), got {len(s)}")
    return bytes.fromhex(s)


def _target_cc_from_rate(rate_at_target_per_sec_wad: int) -> float:
    """rateAtTarget (per-sec WAD) → per-year CC rate (float). Exact by definition:
    the IRM stores a per-second CC rate; the per-year CC is just ·YEAR. The M-05
    Taylor APY conversion this replaces lived here — do not reintroduce it."""
    return rate_at_target_per_sec_wad * SECONDS_PER_YEAR / WAD


# ── reads ─────────────────────────────────────────────────────────────
def assert_canonical_irm(irm_addr: str, expected: str, market_id: str) -> None:
    """Fail closed unless the market's bound IRM is the chain's canonical
    AdaptiveCurveIrm — the premium table is valid ONLY for its U*=0.90 / C=4."""
    if expected and irm_addr.lower() != expected.lower():
        raise RuntimeError(
            f"market {market_id} bound to IRM {irm_addr}, expected canonical "
            f"AdaptiveCurveIrm {expected} — the premium table assumes U*=0.90/C=4; refusing to price"
        )


def resolve_irm(w3: Web3, morpho_addr: str, market_id: str) -> str:
    """IRM bound to the market (immutable on Morpho Blue — resolve once at head)."""
    morpho = w3.eth.contract(address=Web3.to_checksum_address(morpho_addr), abi=_MORPHO_ABI)
    params = morpho.functions.idToMarketParams(_market_id_bytes(market_id)).call()
    irm_addr = params[3]
    if int(irm_addr, 16) == 0:
        raise ValueError(f"market {market_id} has no IRM at head — verify the market id")
    return irm_addr


def fetch_u_incept(w3: Web3, morpho_addr: str, market_id: str,
                   hours: int = 24, blocks_per_hour: int = 300) -> float:
    """Mean utilization over the past `hours` hourly snapshots (borrow/supply assets)."""
    if hours < 1:
        raise ValueError("hours must be >= 1")
    morpho = w3.eth.contract(address=Web3.to_checksum_address(morpho_addr), abi=_MORPHO_ABI)
    id_b = _market_id_bytes(market_id)
    head = w3.eth.block_number
    samples: list[float] = []
    for h in range(hours):
        block = head - h * blocks_per_hour
        if block < 0:
            logger.warning("u_incept window below genesis at h=%d — truncating", h)
            break
        m = morpho.functions.market(id_b).call(block_identifier=block)
        tsa, _tss, tba, _tbs, last_update, _fee = m
        if last_update == 0 or tsa == 0:        # pre-creation / empty market
            continue
        samples.append(tba / tsa)
    if not samples:
        raise RuntimeError(f"no valid utilization samples in {hours}h window (head {head})")
    if len(samples) < hours:
        logger.warning("u_incept averaged from %d/%d samples", len(samples), hours)
    return sum(samples) / len(samples)


def fetch_target_cc(w3: Web3, irm_addr: str, market_id: str) -> float:
    """tgt_cc = rateAtTarget · YEAR / 1e18 at head (per-year CC, exact — M-05).

    Reads the STORED `rateAtTarget(id)` mapping. NB: MorphoBaseRateV1 (every
    version, pre- and post-M-05) does NOT serve this raw value — it projects it
    through the idle interval since the market's last accrual
    (`_projectRateAtTarget`: ×e^(λ·err·elapsed), λ=50/yr) before blending. The
    stored read is therefore a deliberate approximation of the contract's
    anchor: the drift factor is ~0.1% even at |err|=1 with 10 idle minutes, and
    cbBTC/USDC accrues near-continuously, so the residual is dust vs the
    premiums. If exact anchor parity is ever wanted, mirror the projection
    (spot util at head, IRM [MIN,MAX] clamp) — do not 'freshen' any other way,
    and do not claim the stored read cancels exactly (it doesn't)."""
    irm = w3.eth.contract(address=Web3.to_checksum_address(irm_addr), abi=_IRM_ABI)
    rate = irm.functions.rateAtTarget(_market_id_bytes(market_id)).call()
    if rate == 0:
        raise RuntimeError("rateAtTarget == 0 — IRM untouched for this market (cold start)")
    return _target_cc_from_rate(rate)


def fetch_live(w3: Web3, morpho_addr: str, base_rate_oracle: str, market_id: str,
               tenors_days, hours: int = 24, blocks_per_hour: int = 300,
               expected_irm: str = ""):
    """All three live inputs: (u_incept, tgt_cc, base_by_tenor).

    Guards U* by IRM identity: the market must be on the chain's canonical
    AdaptiveCurveIrm (`expected_irm`), or it fails closed before pricing."""
    irm_addr = resolve_irm(w3, morpho_addr, market_id)
    assert_canonical_irm(irm_addr, expected_irm, market_id)
    u = fetch_u_incept(w3, morpho_addr, market_id, hours=hours, blocks_per_hour=blocks_per_hour)
    tgt_cc = fetch_target_cc(w3, irm_addr, market_id)
    base = fetch_base_rates(w3, base_rate_oracle, tenors_days)
    return u, tgt_cc, base
