"""Tests for the generic RPC quorum primitive and the Aave encode/decode layer.

Covers the stack bottom-up with fake Web3 objects:

  * `data.quorum.build_provider_pool`        — trusted-tier probing, same-backend
    dedup, probe-failure bookkeeping;
  * `data.quorum.fetch_quorum_response_rpc`  — anchor = min(heads) − confirmations,
    header + age validation, byte-exact response comparison, every error code,
    pool/anchor reuse across batches;
  * `data.quorum.raise_quorum_error`         — error-code → exception mapping;
  * `data.aave_live` encode/decode halves    — calldata construction, response
    parsing, the V3.0 → V3.1 IRM fallback, and the w3 convenience wrappers;
  * `AaveAdapter.fetch_live_state`           — require/warn/off modes end-to-end
    through the REAL primitive against fake providers.
"""

import time

import pytest
from eth_abi import encode as abi_encode

import adapters.aave.adapter as aave_adapter_mod
import data.quorum as quorum_mod
import data.quorum_reader as quorum_reader_mod
from adapters.aave.adapter import AaveAdapter
from config import confirmations_for
from data.aave_live import (
    AAVE_DEPLOYMENTS,
    RAY,
    UIncept,
    _SEL_BASE_VARIABLE_RATE,
    _SEL_FLASHLOAN_PREMIUM_TOTAL,
    _SEL_FLASHLOAN_PREMIUM_TO_PROTOCOL,
    _SEL_GET_INTEREST_RATE_DATA,
    _SEL_GET_RESERVE_CONFIG_DATA,
    _SEL_GET_RESERVE_DATA,
    _SEL_GET_VIRTUAL_BALANCE,
    _SEL_OPTIMAL_USAGE_RATIO,
    _SEL_POOL_REVISION,
    _SEL_VARIABLE_SLOPE1,
    _SEL_VARIABLE_SLOPE2,
    decode_irm_address,
    decode_irm_v30,
    decode_irm_v31,
    decode_u_incept,
    fetch_irm_params,
    fetch_u_incept,
    irm_address_call,
    irm_v30_calls,
    irm_v31_calls,
    read_irm_params,
    u_incept_calls,
)
from data.quorum import (
    ERR_CALL_FAILED,
    ERR_HEADER_MISMATCH,
    ERR_INSUFFICIENT_PROVIDERS,
    ERR_NO_PROVIDER,
    ERR_RESPONSE_MISMATCH,
    ERR_SAME_BACKEND,
    ERR_STALE_ANCHOR,
    Anchor,
    CallFailedError,
    Provider,
    ProviderPool,
    QuorumCall,
    QuorumMismatchError,
    QuorumResult,
    QuorumStaleError,
    build_provider_pool,
    fetch_quorum_response_rpc,
    raise_quorum_error,
)
from tests.helpers import serve_aggregate3

USDC ="0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"
ORACLE = "0x" + "ab" * 20
POOL = "0x" + "aa" * 20
DP = "0x" + "bb" * 20
from web3 import Web3 as _Web3

IRM_ADDR = _Web3.to_checksum_address("0x" + "cc" * 20)
NOW = 1_780_000_000

_SEL = {
    "reserve": "0x" + _SEL_GET_RESERVE_DATA.hex(),
    "virtual": "0x" + _SEL_GET_VIRTUAL_BALANCE.hex(),
    "optimal": "0x" + _SEL_OPTIMAL_USAGE_RATIO.hex(),
    "slope1": "0x" + _SEL_VARIABLE_SLOPE1.hex(),
    "slope2": "0x" + _SEL_VARIABLE_SLOPE2.hex(),
    "base": "0x" + _SEL_BASE_VARIABLE_RATE.hex(),
    "irdata": "0x" + _SEL_GET_INTEREST_RATE_DATA.hex(),
    "revision": "0x" + _SEL_POOL_REVISION.hex(),
    "premium_to_protocol": "0x" + _SEL_FLASHLOAN_PREMIUM_TO_PROTOCOL.hex(),
    "premium_total": "0x" + _SEL_FLASHLOAN_PREMIUM_TOTAL.hex(),
    "rconfig": "0x" + _SEL_GET_RESERVE_CONFIG_DATA.hex(),
}
_V30_SELS = {_SEL["optimal"], _SEL["slope1"], _SEL["slope2"], _SEL["base"]}

# IRM fixture values as exact RAY integers (u_kink 0.92, s1 0.055, s2 0.4, r0 0).
_KINK_RAY = 92 * 10**25
_S1_RAY = 55 * 10**24
_S2_RAY = 4 * 10**26


# ── Fakes ─────────────────────────────────────────────────────────────


class _Eth:
    def __init__(self, head, hashes=None, timestamps=None, responder=None):
        # hashes: {block: bytes}; timestamps: {block: int};
        # responder: fn(to, data, block) -> bytes (raises to simulate failure)
        self.block_number = head
        self._hashes = hashes or {}
        self._timestamps = timestamps or {}
        self._responder = responder

    def get_block(self, n):
        return {"hash": self._hashes[n], "timestamp": self._timestamps.get(n, NOW - 60)}

    def call(self, tx, block_identifier=None):
        return serve_aggregate3(self._responder, tx["to"], tx["data"], block_identifier)


class _W3:
    def __init__(self, head, hashes=None, timestamps=None, responder=None):
        self.eth = _Eth(head, hashes, timestamps, responder)


def _pool_of(*w3s):
    providers = tuple(
        Provider(w3=w, backend=f"backend{i}.com", url_redacted=f"https://p{i}/<redacted>")
        for i, w in enumerate(w3s)
    )
    return ProviderPool(providers=providers, configured=len(w3s))


def _reserve_data_bytes(irm_addr):
    types = (["uint256"] + ["uint128"] * 5 + ["uint40", "uint16"]
             + ["address"] * 4 + ["uint128"] * 3)
    vals = [0, 0, 0, 0, 0, 0, 0, 0, POOL, POOL, POOL, irm_addr, 0, 0, 0]
    return abi_encode(types, vals)


def _dp_reserve_bytes(debt):
    return abi_encode(["uint256"] * 11 + ["uint40"],
                      [0, 0, 0, 0, debt, 0, 0, 0, 0, 0, 0, 0])


def _uint(v):
    return abi_encode(["uint256"], [v])


