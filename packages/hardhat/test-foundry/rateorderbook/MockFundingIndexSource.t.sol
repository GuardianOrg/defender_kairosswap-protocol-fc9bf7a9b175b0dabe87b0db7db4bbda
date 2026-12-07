// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Test, console } from "forge-std/Test.sol";
import { FundingRateOrderBook } from "../../contracts/rateorderbook/FundingRateOrderBook.sol";
import { IRateOrderBookCore } from "../../contracts/rateorderbook/interfaces/IRateOrderBookCore.sol";
import { MockFundingIndexSource } from "../../contracts/rateorderbook/mocks/MockFundingIndexSource.sol";
import { TestUSDC } from "./RateOrderBookBase.sol";

/// @notice The local-fork funding feed (deploy/rateorderbook/02), and the funding book on it with the
///         deploy script's config.
contract MockFundingIndexSourceTest is Test {
    uint256 internal constant MIDNIGHT_OCT1 = 1_790_812_800; // 2026-10-01 00:00:00 UTC
    uint256 internal constant DEPLOY_TIME = MIDNIGHT_OCT1 + 1 hours + 5 minutes;
    uint256 internal constant HISTORY_HOURS = 48;
    int256 internal constant HOURLY = 1.25e13; // 10.95% a year
    uint64 internal constant EXPIRY = uint64(MIDNIGHT_OCT1 + 1 days);

    MockFundingIndexSource internal source;
    uint256 internal firstHour;

    function setUp() public {
        vm.warp(DEPLOY_TIME);
        firstHour = DEPLOY_TIME / 1 hours - HISTORY_HOURS;
        source = new MockFundingIndexSource(firstHour, HOURLY);
    }

    function _at(uint256 hour) internal view returns (int256 cumulative, bool available) {
        return source.cumulativeFundingAt(hour);
    }

    function test_reportsEveryHourUpToNow() public {
        uint256 hour = DEPLOY_TIME / 1 hours;
        assertEq(source.latestFundingHour(), hour);
        (int256 c, bool ok) = _at(firstHour);
        assertTrue(ok);
        assertEq(c, 0);
        (c, ok) = _at(hour);
        assertTrue(ok);
        assertEq(c, HOURLY * int256(HISTORY_HOURS));
        (, ok) = _at(hour + 1);
        assertFalse(ok, "next hour not reported yet");
        (, ok) = _at(firstHour - 1);
        assertFalse(ok, "before the first hour");

        // Moving the clock reports the hours in between with no call.
        vm.warp(DEPLOY_TIME + 5 hours);
        assertEq(source.latestFundingHour(), hour + 5);
        (c, ok) = _at(hour + 5);
        assertTrue(ok);
        assertEq(c, HOURLY * int256(HISTORY_HOURS + 5));
    }

    function test_rateChangeAppliesFromTheNextHour() public {
        uint256 hour = DEPLOY_TIME / 1 hours;
        (int256 before, ) = _at(hour);
        source.setHourly(-3e13);
        source.setHourly(4e13); // a second change in the same hour replaces the first
        assertEq(source.hourly(), 4e13);
        (int256 c, ) = _at(hour);
        assertEq(c, before, "the current hour is already reported");

        vm.warp(DEPLOY_TIME + 3 hours);
        (c, ) = _at(hour + 3);
        assertEq(c, before + 3 * 4e13);
        (c, ) = _at(hour - 1);
        assertEq(c, before - HOURLY, "earlier hours keep their rate");

        source.setHourly(-1e13);
        vm.warp(DEPLOY_TIME + 5 hours);
        (c, ) = _at(hour + 5);
        assertEq(c, before + 3 * 4e13 - 2 * 1e13, "funding can turn negative");
        (c, ) = _at(hour + 2);
        assertEq(c, before + 2 * 4e13);
    }

    function test_stallHoldsTheLatestHourUntilResumed() public {
        uint256 hour = DEPLOY_TIME / 1 hours;
        source.setStalled(true);
        vm.warp(DEPLOY_TIME + 3 hours);
        assertEq(source.latestFundingHour(), hour);
        (, bool ok) = _at(hour + 1);
        assertFalse(ok);

        source.setStalled(false);
        (int256 c, bool ok2) = _at(hour + 3);
        assertTrue(ok2, "missed hours report on resume");
        assertEq(c, HOURLY * int256(HISTORY_HOURS + 3));
    }

    /// @dev The deploy script's config opens, trades and settles on the mock. Logs one fill for the
    ///      frontend's preview math to be checked against (utils/rateOrderBook.ts bookMath).
    function test_fundingBookOnTheMockWithTheDeployConfig() public {
        TestUSDC usdc = new TestUSDC();
        FundingRateOrderBook book = new FundingRateOrderBook(
            IRateOrderBookCore.Config({
                indexSource: address(source),
                collateralToken: address(usdc),
                owner: address(this),
                treasury: address(this),
                seriesLength: 1 days,
                seriesSpacing: 1 days,
                expiryOffset: 0,
                cutoff: 15 minutes,
                tickSize: 5e13,
                maxTick: 8000,
                minOrderNotional: 10_000e6,
                takerFeeRate: 5e13,
                makerRebateRate: 0,
                maxOpenInterest: 100_000_000e6,
                maxTotalCollateral: 100_000_000e6,
                bandHalfWidth: 5e16
            }),
            -1e17
        );
        book.openSeries(EXPIRY);
        FundingRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        assertEq(s.bandCentre, HOURLY * 8760, "centre is the last 24 hours annualized");

        address maker = makeAddr("maker");
        address taker = makeAddr("taker");
        for (uint256 i; i < 2; ++i) {
            address who = i == 0 ? maker : taker;
            usdc.mint(who, 50_000e6);
            vm.startPrank(who);
            usdc.approve(address(book), 50_000e6);
            book.deposit(EXPIRY, 50_000e6);
            vm.stopPrank();
        }
        uint16 centreTick = uint16(uint256(s.bandCentre + 1e17) / 5e13);
        vm.prank(maker);
        book.place(EXPIRY, IRateOrderBookCore.Side.RECEIVE_FIXED, centreTick + 2, 2_000_000e6, true, 0);

        vm.warp(DEPLOY_TIME + 2 hours + 20 minutes);
        vm.prank(taker);
        book.take(EXPIRY, IRateOrderBookCore.Side.PAY_FIXED, centreTick + 4, 1_000_000e6, 0, 32);
        IRateOrderBookCore.Account memory a = book.getAccount(EXPIRY, taker);
        (uint256 required, ) = book.requiredCollateral(EXPIRY, taker);
        (uint256 index, ) = book.indexAt(block.timestamp / 1 hours);
        console.log("fill time", block.timestamp);
        console.log("index", index);
        console.log("fixedCash", vm.toString(a.fixedCash));
        console.log("indexUnits", vm.toString(a.indexUnits));
        console.log("collateral", a.collateral);
        console.log("required", required);
        console.log("indexLo", s.indexLo);
        console.log("indexHi", s.indexHi);
        assertEq(a.indexUnits, int256(1_000_000e6 * 1e18), "units are notional x WAD");
        assertGt(required, 0);

        vm.warp(EXPIRY + 1);
        book.finalize(EXPIRY);
        vm.prank(maker);
        uint256 paid = book.claim(EXPIRY, maker);
        vm.prank(taker);
        paid += book.claim(EXPIRY, taker);
        assertLe(paid, 100_000e6, "claims never exceed the deposits");
        assertGe(paid + 1e6, 100_000e6 - book.treasuryAccrued(), "only the fee leaves the two accounts");
    }
}
