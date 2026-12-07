"""The low-balance Slack alert must not fire on every tick while the condition persists.

A signer below threshold is a human-action condition that lasts hours; the check runs
every tick and once per market. Without a cooldown that is ~100 identical pings/day.
The contract under test: a sustained breach pings once per cooldown window per network,
recovery clears the state (the next breach pings immediately), and networks are
independent.
"""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest
from web3 import Web3

from output import poster


SIGNER = "0x75e6754903125d606A544ee30b010b60f5a0Da35"


def _w3_with_balance(eth: float) -> MagicMock:
    w3 = MagicMock()
    w3.eth.get_balance.return_value = Web3.to_wei(eth, "ether")
    return w3


@pytest.fixture(autouse=True)
def _fresh_state(monkeypatch):
    monkeypatch.setattr(poster, "_last_balance_alert_monotonic", {})
    # Pin thresholds so the test is independent of config.json edits.
    monkeypatch.setattr(poster, "min_signer_balance_for", lambda network: 0.1)


def test_sustained_breach_pings_once_per_cooldown(monkeypatch):
    pings = []
    monkeypatch.setattr(poster, "notify_low_balance", lambda **kw: pings.append(kw))
    clock = {"t": 1000.0}
    monkeypatch.setattr(poster.time, "monotonic", lambda: clock["t"])

    w3 = _w3_with_balance(0.0999)
    poster._check_and_alert_balance(w3, SIGNER, network="mainnet")
    assert len(pings) == 1  # first breach pings immediately

    for _ in range(10):  # every tick inside the window is suppressed
        clock["t"] += 900.0
        poster._check_and_alert_balance(w3, SIGNER, network="mainnet")
    assert len(pings) == 1

    clock["t"] += poster.BALANCE_ALERT_COOLDOWN_SEC  # window elapsed → heartbeat re-ping
    poster._check_and_alert_balance(w3, SIGNER, network="mainnet")
    assert len(pings) == 2


def test_recovery_resets_so_next_breach_pings_immediately(monkeypatch):
    pings = []
    monkeypatch.setattr(poster, "notify_low_balance", lambda **kw: pings.append(kw))
    clock = {"t": 1000.0}
    monkeypatch.setattr(poster.time, "monotonic", lambda: clock["t"])

    poster._check_and_alert_balance(_w3_with_balance(0.0999), SIGNER, network="mainnet")
    assert len(pings) == 1

    clock["t"] += 900.0  # top-up lands: above threshold clears the state
    poster._check_and_alert_balance(_w3_with_balance(0.2), SIGNER, network="mainnet")

    clock["t"] += 900.0  # a fresh breach long before the old window would have expired
    poster._check_and_alert_balance(_w3_with_balance(0.05), SIGNER, network="mainnet")
    assert len(pings) == 2


def test_cooldown_is_per_network(monkeypatch):
    pings = []
    monkeypatch.setattr(poster, "notify_low_balance", lambda **kw: pings.append(kw))
    monkeypatch.setattr(poster.time, "monotonic", lambda: 1000.0)

    w3 = _w3_with_balance(0.0999)
    poster._check_and_alert_balance(w3, SIGNER, network="mainnet")
    poster._check_and_alert_balance(w3, SIGNER, network="base")
    assert [p["chain"] for p in pings] == ["mainnet", "base"]