def _aave_responder(debt_by_block, avail_by_block, v31=False,
                    kink_ray=_KINK_RAY, s1_ray=_S1_RAY, s2_ray=_S2_RAY,
                    pool=POOL, dp=DP):
    """Route eth_calls like a real Aave deployment at pool/dp/IRM_ADDR."""
    pool, dp = pool.lower(), dp.lower()

    def respond(to, data, block):
        to_l, sel = to.lower(), data[:10].lower()
        if to_l == pool and sel == _SEL["reserve"]:
            return _reserve_data_bytes(IRM_ADDR)
        if to_l == pool and sel == _SEL["virtual"]:
            return _uint(avail_by_block[block])
        if to_l == dp and sel == _SEL["reserve"]:
            return _dp_reserve_bytes(debt_by_block[block])
        # Pool/reserve guard snapshot (baseline values → no divergence alert).
        if to_l == pool and sel == _SEL["revision"]:
            return _uint(11)
        if to_l == pool and sel == _SEL["premium_to_protocol"]:
            return abi_encode(["uint128"], [10000])
        if to_l == pool and sel == _SEL["premium_total"]:
            return abi_encode(["uint128"], [5])
        if to_l == dp and sel == _SEL["rconfig"]:
            return abi_encode(["uint256"] * 5 + ["bool"] * 5,
                              [6, 7500, 7800, 10450, 1000, True, True, False, True, False])
        if to_l == IRM_ADDR.lower():
            if sel in _V30_SELS:
                if v31:
                    raise Exception("execution reverted")
                return _uint({_SEL["optimal"]: kink_ray, _SEL["slope1"]: s1_ray,
                              _SEL["slope2"]: s2_ray, _SEL["base"]: 0}[sel])
            if sel == _SEL["irdata"]:
                return abi_encode(["uint256"] * 4, [kink_ray, 0, s1_ray, s2_ray])
        raise AssertionError(f"unexpected call to {to} sel {sel}")

    return respond


# ── fetch_quorum_response_rpc: happy path + integrity errors ──────────


CALL = QuorumCall(to="0x" + "11" * 20, data="0x12345678")


def test_two_providers_agree_returns_validated_bytes():
    h = b"\x11" * 32
    a = _W3(1000, {990: h}, responder=lambda to, d, b: b"\x01" * 32)
    b_ = _W3(1005, {990: h}, responder=lambda to, d, b: b"\x01" * 32)
    res = fetch_quorum_response_rpc([CALL], 2, providers=_pool_of(a, b_),
                                    confirmations=10, now_ts=NOW)
    assert res.ok
    assert res.responses == (b"\x01" * 32,)
    assert res.anchor.number == 990          # min(1000, 1005) - 10
    assert res.anchor.block_hash == "0x" + "11" * 32
    assert res.anchor.heads == (1000, 1005)
    assert res.quorum_achieved == 2
    assert res.error_code is None


def test_calls_run_at_anchor_unless_block_is_explicit():
    h = b"\x11" * 32
    seen = []

    def responder(to, data, block):
        seen.append(block)
        return b"\x00"

    a = _W3(1000, {995: h}, responder=responder)
    calls = [QuorumCall(to=CALL.to, data="0xaa"), QuorumCall(to=CALL.to, data="0xbb", block=123)]
    res = fetch_quorum_response_rpc(calls, 1, providers=_pool_of(a),
                                    confirmations=5, now_ts=NOW)
    assert res.ok
    assert seen == [995, 123]


def test_response_mismatch_reports_call_and_bytes():
    h = b"\x11" * 32
    a = _W3(1000, {995: h}, responder=lambda to, d, b: b"\x01")
    b_ = _W3(1000, {995: h}, responder=lambda to, d, b: b"\x02")
    res = fetch_quorum_response_rpc([CALL], 2, providers=_pool_of(a, b_),
                                    confirmations=5, now_ts=NOW)
    assert not res.ok
    assert res.error_code == ERR_RESPONSE_MISMATCH
    assert res.error_detail["call_index"] == 0
    assert res.error_detail["response_primary"] == "0x01"
    assert res.error_detail["response_secondary"] == "0x02"
    assert "disagree" in res.error_detail["message"]


def test_call_failure_on_any_provider_reports_call_failed():
    h = b"\x11" * 32

    def boom(to, data, block):
        raise ConnectionError("node fell over")

    a = _W3(1000, {995: h}, responder=lambda to, d, b: b"\x01")
    b_ = _W3(1000, {995: h}, responder=boom)
    res = fetch_quorum_response_rpc([CALL], 2, providers=_pool_of(a, b_),
                                    confirmations=5, now_ts=NOW)
    assert not res.ok
    assert res.error_code == ERR_CALL_FAILED
    assert res.error_detail["provider"] == "https://p1/<redacted>"
    assert "node fell over" in res.error_detail["error"]
    assert res.anchor is not None            # pinned before the failure


def test_header_hash_mismatch_fails():
    a = _W3(1000, {995: b"\x11" * 32}, responder=lambda to, d, b: b"\x01")
    b_ = _W3(1000, {995: b"\x22" * 32}, responder=lambda to, d, b: b"\x01")
    res = fetch_quorum_response_rpc([CALL], 2, providers=_pool_of(a, b_),
                                    confirmations=5, now_ts=NOW)
    assert res.error_code == ERR_HEADER_MISMATCH
    assert res.error_detail["hash_primary"] != res.error_detail["hash_secondary"]


def test_header_timestamp_mismatch_fails():
    """True hash + fabricated timestamp must not defeat the age check."""
    h = b"\x11" * 32
    a = _W3(1000, {995: h}, {995: NOW - 60}, responder=lambda to, d, b: b"\x01")
    b_ = _W3(1000, {995: h}, {995: NOW - 7200}, responder=lambda to, d, b: b"\x01")
    res = fetch_quorum_response_rpc([CALL], 2, providers=_pool_of(a, b_),
                                    confirmations=5, now_ts=NOW)
    assert res.error_code == ERR_HEADER_MISMATCH
    assert res.error_detail["timestamp_primary"] != res.error_detail["timestamp_secondary"]


def test_stale_anchor_fails():
    """A lagging (or lying-low) provider drags min(heads) into the past; both
    providers agree about that old block, so only the age bound catches it."""
    h = b"\x11" * 32
    ts = {990: NOW - 3600}
    a = _W3(1000, {990: h}, ts, responder=lambda to, d, b: b"\x01")
    b_ = _W3(45000, {990: h}, ts, responder=lambda to, d, b: b"\x01")
    res = fetch_quorum_response_rpc([CALL], 2, providers=_pool_of(a, b_),
                                    confirmations=10, max_age_sec=900, now_ts=NOW)
    assert res.error_code == ERR_STALE_ANCHOR
    assert res.error_detail["age_sec"] == 3600
    assert res.error_detail["heads"] == (1000, 45000)


