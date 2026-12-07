// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { RateOrderBook } from "../../contracts/rateorderbook/RateOrderBook.sol";
import { IRateOrderBook } from "../../contracts/rateorderbook/interfaces/IRateOrderBook.sol";
import { IRateOrderBookCore } from "../../contracts/rateorderbook/interfaces/IRateOrderBookCore.sol";
import { RateOrderBookBase } from "./RateOrderBookBase.sol";

/// @notice An index source that answers but misbehaves: it reports its index as not valid, or reports
///         an index below one the book has already seen. Trading stops, exits keep working, and a
///         series settles on the source once it answers properly again, or on the fallback after the
///         oracle-failure grace, never below the floor its margin checks relied on.
contract RateOrderBookIndexFaultsTest is RateOrderBookBase {
    uint128 internal constant N = 1_000_000e6;

    /// @dev Alice rests a receive-fixed order; Bob takes half of it, so both hold a position and
    ///      Alice still has an order resting. Returns the resting order's id.
    function _positions() internal returns (uint64 restingId) {
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        restingId = _place(alice, RECEIVE, CENTRE_TICK, N);
        _take(bob, PAY, CENTRE_TICK, N / 2);
    }

    /// @dev Both claim; the payouts and fees never exceed what went in.
    function _claimAll() internal {
        uint256 paid = _claim(EXPIRY, alice) + _claim(EXPIRY, bob);
        assertLe(paid + book.treasuryAccrued(), 20_000e6, "never pays out more than deposited");
        assertApproxEqAbs(paid + book.treasuryAccrued(), 20_000e6, 2, "zero-sum up to rounding dust");
    }

    // ───────────────────────────── not valid ─────────────────────────────

    function test_invalidIndex_stopsTradingButNotExits() public {
        uint64 restingId = _positions();
        vm.warp(block.timestamp + 1 hours);
        source.setValid(false);

        vm.prank(carol);
        vm.expectRevert(IRateOrderBook.IndexUnavailable.selector);
        book.place(EXPIRY, PAY, CENTRE_TICK, MIN_ORDER, false, 0);
        vm.prank(bob);
        vm.expectRevert(IRateOrderBook.IndexUnavailable.selector);
        book.take(EXPIRY, PAY, CENTRE_TICK, MIN_ORDER, 0, 32);
        vm.expectRevert(IRateOrderBook.IndexUnavailable.selector);
        book.poke();
        vm.expectRevert(IRateOrderBook.IndexUnavailable.selector);
        book.pokeSeries(EXPIRY);

        // Cancels and withdrawals work, the margin read at the last observation.
        uint64[] memory ids = new uint64[](1);
        ids[0] = restingId;
        vm.prank(alice);
        book.cancel(ids);
        assertEq(_restingLoss(EXPIRY, alice), 0);
        (uint256 required, uint256 free) = book.requiredCollateral(EXPIRY, bob);
        assertGt(required, 0, "pay-fixed margined at the last observation");
        vm.prank(bob);
        book.withdraw(EXPIRY, free, bob);
        assertEq(usdc.balanceOf(bob), free);
        vm.prank(alice);
        book.withdraw(EXPIRY, 1_000e6, alice);
    }

    /// @dev Not valid through expiry: settlement waits rather than settling on a bad read, then settles
    ///      on the source's first good answer.
    function test_invalidIndex_settlementWaitsForAValidRead() public {
        _positions();
        vm.warp(EXPIRY - 60);
        book.pokeSeries(EXPIRY);
        source.setValid(false);

        vm.warp(EXPIRY + 1);
        vm.expectRevert(IRateOrderBookCore.NoSettlementObservation.selector);
        book.finalize(EXPIRY);

        vm.warp(EXPIRY + 2 hours);
        source.setValid(true);
        book.finalize(EXPIRY);
        IRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        assertFalse(s.fallbackSettled, "settled on the source");
        assertEq(s.postTimestamp, EXPIRY + 2 hours);
        assertGe(s.settlementIndex, s.preIndex);
        assertLe(s.settlementIndex, s.postIndex);
        _claimAll();
    }

    /// @dev Never valid again: the fallback after the grace carries the last observation at the band centre.
    function test_invalidIndex_fallsBackAfterTheGrace() public {
        _positions();
        vm.warp(EXPIRY - 60);
        book.pokeSeries(EXPIRY);
        source.setValid(false);

        vm.warp(EXPIRY + book.ORACLE_FAILURE_GRACE() - 1);
        vm.expectRevert(IRateOrderBookCore.NoSettlementObservation.selector);
        book.finalize(EXPIRY);
        vm.warp(EXPIRY + book.ORACLE_FAILURE_GRACE());
        book.finalize(EXPIRY);
        IRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        assertTrue(s.fallbackSettled);
        assertGe(s.settlementIndex, s.preIndex);
        _claimAll();
    }

    // ───────────────────────────── rolled back ─────────────────────────────

    /// @dev An index below the last observation stops trades, settlement observations and checkpoints;
    ///      cancels and withdrawals still work, margined at the observation.
    function test_indexRollback_stopsTradingButNotExits() public {
        uint64 restingId = _positions();
        book.poke(); // a checkpoint at today's index (23h after setUp's)
        uint256 seen = book.getSeries(EXPIRY).preIndex;
        vm.warp(block.timestamp + 1 hours);
        source.setIndex(seen - seen / 1e6);

        vm.prank(carol);
        vm.expectRevert(IRateOrderBook.IndexRollback.selector);
        book.place(EXPIRY, PAY, CENTRE_TICK, MIN_ORDER, false, 0);
        vm.prank(bob);
        vm.expectRevert(IRateOrderBook.IndexRollback.selector);
        book.take(EXPIRY, PAY, CENTRE_TICK, MIN_ORDER, 0, 32);
        vm.expectRevert(IRateOrderBook.IndexRollback.selector);
        book.pokeSeries(EXPIRY);
        vm.expectRevert(IRateOrderBook.IndexRollback.selector);
        book.poke();

        uint64[] memory ids = new uint64[](1);
        ids[0] = restingId;
        vm.prank(alice);
        book.cancel(ids);
        (, uint256 free) = book.requiredCollateral(EXPIRY, bob);
        vm.prank(bob);
        book.withdraw(EXPIRY, free, bob);
        assertEq(book.getSeries(EXPIRY).preIndex, seen, "the floor never moves down");
    }

    /// @dev A series can't open on a band centre measured from a rolled-back index.
    function test_indexRollback_blocksOpeningTheNextSeries() public {
        uint64 next = EXPIRY + 1 days;
        vm.warp(EXPIRY + 1 hours);
        source.setIndex(1e27); // below setUp's checkpoint
        vm.expectRevert(IRateOrderBook.IndexRollback.selector);
        book.openSeries(next);
    }

    /// @dev Rolled back through expiry: finalize ignores the low read and waits. Once the index recovers
    ///      past the floor, the series settles on the source, at or above it.
    function test_indexRollback_settlementWaitsForRecovery() public {
        _positions();
        vm.warp(EXPIRY - 60);
        book.pokeSeries(EXPIRY);
        uint256 floor = book.getSeries(EXPIRY).preIndex;
        source.setIndex(floor - floor / 1e6);

        vm.warp(EXPIRY + 1);
        vm.expectRevert(IRateOrderBookCore.NoSettlementObservation.selector);
        book.finalize(EXPIRY);
        assertEq(book.getSeries(EXPIRY).postTimestamp, 0, "the low read was not recorded");

        vm.warp(EXPIRY + 2 hours);
        source.setIndex(floor + floor / 1e6);
        book.finalize(EXPIRY);
        IRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        assertFalse(s.fallbackSettled, "settled on the source");
        assertGe(s.settlementIndex, floor, "never below the floor");
        _claimAll();
    }

    /// @dev Never recovers: the fallback after the grace, at or above the floor.
    function test_indexRollback_neverRecovers_fallsBackAboveTheFloor() public {
        _positions();
        vm.warp(EXPIRY - 60);
        book.pokeSeries(EXPIRY);
        uint256 floor = book.getSeries(EXPIRY).preIndex;
        source.setIndex(floor / 2);

        vm.warp(EXPIRY + book.ORACLE_FAILURE_GRACE());
        book.finalize(EXPIRY);
        IRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        assertTrue(s.fallbackSettled);
        assertGe(s.settlementIndex, floor, "never below the floor");
        _claimAll();
    }
}
