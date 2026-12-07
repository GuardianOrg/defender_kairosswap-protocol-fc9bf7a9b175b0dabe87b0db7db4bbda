"""The per-environment schedule file: which oracles run, on which chain, how often.

    deploy/schedules.<env>.json
    {
      "defaults": {"schedule": "rate(15 minutes)"},
      "chains": {
        "<network>": {
          "schedule": "rate(15 minutes)",          # optional; overrides defaults
          "periodSec": 900,                        # required only with cron(...)
          "oracles": [ {<entry>, "enabled": true|false, "_note": "…"}, … ]
        }
      }
    }

An <entry> is exactly what the handler receives (see handler.ENTRY_FIELDS):
riskPremiumContract, modelKey, tenors, and the optional knobs. `enabled` and
`_`-prefixed keys are file-only: deploy strips disabled entries and comments,
and sends the rest verbatim as ONE EventBridge schedule per chain with the
payload {"network": <network>, "oracles": [<enabled entries>]}.

Entries run in list order inside one invocation (same-chain sends are
serialized by construction), so put the most important oracle FIRST.

Used by deploy/deploy.sh (validate + emit), scripts/preflight.py, run_local.py
(--event) and the contract-compat tests. At runtime only the daily digest
reads it: deploy/ is dockerignored EXCEPT the schedule files, so the running
lambda can list the oracles its own deploy enabled (`enabled_labels`).

    python3 -m schedules validate deploy/schedules.prod.json [--timeout 600]
    python3 -m schedules chains   deploy/schedules.prod.json   # TSV per chain
    python3 -m schedules oracles  deploy/schedules.prod.json   # TSV per enabled oracle
    python3 -m schedules labels   deploy/schedules.prod.json
    python3 -m schedules payload  deploy/schedules.prod.json --chain base
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

from config import NETWORKS

DEFAULT_SCHEDULE = "rate(15 minutes)"
_RATE = re.compile(r"^rate\((\d+) (minute|minutes|hour|hours|day|days)\)$")
_CRON = re.compile(r"^cron\(.+\)$")
_ADDR = re.compile(r"^0x[0-9a-fA-F]{40}$")
_UNIT_SEC = {"minute": 60, "minutes": 60, "hour": 3600, "hours": 3600, "day": 86400, "days": 86400}


class ScheduleError(ValueError):
    pass


def load(path: str | Path) -> dict:
    p = Path(path)
    try:
        return json.loads(p.read_text())
    except FileNotFoundError:
        raise ScheduleError(f"{p}: not found")
    except json.JSONDecodeError as e:
        raise ScheduleError(f"{p}: invalid JSON ({e})")


def period_sec(expr: str, explicit: int | None) -> int:
    m = _RATE.match(expr)
    if m:
        return int(m.group(1)) * _UNIT_SEC[m.group(2)]
    if _CRON.match(expr):
        if explicit is None:
            raise ScheduleError(f"schedule {expr!r} is cron — declare periodSec alongside it")
        return int(explicit)
    raise ScheduleError(f"schedule {expr!r} must be rate(N minutes|hours) or cron(...)")


def label_for(network: str, entry: dict) -> str:
    return f"{network}-{entry.get('modelKey') or '?'}"


def deployed_file(environment: str) -> Path:
    """deploy/schedules.<env>.json beside this module — in a checkout and in the
    image alike. deploy.sh builds the image and the EventBridge schedules from
    the same tree, so with the default SCHEDULES_FILE the two cannot disagree."""
    return Path(__file__).resolve().parent / "deploy" / f"schedules.{environment}.json"


def enabled_labels(path: str | Path) -> list[str]:
    """Sorted labels of every enabled entry across all chains."""
    return sorted(label_for(c["network"], e) for c in chains(load(path)) for e in c["entries"])


def enabled(entry: dict) -> bool:
    """`enabled` is optional and defaults to True; when present it must be a JSON
    boolean. Anything else (`"false"`, 0, null) raises rather than being read as
    "on" — an oracle must not start posting because of a quoting typo."""
    v = entry.get("enabled", True)
    if not isinstance(v, bool):
        raise ScheduleError(
            f"{entry.get('modelKey') or '?'}: enabled={v!r} must be a JSON boolean (true/false)"
        )
    return v


def _strip(entry: dict) -> dict:
    """The entry as the handler should receive it: no file-only keys."""
    return {k: v for k, v in entry.items() if k != "enabled" and not str(k).startswith("_")}


def chains(doc: dict) -> list[dict]:
    """[{network, schedule, period_sec, entries(enabled, stripped), all_entries}] in file order."""
    defaults = doc.get("defaults") or {}
    out = []
    for network, cfg in (doc.get("chains") or {}).items():
        expr = str(cfg.get("schedule") or defaults.get("schedule") or DEFAULT_SCHEDULE)
        out.append({
            "network": network,
            "schedule": expr,
            "period_sec": period_sec(expr, cfg.get("periodSec", defaults.get("periodSec"))),
            "all_entries": list(cfg.get("oracles") or []),
            "entries": [_strip(e) for e in (cfg.get("oracles") or []) if enabled(e)],
        })
    return out


def payload(chain: dict) -> dict:
    return {"network": chain["network"], "oracles": chain["entries"]}


def validate(doc: dict, *, timeout_sec: int | None = None) -> list[str]:
    """Raise ScheduleError on the first hard failure; return warnings.

    Enabled entries must fully resolve through handler._resolve_entry (known
    model, reserve on that chain, tenors inside the model's support, knob blocks
    well-formed). Disabled entries are checked for shape only — an empty address
    or a model that has no adapter yet is allowed there, so an oracle can be
    listed before it can run.
    """
    from handler import ENTRY_FIELDS, _resolve_entry  # lazy: handler imports adapters

    warnings: list[str] = []
    if not isinstance(doc.get("chains"), dict) or not doc["chains"]:
        raise ScheduleError("schedule file needs a non-empty 'chains' object")
    try:
        resolved_chains = chains(doc)
    except ScheduleError:
        raise
    except (TypeError, AttributeError) as e:
        raise ScheduleError(f"malformed chains block: {e}") from e
    for ch in resolved_chains:
        net = ch["network"]
        if net not in NETWORKS:
            raise ScheduleError(f"chain {net!r} is not in config.json networks ({sorted(NETWORKS)})")
        if timeout_sec is not None and ch["period_sec"] <= timeout_sec:
            raise ScheduleError(
                f"{net}: schedule period {ch['period_sec']}s must exceed the Lambda "
                f"timeout {timeout_sec}s, or one tick can overlap the next"
            )
        if not isinstance(ch["all_entries"], list):
            raise ScheduleError(f"{net}: 'oracles' must be a list")
        seen_labels: dict[str, str] = {}
        seen_addrs: dict[str, str] = {}
        for raw in ch["all_entries"]:
            if not isinstance(raw, dict):
                raise ScheduleError(f"{net}: every oracle entry must be an object")
            label = label_for(net, raw)
            unknown = {k for k in raw if not str(k).startswith("_")} - ENTRY_FIELDS - {"enabled"}
            if unknown:
                raise ScheduleError(f"{label}: unknown field(s) {sorted(unknown)}")
            addr = str(raw.get("riskPremiumContract") or "").strip()
            if addr and not _ADDR.match(addr):
                raise ScheduleError(f"{label}: riskPremiumContract {addr!r} is not a 0x address")
            if addr:
                if addr.lower() in seen_addrs:
                    raise ScheduleError(
                        f"{label}: riskPremiumContract {addr} already used by {seen_addrs[addr.lower()]}"
                    )
                seen_addrs[addr.lower()] = label
            if not enabled(raw):
                if not addr:
                    warnings.append(f"{label}: disabled, no address yet")
                continue
            # Enabled: the full resolution the handler will do, so a broken entry
            # fails the deploy rather than the first tick.
            if label in seen_labels:
                raise ScheduleError(
                    f"{label}: two ENABLED entries share this label — one chain runs "
                    "one oracle per modelKey"
                )
            seen_labels[label] = addr
            if not addr:
                raise ScheduleError(f"{label}: enabled but riskPremiumContract is empty")
            try:
                from web3 import Web3
                if not Web3.is_checksum_address(addr):
                    raise ScheduleError(
                        f"{label}: riskPremiumContract must be EIP-55 checksummed "
                        f"(use {Web3.to_checksum_address(addr)})"
                    )
            except ImportError:
                warnings.append(f"{label}: web3 unavailable — checksum not verified")
            try:
                _resolve_entry(net, _strip(raw))
            except Exception as e:  # noqa: BLE001 — any resolution failure blocks
                raise ScheduleError(f"{label}: {e}") from e
        if not ch["entries"]:
            warnings.append(f"{net}: no enabled oracles — no schedule will be created")
    return warnings


def _tsv(*cells) -> str:
    return "\t".join(str(c).replace("\t", " ").replace("\n", " ") for c in cells)


def main(argv: list[str]) -> int:
    import argparse

    ap = argparse.ArgumentParser(prog="schedules")
    ap.add_argument("command", choices=("validate", "chains", "oracles", "labels", "payload"))
    ap.add_argument("file")
    ap.add_argument("--timeout", type=int, default=None, help="Lambda timeout (validate)")
    ap.add_argument("--chain", default=None, help="network (payload)")
    args = ap.parse_args(argv)

    doc = load(args.file)
    if args.command == "validate":
        for w in validate(doc, timeout_sec=args.timeout):
            print(f"warning: {w}", file=sys.stderr)
        n = sum(len(c["entries"]) for c in chains(doc))
        print(f"ok: {n} enabled oracle(s) across {len([c for c in chains(doc) if c['entries']])} chain(s)")
        return 0
    if args.command == "chains":
        for c in chains(doc):
            if c["entries"]:
                print(_tsv(c["network"], c["period_sec"], c["schedule"],
                           json.dumps(payload(c), separators=(",", ":"))))
        return 0
    if args.command == "oracles":
        for c in chains(doc):
            rpc = (NETWORKS.get(c["network"], {}).get("public_rpcs") or [""])[0]
            for e in c["entries"]:
                print(_tsv(c["network"], e["riskPremiumContract"], label_for(c["network"], e), rpc))
        return 0
    if args.command == "labels":
        for c in chains(doc):
            for e in c["entries"]:
                print(label_for(c["network"], e))
        return 0
    if args.command == "payload":
        for c in chains(doc):
            if c["network"] == args.chain:
                print(json.dumps(payload(c), indent=2))
                return 0
        print(f"no chain {args.chain!r} in {args.file}", file=sys.stderr)
        return 1
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
