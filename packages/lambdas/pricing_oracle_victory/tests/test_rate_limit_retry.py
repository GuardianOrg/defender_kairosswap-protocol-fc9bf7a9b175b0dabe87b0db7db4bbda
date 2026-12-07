"""rate_limit_retry: HTTP errors (429 included) and JSON-RPC errors back off
exponentially, transient errors retry briefly, and the per-provider sleep budget
is a hard stop."""
from __future__ import annotations

import pytest
import requests
from requests.exceptions import ConnectionError as RequestsConnectionError
from requests.exceptions import HTTPError

import rate_limit_retry as rlr


def _http_error(status: int) -> HTTPError:
    resp = requests.Response()
    resp.status_code = status
    return HTTPError(response=resp)


def _make(failures: list, result: str = "ok"):
    """make_request that raises each queued exception in order, then returns `result`."""
    calls = []

    def make_request(method, params):
        calls.append(method)
        if failures:
            raise failures.pop(0)
        return {"result": result}

    return make_request, calls


def _mw(make_request, sleeps: list):
    return rlr.rate_limit_retry_middleware(make_request, None, sleep=sleeps.append)


def test_success_never_sleeps():
    mr, calls = _make([])
    sleeps: list = []
    assert _mw(mr, sleeps)("eth_call", [])["result"] == "ok"
    assert calls == ["eth_call"] and sleeps == []


def test_429_backs_off_exponentially_then_succeeds(monkeypatch):
    monkeypatch.setattr(rlr.random, "random", lambda: 0.5)  # jitter factor exactly 1.0
    mr, calls = _make([_http_error(429), _http_error(429), _http_error(429)])
    sleeps: list = []
    assert _mw(mr, sleeps)("eth_call", [])["result"] == "ok"
    assert len(calls) == 4
    assert sleeps == pytest.approx([0.6, 1.2, 2.4])


def test_429_gives_up_after_max_retries(monkeypatch):
    monkeypatch.setattr(rlr.random, "random", lambda: 0.5)
    mr, calls = _make([_http_error(429)] * 10)
    sleeps: list = []
    with pytest.raises(HTTPError):
        _mw(mr, sleeps)("eth_call", [])
    assert len(calls) == rlr.RATE_LIMIT_RETRIES + 1
    assert len(sleeps) == rlr.RATE_LIMIT_RETRIES


@pytest.fixture
def no_jitter(monkeypatch):
    monkeypatch.setattr(rlr.random, "random", lambda: 0.5)  # jitter factor exactly 1.0


def test_non_throttle_http_error_backs_off_like_429(no_jitter):
    mr, calls = _make([_http_error(502), _http_error(503)])
    sleeps: list = []
    assert _mw(mr, sleeps)("eth_call", [])["result"] == "ok"
    assert len(calls) == 3 and sleeps == pytest.approx([0.6, 1.2])


def test_non_throttle_http_error_gives_up_after_max_retries(no_jitter):
    mr, calls = _make([_http_error(500)] * 10)
    sleeps: list = []
    with pytest.raises(HTTPError):
        _mw(mr, sleeps)("eth_call", [])
    assert len(calls) == rlr.RATE_LIMIT_RETRIES + 1
    assert sleeps == pytest.approx([0.6, 1.2, 2.4])


def _rpc_errors(n: int, code: int = -32603, error: dict | None = None):
    """make_request that answers `n` JSON-RPC error bodies, then a result."""
    calls = []
    body = error or {"code": code, "message": "Internal error"}

    def make_request(method, params):
        calls.append(method)
        if len(calls) <= n:
            return {"jsonrpc": "2.0", "id": 1, "error": body}
        return {"jsonrpc": "2.0", "id": 1, "result": "0xok"}

    return make_request, calls


# What the three trusted providers actually return (captured 2026-09-29).
REVERT = {"code": 3, "message": "execution reverted"}
REVERT_EMPTY_DATA = {"code": 3, "message": "execution reverted", "data": "0x"}
UNIBLOCK_UPSTREAM_FAULT = {
    "code": 3,
    "message": "execution reverted: Errors from the following providers prevented the "
               "request from being fulfilled: Chainstack.",
    "data": {"Chainstack": {"error": {"message": "We are unable to connect to the node"}}},
}


def test_rpc_error_retries_then_succeeds(no_jitter):
    mr, calls = _rpc_errors(2)
    sleeps: list = []
    assert _mw(mr, sleeps)("eth_call", [])["result"] == "0xok"
    assert len(calls) == 3 and sleeps == pytest.approx([0.6, 1.2])


@pytest.mark.parametrize("error", [
    {"code": -32603, "message": "Internal error"},
    {"code": -32000, "message": "header not found"},
    {"code": -32007, "message": "125/second request limit reached"},
    {"code": -32005, "message": "limit exceeded"},
    UNIBLOCK_UPSTREAM_FAULT,
    {"code": 3, "message": "execution reverted", "data": {"Chainstack": {}}},
], ids=["internal", "header-not-found", "rate-limit", "limit-exceeded",
        "uniblock-upstream-fault", "revert-with-upstream-object"])
def test_rpc_error_that_can_clear_is_retried(no_jitter, error):
    mr, calls = _rpc_errors(1, error=error)
    sleeps: list = []
    assert _mw(mr, sleeps)("eth_call", [])["result"] == "0xok"
    assert len(calls) == 2 and sleeps == pytest.approx([0.6])


