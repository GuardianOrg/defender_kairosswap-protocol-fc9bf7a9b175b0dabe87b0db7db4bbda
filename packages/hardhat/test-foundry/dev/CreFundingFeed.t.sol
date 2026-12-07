// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import "forge-std/Test.sol";
import { IERC165 } from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import { CreFundingFeed } from "../../contracts/dev/oracles/cre/CreFundingFeed.sol";
import { CreReceiverAuth } from "../../contracts/dev/oracles/cre/CreReceiverAuth.sol";
import { IReceiver } from "../../contracts/dev/oracles/cre/IReceiver.sol";
import { ChainlinkAdapter } from "../../contracts/oracles/adapters/ChainlinkAdapter.sol";
import { UpgradableRateOracle } from "../../contracts/oracles/wrappers/UpgradableRateOracle.sol";

/// @dev FundingRateOrderBook's IFundingIndexSource, as declared on feat/rate-order-book.
interface IFundingIndexSourceReads {
    function cumulativeFundingAt(uint256 hour) external view returns (int256 cumulative, bool available);
    function latestFundingHour() external view returns (uint256);
}

/// @notice Checkpoint stand-in that records what the feed shows while the checkpoint runs.
contract RecordingCore {
    CreFundingFeed internal immutable feed;
    uint256 public calls;
    bytes32 public lastMarketId;
    int256 public answerAtCheckpoint;
    uint256 public updatedAtAtCheckpoint;
    uint256 public latestHourAtCheckpoint;

    constructor(CreFundingFeed feed_) {
        feed = feed_;
    }

    function updateMarketRateIndex(bytes32 marketId) external returns (uint256) {
        calls++;
        lastMarketId = marketId;
        (, answerAtCheckpoint, , updatedAtAtCheckpoint, ) = feed.latestRoundData();
        latestHourAtCheckpoint = feed.latestFundingHour();
        return 0;
    }
}

contract RevertingCore {
    function updateMarketRateIndex(bytes32) external pure returns (uint256) {
        revert("E606");
    }
}

/// @notice Burns every unit of gas it is given.
contract GasBurningCore {
    function updateMarketRateIndex(bytes32) external view returns (uint256) {
        while (gasleft() > 0) {}
        return 0;
    }
}

