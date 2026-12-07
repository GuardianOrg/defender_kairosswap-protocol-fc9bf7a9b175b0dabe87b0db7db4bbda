"""
Lambda entry point for the multi-oracle Risk Premium Oracle.

One invocation = one chain. The event names the chain and the oracles on it;
the handler runs them IN ORDER, one after another, so every send from the
single signer on that chain is serialized by construction (the EventBridge
schedule that delivers this event is the only sender for the chain, the
function timeout is below the schedule period, and async retries are off).
Chains run in parallel as separate schedules. There is no lock and no
database; see output/poster for the defence-in-depth that makes an
accidental overlap (a manual invoke during a tick) self-heal.

Event (delivered verbatim from deploy/schedules.<env>.json by the scheduler):

    {"network": "base",
     "oracles": [
        {"riskPremiumContract": "0x…",      # RiskRateOracle on `network`
         "modelKey": "aaveUsdcBorrow",      # models.registry key
         "tenors": [1, 30, 60, 90, 180, 365],   # days; ⊆ the model's support
         # optional knobs — entry → model default → deployment env global:
         "posting": {"increase_bps": 5, "decrease_bps": 15, "heartbeat_hours": 6},
         "acknowledgedIrm": {"u_kink": 0.9, "slope1": 0.046, "slope2": 0.1, "base_rate": 0},
         "signal": {"anchor": …, "k_rev": …, "k_mom": …, "floor_min": …,
                    "strike_error_tolerance": …},
         "baseRateOracle": "0x…", "leverage": 8,   # required by the signal engine
         "baseWindowHours": {"60": 24, "90": 24},   # tenors on a non-12h baseRate ring
         "centerWindowHours": {"30": 24},           # tenors centered on another window's rate
         "minWidthBps": 20,                         # per-side minimum width, utilization engines (Aave util_bucket, Morpho; default 50)
         "strikeErrorOracles": {"30": "0x…", "60": "0x…", "90": "0x…"},
                                                    # utilization engine: each tenor's
                                                    # base-rate wrapper, whose ring's
                                                    # reading the premium cancels
                                                    # against the clean rate (the
                                                    # `ring` shift) and whose
                                                    # baseRate(T) it composes onto
                                                    # (exact-CC) where no single
                                                    # baseRateOracle can be named
         "settlementGate": {…}}],
     "dry_run": true, "enable_writes": false}      # optional JSON bools

A single-entry form (the entry's fields hoisted next to "network") is accepted
for manual invokes and run_local. An entry with "enabled": false is skipped
(any non-boolean value fails that entry — never runs it); keys starting with
"_" are comments.

The label every oracle is known by — Slack service tag, the MarketTick EMF
dimension, the S3 archive prefix, alert dedup, alarm names — is
`<network>-<modelKey>`, e.g. `mainnet-aaveUsdcBorrow`.

baseRate is NOT posted here — it is derived on-chain per interaction. This
lambda posts only the two-sided risk premiums.
"""

import json
import logging
import os
import re
import time

from config import (
    NETWORKS,
    _fee_discount,
    _inventory_lean,
    _settlement_gate,
    _validate_gate_groups,
    acknowledged_irm_from,
    posting_policy_for,
    reserve_address,
)
from models.registry import model_for
from models.signal_premium import load_params, params_with_overrides
from monitoring import watchdog
from monitoring.digest import maybe_post_daily_digest
from monitoring.metrics import emit_market_tick
from monitoring.slack import notify_error, set_service
import orchestrator
from models.risk_premium import ANCHOR_TENOR_DAYS
from adapters.aave.adapter import (
    AaveAdapter,
    validate_base_window_hours,
    validate_center_window_hours,
    validate_strike_error_oracles,
)
from adapters.morpho.adapter import MorphoAdapter
from adapters.morpho.benchmark_adapter import BenchmarkMember, MorphoBenchmarkAdapter

logger = logging.getLogger()
logger.setLevel(logging.INFO)

