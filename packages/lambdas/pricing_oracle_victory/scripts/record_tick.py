#!/usr/bin/env python3
"""Record one market's tick against live RPC into a replayable fixture.

    python scripts/record_tick.py --network mainnet --model-key aaveUsdcBorrow

Reads only. Never posts, never signs, never touches AWS. The output lands in
`tests/fixtures/<network>-<modelKey>.json` and is replayed offline by
`tests/test_golden.py`.

Re-record when a legitimate change alters WHICH reads the adapter makes — the replay
matches batches by position and content, so it fails loudly rather than serving the
wrong answer. Do NOT re-record to make a golden diff go away: that diff is the point.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))

from dotenv import load_dotenv  # noqa: E402

load_dotenv(HERE / ".env.local")
os.environ.setdefault("RPC_QUORUM_MODE", "warn")   # one provider is fine for a recording

from handler import ADAPTERS  # noqa: E402
from tests.replay import FIXTURES, RecordingReader  # noqa: E402


def _unregistered(market: str):
    """Import an adapter class that handler.ADAPTERS does not list yet."""
    import importlib

    mod = importlib.import_module(f"adapters.{market}.adapter")
    cls = getattr(mod, f"{market.capitalize()}Adapter", None)
    if cls is None:
        raise SystemExit(f"no adapter class found for {market!r}")
    return cls


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--network", required=True, help="e.g. mainnet")
    ap.add_argument("--model-key", dest="model_key", required=True, help="e.g. aaveUsdcBorrow")
    ap.add_argument("--out", help="override the fixture path")
    args = ap.parse_args()

    from handler import _resolve_entry
    from models.registry import model_for

    model = model_for(args.model_key)
    label = f"{args.network}-{args.model_key}"
    entry = _resolve_entry(args.network, {"modelKey": args.model_key,
                                          "tenors": list(model.supported_tenors)})
    adapter_cls = ADAPTERS.get(model.protocol)
    if adapter_cls is None:
        # `morpho` is built and tested but still commented out of handler.ADAPTERS,
        # so it cannot run a real tick yet. Recording it anyway is the point: the
        # golden should exist BEFORE the registration line lands, not after.
        adapter_cls = _unregistered(model.protocol)
        print(f"note: {model.protocol!r} is not registered in handler.ADAPTERS — "
              "recording it directly")

    # An oracle need not be deployed to record: nothing here posts, so the
    # destination address is a placeholder. That is deliberate — the markets we
    # most want a golden for are the ones not live yet.
    adapter = adapter_cls(
        network=args.network,
        oracle="0x" + "00" * 20,
        tenors_days=tuple(entry["tenors"]),
        market_id=entry["marketId"],
        key=label,
        side=model.side,
        acknowledged_irm=None,
        settlement_gate=entry["settlement_gate"],
        table_path=model.table_path,
    )

    # Wrap the seam. Patched on the adapter's own module so the adapter builds a
    # recorder without knowing it.
    import data.quorum_reader as qr_mod
    module = sys.modules[adapter_cls.__module__]
    real = qr_mod.QuorumReader
    recorder: dict = {}

    def _factory(*a, **kw):
        rec = RecordingReader(real(*a, **kw))
        recorder["rec"] = rec
        return rec

    module.QuorumReader = _factory
    try:
        t0 = time.time()
        live = adapter.fetch_live_state(will_write=False)
        quotes = adapter.compute_quotes(live)
    finally:
        module.QuorumReader = real

    rec = recorder.get("rec")
    if rec is None:
        raise SystemExit(
            f"{label}: no QuorumReader was constructed — the adapter ran in "
            "single-provider mode. Unset RPC_QUORUM_MODE=off and retry."
        )

    payload = {
        "key": label,
        "recorded_at": int(time.time()),
        "now_ts": int(rec.anchor.timestamp),
        "anchor": {"number": rec.anchor.number,
                   "block_hash": rec.anchor.block_hash,
                   "timestamp": rec.anchor.timestamp},
        "label": rec.label,
        "batches": rec.batches,
    }
    out = Path(args.out) if args.out else FIXTURES / f"{label}.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(payload, indent=1, sort_keys=True) + "\n")

    calls = sum(len(b["calls"]) for b in rec.batches)
    print(f"{label}: {len(rec.batches)} batches / {calls} calls at block "
          f"{rec.anchor.number} ({rec.label}) in {time.time() - t0:.1f}s")
    print(f"  -> {out.relative_to(HERE)}  ({out.stat().st_size / 1024:.0f} KB)")
    for q in quotes:
        print(f"     {q.tenor_days:>4}d  up {q.up_premium_apy * 1e4:>8.2f}bp   "
              f"lo {q.lo_premium_apy * 1e4:>8.2f}bp")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
