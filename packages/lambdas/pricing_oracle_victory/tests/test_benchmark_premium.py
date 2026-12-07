"""Benchmark riskPremium — the weighted-average combiner and its chain reads.

Three claims under test:

1. DEGENERACY. One leg at weight 1 IS the single market: `compute_benchmark_premiums`
   must reproduce `compute_sided_premiums` exactly (same tables, same base, every
   guard included). This pins the combiner to the shipped single-market math —
   any drift between the two constructions fails here first.
2. COMBINATION. With several legs the quote is the borrow-weighted mean of the
   leg quotes: bounded by the extremes, weight-scale-invariant, and moved by at
   most w_m × a leg's own (capped) move — the manipulation-locality property the
   weighted average was chosen for.
3. READS. The TWAR decode consumes real ABI-encoded market() responses and
   recovers the exact index-ratio rate; every dishonest input (stale accrual,
   collapsed window, empty market, decreasing index) refuses rather than
   returning a fallback.
"""

import math
from pathlib import Path

import pytest
from eth_abi import encode as abi_encode

from adapters.morpho.adapter import (
    _anchor_mean_factor,
    _err_from_util,
    _f_curve,
    compute_sided_premiums,
    load_premium_table,
)
from adapters.morpho.benchmark import (
    MarketLeg,
    compute_benchmark_premiums,
    implied_err_from_twar,
)
from data.morpho_reads import decode_twar_cc

MODELS = Path(__file__).resolve().parents[1] / "models"
TABLE_FILES = {
    "cbbtc": "premium_table_morpho_mainnet_cbbtc_usdc.json",
    "wbtc": "premium_table_morpho_mainnet_wbtc_usdc.json",
    "wsteth": "premium_table_morpho_mainnet_wsteth_usdc.json",
}
TENORS = (30, 90, 365)
SECONDS_PER_YEAR = 365 * 86400


@pytest.fixture(scope="module")
def tables():
    return {k: load_premium_table(MODELS / f) for k, f in TABLE_FILES.items()}


def _base_by_tenor(base_cc=0.05):
    return {d: base_cc for d in TENORS}


# ── 1. degeneracy: one leg at weight 1 == compute_sided_premiums ──────────────

@pytest.mark.parametrize("key", list(TABLE_FILES))
@pytest.mark.parametrize("u", [0.80, 0.88, 0.90, 0.93, 0.97])
@pytest.mark.parametrize("base_compounded", [False, True])
def test_single_leg_reduces_to_single_market(tables, key, u, base_compounded):
    tgt_cc = 0.045
    base = {d: (0.052 if not base_compounded else 0.053) for d in TENORS}
    single = compute_sided_premiums(u, tgt_cc, base, tables[key], TENORS,
                                    base_compounded=base_compounded, min_width=0.0)
    leg = MarketLeg(key=key, err=_err_from_util(u), tgt_cc=tgt_cc,
                    borrow=123456.0, table=tables[key])
    bench = compute_benchmark_premiums([leg], base, TENORS,
                                       base_compounded=base_compounded)
    for s, b in zip(single, bench):
        assert b["tenor_days"] == s["tenor_days"]
        assert b["up"] == pytest.approx(s["up"], abs=1e-15)
        assert b["lo"] == pytest.approx(s["lo"], abs=1e-15)


def test_identical_legs_collapse_to_one(tables):
    """Three legs in the same state == one leg: weights sum out."""
    tgt_cc, u = 0.045, 0.93
    base = _base_by_tenor()
    mk = lambda key, borrow: MarketLeg(key=key, err=_err_from_util(u), tgt_cc=tgt_cc,
                                       borrow=borrow, table=tables["cbbtc"])
    one = compute_benchmark_premiums([mk("a", 1.0)], base, TENORS, base_compounded=False)
    three = compute_benchmark_premiums([mk("a", 5e8), mk("b", 3e7), mk("c", 1e6)],
                                       base, TENORS, base_compounded=False)
    for a, b in zip(one, three):
        assert b["up"] == pytest.approx(a["up"], rel=1e-12)
        assert b["lo"] == pytest.approx(a["lo"], rel=1e-12)


# ── 2. combination properties ─────────────────────────────────────────────────

