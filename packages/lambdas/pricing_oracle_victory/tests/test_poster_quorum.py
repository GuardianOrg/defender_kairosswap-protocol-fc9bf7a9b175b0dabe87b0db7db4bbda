"""Post-path RPC-quorum tests for the drift gate and the rate-limit clamp.

The gate (`read_oracle_state`) and the clamp (`_clamp_rate_changes`) read the
oracle's stored premiums and circuit-breaker config off the destination chain.
Those reads decide *whether* and *what* to post, so a single lying provider on
the post side can:

  * fabricate "stored already equals your target, updated just now" to defeat
    both the drift and heartbeat triggers and silently SUPPRESS posts; or
  * report a fake low `prev` to walk the posted value DOWN one clamp-step/post.

Routing both reads through the RPC quorum removes the single-provider trust: a
lie now collapses into a two-provider mismatch, which — because the post path
FAILS OPEN — routes to the safe default (bootstrap → post / leave unclamped and
let the contract's own clamp arbitrate), never to a trusted bad value.

Fakes mirror tests/test_quorum.py: two independent trusted providers whose
eth_calls we control per-provider, run through the REAL quorum primitive.
"""

import time

import pytest
from eth_abi import decode as abi_decode
from eth_abi import encode as abi_encode

import data.quorum as quorum_mod
import output.poster as poster_mod
from config import confirmations_for
from data.quorum import Provider, ProviderPool
from output.poster import (
    _clamp_rate_changes,
    _decode_revert,
    _handle_decoded_revert,
    _page_if_rate_change_too_large,
    _recover_mined_revert_reason,
    _selector,
    read_oracle_state,
)
from tests.helpers import serve_aggregate3


def _make_exc(hex_blob: str) -> Exception:
    """Mimic web3.py wrapping revert data inside an Exception's args."""
    return Exception(hex_blob, hex_blob)

NET = "base"
ORACLE = "0x" + "ab" * 20
WAD = 10**18
MAX_CHANGE = WAD // 100    # 1%
MAX_AGE = 24 * 60 * 60     # 24h
MIN_BOUND = 0
MAX_BOUND = WAD // 10      # 10%

CONF = confirmations_for(NET)
HEAD_A, HEAD_B = 5000, 5003
ANCHOR = HEAD_A - CONF

QUIK_URL = "https://neat.base-mainnet.quiknode.pro/token123"
ALCH_URL = "https://base-mainnet.g.alchemy.com/v2/keyA"

_SEL_RISK = poster_mod._SEL_RISK_PREMIUMS.lower()
_SEL_MAXCHG = poster_mod._SEL_MAX_RATE_CHANGE_WAD.lower()
_SEL_MAXAGE = poster_mod._SEL_MAX_AGE_SEC.lower()
_SEL_MINB = poster_mod._SEL_MIN_RATE_BOUND_WAD.lower()
_SEL_MAXB = poster_mod._SEL_MAX_RATE_BOUND_WAD.lower()


# ── Fakes ─────────────────────────────────────────────────────────────

class _Eth:
    def __init__(self, head, responder):
        self.block_number = head
        self._responder = responder

    def get_block(self, n):
        return {"hash": b"\x11" * 32, "timestamp": int(time.time()) - 30}

    def call(self, tx, block_identifier=None):
        return serve_aggregate3(self._responder, tx["to"], tx["data"], block_identifier)


class _W3:
    def __init__(self, head, responder):
        self.eth = _Eth(head, responder)


def _oracle_responder(premiums, *, max_change=MAX_CHANGE, max_age=MAX_AGE,
                      min_bound=MIN_BOUND, max_bound=MAX_BOUND):
    """Route the oracle's view getters. `premiums` maps tenor-seconds →
    (upRate, loRate, updatedAt); the config getters are constant."""
    def respond(to, data, block):
        assert to.lower() == ORACLE.lower(), f"unexpected call to {to}"
        sel = data[:10].lower()
        if sel == _SEL_RISK:
            (tenor,) = abi_decode(["uint256"], bytes.fromhex(data[10:]))
            up, lo, ts = premiums[tenor]
            return abi_encode(["int256", "int256", "uint256"], [up, lo, ts])
        if sel == _SEL_MAXCHG:
            return abi_encode(["uint256"], [max_change])
        if sel == _SEL_MAXAGE:
            return abi_encode(["uint256"], [max_age])
        if sel == _SEL_MINB:
            return abi_encode(["int256"], [min_bound])
        if sel == _SEL_MAXB:
            return abi_encode(["int256"], [max_bound])
        raise AssertionError(f"unexpected selector {sel}")
    return respond


