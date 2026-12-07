// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Test } from "forge-std/Test.sol";
import { RateOrderBook } from "../../contracts/rateorderbook/RateOrderBook.sol";
import { IRateOrderBookCore } from "../../contracts/rateorderbook/interfaces/IRateOrderBookCore.sol";
import { MockVolatileIndexSource } from "../../contracts/rateorderbook/mocks/MockVolatileIndexSource.sol";
import { TestUSDC } from "./RateOrderBookBase.sol";

/// @notice The Sepolia book's self-driving index (deploy/rateorderbook/00), and a book on it seeded
///         the way deploy/rateorderbook/01 seeds it.
contract MockVolatileIndexSourceTest is Test {
    uint256 internal constant WAD = 1e18;
    uint256 internal constant YEAR = 365 days;
    uint256 internal constant DEPLOY_TIME = 1_790_812_800 + 5 hours + 7 minutes; // 2026-10-01 05:07 UTC

    MockVolatileIndexSource internal source;

    function setUp() public {
        vm.warp(DEPLOY_TIME);
        source = new MockVolatileIndexSource();
    }

    function _after(uint256 dt) internal view returns (uint256) {
        return source.origin() + (dt % (5 * YEAR));
    }

    function test_rateStaysInRange(uint256 dt) public view {
        uint256 rate = source.rateAt(_after(dt));
        assertGe(rate, 2e16);
        assertLe(rate, 18e16);
    }

    function test_indexNeverFalls(uint256 dt, uint256 step) public view {
        uint256 t = _after(dt);
        uint256 later = t + bound(step, 1, 30 days);
        assertGe(source.indexAt(later), source.indexAt(t));
        assertGt(source.indexAt(t + 1), source.indexAt(t), "grows every second");
    }

    /// @dev The index is the rate's integral: its growth over a minute matches the rate there.
    function test_indexGrowsAtTheRate(uint256 dt) public view {
        uint256 t = _after(dt);
        uint256 i0 = source.indexAt(t);
        uint256 i1 = source.indexAt(t + 60);
        uint256 realized = ((i1 - i0) * WAD * YEAR) / (source.INITIAL_INDEX() * 60);
        assertApproxEqAbs(realized, source.rateAt(t + 30), 1e14); // within 1 bp
    }

    function test_isVolatile() public view {
        uint256 lo = type(uint256).max;
        uint256 hi;
        for (uint256 h; h < 24 * 14; ++h) {
            uint256 rate = source.rateAt(block.timestamp + h * 1 hours);
            if (rate < lo) lo = rate;
            if (rate > hi) hi = rate;
        }
        assertGt(hi - lo, 8e16, "swings over 8 points across two weeks");
    }

    function test_reportsTheCurrentIndex() public view {
        (uint256 index, bool valid) = source.getCumulativeIndex();
        assertTrue(valid);
        assertEq(index, source.indexAt(block.timestamp));
        assertGt(index, source.INITIAL_INDEX());
    }

    /// @dev A book seeded from `indexAt` 24h back opens its first series at once, and settles one later.
    function test_bookOpensAndSettlesOnIt() public {
        TestUSDC usdc = new TestUSDC();
        uint64 seedTime = uint64(block.timestamp - 24 hours);
        RateOrderBook book = new RateOrderBook(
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
                maxTick: 6000,
                minOrderNotional: 10_000e6,
                takerFeeRate: 25e13,
                makerRebateRate: 0,
                maxOpenInterest: type(uint128).max,
                maxTotalCollateral: type(uint128).max,
                bandHalfWidth: 15e15
            }),
            seedTime,
            source.indexAt(seedTime)
        );

        uint64 expiry = uint64((block.timestamp / 1 days + 1) * 1 days);
        book.openSeries(expiry);
        // Opening writes the checkpoint the next day's band centres on, with no one else poking.
        vm.warp(expiry + 1 hours);
        book.finalize(expiry);
        book.openSeries(expiry + 1 days);
        assertTrue(book.getSeries(expiry).finalized);
        assertGt(book.getSeries(expiry + 1 days).openedAt, 0);
    }
}
