"""
Generic per-market pipeline. Market-blind: precheck → fetch_live_state →
compute_quotes → drift-gate → sign+post → notify. Takes one ProtocolAdapter
and drives a single market's tick using the shared shell (output/poster,
output/posting_policy, monitoring/slack).

The handler loops the event's oracle entries and calls `run(adapter, …)` once
per oracle, in order.
"""

from __future__ import annotations

import logging
import time
from dataclasses import replace

from adapter import ProtocolAdapter, Quote
from config import POST_CARD_MODE, chain_id_for
from output.archive import archive_run
from output.poster import (PostResult, apy_float_to_wad, post_premiums,
                           precheck_signer_balance, read_oracle_state)
from output.posting_policy import PostDecision, decide_post
from monitoring.alert_state import (load_baseline, load_paged_keys,
                                    save_baseline, save_paged_keys)
from monitoring.slack import notify_error, set_service

logger = logging.getLogger()


def _base_rate_of(meta: dict):
    """The baseRate(T) a quote's premium is composed onto, in the oracle's own
    basis, under whichever key the engine stored it (Aave `oracle_base_rate`,
    Morpho `baseRate`); None when the quote was composed standalone."""
    for k in ("oracle_base_rate", "baseRate"):
        v = meta.get(k)
        if v is not None:
            return v
    return None


def _strike_error_record(se) -> dict:
    """A `data.strike_error.StrikeError` as the run archive stores it."""
    return {
        "ring": se.ring,
        "window_s": se.window_s,
        "max_cc": se.max_cc,
        "min_cc": se.min_cc,
        "now_cc": se.now_cc,
        "span_s": se.span_s,
        "ring_twar_cc": se.ring_twar_cc,
        "oracle_twar_cc": se.oracle_twar_cc,
        # Morpho blend rings: the one-second probe sat at the IRM clamp.
        "blend_clamped": bool(getattr(se, "blend_clamped", False)),
        "samples": [[x.block, x.boundary_ts, x.error_cc, x.span_s, x.error_min_cc]
                    for x in se.samples],
    }


