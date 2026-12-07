"""The golden: one recorded mainnet tick per market, replayed, every number snapshotted.

WHAT THIS IS FOR. Every other test in this suite pins one function against inputs it
built itself. None of them answers the question a reviewer actually has about a pricing
change — *which of the posted numbers moved, and by how much?* A composition change
turns ~30 unit tests red and answers that nowhere.

This replays a real recorded tick through the REAL adapter — real ABI decode, real IRM
read, real utilization walk, real model, real settlement gate — and snapshots every
posted number plus the intermediate layers that produce it. A change that moves a number
shows up as a reviewable diff with the number in it.

IT PINS STABILITY, NOT CORRECTNESS. A golden diff does not mean you are wrong; it means
something moved and you should be able to say why. Correctness lives in the reasoning
documents (`review/ENGINE_*.md`, `review/GATE.md`) and in the unit tests. This protects
that reasoning from rotting silently.

TO RE-BASELINE, deliberately:

    UPDATE_GOLDEN=1 python -m pytest tests/test_golden.py

and put the resulting diff in the pull request. That diff IS the review.

TO RE-RECORD the chain data (only when a change legitimately alters WHICH reads happen):

    python scripts/record_tick.py --network mainnet --model-key aaveUsdcBorrow

Never re-record to make a golden diff disappear.

NOT COVERED HERE. The orchestrator shell above the adapter — precheck, posting policy,
signing, posting, notification — is sessions 10-13. This covers everything that computes
a number.
"""

from __future__ import annotations

import json
import os

import pytest

from tests import replay

FIXTURES = replay.FIXTURES
UPDATE = os.environ.get("UPDATE_GOLDEN") == "1"

# One recorded tick per market we can read today. Morpho is absent on purpose: its
# adapter fails closed without a deployed MorphoBaseRateV1 address (PR#830), so there is
# no tick to record until that lands. `test_every_recordable_market_has_a_fixture`
# guards against this list quietly falling behind.
BLOCKED = {
    "morpho-mainnet-cbbtc-usdc-borrow":
        "MorphoBaseRateV1 not deployed — fetch_live_state fails closed without it",
}


def _round(v):
    """Floats to 10dp. Enough to catch a sub-basis-point move, coarse enough that the
    last bits of a double do not churn the golden across machines."""
    if isinstance(v, float):
        return None if v != v else round(v, 10)
    if isinstance(v, dict):
        return {k: _round(x) for k, x in sorted(v.items())}
    if isinstance(v, (list, tuple)):
        return [_round(x) for x in v]
    return v


def _adapter_for(key: str):
    return replay.adapter_for(key)


def _replay(key: str, monkeypatch) -> dict:
    """Run the recorded tick and return the snapshot dict."""
    fixture = replay.load(key)
    adapter, mod = _adapter_for(key)

    monkeypatch.setenv("RPC_QUORUM_MODE", "require")   # never the single-provider path
    reader = fixture.reader()
    monkeypatch.setattr(mod, "QuorumReader", lambda *a, **kw: reader)

    live = adapter.fetch_live_state(will_write=False)
    quotes = adapter.compute_quotes(live)

    assert reader.exhausted, (
        f"{key}: the adapter made FEWER reads than the recording holds "
        "— a read was removed. Re-record if that is intended."
    )
    return {
        "key": key,
        "anchor_block": fixture.payload["anchor"]["number"],
        "state": _round(_state_of(live)),
        # A LIST, ordered by tenor, not a dict: `sort_keys` would order a dict of
        # tenor keys as 1, 180, 30, 365, 60, 90 — unreadable in the artifact that is
        # also meant to be read by a person.
        "quotes": [
            {
                "tenor_days": q.tenor_days,
                "up_bp": _round(q.up_premium_apy * 1e4),
                "lo_bp": _round(q.lo_premium_apy * 1e4),
                "meta": _round(q.meta),
            }
            for q in sorted(quotes, key=lambda q: q.tenor_days)
        ],
    }


def _state_of(live) -> dict:
    """The intermediate layer, so a diff says WHERE it moved and not just that it did.

    Deliberately field-by-field rather than `vars(live)`: a live-state object carries
    provider handles and raw sample arrays that would make the golden enormous and
    non-deterministic without telling anyone anything.
    """
    out = {}
    for name in ("u_incept", "base_compounded", "anchor_block", "quorum",
                 "tgt_cc", "implied_util"):
        v = getattr(live, name, None)
        if v is not None and not callable(v):
            out[name] = v
    u = getattr(live, "u_incept", None)
    if hasattr(u, "u_incept"):                    # Aave's UIncept wrapper
        out["u_incept"] = u.u_incept
    irm = getattr(live, "irm", None)
    if irm is not None:
        out["irm"] = {k: getattr(irm, k) for k in
                      ("u_kink", "base_rate", "slope1", "slope2")
                      if hasattr(irm, k)}
    base = getattr(live, "base_by_tenor", None)
    if base:
        out["base_by_tenor"] = {str(k): v for k, v in sorted(base.items())}
    return out


