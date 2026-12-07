"""RPC helpers for the Victory oracle — POST-side only.

Tiered fallback: primary (QuikNode) -> Alchemy -> public RPC list. On
mainnet the public tier is *not* archive-capable, so historical lookbacks
will surface a clear web3 error if both QuikNode and Alchemy are
simultaneously unavailable. That is intentional.

`make_web3_with_fallback` selects a provider by LIVENESS only — a node that
is alive but lying (or forked) passes the probe. That is acceptable only for
the post-side concerns where a lie cannot bias an outcome: the signer-balance
precheck and tx submission (the contract validates the actual post). It is NOT
acceptable for reads whose *value* steers a decision — pricing reads
(adapter.fetch_live_state) AND the posting-path gate/clamp reads
(output/poster.read_oracle_state, _clamp_rate_changes), where a fabricated
answer can suppress posts or walk the posted value down. Those go through
`data.quorum`, which cross-checks two trusted providers at a pinned block and
never touches the public tier (the posting path fails open on a quorum failure;
the pricing path fails closed).
"""

import logging
from urllib.parse import urlparse

from web3 import Web3
from web3.providers import BaseProvider
from web3.middleware import construct_simple_cache_middleware, geth_poa_middleware

from rate_limit_retry import rate_limit_retry_middleware

from config import get_rpc_urls
from monitoring.slack import notify_fallback

logger = logging.getLogger(__name__)

_PROBE_TIMEOUT_SECS = 4
# Operational timeout for the returned Web3: tx submission and historical
# reads can legitimately take longer than the probe budget.
_OPERATIONAL_TIMEOUT_SECS = 30
_TIER_NAMES = ["primary (QuikNode)", "Alchemy", "public RPC", "public RPC", "public RPC"]


def _redact(url: str) -> str:
    try:
        u = urlparse(url)
        return f"{u.scheme}://{u.netloc}/<redacted>"
    except Exception:
        return "<unparseable>"



def _provider(url: str, timeout_secs: int,
              headers: dict | None = None) -> Web3.HTTPProvider:
    """HTTPProvider with our retry policy instead of web3's default (5 immediate
    retries on any HTTPError, 429 included) — see rate_limit_retry.py.
    `headers` carries provider auth that travels as an HTTP header rather
    than in the URL (Uniblock's X-API-KEY). web3 replaces its default headers
    wholesale when custom ones are given, so the JSON-RPC Content-Type is
    re-supplied here — without it the body arrives unlabelled."""
    kw: dict = {"timeout": timeout_secs}
    if headers:
        kw["headers"] = {"Content-Type": "application/json", **headers}
    provider = Web3.HTTPProvider(url, request_kwargs=kw)
    provider.middlewares = (rate_limit_retry_middleware,)
    return provider


# web3 v6's validation middleware asks the node `eth_chainId` before EVERY
# eth_call / eth_estimateGas / eth_sendTransaction and never remembers the
# answer — each pricing read was two round trips, and a tick of ~70 archive
# reads on three providers paid for ~200 of them. A Web3 instance is bound to
# one URL whose chain never changes, so caching just that method is exact.
_CHAIN_ID_CACHE_WHITELIST = frozenset({"eth_chainId"})


def _web3(provider: BaseProvider, poa: bool) -> Web3:
    """A Web3 over `provider` with the chain-id cache (and PoA formatting when
    the chain needs it). Every client this module hands out is built here."""
    w3 = Web3(provider)
    w3.middleware_onion.add(
        construct_simple_cache_middleware(rpc_whitelist=_CHAIN_ID_CACHE_WHITELIST),
        name="chain_id_cache",
    )
    if poa:
        w3.middleware_onion.inject(geth_poa_middleware, layer=0)
    return w3


def probe_web3(url: str, poa: bool = False, headers: dict | None = None) -> Web3:
    """Probe `url` with a short-timeout eth_blockNumber, then return an
    operational Web3 on the same URL. Raises on any probe failure.

    The probe is kept separate from the returned Web3 so a transient slow
    response doesn't lock us into an aggressive timeout for legitimately-slow
    pipeline calls. `headers` carries provider auth that travels as an HTTP
    header rather than in the URL (Uniblock's X-API-KEY).
    """
    probe = _web3(_provider(url, _PROBE_TIMEOUT_SECS, headers), poa)
    _ = probe.eth.block_number
    return _web3(_provider(url, _OPERATIONAL_TIMEOUT_SECS, headers), poa)


def make_web3_with_fallback(network: str, poa: bool = False) -> Web3:
    """Try each candidate URL with an eth_blockNumber probe; return the
    first Web3 that responds. Posts a Slack warning when a non-primary
    tier is selected. Raises if every candidate fails."""
    urls = get_rpc_urls(network)
    errors = []
    for idx, url in enumerate(urls):
        try:
            w3 = probe_web3(url, poa=poa)
            logger.info("rpc[%s] -> %s (tier %d)", network, _redact(url), idx)
            if idx > 0:
                tier_name = _TIER_NAMES[idx] if idx < len(_TIER_NAMES) else "fallback RPC"
                primary_err = errors[0] if errors else "unknown"
                try:
                    notify_fallback(network, tier_name, _redact(url), primary_err)
                except Exception as e:
                    logger.warning("notify_fallback failed: %s", e)
            return w3
        except Exception as e:
            logger.warning("rpc[%s] candidate failed: %s (%s)", network, _redact(url), e)
            errors.append(f"{_redact(url)}: {e}")
    raise RuntimeError(
        f"No working RPC for {network} across {len(urls)} candidates: {'; '.join(errors)}"
    )
