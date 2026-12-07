"""Exact-CC premium composition (Aave) — the optional base_rate path.

Rates add in CC (index growths multiply), so the exact posted premium is
`bump(base_cc + prem_cc, T) − baseRate(T)`. Without a baseRate the model falls
back to the original standalone `expm1(channel sum)` approximation, which must
stay bit-identical (fail-open contract: premium posting never depends on
base-oracle health).
"""

import math

import pytest

from tests.helpers import index_samples_for
from models.risk_premium import (
    FLOOR_PREMIUM,
    _cc_to_rate,
    _rate_to_cc,
    compute_risk_premium,
    compute_risk_premiums,
    load_premium_table,
)

TABLE = load_premium_table()
U_KINK, R1, R2 = 0.92, 0.027, 0.60   # current-ish Aave USDC IRM shape
TENORS = (1, 30, 60, 90, 180, 365)


def _steady_base(tenor_days, base_cc=0.04):
    return _cc_to_rate(base_cc, tenor_days)


def test_roundtrip_exact():
    """_rate_to_cc inverts _cc_to_rate across rates and tenors."""
    for d in TENORS:
        for cc in (0.001, 0.04, 0.14, 0.5):
            assert abs(_rate_to_cc(_cc_to_rate(cc, d), d) - cc) < 1e-14, (d, cc)


def test_fallback_is_bit_identical():
    """base_rate=None (and absent base_by_tenor) reproduces the legacy
    standalone approximation exactly — today's live behavior."""
    for u in (0.30, 0.80, 0.90, 0.93, 0.97):
        legacy = compute_risk_premiums(u, U_KINK, R1, R2, premium_table=TABLE, tenors_days=TENORS)
        via_none = compute_risk_premiums(u, U_KINK, R1, R2, premium_table=TABLE,
                                         tenors_days=TENORS, base_by_tenor=None)
        for a, b in zip(legacy, via_none):
            assert a["up_premium_apy"] == b["up_premium_apy"], a["tenor_days"]
            assert a["lo_premium_apy"] == b["lo_premium_apy"], a["tenor_days"]
            assert b["composition"] == "apy-approx"


def test_unusable_base_falls_back():
    """base_rate ≤ 0 / NaN behaves exactly like None (fail-open)."""
    ref = compute_risk_premium(0.90, U_KINK, R1, R2, tenor_days=30, premium_table=TABLE)
    for bad in (0.0, -0.01, math.nan):
        got = compute_risk_premium(0.90, U_KINK, R1, R2, tenor_days=30,
                                   premium_table=TABLE, base_rate=bad, base_compounded=True)
        assert got["up_premium_apy"] == ref["up_premium_apy"]
        assert got["lo_premium_apy"] == ref["lo_premium_apy"]
        assert got["composition"] == "apy-approx"


def test_exact_composition_identity():
    """In exact mode, offer = baseRate + up satisfies the CC addition identity:
    inv_bump(baseRate + up) == inv_bump(baseRate) + prem_cc — i.e. the posted
    delta is exactly the charged image of adding the premium speed. Verified by
    reconstructing prem_cc from the posted value (where the floor isn't binding)."""
    for u in (0.30, 0.80, 0.90, 0.95):
        for d in TENORS:
            base = _steady_base(d)
            r = compute_risk_premium(u, U_KINK, R1, R2, tenor_days=d,
                                     premium_table=TABLE, base_rate=base, base_compounded=True)
            if r["composition"] != "exact-cc":
                continue
            if r["up_premium_apy"] <= FLOOR_PREMIUM + 1e-15 or r["markup_up_apy"] > 0:
                continue      # floored or markup-shifted — identity doesn't apply raw
            prem_cc = _rate_to_cc(base + r["up_premium_apy"], d) - _rate_to_cc(base, d)
            # the same channel sum must be recoverable regardless of tenor/base
            r2_ = compute_risk_premium(u, U_KINK, R1, R2, tenor_days=d,
                                       premium_table=TABLE, base_rate=2.0 * base, base_compounded=True)
            if r2_["up_premium_apy"] > FLOOR_PREMIUM + 1e-15 and r2_["markup_up_apy"] == 0:
                prem_cc2 = _rate_to_cc(2.0 * base + r2_["up_premium_apy"], d) \
                    - _rate_to_cc(2.0 * base, d)
                assert abs(prem_cc - prem_cc2) < 1e-12, (u, d)