def _archive_payload(
    adapter: ProtocolAdapter,
    live,
    quotes: list[Quote],
    decision: PostDecision,
    *,
    dry_run: bool,
    post_network: str,
    result: PostResult | None = None,
    alerts: list | None = None,
) -> dict:
    """One tick's forensic record (see output/archive.py). LiveState is
    adapter-opaque, so provenance fields are read via getattr — a market
    without quorum provenance (e.g. a future Morpho adapter) archives what
    it has instead of failing."""
    return {
        "market": adapter.name,
        "read_network": adapter.network,
        "post_network": post_network,
        "oracle": adapter.oracle,
        "dry_run": dry_run,
        "quorum": getattr(live, "quorum", None),
        "anchor_block": getattr(live, "anchor_block", None),
        "block_hash": getattr(live, "block_hash", None),
        "samples": list(getattr(live, "samples", ()) or ()),
        "u_incept": getattr(live, "u_incept", None),
        # Morpho borrow: the utilization at the read block, the input the strike
        # error's anchor-drift leg is keyed on (None elsewhere).
        "u_spot": getattr(live, "u_spot", None),
        "tgt_cc_stored": getattr(live, "tgt_cc_stored", None),
        # Morpho: the state the band was read at, off the borrow index at the
        # anchor, and the TWAR it was solved from ((twar_cc, window_sec)).
        "implied_u": getattr(live, "implied_u", None),
        "twar": (list(_tw) if (_tw := getattr(live, "twar", None)) is not None else None),
        # Far-end index sample per declared baseRate window ({} when the entry
        # declares none). With the newest of `index_samples` it is the whole input
        # to those tenors' implied utilization, so their quotes replay from here.
        "index_ends": {str(h): list(x) for h, x in
                       (getattr(live, "index_ends", None) or {}).items()},
        "irm": repr(getattr(live, "irm", None)),
        # The signal engine's inputs (None on every util-bucket market). Its
        # quote is a function of these four rates, not of `samples`/`u_incept`
        # above, so without them a 1-day quote could not be reconstructed from
        # the archive — and the spike ratchet and entry_closed pages are exactly
        # the things one would want to reconstruct.
        "signals": (
            {
                "spot_cc": getattr(_s, "spot_cc", None),
                "base_cc": getattr(_s, "base_cc", None),
                "mean_cc": getattr(_s, "mean_cc", None),
                "quiet_cc": getattr(_s, "quiet_cc", None),
                "calm_cc": getattr(_s, "calm_cc", None),
                "calm_spot_cc": getattr(_s, "calm_spot_cc", None),
                "used_points": getattr(_s, "used_points", None),
                "total_points": getattr(_s, "total_points", None),
                "samples": [list(x) for x in getattr(_s, "samples", ()) or ()],
            }
            if (_s := getattr(live, "signals", None)) is not None
            else None
        ),
        # The base-rate ring's strike error: the range the quote was charged on
        # and every sample behind it, so a bid carrying it replays from the
        # archive too. The signal engine's single ring is `strike_error`. The
        # utilization engine reads its rings' own number instead, one per
        # distinct wrapper in the entry's `strikeErrorOracles`, and cancels the
        # gap through the `ring` shift: `ring_readings` ({} without the map);
        # each quote's meta carries the shift and the clean rate it was
        # measured against.
        "strike_error": (
            _strike_error_record(_se)
            if (_se := getattr(live, "strike_error", None)) is not None
            else None
        ),
        "ring_readings": {
            wrapper: {"ring": rr.ring, "window_s": rr.window_s, "twar_cc": rr.twar_cc}
            for wrapper, rr in (getattr(live, "ring_readings", None) or {}).items()
        },
        # Pool/reserve guard snapshot (structured, for the forensic time-series
        # and rate-correlation research). None for adapters without one.
        "aave_pool_config": (
            {
                "pool_revision": _pc.pool_revision,
                "premium_to_protocol": _pc.premium_to_protocol,
                "premium_total": _pc.premium_total,
                "reserve_factor": _pc.reserve_factor,
            }
            if (_pc := getattr(live, "pool_cfg", None)) is not None
            else None
        ),
        # Per tenor: the posted sides and how each was built — the named parts
        # (`_compose_posted`: widths, shifts, clamp; they add up to the posted
        # side exactly), the composition mode, and the baseRate the premium is
        # added to. The on-chain number is the sum only, so this is the one
        # record of the breakdown (the admin tool's breakdown page reads it).
        # The 1d signal engine composes differently and has no parts: None.
        "quotes": [
            {
                "tenor_days": q.tenor_days,
                "up_premium_apy": q.up_premium_apy,
                "lo_premium_apy": q.lo_premium_apy,
                # The inventory lean's state, ladder position and signed deltas,
                # with the mode that says whether they were applied (absent on a
                # market without a lean). Observe mode is only observable here.
                **({"inventory_lean": q.meta["inventory_lean"]} if "inventory_lean" in q.meta else {}),
                # The utilization-fee discount per side (fee, discount, what was
                # applied, the clamp) with its mode; absent without a discount.
                **({"fee_discount": q.meta["fee_discount"]} if "fee_discount" in q.meta else {}),
                "composition": q.meta.get("composition"),
                "parts": q.meta.get("parts"),
                "base_rate": _base_rate_of(q.meta),
                # The two measured center shifts in CC and what the ring shift
                # was measured from (utilization engine on a mapped ring; the
                # keys are absent elsewhere), so the shift replays from the
                # archive without the chain.
                **{k: q.meta[k] for k in ("window_shift_cc", "ring_shift_cc", "ring",
                                          "ring_twar_cc", "strike_window_cc") if k in q.meta},
            }
            for q in quotes
        ],
        # The open books the lean was measured from, per Kairos market: the
        # aggregates only (the per-swap list stays in memory), so a day of
        # archives replays the state without the chain.
        "kairos_books": {
            mid: {"queue_length": b.queue_length, "pointer": b.pointer,
                  "open_count": b.open_count, "open_notional": b.open_notional,
                  "notional_years": b.notional_years}
            for mid, b in (getattr(live, "kairos_books", None) or {}).items()
        },
        "decision": {
            "should_post": decision.should_post,
            "reason": decision.reason,
            "kind": decision.kind,
            "max_delta_bps": decision.max_delta_bps,
            "age_sec": decision.age_sec,
        },
        # What the tick carries after paging: episodic conditions while they
        # hold (paged or deduped), acking-style ones only on the tick that paged
        # them — the daily digest counts these.
        "alerts": [a.kind for a in (alerts or [])],
        "tx_hash": getattr(result, "tx_hash", None),
        "error_reason": getattr(result, "error_reason", None),
        "skipped_reason": getattr(result, "skipped_reason", None),
        "posted_up_wad": getattr(result, "posted_up_wad", None),
        "posted_lo_wad": getattr(result, "posted_lo_wad", None),
    }