def _patch(monkeypatch, responder_a, responder_b=None, *, mode="require",
           urls=(QUIK_URL, ALCH_URL)):
    w3s = {QUIK_URL: _W3(HEAD_A, responder_a),
           ALCH_URL: _W3(HEAD_B, responder_b or responder_a)}
    monkeypatch.setattr(poster_mod, "rpc_quorum_mode", lambda *a, **k: mode)
    monkeypatch.setattr(quorum_mod, "get_trusted_rpc_urls", lambda network: list(urls))
    monkeypatch.setattr(quorum_mod, "probe_web3", lambda url, poa=False: w3s[url])


TENOR_D = 30
TENOR_S = TENOR_D * 86400


# ── Gate happy path: two providers agree → stored decoded, anchor clock ──

def test_gate_two_providers_agree_returns_stored(monkeypatch):
    prev = 5 * WAD // 100
    updated = int(time.time()) - 3600
    resp = _oracle_responder({TENOR_S: (prev, prev, updated)})
    _patch(monkeypatch, resp)
    stored, now_ts, bounds = read_oracle_state(ORACLE, [TENOR_D], network=NET, live=True)
    assert stored == {TENOR_D: (prev / WAD, prev / WAD, updated)}
    # The absolute bounds ride in the same cross-checked batch, as APY floats.
    assert bounds == (MIN_BOUND / WAD, MAX_BOUND / WAD)
    # now_ts is the cross-checked pinned-anchor clock, not a single-provider head.
    assert now_ts == pytest.approx(int(time.time()) - 30, abs=5)


# ── Vector 1: a lying provider cannot fabricate a "no-op" stored state ──

