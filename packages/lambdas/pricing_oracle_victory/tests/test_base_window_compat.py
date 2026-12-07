"""The window each tenor is priced off ≡ the window of the ring its market strikes on.

Two repos hold the two halves and nothing else connects them: the market rows
(`packages/hardhat/tasks/prodMarkets.config.ts`) choose a base-rate wrapper, and
so a ring with a `twarWindowSec`; the schedule entries (`deploy/schedules.*.json`)
choose the window the lambda prices that tenor off. Moving a market to another
ring without moving its entry prices the premium off a different stretch of
history than the baseRate it is added to — silently, and on every tick.

The join is the chain's own: a market's premium wrapper names the RiskRateOracle
and tenor it reads, which is the (entry, tenor) that prices it.
"""

import json
import re
from pathlib import Path

import pytest

import schedules
from handler import _build_adapter, _resolve_entry

HARDHAT = Path(__file__).resolve().parents[3] / "hardhat"
DEPLOYMENTS = HARDHAT / "deployments" / "mainnet"
PROD_MARKETS = HARDHAT / "tasks" / "prodMarkets.config.ts"
SCHEDULES = sorted((Path(__file__).resolve().parent.parent / "deploy").glob("schedules.*.json"))

_PREMIUM_TENOR_ARG, _PREMIUM_ORACLE_ARG = 1, 2   # UpgradableSidedPremiumOracle(isUpper, tenorSec, oracle, owner)
_WRAPPER_DOWNSTREAM_ARG = 2                      # UpgradableTenorRateOracle(tenor, convention, downstream, owner)
_RING_WINDOW_ARG = 2                             # IndexBaseRateV1(source, minimum, twarWindowSec, …)


def _deployment(name: str) -> dict:
    f = DEPLOYMENTS / f"{name}.json"
    assert f.is_file(), f"{name}: no mainnet deployment artifact"
    return json.loads(f.read_text())


def _ring_window_sec(address: str) -> int:
    """Follow a base-rate wrapper's downstream to the IndexBaseRateV1 ring it reads —
    through a RawIndexBaseRateV1 view (a one-arg constructor over the ring) if present."""
    by_addr = {json.loads(f.read_text())["address"].lower(): f
               for f in DEPLOYMENTS.glob("*IndexBaseRateV1_*.json")}
    f = by_addr.get(address.lower())
    assert f is not None, f"no mainnet IndexBaseRateV1 artifact at {address}"
    args = json.loads(f.read_text())["args"]
    if len(args) == 1:                           # RawIndexBaseRateV1(ring)
        return _ring_window_sec(args[0])
    return int(args[_RING_WINDOW_ARG])


def _mainnet_market_rows() -> list[tuple[str, str, str]]:
    """(market id, baseSwapRateOracle, fixedRiskPremiumOracle) per mainnet row on an
    Aave reference — the only rows the Aave utilization entries below can price. Rows
    on other references (Morpho) strike on rings this file does not walk."""
    if not PROD_MARKETS.is_file() or not DEPLOYMENTS.is_dir():
        pytest.skip("hardhat market config / deployments not present")
    text = PROD_MARKETS.read_text()
    start = text.find("[chains.mainnet.id]: [")
    assert start >= 0, "mainnet block not found in prodMarkets.config.ts"
    rows = re.findall(
        r'id:\s*"([^"]+)"[^{}]*?referenceRateOracle:\s*"([^"]+)"[^{}]*?'
        r'baseSwapRateOracle:\s*"([^"]+)"[^{}]*?fixedRiskPremiumOracle:\s*"([^"]+)"',
        text[start:])
    rows = [(mid, base, premium) for mid, ref, base, premium in rows if "aave" in ref.lower()]
    assert rows, "no mainnet market rows parsed"
    return rows


def _utilization_entries() -> dict:
    """{RiskRateOracle address: [(schedule file, adapter)]} for the mainnet
    utilization-engine entries. The 1d signal engine owns its window elsewhere."""
    out: dict = {}
    for f in SCHEDULES:
        for ch in schedules.chains(schedules.load(f)):
            if ch["network"] != "mainnet":
                continue
            for raw in ch["entries"]:
                e = _resolve_entry("mainnet", raw)
                if e["market"] == "aave" and e["engine"] == "util_bucket":
                    out.setdefault(e["oracle"].lower(), []).append((f.name, _build_adapter(e)))
    return out


def test_every_tenor_is_priced_off_its_markets_ring_window():
    entries = _utilization_entries()
    checked = 0
    for market_id, base_wrapper, premium_wrapper in _mainnet_market_rows():
        premium = _deployment(premium_wrapper)["args"]
        tenor_days = int(premium[_PREMIUM_TENOR_ARG]) // 86400
        ring_sec = _ring_window_sec(_deployment(base_wrapper)["args"][_WRAPPER_DOWNSTREAM_ARG])
        for fname, adapter in entries.get(premium[_PREMIUM_ORACLE_ARG].lower(), []):
            checked += 1
            assert adapter.window_hours(tenor_days) * 3600 == ring_sec, (
                f"{market_id}: strikes on a {ring_sec // 3600}h ring ({base_wrapper}) but "
                f"{fname} → {adapter.name} prices {tenor_days}d off a "
                f"{adapter.window_hours(tenor_days)}h window. Set baseWindowHours"
                f'["{tenor_days}"] = {ring_sec // 3600} on that entry (or drop it if the '
                "ring is the 12h default)"
            )
    assert checked, "no mainnet market row matched a scheduled utilization entry"


def test_every_tenor_cancels_the_lag_of_its_markets_ring():
    """The same join, for the ring whose reading the premium cancels through the
    `ring` shift (`strikeErrorOracles`): a mainnet market row names its base-rate
    wrapper, and the entry that prices that (oracle, tenor) must map the tenor to
    THAT wrapper. An entry with no map fails here too: an unmapped live market
    posts the ring's lag into its all-in rate, which the shift exists to close,
    and the 1d signal engine owns its ring elsewhere.
    Moving a market to another ring without moving its map entry is caught the
    same way (the lambda also refuses the tick at runtime when the ring's window
    and `baseWindowHours` disagree)."""
    entries = _utilization_entries()
    checked = 0
    for market_id, base_wrapper, premium_wrapper in _mainnet_market_rows():
        premium = _deployment(premium_wrapper)["args"]
        tenor_days = int(premium[_PREMIUM_TENOR_ARG]) // 86400
        wrapper_addr = _deployment(base_wrapper)["address"].lower()
        for fname, adapter in entries.get(premium[_PREMIUM_ORACLE_ARG].lower(), []):
            checked += 1
            mapped = adapter.strike_error_oracle(tenor_days)
            assert mapped is not None, (
                f"{market_id}: strikes on {base_wrapper} but {fname} → {adapter.name} "
                f"cancels no ring lag for {tenor_days}d. Set strikeErrorOracles"
                f'["{tenor_days}"] = "{_deployment(base_wrapper)["address"]}" on that entry'
            )
            assert mapped.lower() == wrapper_addr, (
                f"{market_id}: strikes on {base_wrapper} ({wrapper_addr}) but {fname} → "
                f"{adapter.name} shifts {tenor_days}d by the lag of {mapped}. Point "
                f'strikeErrorOracles["{tenor_days}"] at the market row\'s wrapper'
            )
    assert checked, "no mainnet market row matched a scheduled utilization entry"
