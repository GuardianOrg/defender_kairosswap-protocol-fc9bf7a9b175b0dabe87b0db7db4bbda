"""Tests for `output.poster._clamp_rate_changes`.

The clamp must mirror *both* guards in the contract's `_validateRateVector`
(`BaseTimelockedOracle._validateRateVector`):

  - the per-post change cap (`RateChangeTooLarge`) — applies only while the
    stored rate is fresh; a stale or never-posted tenor skips it;
  - the absolute bounds (`RateExceedsBounds`) — apply unconditionally, fresh
    or not, so a posted rate must always lie in `[minRateBoundWad,
    maxRateBoundWad]`.
"""

import pytest

import output.poster as poster_mod
from output.poster import _clamp_rate_changes


@pytest.fixture(autouse=True)
def _force_off_mode(monkeypatch):
    # These tests drive the clamp MATH through a fake single-provider contract,
    # so pin RPC_QUORUM_MODE=off (the legacy single-provider read path). The
    # quorum path and its fail-open behavior are covered in test_poster_quorum.py.
    monkeypatch.setattr(poster_mod, "rpc_quorum_mode", lambda *a, **k: "off")


WAD = 10**18
MAX_CHANGE = WAD // 100   # 1%  (Aave-USDC oracle's maxRateChangeWad)
MAX_AGE = 24 * 60 * 60    # 24h
MIN_BOUND = 0             # Aave-USDC oracle's minRateBoundWad
MAX_BOUND = WAD // 10     # 10% (Aave-USDC oracle's maxRateBoundWad)
NOW = 1_780_000_000


class _Call:
    def __init__(self, value):
        self._value = value

    def call(self):
        return self._value


class _Funcs:
    """Stand-in for web3 contract.functions with the views the clamp reads."""

    def __init__(self, premiums, min_bound=MIN_BOUND, max_bound=MAX_BOUND):
        # premiums: {tenor_seconds: (upRate, loRate, updatedAt)}
        self._premiums = premiums
        self._min_bound = min_bound
        self._max_bound = max_bound

    def maxRateChangeWad(self):
        return _Call(MAX_CHANGE)

    def maxAgeSec(self):
        return _Call(MAX_AGE)

    def minRateBoundWad(self):
        return _Call(self._min_bound)

    def maxRateBoundWad(self):
        return _Call(self._max_bound)

    def riskPremiums(self, tenor):
        return _Call(self._premiums[tenor])


class _Contract:
    def __init__(self, premiums, min_bound=MIN_BOUND, max_bound=MAX_BOUND):
        self.functions = _Funcs(premiums, min_bound, max_bound)


class _Eth:
    def get_block(self, _which):
        return {"timestamp": NOW}


class _W3:
    eth = _Eth()


def _clamp(premiums, tenors, up, lo, min_bound=MIN_BOUND, max_bound=MAX_BOUND):
    up_out, lo_out, _degraded = _clamp_rate_changes(
        _W3(), _Contract(premiums, min_bound, max_bound), tenors, up, lo,
        network="base",
    )
    return up_out, lo_out


# ── Core behaviour ────────────────────────────────────────────────────


@pytest.fixture(autouse=True)
def _fresh_bound_pages():
    """The absolute-bound clamp pages once per process per (oracle, tenor, side);
    every test here starts with that memory empty."""
    poster_mod._bound_paged.clear()
    yield
    poster_mod._bound_paged.clear()


def test_jump_up_is_clamped_to_cap():
    """A target that jumps well past the cap clamps to prev + maxRateChangeWad."""
    tenor = 60 * 86400
    prev_up = 11281170851822120
    target_up = 22710972470590284
    up, lo = _clamp(
        {tenor: (prev_up, 0, NOW - 100)},  # fresh
        [tenor], [target_up], [0],
    )
    assert up[0] == prev_up + MAX_CHANGE
    assert up[0] < target_up  # converging, not landing the full jump


def test_jump_down_is_clamped_to_cap():
    tenor = 30 * 86400
    prev_lo = 5 * WAD // 100   # 5%
    target_lo = 1 * WAD // 100  # 1% — a 4% drop
    _, lo = _clamp({tenor: (0, prev_lo, NOW - 100)}, [tenor], [0], [target_lo])
    assert lo[0] == prev_lo - MAX_CHANGE


def test_small_move_within_cap_is_untouched():
    tenor = 7 * 86400
    prev = 2 * WAD // 100
    target = prev + MAX_CHANGE // 2  # half a cap step
    up, _ = _clamp({tenor: (prev, 0, NOW - 100)}, [tenor], [target], [0])
    assert up[0] == target


def test_exact_cap_edge_is_allowed():
    """delta == maxRateChangeWad passes the contract's strict `>` — don't over-clamp."""
    tenor = 7 * 86400
    prev = 2 * WAD // 100
    target = prev + MAX_CHANGE
    up, _ = _clamp({tenor: (prev, 0, NOW - 100)}, [tenor], [target], [0])
    assert up[0] == target


