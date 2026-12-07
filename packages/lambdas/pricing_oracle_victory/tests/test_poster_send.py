"""output/poster — nonce and fee handling in the send loop.

Same-chain sends are serialized by the one-schedule-per-chain design; these
tests pin the DEFENCE IN DEPTH that makes an accidental overlap (a manual invoke
during a tick, a tx left pending by a previous invocation) self-heal:

  * EIP-1559 type-2 transactions with a tip floor per chain;
  * the nonce is read at "pending";
  * nonce-race send errors are cheap retries, not failed attempts;
  * a receipt that never arrives is REPLACED at the same nonce with a fee bump.

Everything goes through a scripted fake w3 so each branch is exercised exactly.
"""

from __future__ import annotations

import json

import pytest
from hexbytes import HexBytes
from web3 import Web3
from web3.exceptions import TimeExhausted

from output import poster

ORACLE = "0x345Bb29e5031e3097459102b32c458a865cD6B20"
SENDER = "0x75e6754903125d606A544ee30b010b60f5a0Da35"
H = lambda n: HexBytes(bytes([n]) * 32)  # noqa: E731
OK = {"status": 1, "gasUsed": 100_000, "blockNumber": 1}
BASE_FEE = 1_000_000_000          # 1 gwei
TIP_FLOOR_BASE = 10_000_000       # 0.01 gwei from config.json networks.base


class _Call:
    def __init__(self, s, args):
        self.s, self.args = s, args

    def build_transaction(self, d):
        self.s["built"].append(dict(d))
        return {**d, "to": ORACLE, "data": "0x1234", "value": 0, "gas": 200_000}


class _Fns:
    def __init__(self, s):
        self.s = s

    def requiredSignatures(self):
        class _C:
            def call(_self):
                return 1
        return _C()

    def postRiskPremiums(self, *args):
        self.s["post_args"].append(args)
        return _Call(self.s, args)


class _Contract:
    def __init__(self, s):
        self.functions = _Fns(s)


class _Eth:
    def __init__(self, s):
        self.s = s
        self.gas_price = 2 * BASE_FEE
        self.max_priority_fee = 1  # below the floor → floor applies

    def get_transaction_count(self, addr, block="latest"):
        q = self.s["counts"][block]
        return q.pop(0) if len(q) > 1 else q[0]

    def get_block(self, tag):
        return {"baseFeePerGas": BASE_FEE}

    def contract(self, address, abi):
        return _Contract(self.s)

    def send_raw_transaction(self, raw):
        self.s["sent"].append(json.loads(raw))
        r = self.s["send"].pop(0)
        if isinstance(r, Exception):
            raise r
        return r

    def wait_for_transaction_receipt(self, h, timeout):
        r = self.s["wait"].pop(0)
        if isinstance(r, Exception):
            raise r
        return r

    def get_transaction_receipt(self, h):
        return self.s["receipts"].get(bytes(h))


class _W3:
    def __init__(self, s):
        self.eth = _Eth(s)


class _Signer:
    def get_ethereum_address(self):
        return SENDER

    def sign_transaction(self, tx, cid):
        return json.dumps(tx).encode()


@pytest.fixture
def script(monkeypatch):
    s = {"counts": {"latest": [5], "pending": [5]}, "send": [], "wait": [], "receipts": {},
         "sent": [], "built": [], "post_args": []}
    monkeypatch.setattr(poster, "make_web3_with_fallback", lambda net, poa=False: _W3(s))
    monkeypatch.setattr(poster, "_get_signer", lambda: _Signer())
    monkeypatch.setattr(poster, "_assemble_signatures", lambda **kw: [b"sig"])
    monkeypatch.setattr(poster, "_clamp_rate_changes",
                        lambda w3, c, t, u, lo, network, heartbeat_sec=None: (u, lo, False))
    monkeypatch.setattr(poster.time, "sleep", lambda *_: None)
    monkeypatch.setattr(poster.random, "uniform", lambda a, b: 0.0)
    monkeypatch.setattr(poster.watchdog, "remaining_sec", lambda: None)
    return s


def _post(network="base"):
    return poster.post_premiums(ORACLE, [86400, 30 * 86400], [0.01, 0.02], [0.008, 0.015],
                                network=network)


# ── fee model ─────────────────────────────────────────────────────────

def test_type2_fields_and_tip_floor_no_gasprice(script):
    script["send"] = [H(1)]; script["wait"] = [OK]
    r = _post()
    assert r.ok and r.tx_hash == H(1).hex()
    tx = script["sent"][0]
    assert tx["type"] == 2 and "gasPrice" not in tx
    assert tx["maxPriorityFeePerGas"] == TIP_FLOOR_BASE
    assert tx["maxFeePerGas"] == 2 * BASE_FEE + TIP_FLOOR_BASE
    assert tx["chainId"] == 8453 and tx["nonce"] == 5


def test_legacy_gas_flag_keeps_type0(script, monkeypatch):
    monkeypatch.setattr(poster, "legacy_gas_for", lambda net: True)
    script["send"] = [H(1)]; script["wait"] = [OK]
    assert _post().ok
    tx = script["sent"][0]
    assert tx["gasPrice"] == int(2 * BASE_FEE * 1.1) and "maxFeePerGas" not in tx


def test_single_gas_estimate_via_build_transaction(script):
    script["send"] = [H(1)]; script["wait"] = [OK]
    _post()
    assert len(script["built"]) == 1
    assert script["sent"][0]["gas"] == int(200_000 * 1.2)


# ── nonce ─────────────────────────────────────────────────────────────