def test_single_provider_quorum_of_one_still_pins_and_age_checks():
    h = b"\x11" * 32
    a = _W3(1000, {997: h}, {997: NOW - 3600}, responder=lambda to, d, b: b"\x01")
    res = fetch_quorum_response_rpc([CALL], 1, providers=_pool_of(a),
                                    confirmations=3, max_age_sec=900, now_ts=NOW)
    assert res.error_code == ERR_STALE_ANCHOR


def test_pool_and_anchor_reuse_skips_reprobe_and_repin():
    # No hashes configured: any re-pin attempt would KeyError in get_block.
    a = _W3(1000, {}, responder=lambda to, d, b: b"\x01")
    b_ = _W3(1005, {}, responder=lambda to, d, b: b"\x01")
    anchor = Anchor(number=990, block_hash="0x" + "11" * 32, timestamp=NOW - 60,
                    heads=(1000, 1005))
    res = fetch_quorum_response_rpc([CALL], 2, providers=_pool_of(a, b_),
                                    anchor=anchor, now_ts=NOW)
    assert res.ok
    assert res.anchor is anchor


def test_quorum_number_must_be_positive():
    with pytest.raises(ValueError, match="quorum_number"):
        fetch_quorum_response_rpc([CALL], 0, providers=_pool_of(_W3(1, {})))


def test_network_required_without_pool():
    with pytest.raises(ValueError, match="network is required"):
        fetch_quorum_response_rpc([CALL], 2)


# ── majority 2-of-3: one hiccuping provider is outvoted, splits fail ──


H3 = b"\x11" * 32


def _w3_ok(head, block=990, resp=b"\x01" * 32):
    return _W3(head, {block: H3}, responder=lambda to, d, b: resp)


class _DeadW3:
    """A provider whose head read raises — unreachable mid-run."""

    class _DeadEth:
        @property
        def block_number(self):
            raise ConnectionError("provider unreachable")

    def __init__(self):
        self.eth = self._DeadEth()


def test_three_providers_agree():
    # anchor pins off the quorum_number-th (2nd) highest head: 1005 - 10.
    res = fetch_quorum_response_rpc(
        [CALL], 2, providers=_pool_of(_w3_ok(1010, 995), _w3_ok(1005, 995), _w3_ok(1000, 995)),
        confirmations=10, now_ts=NOW)
    assert res.ok
    assert res.quorum_achieved == 3
    assert res.anchor.number == 995
    assert res.outliers == ()


def test_response_outlier_is_outvoted():
    liar = _W3(1000, {990: H3}, responder=lambda to, d, b: b"\x02" * 32)
    res = fetch_quorum_response_rpc(
        [CALL], 2, providers=_pool_of(_w3_ok(1000), _w3_ok(1000), liar),
        confirmations=10, now_ts=NOW)
    assert res.ok
    assert res.responses == (b"\x01" * 32,)
    assert res.quorum_achieved == 2
    assert len(res.outliers) == 1
    url, stage, err = res.outliers[0]
    assert url == "https://p2/<redacted>" and stage == "response"


def test_midrun_call_failure_is_outvoted():
    def boom(to, data, block):
        raise ConnectionError("403 Client Error")

    flaky = _W3(1000, {990: H3}, responder=boom)
    res = fetch_quorum_response_rpc(
        [CALL], 2, providers=_pool_of(_w3_ok(1000), _w3_ok(1000), flaky),
        confirmations=10, now_ts=NOW)
    assert res.ok
    assert res.quorum_achieved == 2
    assert res.outliers[0][:2] == ("https://p2/<redacted>", "call")
    assert "403" in res.outliers[0][2]


def test_dead_provider_at_pin_is_outvoted():
    res = fetch_quorum_response_rpc(
        [CALL], 2, providers=_pool_of(_w3_ok(1000), _w3_ok(1000), _DeadW3()),
        confirmations=10, now_ts=NOW)
    assert res.ok
    assert res.quorum_achieved == 2
    assert res.outliers[0][:2] == ("https://p2/<redacted>", "head")


def test_header_outlier_is_outvoted():
    forked = _W3(1000, {990: b"\x22" * 32}, responder=lambda to, d, b: b"\x01" * 32)
    res = fetch_quorum_response_rpc(
        [CALL], 2, providers=_pool_of(_w3_ok(1000), _w3_ok(1000), forked),
        confirmations=10, now_ts=NOW)
    assert res.ok
    assert res.quorum_achieved == 2
    assert res.outliers[0][:2] == ("https://p2/<redacted>", "header")


def test_lagging_head_cannot_drag_the_anchor():
    """Anchor = 2nd-highest head − conf, so a badly lagging third provider
    neither stales the anchor nor blocks the tick — it can't serve the
    (too-new-for-it) anchor block and falls out as an outlier."""
    laggard = _W3(500, {}, responder=lambda to, d, b: b"\x01" * 32)
    res = fetch_quorum_response_rpc(
        [CALL], 2, providers=_pool_of(_w3_ok(1000), _w3_ok(1005), laggard),
        confirmations=10, now_ts=NOW)
    assert res.ok
    assert res.anchor.number == 990              # 2nd-highest (1000) − 10
    assert res.outliers[0][:2] == ("https://p2/<redacted>", "header")


def test_forked_provider_does_not_vote_on_anchor_reuse():
    """A provider outvoted on the HEADER at pin time is on a fork (or lying).
    It can still answer eth_call at the anchor's block number, so a later
    batch reusing the anchor must not let it vote — only the providers whose
    header matched the majority participate again."""
    seen = []

    def forked_responder(to, data, block):
        seen.append(block)
        return b"\x01" * 32

    forked = _W3(1000, {990: b"\x22" * 32}, responder=forked_responder)
    pool = _pool_of(_w3_ok(1000), _w3_ok(1000), forked)
    first = fetch_quorum_response_rpc([CALL], 2, providers=pool,
                                      confirmations=10, now_ts=NOW)
    assert first.ok
    assert first.anchor.participants == ("https://p0/<redacted>", "https://p1/<redacted>")
    seen.clear()

    again = fetch_quorum_response_rpc([CALL], 2, providers=pool, anchor=first.anchor,
                                      now_ts=NOW)
    assert again.ok
    assert again.quorum_achieved == 2
    assert seen == []                                     # never asked
    assert again.outliers[0][:2] == ("https://p2/<redacted>", "header")


