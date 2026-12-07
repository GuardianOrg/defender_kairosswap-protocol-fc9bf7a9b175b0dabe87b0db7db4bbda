#!/usr/bin/env python3
"""Pre-deploy check: is this environment actually ready to post?

    python scripts/preflight.py --event deploy/schedules.prod.json          # every enabled oracle
    python scripts/preflight.py --event deploy/schedules.prod.json --live   # also read the on-chain oracles
    python scripts/preflight.py --event deploy/schedules.prod.json --chain base

`review/TODO.md` carried a dozen deployment prerequisites as prose — addresses to
set, flags to flip, parameters to agree. Prose does not fail. This runs them.

Every check answers one question: WOULD A LIVE POST WORK RIGHT NOW, and if not, what
exactly is missing? Nothing here writes, signs, or costs gas. Exit code is 1 if any
BLOCK-level check fails, so it can gate a deploy.

WHY `--live` IS SEPARATE. Without it this is pure config/env inspection and runs
anywhere. With it, the oracle is read on-chain and its posting parameters are checked
against ours — the mismatch class that cannot be found any other way, because the
contract's values are chosen at deployment and nothing off-chain sees them.
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))

from dotenv import load_dotenv  # noqa: E402

load_dotenv(HERE / ".env.local")

BLOCK, WARN, INFO = "BLOCK", "WARN", "INFO"
_ICON = {BLOCK: "✗", WARN: "!", INFO: "·"}


class Report:
    def __init__(self) -> None:
        self.rows: list[tuple[str, str, str]] = []

    def add(self, level: str, check: str, detail: str) -> None:
        self.rows.append((level, check, detail))

    def ok(self, check: str, detail: str = "") -> None:
        self.rows.append(("OK", check, detail))

    @property
    def blocked(self) -> list[tuple[str, str, str]]:
        return [r for r in self.rows if r[0] == BLOCK]

    def render(self) -> str:
        w = max((len(c) for _, c, _ in self.rows), default=10)
        out = []
        for level, check, detail in self.rows:
            mark = "✓" if level == "OK" else _ICON[level]
            out.append(f"  {mark}  {check.ljust(w)}  {detail}")
        return "\n".join(out)


# ── the checks ────────────────────────────────────────────────────────

def check_config(rep: Report, event_file: str, chain: str | None) -> list:
    """config.py validates itself at import (a network with a bad shape raises
    there); the schedule file validates through the SAME resolution the handler
    runs (schedules.validate → handler._resolve_entry), so a broken entry is
    reported here rather than paged on the first tick. Returns the resolved
    enabled entries, each with its `network` and `posting` policy attached."""
    try:
        import config  # noqa: F401 — importing IS the check
        import schedules
        from handler import _resolve_entry
    except Exception as e:  # noqa: BLE001 — the whole point is to report it
        rep.add(BLOCK, "config imports", f"{type(e).__name__}: {e}")
        return []
    rep.ok("config imports", "networks ok")
    try:
        doc = schedules.load(event_file)
        for w in schedules.validate(doc, timeout_sec=int(os.environ.get("LAMBDA_TIMEOUT_SEC", "600"))):
            rep.add(WARN, "schedule file", w)
    except Exception as e:  # noqa: BLE001
        rep.add(BLOCK, "schedule file", f"{type(e).__name__}: {e}")
        return []
    markets = []
    for ch in schedules.chains(doc):
        if chain and ch["network"] != chain:
            continue
        for raw in ch["entries"]:
            m = _resolve_entry(ch["network"], raw)
            m["period_sec"] = ch["period_sec"]
            markets.append(m)
    rep.ok("schedule file", f"{event_file}: {len(markets)} enabled oracle(s)")
    if not markets:
        rep.add(BLOCK, "enabled oracles", "none — every entry is enabled:false")
    for m in markets:
        rep.ok("  oracle", f"{m['key']} → {m['oracle']} tenors={m['tenors']}")
    return markets


def check_posting_cadence(rep: Report, markets: list) -> None:
    """Each oracle's heartbeat must be comfortably inside its oracle's staleness
    window. `config.HEARTBEAT_HOURS` carries the comment "Must stay well under
    the oracle's maxAgeSec" — and nothing enforced it. If the deployed
    `maxAgeSec` is shorter than the heartbeat, a quiet market drifts past it
    between posts and the oracle reports `isValid=false` to consumers. Nothing in
    the lambda notices, because from its side nothing went wrong: there was no
    drift, so it did not post. `--live` checks the real value; this checks the
    declared one (ORACLE_MAX_AGE_SEC, default 24h — the 30/60/90 oracles are
    moving to 6h, against which the 2h heartbeat leaves two missed ticks)."""
    declared = float(os.environ.get("ORACLE_MAX_AGE_SEC", "86400"))
    src = "ORACLE_MAX_AGE_SEC" if os.environ.get("ORACLE_MAX_AGE_SEC") else "default 24h"
    for m in markets:
        pol = m["posting"]
        hb = pol.heartbeat_hours * 3600.0
        label = f"heartbeat vs maxAgeSec [{m['key']}]"
        if hb >= declared:
            rep.add(BLOCK, label,
                    f"heartbeat {hb / 3600:g}h >= maxAgeSec {declared / 3600:g}h ({src}) — "
                    "the oracle goes stale between posts")
        elif hb > declared * 0.5:
            rep.add(WARN, label,
                    f"heartbeat {hb / 3600:g}h is more than half of maxAgeSec "
                    f"{declared / 3600:g}h ({src}) — one missed tick goes stale")
        else:
            rep.ok(label, f"{hb / 3600:g}h against {declared / 3600:g}h ({src})")
        if pol.decrease_bps < pol.increase_bps:
            rep.add(WARN, f"drift thresholds [{m['key']}]",
                    f"decrease bar ({pol.decrease_bps:g}bp) is BELOW the increase bar "
                    f"({pol.increase_bps:g}bp) — premiums will fall faster than they rise, "
                    "the opposite of the intended asymmetry")
        else:
            rep.ok(f"drift thresholds [{m['key']}]",
                   f"rise ≥{pol.increase_bps:g}bp, fall ≥{pol.decrease_bps:g}bp")


def check_addresses(rep: Report, markets: list) -> None:
    """The wiring that is minted at deploy time, per oracle entry."""
    for m in markets:
        key = m["key"]
        if not m["oracle"]:
            rep.add(BLOCK, f"riskPremiumContract [{key}]", "unset — nowhere to post")
        else:
            rep.ok(f"riskPremiumContract [{key}]", m["oracle"])

        # baseRate is fail-OPEN for Aave pricing (a sub-bp refinement) but
        # load-bearing the moment the settlement gate runs: the gate sizes an
        # attacker's notional in baseRate units.
        gated = m["settlement_gate"] is not None
        if not m["base_rate_oracle"]:
            rep.add(BLOCK if gated else WARN, f"baseRateOracle [{key}]",
                    "unset — gate cannot size notional" if gated
                    else "unset — pricing falls back to index reconstruction")
        else:
            rep.ok(f"baseRateOracle [{key}]", m["base_rate_oracle"])


def check_gate(rep: Report, markets: list) -> None:
    for m in markets:
        gate = m["settlement_gate"]
        if gate is None:
            rep.ok(f"settlement gate [{m['key']}]", "not declared")
            continue
        mode = gate["mode"]
        rep.add(WARN if mode == "enforce" else INFO, f"settlement gate [{m['key']}]",
                f"mode={mode}" + (" — this MOVES prices; review/GATE.md §0 says observe"
                                  if mode == "enforce" else " (watching, not pricing)"))
        if not gate["swap_core"]:
            rep.add(BLOCK, f"SWAP_CORE_{m['network'].upper()}", "unset but the gate is enabled")
        blanks = [f"{side}:{d}d" for side, by in gate["kairos_markets"].items()
                  for d, mid in by.items() if not mid]
        if blanks:
            rep.add(BLOCK, f"kairos market ids [{m['key']}]", f"blank: {', '.join(blanks)}")
        empty_groups = [s for s, ids in gate["group_markets"].items() if not ids]
        if empty_groups:
            rep.add(WARN, f"group_markets [{m['key']}]",
                    f"empty on {', '.join(empty_groups)} — if another market reads the same "
                    "pool, the budget is halved (review/GATE.md §6a)")


def check_ops(rep: Report) -> None:
    import config as cfg

    writes = os.environ.get("CONTRACT_WRITES_ENABLED", "").strip().lower() == "true"
    rep.add(INFO, "CONTRACT_WRITES_ENABLED", "true — LIVE POSTS" if writes else "unset — dry run")

    if not os.environ.get("RUN_ARCHIVE_BUCKET", "").strip():
        rep.add(WARN, "RUN_ARCHIVE_BUCKET",
                "unset — no forensic record of what fed any post")
    else:
        rep.ok("RUN_ARCHIVE_BUCKET", os.environ["RUN_ARCHIVE_BUCKET"])

    mode = os.environ.get("RPC_QUORUM_MODE", "").strip().lower() or "(default)"
    if mode == "off":
        rep.add(BLOCK, "RPC_QUORUM_MODE", "off — single-provider reads, no cross-check")
    elif mode == "warn":
        rep.add(WARN, "RPC_QUORUM_MODE", "warn — a single provider is tolerated")
    else:
        rep.ok("RPC_QUORUM_MODE", mode)

    if not cfg.KMS_ORACLE_SIGNER_KEY_ID and writes:
        rep.add(BLOCK, "KMS_ORACLE_SIGNER_KEY_ID", "unset but writes are enabled")


def check_premium_floor(rep: Report, markets: list) -> None:
    """The oracle's `minRateBoundWad` must not sit ABOVE what the lambda can post.

    The poster's `_clamp_rate_changes` lifts a side under the bound to the bound,
    so a bound above the lambda's own floor does not bounce the post — it replaces
    the model's number with the parameter, silently. For the utilization engines
    the lowest postable number is ZERO: `minWidthBps` (or `FLOOR_PREMIUM`) floors
    the width, but the center shifts (window, curve change) come after it and only
    the zero clamp stops the posted side. So those oracles need a bound of 0, as
    the 1-day signal oracles already have. A bound above it is a WARN, not a
    BLOCK: every post still lands, the lifted side is just wider than the model
    — the state the lambda is in until the bound change executes. `--live`
    reads the real bound; this checks the declared one (ORACLE_MIN_RATE_BOUND_BP,
    default the constructor's 50bp) and reports each engine's own width floor.
    """
    from models.risk_premium import FLOOR_PREMIUM

    declared_bp = float(os.environ.get("ORACLE_MIN_RATE_BOUND_BP", "50"))
    src = "ORACLE_MIN_RATE_BOUND_BP" if os.environ.get("ORACLE_MIN_RATE_BOUND_BP") else "deployed 50bp"
    for m in markets:
        label = f"posted floor vs minRateBound [{m['key']}]"
        if m["engine"] == "signal":
            rep.add(INFO, label, f"signal floor {m['signal_params'].floor_min * 1e4:g}bp — "
                                 "its oracle's minRateBoundWad must be 0 (checked with --live)")
            continue
        width = m.get("min_width")
        width_bp = (FLOOR_PREMIUM if width is None else width) * 1e4
        if declared_bp > 0:
            rep.add(WARN, label,
                    f"oracle minRateBoundWad {declared_bp:g}bp ({src}) but a center shift can "
                    f"take a posted side to 0 (width floor {width_bp:g}bp is before the shifts) "
                    "— the poster lifts such a side to the bound, so it is priced by the "
                    "parameter until the bound is lowered; posts still land")
        else:
            rep.ok(label, f"bound 0 ({src}); width floor {width_bp:g}bp, posted side stops at 0")


def check_oracle_live(rep: Report, markets: list) -> None:
    """Read each oracle and check ITS parameters, tenor set, signer set and pause
    state against ours. This is the only way to catch a mismatch: the contract's
    values are chosen at deployment and nothing off-chain sees them."""
    import config as cfg
    from output.poster import (
        _SEL_MAX_AGE_SEC, _SEL_MAX_RATE_CHANGE_WAD, _SEL_MIN_RATE_BOUND_WAD,
        _SEL_MAX_RATE_BOUND_WAD, _config_call, _selector,
    )
    from data.quorum import QuorumCall, execute_calls
    from eth_abi import decode as abi_decode
    from eth_abi import encode as abi_encode
    from rpc import make_web3_with_fallback

    sel_paused = _selector("isPaused()")
    sel_required = _selector("requiredSignatures()")
    sel_min_interval = _selector("minUpdateIntervalSec()")
    sel_buckets = _selector("tenorBuckets(uint256)")
    sel_is_signer = _selector("isSigner(address)")

    signer = _kms_signer_address(rep)

    for m in markets:
        if not m["oracle"]:
            continue
        key, label = m["key"], f"oracle params [{m['key']}]"
        try:
            w3 = make_web3_with_fallback(m["network"], poa=cfg.poa_for(m["network"]))
            calls = [
                _config_call(m["oracle"], s) for s in (
                    _SEL_MAX_AGE_SEC, _SEL_MAX_RATE_CHANGE_WAD, _SEL_MIN_RATE_BOUND_WAD,
                    _SEL_MAX_RATE_BOUND_WAD, sel_min_interval, sel_paused, sel_required,
                )
            ] + [
                QuorumCall(to=m["oracle"],
                           data=sel_buckets + abi_encode(["uint256"], [i]).hex())
                for i in range(len(m["tenors"]))
            ]
            res = execute_calls(w3, calls)
            max_age, max_change, min_bound, max_bound, min_interval = (
                int(abi_decode(["uint256"], res[i])[0]) for i in range(5)
            )
            paused = bool(abi_decode(["bool"], res[5])[0])
            required = int(abi_decode(["uint256"], res[6])[0])
            buckets = [int(abi_decode(["uint256"], r)[0]) for r in res[7:]]
        except Exception as e:  # noqa: BLE001
            rep.add(WARN, label, f"unreadable ({type(e).__name__}: {e})")
            continue

        hb = m["posting"].heartbeat_hours * 3600.0
        if hb >= max_age:
            rep.add(BLOCK, label,
                    f"ON-CHAIN maxAgeSec={max_age / 3600:g}h <= heartbeat {hb / 3600:g}h "
                    "— quotes expire between posts")
        else:
            rep.ok(label,
                   f"maxAgeSec={max_age / 3600:g}h, change=±{max_change / 1e18 * 1e4:.0f}bp/post, "
                   f"bounds=[{min_bound / 1e18 * 1e4:.0f},{max_bound / 1e18 * 1e4:.0f}]bp, "
                   f"minInterval={min_interval / 60:g}min")

        if min_bound != 0:
            lowest = (f"signal engine floor {m['signal_params'].floor_min * 1e4:g}bp"
                      if m["engine"] == "signal" else "a center-shifted side can reach 0")
            rep.add(WARN, f"minRateBound [{key}]",
                    f"{lowest} but the oracle's minRateBoundWad is "
                    f"{min_bound / 1e18 * 1e4:.0f}bp — the poster lifts such a side to the "
                    "bound; posts land, that side is priced by the parameter")

        # The tenor VECTOR must match `tenorBuckets` element for element, in order —
        # `_validateTenorsAndCadence` reverts TenorCountMismatch/TenorMismatch on the
        # whole post, so a reordering is as fatal as a wrong tenor.
        ours = [int(d) * 86400 for d in m["tenors"]]
        if buckets != ours:
            rep.add(BLOCK, f"tenorBuckets [{key}]",
                    f"on-chain {[b // 86400 for b in buckets]}d != entry "
                    f"{list(m['tenors'])}d — every post reverts TenorMismatch")
        else:
            rep.ok(f"tenorBuckets [{key}]", f"{list(m['tenors'])}d, in order")

        # A paused oracle reports isValid=false to every consumer: buySwap reverts E605
        # for every market on it while the lambda goes on posting, perfectly healthy.
        if paused:
            rep.add(BLOCK, f"isPaused [{key}]", "oracle is PAUSED — consumers see isValid=false")

        # The 15-minute tick must not undercut the contract's cadence floor, or a
        # drifting market bounces UpdateTooFrequent until the cooldown elapses.
        tick = float(m.get("period_sec") or os.environ.get("TICK_INTERVAL_SEC", "900"))
        if tick < min_interval:
            rep.add(WARN, f"tick vs minUpdateInterval [{key}]",
                    f"tick {tick / 60:g}min < minUpdateIntervalSec {min_interval / 60:g}min "
                    "— a drifting market bounces UpdateTooFrequent until the cooldown clears")

        # The single most likely launch-day failure, and invisible until the first
        # live post: the KMS key we sign with is not one the oracle trusts.
        if signer is None:
            rep.add(WARN, f"signer authorized [{key}]", "KMS signer address unavailable — unchecked")
            continue
        try:
            resp = execute_calls(w3, [QuorumCall(
                to=m["oracle"],
                data=sel_is_signer + abi_encode(["address"], [signer]).hex())])
            authorized = bool(abi_decode(["bool"], resp[0])[0])
        except Exception as e:  # noqa: BLE001
            rep.add(WARN, f"signer authorized [{key}]", f"unreadable ({type(e).__name__}: {e})")
            continue
        if not authorized:
            rep.add(BLOCK, f"signer authorized [{key}]",
                    f"{signer} is NOT an authorized signer — every post reverts UnauthorizedSigner")
        elif required > 1:
            rep.add(BLOCK, f"signer authorized [{key}]",
                    f"{signer} authorized but requiredSignatures={required} and the lambda "
                    "holds one key — every post reverts InsufficientSignatures")
        else:
            rep.ok(f"signer authorized [{key}]", f"{signer} (1 of {required})")


def _kms_signer_address(rep: Report):
    """Derive the posting address from the configured KMS key. Read-only (a public-key
    fetch, no signing), so it is safe in a preflight."""
    import config as cfg

    key_id = cfg.kms_key_id() if hasattr(cfg, "kms_key_id") else cfg.KMS_ORACLE_SIGNER_KEY_ID
    if not key_id:
        return None
    try:
        from output.kms_signer import KmsSigner
        return KmsSigner(key_id).get_ethereum_address()
    except Exception as e:  # noqa: BLE001
        rep.add(WARN, "KMS signer address", f"underivable ({type(e).__name__}: {e})")
        return None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--event", default=str(HERE / "deploy" / "schedules.prod.json"),
                    help="schedule file to check (default: deploy/schedules.prod.json)")
    ap.add_argument("--chain", default=None, help="only this chain's entries")
    ap.add_argument("--live", action="store_true",
                    help="also read the on-chain oracles (needs RPC)")
    args = ap.parse_args()

    rep = Report()
    markets = check_config(rep, args.event, args.chain)
    if markets:
        check_posting_cadence(rep, markets)
        check_premium_floor(rep, markets)
        check_addresses(rep, markets)
        check_gate(rep, markets)
        check_ops(rep)
        if args.live:
            check_oracle_live(rep, markets)

    print("\nPREFLIGHT — pricing oracle\n")
    print(rep.render())
    blocked = rep.blocked
    print()
    if blocked:
        print(f"  {len(blocked)} blocking item(s) — a live post would not work.\n")
        return 1
    print("  No blocking items.\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
