"""deploy/schedules.<env>.json — the validator and emitters deploy.sh relies on."""

from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest

import schedules

DEPLOY = Path(__file__).resolve().parent.parent / "deploy"
BASE = "0x345Bb29e5031e3097459102b32c458a865cD6B20"
MAIN = "0x9D2AB2720A374399AE922AFfBc075f6d0ceAB945"


def _doc(**chains):
    return {"defaults": {"schedule": "rate(15 minutes)"}, "chains": chains}


def _entry(model="aaveUsdcBorrow", addr=BASE, tenors=(1, 30, 60, 90, 180, 365), **kw):
    return {"riskPremiumContract": addr, "modelKey": model, "tenors": list(tenors), **kw}


# ── the shipped files ─────────────────────────────────────────────────

@pytest.mark.parametrize("env", ["dev", "prod"])
def test_the_shipped_schedule_files_validate(env):
    doc = schedules.load(DEPLOY / f"schedules.{env}.json")
    warnings = schedules.validate(doc, timeout_sec=600)
    assert all("disabled" in w or "no enabled" in w for w in warnings), warnings
    labels = [schedules.label_for(c["network"], e) for c in schedules.chains(doc) for e in c["entries"]]
    assert labels == ["mainnet-aaveUsdcBorrow", "mainnet-aaveUsdcBorrow1d",
                      "mainnet-aaveUsdtBorrow", "mainnet-aaveUsdtBorrow1d", "mainnet-morphoCbbtcUsdcBorrow",
                      "base-aaveUsdcBorrow"]


def _parked(env, model_key):
    doc = schedules.load(DEPLOY / f"schedules.{env}.json")
    mainnet = next(c for c in schedules.chains(doc) if c["network"] == "mainnet")
    return next(e for e in mainnet["all_entries"] if e.get("modelKey") == model_key)


@pytest.mark.parametrize("env", ["dev", "prod"])
def test_the_parked_supply_entry_strikes_every_tenor_on_the_twenty_four_hour_window(env):
    """The Aave USDC supply market has no 12h legacy: every ring is 24h (decision
    2026-09-21), so the entry must put every tenor on 24h — and carry the LIVE
    curve as its acknowledged IRM, not the USDC borrow entry's older block, which
    would page an IRM-change alert on every post the day it is enabled."""
    from handler import _build_adapter, _resolve_entry

    raw = _parked(env, "aaveUsdcSupply")
    assert raw["enabled"] is False and raw["riskPremiumContract"] == ""
    entry = {k: v for k, v in raw.items() if k != "enabled" and not k.startswith("_")}
    resolved = _resolve_entry("mainnet", entry)
    assert resolved["side"] == "supply" and resolved["engine"] == "util_bucket"
    adapter = _build_adapter(resolved)
    assert {t: adapter.window_hours(t) for t in adapter.tenors_days} == dict.fromkeys(adapter.tenors_days, 24)
    assert adapter._extra_windows() == [24]
    assert 1 not in adapter.tenors_days                  # no 1d bucket parked; decide separately
    # Same curve the USDT entry acknowledged live on 2026-09-10 (kink 0.94, slope1 0.044).
    usdt = _parked(env, "aaveUsdtBorrow")
    assert raw["acknowledgedIrm"] == usdt["acknowledgedIrm"]
    assert raw["acknowledgedIrm"]["u_kink"] == 0.94 and raw["acknowledgedIrm"]["slope1"] == 0.044


def test_dev_and_prod_park_the_same_supply_entry():
    strip = lambda e: {k: v for k, v in e.items() if not k.startswith("_")}
    assert strip(_parked("dev", "aaveUsdcSupply")) == strip(_parked("prod", "aaveUsdcSupply"))


def test_dev_and_prod_enable_the_same_oracles():
    def enabled(env):
        doc = schedules.load(DEPLOY / f"schedules.{env}.json")
        return {(c["network"], e["riskPremiumContract"], e["modelKey"], tuple(e["tenors"]))
                for c in schedules.chains(doc) for e in c["entries"]}
    assert enabled("dev") == enabled("prod")


def test_the_payload_is_exactly_what_the_handler_expects():
    doc = schedules.load(DEPLOY / "schedules.prod.json")
    for c in schedules.chains(doc):
        if not c["entries"]:
            continue
        p = schedules.payload(c)
        assert set(p) == {"network", "oracles"}
        for e in p["oracles"]:
            assert "enabled" not in e and not any(k.startswith("_") for k in e)


# ── validation rules ──────────────────────────────────────────────────

def test_disabled_entries_need_only_shape():
    doc = _doc(base={"oracles": [
        {"enabled": False, "riskPremiumContract": "", "modelKey": "notAModelYet", "tenors": [7, 14]},
        _entry(),
    ]})
    warnings = schedules.validate(doc, timeout_sec=600)
    assert any("disabled, no address yet" in w for w in warnings)
    assert [e["modelKey"] for e in schedules.chains(doc)[0]["entries"]] == ["aaveUsdcBorrow"]