def run(
    adapter: ProtocolAdapter,
    *,
    dry_run: bool = False,
    post_increase_threshold_bps: float,
    heartbeat_sec: float,
    post_decrease_threshold_bps: float | None = None,
) -> dict:
    """Drive one tick for `adapter`. Returns a JSON-able result dict.

    Wrapped so any failure pages Slack and re-raises, mirroring the original
    Victory handler — but tagged with the market name so a multi-market run
    says which market crashed.
    """
    try:
        return _run_pipeline(
            adapter,
            dry_run=dry_run,
            post_increase_threshold_bps=post_increase_threshold_bps,
            heartbeat_sec=heartbeat_sec,
            post_decrease_threshold_bps=post_decrease_threshold_bps,
        )
    except Exception as e:
        # Single, guaranteed, market-tagged failure page (covers a reverted post
        # too — see _run_pipeline). The handler does NOT re-notify pipeline
        # errors, so this is the only page.
        logger.error("[%s] pipeline failed: %s", adapter.name, e, exc_info=True)
        notify_error(e, context=f"{adapter.name} Risk Premium Oracle Crashed")
        _failed_last_tick.add(adapter.name)
        # A tick that died before the post (signer precheck, live read, quote
        # computation, oracle-state read) never reached archive_run, so a day of
        # such failures read as "0 failed" in the digest. A reverted post is
        # archived in full by _run_pipeline before it raises; everything else
        # gets this minimal record so the failure is counted.
        if not getattr(e, "archived", False):
            archive_run(adapter.name, {
                "market": adapter.name,
                "read_network": adapter.network,
                "oracle": adapter.oracle,
                "dry_run": dry_run,
                "error_reason": f"{type(e).__name__}: {e}",
                "quotes": [],
                "alerts": [],
            })
        raise


# Markets whose most recent tick crashed (this container's memory). The next
# successful POST for such a market is "notable" — the recovery card closes the
# loop the crash page opened. A skip in between keeps the flag: nothing landed
# on chain yet, so there is nothing to report as recovered.
_failed_last_tick: set = set()


def _within(x: float, bounds) -> float:
    """`x` clipped to the oracle's absolute bounds `(min_apy, max_apy)` — what the
    poster will store for it. None bounds → `x` itself."""
    if bounds is None:
        return x
    lo, hi = bounds
    return min(max(x, lo), hi)


def _oracle_state(res) -> tuple:
    """`(stored, now_ts, bounds)` from a `read_oracle_state` result; a caller
    (or a stub) that returned the older two-tuple carries no bounds."""
    stored, now_ts, *rest = res
    return stored, now_ts, (rest[0] if rest else None)


def _vector_was_clamped(result, quotes: list[Quote], bounds=None) -> bool:
    """True when the FINAL posted WAD vector differs from the model targets —
    the poster clipped at least one side to the oracle's `maxRateChangeWad` /
    absolute bounds. Dry runs post the unclamped vector, so they never read as
    clamped; a result without vectors (a stub, or an attempt that died before
    assembling them) reads as not clamped. With `bounds`, a side the model
    prices outside the oracle's absolute bounds is compared at the bound: that
    lift is the gate's own expectation (see `read_oracle_state`), not a clamp
    worth a card."""
    up = getattr(result, "posted_up_wad", None)
    lo = getattr(result, "posted_lo_wad", None)
    if up is None or lo is None:
        return False
    return (list(up) != [apy_float_to_wad(_within(q.up_premium_apy, bounds)) for q in quotes]
            or list(lo) != [apy_float_to_wad(_within(q.lo_premium_apy, bounds)) for q in quotes])


def _as_posted(result, quotes: list[Quote]) -> list[Quote]:
    """The quotes as they LANDED on chain. When the poster clamped a side, the
    card must show the posted level and its move, not the model target — a
    target of 3% clipped to 1.5% from a previous 1% is +50bp, not +200bp.
    Dry runs and results without vectors are returned unchanged."""
    up = getattr(result, "posted_up_wad", None)
    lo = getattr(result, "posted_lo_wad", None)
    if up is None or lo is None or len(up) != len(quotes) or len(lo) != len(quotes):
        return quotes
    out = []
    for q, u, l in zip(quotes, up, lo):
        u_apy, l_apy = int(u) / 1e18, int(l) / 1e18
        meta = dict(q.meta)
        for k, v in (("up_premium_apy", u_apy), ("lo_premium_apy", l_apy)):
            if k in meta:
                meta[k] = v
        out.append(replace(q, up_premium_apy=u_apy, lo_premium_apy=l_apy, meta=meta))
    return out


def _card_reasons(decision: PostDecision, alerts: list, clamped: bool, recovered: bool) -> list[str]:
    """Why this post deserves a human's glance. Empty → a routine post (drift
    or heartbeat), which is the lambda doing its job and not a Slack message.

    `alerts` is what was PAGED this tick, not every condition present: a
    standing condition already paged (an IRM change nobody has bumped the
    baseline for) must not dress up every later post as an anomaly."""
    reasons: list[str] = []
    if decision.kind == "bootstrap":
        reasons.append("first post")
    if recovered:
        reasons.append("recovered after failed tick")
    if clamped:
        reasons.append("clamped")
    if alerts:
        reasons.append("anomaly: " + ", ".join(sorted({a.kind for a in alerts})))
    return reasons


