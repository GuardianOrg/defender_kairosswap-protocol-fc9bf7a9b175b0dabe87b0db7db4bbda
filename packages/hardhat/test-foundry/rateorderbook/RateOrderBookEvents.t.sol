// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Vm } from "forge-std/Vm.sol";
import { IRateOrderBookCore } from "../../contracts/rateorderbook/interfaces/IRateOrderBookCore.sol";
import { RateOrderBookBase } from "./RateOrderBookBase.sol";
import { FundingRateOrderBookBase } from "./FundingRateOrderBookBase.sol";

/// @notice An order's losses as its events report them: what OrderPlaced recorded at each end, and
///         what each Filled and the closing OrderCancelled released.
abstract contract LockEvents {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 internal placedLo;
    uint256 internal placedHi;
    uint256 internal releasedLo;
    uint256 internal releasedHi;

    /// @dev Adds the recorded logs' loss flows for `orderId` to the running totals.
    function _readLocks(uint64 orderId) internal {
        Vm.Log[] memory logs = VM.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            bytes32 t = logs[i].topics[0];
            if (logs[i].topics.length < 2 || uint256(logs[i].topics[1]) != orderId) continue;
            if (t == IRateOrderBookCore.OrderPlaced.selector) {
                (, , , , uint128 lo, uint128 hi) = abi.decode(
                    logs[i].data,
                    (uint8, uint16, uint128, uint64, uint128, uint128)
                );
                placedLo += lo;
                placedHi += hi;
            } else if (t == IRateOrderBookCore.Filled.selector) {
                (, , , , , , , , , uint128 lo, uint128 hi) = abi.decode(
                    logs[i].data,
                    (address, uint8, uint16, uint128, uint256, uint256, uint256, uint256, uint256, uint128, uint128)
                );
                releasedLo += lo;
                releasedHi += hi;
            } else if (t == IRateOrderBookCore.OrderCancelled.selector) {
                (, , uint128 lo, uint128 hi) = abi.decode(logs[i].data, (uint8, uint128, uint128, uint128));
                releasedLo += lo;
                releasedHi += hi;
            }
        }
    }

    /// @dev What the events say the account's sums should hold now.
    function _restingByEvents() internal view returns (uint256 lo, uint256 hi) {
        return (placedLo - releasedLo, placedHi - releasedHi);
    }
}

contract RateOrderBookEventsTest is RateOrderBookBase, LockEvents {
    uint16 internal constant TICK = CENTRE_TICK + 4;

    /// @dev Alice's resting loss sums: this order is her only one.
    function _locked() internal view returns (uint256 lo, uint256 hi) {
        IRateOrderBookCore.Account memory a = book.getAccount(EXPIRY, alice);
        return (a.restingLossLo, a.restingLossHi);
    }

    function _assertTracked(string memory why) internal view {
        (uint256 lo, uint256 hi) = _locked();
        (uint256 eLo, uint256 eHi) = _restingByEvents();
        assertEq(lo, eLo, why);
        assertEq(hi, eHi, why);
    }

    function test_lockEvents_partialFillThenCancel() public {
        _fund(alice, 50_000e6);
        _fund(bob, 50_000e6);
        vm.recordLogs();
        uint64 id = _place(alice, RECEIVE, TICK, 300_000e6);
        _readLocks(id);
        assertGt(placedHi, 0, "a receive order loses at the high end");
        _assertTracked("placed");

        for (uint256 i; i < 2; ++i) {
            vm.warp(block.timestamp + 1 hours);
            assertEq(_take(bob, PAY, TICK, 100_000e6), 100_000e6);
            _readLocks(id);
            _assertTracked("events track the maker's sums through each fill");
        }

        uint64[] memory ids = new uint64[](1);
        ids[0] = id;
        vm.prank(alice);
        book.cancel(ids);
        _readLocks(id);
        assertEq(_restingLoss(EXPIRY, alice), 0);
        assertEq(releasedLo, placedLo, "every loss recorded is released by a fill or the cancel");
        assertEq(releasedHi, placedHi);
    }

    function test_lockEvents_dustRemainderCancelledAfterFill() public {
        _fund(alice, 50_000e6);
        _fund(bob, 50_000e6);
        vm.recordLogs();
        uint64 id = _place(alice, RECEIVE, TICK, 300_000e6);
        assertEq(_take(bob, PAY, TICK, 300_000e6 - MIN_ORDER / 2), 300_000e6 - MIN_ORDER / 2);
        _readLocks(id);
        assertEq(book.getOrder(id).owner, address(0), "dust remainder cancelled");
        assertEq(_restingLoss(EXPIRY, alice), 0);
        assertEq(releasedLo, placedLo);
        assertEq(releasedHi, placedHi);
    }
}

contract FundingRateOrderBookEventsTest is FundingRateOrderBookBase, LockEvents {
    uint16 internal constant TICK = CENTRE_TICK + 4;

    /// @dev Alice's resting loss sums: this order is her only one.
    function _locked() internal view returns (uint256 lo, uint256 hi) {
        IRateOrderBookCore.Account memory a = book.getAccount(EXPIRY, alice);
        return (a.restingLossLo, a.restingLossHi);
    }

    function _assertTracked(string memory why) internal view {
        (uint256 lo, uint256 hi) = _locked();
        (uint256 eLo, uint256 eHi) = _restingByEvents();
        assertEq(lo, eLo, why);
        assertEq(hi, eHi, why);
    }

    function test_lockEvents_partialFillThenCancel() public {
        _fund(alice, 50_000e6);
        _fund(bob, 50_000e6);
        vm.recordLogs();
        uint64 id = _place(alice, RECEIVE, TICK, 300_000e6);
        _readLocks(id);
        assertGt(placedHi, 0, "a receive order loses at the high end");
        _assertTracked("placed");

        for (uint256 i; i < 2; ++i) {
            _warpReported(block.timestamp + 1 hours);
            assertEq(_take(bob, PAY, TICK, 100_000e6), 100_000e6);
            _readLocks(id);
            _assertTracked("events track the maker's sums through each fill");
        }

        uint64[] memory ids = new uint64[](1);
        ids[0] = id;
        vm.prank(alice);
        book.cancel(ids);
        _readLocks(id);
        assertEq(_restingLoss(EXPIRY, alice), 0);
        assertEq(releasedLo, placedLo, "every loss recorded is released by a fill or the cancel");
        assertEq(releasedHi, placedHi);
    }

    function test_lockEvents_dustRemainderCancelledAfterFill() public {
        _fund(alice, 50_000e6);
        _fund(bob, 50_000e6);
        vm.recordLogs();
        uint64 id = _place(alice, RECEIVE, TICK, 300_000e6);
        assertEq(_take(bob, PAY, TICK, 300_000e6 - MIN_ORDER / 2), 300_000e6 - MIN_ORDER / 2);
        _readLocks(id);
        assertEq(book.getOrder(id).owner, address(0), "dust remainder cancelled");
        assertEq(_restingLoss(EXPIRY, alice), 0);
        assertEq(releasedLo, placedLo);
        assertEq(releasedHi, placedHi);
    }
}
