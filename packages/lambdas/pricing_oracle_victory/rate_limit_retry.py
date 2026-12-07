"""HTTP retry policy for the trusted RPC providers (QuikNode, Alchemy).

Why this exists. web3 v6's `HTTPProvider` ships with `http_retry_request_middleware`,
which retries ANY `requests.HTTPError` (a 429 rate limit included) five times with a
fixed 0.3s sleep. Against a per-second request cap that is the worst possible shape:
one rejected call becomes five hits inside the same throttle window, and with every
consumer on the shared endpoint doing the same, a one-second overrun turns into an
hour-long storm (2026-09-17, all three QuikNode endpoints, `-32007 125/second`).

This middleware replaces it on every provider we build (see `rpc.py`):
  - HTTP 429 / 408 / 5xx, or a JSON-RPC error in a 200 body -> exponential backoff
            with jitter, RATE_LIMIT_RETRIES attempts, so retries land in later
            throttle windows instead of the one that rejected us, and outlast a brief
            upstream fault (Uniblock/Chainstack, 2026-09-24 and 09-28: a few seconds
            of -32603 at a block it served before and after).
  - connection reset / timeout -> a short fixed pause, TRANSIENT_RETRIES attempts.
  - an answer that is the same on every attempt -> returned / raised at once: an
            EVM revert, method-not-found / invalid-params, and any other HTTP 4xx
            (a bad key's 403, a refused Uniblock pin's 400). The Aave IRM read reverts
            its V3.0 probe on every tick by design; retrying it only slept and spent
            the budget below on nothing.
A per-provider sleep budget (MAX_SLEEP_BUDGET_SECS) bounds the total time a tick can
spend waiting on one provider, so a throttled endpoint degrades to "fail this read"
(the caller's fallback/quorum path) rather than "run until the Lambda timeout".
"""
from __future__ import annotations

import logging
import random
import threading
import time
from typing import Any, Callable

from requests.exceptions import ConnectionError as RequestsConnectionError
from requests.exceptions import HTTPError, Timeout
from web3.middleware.exception_retry_request import check_if_retry_on_failure

logger = logging.getLogger(__name__)

RATE_LIMIT_RETRIES = 3            # attempts AFTER the first try, on HTTP / JSON-RPC errors
RATE_LIMIT_BASE_DELAY_SECS = 0.6  # 0.6s, 1.2s, 2.4s (+/- 25% jitter)
TRANSIENT_RETRIES = 2             # attempts after the first try, on reset / timeout
TRANSIENT_DELAY_SECS = 0.3
MAX_SLEEP_BUDGET_SECS = 20.0      # per provider instance, across all calls
NEVER_RETRY = frozenset({"eth_sendRawTransaction", "eth_sendTransaction"})


def is_rate_limited(exc: BaseException) -> bool:
    return (
        isinstance(exc, HTTPError)
        and getattr(exc, "response", None) is not None
        and getattr(exc.response, "status_code", None) == 429
    )


def is_rpc_error(response: Any) -> bool:
    return isinstance(response, dict) and response.get("error") is not None


def is_retryable_http(exc: HTTPError) -> bool:
    """Throttles, request timeouts and server errors can clear; any other 4xx is
    the request itself being refused. No status at all is treated as retryable."""
    status = getattr(getattr(exc, "response", None), "status_code", None)
    return status is None or status in (408, 429) or status >= 500


# JSON-RPC errors that are the call's own answer, identical on every attempt.
_DETERMINISTIC_RPC_CODES = frozenset({-32601, -32602})   # method not found, invalid params
# Uniblock reports an upstream connection failure AS a revert — "execution reverted:
# Errors from the following providers prevented the request from being fulfilled:
# Chainstack." — with a per-upstream error object as `data`. That one can clear.
_UPSTREAM_FAULT_MARKER = "Errors from the following providers"


def is_deterministic_rpc_error(error: Any) -> bool:
    """True for an EVM revert (code 3, or `execution reverted`) or a malformed
    request; False for anything that can clear, including an aggregator's
    upstream fault dressed as a revert."""
    if not isinstance(error, dict):
        return False
    message = str(error.get("message", ""))
    if _UPSTREAM_FAULT_MARKER in message or isinstance(error.get("data"), dict):
        return False
    code = error.get("code")
    return code == 3 or code in _DETERMINISTIC_RPC_CODES or "execution reverted" in message.lower()


def _backoff_delay(attempt: int) -> float:
    base = RATE_LIMIT_BASE_DELAY_SECS * (2 ** attempt)
    return base * (0.75 + random.random() * 0.5)


def rate_limit_retry_middleware(
    make_request: Callable[[Any, Any], Any], _w3: Any, *, sleep: Callable[[float], None] = time.sleep
) -> Callable[[Any, Any], Any]:
    """web3 provider-middleware factory: `(make_request, w3) -> middleware(method, params)`.

    `sleep` is injectable for tests only.
    """
    budget = {"slept": 0.0}
    lock = threading.Lock()

    def _take_budget(delay: float) -> bool:
        with lock:
            if budget["slept"] + delay > MAX_SLEEP_BUDGET_SECS:
                return False
            budget["slept"] += delay
            return True

    def middleware(method: Any, params: Any) -> Any:
        # web3 v6's allowlist includes eth_sendRawTransaction; a replayed send is never safe
        # (the first attempt may have been accepted even though the HTTP response was lost).
        if method in NEVER_RETRY or not check_if_retry_on_failure(method):
            return make_request(method, params)
        attempt = 0
        while True:
            try:
                response = make_request(method, params)
            except (RequestsConnectionError, Timeout, HTTPError) as exc:
                if isinstance(exc, HTTPError):
                    if not is_retryable_http(exc):
                        raise
                    kind = "rate-limited" if is_rate_limited(exc) else "http error"
                    max_retries, delay = RATE_LIMIT_RETRIES, _backoff_delay(attempt)
                else:
                    max_retries, delay, kind = TRANSIENT_RETRIES, TRANSIENT_DELAY_SECS, "transient"
                if attempt >= max_retries or not _take_budget(delay):
                    raise
                attempt += 1
                logger.warning(
                    "rpc %s (%s): retry %d/%d in %.2fs", method, kind, attempt, max_retries, delay
                )
                sleep(delay)
                continue
            # A JSON-RPC error arrives as a 200 body, not an exception. Same backoff;
            # when exhausted, hand the body back so web3 raises it as it would have.
            if (not is_rpc_error(response) or attempt >= RATE_LIMIT_RETRIES
                    or is_deterministic_rpc_error(response["error"])):
                return response
            delay = _backoff_delay(attempt)
            if not _take_budget(delay):
                return response
            attempt += 1
            logger.warning(
                "rpc %s (rpc error %s): retry %d/%d in %.2fs",
                method, response["error"], attempt, RATE_LIMIT_RETRIES, delay,
            )
            sleep(delay)

    return middleware
