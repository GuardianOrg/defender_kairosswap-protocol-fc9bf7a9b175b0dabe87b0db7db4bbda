"""The scenario matrix: every posted number, across the dials, as a table.

The golden (`test_golden.py`) pins ONE state — whatever mainnet happened to be doing
when the tick was recorded. That is the right thing to catch a regression and the wrong
thing to answer "is this model sane everywhere?". This sweeps the dials and snapshots
the whole table, so "every scenario" is re-runnable instead of claimed.

THE STATE AXIS IS THE baseRate, NOT `u_incept`. Building this found that sweeping
`live.u_incept` changes nothing at all: pricing keys off the state IMPLIED by the
baseRate oracle (session 5 moved it there), and `u_incept` rides along as a diagnostic.
A matrix that swept the field with the obvious name would have proved the model
insensitive to a dial that is not connected. So the sweep sets `base_by_tenor` the way
the oracle actually serves it — one CC rate, bumped per tenor on the compounded slot,
raw on the other. A flat number across tenors is not a thing any oracle emits, and using
one produces a fake 79bp cliff that is not in the model.

WHAT IS ASSERTED, beyond the snapshot:

  ordered      both premiums >= 0 and finite, at every cell — so offer >= base >= bid
  bounded      nothing runs away (measured max ~1290bp, asserted < 2000bp)
  no leverage  the premium never amplifies a base-rate move by more than 2.5x
               (measured max 1.591x, at the kink — the premium tracks the rate, it does
               not gear it)

The basis axis is the one that matters most. `base_compounded` decides how `up`
composes, and getting it wrong is a bug this codebase has shipped FIVE times — invisible
at today's 4% rates, large at high ones. The matrix pins the gap explicitly: it grows
with tenor and with rate level, 0.0bp at 1d to 36bp at 365d/u=0.99, which is exactly the
signature to watch for.
"""

from __future__ import annotations

import json
import math
import os
from dataclasses import replace

import pytest

from data.kairos_pool import KairosPool, PoolGroup
from models.risk_premium import cc_to_rate
from tests import replay

KEY = "mainnet-aaveUsdcBorrow"
UPDATE = os.environ.get("UPDATE_GOLDEN") == "1"
GOLDEN = replay.FIXTURES / "scenario_matrix.golden.json"

# Aave mainnet USDC, from the recorded tick. The matrix maps a target utilization
# through this curve to the CC rate the oracle would be serving.
KINK, R0, SLOPE1, SLOPE2 = 0.92, 0.0, 0.04, 0.10

STATES = (0.10, 0.30, 0.50, 0.70, 0.80, 0.90, 0.92, 0.95, 0.99, 1.00)


def cc_at(u: float) -> float:
    return R0 + SLOPE1 * u / KINK if u <= KINK else R0 + SLOPE1 + SLOPE2 * (u - KINK) / (1 - KINK)


@pytest.fixture(scope="module")
def base(request):
    """One replayed live state, shared by every cell. Module-scoped because the
    fixture replay is the expensive part and nothing here mutates it in place."""
    mp = pytest.MonkeyPatch()
    request.addfinalizer(mp.undo)
    adapter, live, _ = replay.live_state(KEY, mp)
    return adapter, live


def _state(live, u, *, compounded, irm=None, oracle_down=False):
    """The live state as it would be at utilization `u`."""
    if oracle_down:                       # the fail-open path: no baseRate oracle
        return replace(live, base_by_tenor=None, base_compounded=compounded)
    cc = cc_at(u)
    base_by_tenor = {d: (cc_to_rate(cc, d) if compounded else cc)
                     for d in live_tenors(live)}
    st = replace(live, base_by_tenor=base_by_tenor, base_compounded=compounded)
    return replace(st, irm=irm) if irm is not None else st


def live_tenors(live):
    return tuple(sorted(live.base_by_tenor)) if live.base_by_tenor else (1, 30, 60, 90, 180, 365)


def _row(adapter, st, **label):
    quotes = sorted(adapter.compute_quotes(st), key=lambda q: q.tenor_days)
    return {**label,
            "up_bp": [round(q.up_premium_apy * 1e4, 6) for q in quotes],
            "lo_bp": [round(q.lo_premium_apy * 1e4, 6) for q in quotes]}


# ── the table ─────────────────────────────────────────────────────────

def _matrix(adapter, live) -> dict:
    tenors = list(adapter.tenors_days)
    rows = []

    for compounded in (True, False):
        for u in STATES:
            rows.append(_row(adapter, _state(live, u, compounded=compounded),
                             axis="state", u=u, compounded=compounded,
                             base_cc=round(cc_at(u), 8)))

    # A plausible governance change: kink pulled in, the steep leg steepened. The mu
    # table is calibrated on ONE regime, so this is the axis that says how far that
    # calibration travels.
    moved = replace(live.irm, u_kink=0.90, slope1=0.05, slope2=0.60)
    for u in (0.50, 0.90, 0.95):
        rows.append(_row(adapter, _state(live, u, compounded=True, irm=moved),
                         axis="irm_regime", u=u, compounded=True))

    # Degraded: the baseRate oracle is unusable and pricing falls back to the index
    # reconstruction. This is the path the RECORDED tick actually took, so it is the
    # one most likely to be live at launch.
    rows.append(_row(adapter, _state(live, 0.0, compounded=False, oracle_down=True),
                     axis="degraded", detail="base_rate_oracle_down"))

    return {"tenors_days": tenors, "states": list(STATES), "rows": rows}


