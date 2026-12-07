// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { IRateOrderBookCore } from "../../contracts/rateorderbook/interfaces/IRateOrderBookCore.sol";
import { RateOrderBookBase } from "./RateOrderBookBase.sol";
import { FundingRateOrderBookBase } from "./FundingRateOrderBookBase.sol";

/// @notice Order margin per end of the range: collateral covers the position with any of its resting
///         orders filled, so a two-sided quote is margined for its larger side and an order that
///         reduces the position adds nothing. Run on both books through the hooks below.
abstract contract SideAwareLocksChecks {
    uint128 internal constant N = 1_000_000e6;

    function _centre() internal view virtual returns (uint16);
    function _fundAlice(uint256 amount) internal virtual;
    function _placeAs(address who, IRateOrderBookCore.Side side, uint16 tick, uint128 notional) internal virtual;
    function _takeAs(address who, IRateOrderBookCore.Side side, uint16 tick, uint128 notional)
        internal
        virtual
        returns (uint128);
    function _lockOf(IRateOrderBookCore.Side side, uint16 tick, uint128 notional) internal view virtual returns (uint256);
    function _used(address who) internal view virtual returns (uint256);
    function _required(address who) internal view virtual returns (uint256);
    function _units(address who) internal view virtual returns (int256);
    function _withdrawAs(address who, uint256 amount) internal virtual;
    function _freeOf(address who) internal view virtual returns (uint256);
    function _expectRevert(bytes4 selector) internal virtual;
    function _assertEq(uint256 a, uint256 b, string memory why) internal pure virtual;
    function _assertLe(uint256 a, uint256 b, string memory why) internal pure virtual;
    function _assertLt(uint256 a, uint256 b, string memory why) internal pure virtual;
    function _alice() internal view virtual returns (address);
    function _bob() internal view virtual returns (address);
    function _carol() internal view virtual returns (address);
    function _fundOther(address who, uint256 amount) internal virtual;

    function _check_twoSidedQuoteIsMarginedForOneSide() internal {
        IRateOrderBookCore.Side PAY = IRateOrderBookCore.Side.PAY_FIXED;
        IRateOrderBookCore.Side RECEIVE = IRateOrderBookCore.Side.RECEIVE_FIXED;
        uint16 bid = _centre() - 4;
        uint16 ask = _centre() + 4;
        uint256 bidLock = _lockOf(PAY, bid, N);
        uint256 askLock = _lockOf(RECEIVE, ask, N);
        uint256 larger = bidLock > askLock ? bidLock : askLock;

        // Funded for the larger side alone: adding both locks would have refused the second order.
        _fundAlice(larger + 1);
        _placeAs(_alice(), PAY, bid, N);
        _placeAs(_alice(), RECEIVE, ask, N);
        _assertLe(_used(_alice()), larger + 1, "margined for the larger side");
        _assertLt(_used(_alice()), bidLock + askLock, "less than both locks together");

        // Each side then fills in full, one after the other, with no order cancelled as underfunded.
        _fundOther(_bob(), 50_000e6);
        _fundOther(_carol(), 50_000e6);
        _assertEq(_takeAs(_bob(), RECEIVE, bid, N), N, "the bid fills");
        _assertEq(_takeAs(_carol(), PAY, ask, N), N, "then the offer fills");
        _assertEq(_units(_alice()) == 0 ? 0 : 1, 0, "flat, keeping the spread");
    }

    function _check_closingOrderAddsNothing() internal {
        IRateOrderBookCore.Side PAY = IRateOrderBookCore.Side.PAY_FIXED;
        IRateOrderBookCore.Side RECEIVE = IRateOrderBookCore.Side.RECEIVE_FIXED;
        uint16 tick = _centre() + 2;
        // Alice pays fixed on N against Bob's offer.
        _fundOther(_bob(), 50_000e6);
        _placeAs(_bob(), RECEIVE, tick, N);
        _fundAlice(50_000e6);
        _assertEq(_takeAs(_alice(), PAY, tick, N), N, "position opened");
        uint256 position = _required(_alice());
        _assertEq(_used(_alice()), position, "no orders: the position alone");

        // An offer that would close it, at the rate she pays, adds nothing.
        _placeAs(_alice(), RECEIVE, tick, uint128(N));
        _assertLe(_used(_alice()), position + 1, "the closing order adds nothing");

        // A bid on the same side adds its whole loss.
        uint16 bid = _centre() - 4;
        uint256 bidLock = _lockOf(PAY, bid, N);
        _placeAs(_alice(), PAY, bid, N);
        _assertLe(position + bidLock, _used(_alice()) + 2, "a same-side order adds its loss");
        _assertLe(_used(_alice()), position + bidLock + 2, "and no more");
    }

    function _check_withdrawRespectsRestingOrders() internal {
        IRateOrderBookCore.Side PAY = IRateOrderBookCore.Side.PAY_FIXED;
        IRateOrderBookCore.Side RECEIVE = IRateOrderBookCore.Side.RECEIVE_FIXED;
        _fundAlice(10_000e6);
        _placeAs(_alice(), PAY, _centre() - 4, N);
        _placeAs(_alice(), RECEIVE, _centre() + 4, N);
        uint256 free = _freeOf(_alice());
        _assertEq(free + _used(_alice()), 10_000e6, "free is collateral less what the orders need");
        _expectRevert(IRateOrderBookCore.InsufficientCollateral.selector);
        _withdrawAs(_alice(), free + 1);
        _withdrawAs(_alice(), free);
    }
}

