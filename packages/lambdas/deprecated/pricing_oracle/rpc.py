"""RPC helpers for the pricing_oracle Lambda.

Tiered fallback: primary (QuikNode) -> Alchemy -> public RPC list. The
public tier is dropped when is_archive=True so historical reads either
succeed via an archive provider or fail loudly — never silently hit a
full-node and return wrong state.

POA middleware is auto-injected for OP-stack chains (base, optimism,
arbitrum) so callers don't have to track which sites need it.
"""

import logging
from urllib.parse import urlparse

from web3 import Web3
from web3.middleware import geth_poa_middleware

from config import get_rpc_urls
from monitoring.slack import notify_fallback

logger = logging.getLogger(__name__)

_PROBE_TIMEOUT_SECS = 4
# Operational timeout for the returned Web3: archive reads and tx
# submissions can legitimately take longer than the probe budget.
_OPERATIONAL_TIMEOUT_SECS = 30
_POA_NETWORKS = {"base", "optimism", "arbitrum"}
# How far back to probe state when is_archive=True. Sized to cover the
# deepest actual read in this lambda: staking.py reads 180 days back on
# mainnet (~7200 blocks/day = 1.3M blocks). 1.5M blocks gives margin and
# also covers shorter Base/Compound/Aave lookbacks. A provider that prunes
# more aggressively than this will fail the probe and we move to the next
# tier — better than passing the probe and failing the real call later.
_ARCHIVE_PROBE_LOOKBACK = 1_500_000
# Zero address — used as the probe target for historical state access. Every
# node knows about it; reading its balance at an old block requires the
# state trie at that block (which pruned full nodes can't serve).
_ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"


def _redact(url: str) -> str:
    try:
        u = urlparse(url)
        return f"{u.scheme}://{u.netloc}/<redacted>"
    except Exception:
        return "<unparseable>"


def make_web3_with_fallback(network: str, is_archive: bool = False) -> Web3:
    """Try each candidate URL with an eth_blockNumber probe; return the
    first Web3 that responds. Posts a Slack warning when a non-primary
    tier is selected. POA middleware is auto-injected for OP-stack chains.
    Raises if every candidate fails.

    Args:
        network: e.g. "base", "mainnet", "optimism".
        is_archive: True for historical-block reads (Aave/Morpho/Compound
            history, gas history). Drops the public-RPC tier from candidates
            because those are full nodes only.
    """
    candidates = get_rpc_urls(network, is_archive=is_archive)
    poa = network in _POA_NETWORKS
    errors = []
    for url, tier_name in candidates:
        try:
            # Short-timeout probe — kept separate from the returned Web3 so
            # a transient slow response on the primary doesn't lock us into
            # an aggressive timeout for legitimately-slow pipeline calls.
            probe = Web3(Web3.HTTPProvider(url, request_kwargs={"timeout": _PROBE_TIMEOUT_SECS}))
            if poa:
                probe.middleware_onion.inject(geth_poa_middleware, layer=0)
            latest = probe.eth.block_number
            if is_archive:
                # Headers can be served from chain DB even on pruned nodes,
                # so test STATE access at a historical block instead.
                # eth_getBalance reads from the state trie and fails on
                # non-archive providers (typically "missing trie node").
                historical_block = max(latest - _ARCHIVE_PROBE_LOOKBACK, 1)
                _ = probe.eth.get_balance(_ZERO_ADDRESS, block_identifier=historical_block)
            # Rebuild on the same URL with the operational timeout.
            w3 = Web3(Web3.HTTPProvider(url, request_kwargs={"timeout": _OPERATIONAL_TIMEOUT_SECS}))
            if poa:
                w3.middleware_onion.inject(geth_poa_middleware, layer=0)
            logger.info("rpc[%s] -> %s (%s%s)", network, _redact(url), tier_name, ", archive" if is_archive else "")
            if tier_name != "primary (QuikNode)":
                primary_err = errors[0] if errors else "primary unavailable"
                try:
                    notify_fallback(network, tier_name, _redact(url), primary_err)
                except Exception as e:
                    logger.warning("notify_fallback failed: %s", e)
            return w3
        except Exception as e:
            logger.warning("rpc[%s] candidate failed: %s (%s)", network, _redact(url), e)
            errors.append(f"{_redact(url)}: {e}")
    raise RuntimeError(
        f"No working RPC for {network} (is_archive={is_archive}) across {len(candidates)} candidates: {'; '.join(errors)}"
    )