def test_cross_term_sign_and_size():
    """The correction has the derived signature: vs the legacy tenor-flat
    premium, exact posts LESS at short tenors (expm1(p) > p ≈ short-tenor
    delta) and MORE at long tenors (the baseRate·premium cross term), with
    magnitudes in the documented bp range at current rates."""
    u = 0.95                                       # above kink → real premium, no floor
    legacy = {r["tenor_days"]: r for r in
              compute_risk_premiums(u, U_KINK, R1, R2, premium_table=TABLE, tenors_days=TENORS)}
    exact = {d: compute_risk_premium(u, U_KINK, R1, R2, tenor_days=d, premium_table=TABLE,
                                     base_rate=_steady_base(d), base_compounded=True)
            for d in TENORS}
    d_short, d_long = 1, 365
    if legacy[d_short]["up_premium_apy"] > FLOOR_PREMIUM:
        assert exact[d_short]["up_premium_apy"] <= legacy[d_short]["up_premium_apy"] + 1e-15
    up_leg, up_ex = legacy[d_long]["up_premium_apy"], exact[d_long]["up_premium_apy"]
    assert up_ex > up_leg, "long-tenor exact must exceed the tenor-flat approximation"
    assert up_ex - up_leg < 0.005, "cross term should be bp-scale at current rates"


def test_floor_binds_in_both_modes():
    """Deep below the kink (tiny channel deltas) both modes floor identically."""
    for d in TENORS:
        a = compute_risk_premium(0.50, U_KINK, R1, R2, tenor_days=d, premium_table=TABLE)
        b = compute_risk_premium(0.50, U_KINK, R1, R2, tenor_days=d, premium_table=TABLE,
                                 base_rate=_steady_base(d), base_compounded=True)
        for side in ("up_premium_apy", "lo_premium_apy"):
            if a[side] == FLOOR_PREMIUM + a[f"markup_{side.split('_')[0]}_apy"]:
                assert b[side] == a[side], (d, side)


def test_adapter_threads_base_and_prices_without_it():
    """AaveAdapter: base_by_tenor flows into the model when present, and
    quotes still price when it is None (the state a failed/unset base-oracle
    read degrades to — the fetch_live_state fail-open boundary itself needs
    the quorum machinery mocked and is not exercised here)."""
    from adapters.aave.adapter import AaveAdapter, AaveLiveState
    from data.aave_live import IRMParams

    ad = AaveAdapter(network="mainnet", oracle="0x0",
                     market_id="0x" + "ab" * 20,
                     base_rate_oracle="0x" + "cd" * 20)
    assert ad.base_rate_oracle == "0x" + "cd" * 20

    irm = IRMParams(u_kink=U_KINK, slope1=R1, slope2=R2, base_rate=0.0,
                    irm_address="0x0")
    base = {d: _steady_base(d) for d in ad.tenors_days}
    live = AaveLiveState(irm=irm, u_incept=0.95, base_by_tenor=base, base_compounded=True)
    quotes = ad.compute_quotes(live)
    assert all(q.meta["composition"] == "exact-cc" for q in quotes)

    # No baseRate → the premium still composes (via the standalone approximation),
    # but the STATE now has to come from the index reconstruction: since fallback
    # B was removed there is no sampled-mean route to it.
    live_none = AaveLiveState(irm=irm, u_incept=0.95, base_by_tenor=None,
                              index_samples=index_samples_for(0.95, irm))
    quotes2 = ad.compute_quotes(live_none)
    assert all(q.meta["composition"] == "apy-approx" for q in quotes2)


def test_handler_threads_base_rate_oracle_for_aave():
    """_build_adapter passes base_rate_oracle to the Aave adapter."""
    import handler
    entry = handler._resolve_entry("mainnet", {
        "modelKey": "aaveUsdcBorrow", "tenors": [1, 30],
        "baseRateOracle": "0x" + "cd" * 20,
    })
    ad = handler._build_adapter(entry)
    assert ad.base_rate_oracle == "0x" + "cd" * 20


# ── baseRate read integrity: quorum executor + fail-open on disagreement ──
# The baseRate feeds an on-chain post, so it must be readable through the same
# quorum executor as every other pricing input (cross-checked at one pinned
# block) — never a single provider that is up but lying. Fail-open is preserved
# but widened to cover disagreement: a quorum failure degrades to the standalone
# approximation instead of posting off one node.