def _three_legs(tables, borrows=(6e8, 2.7e8, 1.3e8)):
    """Mixed states: one calm-below-kink, one at target, one stressed."""
    states = [("cbbtc", 0.93, 0.045), ("wbtc", 0.90, 0.038), ("wsteth", 0.86, 0.052)]
    return [MarketLeg(key=k, err=_err_from_util(u), tgt_cc=t, borrow=b, table=tables[k])
            for (k, u, t), b in zip(states, borrows)]


def test_benchmark_bounded_by_leg_extremes(tables):
    base = _base_by_tenor()
    legs = _three_legs(tables)
    bench = compute_benchmark_premiums(legs, base, TENORS, base_compounded=False)
    for i, d in enumerate(TENORS):
        singles = [compute_sided_premiums(leg_u, leg.tgt_cc, base, leg.table, (d,),
                                          base_compounded=False, min_width=0.0)[0]
                   for leg, leg_u in zip(legs, [0.93, 0.90, 0.86])]
        for side in ("up", "lo"):
            vals = [s[side] for s in singles]
            assert min(vals) - 1e-15 <= bench[i][side] <= max(vals) + 1e-15


def test_manipulation_locality(tables):
    """Pushing ONE leg from target to deep stress moves B's offer by at most
    w_m × that leg's own offer move — the property the wavg was chosen for."""
    base = _base_by_tenor()
    calm = _three_legs(tables)
    w_wsteth = calm[2].borrow / sum(l.borrow for l in calm)
    stressed = list(calm)
    stressed[2] = MarketLeg(key="wsteth", err=_err_from_util(0.99),
                            tgt_cc=calm[2].tgt_cc, borrow=calm[2].borrow,
                            table=tables["wsteth"])
    q_calm = compute_benchmark_premiums(calm, base, TENORS, base_compounded=False)
    q_str = compute_benchmark_premiums(stressed, base, TENORS, base_compounded=False)
    for a, b in zip(q_calm, q_str):
        leg_a = next(l for l in a["meta"]["legs"] if l["key"] == "wsteth")
        leg_b = next(l for l in b["meta"]["legs"] if l["key"] == "wsteth")
        leg_move = abs(leg_b["offer_cc"] - leg_a["offer_cc"])
        b_move = abs(b["meta"]["offer_cc"] - a["meta"]["offer_cc"])
        assert b_move <= w_wsteth * leg_move + 1e-15


def test_stress_floor_gates_per_leg_not_on_the_blend(tables, monkeypatch):
    """A single non-dominant constituent pinned at 99% for 10 days (30d swap):
    the blended err sits BELOW the gate (a floor on the blended state would be
    inert), yet the pinned leg's own gate is fully open and the benchmark offer
    covers the borrow-weighted realized leg. The un-floored combiner does not —
    which is the finding that put the floor per leg before weighting."""
    import adapters.morpho.adapter as A
    from adapters.morpho.persistence import released_avg_cc
    tgt, d = 0.0759, 30
    base = {d: 0.05}
    shares = {"cbbtc": 0.685, "wbtc": 0.262, "wsteth": 0.053}
    pinned = "wbtc"
    legs = [MarketLeg(key=k, err=_err_from_util(0.99 if k == pinned else 0.90),
                      tgt_cc=tgt, borrow=w * 1e9, table=tables[k]) for k, w in shares.items()]
    q = compute_benchmark_premiums(legs, base, (d,), base_compounded=False)[0]
    m = q["meta"]
    assert m["x_norm"] < A.STRESS_ERR_ENGAGE                       # blend: inert
    leg = next(l for l in m["legs"] if l["key"] == pinned)
    assert leg["stress_gate"] == 1.0                                # leg: fully floored
    realized = sum(w * (released_avg_cc(tgt, _err_from_util(0.99), 0.0, 10 / 365, d / 365)
                        if k == pinned else tgt) for k, w in shares.items())
    assert m["offer_cc"] >= realized - 1e-12
    # Same legs with the gate out of reach == the pre-floor combiner: under-covers.
    monkeypatch.setattr(A, "STRESS_ERR_ENGAGE", 10.0)
    monkeypatch.setattr(A, "STRESS_ERR_FULL", 11.0)
    q0 = compute_benchmark_premiums(legs, base, (d,), base_compounded=False)[0]
    assert q0["meta"]["offer_cc"] < realized
    assert q0["meta"]["bid_cc"] == m["bid_cc"]                      # bid never floored