def test_call_failure_is_retried_on_anchor_reuse():
    """Call-stage failures are not sticky: a provider that hiccuped on one
    batch (its header DID match at pin) votes again on the next."""
    calls = {"n": 0}

    def flaky_responder(to, data, block):
        calls["n"] += 1
        if calls["n"] == 1:
            raise ConnectionError("403 Client Error")
        return b"\x01" * 32

    flaky = _W3(1000, {990: H3}, responder=flaky_responder)
    pool = _pool_of(_w3_ok(1000), _w3_ok(1000), flaky)
    first = fetch_quorum_response_rpc([CALL], 2, providers=pool,
                                      confirmations=10, now_ts=NOW)
    assert first.ok and first.quorum_achieved == 2
    assert len(first.anchor.participants) == 3

    again = fetch_quorum_response_rpc([CALL], 2, providers=pool, anchor=first.anchor,
                                      now_ts=NOW)
    assert again.ok
    assert again.quorum_achieved == 3
    assert again.outliers == ()


def test_too_few_anchor_headers_at_quorum_three_fails_closed():
    """quorum_number=3 with only two providers able to serve the anchor header
    is a clean call_failed, not an internal error from the mismatch path."""
    cannot_serve = _W3(1000, {}, responder=lambda to, d, b: b"\x01" * 32)
    res = fetch_quorum_response_rpc(
        [CALL], 3, providers=_pool_of(_w3_ok(1000), _w3_ok(1000), cannot_serve),
        confirmations=10, now_ts=NOW)
    assert not res.ok
    assert res.error_code == ERR_CALL_FAILED
    assert "need 3" in res.error_detail["message"]


def test_three_way_response_split_fails_closed():
    w3s = [_W3(1000, {990: H3}, responder=lambda to, d, b, r=bytes([i]): r)
           for i in range(3)]
    res = fetch_quorum_response_rpc([CALL], 2, providers=_pool_of(*w3s),
                                    confirmations=10, now_ts=NOW)
    assert not res.ok
    assert res.error_code == ERR_RESPONSE_MISMATCH


def test_one_vs_one_disagreement_never_tolerated_even_at_quorum_one():
    a = _W3(1000, {990: H3}, responder=lambda to, d, b: b"\x01")
    b_ = _W3(1000, {990: H3}, responder=lambda to, d, b: b"\x02")
    res = fetch_quorum_response_rpc([CALL], 1, providers=_pool_of(a, b_),
                                    confirmations=10, now_ts=NOW)
    assert not res.ok
    assert res.error_code == ERR_RESPONSE_MISMATCH


def test_two_of_three_call_failures_fail_closed():
    def boom(to, data, block):
        raise ConnectionError("node fell over")

    dead1 = _W3(1000, {990: H3}, responder=boom)
    dead2 = _W3(1000, {990: H3}, responder=boom)
    res = fetch_quorum_response_rpc(
        [CALL], 2, providers=_pool_of(_w3_ok(1000), dead1, dead2),
        confirmations=10, now_ts=NOW)
    assert not res.ok
    assert res.error_code == ERR_CALL_FAILED
    assert len(res.outliers) == 2


# ── Uniblock config: URL shape, header auth, third trusted slot ───────


def test_uniblock_url_uses_chain_id_query_param(monkeypatch):
    import config as config_mod

    monkeypatch.setenv("UNIBLOCK_API_KEY", "ub_test_key")
    assert config_mod._uniblock_url("mainnet") == (
        "https://api.uniblock.dev/uni/v1/json-rpc?chainId=1&provider=Chainstack")
    assert config_mod._uniblock_url("base") is None          # no pin → not a member
    monkeypatch.setenv("UNIBLOCK_API_KEY", "")
    monkeypatch.setattr(config_mod, "get_secrets", lambda: {})
    assert config_mod._uniblock_url("mainnet") is None


def _pin(monkeypatch, network, value):
    import config as config_mod
    cfg = dict(config_mod.NETWORKS[network], uniblock_provider=value)
    monkeypatch.setitem(config_mod.NETWORKS, network, cfg)


def test_uniblock_pin_comes_from_config_json(monkeypatch):
    import config as config_mod

    monkeypatch.setenv("UNIBLOCK_API_KEY", "ub_test_key")
    _pin(monkeypatch, "base", "Dwellir")
    assert config_mod.uniblock_provider_for("base") == "Dwellir"
    assert config_mod._uniblock_url("base").endswith("?chainId=8453&provider=Dwellir")


def test_uniblock_pin_env_override_is_per_network(monkeypatch):
    import config as config_mod

    monkeypatch.setenv("UNIBLOCK_API_KEY", "ub_test_key")
    monkeypatch.setenv("UNIBLOCK_PROVIDER_MAINNET", "Dwellir")
    assert config_mod._uniblock_url("mainnet").endswith("&provider=Dwellir")
    # No global knob: base keeps its own (empty → excluded) setting.
    assert config_mod._uniblock_url("base") is None
    # An empty override falls through to config.json, it does not force auto.
    monkeypatch.setenv("UNIBLOCK_PROVIDER_MAINNET", "  ")
    assert config_mod._uniblock_url("mainnet").endswith("&provider=Chainstack")


def test_unpinned_uniblock_is_never_a_trusted_route(monkeypatch):
    """The key is shared across networks, so a network with no pin must not
    pick up an auto-routed Uniblock the moment the key exists — auto-routing
    may go through Alchemy/QuickNode and cast a second vote for one backend."""
    import config as config_mod

    monkeypatch.setenv("UNIBLOCK_API_KEY", "ub_test_key")
    monkeypatch.setenv("ALCHEMY_API_KEY", "alc_test_key")
    monkeypatch.setenv("ETH_NODE_URL_MAINNET", "https://a.quiknode.pro/t")
    _pin(monkeypatch, "mainnet", "")
    assert config_mod._uniblock_url("mainnet") is None
    urls = config_mod.get_trusted_rpc_urls("mainnet")
    assert len(urls) == 2 and not any("uniblock" in u for u in urls)


def test_uniblock_pin_is_case_sensitive(monkeypatch):
    import config as config_mod

    monkeypatch.setenv("UNIBLOCK_API_KEY", "ub_test_key")
    assert config_mod.uniblock_pin_refusal("Chainstack") is None
    why = config_mod.uniblock_pin_refusal("chainstack")
    assert "case-sensitive" in why and "'Chainstack'" in why
    _pin(monkeypatch, "mainnet", "chainstack")
    assert config_mod._uniblock_url("mainnet") is None


def test_uniblock_pin_refuses_upstreams_we_read_directly(monkeypatch):
    import config as config_mod

    monkeypatch.setenv("UNIBLOCK_API_KEY", "ub_test_key")
    for bad in ("Alchemy", "QuickNode"):
        assert "voting twice" in config_mod.uniblock_pin_refusal(bad)
        _pin(monkeypatch, "mainnet", bad)
        assert config_mod._uniblock_url("mainnet") is None


def test_uniblock_pin_unknown_upstream_is_refused():
    import config as config_mod

    assert "not a known Uniblock upstream" in config_mod.uniblock_pin_refusal("Cloudflare")