def test_read_base_rates_roundtrips_through_any_executor():
    """read_base_rates builds one getRates call (block=None → pinned to the
    quorum anchor) and decodes (rates, isValid) through the executor it's given
    — in production, reader.run."""
    from eth_abi import encode as abi_encode
    from web3 import Web3

    from data.tenor_oracle import _SEL_GET_RATES, _SEL_IS_COMPOUNDED, read_base_rates

    oracle, tenors = "0x" + "cd" * 20, (1, 30, 365)
    wad_rates = [40_000 * 10**12, 50_000 * 10**12, 60_000 * 10**12]  # WAD-clean
    captured = []

    def fake_run(calls):
        # Rates AND basis in ONE batch: the shape must come from the same block,
        # and an oracle that cannot attest takes the rates down with it rather
        # than leaving `compounded` to be assumed.
        assert len(calls) == 2
        captured.extend((c.to, c.data, c.block) for c in calls)
        return [abi_encode(["int256[]", "bool"], [wad_rates, True]),
                abi_encode(["bool"], [True])]

    out = read_base_rates(fake_run, oracle, tenors)
    assert [c[0] for c in captured] == [Web3.to_checksum_address(oracle)] * 2
    assert captured[0][1].startswith("0x" + _SEL_GET_RATES.hex())
    assert captured[1][1] == "0x" + _SEL_IS_COMPOUNDED.hex()
    assert [c[2] for c in captured] == [None, None]  # → the caller's pinned anchor
    assert out.by_tenor == {d: wad_rates[i] / 10**18 for i, d in enumerate(tenors)}
    assert out.compounded is True


def test_decode_base_rates_raises_on_isvalid_false():
    from eth_abi import encode as abi_encode

    from data.tenor_oracle import decode_base_rates

    resp = abi_encode(["int256[]", "bool"], [[1, 2], False])
    with pytest.raises(RuntimeError, match="isValid=false"):
        decode_base_rates(resp, (1, 30))


def test_read_base_rates_propagates_executor_failure():
    """A quorum failure (mismatch / degradation) surfaces as an exception so the
    adapter's fail-open boundary can catch it — the read never silently returns
    a single-provider number."""
    from data.tenor_oracle import read_base_rates

    def boom(calls):
        raise RuntimeError("providers disagreed on getRates")

    with pytest.raises(RuntimeError, match="disagreed"):
        read_base_rates(boom, "0x" + "cd" * 20, (1, 30))


def test_fetch_live_state_reads_base_rate_through_quorum(monkeypatch):
    """In a quorum mode the baseRate read uses the SAME pinned-anchor quorum
    executor as IRM/utilization (reader.run) — not a single-provider ladder —
    and a quorum failure degrades base_by_tenor to None (fail-open)."""
    import adapters.aave.adapter as mod
    from adapters.aave.adapter import AaveAdapter
    from data.aave_live import IRMParams, UIncept

    monkeypatch.setattr(mod, "rpc_quorum_mode", lambda *a, **k: "require")

    class _FakeAnchor:
        number, block_hash = 123, "0xhash"

    class _FakeReader:
        def __init__(self, *a, **k):
            self.anchor, self.label = _FakeAnchor(), "2-of-2"

        def run(self, calls):  # only baseRate should reach this in the real flow
            raise AssertionError("read_* helpers are stubbed; run() not expected here")

    irm = IRMParams(u_kink=U_KINK, slope1=R1, slope2=R2, base_rate=0.0, irm_address="0x0")
    monkeypatch.setattr(mod, "QuorumReader", _FakeReader)
    monkeypatch.setattr(mod, "read_irm_params", lambda run, *a, **k: irm)
    monkeypatch.setattr(mod, "read_pool_config", lambda run, *a, **k: None)
    monkeypatch.setattr(
        mod, "read_u_incept",
        lambda run, *a, **k: UIncept(u_incept=0.95, samples=(), head_block=123),
    )
    monkeypatch.setattr(mod, "read_index_sample", lambda run, *a, **k: (0, 1, 1, 1))

    from data.tenor_oracle import BaseQuote

    seen = {}
    base = BaseQuote(by_tenor={d: _steady_base(d) for d in (1, 30)}, compounded=True)

    def spy_read_base(run, oracle, tenors):
        seen["run"] = run
        return base

    monkeypatch.setattr(mod, "read_base_rates", spy_read_base)

    ad = AaveAdapter(network="mainnet", oracle="0x0", tenors_days=(1, 30),
                     market_id="0x" + "ab" * 20, base_rate_oracle="0x" + "cd" * 20)
    live = ad.fetch_live_state()
    assert live.base_by_tenor == base.by_tenor
    assert live.base_compounded is True
    # the executor handed to the baseRate read is the quorum reader's bound run,
    # never rpc.make_web3_with_fallback.
    assert isinstance(getattr(seen["run"], "__self__", None), _FakeReader)

    # fail-open: a quorum failure on the baseRate read degrades to None.
    monkeypatch.setattr(
        mod, "read_base_rates",
        lambda run, oracle, tenors: (_ for _ in ()).throw(RuntimeError("quorum mismatch")),
    )
    assert ad.fetch_live_state().base_by_tenor is None
