"""Timeout-watchdog tests: the pre-deadline page carries the in-flight market
and the trailing log lines (the actual error context a hard Lambda timeout
would otherwise swallow), disarm cancels cleanly, and non-Lambda contexts
(run_local, tests) are a no-op."""

import logging
import time

import pytest

from monitoring import watchdog


class FakeContext:
    def __init__(self, remaining_ms):
        self._ms = remaining_ms

    def get_remaining_time_in_millis(self):
        return self._ms


@pytest.fixture
def pages(monkeypatch):
    captured = []
    monkeypatch.setattr(
        watchdog, "notify_error", lambda e, context=None: captured.append((str(e), context))
    )
    return captured


def test_page_carries_market_and_log_tail(pages):
    tail = watchdog._LogTail()
    root = logging.getLogger()
    root.addHandler(tail)
    try:
        logging.getLogger("output.poster").info(
            "  Attempt 3: tx_nonce=47, observed_at=1788133516, deadline=1788134482, gas=241801"
        )
    finally:
        root.removeHandler(tail)

    progress = {"current": "mainnet-aaveUsdcBorrow", "done": ["base-aaveUsdcBorrow"],
                "started": time.time() - 280}
    watchdog._page(progress, tail)

    assert len(pages) == 1
    msg, context = pages[0]
    assert "mainnet-aaveUsdcBorrow" in msg
    assert "base-aaveUsdcBorrow" in msg          # already-finished markets listed
    assert "tx_nonce=47" in msg                    # the actual in-flight operation
    assert context == "mainnet-aaveUsdcBorrow: Lambda timeout imminent"


def test_arm_fires_before_deadline(pages):
    # 1.5s of budget < GRACE_SEC → the timer arms at the 1s floor and fires.
    disarm = watchdog.arm(FakeContext(1500), {"current": "m", "done": [], "started": time.time()})
    try:
        deadline = time.time() + 5
        while not pages and time.time() < deadline:
            time.sleep(0.05)
    finally:
        disarm()
    assert len(pages) == 1


def test_disarm_cancels_timer_and_log_handler(pages):
    root = logging.getLogger()
    before = len(root.handlers)
    disarm = watchdog.arm(FakeContext(1500), {"current": "m", "done": [], "started": time.time()})
    assert len(root.handlers) == before + 1        # log tail attached while armed
    disarm()
    assert len(root.handlers) == before            # detached on disarm
    time.sleep(1.3)
    assert pages == []                             # cancelled timer never pages


def test_remaining_sec_tracks_armed_deadline(pages):
    assert watchdog.remaining_sec() is None
    disarm = watchdog.arm(FakeContext(50_000), {"current": None, "done": [], "started": time.time()})
    try:
        rem = watchdog.remaining_sec()
        assert rem is not None and 45 < rem <= 50
    finally:
        disarm()
    assert watchdog.remaining_sec() is None      # cleared so a warm reuse can't read stale


def test_non_lambda_context_is_noop(pages):
    root = logging.getLogger()
    before = len(root.handlers)
    for ctx in (None, object()):
        disarm = watchdog.arm(ctx, {"current": None, "done": [], "started": time.time()})
        disarm()
    assert len(root.handlers) == before
    assert pages == []
