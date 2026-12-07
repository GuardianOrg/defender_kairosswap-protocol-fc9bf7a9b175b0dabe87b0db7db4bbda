// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { IRateOrderBookCore } from "../../contracts/rateorderbook/interfaces/IRateOrderBookCore.sol";
import { RateOrderBookBase } from "./RateOrderBookBase.sol";
import { FundingRateOrderBookBase } from "./FundingRateOrderBookBase.sol";

/// @notice `claimInto` (a settled series' payout credited to a live series, no transfer) and
///         `take`'s `minFilled`.
contract RateOrderBookClaimIntoTest is RateOrderBookBase {
    uint16 internal constant TICK = CENTRE_TICK + 4;

    /// @dev Alice receives fixed against Bob on 1M, then the series settles and the next one opens.
    function _tradeSettleAndRoll() internal returns (uint64 next) {
        _fund(alice, 50_000e6);
        _fund(bob, 50_000e6);
        _place(alice, RECEIVE, TICK, 1_000_000e6);
        assertEq(_take(bob, PAY, TICK, 1_000_000e6), 1_000_000e6);
        _settle(EXPIRY);
        next = _openNextSeries();
    }

    function test_claimInto_creditsTheNextSeriesWithWhatClaimWouldPay() public {
        uint64 next = _tradeSettleAndRoll();
        uint256 total = book.totalCollateral();
        uint256 held = usdc.balanceOf(address(book));

        uint256 snapshot = vm.snapshotState();
        uint256 paid = _claim(EXPIRY, alice);
        vm.revertToState(snapshot);

        vm.prank(alice);
        uint256 rolled = book.claimInto(EXPIRY, next);
        assertEq(rolled, paid, "same amount as a claim");
        assertGt(rolled, 0);
        assertEq(_collateral(next, alice), rolled, "credited to the next series");
        assertEq(_collateral(EXPIRY, alice), 0);
        assertTrue(book.getAccount(EXPIRY, alice).claimed);
        assertEq(book.totalCollateral(), total, "nothing left the book");
        assertEq(usdc.balanceOf(address(book)), held, "no transfer");

        // The rolled collateral trades with no deposit.
        _fund(next, carol, 50_000e6);
        vm.prank(carol);
        book.place(next, RECEIVE, TICK, 500_000e6, false, 0);
        vm.prank(alice);
        assertEq(book.take(next, PAY, TICK, 500_000e6, 500_000e6, 32), 500_000e6);

        vm.startPrank(alice);
        vm.expectRevert(IRateOrderBookCore.AlreadyClaimed.selector);
        book.claim(EXPIRY, alice);
        vm.expectRevert(IRateOrderBookCore.AlreadyClaimed.selector);
        book.claimInto(EXPIRY, next);
        vm.stopPrank();
    }

    function test_claimInto_needsASettledSourceAndALiveTarget() public {
        _fund(alice, 50_000e6);
        uint64 next = EXPIRY + 1 days;
        vm.startPrank(alice);
        vm.expectRevert(IRateOrderBookCore.SeriesNotFinalized.selector);
        book.claimInto(EXPIRY, EXPIRY);
        vm.stopPrank();

        _settle(EXPIRY);
        vm.startPrank(alice);
        vm.expectRevert(IRateOrderBookCore.SeriesFinalized.selector);
        book.claimInto(EXPIRY, EXPIRY);
        vm.expectRevert(IRateOrderBookCore.SeriesNotOpen.selector);
        book.claimInto(EXPIRY, next);
        vm.stopPrank();

        _openNextSeries();
        vm.prank(alice);
        assertEq(book.claimInto(EXPIRY, next), 50_000e6, "an account that never traded rolls its deposit");
    }

    function test_take_revertsBelowMinFilled() public {
        _fund(alice, 50_000e6);
        _fund(bob, 50_000e6);
        uint64 id = _place(alice, RECEIVE, TICK, 300_000e6);

        vm.startPrank(bob);
        vm.expectRevert(IRateOrderBookCore.FillBelowMinimum.selector);
        book.take(EXPIRY, PAY, TICK, 500_000e6, 500_000e6, 32);
        assertEq(book.getOrder(id).remaining, 300_000e6, "the revert left the book as it was");
        assertEq(book.getAccount(EXPIRY, bob).indexUnits, 0);

        assertEq(book.take(EXPIRY, PAY, TICK, 500_000e6, 300_000e6, 32), 300_000e6, "met exactly");
        vm.stopPrank();
    }
}

contract FundingRateOrderBookClaimIntoTest is FundingRateOrderBookBase {
    uint16 internal constant TICK = CENTRE_TICK + 4;

    function test_claimInto_creditsTheNextSeriesWithWhatClaimWouldPay() public {
        _fund(alice, 50_000e6);
        _fund(bob, 50_000e6);
        _place(alice, RECEIVE, TICK, 1_000_000e6);
        assertEq(_take(bob, PAY, TICK, 1_000_000e6), 1_000_000e6);
        _settle(EXPIRY);
        uint64 next = EXPIRY + 1 days;
        book.openSeries(next);
        uint256 total = book.totalCollateral();

        uint256 snapshot = vm.snapshotState();
        uint256 paid = _claim(EXPIRY, bob);
        vm.revertToState(snapshot);

        vm.prank(bob);
        uint256 rolled = book.claimInto(EXPIRY, next);
        assertEq(rolled, paid);
        assertEq(_collateral(next, bob), rolled);
        assertEq(book.totalCollateral(), total);
    }
}
