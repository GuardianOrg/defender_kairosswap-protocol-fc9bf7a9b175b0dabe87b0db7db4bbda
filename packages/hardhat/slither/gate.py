#!/usr/bin/env python3
"""Gate CI on NEW High/Medium Slither findings only.

Reads Slither's JSON output and a committed baseline of finding fingerprints.
Findings already in the baseline are grandfathered. Reports NEW High/Medium
findings; new low/informational findings are noted but never gate. If the
baseline file is absent the gate is a no-op (bootstrap run).

Usage:
  gate.py [--advisory] <slither.json> [baseline.json]   # gate a run
  gate.py --dump <slither.json>                          # emit a baseline (stdout)

--advisory: report new High/Medium as warnings but exit 0 (don't fail the job).
            Drop it to make the gate blocking.

Fingerprint: sha256(check + normalized description), with source line references
(`#177-300`, `#281`) stripped. This is LINE-INDEPENDENT — unrelated edits that
shift a finding's line no longer churn the fingerprint; only a genuinely new
finding (new check, new file, or changed signature/expression) counts as new.
Regenerate the baseline (`--dump`) when the base branch legitimately gains
findings.
"""
import hashlib
import json
import os
import re
import sys

GATING_IMPACTS = ("High", "Medium")
_LINE_REF = re.compile(r"#\d+(?:-\d+)?")
_WS = re.compile(r"\s+")


def fingerprint(det):
    check = det.get("check", "")
    desc = det.get("description", "") or ""
    norm = _WS.sub(" ", _LINE_REF.sub("", desc)).strip()
    return hashlib.sha256(f"{check}|{norm}".encode()).hexdigest()


def detectors(path):
    with open(path) as fh:
        doc = json.load(fh)
    return ((doc.get("results") or {}).get("detectors")) or []


def location(det):
    sm = (det.get("elements") or [{}])[0].get("source_mapping", {}) or {}
    line = (sm.get("lines") or ["?"])[0]
    return f"{sm.get('filename_relative', '?')}:{line}"


def main(argv):
    advisory = "--advisory" in argv
    argv = [a for a in argv if a != "--advisory"]

    if argv and argv[0] == "--dump":
        dets = detectors(argv[1] if len(argv) > 1 else "slither.json")
        ids = sorted({fingerprint(d) for d in dets})
        json.dump({"count": len(ids), "ids": ids}, sys.stdout, indent=2)
        sys.stdout.write("\n")
        return 0

    slither_json = argv[0] if argv else "slither.json"
    here = os.path.dirname(os.path.abspath(__file__))
    baseline_path = argv[1] if len(argv) > 1 else os.path.join(here, "baseline.json")

    if not os.path.exists(baseline_path):
        print(f"No baseline at {baseline_path} — not gating (bootstrap run).")
        return 0

    with open(baseline_path) as fh:
        baseline = set(json.load(fh).get("ids", []))
    dets = detectors(slither_json)
    new = [d for d in dets if fingerprint(d) not in baseline]
    new_hm = [d for d in new if d.get("impact") in GATING_IMPACTS]

    level = "warning" if advisory else "error"
    for d in new_hm:
        desc = (d.get("description") or "").strip().splitlines()[0][:180]
        print(f"::{level} title=Slither {d.get('impact')} ({d.get('check')})::{location(d)} — {desc}")

    other_new = len(new) - len(new_hm)
    if new_hm:
        verb = "advisory — not blocking" if advisory else "gate this PR"
        print(
            f"\n[{'!' if advisory else 'x'}] {len(new_hm)} NEW High/Medium Slither finding(s) ({verb}). "
            f"Fix them, or (if intentional) re-run `gate.py --dump` and commit slither/baseline.json."
        )
        return 0 if advisory else 1
    print(
        f"[ok] No new High/Medium findings "
        f"({other_new} new low/info in the Security tab; {len(dets)} total, {len(baseline)} baselined)."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
