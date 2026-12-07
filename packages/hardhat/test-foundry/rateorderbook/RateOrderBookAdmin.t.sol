// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";
import { IRateOrderBookCore } from "../../contracts/rateorderbook/interfaces/IRateOrderBookCore.sol";
import { RateOrderBookBase } from "./RateOrderBookBase.sol";

/// @notice The owner's controls: pausing and resuming, the fee recipient, and handing ownership over.
contract RateOrderBookAdminTest is RateOrderBookBase {
    uint128 internal constant N = 1_000_000e6;

    address internal newOwner = makeAddr("newOwner");
    address internal newTreasury = makeAddr("newTreasury");

    // ───────────────────────────── pause / unpause ─────────────────────────────

    /// @dev Everything a pause stops works again once the owner unpauses.
    function test_unpause_restoresTrading() public {
        _fund(alice, 10_000e6);
        usdc.mint(bob, 10_000e6);
        vm.prank(bob);
        usdc.approve(address(book), 10_000e6);

        vm.prank(owner);
        book.pause();
        assertTrue(book.paused());

        vm.prank(alice);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        book.place(EXPIRY, RECEIVE, CENTRE_TICK, N, false, 0);
        vm.prank(bob);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        book.deposit(EXPIRY, 10_000e6);

        vm.prank(owner);
        book.unpause();
        assertFalse(book.paused());

        // Deposit, rest, take: the series trades as before.
        vm.prank(bob);
        book.deposit(EXPIRY, 10_000e6);
        _place(alice, RECEIVE, CENTRE_TICK, N);
        assertEq(_take(bob, PAY, CENTRE_TICK, N), N);
        assertGt(book.getAccount(EXPIRY, bob).indexUnits, 0);
        assertLt(book.getAccount(EXPIRY, alice).indexUnits, 0);
    }

    /// @dev A paused book opens no series; unpaused, the same series opens.
    function test_unpause_restoresOpeningSeries() public {
        uint64 next = EXPIRY + 1 days;
        vm.warp(EXPIRY + 1 hours);
        vm.prank(owner);
        book.pause();
        vm.expectRevert(Pausable.EnforcedPause.selector);
        book.openSeries(next);

        vm.prank(owner);
        book.unpause();
        book.openSeries(next);
        assertGt(book.getSeries(next).openedAt, 0);
    }

    function test_unpause_onlyWhenPaused() public {
        vm.prank(owner);
        vm.expectRevert(Pausable.ExpectedPause.selector);
        book.unpause();

        vm.startPrank(owner);
        book.pause();
        vm.expectRevert(Pausable.EnforcedPause.selector);
        book.pause();
        vm.stopPrank();
    }

    // ───────────────────────────── treasury ─────────────────────────────

    /// @dev Fees accrued before the change go to the new treasury when collected: the recipient is read at
    ///      collection, not when a fee is charged.
    function test_setTreasury_redirectsCollectedFees() public {
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        _place(alice, RECEIVE, CENTRE_TICK, N);
        _take(bob, PAY, CENTRE_TICK, N);
        uint256 accrued = book.treasuryAccrued();
        assertGt(accrued, 0);

        vm.expectEmit(address(book));
        emit IRateOrderBookCore.TreasurySet(newTreasury);
        vm.prank(owner);
        book.setTreasury(newTreasury);
        assertEq(book.treasury(), newTreasury);

        book.collectFees();
        assertEq(usdc.balanceOf(newTreasury), accrued);
        assertEq(usdc.balanceOf(treasury), 0);
        assertEq(book.treasuryAccrued(), 0);
    }

    function test_setTreasury_rejectsZeroAddress() public {
        vm.prank(owner);
        vm.expectRevert(IRateOrderBookCore.ZeroAddress.selector);
        book.setTreasury(address(0));
        assertEq(book.treasury(), treasury);
    }

    // ───────────────────────────── ownership ─────────────────────────────

    /// @dev Two steps: the current owner keeps control until the new one accepts, and only the nominee
    ///      can accept.
    function test_ownership_twoStepHandover() public {
        vm.prank(owner);
        book.transferOwnership(newOwner);
        assertEq(book.owner(), owner);
        assertEq(book.pendingOwner(), newOwner);

        // Before accepting, the nominee has no powers and the owner keeps them.
        vm.prank(newOwner);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, newOwner));
        book.pause();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        book.acceptOwnership();

        vm.prank(newOwner);
        book.acceptOwnership();
        assertEq(book.owner(), newOwner);
        assertEq(book.pendingOwner(), address(0));

        // The old owner is locked out; the new one has every control.
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, owner));
        book.setTreasury(newTreasury);
        vm.startPrank(newOwner);
        book.setTreasury(newTreasury);
        book.pause();
        book.unpause();
        vm.stopPrank();
        assertEq(book.treasury(), newTreasury);
    }

    /// @dev A nomination can be replaced before it is accepted; the replaced nominee can't accept.
    function test_ownership_nominationCanBeReplaced() public {
        vm.startPrank(owner);
        book.transferOwnership(alice);
        book.transferOwnership(newOwner);
        vm.stopPrank();

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        book.acceptOwnership();
        vm.prank(newOwner);
        book.acceptOwnership();
        assertEq(book.owner(), newOwner);
    }

    // ───────────────────────────── recipients and renouncing ─────────────────────────────

    /// @dev Tokens sent to the book itself would sit outside every account: refused.
    function test_recipient_cannotBeTheBook() public {
        _fund(alice, 10_000e6);
        vm.prank(alice);
        vm.expectRevert(IRateOrderBookCore.InvalidRecipient.selector);
        book.withdraw(EXPIRY, 1_000e6, address(book));

        _settle(EXPIRY);
        vm.prank(alice);
        vm.expectRevert(IRateOrderBookCore.InvalidRecipient.selector);
        book.claim(EXPIRY, address(book));
        vm.prank(owner);
        vm.expectRevert(IRateOrderBookCore.InvalidRecipient.selector);
        book.setTreasury(address(book));

        // The same calls to a real address still work.
        vm.prank(alice);
        assertEq(book.claim(EXPIRY, alice), 10_000e6);
    }

    /// @dev Ownership can be handed over but never given up, by the owner or anyone else.
    function test_renounceOwnership_isDisabled() public {
        vm.prank(owner);
        vm.expectRevert(IRateOrderBookCore.RenounceDisabled.selector);
        book.renounceOwnership();
        vm.prank(alice);
        vm.expectRevert(IRateOrderBookCore.RenounceDisabled.selector);
        book.renounceOwnership();
        assertEq(book.owner(), owner);
    }

    // ───────────────────────────── access ─────────────────────────────

    /// @dev Every admin function refuses anyone but the owner.
    function test_adminFunctions_ownerOnly() public {
        bytes memory unauthorized = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice);
        vm.startPrank(alice);
        vm.expectRevert(unauthorized);
        book.pause();
        vm.expectRevert(unauthorized);
        book.unpause();
        vm.expectRevert(unauthorized);
        book.setTreasury(newTreasury);
        vm.expectRevert(unauthorized);
        book.setFees(TAKER_FEE, 0);
        vm.expectRevert(unauthorized);
        book.setMaxOpenInterest(1);
        vm.expectRevert(unauthorized);
        book.raiseSeriesOpenInterest(EXPIRY, type(uint128).max);
        vm.expectRevert(unauthorized);
        book.setMaxTotalCollateral(1);
        vm.expectRevert(unauthorized);
        book.setBandHalfWidth(BAND);
        vm.expectRevert(unauthorized);
        book.transferOwnership(alice);
        vm.stopPrank();
    }
}