# model.protocol → adapter class.
ADAPTERS = {
    "aave": AaveAdapter,
    "morpho": MorphoAdapter,
    "morpho_benchmark": MorphoBenchmarkAdapter,
}

ENTRY_FIELDS = frozenset({
    "riskPremiumContract", "modelKey", "tenors",
    "posting", "acknowledgedIrm", "signal", "baseRateOracle", "leverage",
    "settlementGate", "baseWindowHours", "strikeErrorOracles", "centerWindowHours",
    "minWidthBps", "inventoryLean", "feeDiscount",
})
_ENTRY_META = frozenset({"enabled"})           # tolerated in an entry, not a knob
_EVENT_FIELDS = frozenset({"network", "oracles", "dry_run", "enable_writes"})
_ADDR = re.compile(r"^0x[0-9a-fA-F]{40}$")


def _parse_tenors(raw) -> list[int]:
    """Accept a list ([1,30,90]) or a CLI-style string ("1,30,90")."""
    if isinstance(raw, str):
        raw = [s for s in raw.split(",") if s.strip()]
    return [int(t) for t in raw]


def _public_keys(d: dict) -> set:
    return {k for k in d if not str(k).startswith("_")}


def _entries_from_event(event: dict) -> tuple[str, list[dict]]:
    """(network, raw entries) — event-level validation only.

    Fails closed: an empty or old-style event has no chain to run on and raises
    (paged as an event/config error), so a stale schedule cannot silently run.
    """
    if not isinstance(event, dict):
        raise ValueError(f"event must be an object, got {type(event).__name__}")
    keys = _public_keys(event)
    network = event.get("network")
    if not network or network not in NETWORKS:
        raise ValueError(
            f"event needs 'network' ∈ {sorted(NETWORKS)} (got {network!r}); "
            "the handler runs the oracles of ONE chain per invocation"
        )
    top_entry = keys & (ENTRY_FIELDS | _ENTRY_META)
    unknown = keys - _EVENT_FIELDS - ENTRY_FIELDS - _ENTRY_META
    if unknown:
        raise ValueError(f"event has unknown field(s) {sorted(unknown)}")
    if "oracles" in event:
        if top_entry:
            raise ValueError(
                f"event mixes 'oracles' with entry field(s) {sorted(top_entry)} — "
                "use one form or the other"
            )
        raws = event["oracles"]
        if not isinstance(raws, list) or not raws or not all(isinstance(r, dict) for r in raws):
            raise ValueError("event 'oracles' must be a non-empty list of entries")
        return network, [dict(r) for r in raws]
    if not top_entry:
        raise ValueError("event needs 'oracles': [...] or a single entry (modelKey, tenors, …)")
    return network, [{k: event[k] for k in top_entry}]


def _label(network: str, raw: dict) -> str:
    """The oracle's name everywhere (Slack, EMF, S3, alarms). Computable before
    any validation so the liveness tick can be emitted for a broken entry too."""
    return f"{network}-{raw.get('modelKey') or '?'}"


def _hours_by_tenor(raw, label: str, field: str) -> dict[int, int]:
    """`baseWindowHours` / `centerWindowHours` → {tenor_days: hours}. Shape only:
    JSON object keys are strings, so `{"60": 24}` is the natural spelling. Which
    tenors and hours are acceptable is the adapter's rule (it owns the default
    and the allowed set)."""
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError(f"{label}: {field} must be an object of tenorDays → hours")
    out = {}
    for k, v in raw.items():
        try:
            tenor = int(k)
        except (TypeError, ValueError):
            raise ValueError(f"{label}: {field} key {k!r} is not a tenor in days") from None
        if isinstance(v, bool) or not isinstance(v, int):
            raise ValueError(f"{label}: {field}[{k}]={v!r} must be a whole number of hours")
        out[tenor] = v
    return out