@pytest.mark.parametrize("error", [
    REVERT,
    REVERT_EMPTY_DATA,
    {"code": 3, "message": "execution reverted: E401", "data": "0x08c379a0"},
    {"code": -32000, "message": "execution reverted"},
    {"code": -32601, "message": "the method eth_foo does not exist"},
    {"code": -32602, "message": "invalid argument 0"},
], ids=["revert", "revert-empty-data", "revert-with-reason", "revert-legacy-code",
        "method-not-found", "invalid-params"])
def test_deterministic_rpc_error_is_returned_at_once(error):
    mr, calls = _rpc_errors(10, error=error)
    sleeps: list = []
    resp = _mw(mr, sleeps)("eth_call", [])
    assert resp["error"] == error                # handed back untouched: web3 raises it as before
    assert calls == ["eth_call"] and sleeps == []


def test_reverts_leave_the_sleep_budget_for_real_throttles(no_jitter, monkeypatch):
    # The IRM read reverts its V3.0 probe several times a tick; those used to
    # sleep ~4.2s each and could exhaust the budget before a genuine 429 arrived.
    monkeypatch.setattr(rlr, "MAX_SLEEP_BUDGET_SECS", 5.0)
    queue = [{"error": REVERT}] * 5 + [_http_error(429), _http_error(429), {"result": "0xok"}]
    calls = []

    def make_request(method, params):
        calls.append(method)
        item = queue.pop(0)
        if isinstance(item, Exception):
            raise item
        return {"jsonrpc": "2.0", "id": 1, **item}

    sleeps: list = []
    mw = _mw(make_request, sleeps)
    for _ in range(5):
        assert mw("eth_call", [])["error"] == REVERT
    assert mw("eth_call", [])["result"] == "0xok"
    assert sleeps == pytest.approx([0.6, 1.2]) and len(calls) == 8


@pytest.mark.parametrize("status", [400, 401, 403, 404])
def test_refused_request_http_error_raises_at_once(status):
    mr, calls = _make([_http_error(status)] * 10)
    sleeps: list = []
    with pytest.raises(HTTPError):
        _mw(mr, sleeps)("eth_call", [])
    assert calls == ["eth_call"] and sleeps == []


@pytest.mark.parametrize("status", [408, 429, 500, 502, 503, 504])
def test_http_error_that_can_clear_is_retried(no_jitter, status):
    mr, calls = _make([_http_error(status)])
    sleeps: list = []
    assert _mw(mr, sleeps)("eth_call", [])["result"] == "ok"
    assert len(calls) == 2 and sleeps == pytest.approx([0.6])


def test_http_error_without_a_response_is_retried(no_jitter):
    mr, calls = _make([HTTPError("connection aborted")])
    sleeps: list = []
    assert _mw(mr, sleeps)("eth_call", [])["result"] == "ok"
    assert len(calls) == 2 and sleeps == pytest.approx([0.6])


def test_rpc_error_exhausted_returns_error_response_for_web3_to_raise(no_jitter):
    mr, calls = _rpc_errors(10)
    sleeps: list = []
    resp = _mw(mr, sleeps)("eth_call", [])
    assert resp["error"]["code"] == -32603
    assert len(calls) == rlr.RATE_LIMIT_RETRIES + 1
    assert sleeps == pytest.approx([0.6, 1.2, 2.4])


def test_rpc_error_respects_sleep_budget(no_jitter, monkeypatch):
    monkeypatch.setattr(rlr, "MAX_SLEEP_BUDGET_SECS", 5.0)  # one full 4.2s cycle, then 0.6s
    mr, calls = _rpc_errors(100)
    sleeps: list = []
    mw = _mw(mr, sleeps)
    assert "error" in mw("eth_call", [])
    assert "error" in mw("eth_call", [])
    assert "error" in mw("eth_call", [])  # budget spent: no sleep at all
    assert sleeps == pytest.approx([0.6, 1.2, 2.4, 0.6])
    assert len(calls) == 4 + 2 + 1


def test_rpc_error_on_send_is_not_retried():
    mr, calls = _rpc_errors(1)
    sleeps: list = []
    assert "error" in _mw(mr, sleeps)("eth_sendRawTransaction", [])
    assert calls == ["eth_sendRawTransaction"] and sleeps == []


def test_transient_error_retries_briefly():
    mr, calls = _make([RequestsConnectionError("reset")])
    sleeps: list = []
    assert _mw(mr, sleeps)("eth_call", [])["result"] == "ok"
    assert len(calls) == 2 and sleeps == [rlr.TRANSIENT_DELAY_SECS]


def test_sleep_budget_is_a_hard_stop(monkeypatch):
    monkeypatch.setattr(rlr.random, "random", lambda: 0.5)
    monkeypatch.setattr(rlr, "MAX_SLEEP_BUDGET_SECS", 1.0)  # room for 0.6, not for 1.2
    mr, calls = _make([_http_error(429)] * 10)
    sleeps: list = []
    with pytest.raises(HTTPError):
        _mw(mr, sleeps)("eth_call", [])
    assert sleeps == pytest.approx([0.6]) and len(calls) == 2


def test_non_allowlisted_method_passes_through_without_retry():
    # eth_sendRawTransaction is not idempotent: web3's allowlist excludes it and so do we.
    mr, calls = _make([_http_error(429)])
    sleeps: list = []
    with pytest.raises(HTTPError):
        _mw(mr, sleeps)("eth_sendRawTransaction", [])
    assert calls == ["eth_sendRawTransaction"] and sleeps == []


def test_provider_wiring_replaces_web3_default():
    import rpc

    provider = rpc._provider("http://127.0.0.1:1", 1)
    names = [getattr(m, "__name__", "") for m in provider.middlewares]
    assert names == ["rate_limit_retry_middleware"]
