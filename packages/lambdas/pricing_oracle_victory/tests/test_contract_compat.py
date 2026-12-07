"""Session 14 — what we post vs what the deployed oracle accepts.

Every other test in this suite checks the lambda against itself. These check it
against the *contracts*, by reading `packages/hardhat/deployments/<net>/*.json` —
the constructor args of the oracles actually on chain.

That file is the only record of those parameters. The checked-in deploy script
(`deploy/dev/21_deploy_risk_rate_oracle.ts`) configures a different, older oracle
(`RiskRateOracle_aave_usdc`) with much tighter values — 100bp change cap, 1000bp
bound, 4h cadence — none of which is what shipped. Reading the script to answer
"what are our oracle parameters?" gives the wrong answer, confidently. So the
deployments artifact is the source of truth here, and these tests hold the two
sides together.

Each failure below is total, not partial: `_validateTenorsAndCadence` and
`_validateRateVector` revert the WHOLE `postRiskPremiums` call — all six tenors,
both sides — so a single mismatched number takes the entire curve down and the
oracle goes stale `maxAgeSec` later.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

WAD = 10**18
DEPLOYMENTS = (Path(__file__).resolve().parents[3] / "hardhat" / "deployments")

# Constructor arg positions of RiskRateOracle (see contracts/oracles/RiskRateOracle.sol).
_DESC, _MAX_AGE, _MAX_CHANGE, _MAX_BOUND, _MIN_BOUND = 0, 1, 2, 3, 4
_ABS_MAX, _ABS_MIN, _MIN_INTERVAL, _BUCKETS = 5, 6, 7, 8
_SIGNERS, _REQUIRED = 9, 10


def _deployed_risk_oracles():
    """Every deployed RiskRateOracle, as (label, args). Skips the whole module if the
    hardhat package is absent (the lambda ships alone in its deployment image)."""
    if not DEPLOYMENTS.is_dir():
        pytest.skip("hardhat deployments not present")
    out = []
    for f in sorted(DEPLOYMENTS.glob("*/RiskRateOracle_*.json")):
        args = json.loads(f.read_text()).get("args")
        if args and len(args) > _REQUIRED:
            out.append((f"{f.parent.name}/{f.stem}", args))
    if not out:
        pytest.skip("no deployed RiskRateOracle artifacts")
    return out


# The oracles the lambda actually posts to are the ENABLED entries of the checked-in
# schedule files, each resolved through the handler exactly as a tick would. Every
# enabled entry must have a deployment artifact on its chain, found by ADDRESS —
# the artifact name is informational, the address is what the lambda posts to.
SCHEDULES = sorted((Path(__file__).resolve().parent.parent / "deploy").glob("schedules.*.json"))


def _scheduled():
    """[(label, resolved entry, deployment args)] for every enabled oracle that has
    a deployment artifact, deduplicated across environments by (network, address)."""
    import schedules
    from handler import _resolve_entry

    by_addr = {}
    for f in sorted(DEPLOYMENTS.glob("*/RiskRateOracle_*.json")) if DEPLOYMENTS.is_dir() else []:
        d = json.loads(f.read_text())
        if d.get("args") and len(d["args"]) > _REQUIRED:
            by_addr[(f.parent.name, d["address"].lower())] = d["args"]
    out, seen = [], set()
    for f in SCHEDULES:
        for ch in schedules.chains(schedules.load(f)):
            for raw in ch["entries"]:
                key = (ch["network"], raw["riskPremiumContract"].lower())
                if key in seen:
                    continue
                seen.add(key)
                args = by_addr.get(key)
                if args is None:
                    continue
                e = _resolve_entry(ch["network"], raw)
                e["period_sec"] = ch["period_sec"]
                out.append((e["key"], e, args))
    return out


def _ours():
    if not DEPLOYMENTS.is_dir():
        pytest.skip("hardhat deployments not present")
    out = [(label, args) for label, _, args in _scheduled()]
    if not out:
        pytest.skip("no scheduled oracle has a deployment artifact")
    return out


def _entry_for(label: str) -> dict:
    for lab, e, _ in _scheduled():
        if lab == label:
            return e
    raise AssertionError(label)


def _ours_with_engine(engine: str):
    return [(label, args) for label, args in _ours()
            if _entry_for(label)["engine"] == engine]


# ── the posted floor / bound tie ──────────────────────────────────────
#
# The oracle holds every posted side at or above minRateBoundWad; the poster's
# `_clamp_rate_changes` lifts a lower side to it rather than bouncing the post.
# The two repos have nothing connecting that bound to what the lambda can post.
# For the utilization engines the lowest postable number is ZERO: `minWidthBps`
# (or FLOOR_PREMIUM) floors the WIDTH, but the center shifts (window, curve
# change) are applied after it and only the zero clamp stops the posted number.
# A bound above 0 therefore replaces a discounted side with the parameter,
# silently. The 1-day oracles already set 0; the util-bucket oracles are to
# follow (the deployments artifact records the constructor's 50bp until the
# on-chain change is reflected there, and this test warns for exactly that long).

def _posted_floor(label: str) -> float:
    """The lowest premium the engine posting to this oracle can emit."""
    e = _entry_for(label)
    if e["engine"] == "signal":
        return e["signal_params"].floor_min
    return 0.0                               # the zero clamp after the center shifts


def test_the_oracle_bound_is_not_above_what_the_lambda_can_post():
    """A bound above the posted floor is a warning, not a failure: posts land,
    the lifted side is the parameter's number rather than the model's, which is
    the state between this lambda's deploy and the bound change."""
    import warnings
    for label, args in _ours():
        min_bound = int(args[_MIN_BOUND]) / WAD
        floor = _posted_floor(label)
        if floor < min_bound:
            warnings.warn(
                f"{label}: the lambda can post down to {floor * 1e4:g}bp but the "
                f"deployments artifact says minRateBoundWad={min_bound * 1e4:g}bp — a side "
                "under the bound is lifted to it (priced by the parameter) until the bound "
                "is lowered and recorded here", stacklevel=1)