def _strike_error_oracles(raw, label: str) -> dict[int, str]:
    """`strikeErrorOracles` → {tenor_days: wrapper address}. Shape only, like
    `_base_window_hours`; which tenors may be mapped is the adapter's rule."""
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError(f"{label}: strikeErrorOracles must be an object of tenorDays → address")
    out = {}
    for k, v in raw.items():
        try:
            tenor = int(k)
        except (TypeError, ValueError):
            raise ValueError(f"{label}: strikeErrorOracles key {k!r} is not a tenor in days") from None
        addr = str(v or "").strip()
        if not _ADDR.match(addr):
            raise ValueError(f"{label}: strikeErrorOracles[{k}]={v!r} is not a 0x address")
        out[tenor] = addr
    return out


def _resolve_entry(network: str, raw: dict) -> dict:
    """A raw entry → the adapter's constructor inputs, or ValueError. Pure: no RPC."""
    label = _label(network, raw)
    unknown = _public_keys(raw) - ENTRY_FIELDS - _ENTRY_META
    if unknown:
        raise ValueError(f"{label}: unknown entry field(s) {sorted(unknown)}")
    model = model_for(raw.get("modelKey"))

    if raw.get("tenors") is None:
        raise ValueError(f"{label}: entry needs 'tenors'")
    tenors = _parse_tenors(raw["tenors"])
    # Fail fast on a malformed tenor set before any RPC. The on-chain bucket
    # *mismatch* (tenors ≠ oracle.tenorBuckets) is surfaced separately at post
    # time as a decoded `TenorMismatch` revert.
    if not tenors or tenors != sorted(set(tenors)) or any(t <= 0 for t in tenors):
        raise ValueError(f"{label}: tenors must be positive, unique, ascending (got {tenors})")
    unsupported = [t for t in tenors if t not in model.supported_tenors]
    if unsupported:
        raise ValueError(
            f"{label}: {model.key} prices tenors {list(model.supported_tenors)}d, "
            f"not {unsupported}d"
        )

    oracle = str(raw.get("riskPremiumContract") or "").strip()
    if oracle and not _ADDR.match(oracle):
        raise ValueError(f"{label}: riskPremiumContract {oracle!r} is not a 0x address")
    base_rate_oracle = str(raw.get("baseRateOracle") or "").strip() or None
    if base_rate_oracle and not _ADDR.match(base_rate_oracle):
        raise ValueError(f"{label}: baseRateOracle {base_rate_oracle!r} is not a 0x address")
    if model.engine == "signal" and not base_rate_oracle:
        raise ValueError(
            f"{label}: the signal engine prices the base-rate ring's strike error — set "
            "baseRateOracle to the market's UpgradableTenorRateOracle wrapper"
        )

    base_window_hours = _hours_by_tenor(raw.get("baseWindowHours"), label, "baseWindowHours")
    if base_window_hours:
        if model.protocol != "aave":
            raise ValueError(f"{label}: baseWindowHours applies to Aave markets only")
        try:
            validate_base_window_hours(base_window_hours, tenors, engine=model.engine,
                                       base_rate_oracle=base_rate_oracle)
        except ValueError as e:
            raise ValueError(f"{label}: {e}") from None

    strike_error_oracles = _strike_error_oracles(raw.get("strikeErrorOracles"), label)
    if strike_error_oracles:
        if model.protocol != "aave":
            raise ValueError(f"{label}: strikeErrorOracles applies to Aave markets only")
        try:
            validate_strike_error_oracles(strike_error_oracles, tenors, engine=model.engine)
        except ValueError as e:
            raise ValueError(f"{label}: {e}") from None

    center_window_hours = _hours_by_tenor(raw.get("centerWindowHours"), label, "centerWindowHours")
    if center_window_hours:
        if model.protocol != "aave":
            raise ValueError(f"{label}: centerWindowHours applies to Aave markets only")
        try:
            validate_center_window_hours(
                center_window_hours, tenors, engine=model.engine,
                window_hours=lambda t: base_window_hours.get(ANCHOR_TENOR_DAYS.get(t, t), 12),
            )
        except ValueError as e:
            raise ValueError(f"{label}: {e}") from None

    min_width = None
    if raw.get("minWidthBps") is not None:
        v = raw["minWidthBps"]
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not (0 <= v < 10_000):
            raise ValueError(f"{label}: minWidthBps={v!r} must be a number of basis points in [0, 10000)")
        if model.engine not in ("util_bucket", "morpho"):
            raise ValueError(f"{label}: minWidthBps applies to the utilization engine only "
                             f"(util_bucket, morpho), not {model.engine}")
        min_width = float(v) / 1e4

    leverage = model.leverage
    if raw.get("leverage") is not None:
        try:
            leverage = float(raw["leverage"])
        except (TypeError, ValueError):
            leverage = float("nan")
        if not (leverage > 0):
            raise ValueError(f"{label}: leverage={raw['leverage']!r} must be > 0")

    signal_params = None
    if model.engine == "signal":
        signal_params = params_with_overrides(raw.get("signal"), load_params(model.signal_params_path))
    elif raw.get("signal") is not None:
        raise ValueError(f"{label}: 'signal' overrides only apply to the signal engine ({model.key} is {model.engine})")

    return {
        "key": label,
        "network": network,
        "market": model.protocol,       # adapter (see ADAPTERS)
        "modelKey": model.key,
        "side": model.side,
        "engine": model.engine,
        "marketId": reserve_address(network, model.asset),
        "tenors": tenors,
        "oracle": oracle,
        "base_rate_oracle": base_rate_oracle,
        "base_window_hours": base_window_hours,
        "strike_error_oracles": strike_error_oracles,
        "center_window_hours": center_window_hours,
        "min_width": min_width,
        "acknowledged_irm": acknowledged_irm_from(raw.get("acknowledgedIrm")),
        "leverage": leverage,
        "signal_params": signal_params,
        "settlement_gate": (gate := _settlement_gate(raw.get("settlementGate"), label, network, tenors)),
        # Needs the utilization engine's width breakdown; wired on the Aave
        # adapter only (see _build_adapter). Checked against the gate's ids.
        "inventory_lean": (lean := _inventory_lean(raw.get("inventoryLean"), label, network, tenors,
                                                   gate, engine=model.engine)),
        # The contract's utilization fee taken off the width, sized from the
        # lean's pair read; refused without the lean (see config._fee_discount).
        "fee_discount": _fee_discount(raw.get("feeDiscount"), label, lean),
        "posting": posting_policy_for(raw.get("posting"), model.posting),
        "table_path": model.table_path,
        "signal_params_path": model.signal_params_path,
        "routine": model.routine,
        # Benchmark members with their market ids resolved on THIS chain, in the
        # contract's member order; the adapter re-checks them against the blend.
        "members": [
            BenchmarkMember(key=m.key, market_id=reserve_address(network, m.asset),
                            table_path=m.table_path, cap=m.cap)
            for m in (model.members or ())
        ],
    }