# ── the golden ────────────────────────────────────────────────────────

@pytest.mark.parametrize("key", replay.available())
def test_golden(key, monkeypatch):
    """Replay the recorded tick; every posted number must match the snapshot."""
    got = _replay(key, monkeypatch)
    path = FIXTURES / f"{key}.golden.json"

    if UPDATE or not path.exists():
        path.write_text(json.dumps(got, indent=1, sort_keys=True) + "\n")
        if not UPDATE:
            pytest.skip(f"wrote a new golden for {key} — review it and commit")
        return

    want = json.loads(path.read_text())
    if got == want:
        return

    # A bare dict-inequality assert on ~40 numbers is unreadable. Say what moved.
    lines = []
    by_tenor = lambda snap: {q["tenor_days"]: q for q in snap["quotes"]}
    W, G = by_tenor(want), by_tenor(got)
    for tenor in sorted(set(W) | set(G)):
        w, g = W.get(tenor, {}), G.get(tenor, {})
        for side in ("up_bp", "lo_bp"):
            a, b = w.get(side), g.get(side)
            if a != b:
                delta = f"{b - a:+.2f}bp" if isinstance(a, float) and isinstance(b, float) else "—"
                lines.append(f"  {tenor:>4}d {side}:  {a} -> {b}   ({delta})")
    if want.get("state") != got.get("state"):
        lines.append(f"  state: {want.get('state')} -> {got.get('state')}")
    if not lines:
        lines.append("  only `meta` moved (display/diagnostic fields)")
    raise AssertionError(
        f"{key}: the golden moved.\n" + "\n".join(lines) +
        "\n\nIf this is intended: UPDATE_GOLDEN=1 python -m pytest tests/test_golden.py"
        "\nand put the diff in the PR — that diff is the review."
    )


RECORDABLE = ("mainnet-aaveUsdcBorrow", "mainnet-aaveUsdcSupply")


def test_every_recordable_market_has_a_fixture():
    """A model that becomes recordable must not sit un-goldened. When Morpho's
    baseRate oracle lands, add it here and this fails until someone records the tick."""
    missing = set(RECORDABLE) - set(replay.available()) - set(BLOCKED)
    assert not missing, (
        f"no recorded tick for {sorted(missing)} — run "
        f"`python scripts/record_tick.py --network <net> --model-key <key>` for each"
    )
def test_the_replay_rejects_a_changed_read():
    """The fixture is matched by position AND content, so a reordered or extra read
    fails loudly instead of being served somebody else's answer. That failure mode is
    the whole reason this is not a bag of stubs."""
    from data.quorum import QuorumCall

    key = replay.available()[0]
    reader = replay.load(key).reader()
    with pytest.raises(AssertionError, match="does not match the recording"):
        reader.run([QuorumCall(to="0x" + "ee" * 20, data="0xdeadbeef")])


def test_replaying_past_the_end_is_an_error():
    key = replay.available()[0]
    fixture = replay.load(key)
    reader = fixture.reader(strict=False)
    for batch in fixture.payload["batches"]:
        try:
            reader.run([type("C", (), {"to": c["to"], "data": c["data"]})()
                        for c in batch["calls"]])
        except tuple(replay._error_class(n) for n in replay.REPLAYABLE_ERRORS):
            pass                      # a recorded revert — replayed, as it should be
    with pytest.raises(AssertionError, match="replay exhausted"):
        reader.run([])


def test_a_recorded_revert_is_replayed_as_a_revert():
    """Aave's V3.0 immutable getters revert on a V3.1 pool, and that revert is how
    `read_irm_params` CHOOSES the V3.1 path. A recorder that kept only successes
    replayed the fallback without the failure that selects it — the first bug this
    harness had, and the reason failures are first-class in the fixture."""
    from data.quorum import CallFailedError

    fixture = replay.load("mainnet-aaveUsdcBorrow")
    errors = [b for b in fixture.payload["batches"] if "error" in b]
    assert errors, "the recording should contain the V3.0 getter reverts"
    assert all(b["error"] == "CallFailedError" for b in errors)

    reader = fixture.reader(strict=False)
    reader.run([type("C", (), {"to": c["to"], "data": c["data"]})()
                for c in fixture.payload["batches"][0]["calls"]])
    with pytest.raises(CallFailedError):
        reader.run([type("C", (), {"to": c["to"], "data": c["data"]})()
                    for c in fixture.payload["batches"][1]["calls"]])