def test_pending_nonce_is_used_when_a_tx_is_queued_ahead(script):
    script["counts"] = {"latest": [7], "pending": [8]}
    script["send"] = [H(1)]; script["wait"] = [OK]
    assert _post().ok
    assert script["sent"][0]["nonce"] == 8


def test_nonce_too_low_from_a_foreign_tx_rereads_pending(script):
    script["counts"] = {"latest": [5, 6], "pending": [5, 6]}
    script["send"] = [ValueError("nonce too low"), H(1)]; script["wait"] = [OK]
    r = _post()
    assert r.ok
    assert [t["nonce"] for t in script["sent"]] == [5, 6]


def test_nonce_too_low_after_our_own_broadcast_mined_is_success(script):
    # first broadcast at nonce 5 → receipt wait times out (latest still 5, so it
    # is replaced) → the replacement is refused "nonce too low" because our first
    # tx mined in the meantime → found by hash → success, no third send.
    script["counts"] = {"latest": [5], "pending": [5]}
    script["send"] = [H(1), ValueError("nonce too low")]
    script["wait"] = [TimeExhausted()]
    script["receipts"] = {bytes(H(1)): OK}
    r = _post()
    assert r.ok and r.tx_hash == H(1).hex()
    assert len(script["sent"]) == 2


def test_replacement_underpriced_bumps_both_fee_fields_at_the_same_nonce(script):
    script["send"] = [ValueError("replacement transaction underpriced"), H(1)]
    script["wait"] = [OK]
    assert _post().ok
    a, b = script["sent"]
    assert b["nonce"] == a["nonce"]
    assert b["maxFeePerGas"] >= a["maxFeePerGas"] * poster.FEE_BUMP
    assert b["maxPriorityFeePerGas"] >= a["maxPriorityFeePerGas"] * poster.FEE_BUMP


def test_already_known_waits_on_the_local_hash_without_resending(script):
    script["send"] = [ValueError("already known")]
    script["wait"] = [OK]
    r = _post()
    assert r.ok
    assert len(script["sent"]) == 1
    assert r.tx_hash == Web3.keccak(json.dumps(script["sent"][0]).encode()).hex()


def test_cheap_retries_are_capped_and_do_not_loop_forever(script):
    script["send"] = [ValueError("nonce too low")] * 20
    r = _post()
    assert not r.ok
    assert "All 3 attempts failed" in r.error_reason and "nonce race" in r.error_reason


# ── receipt timeout: replace, do not queue ────────────────────────────

def test_receipt_timeout_replaces_at_the_same_nonce_with_the_same_observation(script):
    script["send"] = [H(1), H(2)]
    script["wait"] = [TimeExhausted(), OK]
    r = _post()
    assert r.ok and r.tx_hash == H(2).hex()
    a, b = script["sent"]
    assert b["nonce"] == a["nonce"] == 5
    assert b["maxFeePerGas"] >= a["maxFeePerGas"] * poster.FEE_BUMP
    assert b["gas"] == a["gas"]                       # estimate reused, not re-run
    observed = [args[3] for args in script["post_args"]]
    assert observed[0] == observed[1], "retries must re-sign the SAME observation"


def test_receipt_timeout_then_nonce_taken_by_another_sender_starts_over(script):
    script["counts"] = {"latest": [5, 6], "pending": [5, 6]}
    script["send"] = [H(1), H(2)]
    script["wait"] = [TimeExhausted(), OK]
    # no receipt for H(1): it was NOT ours that consumed nonce 5
    r = _post()
    assert r.ok and r.tx_hash == H(2).hex()
    a, b = script["sent"]
    assert (a["nonce"], b["nonce"]) == (5, 6)
    assert b["maxFeePerGas"] == 2 * BASE_FEE + TIP_FLOOR_BASE   # market fees, not a bump


def test_receipt_timeout_then_mined_late_is_success(script):
    script["counts"] = {"latest": [5, 6], "pending": [5, 6]}
    script["send"] = [H(1)]
    script["wait"] = [TimeExhausted()]
    script["receipts"] = {bytes(H(1)): OK}
    r = _post()
    assert r.ok and r.tx_hash == H(1).hex()
    assert len(script["sent"]) == 1


def test_replacements_are_capped(script):
    script["send"] = [H(1), H(2), H(3), H(4), H(5)]
    script["wait"] = [TimeExhausted()] * 5
    r = _post()
    assert not r.ok
    assert "fee bumps" in r.error_reason or "All 3 attempts failed" in r.error_reason


def test_a_replacement_over_the_fee_cap_aborts_cleanly(script, monkeypatch):
    # 2× lets the fresh bid (2·base + tip) through; the +12.5% replacement does not.
    monkeypatch.setattr(poster, "MAX_FEE_BASE_MULT", 2)
    script["send"] = [H(1)]
    script["wait"] = [TimeExhausted()]
    r = _post()
    assert not r.ok
    assert "exceeds cap" in r.error_reason and H(1).hex() in r.error_reason


# ── budget ────────────────────────────────────────────────────────────

def test_budget_check_runs_before_a_cheap_retry(script, monkeypatch):
    budgets = iter([500.0, 10.0])
    monkeypatch.setattr(poster.watchdog, "remaining_sec", lambda: next(budgets))
    script["send"] = [ValueError("nonce too low")]
    r = _post()
    assert not r.ok
    assert "aborting before attempt" in r.error_reason
    assert len(script["sent"]) == 1


def test_the_jitter_fits_inside_the_budget_margin():
    from monitoring.watchdog import GRACE_SEC

    assert poster.BUDGET_MARGIN_SEC > GRACE_SEC + poster.NONCE_JITTER_SEC[1]
