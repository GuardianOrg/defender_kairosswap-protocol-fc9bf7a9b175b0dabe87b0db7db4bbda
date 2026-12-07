// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";
import { IRateOrderBookCore } from "../../contracts/rateorderbook/interfaces/IRateOrderBookCore.sol";
import { RateOrderBookBase } from "./RateOrderBookBase.sol";

/// @notice `cleanExpired` and the pause on new collateral.
contract RateOrderBookCleanExpiredTest is RateOrderBookBase {
    uint16 internal constant TICK = CENTRE_TICK + 2;
    uint64 internal constant LIFE = 15 minutes;
    address internal attacker = makeAddr("attacker");

    /// @dev `count` minimum orders at TICK that expire at OPEN_TIME + LIFE.
    function _spam(uint256 count) internal returns (uint64[] memory ids) {
        _fund(attacker, 1_000e6);
        ids = new uint64[](count);
        vm.startPrank(attacker);
        for (uint256 i; i < count; ++i) {
            (ids[i], ) = book.place(EXPIRY, RECEIVE, TICK, MIN_ORDER, true, uint64(OPEN_TIME + LIFE));
        }
        vm.stopPrank();
    }

    function test_cleanExpired_removesOnlyExpiredOrdersAndReleasesMargin() public {
        uint64[] memory spam = _spam(3);
        _fund(alice, 10_000e6);
        uint64 live = _place(alice, RECEIVE, TICK, MIN_ORDER);
        assertGt(_restingLoss(EXPIRY, attacker), 0);

        uint64[] memory ids = new uint64[](6);
        (ids[0], ids[1], ids[2], ids[3], ids[4]) = (spam[0], spam[1], spam[2], live, 999);
        ids[5] = spam[0]; // a repeat is skipped too

        // Nothing has expired yet.
        assertEq(book.cleanExpired(ids), 0);

        vm.warp(OPEN_TIME + LIFE + 1);
        vm.prank(carol); // anyone
        assertEq(book.cleanExpired(ids), 3, "the three expired orders");
        for (uint256 i; i < 3; ++i) assertEq(book.getOrder(spam[i]).owner, address(0));
        assertEq(book.getOrder(live).owner, alice, "a live order stays");
        assertEq(_restingLoss(EXPIRY, attacker), 0, "the owner's margin is released");
        (, , uint128 total, ) = book.getLevel(EXPIRY, RECEIVE, TICK);
        assertEq(total, MIN_ORDER, "only the live order is left at the level");
    }

    /// @dev The finding: 128 expired orders ahead of real liquidity used up a take's visits and it
    ///      filled nothing. Cleaning them in the same transaction lets the take fill.
    function test_cleanExpired_beforeATakeInOneMulticall() public {
        uint64[] memory spam = _spam(128);
        _fund(alice, 50_000e6);
        _place(alice, RECEIVE, TICK, 1_000_000e6);
        vm.warp(OPEN_TIME + LIFE + 1);
        _fund(bob, 50_000e6);

        uint256 snapshot = vm.snapshotState();
        assertEq(_take(bob, PAY, TICK, 1_000_000e6), 0, "positive control: starved without cleaning");
        vm.revertToState(snapshot);

        bytes[] memory calls = new bytes[](2);
        calls[0] = abi.encodeCall(book.cleanExpired, (spam));
        calls[1] = abi.encodeCall(book.take, (EXPIRY, PAY, TICK, 1_000_000e6, 1_000_000e6, 32));
        vm.prank(bob);
        book.multicall(calls);
        assertEq(book.getAccount(EXPIRY, bob).indexUnits > 0 ? 1 : 0, 1, "the take filled");
    }

    function test_cleanExpired_unblocksPostOnly() public {
        _fund(attacker, 1_000e6);
        vm.prank(attacker);
        (uint64 dead, ) = book.place(EXPIRY, PAY, CENTRE_TICK - 2, MIN_ORDER, true, uint64(OPEN_TIME + LIFE));
        vm.warp(OPEN_TIME + LIFE + 1);
        _fund(alice, 10_000e6);
        vm.prank(alice);
        vm.expectRevert(IRateOrderBookCore.WouldCross.selector);
        book.place(EXPIRY, RECEIVE, CENTRE_TICK - 2, MIN_ORDER, true, 0);

        uint64[] memory ids = new uint64[](1);
        ids[0] = dead;
        book.cleanExpired(ids);
        vm.prank(alice);
        (uint64 id, ) = book.place(EXPIRY, RECEIVE, CENTRE_TICK - 2, MIN_ORDER, true, 0);
        assertGt(id, 0, "rests once the dead order is gone");
    }

    function test_pause_stopsNewCollateralButNotCleaning() public {
        uint64[] memory spam = _spam(1);
        _fund(alice, 10_000e6);
        _settle(EXPIRY);
        uint64 next = _openNextSeries();
        vm.prank(owner);
        book.pause();

        vm.startPrank(alice);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        book.claimInto(EXPIRY, next);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        book.deposit(next, 1);
        assertEq(book.claim(EXPIRY, alice), 10_000e6, "claims to a wallet stay open");
        vm.stopPrank();

        assertEq(book.cleanExpired(spam), 1, "cleaning stays open");
    }
}
