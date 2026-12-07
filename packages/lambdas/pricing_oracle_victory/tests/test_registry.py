"""models.registry — what a modelKey resolves to, and the per-entry knob precedence."""

from __future__ import annotations

import pytest

import config
from models.registry import MODELS, Model, model_for


def test_every_model_artifact_exists_and_loads():
    from models.risk_premium import load_premium_table
    from models.signal_premium import load_params

    from adapters.morpho.adapter import load_premium_table as load_morpho_table

    for key, m in MODELS.items():
        if m.engine == "morpho":
            assert load_morpho_table(m.table_path, side=m.side), key
        elif m.table_path is not None:
            assert load_premium_table(m.table_path, side=m.side)["buckets"], key
        if m.signal_params_path is not None:
            assert load_params(m.signal_params_path).floor_min > 0, key


def test_usdt_model_has_its_own_table_and_reserve():
    """The USDT model must not silently reuse the USDC calibration: its own
    artifact, stamped with its own pool label, a different content hash, and a
    mainnet reserve id to read."""
    from models.risk_premium import load_premium_table
    usdc = load_premium_table(MODELS["aaveUsdcBorrow"].table_path, side="borrow")
    usdt = load_premium_table(MODELS["aaveUsdtBorrow"].table_path, side="borrow")
    assert usdt["pool"] == "aave-mainnet-usdt"
    assert usdc["pool"] == "aave-mainnet-usdc"
    assert usdt["content_hash"] != usdc["content_hash"]
    assert MODELS["aaveUsdtBorrow"].table_path != MODELS["aaveUsdcBorrow"].table_path
    assert config.reserve_address("mainnet", "usdt").lower() == "0xdac17f958d2ee523a2206206994597c13d831ec7"


def _signal_artifact(m):
    import json
    return json.loads(m.signal_params_path.read_text())


def test_the_usdt_one_day_model_has_its_own_signal_params():
    """Same rule for the signal engine: the USDT 1d artifact is its own
    calibration on its own panel, not the USDC file under another name."""
    usdc, usdt = _signal_artifact(MODELS["aaveUsdcBorrow1d"]), _signal_artifact(MODELS["aaveUsdtBorrow1d"])
    assert usdt["pool"] == "aave-mainnet-usdt" and usdc["pool"] == "aave-mainnet-usdc"
    assert usdt["panel"]["source"] == "research/data/aave/mainnet/usdt/raw"
    assert usdt["content_hash"] != usdc["content_hash"]
    assert usdt["panel"]["sha256"] != usdc["panel"]["sha256"]
    assert usdt["params"]["anchor"] == usdc["params"]["anchor"]       # same anchor by decision
    assert usdt["params"]["floor_min"] == usdc["params"]["floor_min"]


def test_every_signal_artifact_was_calibrated_with_the_routine_its_model_declares():
    """The calm level and the guards' window are the market's routine, on both
    sides: the calibrator built the panel's signals with one, the registry hands
    the runtime one. They must be the same object's numbers, or the sweep tuned
    a model that is not the one deployed. The pool name must match too."""
    from models.calibrate_signal import routine_record

    for key, m in MODELS.items():
        if m.engine != "signal":
            continue
        art = _signal_artifact(m)
        assert art["routine"] == routine_record(m.routine), key
        assert art["pool"] == f"{m.protocol}-mainnet-{m.asset}", key
        assert art["side"] == m.side, key


def test_model_for_lists_the_registry_on_a_miss():
    with pytest.raises(ValueError, match="aaveUsdcBorrow1d"):
        model_for("nope")
    assert model_for("aaveUsdcBorrow").engine == "util_bucket"


def _model(**over):
    base = dict(key="x", protocol="aave", asset="usdc", side="borrow", engine="util_bucket",
                supported_tenors=(1, 30), table_path=MODELS["aaveUsdcBorrow"].table_path)
    base.update(over)
    return Model(**base)