# ── caps: the contract's checkpoint weight rule, mirrored ─────────────────────

def _capped_legs(tables, borrows, tgt=0.045, u=(0.90, 0.90, 0.90)):
    caps = {"cbbtc": None, "wbtc": 0.45, "wsteth": 0.15}
    return [MarketLeg(key=k, err=_err_from_util(uu), tgt_cc=tgt, borrow=b,
                      table=tables[k], cap=caps[k])
            for k, b, uu in zip(("cbbtc", "wbtc", "wsteth"), borrows, u)]


def test_weights_follow_the_contract_cap_rule(tables):
    """w_i = min(share_i, cap_i) for capped members, the uncapped member takes
    the remainder — `CumulativeIndexBorrowMorphoBlend._weights`, exactly."""
    from adapters.morpho.benchmark import benchmark_weights
    # caps not binding: plain shares
    w = benchmark_weights(_capped_legs(tables, (6e8, 2.7e8, 1.3e8)))
    assert w == pytest.approx([0.6, 0.27, 0.13])
    # WBTC share 0.6 → trimmed to 0.45, excess to cbBTC
    w = benchmark_weights(_capped_legs(tables, (3e8, 6e8, 1e8)))
    assert w == pytest.approx([0.45, 0.45, 0.10])
    # both capped members over their caps
    w = benchmark_weights(_capped_legs(tables, (1e8, 6e8, 3e8)))
    assert w == pytest.approx([0.40, 0.45, 0.15])
    assert sum(w) == pytest.approx(1.0)


def test_weights_refuse_bad_cap_configs(tables):
    from adapters.morpho.benchmark import benchmark_weights
    legs = _capped_legs(tables, (6e8, 2.7e8, 1.3e8))
    two_uncapped = [legs[0], MarketLeg(**{**legs[1].__dict__, "cap": None}), legs[2]]
    with pytest.raises(ValueError, match="exactly one uncapped"):
        benchmark_weights(two_uncapped)
    over = [legs[0], MarketLeg(**{**legs[1].__dict__, "cap": 0.9}), legs[2]]
    with pytest.raises(ValueError, match="sum below 1"):
        benchmark_weights(over)
    bad = [legs[0], MarketLeg(**{**legs[1].__dict__, "cap": 1.5}), legs[2]]
    with pytest.raises(ValueError, match="in \\(0, 1\\)"):
        benchmark_weights(bad)


def test_no_caps_is_bit_identical_to_the_plain_mean(tables):
    """Every cap None ⇒ plain borrow shares and the old combiner's numbers, to
    the last bit — including a stressed leg whose floor is open."""
    base = _base_by_tenor()
    legs = _three_legs(tables)
    stressed = list(legs)
    stressed[2] = MarketLeg(key="wsteth", err=_err_from_util(0.99), tgt_cc=legs[2].tgt_cc,
                            borrow=legs[2].borrow, table=tables["wsteth"])
    for ls in (legs, stressed):
        q = compute_benchmark_premiums(ls, base, TENORS, base_compounded=False)
        tot = sum(l.borrow for l in ls)
        for row in q:
            w = [l.borrow / tot for l in ls]
            plain = sum(wi * lq["offer_cc"] for wi, lq in zip(w, row["meta"]["legs"]))
            assert row["meta"]["offer_cc"] == max(row["meta"]["base_cc"], plain)
            assert row["meta"]["floor_weights"] == row["meta"]["weights"]


def test_capped_weights_change_nothing_when_no_gate_is_open(tables):
    """Caps that do not bind + no stressed leg ⇒ same quote as without caps."""
    base = _base_by_tenor()
    capped = _capped_legs(tables, (6e8, 2.7e8, 1.3e8), u=(0.93, 0.90, 0.86))
    plain = [MarketLeg(**{**l.__dict__, "cap": None}) for l in capped]
    a = compute_benchmark_premiums(capped, base, TENORS, base_compounded=False)
    b = compute_benchmark_premiums(plain, base, TENORS, base_compounded=False)
    for x, y in zip(a, b):
        assert x["up"] == y["up"] and x["lo"] == y["lo"]