def test_the_signal_oracle_sets_no_bound_of_its_own():
    """The 1-day market's oracle sets minRateBoundWad = 0 while its model floors
    at `floor_min` (1bp shipped), so the tie above does NOT hold there — asserted
    rather than left as a silent exemption from a rule every other oracle follows.

    The bound is a backstop against the lambda posting wrong-low (an engine bug, a
    bad runtime override). It is given up because the loss it guards — LPs writing
    the fixed side uncompensated — is bounded by a deliberately small pool, and
    because `compute_signal_premium` clamps every posted side at `floor_min`
    regardless of what the parameters say.
    """
    for label, args in _ours_with_engine("signal"):
        bound = int(args[_MIN_BOUND]) / WAD
        assert bound == 0.0, f"{label}: expected minRateBoundWad=0, got {bound}"
        assert _posted_floor(label) > bound


def test_every_enabled_oracle_has_a_deployment_artifact():
    """Every per-oracle test in this file is VACUOUS for an oracle whose artifact is
    not in `deployments/` — `_ours()` yields only addresses that exist on disk, so
    an empty loop passes. This is the tripwire: an ENABLED entry whose address has
    no committed artifact on its chain fails here rather than at the first post."""
    import schedules

    if not DEPLOYMENTS.is_dir():
        pytest.skip("hardhat deployments not present")
    deployed = {(f.parent.name, json.loads(f.read_text()).get("address", "").lower())
                for f in DEPLOYMENTS.glob("*/RiskRateOracle_*.json")}
    problems = []
    for f in SCHEDULES:
        for ch in schedules.chains(schedules.load(f)):
            for raw in ch["entries"]:
                if (ch["network"], raw["riskPremiumContract"].lower()) not in deployed:
                    problems.append(f"{f.name}: {ch['network']}-{raw['modelKey']} → "
                                    f"{raw['riskPremiumContract']} has no artifact under {DEPLOYMENTS}")
    assert not problems, (
        "enabled oracles whose contract is not under compat test:\n  " + "\n  ".join(problems)
        + "\nDeploy it and commit the artifact, so the oracle's bounds, tenor vector, "
        "cadence and floor are checked against the model."
    )


# ── the tenor vector ──────────────────────────────────────────────────

def test_the_posted_tenors_match_the_deployed_buckets_in_order():
    """`_validateTenorsAndCadence` compares element by element (TenorMismatch), so a
    reordering is as fatal as a wrong tenor — and reordering is exactly what an
    innocuous config edit does."""
    for label, args in _ours():
        buckets = tuple(int(b) for b in args[_BUCKETS])
        ours = tuple(int(d) * 86400 for d in _entry_for(label)["tenors"])
        assert ours == buckets, (
            f"{label}: entry tenors {[t // 86400 for t in ours]}d != deployed "
            f"tenorBuckets {[b // 86400 for b in buckets]}d"
        )


# ── the range the clamp has to work in ────────────────────────────────

