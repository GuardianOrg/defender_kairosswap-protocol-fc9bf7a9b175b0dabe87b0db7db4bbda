"""Suite-wide environment.

The shipped schedules carry inventoryLean blocks on mainnet, and an entry with a
lean (or a gate) refuses to build without SWAP_CORE_<NET>, the one SwapCore
proxy per chain that the deployed lambda has in its environment. Give the suite
the same so every test that resolves deploy/schedules.*.json through the
handler sees what the lambda sees. Tests that check the refusal delete the
variable themselves.
"""

import os

import pytest

# Mainnet SwapCore proxy (packages/hardhat/deployments/mainnet/SwapCore.json).
SWAP_CORE_MAINNET = "0x8d271F5196Dd19E9C4A117ff8053285134582895"


@pytest.fixture(autouse=True)
def _swap_core_mainnet(monkeypatch):
    if not os.environ.get("SWAP_CORE_MAINNET"):
        monkeypatch.setenv("SWAP_CORE_MAINNET", SWAP_CORE_MAINNET)