def test_gated_leg_floor_is_priced_at_its_cap_weight(tables, monkeypatch):
    """WBTC pinned at 99% for 10d (30d swap) while its weight sits BELOW its
    cap: the settlement weight drifts toward the cap over the swap, so the
    quote must cover the realized leg at the CAP weight, not the inception
    weight. Plain per-leg weighting under-covers that path; cap weighting
    covers it. Bid unchanged; cbBTC (uncapped) increment stays at its weight."""
    from adapters.morpho.persistence import released_avg_cc
    tgt, d = 0.0759, 30
    base = {d: 0.05}
    legs = _capped_legs(tables, (6.85e8, 2.62e8, 0.53e8), tgt=tgt, u=(0.90, 0.99, 0.90))
    q = compute_benchmark_premiums(legs, base, (d,), base_compounded=False)[0]
    m = q["meta"]
    assert m["weights"]["wbtc"] == pytest.approx(0.262)
    assert m["floor_weights"]["wbtc"] == 0.45
    assert m["floor_weights"]["cbbtc"] == m["weights"]["cbbtc"]
    pinned = released_avg_cc(tgt, _err_from_util(0.99), 0.0, 10 / 365, d / 365)
    # settlement path: WBTC's weight drifted to its cap, cbBTC absorbed the rest
    realized_at_cap = 0.45 * pinned + (1 - 0.45 - m["weights"]["wsteth"]) * tgt + m["weights"]["wsteth"] * tgt
    assert m["offer_cc"] >= realized_at_cap - 1e-12
    # the same legs with caps removed price the increment at 0.262 and fall short
    plain = [MarketLeg(**{**l.__dict__, "cap": None}) for l in legs]
    q0 = compute_benchmark_premiums(plain, base, (d,), base_compounded=False)[0]
    assert q0["meta"]["offer_cc"] < realized_at_cap
    assert q0["meta"]["bid_cc"] == m["bid_cc"]
    assert m["offer_cc"] > q0["meta"]["offer_cc"]


def test_sided_premiums_nonnegative_and_ordered(tables):
    base = _base_by_tenor()
    bench = compute_benchmark_premiums(_three_legs(tables), base, TENORS,
                                       base_compounded=False)
    for q in bench:
        assert q["up"] >= 0.0 and q["lo"] >= 0.0
        m = q["meta"]
        assert m["offer_cc"] >= m["base_cc"] >= m["bid_cc"] >= 0.0
        # M-05: neither side quotes across the rate the LP currently pays
        assert m["offer_cc"] >= m["rate_cc"] - 1e-15


def test_duplicate_legs_refuse(tables):
    """The same market listed twice would double-count its borrow while meta
    collapses the duplicate — fail closed instead."""
    leg = MarketLeg(key="cbbtc", err=0.0, tgt_cc=0.04, borrow=1e8,
                    table=tables["cbbtc"])
    with pytest.raises(ValueError, match="duplicate"):
        compute_benchmark_premiums([leg, leg], _base_by_tenor(), TENORS,
                                   base_compounded=False)


def test_meta_carries_runtime_contract_keys(tables):
    """`detect_anomalies` reads x_norm and n_episodes off every quote's meta;
    n_episodes must be the MINIMUM across legs so one extrapolated cell fires
    the thin-data alert rather than being averaged out of sight."""
    legs = _three_legs(tables)
    bench = compute_benchmark_premiums(legs, _base_by_tenor(), TENORS,
                                       base_compounded=False)
    for q in bench:
        m = q["meta"]
        for key in ("x_norm", "u_incept", "bucket", "n_episodes", "bid", "offer",
                    "tgt_cc", "rate_cc", "base_cc", "bid_cc", "offer_cc", "baseRate"):
            assert key in m, key
        assert m["n_episodes"] == min(l["n_episodes"] for l in m["legs"])
        want = sum(m["weights"][l["key"]] * l["err"] for l in m["legs"])
        assert m["x_norm"] == pytest.approx(want, abs=1e-15)


def test_no_borrow_refuses(tables):
    legs = [MarketLeg(key="x", err=0.0, tgt_cc=0.04, borrow=0.0, table=tables["cbbtc"])]
    with pytest.raises(ValueError, match="no weights"):
        compute_benchmark_premiums(legs, _base_by_tenor(), TENORS, base_compounded=False)


# ── 3. reads: TWAR through real ABI-encoded market() responses ────────────────

