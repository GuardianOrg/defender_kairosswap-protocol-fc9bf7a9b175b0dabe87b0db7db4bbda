"""Unit tests for the posting-policy decision function.

Pure logic, no web3. Validates the gate the handler relies on: bootstrap,
drift trigger, heartbeat, and the fail-open contract on read failure.
"""

from output.posting_policy import decide_post

THRESH = 5.0           # bps
HEARTBEAT = 6 * 3600   # seconds
TOL = 1e-3             # bps — sub-thousandth-bp float noise is immaterial


# ── Bootstrap ────────────────────────────────────────────────────────

def test_empty_stored_posts():
    d = decide_post({30: (0.01, 0.005)}, {}, 1000,
                    threshold_bps=THRESH, heartbeat_sec=HEARTBEAT)
    assert d.should_post
    assert "bootstrap" in d.reason


def test_updated_at_zero_posts():
    d = decide_post({30: (0.01, 0.005)}, {30: (0.01, 0.005, 0)}, 1000,
                    threshold_bps=THRESH, heartbeat_sec=HEARTBEAT)
    assert d.should_post
    assert "bootstrap" in d.reason


def test_one_missing_tenor_posts():
    # 30d has a fresh prior, 60d does not → bootstrap on the missing one.
    targets = {30: (0.01, 0.005), 60: (0.02, 0.01)}
    stored = {30: (0.01, 0.005, 900)}
    d = decide_post(targets, stored, 1000,
                    threshold_bps=THRESH, heartbeat_sec=HEARTBEAT)
    assert d.should_post
    assert "60d" in d.reason


# ── Drift ────────────────────────────────────────────────────────────

def test_drift_above_threshold_posts():
    # up moved +6bp on 30d; age 0 so heartbeat is not the trigger
    targets = {30: (0.0106, 0.005)}
    stored = {30: (0.0100, 0.005, 1000)}
    d = decide_post(targets, stored, 1000,
                    threshold_bps=THRESH, heartbeat_sec=HEARTBEAT)
    assert d.should_post
    assert "drift" in d.reason and "30d up" in d.reason
    assert abs(d.max_delta_bps - 6.0) < TOL
    assert d.trigger == "drift · 30d offer +6.0bp"


def test_drift_at_threshold_posts():
    # a move at/just above the threshold triggers (">=" is inclusive). Exact
    # float ties are immaterial — such a move just posts on the next tick.
    targets = {30: (0.01, 0.00551)}
    stored = {30: (0.01, 0.00500, 1000)}
    d = decide_post(targets, stored, 1000,
                    threshold_bps=THRESH, heartbeat_sec=HEARTBEAT)
    assert d.should_post
    assert d.max_delta_bps >= THRESH


def test_drift_below_threshold_skips():
    # 2bp move, heartbeat not due → skip
    targets = {30: (0.0102, 0.005)}
    stored = {30: (0.0100, 0.005, 1000)}
    d = decide_post(targets, stored, 1000 + 3600,  # 1h age < 6h
                    threshold_bps=THRESH, heartbeat_sec=HEARTBEAT)
    assert not d.should_post
    assert "no-op" in d.reason
    assert abs(d.max_delta_bps - 2.0) < TOL


def test_max_delta_picks_largest_side_and_tenor():
    # 30d up +1bp, 60d lo +9bp → driver is 60d lo
    targets = {30: (0.0101, 0.005), 60: (0.02, 0.0109)}
    stored = {30: (0.0100, 0.005, 1000), 60: (0.02, 0.0100, 1000)}
    d = decide_post(targets, stored, 1000,
                    threshold_bps=THRESH, heartbeat_sec=HEARTBEAT)
    assert d.should_post
    assert "60d lo" in d.reason
    assert abs(d.max_delta_bps - 9.0) < TOL


# ── Asymmetric down-threshold ────────────────────────────────────────

DOWN_THRESH = 15.0  # bps — premium DECREASES need a bigger move than increases


def test_down_move_below_down_threshold_holds():
    # premium fell 8bp: clears the up bar (5) but not the down bar (15) → hold
    # the conservative level (the whale-wobble case).
    targets = {30: (0.0092, 0.005)}            # up 0.0100 → 0.0092 = −8bp
    stored = {30: (0.0100, 0.005, 1000)}
    d = decide_post(targets, stored, 1000 + 3600,  # 1h age < 6h heartbeat
                    threshold_bps=THRESH, heartbeat_sec=HEARTBEAT,
                    decrease_threshold_bps=DOWN_THRESH)
    assert not d.should_post
    assert "no-op" in d.reason
    assert abs(d.max_delta_bps - 8.0) < TOL