contract RateOrderBookSideAwareLocksTest is RateOrderBookBase, SideAwareLocksChecks {
    function test_twoSidedQuoteIsMarginedForOneSide() public {
        _check_twoSidedQuoteIsMarginedForOneSide();
    }

    function test_closingOrderAddsNothing() public {
        _check_closingOrderAddsNothing();
    }

    function test_withdrawRespectsRestingOrders() public {
        _check_withdrawRespectsRestingOrders();
    }

    function _centre() internal pure override returns (uint16) {
        return CENTRE_TICK;
    }
    function _fundAlice(uint256 amount) internal override {
        _fund(alice, amount);
    }
    function _fundOther(address who, uint256 amount) internal override {
        _fund(who, amount);
    }
    function _placeAs(address who, IRateOrderBookCore.Side side, uint16 tick, uint128 notional) internal override {
        _place(who, side, tick, notional);
    }
    function _takeAs(
        address who,
        IRateOrderBookCore.Side side,
        uint16 tick,
        uint128 notional
    ) internal override returns (uint128) {
        return _take(who, side, tick, notional);
    }
    function _lockOf(IRateOrderBookCore.Side side, uint16 tick, uint128 notional) internal view override returns (uint256) {
        return book.previewLock(EXPIRY, side, tick, notional);
    }
    function _used(address who) internal view override returns (uint256) {
        return book.marginUsed(EXPIRY, who);
    }
    function _required(address who) internal view override returns (uint256 r) {
        (r, ) = book.requiredCollateral(EXPIRY, who);
    }
    function _freeOf(address who) internal view override returns (uint256 f) {
        (, f) = book.requiredCollateral(EXPIRY, who);
    }
    function _units(address who) internal view override returns (int256) {
        return book.getAccount(EXPIRY, who).indexUnits;
    }
    function _withdrawAs(address who, uint256 amount) internal override {
        vm.prank(who);
        book.withdraw(EXPIRY, amount, who);
    }
    function _expectRevert(bytes4 selector) internal override {
        vm.expectRevert(selector);
    }
    function _assertEq(uint256 a, uint256 b, string memory why) internal pure override {
        assertEq(a, b, why);
    }
    function _assertLe(uint256 a, uint256 b, string memory why) internal pure override {
        assertLe(a, b, why);
    }
    function _assertLt(uint256 a, uint256 b, string memory why) internal pure override {
        assertLt(a, b, why);
    }
    function _alice() internal view override returns (address) {
        return alice;
    }
    function _bob() internal view override returns (address) {
        return bob;
    }
    function _carol() internal view override returns (address) {
        return carol;
    }
}

contract FundingRateOrderBookSideAwareLocksTest is FundingRateOrderBookBase, SideAwareLocksChecks {
    function test_twoSidedQuoteIsMarginedForOneSide() public {
        _check_twoSidedQuoteIsMarginedForOneSide();
    }

    function test_closingOrderAddsNothing() public {
        _check_closingOrderAddsNothing();
    }

    function test_withdrawRespectsRestingOrders() public {
        _check_withdrawRespectsRestingOrders();
    }

    function _centre() internal pure override returns (uint16) {
        return CENTRE_TICK;
    }
    function _fundAlice(uint256 amount) internal override {
        _fund(alice, amount);
    }
    function _fundOther(address who, uint256 amount) internal override {
        _fund(who, amount);
    }
    function _placeAs(address who, IRateOrderBookCore.Side side, uint16 tick, uint128 notional) internal override {
        _place(who, side, tick, notional);
    }
    function _takeAs(
        address who,
        IRateOrderBookCore.Side side,
        uint16 tick,
        uint128 notional
    ) internal override returns (uint128) {
        return _take(who, side, tick, notional);
    }
    function _lockOf(IRateOrderBookCore.Side side, uint16 tick, uint128 notional) internal view override returns (uint256) {
        return book.previewLock(EXPIRY, side, tick, notional);
    }
    function _used(address who) internal view override returns (uint256) {
        return book.marginUsed(EXPIRY, who);
    }
    function _required(address who) internal view override returns (uint256 r) {
        (r, ) = book.requiredCollateral(EXPIRY, who);
    }
    function _freeOf(address who) internal view override returns (uint256 f) {
        (, f) = book.requiredCollateral(EXPIRY, who);
    }
    function _units(address who) internal view override returns (int256) {
        return book.getAccount(EXPIRY, who).indexUnits;
    }
    function _withdrawAs(address who, uint256 amount) internal override {
        vm.prank(who);
        book.withdraw(EXPIRY, amount, who);
    }
    function _expectRevert(bytes4 selector) internal override {
        vm.expectRevert(selector);
    }
    function _assertEq(uint256 a, uint256 b, string memory why) internal pure override {
        assertEq(a, b, why);
    }
    function _assertLe(uint256 a, uint256 b, string memory why) internal pure override {
        assertLe(a, b, why);
    }
    function _assertLt(uint256 a, uint256 b, string memory why) internal pure override {
        assertLt(a, b, why);
    }
    function _alice() internal view override returns (address) {
        return alice;
    }
    function _bob() internal view override returns (address) {
        return bob;
    }
    function _carol() internal view override returns (address) {
        return carol;
    }
}