def _build_adapter(entry: dict):
    """Resolved entry → a configured ProtocolAdapter, or raise clearly."""
    market = entry["market"]
    cls = ADAPTERS.get(market)
    if cls is None:
        raise ValueError(
            f"{entry['key']}: no adapter registered for protocol '{market}' "
            f"(known: {sorted(ADAPTERS)}). Add it to handler.ADAPTERS once ready."
        )
    extra = {}
    if market == "aave":
        extra["base_window_hours"] = entry["base_window_hours"]
        extra["strike_error_oracles"] = entry["strike_error_oracles"]
        extra["center_window_hours"] = entry["center_window_hours"]
        extra["min_width"] = entry["min_width"]
        extra["engine"] = entry["engine"]
        extra["leverage"] = entry["leverage"]
        extra["signal_params"] = entry["signal_params"]
        extra["routine"] = entry.get("routine")
        extra["inventory_lean"] = entry.get("inventory_lean")
        extra["fee_discount"] = entry.get("fee_discount")
    elif entry.get("inventory_lean") is not None:
        raise ValueError(
            f"{entry['key']}: inventoryLean is wired on the Aave adapter only "
            f"(this entry is '{market}')"
        )
    elif entry.get("fee_discount") is not None:
        raise ValueError(
            f"{entry['key']}: feeDiscount is wired on the Aave adapter only "
            f"(this entry is '{market}')"
        )
    if market == "morpho":
        extra["min_width"] = entry["min_width"]
        # The strike error's anchor leg is charged over the heartbeat the entry
        # posts under, so the adapter takes the resolved policy's value.
        extra["heartbeat_hours"] = entry["posting"].heartbeat_hours
    if market == "morpho_benchmark":
        extra["members"] = entry["members"]
    return cls(
        network=entry["network"],
        # oracle is required only for a LIVE post — enforced in orchestrator.run,
        # so a model-only dry run works without one.
        oracle=entry["oracle"],
        tenors_days=entry["tenors"],
        market_id=entry["marketId"],
        key=entry["key"],
        side=entry["side"],
        acknowledged_irm=entry["acknowledged_irm"],
        settlement_gate=entry["settlement_gate"],
        table_path=entry["table_path"],
        # baseRate(T) READ source (distinct from the destination oracle): Morpho
        # fails closed without it; Aave uses it optionally for exact-CC
        # composition and falls back to the standalone approximation.
        base_rate_oracle=entry["base_rate_oracle"],
        **extra,
    )


