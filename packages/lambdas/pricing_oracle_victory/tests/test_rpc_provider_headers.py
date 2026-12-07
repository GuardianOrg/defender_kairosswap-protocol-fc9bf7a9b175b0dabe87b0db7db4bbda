"""rpc._provider: a header-authed provider (Uniblock) still sends the JSON-RPC
Content-Type. web3 drops its default headers wholesale when custom ones are
passed via request_kwargs, so the provider must re-supply it."""
from __future__ import annotations

import rate_limit_retry as rlr
import rpc as rpc_mod


def test_custom_headers_keep_content_type():
    provider = rpc_mod._provider("https://api.uniblock.dev/uni/v1/json-rpc?chainId=8453",
                                 5, {"X-API-KEY": "ub_test_key"})
    headers = provider.get_request_kwargs()["headers"]
    assert headers["X-API-KEY"] == "ub_test_key"
    assert headers["Content-Type"] == "application/json"
    assert provider.get_request_kwargs()["timeout"] == 5


def test_custom_headers_keep_retry_middleware():
    provider = rpc_mod._provider("https://api.uniblock.dev/uni/v1/json-rpc?chainId=8453",
                                 5, {"X-API-KEY": "ub_test_key"})
    assert provider.middlewares == (rlr.rate_limit_retry_middleware,)


def test_no_headers_keeps_web3_defaults():
    provider = rpc_mod._provider("https://a.quiknode.pro/t", 5)
    headers = provider.get_request_kwargs()["headers"]
    assert headers["Content-Type"] == "application/json"
    assert "X-API-KEY" not in headers
