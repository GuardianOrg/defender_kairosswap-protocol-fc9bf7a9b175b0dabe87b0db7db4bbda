"""Record a real tick's chain reads once; replay them forever, offline.

Every unit test in this suite hand-builds its inputs. That is the right shape for
pinning one function, and the wrong shape for answering the only question a reviewer
actually has about a pricing change: **which of the 36 posted numbers moved, and by how
much?** A composition change today turns ~30 unit tests red and answers that question
nowhere.

So: capture one tick's RPC traffic against mainnet, commit it, and replay it through the
REAL adapter — real decode, real IRM read, real utilization walk, real model, real gate.
The output is a golden table. Any future change that moves a number shows up as a diff.

THE SEAM IS `QuorumReader.run`. Every chain read on the pricing path goes through it —
one method, holding the pinned anchor across batches so the whole tick sees one block.
Recording there means the fixture captures exactly what the chain said, in call order,
and replay exercises everything above it including the ABI decode that four separate
bugs have hidden in.

WHAT A FIXTURE PINS, AND WHAT IT DOES NOT. It pins the chain, not the clock: `now_ts` is
recorded alongside so the settlement gate's EMA seasoning is reproducible. It does NOT
pin the premium tables — those are read from the repo, deliberately, so a recalibration
shows up as a golden diff rather than being masked by a frozen copy.

The orchestrator shell above the adapter (precheck / sign / post / notify) is NOT
covered here; that is sessions 10-13. This covers everything that computes a number.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Sequence

from data.quorum import Anchor, QuorumCall

FIXTURES = Path(__file__).parent / "fixtures"


# Exceptions a recorded batch may legitimately have RAISED, and which are therefore
# part of the control flow the golden must reproduce. `read_irm_params` is the live
# example: it tries Aave's V3.0 immutable getters, and a V3.1 pool reverts them — the
# revert IS how the fallback is chosen. A recorder that only captured successes would
# replay the fallback path without the failure that selects it, and the golden would
# diverge from the chain for a reason nobody could see.
REPLAYABLE_ERRORS = {
    "CallFailedError": "data.quorum",
    "DecodingError": "eth_abi.exceptions",
}


def _error_class(name: str):
    import importlib

    module = REPLAYABLE_ERRORS.get(name)
    if module is None:
        raise AssertionError(
            f"fixture records a {name} but that is not in REPLAYABLE_ERRORS — an "
            "integrity failure (quorum mismatch, stale anchor) must never be baked "
            "into a golden; re-record against a healthy provider set."
        )
    return getattr(importlib.import_module(module), name)


class RecordingReader:
    """Wraps a live `QuorumReader`, keeping every (calls, responses) pair in order.

    Batches that RAISE are recorded too — see REPLAYABLE_ERRORS. Dropping them was the
    first bug this harness had: the replay then took a different branch than the
    recording did, at the very first read.
    """

    def __init__(self, inner):
        self._inner = inner
        self.batches: list[dict] = []

    def run(self, calls: Sequence[QuorumCall]):
        entry = {"calls": [{"to": c.to, "data": c.data} for c in calls]}
        try:
            responses = self._inner.run(calls)
        except tuple(_error_class(n) for n in REPLAYABLE_ERRORS) as exc:
            entry["error"] = type(exc).__name__
            entry["error_message"] = str(exc)[:400]
            self.batches.append(entry)
            raise
        entry["responses"] = None if responses is None else [b.hex() for b in responses]
        self.batches.append(entry)
        return responses

    def __getattr__(self, name):          # anchor, label, degraded, …
        return getattr(self._inner, name)


class ReplayReader:
    """Serves a recorded fixture back in call order.

    Batches are matched by POSITION, not by content, and the call list is checked
    against the recording — so a change that reads different things, reads them in a
    different order, or adds a read fails loudly instead of silently replaying somebody
    else's answer. That check is the whole reason this is not just a dict of stubs: a
    reordered read on a pinned anchor is exactly the kind of change that looks harmless
    and is not.
    """

    def __init__(self, fixture: dict, *, strict: bool = True):
        self._batches = fixture["batches"]
        self._i = 0
        self._strict = strict
        a = fixture["anchor"]
        self.anchor = Anchor(number=a["number"], block_hash=a["block_hash"],
                             timestamp=a["timestamp"])
        self.label = fixture.get("label", "replay")
        self.degraded = False

    def run(self, calls: Sequence[QuorumCall]):
        if self._i >= len(self._batches):
            raise AssertionError(
                f"replay exhausted after {len(self._batches)} batches — the code under "
                "test reads MORE than the recording holds. Re-record the fixture."
            )
        batch = self._batches[self._i]
        self._i += 1
        if self._strict:
            want = [(c["to"].lower(), c["data"].lower()) for c in batch["calls"]]
            got = [(c.to.lower(), c.data.lower()) for c in calls]
            if want != got:
                raise AssertionError(
                    f"replay batch {self._i - 1} does not match the recording: the code "
                    f"under test now makes {len(got)} call(s) where {len(want)} were "
                    "recorded, or asks for different data. Re-record the fixture if the "
                    "change is intended."
                )
        if "error" in batch:
            raise _error_class(batch["error"])(batch.get("error_message", "replayed"))
        r = batch["responses"]
        return None if r is None else tuple(bytes.fromhex(h) for h in r)

    @property
    def exhausted(self) -> bool:
        return self._i == len(self._batches)


@dataclass(frozen=True)
class Fixture:
    key: str
    payload: dict

    @property
    def now_ts(self) -> int:
        return self.payload["now_ts"]

    def reader(self, **kw) -> ReplayReader:
        return ReplayReader(self.payload, **kw)


def load(key: str) -> Fixture:
    path = FIXTURES / f"{key}.json"
    if not path.exists():
        raise FileNotFoundError(
            f"no recorded tick for {key!r}. Record one with:\n"
            f"    python scripts/record_tick.py --key {key}"
        )
    return Fixture(key=key, payload=json.loads(path.read_text()))


def available() -> list[str]:
    return sorted(p.stem for p in FIXTURES.glob("*.json")
                  if not p.stem.endswith(".golden"))


def adapter_for(label: str, *, settlement_gate=None):
    """The adapter for `label` (`<network>-<modelKey>`), built through the same
    resolution the handler uses but never posting.

    `settlement_gate` overrides the entry's block — the shipped entries are all
    ungated, so the scenario matrix passes its own to exercise the gate axis.
    """
    import importlib

    from handler import _resolve_entry
    from models.registry import model_for

    network, model_key = label.split("-", 1)
    model = model_for(model_key)
    entry = _resolve_entry(network, {"modelKey": model_key,
                                     "tenors": list(model.supported_tenors)})
    mod = importlib.import_module(f"adapters.{model.protocol}.adapter")
    cls = getattr(mod, f"{model.protocol.capitalize()}Adapter")
    gate = settlement_gate if settlement_gate is not None else entry["settlement_gate"]
    return cls(
        network=network, oracle="0x" + "00" * 20,
        tenors_days=tuple(entry["tenors"]), market_id=entry["marketId"],
        key=label, side=model.side,
        acknowledged_irm=None,
        settlement_gate=gate,
        table_path=model.table_path,
    ), mod

def live_state(key: str, monkeypatch, *, settlement_gate=None):
    """Replay `key`'s recorded tick and return `(adapter, live_state, reader)`.

    The one way to get a REAL live state offline. Both the golden and the scenario
    matrix start here; the matrix then varies fields on it with `dataclasses.replace`.
    """
    fixture = load(key)
    adapter, mod = adapter_for(key, settlement_gate=settlement_gate)
    monkeypatch.setenv("RPC_QUORUM_MODE", "require")
    reader = fixture.reader()
    monkeypatch.setattr(mod, "QuorumReader", lambda *a, **kw: reader)
    return adapter, adapter.fetch_live_state(will_write=False), reader
