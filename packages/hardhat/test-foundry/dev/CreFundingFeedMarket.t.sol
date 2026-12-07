// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import "../base/BaseTest.sol";
import "../../contracts/lib/Errors.sol";
import { CreFundingFeed } from "../../contracts/dev/oracles/cre/CreFundingFeed.sol";
import { ChainlinkAdapter } from "../../contracts/oracles/adapters/ChainlinkAdapter.sol";
import { UpgradableRateOracle } from "../../contracts/oracles/wrappers/UpgradableRateOracle.sol";

/// @title CreFundingFeed — SpotRate market integration
/// @notice Drives real SpotRate markets whose reference oracle is
///         CreFundingFeed → ChainlinkAdapter → UpgradableRateOracle(requireNonNegative = false).
///         RateIndexLib.update applies the rate read at update time to the whole interval since the
///         previous update. With the feed's checkpoint wired, each report closes the open interval at
///         the stored rate, so every hour accrues at its rate from its report's arrival to the next
///         (a fixed lag) regardless of when anyone else updates. A stack without the checkpoint is the
///         control that shows the tests can see the timing effect at all.
contract CreFundingFeedMarketTest is BaseTest {
    struct Stack {
        CreFundingFeed feed;
        UpgradableRateOracle refOracle;
        bytes32 fixedId;
        bytes32 floatingId;
    }

    Stack internal s;

    address internal constant FORWARDER = address(0xF0);
    uint256 internal constant MAX_ABS_HOURLY = 0.04e18; // Hyperliquid's 4%/hour cap
    uint256 internal constant MAX_AGE = 3 hours;
    uint256 internal constant REPORT_LAG = 2 minutes; // a report lands this long after its hour
    uint256 internal constant SETUP_TIME = 1_790_352_000; // 2026-09-25T16:00:00Z, on the hour
    int256 internal constant R0 = 12.5e12; // hour-0 hourly rate delivered at setup
    /// @dev The workflow's `gasLimit`, less room for the forwarder's own work around the receiver call.
    uint256 internal constant REPORT_GAS_BUDGET = 3_700_000;

    function setUp() public override {
        vm.warp(SETUP_TIME + REPORT_LAG);
        super.setUp();
        s = _buildStack(true);
    }

    // ── Helpers ────────────────────────────────────────────────────────

    function _buildStack(bool checkpoint) internal returns (Stack memory st) {
        st.feed = new CreFundingFeed(FORWARDER, bytes32(0), MAX_ABS_HOURLY, 0, "HL BTC funding", address(this));
        _deliver(st.feed, 0, R0); // the wrapper probes a healthy reading at construction

        int256 floor = -int256(MAX_ABS_HOURLY * 8760);
        ChainlinkAdapter adapter = new ChainlinkAdapter(address(st.feed), MAX_AGE, address(0), 0, floor);
        st.refOracle = new UpgradableRateOracle(false, address(adapter), address(this));

        (st.fixedId, st.floatingId) = swapCore.createMarket(
            address(st.refOracle),
            address(floatingBaseSwapRateOracle),
            address(floatingBaseSwapRateOracle),
            address(token),
            DEFAULT_LIQ_THRESHOLD,
            DEFAULT_SWAP_TERM,
            DEFAULT_UTIL_SLOPE,
            DEFAULT_KINK_UTIL,
            DEFAULT_MAX_KINK_FEE,
            true,
            DEFAULT_EARLY_EXIT_FEE,
            DEFAULT_LIQ_INCENTIVE,
            DEFAULT_NUM_BUCKETS,
            DEFAULT_BUCKET_INTERVAL,
            address(riskPremiumOracle),
            address(riskPremiumOracle),
            false,
            1,
            Types.RateConvention.SpotRate,
            0, // buyRateLimitWad
            false, // capEarlyExitGain
            address(0),
            0,
            type(uint256).max
        );
        if (checkpoint) st.feed.setCheckpointTarget(address(swapCore), st.fixedId);
    }

    /// @dev Hourly WAD rate → annualized WAD, as SwapCore reads it.
    function _annual(int256 hourlyWad) internal pure returns (int256) {
        return hourlyWad * 8760;
    }

    function _settledAt(uint256 h) internal pure returns (uint256) {
        return SETUP_TIME + h * 1 hours;
    }

    function _report(uint256 firstH, int256[] memory rates) internal pure returns (bytes memory) {
        uint256[] memory settledAts = new uint256[](rates.length);
        for (uint256 i; i < rates.length; ++i) settledAts[i] = _settledAt(firstH + i);
        return abi.encode(_settledAt(firstH) / 1 hours, rates, settledAts);
    }

    /// @dev Delivers `rates` for hours firstH.. at the last hour's arrival time.
    function _deliverHours(CreFundingFeed feed, uint256 firstH, int256[] memory rates) internal {
        vm.warp(_settledAt(firstH + rates.length - 1) + REPORT_LAG);
        vm.prank(FORWARDER);
        feed.onReport("", _report(firstH, rates));
    }

    function _deliver(CreFundingFeed feed, uint256 h, int256 hourlyWad) internal {
        int256[] memory rates = new int256[](1);
        rates[0] = hourlyWad;
        _deliverHours(feed, h, rates);
    }

    function _crt(Stack memory st) internal view returns (int256 crt) {
        (, , , crt) = swapCore.getOracleIndexData(address(st.refOracle));
    }

    /// @dev Hour 1 is delivered at 30e12, then any number of third-party updates land before hour 2
    ///      arrives at 200e12; returns the accrual over [hour-1 arrival, hour-2 arrival].
    function _accrualAcrossReport(Stack memory st, uint256[] memory updateOffsets) internal returns (int256) {
        _deliver(st.feed, 1, 30e12);
        swapCore.updateMarketRateIndex(st.fixedId);
        int256 start = _crt(st);
        for (uint256 i = 0; i < updateOffsets.length; i++) {
            vm.warp(_settledAt(1) + REPORT_LAG + updateOffsets[i]);
            swapCore.updateMarketRateIndex(st.fixedId);
        }
        _deliver(st.feed, 2, 200e12);
        swapCore.updateMarketRateIndex(st.fixedId);
        return _crt(st) - start;
    }

    /// @dev Hour 1 lands at 20e12, the feed goes stale (updates revert E606), and the next report is a
    ///      catch-up of hours 2..5 ending at 10e12; returns the accrual over [hour-1 arrival, report].
    function _accrualAcrossOutage(Stack memory st, bool updateBeforeStale) internal returns (int256) {
        _deliver(st.feed, 1, 20e12);
        int256 start = _crt(st);
        if (updateBeforeStale) {
            vm.warp(_settledAt(1) + MAX_AGE);
            swapCore.updateMarketRateIndex(st.fixedId);
        }
        vm.warp(_settledAt(1) + MAX_AGE + 1);
        vm.expectRevert(Errors.E606.selector);
        swapCore.updateMarketRateIndex(st.fixedId);

        int256[] memory missed = new int256[](4);
        (missed[0], missed[1], missed[2], missed[3]) = (int256(50e12), -5e12, 0, 10e12);
        _deliverHours(st.feed, 2, missed);
        swapCore.updateMarketRateIndex(st.fixedId);
        assertEq(st.feed.latestHour(), _settledAt(5) / 1 hours, "feed recovered");
        (, , , uint256 updatedAt, ) = st.feed.latestRoundData();
        assertEq(updatedAt, _settledAt(5), "freshness is the settlement time outside the checkpoint");
        return _crt(st) - start;
    }

    // ── Accrual ────────────────────────────────────────────────────────

    /// @notice Reports alone drive exact accrual: each hour's rate from its arrival to the next
    ///         arrival, including negative and zero hours, with no keeper.
    function test_reportsAccrueEachHourAtItsRateWithFixedLag() public {
        int256[6] memory hourly = [int256(30e12), -10e12, 0, 200e12, 12.5e12, -45e12];
        int256 crt0 = _crt(s);
        (uint256 index0, , , ) = swapCore.getOracleIndexData(address(s.refOracle));

        int256 expected = _annual(R0) * int256(1 hours); // hour 0 runs until hour 1 arrives
        for (uint256 i = 0; i < hourly.length; i++) {
            _deliver(s.feed, i + 1, hourly[i]);
            if (i + 1 < hourly.length) expected += _annual(hourly[i]) * int256(1 hours);
        }

        assertEq(_crt(s) - crt0, expected, "accrual == sum of each hour's rate x 1h, lagged one report");
        (uint256 index1, , , ) = swapCore.getOracleIndexData(address(s.refOracle));
        assertGt(index1, index0, "positive control: net-positive funding moved the index");
    }

    /// @notice With the checkpoint, extra permissionless updates between reports cannot move accrual.
    ///         Without it (control), one update a minute before the report shifts the hour.
    function test_updateTimingCannotShiftAccrual() public {
        uint256[] memory none = new uint256[](0);
        uint256[] memory many = new uint256[](3);
        many[0] = 1 seconds;
        many[1] = 30 minutes;
        many[2] = 1 hours - 1 minutes; // one minute before hour 2 lands

        uint256 snap = vm.snapshotState();
        int256 quiet = _accrualAcrossReport(s, none);
        vm.revertToState(snap);
        int256 busy = _accrualAcrossReport(s, many);
        assertEq(busy, quiet, "checkpointed accrual is independent of update timing");
        assertEq(quiet, _annual(30e12) * int256(1 hours), "hour 1's rate runs until hour 2 arrives");

        vm.revertToState(snap);
        Stack memory control = _buildStack(false);
        snap = vm.snapshotState();
        int256 controlQuiet = _accrualAcrossReport(control, none);
        vm.revertToState(snap);
        int256 controlBusy = _accrualAcrossReport(control, many);
        assertTrue(controlBusy != controlQuiet, "positive control: without the checkpoint, timing moves accrual");
    }

    /// @notice A catch-up report adds the missed hours to the running total, but SwapCore has already
    ///         accrued that time at the rate it was shown: the gap runs at hour 1's rate, and the
    ///         report's last hour is the next rate SwapCore reads. No old hour is shown as current.
    function test_catchUpReportAccruesTheShownRateThenTheNewest() public {
        _deliver(s.feed, 1, 30e12);
        int256 start = _crt(s);

        int256[] memory missed = new int256[](3);
        (missed[0], missed[1], missed[2]) = (int256(50e12), -10e12, 200e12);
        _deliverHours(s.feed, 2, missed); // hours 2 and 3 were never reported on time
        int256 gap = _crt(s) - start;
        assertEq(gap, _annual(30e12) * int256(3 hours), "the gap accrued at the rate SwapCore was shown");

        (, int256 shown, , , ) = s.feed.latestRoundData();
        assertEq(shown, _annual(200e12), "SwapCore next reads the report's last hour");
        _deliver(s.feed, 5, 0);
        assertEq(_crt(s) - start - gap, _annual(200e12) * int256(1 hours));

        (int256 total, bool ok) = s.feed.cumulativeFundingAt(_settledAt(4) / 1 hours);
        assertTrue(ok);
        assertEq(total, R0 + 30e12 + 50e12 - 10e12 + 200e12, "the running total has every hour");
    }

    // ── Gas ────────────────────────────────────────────────────────────

    /// @notice A submission that cannot fund the real checkpoint reverts and leaves the index and
    ///         feed untouched; a funded one checkpoints. Logs the checkpoint's real cost against
    ///         its budget.
    function test_starvedSubmissionCannotSkipRealCheckpoint() public {
        uint256 settledAt = _settledAt(1);
        vm.warp(settledAt + REPORT_LAG);
        int256[] memory rates = new int256[](1);
        rates[0] = 200e12;
        bytes memory call_ = abi.encodeCall(s.feed.onReport, ("", _report(1, rates)));
        int256 crtBefore = _crt(s);
        uint256 minGas = s.feed.MIN_CHECKPOINT_GAS(); // read before prank: the getter would consume it

        vm.prank(FORWARDER);
        (bool ok, bytes memory ret) = address(s.feed).call{ gas: minGas - 1 }(call_);
        assertFalse(ok);
        assertEq(bytes4(ret), CreFundingFeed.InsufficientCheckpointGas.selector);
        assertEq(_crt(s), crtBefore, "index untouched");
        assertEq(s.feed.latestHour(), SETUP_TIME / 1 hours, "report not published");

        uint256 snap = vm.snapshotState();
        uint256 g = gasleft();
        swapCore.updateMarketRateIndex(s.fixedId);
        emit log_named_uint("checkpoint gas used", g - gasleft());
        emit log_named_uint("checkpoint gas budget", s.feed.CHECKPOINT_CALL_GAS());
        vm.revertToState(snap);

        vm.prank(FORWARDER);
        (ok, ) = address(s.feed).call{ gas: minGas + 100_000 }(call_);
        assertTrue(ok);
        assertEq(_crt(s) - crtBefore, _annual(R0) * int256(1 hours), "funded submission checkpointed hour 0");
    }

    /// @notice The largest report (a full day caught up, with the real checkpoint) fits the gas the
    ///         workflow sends. Run with --isolate for cold-storage costs.
    function test_fullDayCatchUpFitsTheWorkflowGasLimit() public {
        _deliver(s.feed, 1, 30e12);
        int256[] memory rates = new int256[](s.feed.MAX_HOURS_PER_REPORT());
        for (uint256 i; i < rates.length; ++i) rates[i] = int256(i) * 1e12 - 10e12;
        uint256 lastH = 1 + rates.length;
        vm.warp(_settledAt(lastH) + REPORT_LAG);
        bytes memory call_ = abi.encodeCall(s.feed.onReport, ("", _report(2, rates)));

        vm.prank(FORWARDER);
        uint256 g = gasleft();
        (bool ok, ) = address(s.feed).call{ gas: REPORT_GAS_BUDGET }(call_);
        emit log_named_uint("24-hour report gas used", g - gasleft());
        assertTrue(ok, "fits the budget");
        assertEq(s.feed.latestHour(), _settledAt(lastH) / 1 hours);
    }

    // ── Lifecycle ──────────────────────────────────────────────────────

    /// @notice A 1-day BUY_FLOATING swap accrues 24 report-checkpointed hours and settles on them,
    ///         with no keeper updates.
    function test_floatingSwapSettlesOnReportCheckpoints() public {
        _supplyCollateral(lp1, s.floatingId, 1_000_000e6);
        bytes32 swapId = _buySwap(buyer1, s.floatingId, 100_000e6);
        int256 crtEntry = _crt(s);

        int256 expected;
        int256 previous = _annual(R0);
        for (uint256 h = 1; h <= 24; h++) {
            int256 rate = h % 5 == 0 ? int256(-8e12) : int256(15e12);
            _deliver(s.feed, h, rate);
            expected += previous * int256(1 hours);
            previous = _annual(rate);
        }
        assertEq(_crt(s) - crtEntry, expected, "swap-life accrual == lagged sum of hourly rates x 1h");

        _settleSwap(swapId);
        (, , , bool settled) = _getSwapState(swapId);
        assertTrue(settled, "swap settles on the CRE-fed index");
    }

    // ── Liveness ───────────────────────────────────────────────────────

    /// @notice Missed reports accrue at the last rate until maxAge, then updates revert E606. The
    ///         recovering catch-up report closes the gap at the last rate, so an update made while that
    ///         rate was still valid cannot move the gap's accrual.
    function test_outageRecoveryAccrualIndependentOfUpdateTiming() public {
        uint256 snap = vm.snapshotState();
        int256 quiet = _accrualAcrossOutage(s, false);
        vm.revertToState(snap);
        int256 busy = _accrualAcrossOutage(s, true);
        assertEq(busy, quiet, "outage accrual is independent of update timing");
        assertEq(quiet, _annual(20e12) * int256(4 hours), "hour 1's rate runs until the catch-up arrives");
    }
}