@pytest.mark.parametrize("bad, match", [
    ({"chains": {}}, "non-empty 'chains'"),
    (_doc(nowhere={"oracles": [_entry()]}), "not in config.json networks"),
    (_doc(base={"oracles": [_entry(addr="")]}), "enabled but riskPremiumContract is empty"),
    (_doc(base={"oracles": [_entry(addr="0xabc")]}), "not a 0x address"),
    (_doc(base={"oracles": [_entry(addr=BASE.lower())]}), "EIP-55"),
    (_doc(base={"oracles": [_entry(), _entry(addr=MAIN)]}), "two ENABLED entries share this label"),
    (_doc(base={"oracles": [_entry(), _entry(model="aaveUsdcSupply")]}), "already used by"),
    (_doc(base={"oracles": [_entry(model="nope")]}), "unknown modelKey"),
    (_doc(base={"oracles": [_entry(tenors=(30, 1))]}), "ascending"),
    (_doc(base={"oracles": [_entry(model="aaveUsdcBorrow1d", tenors=(1, 30))]}), "prices tenors"),
    (_doc(base={"oracles": [_entry(wat=1)]}), "unknown field"),
    (_doc(base={"oracles": [_entry(posting={"increase_bps": -1})]}), "non-negative"),
    (_doc(base={"schedule": "every 15 minutes", "oracles": [_entry()]}), "rate\\(N"),
    (_doc(base={"schedule": "cron(0/15 * * * ? *)", "oracles": [_entry()]}), "periodSec"),
    (_doc(base={"schedule": "rate(10 minutes)", "oracles": [_entry()]}), "must exceed the Lambda timeout"),
    (_doc(base={"oracles": [{**_entry(), "enabled": "false"}]}), "must be a JSON boolean"),
    (_doc(base={"oracles": [{**_entry(), "enabled": 0}]}), "must be a JSON boolean"),
    (_doc(base={"oracles": [{**_entry(), "enabled": None}]}), "must be a JSON boolean"),
])
def test_validation_failures(bad, match):
    with pytest.raises(schedules.ScheduleError, match=match):
        schedules.validate(bad, timeout_sec=600)


def test_cron_with_an_explicit_period_is_accepted():
    doc = _doc(base={"schedule": "cron(0/15 * * * ? *)", "periodSec": 900, "oracles": [_entry()]})
    schedules.validate(doc, timeout_sec=600)
    assert schedules.chains(doc)[0]["period_sec"] == 900


def test_a_chain_with_nothing_enabled_emits_no_schedule(capsys):
    doc = _doc(base={"oracles": [{**_entry(), "enabled": False}]})
    assert "no enabled oracles" in " ".join(schedules.validate(doc, timeout_sec=600))
    assert [c for c in schedules.chains(doc) if c["entries"]] == []


def test_emitters_strip_file_only_keys_and_carry_the_period(tmp_path, capsys):
    doc = _doc(mainnet={"schedule": "rate(1 hour)", "oracles": [
        {**_entry(addr=MAIN), "_note": "x", "enabled": True},
        {**_entry(model="aaveUsdcSupply", addr=BASE), "enabled": False},
    ]})
    f = tmp_path / "s.json"
    f.write_text(json.dumps(doc))
    assert schedules.main(["chains", str(f)]) == 0
    net, period, expr, payload = capsys.readouterr().out.strip().split("\t")
    assert (net, period, expr) == ("mainnet", "3600", "rate(1 hour)")
    p = json.loads(payload)
    assert p == {"network": "mainnet", "oracles": [_entry(addr=MAIN)]}
    assert schedules.main(["labels", str(f)]) == 0
    assert capsys.readouterr().out.split() == ["mainnet-aaveUsdcBorrow"]
    assert schedules.main(["oracles", str(f)]) == 0
    assert capsys.readouterr().out.split("\t")[:3] == ["mainnet", MAIN, "mainnet-aaveUsdcBorrow"]


def test_validate_command_exits_nonzero_on_a_bad_file(tmp_path):
    f = tmp_path / "s.json"
    f.write_text(json.dumps(_doc(base={"oracles": [_entry(model="nope")]})))
    with pytest.raises(schedules.ScheduleError):
        schedules.main(["validate", str(f), "--timeout", "600"])


def test_run_local_replays_a_chain_of_the_file(monkeypatch):
    """`run_local.py --event <file> --chain base` sends the chain's payload."""
    doc = schedules.load(DEPLOY / "schedules.prod.json")
    base = next(c for c in schedules.chains(doc) if c["network"] == "base")
    p = schedules.payload(base)
    assert p["network"] == "base" and p["oracles"][0]["modelKey"] == "aaveUsdcBorrow"
    d = copy.deepcopy(p)
    d["dry_run"] = True
    import handler
    net, raws = handler._entries_from_event(d)
    assert net == "base" and len(raws) == 1


def test_a_signal_entry_without_its_base_rate_wrapper_fails_validation():
    """The signal engine prices the strike error of the ring behind this wrapper;
    without it every tick would be skipped, so the file is refused at deploy."""
    doc = _doc(mainnet={"oracles": [_entry("aaveUsdcBorrow1d", MAIN, (1,))]})
    with pytest.raises(schedules.ScheduleError, match="baseRateOracle"):
        schedules.validate(doc, timeout_sec=600)
    doc["chains"]["mainnet"]["oracles"][0]["baseRateOracle"] = "0xd27840de3B55d0F6eAf9Ab983B69a2b0447A58ca"
    schedules.validate(doc, timeout_sec=600)