def test_down_move_above_down_threshold_posts():
    # premium fell 16bp → clears the down bar → post
    targets = {30: (0.0084, 0.005)}            # −16bp
    stored = {30: (0.0100, 0.005, 1000)}
    d = decide_post(targets, stored, 1000,
                    threshold_bps=THRESH, heartbeat_sec=HEARTBEAT,
                    decrease_threshold_bps=DOWN_THRESH)
    assert d.should_post
    assert "drift" in d.reason and "↓" in d.reason


def test_small_up_move_still_posts_under_asymmetry():
    # +6bp increase clears the up bar even though the down bar is 15 → post
    targets = {30: (0.0106, 0.005)}            # +6bp
    stored = {30: (0.0100, 0.005, 1000)}
    d = decide_post(targets, stored, 1000,
                    threshold_bps=THRESH, heartbeat_sec=HEARTBEAT,
                    decrease_threshold_bps=DOWN_THRESH)
    assert d.should_post
    assert "drift" in d.reason and "↑" in d.reason


def test_held_down_move_still_posts_on_heartbeat():
    # an 8bp dip held by the down bar still posts once the heartbeat is due
    targets = {30: (0.0092, 0.005)}
    stored = {30: (0.0100, 0.005, 1000)}
    d = decide_post(targets, stored, 1000 + HEARTBEAT,
                    threshold_bps=THRESH, heartbeat_sec=HEARTBEAT,
                    decrease_threshold_bps=DOWN_THRESH)
    assert d.should_post
    assert "heartbeat" in d.reason


def test_default_down_threshold_is_symmetric():
    # down_threshold_bps omitted → an 8bp dip posts (== up threshold)
    targets = {30: (0.0092, 0.005)}            # −8bp
    stored = {30: (0.0100, 0.005, 1000)}
    d = decide_post(targets, stored, 1000,
                    threshold_bps=THRESH, heartbeat_sec=HEARTBEAT)
    assert d.should_post


# ── Heartbeat ────────────────────────────────────────────────────────

def test_heartbeat_due_posts_with_no_drift():
    targets = {30: (0.01, 0.005)}
    stored = {30: (0.01, 0.005, 1000)}
    d = decide_post(targets, stored, 1000 + HEARTBEAT,  # exactly 6h
                    threshold_bps=THRESH, heartbeat_sec=HEARTBEAT)
    assert d.should_post
    assert "heartbeat" in d.reason
    assert d.trigger.startswith("heartbeat ·")


def test_heartbeat_not_due_no_drift_skips():
    targets = {30: (0.01, 0.005)}
    stored = {30: (0.01, 0.005, 1000)}
    d = decide_post(targets, stored, 1000 + HEARTBEAT - 1,
                    threshold_bps=THRESH, heartbeat_sec=HEARTBEAT)
    assert not d.should_post


def test_drift_reported_before_heartbeat():
    # both conditions hold; drift is evaluated first and named in the reason
    targets = {30: (0.0106, 0.005)}
    stored = {30: (0.0100, 0.005, 1000)}
    d = decide_post(targets, stored, 1000 + HEARTBEAT + 100,
                    threshold_bps=THRESH, heartbeat_sec=HEARTBEAT)
    assert d.should_post
    assert "drift" in d.reason


def test_age_uses_oldest_post():
    # 30d posted long ago, 60d posted recently; the oldest drives staleness.
    # Uses min(updated_at) — with max() this would wrongly skip.
    targets = {30: (0.01, 0.005), 60: (0.02, 0.01)}
    stored = {30: (0.01, 0.005, 1000),
              60: (0.02, 0.01, 1000 + HEARTBEAT)}
    d = decide_post(targets, stored, 1000 + HEARTBEAT + 10,
                    threshold_bps=THRESH, heartbeat_sec=HEARTBEAT)
    assert d.should_post
    assert "heartbeat" in d.reason


# ── Fail-open ────────────────────────────────────────────────────────

def test_read_failure_fails_open():
    # On a read failure the handler passes empty `stored` → must post.
    d = decide_post({30: (0.01, 0.005), 90: (0.03, 0.02)}, {}, 5000,
                    threshold_bps=THRESH, heartbeat_sec=HEARTBEAT)
    assert d.should_post


def test_a_no_op_says_which_tenor_came_closest():
    """`driver` was computed and dropped: the log gave the size of the biggest move
    but not where it was, which is the first thing you want when deciding whether a
    quiet market is quiet or stuck."""
    targets = {30: (0.0100, 0.0050), 90: (0.0102, 0.0050)}
    stored = {30: (0.0100, 0.0050, 1000), 90: (0.0100, 0.0050, 1000)}
    d = decide_post(targets, stored, 1000,
                    threshold_bps=THRESH, heartbeat_sec=HEARTBEAT)
    assert not d.should_post
    assert "90d up" in d.reason, d.reason