def _market_response(tba, tbs, last_update, tsa=10**12, tss=10**12, fee=0):
    return abi_encode(["uint128"] * 6, [tsa, tss, tba, tbs, last_update, fee])


def test_twar_exact_from_index_ratio():
    """Known index growth over a known window → exact CC rate."""
    rate_cc = 0.05
    dt = 24 * 3600
    growth = math.exp(rate_cc * dt / SECONDS_PER_YEAR)
    tbs = 8 * 10**14
    i0 = 1.5
    tba0 = round(i0 * (tbs + 10**6)) - 1
    tba1 = round(i0 * growth * (tbs + 10**6)) - 1
    anchor_ts = 1_800_000_000
    responses = [_market_response(tba1, tbs, anchor_ts - 60),
                 _market_response(tba0, tbs, anchor_ts - 60 - dt)]
    got, window = decode_twar_cc(responses, anchor_ts)
    assert got == pytest.approx(rate_cc, rel=1e-6)
    assert window == dt


def test_twar_refuses_stale_index():
    anchor_ts = 1_800_000_000
    responses = [_market_response(2 * 10**12, 10**12, anchor_ts - 7 * 3600),
                 _market_response(2 * 10**12, 10**12, anchor_ts - 31 * 3600)]
    with pytest.raises(RuntimeError, match="stale"):
        decode_twar_cc(responses, anchor_ts)


def test_twar_refuses_collapsed_window():
    anchor_ts = 1_800_000_000
    responses = [_market_response(2 * 10**12, 10**12, anchor_ts - 60),
                 _market_response(2 * 10**12, 10**12, anchor_ts - 3600)]
    with pytest.raises(RuntimeError, match="collapsed"):
        decode_twar_cc(responses, anchor_ts)


def test_twar_refuses_stretched_window():
    """A market idle for days before the past snapshot passes the min-window and
    staleness guards but would smuggle a multi-day mean in as a 24h TWAR."""
    anchor_ts = 1_800_000_000
    responses = [_market_response(2 * 10**12, 10**12, anchor_ts - 60),
                 _market_response(10**12, 10**12, anchor_ts - 4 * 86400)]
    with pytest.raises(RuntimeError, match="stretched"):
        decode_twar_cc(responses, anchor_ts)


def test_twar_refuses_empty_market():
    anchor_ts = 1_800_000_000
    responses = [_market_response(0, 0, anchor_ts - 60),
                 _market_response(0, 0, anchor_ts - 86400)]
    with pytest.raises(RuntimeError, match="no borrow"):
        decode_twar_cc(responses, anchor_ts)


def test_twar_refuses_decreasing_index():
    anchor_ts = 1_800_000_000
    responses = [_market_response(10**12, 10**12, anchor_ts - 60),
                 _market_response(2 * 10**12, 10**12, anchor_ts - 86400)]
    with pytest.raises(RuntimeError, match="decreased"):
        decode_twar_cc(responses, anchor_ts)


# ── implied err from TWAR: same inversion production uses ─────────────────────

@pytest.mark.parametrize("err", [-0.4, -0.1, 0.0, 0.1, 0.4])
def test_implied_err_round_trip(err):
    """A TWAR manufactured under the anchor-drift law inverts back to its err."""
    tgt_cc = 0.045
    twar_cc = tgt_cc * _f_curve(err) * _anchor_mean_factor(err)
    got = implied_err_from_twar(twar_cc, tgt_cc)
    assert got == pytest.approx(err, abs=1e-9)


@pytest.mark.parametrize("window_hours", [12.0, 24.0, 30.0])
@pytest.mark.parametrize("err", [-0.4, 0.1, 0.4])
def test_implied_err_round_trip_actual_window(err, window_hours):
    """The inversion must integrate the drift over the window that actually
    elapsed (the index-ratio window is honestly ~12-30h, not exactly 24h)."""
    tgt_cc = 0.045
    twar_cc = tgt_cc * _f_curve(err) * _anchor_mean_factor(err, window_hours)
    got = implied_err_from_twar(twar_cc, tgt_cc, window_hours)
    assert got == pytest.approx(err, abs=1e-9)


def test_implied_err_refuses_bad_inputs():
    with pytest.raises(ValueError):
        implied_err_from_twar(0.0, 0.045)
    with pytest.raises(ValueError):
        implied_err_from_twar(0.05, 0.0)