@pytest.mark.parametrize("bad, match", [
    (dict(engine="vibes"), "engine"),
    (dict(side="staking"), "side"),
    (dict(protocol="compound"), "protocol"),
    (dict(supported_tenors=(30, 1)), "ascending"),
    (dict(supported_tenors=()), "ascending"),
    (dict(engine="signal", signal_params_path=MODELS["aaveUsdcBorrow1d"].signal_params_path,
          side="supply"), "borrow side only"),
    (dict(engine="signal"), "signal_params_path"),
    (dict(table_path=None), "table_path"),
    (dict(table_path=MODELS["aaveUsdcBorrow"].table_path.with_name("missing.json")), "missing"),
    (dict(leverage=0), "leverage"),
    (dict(routine=MODELS["aaveUsdcBorrow1d"].routine), "only the signal engine reads a routine"),
    (dict(engine="signal", signal_params_path=MODELS["aaveUsdcBorrow1d"].signal_params_path,
          routine=(23 * 60, 60)), "Routine"),
])
def test_model_validation(bad, match):
    with pytest.raises((ValueError, FileNotFoundError), match=match):
        _model(**bad)


def test_reserve_address_lookup_and_errors():
    assert config.reserve_address("mainnet", "usdc").lower() == "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
    assert config.reserve_address("base", "usdc").lower() == "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
    with pytest.raises(ValueError, match="have: \\['usdc'\\]"):
        config.reserve_address("base", "cbbtc-usdc")
    with pytest.raises(ValueError, match="unknown network"):
        config.reserve_address("nowhere", "usdc")


def test_posting_policy_precedence_entry_over_model_over_globals(monkeypatch):
    monkeypatch.setattr(config, "POST_INCREASE_THRESHOLD_BPS", 7.0)
    monkeypatch.setattr(config, "HEARTBEAT_HOURS", 9.0)
    m = MODELS["aaveUsdcBorrow1d"]
    assert config.posting_policy_for(None, m.posting) == (2.0, 2.0, 2.0)
    assert config.posting_policy_for({"heartbeat_hours": 1.5}, m.posting) == (2.0, 2.0, 1.5)
    assert config.posting_policy_for(None, None) == (7.0, 15.0, 9.0)
    assert config.posting_policy_for({"increase_bps": 3}, None) == (3.0, 15.0, 9.0)


@pytest.mark.parametrize("raw", [-1, "abc", float("nan")])
def test_a_malformed_posting_value_raises(raw):
    with pytest.raises(ValueError, match="non-negative"):
        config.posting_policy_for({"increase_bps": raw})


def test_an_unknown_posting_field_raises():
    with pytest.raises(ValueError, match="unknown field"):
        config.posting_policy_for({"heartbeat": 2})


def test_the_one_day_heartbeat_leaves_margin_under_its_oracles_window():
    """The 1-day oracle's maxAgeSec is 6h; a 2h heartbeat leaves one missed tick
    of margin. Pinned here so a retune cannot silently walk into staleness."""
    pol = config.posting_policy_for(None, MODELS["aaveUsdcBorrow1d"].posting)
    assert pol.heartbeat_hours * 3600 < 6 * 3600 * 0.5


def test_the_default_heartbeat_fits_the_six_hour_age_limit(monkeypatch):
    """The 30/60/90 oracles' maxAgeSec is going from 24h to 6h. The default
    heartbeat (no per-entry override) must leave at least one missed tick of
    margin under 6h, and must be read from the module default, not an env var."""
    monkeypatch.delenv("HEARTBEAT_HOURS", raising=False)
    import importlib
    importlib.reload(config)
    try:
        assert config.HEARTBEAT_HOURS == 2.0
        pol = config.posting_policy_for(None, MODELS["aaveUsdcBorrow"].posting)
        assert pol.heartbeat_hours == 2.0
        assert pol.heartbeat_hours * 3600 <= 6 * 3600 * 0.5
    finally:
        importlib.reload(config)


def test_the_registry_is_network_agnostic():
    """Base runs the mainnet-calibrated table on purpose (review/TODO.md, 'Base
    decision'); a Base-calibrated table would be a NEW model key, never a branch."""
    assert MODELS["aaveUsdcBorrow"].table_path.name == "premium_table_aave_mainnet_usdc.json"
    assert not any("base" in k.lower() for k in MODELS)


def test_table_cache_is_keyed_by_path_and_side():
    from models import risk_premium as rp

    a = rp.load_premium_table(MODELS["aaveUsdcBorrow"].table_path, side="borrow")
    b = rp.load_premium_table(MODELS["aaveUsdcBorrow"].table_path, side="borrow")
    c = rp.load_premium_table(MODELS["aaveUsdcSupply"].table_path, side="supply")
    assert a is b, "an explicit table path must be cached — every build passes one now"
    assert a is not c
