"""Budget-aware retry sizing: each post attempt's receipt wait fits the
remaining Lambda budget, and the loop aborts cleanly (handled, paged) when no
useful attempt fits — instead of the runtime hard-killing the process mid-wait
(the 2026-08-30 prod incident)."""

from monitoring import watchdog
from output import poster


def test_no_watchdog_means_full_receipt_timeout():
    # run_local / tests: no deadline → today's behavior, uncapped attempts.
    assert poster._receipt_budget(None) == poster.RECEIPT_TIMEOUT_SEC


def test_ample_budget_caps_at_receipt_timeout():
    assert poster._receipt_budget(500.0) == poster.RECEIPT_TIMEOUT_SEC


def test_tight_budget_shrinks_the_wait():
    assert poster._receipt_budget(100.0) == 100 - poster.BUDGET_MARGIN_SEC


def test_smallest_useful_budget_is_min_wait():
    floor = poster.BUDGET_MARGIN_SEC + poster.MIN_RECEIPT_WAIT_SEC
    assert poster._receipt_budget(float(floor)) == poster.MIN_RECEIPT_WAIT_SEC


def test_exhausted_budget_aborts():
    floor = poster.BUDGET_MARGIN_SEC + poster.MIN_RECEIPT_WAIT_SEC
    assert poster._receipt_budget(floor - 0.1) is None
    assert poster._receipt_budget(0.0) is None
    assert poster._receipt_budget(-5.0) is None


def test_clean_abort_lands_before_watchdog_page():
    # The margin must exceed the watchdog grace so a budget abort resolves the
    # run through the normal error paths BEFORE the imminent-timeout page fires.
    assert poster.BUDGET_MARGIN_SEC > watchdog.GRACE_SEC