def test_every_scenario_premium_fits_inside_the_deployed_bounds():
    """The clamp keeps posts legal, but a target outside the bounds is a number the
    oracle cannot represent — the quote lands at the bound instead of at the model,
    and the LP is priced by the parameter rather than by the risk."""
    golden = json.loads(
        (Path(__file__).parent / "fixtures" / "scenario_matrix.golden.json").read_text())
    premiums = [v for row in golden["rows"]
                for side in ("up_bp", "lo_bp") for v in row[side]]

    for label, args in _ours_with_engine("util_bucket"):
        lo_bp = int(args[_MIN_BOUND]) / WAD * 1e4
        hi_bp = int(args[_MAX_BOUND]) / WAD * 1e4
        assert min(premiums) >= lo_bp, f"{label}: {min(premiums):g}bp below bound {lo_bp:g}bp"
        assert max(premiums) <= hi_bp, f"{label}: {max(premiums):g}bp above bound {hi_bp:g}bp"


def test_the_worst_state_move_converges_in_one_post():
    """`maxRateChangeWad` caps the per-post move while the stored rate is fresh. If the
    largest legitimate move needs several posts, a fast regime change spends that many
    cadence intervals converging — against a 24h staleness window."""
    golden = json.loads(
        (Path(__file__).parent / "fixtures" / "scenario_matrix.golden.json").read_text())
    state = [r for r in golden["rows"] if r["axis"] == "state"]
    worst = max(
        abs(state[i + 1][side][j] - state[i][side][j])
        for i in range(len(state) - 1)
        for side in ("up_bp", "lo_bp")
        for j in range(len(golden["tenors_days"]))
    )
    for label, args in _ours_with_engine("util_bucket"):
        cap_bp = int(args[_MAX_CHANGE]) / WAD * 1e4
        assert worst <= cap_bp, (
            f"{label}: worst adjacent-state move {worst:.0f}bp exceeds maxRateChangeWad "
            f"{cap_bp:.0f}bp — needs {int(worst // cap_bp) + 1} posts to converge"
        )


# The live Aave mainnet USDC curve the signal market prices against — the same
# numbers as the mainnet entries' acknowledgedIrm in deploy/schedules.*.json.
# Update both together: the bound below scales with slope1 + slope2.
_SIGNAL_LIVE_IRM = dict(r0=0.0, r1=0.04, r2=0.10)


def signal_worst_one_tick_move_bp(params, irm=_SIGNAL_LIVE_IRM, tenor_days=1) -> float:
    """`models.signal_premium.worst_one_tick_move` at the acknowledged curve, in bp.
    The same function the calibrator uses to exclude parameter sets the deployed
    cap could not land in one post."""
    from models.signal_premium import worst_one_tick_move

    return worst_one_tick_move(params, tenor_days=tenor_days, **irm) * 1e4


def test_the_signal_engines_worst_move_converges_in_one_post():
    """The signal engine's counterpart to the test above. Its guards are only
    guards if they land in ONE post: a floor that `maxRateChangeWad` spreads over
    several posts — each gated by `minUpdateIntervalSec` — is a slow ramp during
    exactly the hours it exists to close.

    The worst move is enumerated over the corners of the state box, so it covers
    the kappa terms and both guards (each capped at slope2) at whatever kappa the
    calibrator chose; production's 20pp cap clears it.
    Vacuous until the 1-day oracle is deployed and enabled in a schedule file —
    `test_every_enabled_oracle_has_a_deployment_artifact` forces that at
    activation, so this fires exactly when it starts to matter.
    """
    for label, args in _ours_with_engine("signal"):
        e = _entry_for(label)
        cap_bp = int(args[_MAX_CHANGE]) / WAD * 1e4
        for t in e["tenors"]:
            worst = signal_worst_one_tick_move_bp(e["signal_params"], tenor_days=t)
            assert worst <= cap_bp, (
                f"{label}: a spike can move the {t}d quote {worst:.0f}bp in one tick, "
                f"maxRateChangeWad is {cap_bp:.0f}bp — the ratchet needs "
                f"{int(worst // cap_bp) + 1} posts to land"
            )


def test_the_signal_worst_move_bound_is_what_the_deploy_notes_say():
    """The number ENGINE_SIGNAL.md hands the oracle deployer, derived rather than
    copied: the guards alone reach slope2 (10pp in CC), so at the acknowledged
    curve the one-tick worst move sits between 10pp and 20pp at the shipped
    parameters; the production cap clears it and a cap copied from the 1000bp
    legacy oracle would not."""
    from models.signal_premium import load_params

    worst = signal_worst_one_tick_move_bp(load_params())
    assert 1000.0 < worst <= 2000.0, worst


# ── cadence ───────────────────────────────────────────────────────────