def test_stale_prev_is_not_clamped():
    """Stored rate older than maxAgeSec → contract skips the delta check, so the
    full target may land in one tx."""
    tenor = 60 * 86400
    prev = 1 * WAD // 100
    target = 9 * WAD // 100  # huge jump
    up, _ = _clamp({tenor: (prev, 0, NOW - MAX_AGE - 1)}, [tenor], [target], [0])
    assert up[0] == target


def test_never_posted_is_not_clamped():
    tenor = 60 * 86400
    target = 9 * WAD // 100
    up, _ = _clamp({tenor: (0, 0, 0)}, [tenor], [target], [0])
    assert up[0] == target


def test_up_and_lo_clamp_against_their_own_storage():
    """Each side clamps vs its own stored rate, matching the contract's two
    independent `_validateRateVector` calls."""
    tenor = 14 * 86400
    prev_up = 2 * WAD // 100
    prev_lo = 1 * WAD // 100
    up, lo = _clamp(
        {tenor: (prev_up, prev_lo, NOW - 100)},
        [tenor],
        [prev_up + 5 * MAX_CHANGE],   # up jumps up
        [prev_lo + 5 * MAX_CHANGE],   # lo jumps up by same absolute
    )
    assert up[0] == prev_up + MAX_CHANGE
    assert lo[0] == prev_lo + MAX_CHANGE


# ── Absolute-bounds guard (RateExceedsBounds) ─────────────────────────


def test_fresh_clamp_does_not_exceed_max_bound():
    """When prev sits within one cap-step of maxRateBoundWad and the model
    target exceeds the bound, the delta clamp alone would land above the bound
    and trip `RateExceedsBounds`. The combined clamp caps at the bound instead."""
    tenor = 60 * 86400
    prev = 95 * WAD // 1000   # 9.5%, fresh — within one 1% cap-step of the 10% ceiling
    target = 13 * WAD // 100  # 13% — past the ceiling
    up, _ = _clamp({tenor: (prev, 0, NOW - 100)}, [tenor], [target], [0])
    # delta clamp alone → prev + cap = 10.5% > 10% bound (would revert);
    # combined clamp → exactly the 10% bound.
    assert up[0] == MAX_BOUND
    assert up[0] <= MAX_BOUND


def test_stale_target_above_bound_clamped_to_bound():
    """Bounds apply even when the change cap is skipped (stale): a stale tenor
    whose target exceeds the bound is clamped to the bound, not posted raw."""
    tenor = 60 * 86400
    prev = 1 * WAD // 100
    target = 13 * WAD // 100  # 13% — past the 10% ceiling
    up, _ = _clamp({tenor: (prev, 0, NOW - MAX_AGE - 1)}, [tenor], [target], [0])
    assert up[0] == MAX_BOUND


def test_never_posted_target_above_bound_clamped_to_bound():
    tenor = 60 * 86400
    target = 13 * WAD // 100
    up, _ = _clamp({tenor: (0, 0, 0)}, [tenor], [target], [0])
    assert up[0] == MAX_BOUND


def test_target_below_min_bound_clamped_up():
    """A non-zero minRateBoundWad floors the post (mirrors the lower-bound side
    of `RateExceedsBounds`). Here the floor binds *above* the delta clamp:
    prev - cap = 1.5% but the floor is 2%, so the post lands at 2%."""
    tenor = 30 * 86400
    min_bound = 2 * WAD // 100   # 2% floor
    prev = 25 * WAD // 1000      # 2.5%, fresh → prev - cap = 1.5% < floor
    target = 1 * WAD // 100      # 1% — below both the floor and the delta clamp
    _, lo = _clamp(
        {tenor: (0, prev, NOW - 100)}, [tenor], [0], [target],
        min_bound=min_bound, max_bound=MAX_BOUND,
    )
    assert lo[0] == min_bound     # bound binds, not the 1.5% delta floor
    assert lo[0] >= min_bound


def test_within_bounds_and_cap_is_untouched():
    """A move that satisfies both guards is posted as-is."""
    tenor = 7 * 86400
    prev = 5 * WAD // 100
    target = prev + MAX_CHANGE // 2  # half a cap step, well inside [0,10%]
    up, _ = _clamp({tenor: (prev, 0, NOW - 100)}, [tenor], [target], [0])
    assert up[0] == target


def test_config_read_failure_returns_targets_unclamped():
    class _Boom:
        def maxRateChangeWad(self):
            raise RuntimeError("rpc down")

    class _BoomContract:
        functions = _Boom()

    tenor = 60 * 86400
    target = 9 * WAD // 100
    up, lo, degraded = _clamp_rate_changes(
        _W3(), _BoomContract(), [tenor], [target], [0], network="base",
    )
    assert up == [target]
    assert lo == [0]
    assert degraded is True  # posted without a verified rail → flagged for the bounce page