def _should_card(*, dry_run: bool, reasons: list[str], mode: str | None = None) -> bool:
    mode = POST_CARD_MODE if mode is None else mode
    if mode == "off":
        return False
    if mode == "all":
        return True
    return bool(reasons) and not dry_run


# Conditions already paged, as (market, kind, message, canonical detail) —
# see _alert_key. Two layers with different lifetimes:
#
# _paged_alerts — this container's memory, every alert kind. Dies with the
# container, exactly the pre-persistence behavior.
#
# _durable_paged — the S3-backed memory ({key: paged-at ts}, monitoring/
# alert_state), loaded once per container on the first tick that runs the
# detector (quiet or not — a fresh container has to be able to CLOSE an
# episode an earlier one opened) and saved after each DELIVERED page or closed
# episode. Only _DURABLE_ALERT_KINDS enter it.
#
# Two flavours of durable condition:
#   acking-style (_ACKING_ALERT_KINDS) — a baseline drift (Aave changed the
#     IRM / pool config). Paging it IS the acknowledgement: the paged live
#     values become the market's baseline (_baselines, persisted in S3 beside
#     this memory; the schedule entry only seeds the first comparison), so the
#     condition is gone from the next tick and a further change pages again
#     against the values a human last saw. The dedup key still guards the
#     window between page and baseline switch (the same container's next tick).
#   dated (_DATED_ALERT_KINDS) — a once-per-period event whose key carries the
#     period (the night of a skipped routine). Never closed on an absent tick: a
#     reading that wobbles across its threshold inside the period must not page
#     the same period twice. The store's TTL retires old periods.
#   episodic (_EPISODIC_ALERT_KINDS) — a pool state that comes and goes. Their
#     adapters key them on the condition's identity (which tenors are
#     extrapolated; how many doublings past the drift threshold) and the entry
#     is DROPPED on the first tick the kind is absent, so the sequence is:
#     starts → one page; escalates (new key) → one page; falls back → silent
#     (the lower key is still remembered); ends → memory cleared; starts again
#     → one page. One card per episode, whatever the container did in between.
#
# None means "not loaded": a failed load must NOT latch as an empty dict,
# because the next save would overwrite the good state in S3 with emptiness —
# durable dedup simply stays off (duplicate pages, never silence) until a load
# succeeds. Same failure direction when persistence is disabled or S3 is down:
# a cold start re-pages — better a duplicate than a silence.
_paged_alerts: set = set()
_durable_paged: dict | None = None
# Keys whose page this container saw DELIVERED (a subset of _paged_alerts).
# What the durable memory records, kept here too so a delivery still counts
# when persistence is disabled or the S3 save failed.
_delivered_alerts: set = set()
# {market: {alert kind: {"values": …, "acked_at": ts}}} — see adapter.BASELINE_KINDS.
# THE RULE: a market's baseline for a kind is the live values of the most
# recently DELIVERED page for it, across every container, whatever failed to
# save. `acked_at` (the delivery time) is what "most recently" means, so any
# two copies merge by taking the newer entry per kind — never "mine beats
# stored" or the reverse.
#
# `_baselines` is what this container last knew per market: the S3 object (one
# per market, re-read EVERY tick — Lambda may run a chain's next tick in any
# warm container) merged by time with `_baselines_pending`, the entries this
# container acknowledged but has not yet got S3 to accept (disabled, load
# failed, save failed). A pending entry older than what S3 holds is dropped. A
# read that fails leaves the last-known values in use; a write is attempted
# only after a successful read, so a partial view never overwrites a good
# object.
_baselines: dict = {}
_baselines_pending: dict = {}
_baselines_read_ok: set = set()   # markets whose read succeeded on their latest tick


def _merge_by_time(*copies: dict) -> dict:
    """Per kind, the entry with the latest `acked_at` across `copies`."""
    out: dict = {}
    for copy in copies:
        for kind, entry in (copy or {}).items():
            if kind not in out or entry["acked_at"] > out[kind]["acked_at"]:
                out[kind] = entry
    return out

_EPISODIC_ALERT_KINDS = frozenset({"flat_extrapolation", "persistence_drift"})
_ACKING_ALERT_KINDS = frozenset({"irm_change", "aave_pool_change"})
_DATED_ALERT_KINDS = frozenset({"routine_skipped"})
_DURABLE_ALERT_KINDS = _ACKING_ALERT_KINDS | _EPISODIC_ALERT_KINDS | _DATED_ALERT_KINDS


