// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import "../base/BaseTest.sol";
import "../../contracts/lib/Errors.sol";
import { CreFundingFeed } from "../../contracts/dev/oracles/cre/CreFundingFeed.sol";
import { CreTenorPricingFeed } from "../../contracts/dev/oracles/cre/CreTenorPricingFeed.sol";
import { ChainlinkAdapter } from "../../contracts/oracles/adapters/ChainlinkAdapter.sol";
import { UpgradableRateOracle } from "../../contracts/oracles/wrappers/UpgradableRateOracle.sol";
import { UpgradableSidedPremiumOracle } from "../../contracts/oracles/wrappers/UpgradableSidedPremiumOracle.sol";
import { UpgradableTenorRateOracle } from "../../contracts/oracles/wrappers/UpgradableTenorRateOracle.sol";

/// @title CreTenorPricingFeed — a Hyperliquid funding market priced entirely by CRE feeds
/// @notice Reference rate from CreFundingFeed (→ ChainlinkAdapter → UpgradableRateOracle), base rate
///         and premiums from CreTenorPricingFeed (→ UpgradableTenorRateOracle for both base slots, two
///         UpgradableSidedPremiumOracles for the premium slots), on a 30-day SpotRate market pair.
contract CreTenorPricingFeedMarketTest is BaseTest {
    address internal constant FORWARDER = address(0xF0);
    uint256 internal constant SETUP_TIME = 1_790_352_000; // 2026-09-25T16:00:00Z, on the hour
    uint32 internal constant TERM = 30 days;
    uint256 internal constant MAX_ABS = 350.4e18;
    uint256 internal constant MAX_ABS_HOURLY = 0.04e18;
    int256 internal constant HOURLY = 12.5e12; // 10.95% a year

    int256 internal constant CENTER_30 = 0.1064e18;
    int256 internal constant CENTER_60 = 0.1038e18;
    int256 internal constant CENTER_90 = 0.1012e18;
    uint256 internal constant UP_30 = 0.0744e18;
    uint256 internal constant LO_30 = 0.0688e18;

    CreFundingFeed internal refFeed;
    CreTenorPricingFeed internal pricing;
    UpgradableTenorRateOracle internal baseOracle;
    bytes32 internal hlFixedId;
    bytes32 internal hlFloatingId;

    function setUp() public override {
        vm.warp(SETUP_TIME + 2 minutes);
        super.setUp();

        refFeed = new CreFundingFeed(FORWARDER, bytes32(0), MAX_ABS_HOURLY, 0, "HL BTC funding", address(this));
        _reportRefThrough(SETUP_TIME / 1 hours);
        ChainlinkAdapter adapter = new ChainlinkAdapter(address(refFeed), 3 hours, address(0), 0, -int256(MAX_ABS));
        UpgradableRateOracle refOracle = new UpgradableRateOracle(false, address(adapter), address(this));

        uint256[] memory tenors = new uint256[](3);
        (tenors[0], tenors[1], tenors[2]) = (30 days, 60 days, 90 days);
        pricing = new CreTenorPricingFeed(
            FORWARDER, bytes32(0), tenors, MAX_ABS, 0.5e18, 3 hours, 0, "HL BTC funding pricing", address(this)
        );
        _deliverPricing(block.timestamp, CENTER_30, CENTER_60, CENTER_90);

        baseOracle = new UpgradableTenorRateOracle(TERM, Types.RateConvention.SpotRate, address(pricing), address(this));
        UpgradableSidedPremiumOracle up = new UpgradableSidedPremiumOracle(true, TERM, address(pricing), address(this));
        UpgradableSidedPremiumOracle lo = new UpgradableSidedPremiumOracle(false, TERM, address(pricing), address(this));

        (hlFixedId, hlFloatingId) = swapCore.createMarket(
            address(refOracle),
            address(baseOracle),
            address(baseOracle),
            address(token),
            DEFAULT_LIQ_THRESHOLD,
            TERM,
            DEFAULT_UTIL_SLOPE,
            DEFAULT_KINK_UTIL,
            DEFAULT_MAX_KINK_FEE,
            true,
            DEFAULT_EARLY_EXIT_FEE,
            DEFAULT_LIQ_INCENTIVE,
            8, // numBuckets: 8 × 5d covers the 30d term plus one interval (E705)
            5 days, // bucketInterval: × MAX_ACTIVE_WINDOWS (6) covers the term (E729)
            address(up),
            address(lo),
            false,
            1,
            Types.RateConvention.SpotRate,
            0, // buyRateLimitWad
            false, // capEarlyExitGain
            address(0),
            0,
            type(uint256).max
        );
    }

    /// @dev Reports every hour after the feed's latest through `hour`, each settled on the hour.
    function _reportRefThrough(uint256 hour) internal {
        uint256 latest = refFeed.latestHour();
        uint256 first = latest == 0 ? hour : latest + 1;
        uint256 n = hour + 1 - first;
        int256[] memory rates = new int256[](n);
        uint256[] memory settledAts = new uint256[](n);
        for (uint256 i; i < n; ++i) (rates[i], settledAts[i]) = (HOURLY, (first + i) * 1 hours);
        vm.prank(FORWARDER);
        refFeed.onReport("", abi.encode(first, rates, settledAts));
    }

    function _deliverPricing(uint256 at, int256 c30, int256 c60, int256 c90) internal {
        int256[] memory centers = new int256[](3);
        uint256[] memory ups = new uint256[](3);
        uint256[] memory los = new uint256[](3);
        uint8[] memory sources = new uint8[](3);
        (centers[0], centers[1], centers[2]) = (c30, c60, c90);
        (ups[0], ups[1], ups[2]) = (UP_30, 0.0792e18, 0.0928e18);
        (los[0], los[1], los[2]) = (LO_30, 0.0762e18, 0.0825e18);
        vm.prank(FORWARDER);
        pricing.onReport("", abi.encode(at, centers, ups, los, sources));
    }

    function _entryQuote(bytes32 swapId) internal view returns (int256 baseRate, uint256 riskPremium) {
        (, , , , , , baseRate, , , , , , riskPremium, ) = swapCore.swapPositions(swapId);
    }

    /// @notice Both sides enter at the feed's 30d center, each paying its own side's premium.
    function test_bothSidesPriceOffTheFeed() public {
        _supplyCollateral(lp1, hlFixedId, 1_000_000e6);
        _supplyCollateral(lp1, hlFloatingId, 1_000_000e6);

        (int256 fixedBase, uint256 fixedPremium) = _entryQuote(_buySwap(buyer1, hlFixedId, 10_000e6));
        (int256 floatingBase, uint256 floatingPremium) = _entryQuote(_buySwap(buyer2, hlFloatingId, 10_000e6));

        assertEq(fixedBase, CENTER_30, "BUY_FIXED enters at the 30d center");
        assertEq(floatingBase, CENTER_30, "BUY_FLOATING enters at the 30d center");
        assertEq(fixedPremium, UP_30, "BUY_FIXED pays the upper premium");
        assertEq(floatingPremium, LO_30, "BUY_FLOATING pays the lower premium");
    }

    /// @notice A new report reprices new entries; a stale feed closes entry.
    function test_newReportsRepriceAndStaleClosesEntry() public {
        _supplyCollateral(lp1, hlFixedId, 1_000_000e6);
        vm.warp(block.timestamp + 1 hours);
        _reportRefThrough((SETUP_TIME + 1 hours) / 1 hours);
        _deliverPricing(block.timestamp, 0.09e18, 0.085e18, 0.08e18);

        (int256 base,) = _entryQuote(_buySwap(buyer1, hlFixedId, 10_000e6));
        assertEq(base, 0.09e18, "entry follows the latest report");

        vm.warp(block.timestamp + 3 hours + 1);
        _reportRefThrough((block.timestamp - 2 minutes) / 1 hours); // catches up the hours it missed
        _mintAndApprove(buyer2, 10_000e6);
        vm.prank(buyer2);
        vm.expectRevert(Errors.E611.selector);
        swapCore.buySwap(hlFixedId, 10_000e6, buyer2, type(int256).max, 0, type(uint256).max);

        // Positive control: the same buy goes through once the pricing feed reports again.
        _deliverPricing(block.timestamp, 0.09e18, 0.085e18, 0.08e18);
        _buySwap(buyer2, hlFixedId, 10_000e6);
    }
}
