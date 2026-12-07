"""scripts/probe_uniblock_provider.py against a fake Uniblock + reference:
the sentinel catches an ignored provider= parameter, a non-archive upstream
fails the DEPTH check, and a healthy pin passes end to end."""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest

_SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "probe_uniblock_provider.py"
_spec = importlib.util.spec_from_file_location("probe_uniblock_provider", _SCRIPT)
probe = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(probe)

REF = "https://a.quiknode.pro/t"
HEAD = 20_000_000
HASH = "0x" + "11" * 32
DEPTH_BLOCKS = probe._DEPTH_HOURS * 300


class _Resp:
    def __init__(self, status, body):
        self.status_code, self._body, self.text = status, body, str(body)

    def json(self):
        return self._body


def _fake_server(*, honour_pin=True, archive=True, fork=False, sentinel_status=400):
    """requests.post stand-in. Uniblock URLs carry ?provider=; the reference
    is the plain QuikNode URL. `archive=False` makes the pinned route fail
    eth_call deeper than 128 blocks below head. `sentinel_status` is what the
    sentinel request gets back when the pin is honoured (400 = Uniblock's
    real answer to an unknown upstream); "timeout" raises instead."""
    def post(url, json=None, headers=None, timeout=None):
        method, params = json["method"], json["params"]
        is_uni = "uniblock.dev" in url
        if is_uni:
            assert headers["X-API-KEY"] == "ub_test_key"
            assert headers["Content-Type"] == "application/json"
            pin = url.split("provider=")[1]
            if pin == probe._SENTINEL and honour_pin:
                if sentinel_status == "timeout":
                    raise probe.requests.ConnectTimeout("slow")
                return _Resp(sentinel_status, {"error": "unknown provider"})
        if method == "eth_blockNumber":
            return _Resp(200, {"result": hex(HEAD)})
        if method == "eth_getBlockByNumber":
            h = "0x" + "22" * 32 if (is_uni and fork) else HASH
            return _Resp(200, {"result": {"hash": h, "timestamp": "0x1"}})
        if method == "eth_call":
            block = int(params[1], 16)
            if is_uni and not archive and HEAD - block > 128:
                return _Resp(200, {"error": {"code": -32000, "message": "missing trie node"}})
            return _Resp(200, {"result": "0x" + "00" * 31 + "2a"})
        raise AssertionError(method)
    return post


@pytest.fixture
def env(monkeypatch):
    monkeypatch.setenv("UNIBLOCK_API_KEY", "ub_test_key")
    monkeypatch.setenv("ETH_NODE_URL_MAINNET", REF)
    monkeypatch.delenv("UNIBLOCK_PROVIDER_MAINNET", raising=False)


def _run(monkeypatch, post, *argv):
    monkeypatch.setattr(probe.requests, "post", post)
    monkeypatch.setattr(sys, "argv", ["probe", *argv])
    return probe.main()


def test_healthy_pin_passes(env, monkeypatch, capsys):
    rc = _run(monkeypatch, _fake_server(), "--network", "mainnet")
    out = capsys.readouterr().out
    assert rc == 0 and "PASS" in out
    assert out.count("OK   ") == 5 and "BLOCK" not in out


def test_ignored_provider_param_is_caught_by_sentinel(env, monkeypatch, capsys):
    rc = _run(monkeypatch, _fake_server(honour_pin=False), "--network", "mainnet")
    out = capsys.readouterr().out
    assert rc == 1
    assert "BLOCK sentinel" in out and "provider= is being ignored" in out


@pytest.mark.parametrize("status", [429, 500, 503, 401, "timeout"])
def test_unrelated_sentinel_failure_is_inconclusive_not_a_pass(env, monkeypatch, capsys, status):
    """A rate limit, outage, auth failure or timeout on the sentinel proves
    nothing about provider= — it must block, never count as a rejection."""
    rc = _run(monkeypatch, _fake_server(sentinel_status=status), "--network", "mainnet")
    out = capsys.readouterr().out
    assert rc == 1
    assert "BLOCK sentinel" in out and "INCONCLUSIVE" in out
    assert "PASS" not in out


def test_rpc_error_naming_the_provider_counts_as_rejection(env, monkeypatch, capsys):
    def post(url, json=None, headers=None, timeout=None):
        if probe._SENTINEL in url:
            return _Resp(200, {"error": {"code": -32602, "message": "unknown provider"}})
        return _fake_server()(url, json=json, headers=headers, timeout=timeout)
    rc = _run(monkeypatch, post, "--network", "mainnet")
    assert rc == 0 and "OK    sentinel" in capsys.readouterr().out


def test_rpc_error_not_about_the_provider_is_inconclusive(env, monkeypatch, capsys):
    def post(url, json=None, headers=None, timeout=None):
        if probe._SENTINEL in url:
            return _Resp(200, {"error": {"code": -32000, "message": "execution reverted"}})
        return _fake_server()(url, json=json, headers=headers, timeout=timeout)
    rc = _run(monkeypatch, post, "--network", "mainnet")
    assert rc == 1 and "INCONCLUSIVE" in capsys.readouterr().out


def test_non_archive_upstream_fails_depth(env, monkeypatch, capsys):
    rc = _run(monkeypatch, _fake_server(archive=False), "--network", "mainnet")
    out = capsys.readouterr().out
    assert rc == 1
    assert "OK    call" in out and "BLOCK depth" in out and "missing trie node" in out


def test_forked_upstream_fails_header(env, monkeypatch, capsys):
    rc = _run(monkeypatch, _fake_server(fork=True), "--network", "mainnet")
    assert rc == 1
    assert "BLOCK header" in capsys.readouterr().out


def test_refused_pin_never_hits_the_network(env, monkeypatch, capsys):
    def boom(*a, **k):
        raise AssertionError("no request expected")
    rc = _run(monkeypatch, boom, "--network", "mainnet", "--provider", "chainstack")
    out = capsys.readouterr().out
    assert rc == 2 and "case-sensitive" in out


def test_auto_routing_is_refused(env, monkeypatch, capsys):
    rc = _run(monkeypatch, lambda *a, **k: None, "--network", "base")   # base pin is ""
    out = capsys.readouterr().out
    assert rc == 2 and "no pin configured" in out


def test_provider_flag_overrides_config(env, monkeypatch, capsys):
    monkeypatch.setenv("ETH_NODE_URL_BASE", REF)
    rc = _run(monkeypatch, _fake_server(), "--network", "base", "--provider", "Dwellir")
    out = capsys.readouterr().out
    assert rc == 0 and "pin Dwellir" in out