def test_the_tick_is_not_faster_than_the_contract_cadence_floor():
    """`observedAt < lastObservedAt + minUpdateIntervalSec` reverts UpdateTooFrequent.
    The lambda does not read that parameter, so it would simply bounce every tick until
    the cooldown cleared."""
    for label, args in _ours():
        period = _entry_for(label)["period_sec"]
        assert period >= int(args[_MIN_INTERVAL]), (
            f"{label}: minUpdateIntervalSec={int(args[_MIN_INTERVAL])}s exceeds the "
            f"{period // 60}-minute tick — a drifting market bounces UpdateTooFrequent"
        )


def test_the_heartbeat_fits_inside_the_deployed_staleness_window():
    """Per market, not per deployment. Each oracle carries its own maxAgeSec and
    each market its own heartbeat, and the 1-day market runs both far tighter than
    production — a single global comparison would check the wrong pair for it."""
    for label, args in _ours():
        heartbeat = _entry_for(label)["posting"].heartbeat_hours
        assert heartbeat * 3600 < int(args[_MAX_AGE]) * 0.5, (
            f"{label}: heartbeat {heartbeat}h leaves too little margin against "
            f"maxAgeSec {int(args[_MAX_AGE]) / 3600:g}h"
        )


# ── signing ───────────────────────────────────────────────────────────

def test_a_single_signature_is_enough():
    """The lambda holds exactly one KMS key. `requiredSignatures > 1` would mean every
    post reverts InsufficientSignatures — a deployment choice that silently makes the
    lambda unable to post at all."""
    for label, args in _ours():
        assert int(args[_REQUIRED]) == 1, (
            f"{label}: requiredSignatures={args[_REQUIRED]} but the lambda signs once"
        )


# ── the signal engine's base window vs the served market's ring ───────
#
# The 1-day engine reconstructs its own base TWAR over `data.index_history.TWAR_HOURS`
# and references its momentum signal to a calm level that is only correct against
# a strike holding the nightly routine exactly once. The strike is whatever ring the
# market's base wrapper points at. If the two windows differ, the momentum charge is
# removed from a strike that still double-counts the spike, and the panel puts the
# floating buyer's post-spike trade at +21% mean ROC. So the engine's window is
# pinned to the deployed ring's — this test is what keeps the window change from
# landing ahead of the market migration that makes it safe.
#
# Only rows on a real token are pinned. The kUSD-AAVE-V3-1D test market (MockERC20,
# mintable by the deployer) was deliberately left on the 12h wrappers when the
# real-USDC pair was recreated on the 24h stack (#1297); it reads the same premium
# posts, so its quotes are off by the 12h/24h mismatch — funny money, no one can
# profit in real value, and it is no longer a twin of the live market by its own
# row comment. A real-token 1d row on any other ring window fails this test.

PROD_MARKETS = DEPLOYMENTS.parent / "tasks" / "prodMarkets.config.ts"
_RING_WINDOW_ARG = 2                     # IndexBaseRateV1(source, minimum, twarWindowSec, ...)
_WRAPPER_DOWNSTREAM_ARG = 2              # UpgradableTenorRateOracle(tenor, convention, downstream, owner)


def _mainnet_one_day_base_wrappers() -> list[tuple[str, str]]:
    """(market id, baseSwapRateOracle deployment name) for every mainnet 1d row on
    a real token (MockERC20 test markets excluded)."""
    import re

    if not PROD_MARKETS.is_file():
        pytest.skip("prodMarkets.config.ts not present")
    text = PROD_MARKETS.read_text()
    start = text.find("[chains.mainnet.id]: [")
    assert start >= 0, "mainnet block not found in prodMarkets.config.ts"
    rows = re.findall(
        r'id:\s*"([^"]+-1D)"[\s\S]*?baseSwapRateOracle:\s*"([^"]+)"[\s\S]*?swapToken:\s*([^,\n]+)',
        text[start:],
    )
    rows = [(mid, wrapper) for mid, wrapper, token in rows if "MockERC20" not in token]
    if not rows:
        pytest.skip("no mainnet 1d market rows on a real token")
    return rows


def _deployment(name: str) -> dict:
    f = DEPLOYMENTS / "mainnet" / f"{name}.json"
    assert f.is_file(), f"{name}: no mainnet deployment artifact"
    return json.loads(f.read_text())