def _reject_duplicates(plan: list) -> None:
    """Two entries in one event must not share a label or a destination oracle:
    the second would overwrite the first's quote with nothing to say so."""
    labels = [label for label, _, _ in plan]
    dupes = sorted({x for x in labels if labels.count(x) > 1})
    if dupes:
        raise ValueError(f"duplicate oracle entries {dupes} in one event")
    addrs = [e["oracle"].lower() for _, e, _ in plan if e and e["oracle"]]
    dupes = sorted({x for x in addrs if addrs.count(x) > 1})
    if dupes:
        raise ValueError(f"two entries post to the same riskPremiumContract {dupes}")


def _log_startup(network: str, plan: list, dry_run: bool) -> None:
    mode = "DRY RUN" if dry_run else "LIVE"
    logger.info("=" * 60)
    logger.info("MULTI-ORACLE RISK PREMIUM ORACLE  [%s]  network=%s", mode, network)
    for label, entry, err in plan:
        if entry is None:
            logger.info("  • %-30s CONFIG ERROR: %s", label, err)
        else:
            logger.info(
                "  • %-30s oracle=%s tenors=%s",
                label, (entry["oracle"] or "(unset)")[:10], entry["tenors"],
            )
    logger.info("=" * 60)


def lambda_handler(event=None, context=None):
    event = event or {}
    # Write-mode precedence: explicit event dry_run → event enable_writes →
    # env. FAIL-CLOSED: live writes require CONTRACT_WRITES_ENABLED to be
    # explicitly "true" (case/whitespace-insensitive); unset/anything else is
    # dry-run. Event overrides must be strict JSON booleans — a string like
    # "false" is truthy in Python, so non-bools are rejected (logged, ignored)
    # rather than coerced into a live post. Mirrors shared/writeGuard.ts.
    if "dry_run" in event and isinstance(event["dry_run"], bool):
        dry_run = event["dry_run"]
    elif "enable_writes" in event and isinstance(event["enable_writes"], bool):
        dry_run = not event["enable_writes"]
    else:
        for k in ("dry_run", "enable_writes"):
            if k in event and not isinstance(event[k], bool):
                logger.error(
                    "ignoring non-boolean %s override (%r) — pass a JSON boolean, falling back to env", k, event[k]
                )
        dry_run = os.environ.get("CONTRACT_WRITES_ENABLED", "").strip().lower() != "true"

    # Event-level errors happen before the per-oracle loop, so they'd otherwise
    # crash the tick with no Slack page — handle them like the loop. Per-entry
    # errors are captured into the plan and reported inside the loop, so one bad
    # entry never takes down the ones after it.
    try:
        network, raws = _entries_from_event(event)
        plan = []                                   # (label, resolved | None, error | None)
        for raw in raws:
            label = _label(network, raw)
            flag = raw.get("enabled", True)
            if flag is False:
                logger.info("skipping disabled entry %s", label)
                continue
            if flag is not True:
                # Fail CLOSED: `"enabled": "false"` must not read as enabled. The
                # entry is reported (tick + page) but never built or posted.
                plan.append((label, None, ValueError(
                    f"{label}: enabled={flag!r} must be a JSON boolean (true/false)")))
                continue
            try:
                plan.append((label, _resolve_entry(network, raw), None))
            except Exception as e:  # noqa: BLE001 — reported per entry below
                plan.append((label, None, e))
        if not plan:
            raise ValueError("event has no enabled oracle entries")
        _reject_duplicates(plan)
        _validate_gate_groups([e for _, e, _ in plan if e and e["settlement_gate"]])
    except Exception as e:
        logger.error("event/config error: %s", e, exc_info=True)
        set_service("risk-premium-oracle")
        notify_error(e, context="event/config error")
        raise
    _log_startup(network, plan, dry_run)

    # A hard Lambda timeout kills the process before any except-block runs, so
    # the watchdog is the ONLY path that can page the actual in-flight state
    # (oracle + trailing log lines) instead of a bare `Errors >= 1` alarm.
    progress = {"current": None, "done": [], "started": time.time()}
    disarm = watchdog.arm(context, progress)

    results = []
    failed = []
    try:
        for label, entry, err in plan:
            start = time.time()
            set_service(label)  # tag Slack (covers build errors too)
            progress["current"] = label
            # Liveness, per oracle. Emitted BEFORE the build so an entry that
            # cannot even be constructed still proves its schedule fired — the
            # alarm this feeds asks whether the oracle ran at all, which is the
            # one failure no in-lambda alert can raise.
            emit_market_tick(label)

            # Config/build errors happen before the pipeline, so page them here.
            if err is None:
                try:
                    adapter = _build_adapter(entry)
                except Exception as e:  # noqa: BLE001
                    err = e
            if err is not None:
                logger.error("[%s] config/build error: %s", label, err, exc_info=True)
                notify_error(err, context=f"{label}: config/build error")
                results.append({"market": label, "error": str(err)})
                failed.append(label)
                progress["done"].append(label)
                progress["current"] = None
                continue

            policy = entry["posting"]
            # `orchestrator.run` already logs + pages Slack before re-raising, so we
            # do NOT notify again here — just record and keep going so one bad
            # oracle never aborts the others.
            try:
                results.append(orchestrator.run(
                    adapter, dry_run=dry_run,
                    post_increase_threshold_bps=policy.increase_bps,
                    heartbeat_sec=policy.heartbeat_hours * 3600.0,
                    post_decrease_threshold_bps=policy.decrease_bps,
                ))
            except Exception as e:  # noqa: BLE001
                logger.error("[%s] pipeline failed: %s", label, e)
                results.append({"market": label, "error": str(e),
                                "elapsed_seconds": round(time.time() - start, 2)})
                failed.append(label)
            finally:
                progress["done"].append(label)
                progress["current"] = None
        # Yesterday's digest, once per env per day (S3-claimed), after the
        # markets so it never delays a post. Watchdog still armed: it bails
        # on a thin budget and never raises.
        progress["current"] = "daily-digest"
        maybe_post_daily_digest(budget_sec=watchdog.remaining_sec())
        progress["current"] = None
    finally:
        disarm()

    # Every oracle ran and reported individually; now surface overall failure to
    # Lambda/EventBridge (error alarms) instead of a misleading 200.
    if failed:
        raise RuntimeError(
            f"{len(failed)} oracle(s) failed: {', '.join(failed)} | results={results}"
        )

    return {"statusCode": 200, "body": json.dumps({"network": network, "results": results})}