def _alert_key(market: str, alert) -> tuple:
    """What makes two alerts THE SAME CONDITION, for dedup purposes.

    The message alone is not enough, and this cost us a real hole. Two of the
    Aave alerts carry a CONSTANT message — "Live Aave IRM differs from
    acknowledged", "Live Aave pool config differs from acknowledged" — with the
    thing that actually changed living in `detail`. Keyed on the message, the
    first IRM change pages and then every LATER, DIFFERENT one is suppressed for
    the life of the container: governance moves `slope1`, we page; governance
    later moves `u_kink`, and nobody hears about it.

    So the key includes a canonical rendering of `detail`. It has to be
    order-insensitive (dict iteration order is not a semantic difference) and
    total (details hold floats, nested dicts and lists), hence sorted repr rather
    than the value itself — details are small and this runs once per alert.

    The opposite failure exists too: a message or detail carrying a per-tick
    float (a gap in bp, a threshold that drifts with the rate) reads as a NEW
    condition every 15 minutes and pages for as long as it holds. An adapter
    that knows better sets `Alert.key`, and that identity is used instead. The
    `None` in the message slot keeps the two key shapes from ever colliding.
    """
    if alert.key is not None:
        return (market, alert.kind, None, _canonical(alert.key))
    return (market, alert.kind, alert.message, _canonical(alert.detail))


def _canonical(value) -> str:
    """Order-insensitive, hashable rendering of an alert's `detail` payload."""
    if isinstance(value, dict):
        return "{" + ",".join(f"{k!r}:{_canonical(value[k])}"
                              for k in sorted(value, key=repr)) + "}"
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(_canonical(v) for v in value) + "]"
    return repr(value)


def _close_episodes(market: str, alerts: list) -> None:
    """Forget every episodic condition of `market` whose KIND is absent this
    tick, in both memories. Kind-level, not key-level: a drift that falls back
    a band and re-crosses it is the same episode, not a new one."""
    present = {a.kind for a in alerts}
    ended = _EPISODIC_ALERT_KINDS - present
    gone = {k for k in _paged_alerts if k[0] == market and k[1] in ended}
    _paged_alerts.difference_update(gone)
    if _durable_paged is None:
        return
    gone = [k for k in _durable_paged if k[0] == market and k[1] in ended]
    if not gone:
        return
    for k in gone:
        del _durable_paged[k]
    logger.info("[%s] episode ended: %s", market, sorted({k[1] for k in gone}))
    save_paged_keys(_durable_paged)


def _retire_transitions(market: str, kinds, keep: set = frozenset()) -> None:
    """Forget this container's paged-transition records for `kinds` on `market`
    (memory and the durable copy), except `keep`. A transition record is only
    meaningful against the baseline it was paged from: once that baseline
    moves — by this container's page, or by another container's as seen on
    the next read — an old record must not vouch for a later recurrence
    (A → B, B → A, A → B again has the third step's key equal to the first's)."""
    obsolete = [k for k in _paged_alerts | _delivered_alerts | set(_durable_paged or ())
                if k[0] == market and k[1] in kinds and k not in keep]
    if not obsolete:
        return
    _paged_alerts.difference_update(obsolete)
    _delivered_alerts.difference_update(obsolete)
    if _durable_paged is not None:
        for k in obsolete:
            _durable_paged.pop(k, None)


def _apply_baselines(adapter: ProtocolAdapter) -> None:
    """Point the adapter's acking-style comparisons at the values last paged
    for this market, when there are any. Only an alert the schedule entry
    armed (attribute set) is retargeted — a stored baseline never arms one.

    Re-read every tick (any warm container may run the next one). A baseline
    that differs from what this container last knew moved under it — another
    container acknowledged — so this container's transition records for that
    kind are stale and are retired here, exactly as its own page would."""
    kinds = getattr(adapter, "BASELINE_KINDS", None) or {}
    if not kinds:
        return
    market = adapter.name
    loaded = load_baseline(market)
    _baselines_read_ok.discard(market)
    if loaded is not None:
        _baselines_read_ok.add(market)
        merged = _merge_by_time(loaded, _baselines_pending.get(market))
        known = _baselines.get(market)
        if known is not None:
            _retire_transitions(market, {k for k in kinds if known.get(k) != merged.get(k)})
        _baselines[market] = merged
        if merged != loaded:
            if save_baseline(market, merged):
                _baselines_pending.pop(market, None)
        else:
            _baselines_pending.pop(market, None)   # nothing of ours is newer than S3
    stored = _baselines.get(market) or {}
    for kind, attr in kinds.items():
        if kind in stored and getattr(adapter, attr, None):
            setattr(adapter, attr, stored[kind]["values"])