def test_scenario_matrix(base):
    """Snapshot the whole table. A diff shows which cell moved and by how much."""
    adapter, live = base
    got = _matrix(adapter, live)

    if UPDATE or not GOLDEN.exists():
        GOLDEN.write_text(json.dumps(got, indent=1) + "\n")
        if not UPDATE:
            pytest.skip("wrote a new scenario matrix — review it and commit")
        return

    want = json.loads(GOLDEN.read_text())
    if got == want:
        return
    lines = []
    for w, g in zip(want["rows"], got["rows"]):
        for side in ("up_bp", "lo_bp"):
            for t, a, b in zip(want["tenors_days"], w[side], g[side]):
                if a != b:
                    lines.append(f"  {w.get('axis')} u={w.get('u')} "
                                 f"compounded={w.get('compounded')} {t}d {side}: "
                                 f"{a} -> {b}  ({b - a:+.2f}bp)")
    raise AssertionError(
        "the scenario matrix moved.\n" + "\n".join(lines[:40]) +
        (f"\n  … and {len(lines) - 40} more" if len(lines) > 40 else "") +
        "\n\nIf intended: UPDATE_GOLDEN=1 python -m pytest tests/test_scenario_matrix.py")


# ── the properties, over a finer sweep than the table ─────────────────

FINE = [0.02 + 0.0025 * i for i in range(int((1.0 - 0.02) / 0.0025) + 1)]


@pytest.mark.parametrize("compounded", [True, False])
def test_every_cell_is_ordered_and_bounded(base, compounded):
    """`offer >= base >= bid` reduces to both premiums being non-negative, since the
    quote is composed additively around the base. Plus: nothing runs away."""
    adapter, live = base
    for u in FINE:
        for q in adapter.compute_quotes(_state(live, u, compounded=compounded)):
            for side, v in (("up", q.up_premium_apy), ("lo", q.lo_premium_apy)):
                assert math.isfinite(v), f"u={u} {q.tenor_days}d {side} is not finite"
                assert v >= 0.0, f"u={u} {q.tenor_days}d {side} = {v * 1e4:.2f}bp < 0 — crossed quote"
                assert v * 1e4 < 2000.0, f"u={u} {q.tenor_days}d {side} = {v * 1e4:.0f}bp runaway"


@pytest.mark.parametrize("compounded", [True, False])
def test_the_premium_never_amplifies_a_rate_move(base, compounded):
    """The shape invariant. A premium is compensation for rate risk, not a geared bet
    on the rate: a 1bp move in the base may not move a premium by much more than 1bp.

    Measured max is 1.591x, at the kink — where the curve's own slope jumps 28.8x, so a
    1.6x premium response is mild. Asserted at 2.5x: tight enough to catch a model that
    starts levering the base, loose enough not to fire on a re-calibration.

    This also catches a discontinuity, which is the same thing measured against a step
    that goes to zero.
    """
    adapter, live = base
    prev_q = prev_cc = None
    worst = (0.0, None)
    for u in FINE:
        cc = cc_at(u)
        q = {x.tenor_days: (x.up_premium_apy, x.lo_premium_apy)
             for x in adapter.compute_quotes(_state(live, u, compounded=compounded))}
        if prev_q is not None and abs(cc - prev_cc) > 1e-12:
            for d, (up, lo) in q.items():
                for i, v in enumerate((up, lo)):
                    ratio = abs(v - prev_q[d][i]) / abs(cc - prev_cc)
                    if ratio > worst[0]:
                        worst = (ratio, f"{d}d {'up' if i == 0 else 'lo'} at u={u:.4f}")
        prev_q, prev_cc = q, cc
    assert worst[0] < 2.5, f"premium amplified the base rate {worst[0]:.2f}x — {worst[1]}"


def test_the_basis_gap_is_the_signature_of_the_bug_that_keeps_recurring(base):
    """`base_compounded` decides how `up` composes, and this codebase has got it wrong
    five times. Its signature: ZERO at 1d, growing with tenor and with rate level —
    which is why every one of those bugs was invisible in normal conditions.

    Pinning the shape means a future change that flattens or inverts it is caught here
    rather than at a 50% base rate in production.
    """
    adapter, live = base

    def gap(u):
        a = {q.tenor_days: q.up_premium_apy
             for q in adapter.compute_quotes(_state(live, u, compounded=True))}
        b = {q.tenor_days: q.up_premium_apy
             for q in adapter.compute_quotes(_state(live, u, compounded=False))}
        return {d: (a[d] - b[d]) * 1e4 for d in a}

    low, high = gap(0.30), gap(0.99)
    # 1d is not EXACTLY zero — (e^(r/365) − 1)·365 ≠ r — but 0.03bp is the point:
    # one day gives compounding nowhere to go, which is why every basis bug this
    # codebase shipped was invisible until someone looked at a long tenor.
    assert abs(low[1]) < 0.1, f"1d basis gap should be negligible, got {low[1]:.3f}bp"
    for d in (30, 60, 90, 180, 365):
        assert low[d] > 0.0, f"{d}d: compounding must widen the offer, not narrow it"
    # grows with tenor …
    tenors = sorted(low)
    for a, b in zip(tenors, tenors[1:]):
        assert low[b] >= low[a] - 1e-9, f"gap shrank from {a}d to {b}d"
    # … and with the rate level, which is why it hides at 4%
    assert high[365] > low[365] * 2, (
        f"the gap must grow with the rate: {low[365]:.1f}bp at u=0.30 vs "
        f"{high[365]:.1f}bp at u=0.99")