def test_refused_pin_drops_uniblock_and_pool_stays_two(monkeypatch):
    """A bad pin must fail SAFE: Uniblock leaves the pool (2-of-2 continues),
    it never routes blind through an unknown upstream."""
    import config as config_mod

    monkeypatch.setenv("UNIBLOCK_API_KEY", "ub_test_key")
    monkeypatch.setenv("ALCHEMY_API_KEY", "alc_test_key")
    monkeypatch.setenv("ETH_NODE_URL_MAINNET", "https://a.quiknode.pro/t")
    _pin(monkeypatch, "mainnet", "Alchemy")
    urls = config_mod.get_trusted_rpc_urls("mainnet")
    assert len(urls) == 2
    assert not any("uniblock" in u for u in urls)


def test_uniblock_pin_keeps_header_auth(monkeypatch):
    import config as config_mod

    monkeypatch.setenv("UNIBLOCK_API_KEY", "ub_test_key")
    url = config_mod._uniblock_url("mainnet")
    assert "provider=Chainstack" in url and "ub_test_key" not in url
    assert config_mod.trusted_rpc_headers(url) == {"X-API-KEY": "ub_test_key"}


def test_uniblock_auth_travels_as_header_not_url(monkeypatch):
    import config as config_mod

    monkeypatch.setenv("UNIBLOCK_API_KEY", "ub_test_key")
    url = config_mod._uniblock_url("mainnet")
    assert "ub_test_key" not in url
    assert config_mod.trusted_rpc_headers(url) == {"X-API-KEY": "ub_test_key"}
    assert config_mod.trusted_rpc_headers("https://eth-mainnet.g.alchemy.com/v2/k") is None


def test_trusted_urls_include_uniblock_third(monkeypatch):
    import config as config_mod

    monkeypatch.setenv("ETH_NODE_URL_MAINNET", "https://a.quiknode.pro/t")
    monkeypatch.setenv("ALCHEMY_API_KEY", "alch_key")
    monkeypatch.setenv("UNIBLOCK_API_KEY", "ub_test_key")
    urls = config_mod.get_trusted_rpc_urls("mainnet")
    assert len(urls) == 3
    assert urls[2] == "https://api.uniblock.dev/uni/v1/json-rpc?chainId=1&provider=Chainstack"


def test_pool_passes_uniblock_headers_to_probe(monkeypatch):
    import config as config_mod

    monkeypatch.setenv("UNIBLOCK_API_KEY", "ub_test_key")
    uni = config_mod._uniblock_url("mainnet")            # mainnet carries the pin
    _patch_urls_and_probe(monkeypatch, ["https://a.quiknode.pro/t"])
    seen = {}

    def probing(url, poa=False, headers=None):
        seen[url] = headers
        return _W3(1000, {995: b"\x11" * 32}, responder=lambda to, d, b: b"\x01")

    monkeypatch.setattr(quorum_mod, "probe_web3", probing)
    monkeypatch.setattr(quorum_mod, "get_trusted_rpc_urls",
                        lambda network: ["https://a.quiknode.pro/t", uni])
    pool = build_provider_pool("mainnet")
    assert len(pool.providers) == 2
    assert seen["https://a.quiknode.pro/t"] is None
    assert seen[uni] == {"X-API-KEY": "ub_test_key"}
    assert pool.providers[1].backend == "uniblock.dev"


# ── provider pool: probing, independence, error codes ─────────────────


def _patch_urls_and_probe(monkeypatch, urls, failing=()):
    monkeypatch.setattr(quorum_mod, "get_trusted_rpc_urls", lambda network: urls)

    def fake_probe(url, poa=False):
        if url in failing:
            raise ConnectionError(f"probe failed for {url}")
        return _W3(1000, {995: b"\x11" * 32}, responder=lambda to, d, b: b"\x01")

    monkeypatch.setattr(quorum_mod, "probe_web3", fake_probe)


def test_pool_two_distinct_backends(monkeypatch):
    _patch_urls_and_probe(monkeypatch, [
        "https://neat-tent.base-mainnet.quiknode.pro/token123",
        "https://base-mainnet.g.alchemy.com/v2/keyA",
    ])
    pool = build_provider_pool("base")
    assert len(pool.providers) == 2
    assert pool.providers[0].backend == "quiknode.pro"
    assert pool.providers[1].backend == "alchemy.com"
    assert pool.configured == 2


def test_pool_drops_same_backend_duplicate(monkeypatch):
    """ETH_NODE_URL misconfigured to an Alchemy endpoint must NOT count as a
    second quorum member — same backend agrees with itself by construction."""
    _patch_urls_and_probe(monkeypatch, [
        "https://base-mainnet.g.alchemy.com/v2/keyA",
        "https://base-mainnet.g.alchemy.com/v2/keyB",
    ])
    pool = build_provider_pool("base")
    assert len(pool.providers) == 1
    assert pool.dropped_backends == ("alchemy.com",)


def test_pool_records_probe_failures(monkeypatch):
    _patch_urls_and_probe(monkeypatch,
                          ["https://a.quiknode.pro/t", "https://g.alchemy.com/v2/k"],
                          failing={"https://g.alchemy.com/v2/k"})
    pool = build_provider_pool("base")
    assert len(pool.providers) == 1
    assert len(pool.probe_errors) == 1
    assert "Alchemy" in pool.probe_errors[0]


def test_no_provider_reachable(monkeypatch):
    _patch_urls_and_probe(monkeypatch,
                          ["https://a.quiknode.pro/t", "https://g.alchemy.com/v2/k"],
                          failing={"https://a.quiknode.pro/t", "https://g.alchemy.com/v2/k"})
    res = fetch_quorum_response_rpc([CALL], 2, network="base")
    assert res.error_code == ERR_NO_PROVIDER
    assert "no trusted RPC provider reachable" in res.error_detail["reason"]


def test_insufficient_providers_still_returns_pool_for_reuse(monkeypatch):
    _patch_urls_and_probe(monkeypatch,
                          ["https://a.quiknode.pro/t", "https://g.alchemy.com/v2/k"],
                          failing={"https://g.alchemy.com/v2/k"})
    res = fetch_quorum_response_rpc([CALL], 2, network="base")
    assert res.error_code == ERR_INSUFFICIENT_PROVIDERS
    assert "only one trusted provider reachable" in res.error_detail["reason"]
    assert res.providers is not None and len(res.providers.providers) == 1
    # warn-mode style retry with the degraded pool succeeds at quorum 1
    retry = fetch_quorum_response_rpc([CALL], 1, providers=res.providers,
                                      confirmations=5, now_ts=NOW)
    assert retry.ok and retry.quorum_achieved == 1