def _acknowledge(adapter: ProtocolAdapter, delivered: list, at: float | None = None) -> None:
    """A delivered acking-style page moves the baseline to what it showed.

    `at` is the delivery time the baseline entry is stamped with: now for a
    page delivered this tick; the record's own delivery time when recovering
    an acknowledgement from an older delivered record, so the entry orders
    correctly against what other containers acknowledged since.

    Moving it retires the kind's older transition records (see
    `_retire_transitions`); the keys just paged are kept — they guard the same
    container's next tick while the baseline switch is not yet in effect."""
    kinds = getattr(adapter, "BASELINE_KINDS", None) or {}
    moved = {a.kind: a.detail["live"] for a in delivered
             if a.kind in kinds and isinstance(a.detail, dict)
             and isinstance(a.detail.get("live"), dict)}
    if not moved:
        return
    for kind, live in moved.items():
        setattr(adapter, kinds[kind], live)
    _retire_transitions(adapter.name, set(moved), keep={_alert_key(adapter.name, a) for a in delivered})
    now = time.time() if at is None else at
    entries = {kind: {"values": live, "acked_at": now} for kind, live in moved.items()}
    _baselines.setdefault(adapter.name, {}).update(entries)
    _baselines_pending.setdefault(adapter.name, {}).update(entries)
    if adapter.name in _baselines_read_ok and save_baseline(adapter.name, _baselines[adapter.name]):
        _baselines_pending.pop(adapter.name, None)


def _page_new_alerts(adapter: ProtocolAdapter, alerts: list) -> tuple[list, list]:
    """Page the alerts this market has not already paged for the same condition.

    Deduplicated on kind + message + `detail` (see `_alert_key`), so a persistent
    condition pages once while a NEW or CHANGED one always gets through; an
    episodic condition that ENDS is forgotten (see `_close_episodes`) so its
    next occurrence pages again. Never raises: an alerting failure must not
    take down a tick that is otherwise fine.

    Returns `(fresh, live)`: `fresh` is what was paged this tick (what makes a
    post notable), `live` is what the tick still carries — every alert except
    acking-style conditions whose page was delivered, which acknowledged them.
    An episodic condition stays live for as long as the pool is in that state.

    Durable state is written only for pages the adapter reports DELIVERED —
    recording an undelivered page would mute that condition on every future
    container, turning a transient Slack outage into permanent silence. An
    undelivered page still enters this container's memory (the pre-persistence
    behavior); the next cold start retries it.
    """
    global _durable_paged
    if _durable_paged is None:
        _durable_paged = load_paged_keys()  # None again on failure → retried next time
    _close_episodes(adapter.name, alerts)
    if not alerts:
        return [], []
    # A durable transition record older than the current baseline's delivery
    # time for its kind was paged from a baseline that has since moved (the
    # later page saved its baseline but not this file). It must not vouch for
    # a recurrence — drop it before deciding what is new. Records from this
    # tick's own baseline carry an equal-or-later time and survive.
    if _durable_paged:
        current = _baselines.get(adapter.name) or {}
        stale = [k for k, ts in _durable_paged.items()
                 if k[0] == adapter.name and k[1] in current and ts < current[k[1]]["acked_at"]]
        for k in stale:
            del _durable_paged[k]
    known = _paged_alerts if _durable_paged is None else _paged_alerts | _durable_paged.keys()
    fresh = [a for a in alerts if _alert_key(adapter.name, a) not in known]
    # Acknowledged = paged AND delivered (the durable memory holds only
    # delivered pages). A page Slack refused sits in this container's memory
    # only; its condition stays live — logged, archived, in the digest — until
    # a delivery lands.
    delivered_keys = _delivered_alerts | set(_durable_paged or ())
    live = [a for a in alerts if a.kind not in _ACKING_ALERT_KINDS
            or _alert_key(adapter.name, a) not in delivered_keys]
    # An acking-style condition whose page is on record as DELIVERED (the
    # durable memory only ever holds delivered pages) but which is still
    # detected means the baseline never moved to what that page showed: the
    # page predates the baseline store (the deploy that introduced it), or the
    # baseline save failed while the dedup save succeeded. The acknowledgement
    # stands — bring the baseline up to it now, silently. A key held only in
    # this container's memory may be an UNDELIVERED page (kept there so the
    # tick does not retry Slack every 15 minutes); acknowledging that would
    # turn a Slack outage into permanent silence, so it is left alone and the
    # next cold start pages it.
    if _durable_paged:
        for a in alerts:
            key = _alert_key(adapter.name, a)
            if a.kind in _ACKING_ALERT_KINDS and a not in fresh and key in _durable_paged:
                _acknowledge(adapter, [a], at=_durable_paged[key])
    if not fresh:
        return [], live
    try:
        delivered = bool(adapter.notify_alerts(fresh))
    except Exception:  # noqa: BLE001 — paging is never load-bearing
        logger.warning("[%s] notify_alerts failed", adapter.name, exc_info=True)
        return fresh, live
    for a in fresh:
        _paged_alerts.add(_alert_key(adapter.name, a))
    if not delivered:
        return fresh, live
    _delivered_alerts.update(_alert_key(adapter.name, a) for a in fresh)
    _acknowledge(adapter, fresh)
    if _durable_paged is None:
        return fresh, live
    durable = [a for a in fresh if a.kind in _DURABLE_ALERT_KINDS]
    if not durable:
        return fresh, live
    now = time.time()
    for a in durable:
        _durable_paged[_alert_key(adapter.name, a)] = now
    save_paged_keys(_durable_paged)
    return fresh, live