def test_gate_lying_provider_fails_open_to_bootstrap(monkeypatch):
    # honest: never posted (updated_at 0 → bootstrap). liar: "already == target,
    # updated just now" (would defeat drift + heartbeat under single-provider).
    honest = _oracle_responder({TENOR_S: (0, 0, 0)})
    liar = _oracle_responder({TENOR_S: (3 * WAD // 100, 3 * WAD // 100, int(time.time()))})
    _patch(monkeypatch, honest, liar)
    stored, _, _ = read_oracle_state(ORACLE, [TENOR_D], network=NET, live=True)
    # Mismatch → fail open → empty stored → the gate bootstraps → posts. The
    # lie never becomes a trusted "nothing changed" state.
    assert stored == {}


def test_gate_single_provider_require_fails_open(monkeypatch):
    resp = _oracle_responder({TENOR_S: (5 * WAD // 100, 5 * WAD // 100, int(time.time()) - 60)})
    _patch(monkeypatch, resp, urls=(QUIK_URL,))  # only one trusted provider
    stored, _, _ = read_oracle_state(ORACLE, [TENOR_D], network=NET, live=True)
    # require + can't cross-check → don't trust the lone provider → fail open.
    assert stored == {}


def test_gate_single_provider_warn_still_fails_open(monkeypatch):
    prev = 5 * WAD // 100
    updated = int(time.time()) - 60
    resp = _oracle_responder({TENOR_S: (prev, prev, updated)})
    _patch(monkeypatch, resp, mode="warn", urls=(QUIK_URL,))
    stored, _, _ = read_oracle_state(ORACLE, [TENOR_D], network=NET, live=True)
    # Caller type outranks mode: warn's 1-of-1 tolerance is for callers with no
    # alternative (pricing reads). The gate read declared a safe default
    # (fail_open), and an unverifiable lone answer is never better than it — a
    # lying provider must not steer the post decision in ANY mode.
    assert stored == {}


# ── Clamp happy path: two providers agree, fresh prev → clamp applies ──

def test_clamp_two_providers_agree_clamps_to_cap(monkeypatch):
    prev = 5 * WAD // 100
    target = 9 * WAD // 100           # jump of 4% ≫ 1% cap
    resp = _oracle_responder({TENOR_S: (prev, prev, int(time.time()) - 100)})
    _patch(monkeypatch, resp)
    up, lo, degraded = _clamp_rate_changes(_W3(HEAD_A, resp), _contract(), [TENOR_S],
                                            [target], [target], network=NET)
    assert up == [prev + MAX_CHANGE]  # clamped to prev + cap
    assert lo == [prev + MAX_CHANGE]
    assert degraded is False  # both providers agreed → verified rail, not degraded


# ── Vector 2: a lying provider cannot ratchet the value down via a fake prev ──

def test_clamp_lying_prev_fails_open_unclamped(monkeypatch):
    real_prev = 5 * WAD // 100
    target = 9 * WAD // 100
    fake_low = real_prev - 2 * MAX_CHANGE
    honest = _oracle_responder({TENOR_S: (real_prev, real_prev, int(time.time()) - 100)})
    liar = _oracle_responder({TENOR_S: (fake_low, fake_low, int(time.time()) - 100)})
    _patch(monkeypatch, honest, liar)
    up, lo, degraded = _clamp_rate_changes(_W3(HEAD_A, honest), _contract(), [TENOR_S],
                                            [target], [target], network=NET)
    # Mismatch → fail open → targets returned UNCLAMPED; the contract's own
    # clamp (against the real on-chain prev) is the backstop, never the fake prev.
    assert up == [target]
    assert lo == [target]
    # …and the tick is flagged degraded so a resulting RateChangeTooLarge bounce
    # pages as suppression, not a routine cadence race.
    assert degraded is True


def test_clamp_single_provider_require_fails_open_unclamped(monkeypatch):
    prev = 5 * WAD // 100
    target = 9 * WAD // 100
    resp = _oracle_responder({TENOR_S: (prev, prev, int(time.time()) - 100)})
    _patch(monkeypatch, resp, urls=(QUIK_URL,))
    up, lo, degraded = _clamp_rate_changes(_W3(HEAD_A, resp), _contract(), [TENOR_S],
                                            [target], [target], network=NET)
    assert up == [target] and lo == [target]
    assert degraded is True  # single provider in `require` → no rail → degraded


class _Contract:
    address = ORACLE


def _contract():
    return _Contract()


# ── The frozen-quote bounce pages loudly (Moment 2: the on-chain rejection) ──
#
# Failing the clamp open is safe for *value* but not for *liveness*: on a genuine
# >cap move an unclamped post reverts `RateChangeTooLarge` and never lands, and a
# single lying provider can force that every tick to hold the quote frozen. The
# generic degrade page can't distinguish that from a harmless blip, so the
# ground-truth signal — the on-chain rejection — must page on its own, and say
# whether the clamp was degraded (suppression) or not (genuine cadence/regime).

# `_decode_revert` returns "Name(arg, ...)", never the bare name, so the wiring
# tests feed that realistic form — a bare-name match would silently never fire.
RCTL = "RateChangeTooLarge(115000000000000000, 100000000000000000, 5000000000000000, 1778192551)"
UTF = "UpdateTooFrequent(1778192551, 14400)"


def test_rate_change_too_large_pages_and_flags_suppression(monkeypatch):
    calls = []
    monkeypatch.setattr(poster_mod, "notify_post_rejected", lambda **kw: calls.append(kw))
    res = _handle_decoded_revert(
        RCTL, network=NET, contract_address=ORACLE, clamp_degraded=True,
    )
    assert res.tx_hash is None and RCTL in res.error_reason
    assert len(calls) == 1
    assert calls[0] == {
        "network": NET, "contract_address": ORACLE,
        "revert": RCTL, "clamp_degraded": True,
    }


def test_rate_change_too_large_pages_even_when_clamp_verified(monkeypatch):
    # A bounce with a verified rail is still a frozen quote worth paging — just
    # not the suppression variant.
    calls = []
    monkeypatch.setattr(poster_mod, "notify_post_rejected", lambda **kw: calls.append(kw))
    _handle_decoded_revert(
        RCTL, network=NET, contract_address=ORACLE, clamp_degraded=False,
    )
    assert len(calls) == 1 and calls[0]["clamp_degraded"] is False


def test_rate_change_too_large_pages_on_malformed_payload(monkeypatch):
    # `_decode_revert` degrades to "Name(<malformed payload>)" on a short blob;
    # the name-prefix match must still fire.
    calls = []
    monkeypatch.setattr(poster_mod, "notify_post_rejected", lambda **kw: calls.append(kw))
    _handle_decoded_revert(
        "RateChangeTooLarge(<malformed payload>)",
        network=NET, contract_address=ORACLE, clamp_degraded=True,
    )
    assert len(calls) == 1


def test_rate_change_too_large_end_to_end_from_decode(monkeypatch):
    # Guard the real path: a genuine revert blob → `_decode_revert` → the handler.
    # A bare-name equality check would pass every unit test above yet never fire
    # here, so this is the test that actually pins the bug the bots caught.
    calls = []
    monkeypatch.setattr(poster_mod, "notify_post_rejected", lambda **kw: calls.append(kw))
    raw = (
        _selector("RateChangeTooLarge(uint256,int256,int256,uint256)")
        + "00" * (32 * 4)  # four zero-words: valid, fully-decodable payload
    )
    decoded = _decode_revert(_make_exc(raw))
    assert decoded is not None and decoded.startswith("RateChangeTooLarge(")
    _handle_decoded_revert(decoded, network=NET, contract_address=ORACLE, clamp_degraded=True)
    assert len(calls) == 1


def test_benign_revert_does_not_page(monkeypatch):
    # A cadence race (`UpdateTooFrequent`) is expected and must NOT page.
    calls = []
    monkeypatch.setattr(poster_mod, "notify_post_rejected", lambda **kw: calls.append(kw))
    res = _handle_decoded_revert(
        UTF, network=NET, contract_address=ORACLE, clamp_degraded=True,
    )
    assert calls == []
    assert UTF in res.error_reason


def test_page_failure_never_masks_the_result(monkeypatch):
    # A dead Slack webhook must not turn a terminal revert into an exception.
    def _boom(**_kw):
        raise RuntimeError("slack down")

    monkeypatch.setattr(poster_mod, "notify_post_rejected", _boom)
    res = _handle_decoded_revert(
        RCTL, network=NET, contract_address=ORACLE, clamp_degraded=True,
    )
    assert RCTL in res.error_reason


# ── The mined-but-reverted path (receipt status==0) pages too ──
#
# Gas estimation can pass and the tx still revert at mine-time under a state race
# (a competing post moved prev/updatedAt/nonce). That path carries no revert
# reason, so we replay the call pinned to the mined block to recover it, then
# route it through the same suppression page — else a mine-time RateChangeTooLarge
# goes undetected despite the alerting.

class _RevertingCall:
    """Stub web3 ContractFunction whose .call() raises the given revert blob."""
    def __init__(self, raw_hex):
        self._raw = raw_hex

    def call(self, _tx=None, block_identifier=None):
        raise _make_exc(self._raw)


class _CleanCall:
    """Replay no longer reverts (state moved) → reason unrecoverable."""
    def call(self, _tx=None, block_identifier=None):
        return b""


def test_recover_mined_revert_reason_decodes_replayed_revert():
    raw = _selector("RateChangeTooLarge(uint256,int256,int256,uint256)") + "00" * (32 * 4)
    reason = _recover_mined_revert_reason(_RevertingCall(raw), "0xsender", 5000)
    assert reason is not None and reason.startswith("RateChangeTooLarge(")


def test_recover_mined_revert_reason_none_when_replay_does_not_revert():
    assert _recover_mined_revert_reason(_CleanCall(), "0xsender", 5000) is None


def test_mined_rate_change_too_large_is_recovered_and_pages(monkeypatch):
    # End-to-end for the status==0 path: replay → recover → page.
    calls = []
    monkeypatch.setattr(poster_mod, "notify_post_rejected", lambda **kw: calls.append(kw))
    raw = _selector("RateChangeTooLarge(uint256,int256,int256,uint256)") + "00" * (32 * 4)
    reason = _recover_mined_revert_reason(_RevertingCall(raw), "0xsender", 5000)
    _page_if_rate_change_too_large(
        reason, network=NET, contract_address=ORACLE, clamp_degraded=False,
    )
    assert len(calls) == 1 and calls[0]["clamp_degraded"] is False


def test_unrecoverable_mined_reason_does_not_page(monkeypatch):
    # None (replay couldn't reproduce) must NOT page — we can't confirm suppression.
    calls = []
    monkeypatch.setattr(poster_mod, "notify_post_rejected", lambda **kw: calls.append(kw))
    _page_if_rate_change_too_large(
        None, network=NET, contract_address=ORACLE, clamp_degraded=True,
    )
    assert calls == []
