"""
Posting policy — decides whether a freshly computed premium vector is worth
an on-chain post this run.

The lambda runs on a fixed schedule (every ~15 min) but posting every run
wastes gas and spams consumers with no-op updates. This module gates the
post on two conditions, evaluated against the *current on-chain state*:

  * **drift**     — any tenor×side has moved at least ``threshold_bps`` from
                    the last posted value. Bounds the staleness of the
                    on-chain quote between heartbeats.
  * **heartbeat** — it has been at least ``heartbeat_sec`` since the last post,
                    regardless of drift, so the oracle never goes stale to
                    consumers (stays well under the contract's ``maxAgeSec``).

Either condition triggers a post. A tenor with no prior on-chain value
(``updated_at == 0``, or absent entirely) forces a post — the bootstrap case.

The decision is pure (no I/O) so it is unit-tested directly; the on-chain
read that feeds it lives in ``output/poster.read_oracle_state``.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class PostDecision:
    should_post: bool
    reason: str          # verbose, for CloudWatch logs
    max_delta_bps: float
    age_sec: float
    trigger: str = ""    # short, clean one-liner for the Slack card
    kind: str = ""       # "bootstrap" | "drift" | "heartbeat" | "" (no post)


def _bps(delta_apy: float) -> float:
    """Decimal-APY delta (e.g. 0.0005 = 5bp) → basis points."""
    return abs(delta_apy) * 1e4


def decide_post(
    targets: dict[int, tuple[float, float]],
    stored: dict[int, tuple[float, float, int]],
    now_ts: int,
    *,
    threshold_bps: float,
    heartbeat_sec: float,
    decrease_threshold_bps: float | None = None,
) -> PostDecision:
    """Decide whether to post ``targets`` given current on-chain ``stored`` state.

    Args:
        targets: ``{tenor_days: (up_apy, lo_apy)}`` — freshly computed premiums.
        stored:  ``{tenor_days: (up_apy, lo_apy, updated_at)}`` — last on-chain
                 values (APY floats; WAD→APY conversion is the reader's job). A
                 tenor absent from this dict, or carrying ``updated_at == 0``, is
                 treated as never-posted (bootstrap).
        now_ts:  current chain timestamp (seconds).
        threshold_bps: drift trigger, in bps, applied per tenor×side. Used as-is
                 for premium INCREASES.
        heartbeat_sec: max interval between posts, in seconds.
        decrease_threshold_bps: larger drift bar for the DIRECTION the premium
                 moves — a value that DECREASES (either up or lo side) posts only
                 on this. A premium rises on ``threshold_bps`` but only falls on
                 this, so an isolated dip does not on its own trigger a post.
                 NOTE this gates the WHOLE vector, it is not a per-side hold:
                 once any tenor×side clears the increase bar (or the heartbeat
                 fires) the full fresh vector is posted, dip included — a small
                 decrease is deferred, not held. ``None`` → symmetric
                 (== ``threshold_bps``).

    Fails open: on a read failure the caller passes an empty ``stored`` (or
    omits tenors), which lands in the bootstrap branch and posts — never let a
    flaky read silently stall the oracle into staleness.
    """
    # ── Bootstrap: any target tenor without a fresh prior post → must post ──
    missing = [t for t in targets if t not in stored or stored[t][2] == 0]
    if missing:
        tlist = ", ".join(f"{t}d" for t in sorted(missing))
        return PostDecision(True, f"bootstrap: no prior post for {tlist}", float("inf"), 0.0,
                            trigger=f"bootstrap · first post for {tlist}", kind="bootstrap")

    # ── Drift: post if any per-side move clears its DIRECTIONAL bar ──
    # Increases use threshold_bps; decreases use the (larger) decrease bar, so a
    # premium rises readily but is slow to fall — an isolated dip does not on its
    # own trigger a post. This gates the WHOLE vector (not a per-side hold): if
    # any tenor×side clears its bar, the full fresh vector below is posted, dip
    # included. `max_delta` still reports the largest move in either direction
    # for observability.
    decrease_thr = threshold_bps if decrease_threshold_bps is None else decrease_threshold_bps
    max_delta = 0.0
    driver = ""
    trig_delta = 0.0
    trig_driver = ""
    trig_t, trig_side, trig_rose = 0, "up", True
    for t, (up, lo) in targets.items():
        s_up, s_lo, _ = stored[t]
        for side, new_v, old_v in (("up", up, s_up), ("lo", lo, s_lo)):
            move = new_v - old_v
            d = _bps(move)
            if d > max_delta:
                max_delta, driver = d, f"{t}d {side}"
            bar = threshold_bps if move >= 0 else decrease_thr
            if d >= bar and d > trig_delta:
                trig_delta = d
                trig_driver = f"{t}d {side} {'↑' if move >= 0 else '↓'}"
                trig_t, trig_side, trig_rose = t, side, (move >= 0)

    # ── Age: time since the *oldest* on-chain post (conservative) ──
    last_update = min(stored[t][2] for t in targets)
    age = max(0.0, now_ts - last_update)
    age_h, hb_h = age / 3600.0, heartbeat_sec / 3600.0

    if trig_delta > 0.0:
        side_word = "offer" if trig_side == "up" else "bid"
        sign = "+" if trig_rose else "-"
        return PostDecision(
            True,
            f"drift {trig_delta:.1f}bp ({trig_driver}) clears bar "
            f"[rise≥{threshold_bps:g} / fall≥{decrease_thr:g}bp]",
            max_delta,
            age,
            trigger=f"drift · {trig_t}d {side_word} {sign}{trig_delta:.1f}bp",
            kind="drift",
        )
    if age >= heartbeat_sec:
        return PostDecision(True, f"heartbeat {age_h:.1f}h ≥ {hb_h:g}h", max_delta, age,
                            trigger=f"heartbeat · {age_h:.0f}h since last post", kind="heartbeat")
    where = f" ({driver})" if driver else ""
    return PostDecision(
        False,
        f"no-op: max drift {max_delta:.1f}bp{where} < bar "
        f"[rise≥{threshold_bps:g} / fall≥{decrease_thr:g}bp], age {age_h:.1f}h < {hb_h:g}h",
        max_delta,
        age,
    )
