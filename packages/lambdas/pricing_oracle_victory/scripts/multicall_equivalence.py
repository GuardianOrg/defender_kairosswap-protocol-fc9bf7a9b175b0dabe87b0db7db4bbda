#!/usr/bin/env python3
"""Prove that folding a tick's reads into Multicall3 changes no answer.

    python scripts/multicall_equivalence.py --event deploy/schedules.prod.json
    python scripts/multicall_equivalence.py --event deploy/schedules.prod.json \
        --chain mainnet --report /tmp/multicall.json

Reads only. Never posts, never signs, never pages Slack.

1. CAPTURE. Runs every enabled entry's real read path — `fetch_live_state`, the
   poster's gate read (`read_oracle_state`) and its clamp read — with
   `QuorumReader.run` wrapped, so every batch is recorded with each call's
   resolved block. Batches that raise (the V3.0 IRM probe on a V3.1+ pool) are
   kept: the revert is how the fallback is chosen.

2. REPLAY, on every trusted provider, at each call's recorded block:
   - reference: one direct eth_call per call — what `execute_calls` does today;
   - aggregate3: one Multicall3 `aggregate3(allowFailure=true)` per same-block
     group. Equivalent when every call that succeeds directly succeeds in the
     multicall with byte-identical returnData, and every call that reverts
     directly reports `success=False`;
   - executor: `data.quorum.execute_calls` on the whole batch, against what the
     reference predicts — the same response tuple, or a CallFailedError at the
     first reverting call. This is the check on the code prod actually runs.
   Reference and aggregate3 go over the provider's raw transport, so a failure
   is seen as the provider sent it. A provider that fails to answer (timeout,
   HTTP error, upstream fault) is retried; one that keeps failing leaves the
   read INCONCLUSIVE rather than mismatched.

Exit 0: every read of every tick agrees. 1: a mismatch. 2: no mismatch, but
the proof is incomplete — some reads could not be compared, a tick's capture
stopped early (only the batches read before the failure replay), or nothing
was replayed at all.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from collections import OrderedDict
from dataclasses import replace
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))

if __name__ == "__main__":
    # Script-only: tests import this module for replay_batch and must not inherit it.
    from dotenv import load_dotenv

    load_dotenv(HERE / ".env.local")
    os.environ.setdefault("AWS_PROFILE", "kairos")
    os.environ.setdefault("RPC_QUORUM_MODE", "warn")   # a capture may run on one provider

from typing import Optional  # noqa: E402

from web3 import Web3  # noqa: E402
from web3.exceptions import ContractLogicError  # noqa: E402

import monitoring.slack as slack  # noqa: E402

import schedules  # noqa: E402
from config import poa_for, rpc_quorum_mode  # noqa: E402
from data.multicall import MULTICALL3, aggregate3_calldata, decode_aggregate3  # noqa: E402
from data.quorum import CallFailedError, build_provider_pool, execute_calls  # noqa: E402
from data.quorum_reader import QuorumReader  # noqa: E402
from handler import _build_adapter, _resolve_entry  # noqa: E402
from output import poster  # noqa: E402


# ── capture ─────────────────────────────────────────────────────────────

def capture(entry: dict) -> tuple[list[dict], Optional[str]]:
    """Every batch one entry's tick reads, with each call pinned to its block,
    and why the capture is incomplete (None for a whole tick). The batches read
    before a failure still replay, but they are not the whole tick.

    A fail-open reader (the poster's gate and clamp reads) that cannot reach a
    quorum returns None without ever pinning an anchor. Its calls still replay,
    at the last anchor this tick pinned — multicall-vs-direct equivalence does
    not depend on which block — and the batch says so (`anchor_borrowed`). With
    no anchor to borrow, the batch is missing and the capture is incomplete."""
    batches: list[dict] = []
    missing: list[str] = []
    error = None
    last_anchor: list = [None]
    real_run = QuorumReader.run

    def recording_run(self, calls):
        rec = {"reader": self._name, "network": self._network, "calls": list(calls)}
        try:
            return real_run(self, calls)
        except Exception as e:  # noqa: BLE001 — recorded, then re-raised unchanged
            rec["error"] = f"{type(e).__name__}: {e}"[:300]
            raise
        finally:
            if self.anchor is not None:
                last_anchor[0] = self.anchor.number
            anchor = self.anchor.number if self.anchor is not None else last_anchor[0]
            if anchor is None:
                missing.append(self._name)
            else:
                rec["anchor_borrowed"] = self.anchor is None
                rec["calls"] = [c if c.block is not None else replace(c, block=anchor)
                                for c in rec["calls"]]
                batches.append(rec)

    QuorumReader.run = recording_run
    try:
        adapter = _build_adapter(entry)
        try:
            adapter.fetch_live_state(will_write=False)
        except Exception as e:  # noqa: BLE001 — the batches read so far still replay
            error = f"fetch_live_state raised {type(e).__name__}: {e}"[:300]
            print(f"  ! {error}")
        if entry["oracle"]:
            net, tenors = adapter.network, list(entry["tenors"])
            poster.read_oracle_state(entry["oracle"], tenors, network=net, live=False)
            poster._read_clamp_inputs_quorum(entry["oracle"], [t * 86400 for t in tenors],
                                             net, rpc_quorum_mode(live=False))
    finally:
        QuorumReader.run = real_run
    if missing:
        gap = f"no anchor to replay {len(missing)} batch(es) at: {sorted(set(missing))}"
        error = f"{error}; {gap}" if error else gap
    return batches, error


# ── replay ──────────────────────────────────────────────────────────────
#
# Every read lands as one of three outcomes:
#   ("ok", hex)          the call returned these bytes
#   ("revert", detail)   the call reverted — deterministic at a pinned block
#   ("transport", detail) the provider failed to answer (timeout, HTTP error,
#                        an upstream fault) — says nothing about the call
# Only ok-vs-ok with different bytes, or ok-vs-revert, is a MISMATCH. A transport
# outcome is retried; one that persists leaves that read INCONCLUSIVE.

TRANSPORT_ATTEMPTS = 3
TRANSPORT_BACKOFF_SECS = 2.0
_sleep = time.sleep                     # injectable for tests

# Uniblock reports an upstream (Chainstack) connection failure as a revert whose
# message carries this and whose `data` is a per-upstream error object.
_UPSTREAM_WRAPPER = "Errors from the following providers"


def classify_rpc_error(error: dict) -> str:
    """'revert' for a real EVM revert, 'transport' for anything else."""
    message = str(error.get("message", ""))
    data = error.get("data")
    if _UPSTREAM_WRAPPER in message or isinstance(data, dict):
        return "transport"
    if error.get("code") == 3 or "revert" in message.lower():
        return "revert"
    return "transport"


def _eth_call_raw(w3: Web3, to: str, data: str, block: int) -> tuple[str, str]:
    """One eth_call on the provider's raw transport — no middleware retries, and
    the JSON-RPC error body exactly as the provider sent it."""
    try:
        resp = w3.provider.make_request(
            "eth_call", [{"to": Web3.to_checksum_address(to), "data": data}, hex(block)])
    except Exception as e:  # noqa: BLE001 — HTTP error / timeout / reset
        return "transport", f"{type(e).__name__}: {e}"[:300]
    if resp.get("error") is not None:
        return classify_rpc_error(resp["error"]), json.dumps(resp["error"])[:600]
    return "ok", str(resp.get("result", "0x")).removeprefix("0x")


def _with_transport_retries(fn):
    for attempt in range(TRANSPORT_ATTEMPTS):
        out = fn()
        if out[0] != "transport":
            return out
        if attempt + 1 < TRANSPORT_ATTEMPTS:
            _sleep(TRANSPORT_BACKOFF_SECS * (attempt + 1))
    return out


def _direct(w3: Web3, call) -> tuple[str, str]:
    return _with_transport_retries(lambda: _eth_call_raw(w3, call.to, call.data, call.block))


def _aggregate(w3: Web3, calls, block: int):
    """('ok', [(outcome, hex), ...]) per member, or a transport/revert failure of
    the whole multicall."""
    def once():
        kind, raw = _eth_call_raw(w3, MULTICALL3, aggregate3_calldata(calls), block)
        if kind != "ok":
            return kind, raw
        try:
            members = decode_aggregate3(bytes.fromhex(raw), len(calls))
        except Exception as e:  # noqa: BLE001 — an undecodable answer is a provider fault
            return "transport", f"undecodable aggregate3 response: {e}"
        return "ok", [("ok" if ok else "revert", data.hex()) for ok, data in members]
    return _with_transport_retries(once)


def _by_block(calls) -> "OrderedDict[int, list[int]]":
    groups: OrderedDict[int, list[int]] = OrderedDict()
    for i, c in enumerate(calls):
        groups.setdefault(int(c.block), []).append(i)
    return groups


def _exc_is_transport(exc: BaseException) -> bool:
    """A CallFailedError from execute_calls caused by the provider, not the call."""
    cause = exc.__cause__ or exc
    if isinstance(cause, ContractLogicError):
        return _UPSTREAM_WRAPPER in str(cause) or isinstance(getattr(cause, "data", None), dict)
    if isinstance(cause, ValueError) and cause.args and isinstance(cause.args[0], dict):
        return classify_rpc_error(cause.args[0]) == "transport"
    return True


def _executor_verdict(w3: Web3, calls, ref) -> Optional[dict]:
    """None when execute_calls agrees with the reference; else a finding."""
    if any(kind == "transport" for kind, _ in ref):
        return {"kind": "inconclusive", "side": "executor",
                "why": "reference has a transport failure in this batch"}
    first_revert = next((i for i, (kind, _) in enumerate(ref) if kind == "revert"), None)
    finding = None
    for attempt in range(TRANSPORT_ATTEMPTS):
        try:
            got = [bytes(b).hex() for b in execute_calls(w3, calls)]
        except CallFailedError as e:
            idx = (e.detail or {}).get("call_index")
            if idx == first_revert and not _exc_is_transport(e):
                return None
            if _exc_is_transport(e):
                finding = {"kind": "inconclusive", "side": "executor", "call_index": idx,
                           "error": str(e)[:300]}
            else:
                return {"kind": "executor_failed", "call_index": idx,
                        "expected_call_index": first_revert, "error": str(e)[:300]}
        else:
            if first_revert is not None:
                return {"kind": "executor_succeeded", "expected_call_index": first_revert}
            bad = [i for i, (g, (_, d)) in enumerate(zip(got, ref)) if g != d]
            return {"kind": "executor_bytes_differ", "calls": bad} if bad else None
        if attempt + 1 < TRANSPORT_ATTEMPTS:
            _sleep(TRANSPORT_BACKOFF_SECS * (attempt + 1))
    return finding


def replay_batch(provider, batch: dict) -> dict:
    """One batch on one provider: reference vs aggregate3 vs executor."""
    calls = batch["calls"]
    groups = _by_block(calls)
    out = {"calls": len(calls), "groups": len(groups), "mismatches": [], "inconclusive": [],
           "transport_samples": [], "ref_s": 0.0, "mc_s": 0.0}

    def note_transport(detail):
        if len(out["transport_samples"]) < 3:
            out["transport_samples"].append(detail)

    t0 = time.time()
    ref = [_direct(provider.w3, c) for c in calls]
    out["ref_s"] = time.time() - t0
    for i, (kind, detail) in enumerate(ref):
        if kind == "transport":
            note_transport(detail)
            out["inconclusive"].append({"kind": "inconclusive", "side": "direct", "call": i,
                                        "block": int(calls[i].block), "error": detail[:300]})

    t0 = time.time()
    for block, idxs in groups.items():
        kind, got = _aggregate(provider.w3, [calls[i] for i in idxs], block)
        if kind == "transport":
            note_transport(got)
            out["inconclusive"].append({"kind": "inconclusive", "side": "aggregate3",
                                        "block": block, "calls": idxs, "error": got[:300]})
            continue
        if kind == "revert":        # allowFailure=true: the multicall itself must not revert
            out["mismatches"].append({"kind": "aggregate3_reverted", "block": block,
                                      "calls": idxs, "error": got[:300]})
            continue
        for i, (m_kind, m_data) in zip(idxs, got):
            r_kind, r_data = ref[i]
            if r_kind == "transport" or (r_kind, r_data) == (m_kind, m_data):
                continue
            if r_kind == m_kind == "revert":
                continue                                  # revert data may differ by node
            out["mismatches"].append({
                "kind": "aggregate3_differs", "call": i, "block": block,
                "to": calls[i].to, "selector": calls[i].data[:10],
                "direct": [r_kind, r_data[:130]], "aggregate3": [m_kind, m_data[:130]],
            })
    out["mc_s"] = time.time() - t0

    verdict = _executor_verdict(provider.w3, calls, ref)
    if verdict is not None:
        (out["inconclusive"] if verdict["kind"] == "inconclusive" else out["mismatches"]).append(verdict)
    return out


# ── driver ──────────────────────────────────────────────────────────────

def _tagged(results: list[dict], batches: list[dict], key: str) -> list[dict]:
    return [dict(f, batch=i, reader=batches[i]["reader"])
            for i, r in enumerate(results) for f in r[key]]


def verdict(report: list[dict]) -> tuple[int, str]:
    """(exit code, summary line). PASS needs every selected entry to have been
    captured whole AND replayed: a partial capture, an entry no provider
    replayed (e.g. `--provider uniblock` on a chain without Uniblock), or one
    that recorded no batches at all proves nothing about that entry, however
    well the others agree."""
    providers = [pr for row in report for pr in row["providers"].values()]
    if any(pr["mismatches"] for pr in providers):
        return 1, "FAIL: mismatches above"
    if not report:
        return 2, "INCONCLUSIVE: no entry was selected"
    partial = [row["key"] for row in report if row.get("capture_error")]
    if partial:
        return 2, f"INCONCLUSIVE: incomplete capture for {partial}; only the batches recorded were compared"
    unreplayed = [row["key"] for row in report if not row["providers"] or not row["batches"]]
    if unreplayed:
        return 2, f"INCONCLUSIVE: nothing was replayed for {unreplayed} (no provider selected, or no batches captured)"
    if any(pr["inconclusive"] for pr in providers):
        return 2, "INCONCLUSIVE: no mismatch, but some reads could not be compared"
    return 0, "PASS: every read is byte-identical"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--event", required=True, help="deploy/schedules.<env>.json")
    ap.add_argument("--chain", help="one chain of --event (default: every chain)")
    ap.add_argument("--key", action="append", dest="keys", metavar="MODEL_KEY",
                    help="only entries with this modelKey (repeatable; default: every entry)")
    ap.add_argument("--provider", help="replay only on providers whose URL contains this "
                                       "(e.g. uniblock); capture still uses the full quorum")
    ap.add_argument("--report", help="write the full JSON report here")
    args = ap.parse_args()
    slack._webhook_cache = ""                          # resolved as "no webhook": never pages

    chains = [c for c in schedules.chains(schedules.load(args.event)) if c["entries"]]
    if args.chain:
        chains = [c for c in chains if c["network"] == args.chain]
    if not chains:
        raise SystemExit(f"no enabled chain {args.chain or ''!r} in {args.event}")

    report = []
    for chain in chains:
        network = chain["network"]
        pool = build_provider_pool(network, poa=poa_for(network))
        providers = [p for p in pool.providers
                     if not args.provider or args.provider.lower() in p.url_redacted.lower()]
        names = [p.url_redacted for p in providers]
        print(f"\n== {network}: replaying on {len(names)} provider(s) {names}")
        for raw in chain["entries"]:
            if args.keys and raw.get("modelKey") not in args.keys:
                continue
            entry = _resolve_entry(network, raw)
            print(f"  .. {entry['key']}: capturing", flush=True)
            batches, capture_error = capture(entry)
            n_calls = sum(len(b["calls"]) for b in batches)
            n_groups = sum(len(_by_block(b["calls"])) for b in batches)
            readers = sorted({b["reader"] for b in batches})
            borrowed = sorted({b["reader"] for b in batches if b.get("anchor_borrowed")})
            row = {"network": network, "key": entry["key"], "batches": len(batches),
                   "calls": n_calls, "multicalls": n_groups, "readers": readers,
                   "anchor_borrowed": borrowed, "capture_error": capture_error,
                   "providers": {}}
            for p in providers:
                print(f"  .. {entry['key']}: replaying {len(batches)} batches on {p.url_redacted}",
                      flush=True)
                res = [replay_batch(p, b) for b in batches]
                row["providers"][p.url_redacted] = {
                    "mismatches": _tagged(res, batches, "mismatches"),
                    "inconclusive": _tagged(res, batches, "inconclusive"),
                    "transport_samples": [s for r in res for s in r["transport_samples"]][:5],
                    "ref_s": round(sum(r["ref_s"] for r in res), 2),
                    "mc_s": round(sum(r["mc_s"] for r in res), 2),
                }
            report.append(row)

            print(f"  {entry['key']:<32} {len(batches):>3} batches  "
                  f"{n_calls:>4} eth_calls -> {n_groups:>4} multicalls  readers {readers}")
            if borrowed:
                print(f"      replayed at the tick's last pinned anchor (no quorum of their own): {borrowed}")
            if capture_error:
                print(f"      PARTIAL CAPTURE: {capture_error}")
            if not providers or not batches:
                print("      NOT REPLAYED: "
                      + ("no provider selected on this chain" if not providers else "no batches captured"))
            for name, pr in row["providers"].items():
                status = (f"{len(pr['mismatches'])} MISMATCH" if pr["mismatches"]
                          else f"{len(pr['inconclusive'])} INCONCLUSIVE" if pr["inconclusive"]
                          else "OK")
                print(f"      {name:<48} {status:<15} direct {pr['ref_s']:>6.1f}s  "
                      f"multicall {pr['mc_s']:>6.1f}s")
                for m in (pr["mismatches"] + pr["inconclusive"])[:5]:
                    print(f"        - {json.dumps(m)}")
                for s in pr["transport_samples"][:2]:
                    print(f"        transport sample: {s}")

    if args.report:
        Path(args.report).write_text(json.dumps(report, indent=1) + "\n")
        print(f"\nreport -> {args.report}")
    code, message = verdict(report)
    print(f"\n{message}")
    return code


if __name__ == "__main__":
    raise SystemExit(main())