contract CreFundingFeedTest is Test {
    CreFundingFeed internal feed;

    address internal constant FORWARDER = address(0xF0);
    address internal constant OWNER = address(0xA11CE);
    bytes32 internal constant WORKFLOW_ID = keccak256("hl-funding");
    bytes32 internal constant NEXT_ID = keccak256("hl-funding-v2");
    uint256 internal constant DELAY = 2 days;
    uint256 internal constant MAX_ABS = 0.04e18; // Hyperliquid's 4%/hour cap
    uint256 internal constant SETUP_TIME = 1_790_352_000; // 2026-09-25T16:00:00Z, on the hour
    uint256 internal constant HOUR = SETUP_TIME / 1 hours;
    int256 internal constant BASELINE = 12.5e12; // 0.00125% an hour
    int256 internal constant BASELINE_ANNUAL = 0.1095e18;
    bytes32 internal constant MARKET = keccak256("market");

    function setUp() public {
        vm.warp(SETUP_TIME + 5 minutes);
        feed = new CreFundingFeed(FORWARDER, WORKFLOW_ID, MAX_ABS, DELAY, "HL BTC funding (annualized)", OWNER);
    }

    // ============ Helpers ============

    function _metadata(bytes32 workflowId) internal pure returns (bytes memory) {
        return abi.encodePacked(workflowId, bytes10("hl-fundin"), address(0xB0B), bytes2(0x0001));
    }

    function _one(uint256 hour, int256 rate, uint256 settledAt) internal pure returns (bytes memory) {
        int256[] memory rates = new int256[](1);
        uint256[] memory settledAts = new uint256[](1);
        (rates[0], settledAts[0]) = (rate, settledAt);
        return abi.encode(hour, rates, settledAts);
    }

    /// @dev `n` hours from `first`, each settled 40 seconds after its hour at `rate`.
    function _run(uint256 first, uint256 n, int256 rate) internal pure returns (bytes memory) {
        int256[] memory rates = new int256[](n);
        uint256[] memory settledAts = new uint256[](n);
        for (uint256 i; i < n; ++i) (rates[i], settledAts[i]) = (rate, (first + i) * 1 hours + 40);
        return abi.encode(first, rates, settledAts);
    }

    function _deliver(bytes memory report) internal {
        vm.prank(FORWARDER);
        feed.onReport(_metadata(WORKFLOW_ID), report);
    }

    function _deliverAs(bytes32 workflowId, bytes memory report) internal {
        vm.prank(FORWARDER);
        feed.onReport(_metadata(workflowId), report);
    }

    function _expectRevertOnDeliver(bytes memory report, bytes memory revertData) internal {
        vm.prank(FORWARDER);
        vm.expectRevert(revertData);
        feed.onReport(_metadata(WORKFLOW_ID), report);
    }

    function _cumulative(uint256 hour) internal view returns (int256 c) {
        bool ok;
        (c, ok) = feed.cumulativeFundingAt(hour);
        assertTrue(ok, "hour available");
    }

    // ============ Reports and reads ============

    function test_firstReportServesBothReadPaths() public {
        vm.expectEmit(true, false, false, true, address(feed));
        emit CreFundingFeed.HourReported(HOUR, BASELINE, BASELINE, SETUP_TIME);
        _deliver(_one(HOUR, BASELINE, SETUP_TIME));

        (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredIn) = feed
            .latestRoundData();
        assertEq(roundId, HOUR);
        assertEq(answer, BASELINE_ANNUAL, "annualized for SwapCore");
        assertEq(startedAt, SETUP_TIME);
        assertEq(updatedAt, SETUP_TIME, "freshness is the settlement time");
        assertEq(answeredIn, HOUR);

        assertEq(feed.firstHour(), HOUR);
        assertEq(feed.latestFundingHour(), HOUR);
        assertEq(_cumulative(HOUR), BASELINE, "running total for the order book");
        assertEq(feed.decimals(), 18);
        assertEq(feed.description(), "HL BTC funding (annualized)");
    }

    function test_runningTotalAndRatesAcrossHours() public {
        _deliver(_one(HOUR, BASELINE, SETUP_TIME));
        vm.warp(SETUP_TIME + 1 hours + 5 minutes);
        _deliver(_one(HOUR + 1, -2e12, SETUP_TIME + 1 hours));

        assertEq(_cumulative(HOUR + 1), BASELINE - 2e12);
        (, int256 latest, , , ) = feed.latestRoundData();
        assertEq(latest, -2e12 * 8760, "latest hour's own rate, not the total");
        (, int256 earlier, , , ) = feed.getRoundData(uint80(HOUR));
        assertEq(earlier, BASELINE_ANNUAL);
    }

    function test_catchUpReportFillsMissedHours() public {
        _deliver(_one(HOUR, BASELINE, SETUP_TIME));
        vm.warp(SETUP_TIME + 4 hours + 5 minutes); // three runs missed
        _deliver(_run(HOUR + 1, 4, 3e12));

        assertEq(feed.latestFundingHour(), HOUR + 4);
        for (uint256 i = 1; i <= 4; ++i) {
            assertEq(_cumulative(HOUR + i), BASELINE + int256(i) * 3e12);
        }
        (, int256 answer, , , ) = feed.latestRoundData();
        assertEq(answer, 3e12 * 8760);
    }

    function test_runningTotalMatchesSumAcrossAnySplit(int256[24] memory seed, uint8 cutA, uint8 cutB) public {
        int256[] memory rates = new int256[](24);
        for (uint256 i; i < 24; ++i) rates[i] = bound(seed[i], -int256(MAX_ABS), int256(MAX_ABS));
        uint256 a = bound(cutA, 1, 22);
        uint256 b = bound(cutB, a + 1, 23);
        vm.warp((HOUR + 24) * 1 hours);

        uint256[3] memory starts = [uint256(0), a, b];
        uint256[3] memory ends = [a, b, 24];
        for (uint256 r; r < 3; ++r) {
            uint256 n = ends[r] - starts[r];
            int256[] memory part = new int256[](n);
            uint256[] memory settledAts = new uint256[](n);
            for (uint256 i; i < n; ++i) {
                part[i] = rates[starts[r] + i];
                settledAts[i] = (HOUR + starts[r] + i) * 1 hours + 40;
            }
            _deliver(abi.encode(HOUR + starts[r], part, settledAts));
        }

        int256 sum;
        for (uint256 i; i < 24; ++i) {
            sum += rates[i];
            assertEq(_cumulative(HOUR + i), sum, "total through each hour");
            (, int256 annual, , , ) = feed.getRoundData(uint80(HOUR + i));
            assertEq(annual, rates[i] * 8760, "each hour's own rate");
        }
    }

    function test_nothingReadableBeforeTheFirstReportOrOutsideRange() public {
        (uint80 roundId, int256 answer, , uint256 updatedAt, ) = feed.latestRoundData();
        assertEq(roundId, 0);
        assertEq(answer, 0);
        assertEq(updatedAt, 0);
        (, bool ok) = feed.cumulativeFundingAt(HOUR);
        assertFalse(ok);
        vm.expectRevert(abi.encodeWithSelector(CreFundingFeed.NoDataForRound.selector, uint80(HOUR)));
        feed.getRoundData(uint80(HOUR));

        _deliver(_one(HOUR, BASELINE, SETUP_TIME));
        (, ok) = feed.cumulativeFundingAt(HOUR - 1);
        assertFalse(ok, "before the first hour");
        (, ok) = feed.cumulativeFundingAt(HOUR + 1);
        assertFalse(ok, "after the latest hour");
        vm.expectRevert(abi.encodeWithSelector(CreFundingFeed.NoDataForRound.selector, uint80(HOUR + 1)));
        feed.getRoundData(uint80(HOUR + 1));
    }

    function test_servesTheOrderBookInterface() public {
        _deliver(_run(HOUR - 2, 3, BASELINE));
        IFundingIndexSourceReads source = IFundingIndexSourceReads(address(feed));
        (int256 c, bool ok) = source.cumulativeFundingAt(HOUR);
        assertTrue(ok);
        assertEq(c, 3 * BASELINE);
        assertEq(source.latestFundingHour(), HOUR);
        assertEq(feed.cumulativeFundingAt.selector, IFundingIndexSourceReads.cumulativeFundingAt.selector);
        assertEq(feed.latestFundingHour.selector, IFundingIndexSourceReads.latestFundingHour.selector);
    }

    // ============ Unsettled hours ============

    function test_unsettledHourAddsNothingAndReadsZero() public {
        uint256 hole = HOUR - feed.MIN_UNSETTLED_AGE_HOURS();
        int256[] memory rates = new int256[](3);
        uint256[] memory settledAts = new uint256[](3);
        (rates[0], settledAts[0]) = (BASELINE, (hole - 1) * 1 hours);
        (rates[1], settledAts[1]) = (0, 0); // the source never settled this hour
        (rates[2], settledAts[2]) = (BASELINE, (hole + 1) * 1 hours);
        vm.expectEmit(true, false, false, true, address(feed));
        emit CreFundingFeed.HourReported(hole, 0, BASELINE, 0);
        _deliver(abi.encode(hole - 1, rates, settledAts));

        assertEq(_cumulative(hole), BASELINE, "total carries over the unsettled hour");
        assertEq(_cumulative(hole + 1), 2 * BASELINE);
        (, int256 answer, uint256 startedAt, uint256 updatedAt, ) = feed.getRoundData(uint80(hole));
        assertEq(answer, 0);
        assertEq(startedAt, 0);
        assertEq(updatedAt, 0, "no settlement time");
    }

    function test_unsettledHourMustBeZeroOldAndCannotEndAReport() public {
        uint256 old = HOUR - feed.MIN_UNSETTLED_AGE_HOURS();
        int256[] memory rates = new int256[](2);
        uint256[] memory settledAts = new uint256[](2);
        (rates[0], settledAts[0]) = (BASELINE, (old - 1) * 1 hours);
        (rates[1], settledAts[1]) = (0, 0);
        _expectRevertOnDeliver(
            abi.encode(old - 1, rates, settledAts),
            abi.encodeWithSelector(CreFundingFeed.UnsettledLastHour.selector, old)
        );

        (rates[0], settledAts[0]) = (1, 0);
        (rates[1], settledAts[1]) = (BASELINE, (old + 1) * 1 hours);
        _expectRevertOnDeliver(
            abi.encode(old, rates, settledAts),
            abi.encodeWithSelector(CreFundingFeed.UnsettledHourNotZero.selector, old)
        );

        // One hour short of the minimum age: a hole that may only be late.
        (rates[0], settledAts[0]) = (0, 0);
        (rates[1], settledAts[1]) = (BASELINE, (old + 2) * 1 hours);
        _expectRevertOnDeliver(
            abi.encode(old + 1, rates, settledAts),
            abi.encodeWithSelector(CreFundingFeed.UnsettledHourTooRecent.selector, old + 1)
        );
    }

    function test_fullReportOfUnsettledHoursCarriesALongGap() public {
        uint256 n = feed.MAX_HOURS_PER_REPORT();
        uint256 gapStart = HOUR - 30;
        _deliver(_one(gapStart - 1, BASELINE, (gapStart - 1) * 1 hours + 40));

        // Nothing settles for 25 hours: the first 24 go out as a full report of unsettled hours.
        _deliver(abi.encode(gapStart, new int256[](n), new uint256[](n)));
        assertEq(feed.latestFundingHour(), gapStart + n - 1);
        assertEq(_cumulative(gapStart + n - 1), BASELINE, "unsettled hours add nothing");
        (, , , uint256 updatedAt, ) = feed.latestRoundData();
        assertEq(updatedAt, 0, "an unsettled latest hour reads as stale until the next report");

        // The last unsettled hour, then settlements resume through HOUR.
        uint256 next = gapStart + n;
        uint256 m = HOUR - next + 1;
        int256[] memory rates = new int256[](m);
        uint256[] memory settledAts = new uint256[](m);
        for (uint256 i = 1; i < m; ++i) (rates[i], settledAts[i]) = (BASELINE, (next + i) * 1 hours + 40);
        _deliver(abi.encode(next, rates, settledAts));
        assertEq(feed.latestFundingHour(), HOUR);
        assertEq(_cumulative(HOUR), int256(m) * BASELINE);
    }

    function test_onlyAFullReportOfUnsettledHoursContinuingTheHistoryMayEndUnsettled() public {
        uint256 n = feed.MAX_HOURS_PER_REPORT();
        uint256 first = HOUR - n - feed.MIN_UNSETTLED_AGE_HOURS();
        _deliver(_one(first - 1, BASELINE, (first - 1) * 1 hours + 40));
        _expectRevertOnDeliver(
            abi.encode(first, new int256[](n - 1), new uint256[](n - 1)),
            abi.encodeWithSelector(CreFundingFeed.UnsettledLastHour.selector, first + n - 2)
        );

        // Full, but a settled hour comes before the trailing unsettled ones.
        int256[] memory rates = new int256[](n);
        uint256[] memory settledAts = new uint256[](n);
        (rates[0], settledAts[0]) = (BASELINE, first * 1 hours + 40);
        _expectRevertOnDeliver(
            abi.encode(first, rates, settledAts),
            abi.encodeWithSelector(CreFundingFeed.UnsettledLastHour.selector, first + n - 1)
        );
    }

    function test_firstReportCannotBeOnlyUnsettledHours() public {
        uint256 n = feed.MAX_HOURS_PER_REPORT();
        uint256 first = HOUR - n - feed.MIN_UNSETTLED_AGE_HOURS();
        _expectRevertOnDeliver(
            abi.encode(first, new int256[](n), new uint256[](n)),
            abi.encodeWithSelector(CreFundingFeed.UnsettledLastHour.selector, first + n - 1)
        );
    }

    function test_unsettledHoursCannotReachTheFuture() public {
        _deliver(_one(HOUR, BASELINE, SETUP_TIME + 40));
        uint256 n = feed.MAX_HOURS_PER_REPORT();
        _expectRevertOnDeliver(
            abi.encode(HOUR + 1, new int256[](n), new uint256[](n)),
            abi.encodeWithSelector(CreFundingFeed.UnsettledHourTooRecent.selector, HOUR + 1)
        );
        assertEq(feed.latestFundingHour(), HOUR);
    }

    // ============ Report validation ============

    function test_rejectsGapsAndRewrites() public {
        _deliver(_one(HOUR, BASELINE, SETUP_TIME));
        vm.warp(SETUP_TIME + 2 hours + 5 minutes);
        _expectRevertOnDeliver(
            _one(HOUR + 2, BASELINE, SETUP_TIME + 2 hours),
            abi.encodeWithSelector(CreFundingFeed.NonConsecutiveHour.selector, HOUR + 1, HOUR + 2)
        );
        _expectRevertOnDeliver(
            _one(HOUR, -BASELINE, SETUP_TIME),
            abi.encodeWithSelector(CreFundingFeed.NonConsecutiveHour.selector, HOUR + 1, HOUR)
        );
        assertEq(_cumulative(HOUR), BASELINE, "history unchanged");
    }

    function test_rejectsMalformedReports() public {
        _expectRevertOnDeliver(
            abi.encode(HOUR, new int256[](0), new uint256[](0)),
            abi.encodeWithSelector(CreFundingFeed.EmptyReport.selector)
        );
        _expectRevertOnDeliver(
            abi.encode(HOUR, new int256[](2), new uint256[](1)),
            abi.encodeWithSelector(CreFundingFeed.LengthMismatch.selector)
        );
        vm.warp(SETUP_TIME + 2 days);
        _expectRevertOnDeliver(
            _run(HOUR, 25, BASELINE),
            abi.encodeWithSelector(CreFundingFeed.TooManyHours.selector, uint256(25))
        );
        _deliver(_run(HOUR, 24, BASELINE)); // positive control: the maximum lands
    }

    function test_rejectsHourNotMatchingSettlementAndFutureSettlement() public {
        _expectRevertOnDeliver(
            _one(HOUR + 1, BASELINE, SETUP_TIME),
            abi.encodeWithSelector(CreFundingFeed.HourMismatch.selector, HOUR + 1, SETUP_TIME)
        );
        uint256 future = SETUP_TIME + 1 hours;
        _expectRevertOnDeliver(
            _one(HOUR + 1, BASELINE, future),
            abi.encodeWithSelector(CreFundingFeed.SettlementInFuture.selector, future)
        );
    }

    function test_rejectsRatesBeyondBoundAndAcceptsTheBound() public {
        int256 tooHigh = int256(MAX_ABS) + 1;
        _expectRevertOnDeliver(
            _one(HOUR, tooHigh, SETUP_TIME),
            abi.encodeWithSelector(CreFundingFeed.RateOutOfBounds.selector, HOUR, tooHigh)
        );
        _expectRevertOnDeliver(
            _one(HOUR, -tooHigh, SETUP_TIME),
            abi.encodeWithSelector(CreFundingFeed.RateOutOfBounds.selector, HOUR, -tooHigh)
        );
        _expectRevertOnDeliver(
            _one(HOUR, type(int256).min, SETUP_TIME),
            abi.encodeWithSelector(CreFundingFeed.RateOutOfBounds.selector, HOUR, type(int256).min)
        );

        _deliver(_one(HOUR, int256(MAX_ABS), SETUP_TIME));
        vm.warp(SETUP_TIME + 1 hours + 5 minutes);
        _deliver(_one(HOUR + 1, -int256(MAX_ABS), SETUP_TIME + 1 hours));
        (, int256 answer, , , ) = feed.latestRoundData();
        assertEq(answer, -int256(MAX_ABS) * 8760);
    }

    // ============ Trust boundary ============

    function test_rejectsCallerOtherThanForwarder() public {
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.InvalidSender.selector, address(this)));
        feed.onReport(_metadata(WORKFLOW_ID), _one(HOUR, BASELINE, SETUP_TIME));
    }

    function test_rejectsWrongWorkflowIdAndShortMetadata() public {
        bytes32 other = keccak256("other");
        vm.prank(FORWARDER);
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.InvalidWorkflowId.selector, other));
        feed.onReport(_metadata(other), _one(HOUR, BASELINE, SETUP_TIME));

        vm.prank(FORWARDER);
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.MetadataTooShort.selector, uint256(0)));
        feed.onReport("", _one(HOUR, BASELINE, SETUP_TIME));
    }

    function test_unpinnedFeedAcceptsEmptyMetadata() public {
        CreFundingFeed simFeed = new CreFundingFeed(FORWARDER, bytes32(0), MAX_ABS, 0, "sim", OWNER);
        vm.prank(FORWARDER);
        simFeed.onReport("", _one(HOUR, BASELINE, SETUP_TIME));
        assertEq(simFeed.latestFundingHour(), HOUR);
    }

    // ============ Timelocks and changeover ============

    function test_forwarderChangeRespectsTimelock() public {
        address next = address(0xF1);
        vm.prank(OWNER);
        feed.queueForwarderChange(next);
        vm.prank(OWNER);
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.TimelockNotElapsed.selector, block.timestamp + DELAY));
        feed.activateForwarderChange();

        vm.warp(block.timestamp + DELAY);
        vm.prank(OWNER);
        feed.activateForwarderChange();
        assertEq(feed.forwarder(), next);
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.InvalidSender.selector, FORWARDER));
        _deliver(_one(HOUR, BASELINE, SETUP_TIME));
    }

    function test_workflowIdChangeRespectsTimelockAndCancel() public {
        vm.startPrank(OWNER);
        feed.queueWorkflowIdChange(NEXT_ID);
        feed.cancelWorkflowIdChange();
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.NoPendingChange.selector));
        feed.activateWorkflowIdChange();

        feed.queueWorkflowIdChange(NEXT_ID);
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.TimelockNotElapsed.selector, block.timestamp + DELAY));
        feed.activateWorkflowIdChange();
        vm.warp(block.timestamp + DELAY);
        feed.activateWorkflowIdChange();
        vm.stopPrank();
        assertEq(feed.expectedWorkflowId(), NEXT_ID);
    }

    /// @notice A new workflow version runs alongside the old one: the queued ID is refused until the
    ///         timelock activates it, the replaced ID keeps reporting until retired, and whichever
    ///         lands an hour first wins (the other's duplicate reverts harmlessly).
    function test_changeover_replacedIdReportsUntilRetired() public {
        vm.prank(OWNER);
        feed.queueWorkflowIdChange(NEXT_ID);
        vm.prank(FORWARDER);
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.InvalidWorkflowId.selector, NEXT_ID));
        feed.onReport(_metadata(NEXT_ID), _one(HOUR, BASELINE, SETUP_TIME));

        vm.warp(SETUP_TIME + 5 minutes + DELAY);
        vm.prank(OWNER);
        feed.activateWorkflowIdChange();
        assertEq(feed.previousWorkflowId(), WORKFLOW_ID);

        _deliverAs(WORKFLOW_ID, _run(HOUR, 2, BASELINE)); // the old workflow still lands hours
        vm.prank(FORWARDER);
        vm.expectRevert(abi.encodeWithSelector(CreFundingFeed.NonConsecutiveHour.selector, HOUR + 2, HOUR));
        feed.onReport(_metadata(NEXT_ID), _run(HOUR, 2, BASELINE)); // the new one's duplicate
        _deliverAs(NEXT_ID, _run(HOUR + 2, 1, BASELINE)); // and the next hour

        vm.prank(address(0xBAD));
        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", address(0xBAD)));
        feed.retirePreviousWorkflowId();
        vm.expectEmit(true, false, false, false, address(feed));
        emit CreFundingFeed.PreviousWorkflowIdRetired(WORKFLOW_ID);
        vm.prank(OWNER);
        feed.retirePreviousWorkflowId();

        vm.prank(FORWARDER);
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.InvalidWorkflowId.selector, WORKFLOW_ID));
        feed.onReport(_metadata(WORKFLOW_ID), _run(HOUR + 3, 1, BASELINE));
        vm.prank(OWNER);
        vm.expectRevert(abi.encodeWithSelector(CreFundingFeed.NoPreviousWorkflowId.selector));
        feed.retirePreviousWorkflowId();
    }

    function test_changeover_keepsOnlyTheIdItReplaced() public {
        bytes32 third = keccak256("hl-funding-v3");
        vm.startPrank(OWNER);
        feed.queueWorkflowIdChange(NEXT_ID);
        vm.warp(SETUP_TIME + 5 minutes + DELAY);
        feed.activateWorkflowIdChange();
        feed.queueWorkflowIdChange(third);
        vm.warp(SETUP_TIME + 5 minutes + 2 * DELAY);
        feed.activateWorkflowIdChange();
        vm.stopPrank();
        assertEq(feed.previousWorkflowId(), NEXT_ID);

        vm.prank(FORWARDER);
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.InvalidWorkflowId.selector, WORKFLOW_ID));
        feed.onReport(_metadata(WORKFLOW_ID), _one(HOUR, BASELINE, SETUP_TIME));
        _deliverAs(NEXT_ID, _one(HOUR, BASELINE, SETUP_TIME));
    }

    /// @notice Pinning a bootstrapped (unpinned) feed leaves no previous ID: a zero ID never opens it.
    function test_changeover_fromUnpinnedKeepsNoPreviousId() public {
        CreFundingFeed boot = new CreFundingFeed(FORWARDER, bytes32(0), MAX_ABS, DELAY, "boot", OWNER);
        vm.prank(OWNER);
        boot.queueWorkflowIdChange(WORKFLOW_ID);
        vm.warp(block.timestamp + DELAY);
        vm.prank(OWNER);
        boot.activateWorkflowIdChange();
        assertEq(boot.previousWorkflowId(), bytes32(0));

        vm.prank(FORWARDER);
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.InvalidWorkflowId.selector, bytes32(0)));
        boot.onReport(_metadata(bytes32(0)), _one(HOUR, BASELINE, SETUP_TIME));
    }

    function test_workflowIdCannotBeQueuedAsZero() public {
        vm.prank(OWNER);
        vm.expectRevert(CreReceiverAuth.ZeroWorkflowId.selector);
        feed.queueWorkflowIdChange(bytes32(0));
    }

    /// @notice The owner stops intake at once, even from the pinned workflow, and resumes it at once.
    function test_pauseRejectsReportsImmediatelyAndUnpauseResumes() public {
        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", address(this)));
        feed.pause();

        vm.prank(OWNER);
        feed.pause();
        _expectRevertOnDeliver(_one(HOUR, BASELINE, SETUP_TIME), abi.encodeWithSignature("EnforcedPause()"));

        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", address(this)));
        feed.unpause();
        vm.prank(OWNER);
        feed.unpause();
        _deliver(_one(HOUR, BASELINE, SETUP_TIME));
        assertEq(feed.latestFundingHour(), HOUR);
    }

    /// @notice A matured change is activatable for ACTIVATION_WINDOW only; once stale it must be queued again.
    function test_queuedChangesExpireAfterTheActivationWindow() public {
        uint256 window = feed.ACTIVATION_WINDOW();
        vm.startPrank(OWNER);
        feed.queueWorkflowIdChange(NEXT_ID);
        feed.queueForwarderChange(address(0xF1));
        uint256 expiry = SETUP_TIME + 5 minutes + DELAY + window;

        vm.warp(expiry);
        vm.expectRevert(CreReceiverAuth.ChangeAlreadyPending.selector);
        feed.queueWorkflowIdChange(NEXT_ID); // still live at the window's last second

        vm.warp(expiry + 1);
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.ChangeExpired.selector, expiry));
        feed.activateWorkflowIdChange();
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.ChangeExpired.selector, expiry));
        feed.activateForwarderChange();

        feed.queueWorkflowIdChange(NEXT_ID); // a stale change no longer blocks a fresh one
        vm.warp(expiry + 1 + DELAY);
        feed.activateWorkflowIdChange();
        vm.stopPrank();
        assertEq(feed.expectedWorkflowId(), NEXT_ID);
        assertEq(feed.forwarder(), FORWARDER, "the expired forwarder change never applied");
    }

    function test_adminFunctionsAreOwnerOnly() public {
        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", address(this)));
        feed.queueForwarderChange(address(0xF1));
        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", address(this)));
        feed.queueWorkflowIdChange(bytes32(uint256(1)));
        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", address(this)));
        feed.activateWorkflowIdChange();
        vm.prank(OWNER);
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.RenounceDisabled.selector));
        feed.renounceOwnership();
    }

    // ============ Construction and ERC-165 ============

    function test_constructorRejectsInvalidParameters() public {
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.ZeroAddress.selector));
        new CreFundingFeed(address(0), WORKFLOW_ID, MAX_ABS, DELAY, "", OWNER);
        vm.expectRevert(abi.encodeWithSelector(CreFundingFeed.InvalidMaxAbsRate.selector));
        new CreFundingFeed(FORWARDER, WORKFLOW_ID, 0, DELAY, "", OWNER);
        vm.expectRevert(abi.encodeWithSelector(CreFundingFeed.InvalidMaxAbsRate.selector));
        new CreFundingFeed(FORWARDER, WORKFLOW_ID, 0.1e18 + 1, DELAY, "", OWNER);
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.InvalidChangeDelay.selector));
        new CreFundingFeed(FORWARDER, WORKFLOW_ID, MAX_ABS, 30 days + 1, "", OWNER);
    }

    function test_advertisesIReceiverViaErc165() public view {
        assertTrue(feed.supportsInterface(type(IReceiver).interfaceId));
        assertTrue(feed.supportsInterface(type(IERC165).interfaceId));
        assertFalse(feed.supportsInterface(0xdeadbeef));
    }

    // ============ Checkpoint ============

    /// @dev Delivers with an explicit gas stipend, returning success and revert data.
    function _deliverWithGas(uint256 gas, bytes memory report) internal returns (bool ok, bytes memory ret) {
        vm.prank(FORWARDER);
        (ok, ret) = address(feed).call{ gas: gas }(abi.encodeCall(feed.onReport, (_metadata(WORKFLOW_ID), report)));
    }

    /// @notice The checkpoint sees the previous hour as latest, reported as current, and the
    ///         report's hours are published only after it.
    function test_checkpointRunsBeforeTheReportIsPublished() public {
        RecordingCore core = new RecordingCore(feed);
        _deliver(_one(HOUR, BASELINE, SETUP_TIME));
        vm.prank(OWNER);
        feed.setCheckpointTarget(address(core), MARKET);

        vm.warp(SETUP_TIME + 3 hours + 5 minutes);
        _deliver(_run(HOUR + 1, 3, -2e12)); // a catch-up report

        assertEq(core.calls(), 1);
        assertEq(core.lastMarketId(), MARKET);
        assertEq(core.answerAtCheckpoint(), BASELINE_ANNUAL, "checkpoint saw the previous hour's rate");
        assertEq(core.updatedAtAtCheckpoint(), block.timestamp, "and saw it as current");
        assertEq(core.latestHourAtCheckpoint(), HOUR, "the report's hours were not yet published");
        (, int256 answer, , uint256 updatedAt, ) = feed.latestRoundData();
        assertEq(answer, -2e12 * 8760, "the report's last hour is published after");
        assertEq(updatedAt, (HOUR + 3) * 1 hours + 40, "freshness is the settlement time again");
    }

    /// @notice forwarder.report() is permissionless and the submitter picks the gas. A submission
    ///         too small to fund the checkpoint must revert (a retryable failed transmission), never
    ///         publish the report with a starved checkpoint.
    function test_starvedCheckpointRevertsInsteadOfSkipping() public {
        RecordingCore core = new RecordingCore(feed);
        vm.prank(OWNER);
        feed.setCheckpointTarget(address(core), MARKET);
        uint256 minGas = feed.MIN_CHECKPOINT_GAS();

        (bool ok, bytes memory ret) = _deliverWithGas(minGas - 1, _one(HOUR, BASELINE, SETUP_TIME));
        assertFalse(ok);
        assertEq(bytes4(ret), CreFundingFeed.InsufficientCheckpointGas.selector);
        assertEq(feed.latestHour(), 0, "nothing published");
        assertEq(core.calls(), 0);

        (ok, ) = _deliverWithGas(minGas + 100_000, _one(HOUR, BASELINE, SETUP_TIME));
        assertTrue(ok, "positive control: a funded submission lands");
        assertEq(core.calls(), 1);
        assertEq(feed.latestHour(), HOUR);
    }

    /// @notice A checkpoint that fails with its full budget is genuine; the report still lands so a
    ///         broken market cannot block the feed.
    function test_genuineCheckpointFailureIsSkipped() public {
        RevertingCore core = new RevertingCore();
        vm.prank(OWNER);
        feed.setCheckpointTarget(address(core), MARKET);

        vm.expectEmit(true, true, false, false, address(feed));
        emit CreFundingFeed.CheckpointFailed(MARKET, HOUR);
        _deliver(_one(HOUR, BASELINE, SETUP_TIME));
        assertEq(feed.latestHour(), HOUR);
    }

    /// @notice A target that eats all gas it is forwarded is capped at CHECKPOINT_CALL_GAS; the
    ///         report still lands on a funded submission.
    function test_gasBurningCheckpointIsBounded() public {
        GasBurningCore core = new GasBurningCore();
        vm.prank(OWNER);
        feed.setCheckpointTarget(address(core), MARKET);

        (bool ok, ) = _deliverWithGas(feed.MIN_CHECKPOINT_GAS() + 100_000, _one(HOUR, BASELINE, SETUP_TIME));
        assertTrue(ok);
        assertEq(feed.latestHour(), HOUR);
    }

    function test_checkpointTargetIsOneShotAndOwnerOnly() public {
        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", address(this)));
        feed.setCheckpointTarget(address(0xC0), MARKET);

        vm.prank(OWNER);
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.ZeroAddress.selector));
        feed.setCheckpointTarget(address(0), MARKET);

        vm.prank(OWNER);
        feed.setCheckpointTarget(address(0xC0), MARKET);
        vm.prank(OWNER);
        vm.expectRevert(abi.encodeWithSelector(CreFundingFeed.CheckpointTargetAlreadySet.selector));
        feed.setCheckpointTarget(address(0xC1), MARKET);
    }

    function test_noCheckpointBeforeTargetIsSet() public {
        (bool ok, ) = _deliverWithGas(200_000, _one(HOUR, BASELINE, SETUP_TIME));
        assertTrue(ok, "unwired feed needs no checkpoint budget");
    }

    // ============ Kairos read path ============

    /// @notice The feed serves the SpotRate reference path: ChainlinkAdapter reads it and
    ///         UpgradableRateOracle (requireNonNegative = false) forwards signed annualized rates.
    function test_readsThroughChainlinkAdapterAndRateWrapper() public {
        _deliver(_one(HOUR, BASELINE, SETUP_TIME));

        int256 floor = -1e18;
        ChainlinkAdapter adapter = new ChainlinkAdapter(address(feed), 6 hours, address(0), 0, floor);
        UpgradableRateOracle wrapper = new UpgradableRateOracle(false, address(adapter), OWNER);

        (int256 rate, bool isValid) = wrapper.getRate();
        assertTrue(isValid);
        assertEq(rate, BASELINE_ANNUAL);

        vm.warp(SETUP_TIME + 1 hours + 5 minutes);
        int256 negativeHourly = -34e12; // -29.78% a year
        _deliver(_one(HOUR + 1, negativeHourly, SETUP_TIME + 1 hours));
        (rate, isValid) = wrapper.getRate();
        assertTrue(isValid, "negative funding stays valid");
        assertEq(rate, negativeHourly * 8760);

        vm.warp(SETUP_TIME + 2 hours + 5 minutes);
        _deliver(_one(HOUR + 2, -0.0003e18, SETUP_TIME + 2 hours)); // -262.8% a year
        (rate, isValid) = wrapper.getRate();
        assertTrue(isValid);
        assertEq(rate, floor, "adapter saturates at minRateWad");

        vm.warp(SETUP_TIME + 2 hours + 6 hours + 1);
        (, isValid) = wrapper.getRate();
        assertFalse(isValid, "stale beyond maxAge");
    }
}