def test_same_backend_error_code(monkeypatch):
    _patch_urls_and_probe(monkeypatch, [
        "https://base-mainnet.g.alchemy.com/v2/keyA",
        "https://base-mainnet.g.alchemy.com/v2/keyB",
    ])
    res = fetch_quorum_response_rpc([CALL], 2, network="base")
    assert res.error_code == ERR_SAME_BACKEND
    assert "share one backend (alchemy.com)" in res.error_detail["reason"]


def test_only_one_url_configured(monkeypatch):
    _patch_urls_and_probe(monkeypatch, ["https://a.quiknode.pro/t"])
    res = fetch_quorum_response_rpc([CALL], 2, network="base")
    assert res.error_code == ERR_INSUFFICIENT_PROVIDERS
    assert "no second trusted provider configured" in res.error_detail["reason"]


# ── env knob parsing must never crash a cold start ────────────────────


def test_env_float_parses_valid_value(monkeypatch):
    monkeypatch.setenv("QUORUM_MAX_ANCHOR_AGE_SEC", "120.5")
    assert quorum_mod._env_float("QUORUM_MAX_ANCHOR_AGE_SEC", 900.0) == 120.5


def test_env_float_falls_back_on_empty_and_garbage(monkeypatch):
    monkeypatch.setenv("QUORUM_MAX_ANCHOR_AGE_SEC", "")
    assert quorum_mod._env_float("QUORUM_MAX_ANCHOR_AGE_SEC", 900.0) == 900.0
    monkeypatch.setenv("QUORUM_MAX_ANCHOR_AGE_SEC", "15min")
    assert quorum_mod._env_float("QUORUM_MAX_ANCHOR_AGE_SEC", 900.0) == 900.0
    monkeypatch.delenv("QUORUM_MAX_ANCHOR_AGE_SEC")
    assert quorum_mod._env_float("QUORUM_MAX_ANCHOR_AGE_SEC", 900.0) == 900.0


def test_env_float_rejects_nonfinite_and_nonpositive(monkeypatch):
    """nan/inf parse as floats but would silently disable the age bound
    (nan > max is always False); zero/negative are equally nonsensical."""
    for bad in ("nan", "inf", "-inf", "0", "-5"):
        monkeypatch.setenv("QUORUM_MAX_ANCHOR_AGE_SEC", bad)
        assert quorum_mod._env_float("QUORUM_MAX_ANCHOR_AGE_SEC", 900.0) == 900.0


# ── raise_quorum_error mapping ────────────────────────────────────────


def _failed(code, detail=None):
    return QuorumResult(ok=False, error_code=code, error_detail=detail or {"reason": "r"})


def test_raise_maps_stale_to_stale_error():
    with pytest.raises(QuorumStaleError):
        raise_quorum_error(_failed(ERR_STALE_ANCHOR, {"message": "old", "age_sec": 99}))


def test_raise_maps_mismatches_to_mismatch_error():
    with pytest.raises(QuorumMismatchError):
        raise_quorum_error(_failed(ERR_RESPONSE_MISMATCH, {"message": "m"}))
    with pytest.raises(QuorumMismatchError):
        raise_quorum_error(_failed(ERR_HEADER_MISMATCH, {"message": "m"}))


def test_raise_maps_call_failed_to_call_failed_error():
    with pytest.raises(CallFailedError):
        raise_quorum_error(_failed(ERR_CALL_FAILED, {"message": "boom"}))


def test_raise_maps_provider_errors_to_runtime_error():
    with pytest.raises(RuntimeError, match="r"):
        raise_quorum_error(_failed(ERR_INSUFFICIENT_PROVIDERS))
    with pytest.raises(ValueError, match="successful result"):
        raise_quorum_error(QuorumResult(ok=True))


# ── aave_live: encode / decode halves ─────────────────────────────────


def test_irm_address_call_encodes_selector_and_padded_arg():
    c = irm_address_call(POOL, USDC)
    assert c.to == POOL
    assert c.data.startswith(_SEL["reserve"])
    assert len(c.data) == 2 + 8 + 64          # 0x + selector + one padded word
    assert c.data.lower().endswith(USDC[2:].lower())
    assert c.block is None                     # anchor-relative


def test_decode_irm_address_reads_field_11_checksummed():
    from web3 import Web3

    decoded = decode_irm_address(_reserve_data_bytes(IRM_ADDR.lower()))
    assert decoded == Web3.to_checksum_address(IRM_ADDR)


def test_decode_irm_v30_scales_ray():
    responses = [_uint(_KINK_RAY), _uint(_S1_RAY), _uint(_S2_RAY), _uint(0)]
    irm = decode_irm_v30(responses, IRM_ADDR)
    assert irm.u_kink == pytest.approx(0.92)
    assert irm.slope1 == pytest.approx(0.055)
    assert irm.slope2 == pytest.approx(0.4)
    assert irm.base_rate == 0.0
    assert irm.irm_address == IRM_ADDR


def test_decode_irm_v31_field_order():
    # struct order is (optimalUsageRatio, base, slope1, slope2)
    raw = abi_encode(["uint256"] * 4, [_KINK_RAY, 10**25, _S1_RAY, _S2_RAY])
    irm = decode_irm_v31(raw, IRM_ADDR)
    assert irm.u_kink == pytest.approx(0.92)
    assert irm.base_rate == pytest.approx(0.01)
    assert irm.slope1 == pytest.approx(0.055)
    assert irm.slope2 == pytest.approx(0.4)


def test_u_incept_calls_walk_back_with_explicit_blocks():
    calls, blocks = u_incept_calls(POOL, DP, USDC, anchor_block=100,
                                   hours=3, blocks_per_hour=10)
    assert blocks == [100, 90, 80]
    assert len(calls) == 6
    assert [c.to for c in calls] == [DP, POOL] * 3
    assert [c.block for c in calls] == [100, 100, 90, 90, 80, 80]


def test_u_incept_calls_truncate_below_genesis():
    _, blocks = u_incept_calls(POOL, DP, USDC, anchor_block=15,
                               hours=3, blocks_per_hour=10)
    assert blocks == [15, 5]


def test_decode_u_incept_math_and_raw_samples():
    blocks = [100, 90, 80]
    debt, avail = {100: 80, 90: 60, 80: 40}, {100: 20, 90: 40, 80: 60}
    responses = []
    for b in blocks:
        responses += [_dp_reserve_bytes(debt[b]), _uint(avail[b])]
    res = decode_u_incept(responses, blocks)
    assert isinstance(res, UIncept)
    assert res.head_block == 100
    assert res.samples == ((100, 80, 20), (90, 60, 40), (80, 40, 60))
    assert res.u_incept == pytest.approx((0.8 + 0.6 + 0.4) / 3)