def _run_pipeline(
    adapter: ProtocolAdapter,
    *,
    dry_run: bool,
    post_increase_threshold_bps: float,
    heartbeat_sec: float,
    post_decrease_threshold_bps: float | None = None,
) -> dict:
    start = time.time()
    set_service(adapter.name)  # tag this market's Slack alerts

    # The market READS from its own chain (inside adapter.fetch_live_state) and
    # POSTS to that same chain. Resolved once so the precheck, oracle read, and
    # post all hit the same chain/chainId.
    post_network = adapter.network
    chain_id = chain_id_for(post_network)

    # A live run must have an oracle to post to; a dry run can be model-only
    # (compute + show quotes locally with no riskPremiumContract configured).
    if not adapter.oracle and not dry_run:
        raise ValueError(f"{adapter.name}: oracle address required for a live post")

    # 1. Signer balance precheck (skip in dry-run — no signing happens).
    if not dry_run:
        precheck_signer_balance(network=post_network)

    # 2. Market-specific live read (adapter owns its source chain). Pass this
    # tick's write intent so the quorum default tracks whether we will actually
    # post (a per-invocation forced-live tick must read at `require` even where
    # CONTRACT_WRITES_ENABLED is unset) — the write and read-integrity decisions
    # must not key off different signals. See config.rpc_quorum_mode.
    live = adapter.fetch_live_state(will_write=not dry_run)

    # 3. Market-specific model — the only place pricing churn lives.
    quotes: list[Quote] = adapter.compute_quotes(live)

    # 4. Market-specific anomaly detection — logged AND paged every run.
    #
    # These used to page only on a post tick, which coupled "is this quote worth
    # gas?" to "does someone need to know about this?". Those are unrelated
    # questions, and the coupling failed in the direction that matters: a market
    # quiet enough not to clear the drift bar is exactly a market nobody is
    # watching, so an IRM change or an extrapolated bucket could sit unpaged for a
    # whole heartbeat. Paging is now unconditional, deduplicated per condition so a
    # persistent state pages once rather than every 15 minutes. `alerts` is what
    # the tick still carries after paging (an acking-style condition is dropped
    # once paged — see _page_new_alerts); `fresh` is what was paged this tick.
    _apply_baselines(adapter)
    fresh, alerts = _page_new_alerts(adapter, adapter.detect_anomalies(live, quotes))
    for a in alerts:
        logger.warning("[%s] %s: %s", adapter.name, a.kind, a.message)

    # 5. Drift gate — post only on a material move or when the heartbeat is due.
    # No oracle (only reachable in a model-only dry run) → nothing to read/gate.
    targets = {q.tenor_days: (q.up_premium_apy, q.lo_premium_apy) for q in quotes}
    stored: dict = {}
    bounds = None
    if adapter.oracle:
        stored, now_ts, bounds = _oracle_state(read_oracle_state(
            adapter.oracle, list(targets), network=post_network, chain_id=chain_id,
            live=not dry_run,
        ))
        # Compare what WOULD be stored with what IS stored: a side outside the
        # oracle's absolute bounds is lifted to the bound by the poster, so the
        # gate must not read that lift as drift every tick (see read_oracle_state).
        gate_targets = {t: (_within(u, bounds), _within(l, bounds)) for t, (u, l) in targets.items()}
        decision = decide_post(
            gate_targets, stored, now_ts,
            threshold_bps=post_increase_threshold_bps,
            heartbeat_sec=heartbeat_sec,
            decrease_threshold_bps=post_decrease_threshold_bps,
        )
    else:
        decision = PostDecision(True, "no oracle — model-only dry run", float("inf"), 0.0)
    logger.info("[%s] post decision: %s — %s", adapter.name,
                "POST" if decision.should_post else "SKIP", decision.reason)

    if not decision.should_post:
        # Silent skip in BOTH modes — next scheduled tick re-evaluates against
        # fresh state. Dry-run used to card every tick (~96 Slack messages/day
        # from a dev deployment); now a dry-run tick cards only when the gate
        # WOULD have posted, mirroring live mode's one-card-per-post cadence.
        # Skips are archived too: "we saw X and chose not to post" is forensic
        # signal (best-effort, no-op unless RUN_ARCHIVE_BUCKET is set).
        archive_run(adapter.name, _archive_payload(
            adapter, live, quotes, decision,
            dry_run=dry_run, post_network=post_network, alerts=alerts,
        ))
        return {
            "market": adapter.name,
            "skipped": True,
            "dry_run": dry_run,
            "reason": decision.reason,
            "max_delta_bps": decision.max_delta_bps,
            "age_seconds": decision.age_sec,
            "elapsed_seconds": round(time.time() - start, 2),
        }

    # 6. On-chain post (WAD scaling inside post_premiums). No oracle (model-only
    # dry run) → nothing to post.
    if adapter.oracle:
        result = post_premiums(
            contract_address=adapter.oracle,
            tenors=[q.tenor_days * 86400 for q in quotes],
            up_premiums_apy=[q.up_premium_apy for q in quotes],
            lo_premiums_apy=[q.lo_premium_apy for q in quotes],
            dry_run=dry_run,
            network=post_network,
            chain_id=chain_id,
            heartbeat_sec=heartbeat_sec,
        )
    else:
        result = PostResult(tx_hash="DRY_RUN_SKIPPED")

    # Archive the tick — post attempts included — BEFORE the failure raise, so
    # a reverted post still leaves its forensic record.
    archive_run(adapter.name, _archive_payload(
        adapter, live, quotes, decision,
        dry_run=dry_run, post_network=post_network, result=result, alerts=alerts,
    ))

    # An `UpdateTooFrequent` bounce resolves to `skipped` when the chain already
    # holds a post fresher than `minUpdateIntervalSec` (an AWS re-run, or a
    # competing poster winning the window). The quote is fresh by definition —
    # treat it like the drift-gate skip above, not a failure, so a benign
    # cadence race never renders as a crash card.
    if getattr(result, "skipped", False):
        logger.info("[%s] post skipped: %s", adapter.name, result.skipped_reason)
        return {
            "market": adapter.name,
            "skipped": True,
            "dry_run": dry_run,
            "reason": result.skipped_reason,
            "max_delta_bps": decision.max_delta_bps,
            "age_seconds": decision.age_sec,
            "elapsed_seconds": round(time.time() - start, 2),
        }

    # A reverted/failed post returns ok=False (tx_hash None) rather than raising.
    # Raise BEFORE the completion card so failure reporting goes through run()'s
    # guaranteed notify_error (notify_complete is an optional adapter hook, so a
    # failure can't depend on it). The handler then marks the market failed →
    # non-200/alarms. The dry-run sentinel is not a failure.
    if not result.ok and result.tx_hash != "DRY_RUN_SKIPPED":
        err = RuntimeError(f"on-chain post failed: {result.error_reason}")
        err.archived = True   # the full record above already counts this tick
        raise err

    # Success / dry-run → the per-market completion card, but only when the
    # post is NOTABLE (see config.POST_CARD_MODE): a routine drift/heartbeat
    # post is the lambda doing its job and stays out of Slack — the run archive
    # and the daily digest carry it. `stored` (the pre-post on-chain values)
    # rides along so the card can show each tenor's move, not just its level.
    elapsed = round(time.time() - start, 2)
    recovered = adapter.name in _failed_last_tick
    reasons = _card_reasons(decision, fresh, _vector_was_clamped(result, quotes, bounds), recovered)
    if _should_card(dry_run=dry_run, reasons=reasons):
        adapter.notify_complete(
            quotes=_as_posted(result, quotes),
            elapsed=elapsed,
            tx_hash=result.tx_hash,
            dry_run=dry_run,
            error_reason=result.error_reason,
            live=live,
            trigger=decision.trigger,
            prev=stored,
            reasons=reasons,
        )
    else:
        logger.info("[%s] post card suppressed (mode=%s, reasons=%s)",
                    adapter.name, POST_CARD_MODE, reasons or "routine")
    if result.ok:
        _failed_last_tick.discard(adapter.name)

    return {
        "market": adapter.name,
        "tx_hash": result.tx_hash,
        "error_reason": result.error_reason,
        "tenors": [q.tenor_days for q in quotes],
        "up_premiums_apy": [q.up_premium_apy for q in quotes],
        "lo_premiums_apy": [q.lo_premium_apy for q in quotes],
        "elapsed_seconds": elapsed,
    }
