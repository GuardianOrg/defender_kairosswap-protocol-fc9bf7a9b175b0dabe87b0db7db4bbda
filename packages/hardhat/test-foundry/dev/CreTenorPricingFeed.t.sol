// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import "forge-std/Test.sol";
import { IERC165 } from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import { CreReceiverAuth } from "../../contracts/dev/oracles/cre/CreReceiverAuth.sol";
import { CreTenorPricingFeed } from "../../contracts/dev/oracles/cre/CreTenorPricingFeed.sol";
import { IReceiver } from "../../contracts/dev/oracles/cre/IReceiver.sol";
import { IDualSidedPremiumOracle, IOracleMetadata, ITenorRateOracle } from "../../contracts/interfaces/External.sol";
import { Types } from "../../contracts/interfaces/Types.sol";
import { UpgradableSidedPremiumOracle } from "../../contracts/oracles/wrappers/UpgradableSidedPremiumOracle.sol";
import { UpgradableTenorRateOracle } from "../../contracts/oracles/wrappers/UpgradableTenorRateOracle.sol";

contract CreTenorPricingFeedTest is Test {
    CreTenorPricingFeed internal feed;

    address internal constant FORWARDER = address(0xF0);
    address internal constant OWNER = address(0xA11CE);
    bytes32 internal constant WORKFLOW_ID = keccak256("hl-pricing");
    uint256 internal constant SETUP_TIME = 1_790_352_000; // 2026-09-25T16:00:00Z
    uint256 internal constant MAX_ABS = 350.4e18;
    uint256 internal constant MAX_PREMIUM = 0.5e18;
    uint256 internal constant MAX_AGE = 3 hours;

    function setUp() public {
        vm.warp(SETUP_TIME);
        feed = _deploy(bytes32(0));
    }

    // ── Helpers ────────────────────────────────────────────────────────

    function _tenors() internal pure returns (uint256[] memory t) {
        t = new uint256[](3);
        (t[0], t[1], t[2]) = (30 days, 60 days, 90 days);
    }

    function _deploy(bytes32 workflowId) internal returns (CreTenorPricingFeed) {
        return new CreTenorPricingFeed(
            FORWARDER, workflowId, _tenors(), MAX_ABS, MAX_PREMIUM, MAX_AGE, 1 days, "HL BTC funding pricing", OWNER
        );
    }

    function _payload(uint256 at, int256 c30, int256 c60, int256 c90) internal pure returns (bytes memory) {
        int256[] memory centers = new int256[](3);
        uint256[] memory ups = new uint256[](3);
        uint256[] memory los = new uint256[](3);
        uint8[] memory sources = new uint8[](3);
        (centers[0], centers[1], centers[2]) = (c30, c60, c90);
        (ups[0], ups[1], ups[2]) = (0.0744e18, 0.0792e18, 0.0928e18);
        (los[0], los[1], los[2]) = (0.0688e18, 0.0762e18, 0.0825e18);
        (sources[0], sources[1], sources[2]) = (1, 2, 1);
        return abi.encode(at, centers, ups, los, sources);
    }

    function _deliver(CreTenorPricingFeed f, bytes memory metadata, bytes memory report) internal {
        vm.prank(FORWARDER);
        f.onReport(metadata, report);
    }

    function _deliverDefault() internal {
        _deliver(feed, "", _payload(block.timestamp, 0.1064e18, 0.1038e18, 0.1012e18));
    }

    // ── Construction ───────────────────────────────────────────────────

    function test_constructorRejectsBadTenorsAndBounds() public {
        uint256[] memory t = _tenors();
        t[1] = 30 days; // not strictly ascending
        vm.expectRevert(CreTenorPricingFeed.InvalidTenors.selector);
        new CreTenorPricingFeed(FORWARDER, 0, t, MAX_ABS, MAX_PREMIUM, MAX_AGE, 0, "", OWNER);

        uint256[] memory none = new uint256[](0);
        vm.expectRevert(CreTenorPricingFeed.InvalidTenors.selector);
        new CreTenorPricingFeed(FORWARDER, 0, none, MAX_ABS, MAX_PREMIUM, MAX_AGE, 0, "", OWNER);

        t = _tenors();
        t[2] = 731 days;
        vm.expectRevert(CreTenorPricingFeed.InvalidTenors.selector);
        new CreTenorPricingFeed(FORWARDER, 0, t, MAX_ABS, MAX_PREMIUM, MAX_AGE, 0, "", OWNER);

        vm.expectRevert(CreTenorPricingFeed.InvalidMaxPremium.selector);
        new CreTenorPricingFeed(FORWARDER, 0, _tenors(), MAX_ABS, 1e18 + 1, MAX_AGE, 0, "", OWNER);
        vm.expectRevert(CreTenorPricingFeed.InvalidMaxAbsRate.selector);
        new CreTenorPricingFeed(FORWARDER, 0, _tenors(), 0, MAX_PREMIUM, MAX_AGE, 0, "", OWNER);
        vm.expectRevert(CreTenorPricingFeed.InvalidMaxAge.selector);
        new CreTenorPricingFeed(FORWARDER, 0, _tenors(), MAX_ABS, MAX_PREMIUM, 0, 0, "", OWNER);
        vm.expectRevert(CreReceiverAuth.ZeroAddress.selector);
        new CreTenorPricingFeed(address(0), 0, _tenors(), MAX_ABS, MAX_PREMIUM, MAX_AGE, 0, "", OWNER);
        vm.expectRevert(CreReceiverAuth.InvalidChangeDelay.selector);
        new CreTenorPricingFeed(FORWARDER, 0, _tenors(), MAX_ABS, MAX_PREMIUM, MAX_AGE, 31 days, "", OWNER);
    }

    // ── Intake ─────────────────────────────────────────────────────────

    function test_onlyForwarderAndPinnedWorkflow() public {
        bytes memory report = _payload(block.timestamp, 0.1e18, 0.1e18, 0.1e18);
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.InvalidSender.selector, address(this)));
        feed.onReport("", report);

        CreTenorPricingFeed pinned = _deploy(WORKFLOW_ID);
        vm.prank(FORWARDER);
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.MetadataTooShort.selector, 0));
        pinned.onReport("", report);

        bytes32 other = keccak256("other");
        vm.prank(FORWARDER);
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.InvalidWorkflowId.selector, other));
        pinned.onReport(abi.encodePacked(other, bytes10("hl"), OWNER), report);

        _deliver(pinned, abi.encodePacked(WORKFLOW_ID, bytes10("hl"), OWNER), report);
        assertEq(pinned.observedAt(), block.timestamp, "pinned workflow accepted");
    }

    function test_intakeValidation() public {
        int256[] memory two = new int256[](2);
        uint256[] memory u3 = new uint256[](3);
        uint8[] memory s3 = new uint8[](3);
        vm.prank(FORWARDER);
        vm.expectRevert(CreTenorPricingFeed.LengthMismatch.selector);
        feed.onReport("", abi.encode(block.timestamp, two, u3, u3, s3));

        vm.prank(FORWARDER);
        vm.expectRevert(abi.encodeWithSelector(CreTenorPricingFeed.ObservationInFuture.selector, block.timestamp + 1));
        feed.onReport("", _payload(block.timestamp + 1, 0.1e18, 0.1e18, 0.1e18));

        int256 tooHigh = int256(MAX_ABS) + 1;
        vm.prank(FORWARDER);
        vm.expectRevert(abi.encodeWithSelector(CreTenorPricingFeed.CenterOutOfBounds.selector, 2, -tooHigh));
        feed.onReport("", _payload(block.timestamp, 0.1e18, 0.1e18, -tooHigh));

        int256[] memory c = new int256[](3);
        uint256[] memory ups = new uint256[](3);
        ups[1] = MAX_PREMIUM + 1;
        vm.prank(FORWARDER);
        vm.expectRevert(abi.encodeWithSelector(CreTenorPricingFeed.PremiumOutOfBounds.selector, 1, MAX_PREMIUM + 1));
        feed.onReport("", abi.encode(block.timestamp, c, ups, u3, s3));

        _deliverDefault();
        vm.prank(FORWARDER);
        vm.expectRevert(abi.encodeWithSelector(CreTenorPricingFeed.StaleObservation.selector, block.timestamp, block.timestamp));
        feed.onReport("", _payload(block.timestamp, 0.2e18, 0.2e18, 0.2e18));
    }

    function test_reportStoresAndEmits() public {
        vm.expectEmit(address(feed));
        int256[] memory centers = new int256[](3);
        (centers[0], centers[1], centers[2]) = (0.1064e18, 0.1038e18, 0.1012e18);
        uint256[] memory ups = new uint256[](3);
        (ups[0], ups[1], ups[2]) = (0.0744e18, 0.0792e18, 0.0928e18);
        uint256[] memory los = new uint256[](3);
        (los[0], los[1], los[2]) = (0.0688e18, 0.0762e18, 0.0825e18);
        uint8[] memory sources = new uint8[](3);
        (sources[0], sources[1], sources[2]) = (1, 2, 1);
        emit CreTenorPricingFeed.QuotesReported(block.timestamp, centers, ups, los, sources);
        _deliverDefault();

        CreTenorPricingFeed.Quote[] memory q = feed.quotes();
        assertEq(q[1].center, 0.1038e18);
        assertEq(q[2].up, 0.0928e18);
        assertEq(q[0].lo, 0.0688e18);
    }

    /// @notice The exact bytes hl-pricing's encodePricingReport produces (packages/cre/hl-pricing/report.test.ts).
    function test_acceptsTheWorkflowEncoding() public {
        bytes memory fromWorkflow =
            hex"000000000000000000000000000000000000000000000000000000006ac0377000000000000000000000000000000000000000000000000000000000000000a0000000000000000000000000000000000000000000000000000000000000012000000000000000000000000000000000000000000000000000000000000001a0000000000000000000000000000000000000000000000000000000000000022000000000000000000000000000000000000000000000000000000000000000030000000000000000000000000000000000000000000000000179fdb054e0b0000000000000000000000000000000000000000000000000000170cdbc497d1000fffffffffffffffffffffffffffffffffffffffffffffffffe986237c1e69000000000000000000000000000000000000000000000000000000000000000000300000000000000000000000000000000000000000000000001085267e34a000000000000000000000000000000000000000000000000000001195ffafa3600000000000000000000000000000000000000000000000000000149b11bbb280000000000000000000000000000000000000000000000000000000000000000000300000000000000000000000000000000000000000000000000f46d3c488c0000000000000000000000000000000000000000000000000000010eb77f0be280000000000000000000000000000000000000000000000000000125195019f840000000000000000000000000000000000000000000000000000000000000000003000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000003";
        vm.warp(1_790_982_000);
        _deliver(feed, "", fromWorkflow);

        assertEq(feed.observedAt(), 1_790_982_000);
        CreTenorPricingFeed.Quote[] memory q = feed.quotes();
        assertEq(q[0].center, 0.106395e18);
        assertEq(q[1].center, 0.103809e18);
        assertEq(q[2].center, -0.101223e18);
        assertEq(q[0].up, 0.0744e18);
        assertEq(q[2].lo, 0.0825e18);
    }

    // ── Reads ──────────────────────────────────────────────────────────

    function test_invalidBeforeFirstReport() public view {
        (, bool ok) = feed.getRateByTenor(30 days);
        assertFalse(ok);
        (, ok) = feed.getUpRateByTenor(30 days);
        assertFalse(ok);
    }

    function test_tenorReads() public {
        _deliverDefault();
        (int256 r, bool ok) = feed.getRateByTenor(60 days);
        assertTrue(ok);
        assertEq(r, 0.1038e18, "exact point");
        (r,) = feed.getRateByTenor(45 days);
        assertEq(r, 0.1051e18, "linear between 30d and 60d");
        (r, ok) = feed.getRateByTenor(3 days);
        assertTrue(ok);
        assertEq(r, 0.1064e18, "flat below the first point");
        (r, ok) = feed.getRateByTenor(90 days + 1);
        assertFalse(ok, "beyond the last point is invalid");

        (r,) = feed.getUpRateByTenor(75 days);
        assertEq(r, 0.086e18, "up premium interpolates");
        (r,) = feed.getLoRateByTenor(90 days);
        assertEq(r, 0.0825e18);
    }

    function test_batchesFailWholeOnAnyInvalidTenor() public {
        _deliverDefault();
        uint256[] memory t = new uint256[](3);
        (t[0], t[1], t[2]) = (90 days, 1 days, 45 days);
        (int256[] memory r, bool ok) = feed.getRates(t);
        assertTrue(ok);
        assertEq(r[0], 0.1012e18);
        assertEq(r[1], 0.1064e18);
        assertEq(r[2], 0.1051e18);

        (int256[] memory lo,) = feed.getLoRates(t);
        assertEq(lo[0], 0.0825e18);
        t[1] = 91 days;
        (, ok) = feed.getRates(t);
        assertFalse(ok);
        (, ok) = feed.getUpRates(t);
        assertFalse(ok);
    }

    function test_staleAfterMaxAge() public {
        _deliverDefault();
        vm.warp(SETUP_TIME + MAX_AGE);
        (, bool ok) = feed.getRateByTenor(30 days);
        assertTrue(ok, "valid at exactly maxAge");
        vm.warp(SETUP_TIME + MAX_AGE + 1);
        (, ok) = feed.getRateByTenor(30 days);
        assertFalse(ok);
        (, ok) = feed.getLoRateByTenor(30 days);
        assertFalse(ok);
    }

    function test_negativeCentersAreServed() public {
        _deliver(feed, "", _payload(block.timestamp, -0.05e18, -0.02e18, 0.01e18));
        (int256 r, bool ok) = feed.getRateByTenor(45 days);
        assertTrue(ok);
        assertEq(r, -0.035e18);
    }

    function test_interfaces() public view {
        assertTrue(feed.supportsInterface(type(ITenorRateOracle).interfaceId));
        assertTrue(feed.supportsInterface(type(IDualSidedPremiumOracle).interfaceId));
        assertTrue(feed.supportsInterface(type(IOracleMetadata).interfaceId));
        assertTrue(feed.supportsInterface(type(IReceiver).interfaceId));
        assertTrue(feed.supportsInterface(type(IERC165).interfaceId));
        assertFalse(feed.supportsInterface(0xdeadbeef));
        assertEq(feed.decimals(), 18);
    }

    // ── Admin ──────────────────────────────────────────────────────────

    function test_workflowIdChangeIsTimelocked() public {
        vm.startPrank(OWNER);
        feed.queueWorkflowIdChange(WORKFLOW_ID);
        vm.expectRevert(abi.encodeWithSelector(CreReceiverAuth.TimelockNotElapsed.selector, SETUP_TIME + 1 days));
        feed.activateWorkflowIdChange();
        vm.warp(SETUP_TIME + 1 days);
        feed.activateWorkflowIdChange();
        vm.stopPrank();
        assertEq(feed.expectedWorkflowId(), WORKFLOW_ID);

        vm.expectRevert(abi.encodeWithSelector(bytes4(keccak256("OwnableUnauthorizedAccount(address)")), address(this)));
        feed.queueWorkflowIdChange(bytes32(0));
        vm.prank(OWNER);
        vm.expectRevert(CreReceiverAuth.RenounceDisabled.selector);
        feed.renounceOwnership();
    }

    // ── Wrappers ───────────────────────────────────────────────────────

    function test_marketWrappersAcceptTheFeed() public {
        _deliverDefault();
        UpgradableTenorRateOracle base =
            new UpgradableTenorRateOracle(30 days, Types.RateConvention.SpotRate, address(feed), OWNER);
        (int256 r, bool ok) = base.getRateByTenor(30 days);
        assertTrue(ok);
        assertEq(r, 0.1064e18);
        assertFalse(base.isCompoundedTenorQuote(), "un-bumped quote, as Spot markets require");

        UpgradableSidedPremiumOracle up = new UpgradableSidedPremiumOracle(true, 30 days, address(feed), OWNER);
        UpgradableSidedPremiumOracle lo = new UpgradableSidedPremiumOracle(false, 30 days, address(feed), OWNER);
        (r,) = up.getRate();
        assertEq(r, 0.0744e18);
        (r,) = lo.getRate();
        assertEq(r, 0.0688e18);
    }
}