def test_decode_u_incept_skips_zero_denominator():
    blocks = [100, 90]
    responses = [_dp_reserve_bytes(0), _uint(0),        # zero denom — skipped
                 _dp_reserve_bytes(50), _uint(50)]
    res = decode_u_incept(responses, blocks)
    assert res.samples == ((90, 50, 50),)
    assert res.u_incept == pytest.approx(0.5)


def test_decode_u_incept_raises_when_no_valid_sample():
    with pytest.raises(RuntimeError, match="no valid utilization samples"):
        decode_u_incept([_dp_reserve_bytes(0), _uint(0)], [100])


def test_read_irm_params_falls_back_to_v31_on_reverting_getters():
    def run(calls):
        sel = calls[0].data[:10].lower()
        if sel == _SEL["reserve"]:
            return [_reserve_data_bytes(IRM_ADDR)]
        if sel in _V30_SELS:
            raise CallFailedError("execution reverted")
        assert sel == _SEL["irdata"]
        return [abi_encode(["uint256"] * 4, [_KINK_RAY, 0, _S1_RAY, _S2_RAY])]

    irm = read_irm_params(run, POOL, USDC)
    assert irm.u_kink == pytest.approx(0.92)
    assert irm.slope1 == pytest.approx(0.055)
    assert irm.irm_address == IRM_ADDR


def test_read_irm_params_never_swallows_integrity_errors():
    def run(calls):
        sel = calls[0].data[:10].lower()
        if sel == _SEL["reserve"]:
            return [_reserve_data_bytes(IRM_ADDR)]
        raise QuorumMismatchError("providers disagree")

    with pytest.raises(QuorumMismatchError):
        read_irm_params(run, POOL, USDC)


# ── aave_live: single-provider w3 wrappers ────────────────────────────


def test_fetch_u_incept_pins_head_block_and_returns_raw_samples():
    debt = {100: 80, 90: 60, 80: 40}
    avail = {100: 20, 90: 40, 80: 60}
    w3 = _W3(999, responder=_aave_responder(debt, avail))
    res = fetch_u_incept(w3, POOL, DP, USDC, hours=3, blocks_per_hour=10,
                         head_block=100)
    assert res.head_block == 100               # live head 999 ignored
    assert res.samples == ((100, 80, 20), (90, 60, 40), (80, 40, 60))
    assert res.u_incept == pytest.approx((0.8 + 0.6 + 0.4) / 3)


def test_fetch_u_incept_defaults_to_live_head():
    w3 = _W3(50, responder=_aave_responder({50: 10}, {50: 90}))
    res = fetch_u_incept(w3, POOL, DP, USDC, hours=1, blocks_per_hour=10)
    assert res.head_block == 50
    assert res.samples == ((50, 10, 90),)


def test_fetch_irm_params_v30_and_v31_paths():
    w3 = _W3(100, responder=_aave_responder({}, {}))
    irm = fetch_irm_params(w3, POOL, USDC)
    assert irm.u_kink == pytest.approx(0.92)

    w3_31 = _W3(100, responder=_aave_responder({}, {}, v31=True))
    irm31 = fetch_irm_params(w3_31, POOL, USDC)
    assert irm31.slope2 == pytest.approx(0.4)
    assert irm31.irm_address == IRM_ADDR


# ── AaveAdapter.fetch_live_state: modes, end-to-end via real primitive ─


QUIK_URL = "https://neat-tent.eth-mainnet.quiknode.pro/token123"
ALCH_URL = "https://eth-mainnet.g.alchemy.com/v2/keyA"
CONF = confirmations_for("mainnet")
HEAD_A, HEAD_B = 10_000, 10_005
ANCHOR = HEAD_A - CONF                        # min(heads) − confirmations
HOURS, BPH = 12, 300                          # mainnet deployment cadence
M_POOL = AAVE_DEPLOYMENTS["mainnet"]["pool"]
M_DP = AAVE_DEPLOYMENTS["mainnet"]["data_provider"]


def _mainnet_responder(debt_by_block, avail_by_block, **kwargs):
    return _aave_responder(debt_by_block, avail_by_block,
                           pool=M_POOL, dp=M_DP, **kwargs)


def _window(value):
    # The walk's hourly blocks plus the window's far end, which the adapter
    # reads on its own (the walk's oldest sample is an hour short of it).
    return {ANCHOR - h * BPH: value for h in range(HOURS + 1)}


def _live_w3(head, responder):
    hashes = {ANCHOR: b"\x11" * 32}
    timestamps = {ANCHOR: int(time.time()) - 30}
    return _W3(head, hashes, timestamps, responder)


def _adapter():
    return AaveAdapter(network="mainnet", oracle=ORACLE, tenors_days=(30,), market_id=USDC)


def _patch_live_chain(monkeypatch, responder_a, responder_b=None, mode="require",
                      urls=(QUIK_URL, ALCH_URL), failing=()):
    w3s = {QUIK_URL: _live_w3(HEAD_A, responder_a),
           ALCH_URL: _live_w3(HEAD_B, responder_b or responder_a)}
    for extra in urls:                       # a third provider at HEAD_A keeps
        if extra not in w3s:                 # the 2nd-highest head, and so the
            w3s[extra] = _live_w3(HEAD_A, responder_a)   # anchor, unchanged
    monkeypatch.setattr(aave_adapter_mod, "rpc_quorum_mode", lambda *a, **k: mode)
    monkeypatch.setattr(quorum_mod, "get_trusted_rpc_urls", lambda network: list(urls))

    def probe(url, poa=False, headers=None):
        if url in failing:
            raise ConnectionError("probe timeout")
        return w3s[url]

    monkeypatch.setattr(quorum_mod, "probe_web3", probe)


UNI_URL = "https://api.uniblock.dev/uni/v1/json-rpc?chainId=1"


def test_require_mode_three_providers_logs_quorum_ok(monkeypatch, caplog):
    """The adapter's "quorum OK" line is gated on a majority label, not the
    literal 2-of-2 — with Uniblock in the pool the label is 3-of-3."""
    responder = _mainnet_responder(_window(80), _window(20))
    _patch_live_chain(monkeypatch, responder, urls=(QUIK_URL, ALCH_URL, UNI_URL))
    with caplog.at_level("INFO", logger=aave_adapter_mod.logger.name):
        live = _adapter().fetch_live_state()
    assert live.quorum == "3-of-3"
    assert any("quorum 3-of-3 OK" in r.getMessage() for r in caplog.records)