def _ring_of(address: str) -> dict:
    """Follow a wrapper's downstream to the IndexBaseRateV1 ring it reads — through
    a RawIndexBaseRateV1 view (a one-arg constructor over the ring) if present."""
    by_addr = {json.loads(f.read_text())["address"].lower(): f
               for f in (DEPLOYMENTS / "mainnet").glob("*IndexBaseRateV1_*.json")}
    f = by_addr.get(address.lower())
    assert f is not None, f"no mainnet IndexBaseRateV1 artifact at {address}"
    d = json.loads(f.read_text())
    if len(d["args"]) == 1:                      # RawIndexBaseRateV1(ring)
        return _ring_of(d["args"][0])
    return d


def test_the_signal_engines_base_window_is_the_one_day_markets_ring_window():
    from data.index_history import TWAR_HOURS

    for market_id, wrapper_name in _mainnet_one_day_base_wrappers():
        wrapper = _deployment(wrapper_name)
        ring = _ring_of(wrapper["args"][_WRAPPER_DOWNSTREAM_ARG])
        window_sec = int(ring["args"][_RING_WINDOW_ARG])
        assert window_sec == TWAR_HOURS * 3600, (
            f"{market_id}: base wrapper {wrapper_name} reads a ring with a "
            f"{window_sec // 3600}h window, but the signal engine reconstructs a "
            f"{TWAR_HOURS}h base. The calm-level momentum reference is only safe "
            "against a strike holding the nightly routine exactly once — recreate "
            "the market on the matching ring (or move TWAR_HOURS with it), never "
            "one without the other"
        )


# ── the strike error's ring ───────────────────────────────────────────
#
# The signal engine prices the strike error of the ring behind each 1-day entry's
# `baseRateOracle` (data.strike_error). That wrapper must be the one the market
# strikes on, and the error's physical bound — set by the ring's anchor spacing —
# must still let a worst-case post land in one tick.

_RING_SPACING_ARG = 3                    # IndexBaseRateV1(source, minimum, window, minSpacingSec, ...)


def _wrapper_deployment(address: str) -> tuple[str, dict]:
    for f in (DEPLOYMENTS / "mainnet").glob("UpgradableTenorRateOracle_*.json"):
        d = json.loads(f.read_text())
        if d["address"].lower() == address.lower():
            return f.stem, d
    raise AssertionError(f"no mainnet UpgradableTenorRateOracle artifact at {address}")


def _signal_entries():
    out = [(label, e, args) for label, e, args in _scheduled() if e["engine"] == "signal"]
    if not out:
        pytest.skip("no scheduled signal oracle has a deployment artifact")
    return out


def test_each_signal_entrys_wrapper_is_a_one_day_markets_base_wrapper():
    from data.index_history import TWAR_HOURS

    one_day = {name for _, name in _mainnet_one_day_base_wrappers()}
    for label, e, _ in _signal_entries():
        name, wrapper = _wrapper_deployment(e["base_rate_oracle"])
        assert name in one_day, (
            f"{label}: baseRateOracle {name} is not the base wrapper of any real-token "
            "mainnet 1d market — the strike error would be measured on a ring nobody "
            "strikes on"
        )
        ring = _ring_of(wrapper["args"][_WRAPPER_DOWNSTREAM_ARG])
        assert int(ring["args"][_RING_WINDOW_ARG]) == TWAR_HOURS * 3600, label


def test_the_signal_worst_move_with_the_strike_error_still_lands_in_one_post():
    """The strike-error corner lands on top of the worst signal state. Its bound is
    `(r1 + r2)·span/(4W)` with `span` the ring's anchor spacing — a keeper that
    falls behind widens a bracket and can push a post past the cap, which the
    poster then clamps across ticks; on schedule it must fit in one."""
    from models.signal_premium import strike_error_cap, worst_one_tick_move

    for label, e, args in _signal_entries():
        _, wrapper = _wrapper_deployment(e["base_rate_oracle"])
        ring = _ring_of(wrapper["args"][_WRAPPER_DOWNSTREAM_ARG])
        window, spacing = int(ring["args"][_RING_WINDOW_ARG]), int(ring["args"][_RING_SPACING_ARG])
        irm = e["acknowledged_irm"]
        cap = strike_error_cap(irm["slope1"], irm["slope2"], spacing, window)
        cap_bp = int(args[_MAX_CHANGE]) / WAD * 1e4
        for t in e["tenors"]:
            worst = worst_one_tick_move(e["signal_params"], r0=irm["base_rate"], r1=irm["slope1"],
                                        r2=irm["slope2"], tenor_days=t,
                                        strike_error_cap_cc=cap) * 1e4
            assert worst <= cap_bp, (
                f"{label}: with the strike error at its bound ({cap * 1e4:.0f}bp) the {t}d "
                f"quote can move {worst:.0f}bp in one tick against maxRateChangeWad {cap_bp:.0f}bp"
            )
