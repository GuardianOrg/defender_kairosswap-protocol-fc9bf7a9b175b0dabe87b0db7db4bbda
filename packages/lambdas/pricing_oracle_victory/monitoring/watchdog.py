"""
Lambda-timeout watchdog: page Slack BEFORE the runtime kills the process.

A hard Lambda timeout (`Status: timeout` in the REPORT line) kills the Python
process with no chance for in-process error handling — `notify_error` never
fires and the only external signal is the vague `Errors >= 1` CloudWatch
alarm. This watchdog arms a timer at handler start and, shortly before the
configured deadline, pages Slack with what is actually in flight: the market
being processed, which markets already finished, and the last few log lines
(e.g. the pending `Attempt 3: tx_nonce=…` receipt wait). The runtime still
kills the run afterwards — the page is observability, not a rescue.

Fire-and-forget like the rest of monitoring/: a watchdog failure never
affects the pipeline.
"""

import logging
import threading
import time
from collections import deque
from typing import Callable

from monitoring.slack import notify_error

logger = logging.getLogger(__name__)

# Page this long before the Lambda deadline. Needs to cover the Slack post
# (5s request timeout) plus timer-scheduling slack; generous because a stalled
# RPC call is usually what got the run here in the first place.
GRACE_SEC = 20.0

# Trailing log lines to include in the page — enough to show the in-flight
# operation (a receipt wait, a stalled quorum read) without flooding Slack.
TAIL_LINES = 6

# Absolute wall-clock time the runtime will kill this invocation, set by arm()
# and cleared by disarm(). Module-level so deadline-aware callers (the poster's
# retry loop) can size their waits without plumbing the Lambda context through
# every layer. Markets run sequentially, so a single slot is safe.
_deadline_ts: float = 0.0


def remaining_sec():
    """Seconds until the runtime kills this invocation, or None when no
    watchdog is armed (run_local, tests) — callers treat None as unlimited."""
    if _deadline_ts <= 0:
        return None
    return _deadline_ts - time.time()


class _LogTail(logging.Handler):
    """Ring buffer of the last few formatted log lines from any logger."""

    def __init__(self, capacity: int = TAIL_LINES):
        super().__init__()
        self.setFormatter(logging.Formatter("%(levelname)s %(message)s"))
        self._lines: deque = deque(maxlen=capacity)

    def emit(self, record: logging.LogRecord) -> None:
        try:
            self._lines.append(self.format(record))
        except Exception:
            pass  # observability must never break logging

    def lines(self) -> list:
        return list(self._lines)


def _page(progress: dict, tail: _LogTail) -> None:
    elapsed = time.time() - progress.get("started", time.time())
    current = progress.get("current") or "(between markets)"
    done = ", ".join(progress.get("done", [])) or "none"
    lines = tail.lines()
    msg = (
        f"~{GRACE_SEC:.0f}s of Lambda budget left after {elapsed:.0f}s — the runtime is "
        f"about to kill this run mid-flight.\n"
        f"in flight: {current} | finished: {done}\n"
        + ("last log lines:\n" + "\n".join(lines) if lines else "(no log lines captured)")
    )
    logger.error("LAMBDA TIMEOUT IMMINENT: %s", msg)
    notify_error(TimeoutError(msg), context=f"{current}: Lambda timeout imminent")


def arm(context, progress: dict) -> Callable[[], None]:
    """Arm the timeout watchdog; returns a disarm() callable for `finally`.

    `context` is the Lambda context (needs `get_remaining_time_in_millis`);
    anything else (run_local, tests) makes this a no-op. `progress` is the
    handler's mutable run-state dict ({"current", "done", "started"}) — the
    timer thread reads it at fire time, so it reflects the live loop position.

    Disarming matters beyond hygiene: Lambda FREEZES background threads at the
    end of an invocation and thaws them on the next warm one — an uncancelled
    timer from a fast, successful run would fire a stale page mid-next-tick.
    """
    global _deadline_ts
    remaining = getattr(context, "get_remaining_time_in_millis", None)
    if remaining is None:
        return lambda: None
    try:
        budget = remaining() / 1000.0
    except Exception:
        return lambda: None
    delay = budget - GRACE_SEC
    _deadline_ts = time.time() + budget

    tail = _LogTail()
    root = logging.getLogger()
    root.addHandler(tail)

    def _fire() -> None:
        try:
            _page(progress, tail)
        except Exception:
            logger.exception("timeout watchdog failed to page")

    timer = threading.Timer(max(delay, 1.0), _fire)
    timer.daemon = True
    timer.start()

    def disarm() -> None:
        global _deadline_ts
        timer.cancel()
        root.removeHandler(tail)
        _deadline_ts = 0.0

    return disarm