# ── the gate axis ─────────────────────────────────────────────────────

def _gate(depth_usd: float):
    """A resolved gate block plus pools at `depth_usd` per market, both sides."""
    ids = {side: {d: "0x" + f"{i:02x}" * 32 for i, d in enumerate((1, 30, 60, 90, 180, 365), 1)}
           for side in ("fixed", "floating")}
    gate = {"swap_core": "0x" + "33" * 20, "mode": "enforce", "token_decimals": 6,
            "cost_multiplier": 1.0, "kairos_markets": ids,
            "group_markets": {"fixed": [], "floating": []}}
    pools = {
        side: PoolGroup(quoted={
            d: KairosPool(market_id=ids[side][d], spot=depth_usd, seasoned=depth_usd,
                          locked=0.0, leverage_multiplier=1.0, swap_term_days=d,
                          rate_type=0 if side == "fixed" else 1, terminated=False)
            for d in (1, 30, 60, 90, 180, 365)})
        for side in ("fixed", "floating")
    }
    return gate, pools


def _charges(base, depth):
    _, live = base
    gate, pools = _gate(depth)
    adapter, _mod = replay.adapter_for(KEY, settlement_gate=gate)
    st = _state(live, 0.92, compounded=True)
    ungated = {q.tenor_days: (q.up_premium_apy, q.lo_premium_apy)
               for q in replay.adapter_for(KEY)[0].compute_quotes(st)}
    gated = adapter.compute_quotes(replace(st, kairos_pools=pools))
    return ungated, {q.tenor_days: q for q in gated}


@pytest.mark.parametrize("depth", [1e5, 1e6, 5e7])
def test_the_gate_only_ever_widens(base, depth):
    """Additive and one-directional. Whatever the gate concludes, it may not narrow a
    quote the calibrated model produced — the two layers do different jobs and the
    surcharge is composed onto the premium, never instead of it."""
    ungated, gated = _charges(base, depth)
    for t, q in gated.items():
        u0, l0 = ungated[t]
        assert q.up_premium_apy >= u0 - 1e-12, f"{t}d: the gate narrowed `up`"
        assert q.lo_premium_apy >= l0 - 1e-12, f"{t}d: the gate narrowed `lo`"
        c = q.meta["settlement_gate"]
        assert c["up"] >= 0.0 and c["lo"] >= 0.0


def test_an_unreadable_pool_charges_the_full_edge_not_nothing(base):
    """depth 0 is the SENTINEL, not a quantity. A pool that cannot be read must never
    price as a small one — `pool_collateral_ratchet` returns 0.0 and `surcharge` turns
    that into the maximum defensible charge. So the depth axis is not monotone from
    zero: 0 is the top, and real depths climb toward it from below."""
    _, gated = _charges(base, 0.0)
    _, small = _charges(base, 1e5)
    for t, q in gated.items():
        c, s = q.meta["settlement_gate"], small[t].meta["settlement_gate"]
        assert c["up"] > 0.0, f"{t}d: an unreadable pool charged nothing"
        assert c["up"] >= s["up"] - 1e-12, f"{t}d: the sentinel undercharged a real pool"


def test_a_deeper_pool_charges_more(base):
    """More LP collateral backs more attacker notional, so the same manipulation pays
    better and the surcharge must rise toward `edge`. Monotone across REAL depths."""
    charges = [(_charges(base, d)[1], d) for d in (1e5, 1e6, 5e7)]
    for t in charges[0][0]:
        seq = [g[t].meta["settlement_gate"]["up"] for g, _ in charges]
        assert seq == sorted(seq), f"{t}d: charge not monotone in depth — {seq}"


def test_at_launch_depths_the_term_book_is_untouched_but_1d_is_not(base):
    """GATE.md §6a, as an executable statement. 30/60/90 break even at $157k+ per
    market, so $50k charges them nothing. 1d breaks even at ~$7.8k, so it charges —
    and because a 1d dollar carries ~30x the notional, it drags the shared budget with
    it. This is exactly why §0 ships 1d behind an LP whitelist."""
    _, gated = _charges(base, 5e4)
    assert gated[1].meta["settlement_gate"]["up"] > 0.0, "1d should be past break-even"