def test_require_mode_two_providers_agree(monkeypatch):
    responder = _mainnet_responder(_window(80), _window(20))
    _patch_live_chain(monkeypatch, responder)
    live = _adapter().fetch_live_state()
    assert live.quorum == "2-of-2"
    assert live.anchor_block == ANCHOR
    assert live.block_hash == "0x" + "11" * 32
    assert live.u_incept == pytest.approx(0.8)
    assert len(live.samples) == HOURS
    assert live.irm.u_kink == pytest.approx(0.92)


def test_require_mode_lying_utilization_fails_closed(monkeypatch):
    lying_avail = dict(_window(20))
    lying_avail[ANCHOR - 3 * BPH] = 21         # one fabricated sample
    _patch_live_chain(monkeypatch,
                      _mainnet_responder(_window(80), _window(20)),
                      _mainnet_responder(_window(80), lying_avail))
    with pytest.raises(QuorumMismatchError) as exc:
        _adapter().fetch_live_state()
    assert exc.value.detail["anchor_block"] == ANCHOR
    assert exc.value.detail["response_primary"] != exc.value.detail["response_secondary"]


def test_require_mode_lying_irm_fails_closed(monkeypatch):
    _patch_live_chain(monkeypatch,
                      _mainnet_responder(_window(80), _window(20)),
                      _mainnet_responder(_window(80), _window(20), s1_ray=_S1_RAY + 1))
    with pytest.raises(QuorumMismatchError):
        _adapter().fetch_live_state()


def test_require_mode_single_provider_fails_closed(monkeypatch):
    responder = _mainnet_responder(_window(80), _window(20))
    _patch_live_chain(monkeypatch, responder, failing={ALCH_URL})
    with pytest.raises(RuntimeError, match="Failing closed"):
        _adapter().fetch_live_state()


def test_warn_mode_single_provider_proceeds_and_notifies(monkeypatch):
    responder = _mainnet_responder(_window(80), _window(20))
    _patch_live_chain(monkeypatch, responder, mode="warn", failing={ALCH_URL})
    notified = []
    monkeypatch.setattr(quorum_reader_mod, "notify_quorum_degraded",
                        lambda network, reason: notified.append((network, reason)))
    live = _adapter().fetch_live_state()
    assert live.quorum.startswith("single:")
    assert live.u_incept == pytest.approx(0.8)
    assert len(notified) == 1 and notified[0][0] == "mainnet"
    assert "only one trusted provider reachable" in notified[0][1]


def test_off_mode_uses_legacy_fallback_ladder(monkeypatch):
    monkeypatch.setattr(aave_adapter_mod, "rpc_quorum_mode", lambda *a, **k: "off")
    head = ANCHOR                              # window keyed off the live head
    w3 = _W3(head, responder=_mainnet_responder(_window(80), _window(20)))
    monkeypatch.setattr(aave_adapter_mod, "make_web3_with_fallback",
                        lambda network, poa=False: w3)
    live = _adapter().fetch_live_state()
    assert live.quorum == "off"
    assert live.anchor_block is None
    assert live.u_incept == pytest.approx(0.8)


def test_v31_irm_fallback_end_to_end(monkeypatch):
    responder = _mainnet_responder(_window(80), _window(20), v31=True)
    _patch_live_chain(monkeypatch, responder)
    live = _adapter().fetch_live_state()
    assert live.quorum == "2-of-2"
    assert live.irm.slope1 == pytest.approx(0.055)


def test_stale_provider_heads_fail_closed(monkeypatch):
    responder = _mainnet_responder(_window(80), _window(20))
    w3s = {QUIK_URL: _W3(HEAD_A, {ANCHOR: b"\x11" * 32},
                         {ANCHOR: int(time.time()) - 3600}, responder),
           ALCH_URL: _W3(HEAD_B, {ANCHOR: b"\x11" * 32},
                         {ANCHOR: int(time.time()) - 3600}, responder)}
    monkeypatch.setattr(aave_adapter_mod, "rpc_quorum_mode", lambda *a, **k: "require")
    monkeypatch.setattr(quorum_mod, "get_trusted_rpc_urls",
                        lambda network: [QUIK_URL, ALCH_URL])
    monkeypatch.setattr(quorum_mod, "probe_web3", lambda url, poa=False: w3s[url])
    with pytest.raises(QuorumStaleError):
        _adapter().fetch_live_state()


def test_out_of_range_u_incept_refuses_to_price(monkeypatch):
    responder = _mainnet_responder(_window(80), _window(20))
    _patch_live_chain(monkeypatch, responder)
    monkeypatch.setattr(
        aave_adapter_mod, "read_u_incept",
        lambda *a, **k: UIncept(u_incept=1.7, samples=((100, 170, 30),), head_block=100),
    )
    with pytest.raises(ValueError, match="outside \\[0,1\\]"):
        _adapter().fetch_live_state()


# ── the batch runs on every participant at the same time ──────────────


def test_batch_runs_on_all_participants_concurrently():
    """Three providers whose eth_call each block until ALL THREE are inside a
    call. Sequential execution would deadlock on the barrier and time out
    (BrokenBarrierError → call failure); the concurrent fan-out passes."""
    import threading
    gate = threading.Barrier(3, timeout=5.0)

    def responder(to, data, block):
        gate.wait()
        return b"\x01" * 32

    w3s = [_W3(1000, {990: H3}, responder=responder) for _ in range(3)]
    res = fetch_quorum_response_rpc([CALL], 2, providers=_pool_of(*w3s),
                                    confirmations=10, now_ts=NOW)
    assert res.ok, res.error_detail
    assert res.quorum_achieved == 3
    assert res.responses == (b"\x01" * 32,)


def test_concurrent_fan_out_keeps_participant_order_in_mismatch_report():
    """A slow first provider must still be named `provider_primary`: the
    mismatch report is positional, so the fan-out returns in pool order."""
    import time as _time

    def slow_a(to, data, block):
        _time.sleep(0.05)
        return b"\x01"

    a = _W3(1000, {995: b"\x11" * 32}, responder=slow_a)
    b_ = _W3(1000, {995: b"\x11" * 32}, responder=lambda to, d, b: b"\x02")
    res = fetch_quorum_response_rpc([CALL], 2, providers=_pool_of(a, b_),
                                    confirmations=5, now_ts=NOW)
    assert not res.ok and res.error_code == ERR_RESPONSE_MISMATCH
    assert res.error_detail["provider_primary"] == "https://p0/<redacted>"
    assert res.error_detail["response_primary"] == "0x01"
    assert res.error_detail["provider_secondary"] == "https://p1/<redacted>"
    assert res.error_detail["response_secondary"] == "0x02"