def test_clean_clamp_is_not_flagged_degraded():
    """Every tenor read cleanly → verified rail → not degraded."""
    tenor = 60 * 86400
    prev = 5 * WAD // 100
    _, _, degraded = _clamp_rate_changes(
        _W3(), _Contract({tenor: (prev, prev, NOW - 100)}), [tenor],
        [prev + MAX_CHANGE // 2], [prev + MAX_CHANGE // 2], network="base",
    )
    assert degraded is False


def test_missing_prev_leaves_that_tenor_unclamped_and_flags_degraded():
    """A per-tenor read failure clamps the tenors that did read and flags the
    tick degraded, so a resulting RateChangeTooLarge bounce still pages."""
    have, missing = 30 * 86400, 60 * 86400
    prev = 5 * WAD // 100
    over_cap = prev + 3 * MAX_CHANGE
    # `missing` is absent from the premiums map → riskPremiums(missing) KeyErrors
    # → left unclamped; `have` still clamps to the cap.
    up, lo, degraded = _clamp_rate_changes(
        _W3(), _Contract({have: (prev, prev, NOW - 100)}), [have, missing],
        [over_cap, over_cap], [0, 0], network="base",
    )
    assert up[0] == prev + MAX_CHANGE   # present tenor: clamped
    assert up[1] == over_cap            # missing tenor: unclamped
    assert degraded is True


# ── Clamp fires a Slack alert (live posts only reach this code path) ──


def test_clamp_sends_slack_alert(monkeypatch):
    """A clamped tenor pages a human: genuine regime jump or bad input,
    either way it should not stay a log line."""
    import output.poster as poster_mod

    calls = []
    monkeypatch.setattr(
        poster_mod, "notify_rate_clamped",
        lambda **kw: calls.append(kw),
    )
    tenor = 60 * 86400
    prev_up = 2 * WAD // 100
    target_up = prev_up + 5 * MAX_CHANGE  # well past the cap
    up, _ = _clamp({tenor: (prev_up, 0, NOW - 100)}, [tenor], [target_up], [0])
    assert up[0] == prev_up + MAX_CHANGE
    assert len(calls) == 1
    assert calls[0]["tenor_days"] == 60
    assert calls[0]["side"] == "up"
    assert calls[0]["target_wad"] == target_up
    assert calls[0]["clamped_wad"] == prev_up + MAX_CHANGE
    assert calls[0]["at_bound"] is False


def test_at_bound_clamp_flags_bound_hit(monkeypatch):
    import output.poster as poster_mod

    calls = []
    monkeypatch.setattr(
        poster_mod, "notify_rate_clamped",
        lambda **kw: calls.append(kw),
    )
    tenor = 60 * 86400
    target = 13 * WAD // 100  # 13% — past the 10% absolute ceiling
    _clamp({tenor: (0, 0, 0)}, [tenor], [target], [0])
    assert len(calls) == 1
    assert calls[0]["at_bound"] is True


def test_unclamped_post_stays_silent(monkeypatch):
    import output.poster as poster_mod

    calls = []
    monkeypatch.setattr(
        poster_mod, "notify_rate_clamped",
        lambda **kw: calls.append(kw),
    )
    tenor = 7 * 86400
    prev = 5 * WAD // 100
    _clamp({tenor: (prev, 0, NOW - 100)}, [tenor], [prev + MAX_CHANGE // 2], [0])
    assert calls == []


def test_slack_failure_never_blocks_the_clamp(monkeypatch):
    import output.poster as poster_mod

    def _boom(**kw):
        raise RuntimeError("slack down")

    monkeypatch.setattr(poster_mod, "notify_rate_clamped", _boom)
    tenor = 60 * 86400
    prev_up = 2 * WAD // 100
    up, _ = _clamp({tenor: (prev_up, 0, NOW - 100)}, [tenor], [prev_up + 5 * MAX_CHANGE], [0])
    assert up[0] == prev_up + MAX_CHANGE  # clamp still applied, no raise


def test_an_absolute_bound_clamp_pages_once_per_process(monkeypatch):
    """A side under the minimum is a standing state until the bound is lowered:
    the first post pages it, later posts (heartbeats) do not. A different side
    at the bound is its own page; the change-cap page is unaffected."""
    calls = []
    monkeypatch.setattr(poster_mod, "notify_rate_clamped", lambda **kw: calls.append(kw))
    tenor = 86400
    min_bound = 5 * WAD // 1000                                   # 50bp
    premiums = {tenor: (min_bound, min_bound, NOW - 100)}
    for _ in range(3):
        _clamp(premiums, [tenor], [2 * WAD // 1000], [min_bound], min_bound=min_bound)
    assert len(calls) == 1 and calls[0]["at_bound"] is True and calls[0]["side"] == "up"
    _clamp(premiums, [tenor], [min_bound], [2 * WAD // 1000], min_bound=min_bound)
    assert len(calls) == 2 and calls[1]["side"] == "lo"
    # the change cap still pages every time
    _clamp({tenor: (2 * WAD // 100, 2 * WAD // 100, NOW - 100)}, [tenor],
           [2 * WAD // 100 + 5 * MAX_CHANGE], [2 * WAD // 100], min_bound=min_bound)
    _clamp({tenor: (2 * WAD // 100, 2 * WAD // 100, NOW - 100)}, [tenor],
           [2 * WAD // 100 + 5 * MAX_CHANGE], [2 * WAD // 100], min_bound=min_bound)
    assert len(calls) == 4 and calls[-1]["at_bound"] is False
