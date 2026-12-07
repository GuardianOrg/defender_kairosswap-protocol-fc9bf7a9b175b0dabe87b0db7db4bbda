// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Test } from "forge-std/Test.sol";
import { ERC20 } from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import { RateOrderBook } from "../../contracts/rateorderbook/RateOrderBook.sol";
import { IRateOrderBookCore } from "../../contracts/rateorderbook/interfaces/IRateOrderBookCore.sol";
import { ICumulativeIndexSource } from "../../contracts/rateorderbook/interfaces/ICumulativeIndexSource.sol";

/// @notice Index that grows at a settable simple rate, so the realized rate over any window is exact.
contract MockIndexSource is ICumulativeIndexSource {
    uint256 public anchorIndex = 1e27;
    uint256 public anchorTime;
    uint256 public rate;
    bool public valid = true;
    bool public down;

    constructor(uint256 rate_) {
        anchorTime = block.timestamp;
        rate = rate_;
    }

    function current() public view returns (uint256) {
        return anchorIndex + (anchorIndex * rate * (block.timestamp - anchorTime)) / (1e18 * 365 days);
    }

    function setRate(uint256 rate_) external {
        anchorIndex = current();
        anchorTime = block.timestamp;
        rate = rate_;
    }

    /// @dev Jumps the index to `index_` (below an earlier read, to roll it back) and grows on from there.
    function setIndex(uint256 index_) external {
        anchorIndex = index_;
        anchorTime = block.timestamp;
    }

    function setValid(bool valid_) external {
        valid = valid_;
    }

    function setDown(bool down_) external {
        down = down_;
    }

    function getCumulativeIndex() external view returns (uint256, bool) {
        require(!down, "source down");
        return (current(), valid);
    }
}

contract TestUSDC is ERC20 {
    constructor() ERC20("USD Coin", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

abstract contract RateOrderBookBase is Test {
    uint256 internal constant WAD = 1e18;
    uint256 internal constant YEAR = 365 days;

    uint256 internal constant MIDNIGHT_OCT1 = 1_790_812_800; // 2026-10-01 00:00:00 UTC
    uint256 internal constant SETUP_TIME = MIDNIGHT_OCT1 - 23 hours; // first checkpoint
    uint256 internal constant OPEN_TIME = SETUP_TIME + 24 hours; // 2026-10-01 01:00 UTC
    uint64 internal constant EXPIRY = uint64(MIDNIGHT_OCT1 + 1 days); // 2026-10-02 00:00 UTC
    uint32 internal constant CUTOFF = 15 minutes;

    uint64 internal constant TICK_SIZE = 5e13; // 0.5 bp
    uint16 internal constant MAX_TICK = 6000; // 30%
    uint128 internal constant MIN_ORDER = 10_000e6;
    uint64 internal constant TAKER_FEE = 5e13; // 0.5 bp per year
    uint64 internal constant BAND = 15e15; // ±1.5%
    uint256 internal constant BASE_RATE = 5e16; // 5%
    uint16 internal constant CENTRE_TICK = 1000; // 5%

    IRateOrderBookCore.Side internal constant PAY = IRateOrderBookCore.Side.PAY_FIXED;
    IRateOrderBookCore.Side internal constant RECEIVE = IRateOrderBookCore.Side.RECEIVE_FIXED;

    RateOrderBook internal book;
    MockIndexSource internal source;
    TestUSDC internal usdc;

    address internal owner = makeAddr("owner");
    address internal treasury = makeAddr("treasury");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");
    address internal dave = makeAddr("dave");

    function setUp() public virtual {
        vm.warp(SETUP_TIME);
        source = new MockIndexSource(BASE_RATE);
        usdc = new TestUSDC();
        book = new RateOrderBook(_config(), 0, 0);
        book.poke();
        vm.warp(OPEN_TIME);
        book.openSeries(EXPIRY);
    }

    function _config() internal view virtual returns (IRateOrderBookCore.Config memory) {
        return
            IRateOrderBookCore.Config({
                indexSource: address(source),
                collateralToken: address(usdc),
                owner: owner,
                treasury: treasury,
                seriesLength: 1 days,
                seriesSpacing: 1 days,
                expiryOffset: 0,
                cutoff: CUTOFF,
                tickSize: TICK_SIZE,
                maxTick: MAX_TICK,
                minOrderNotional: MIN_ORDER,
                takerFeeRate: TAKER_FEE,
                makerRebateRate: 0,
                maxOpenInterest: type(uint128).max,
                maxTotalCollateral: type(uint128).max,
                bandHalfWidth: BAND
            });
    }

    function _fund(uint64 expiry, address who, uint256 amount) internal {
        usdc.mint(who, amount);
        vm.startPrank(who);
        usdc.approve(address(book), amount);
        book.deposit(expiry, amount);
        vm.stopPrank();
    }

    function _fund(address who, uint256 amount) internal {
        _fund(EXPIRY, who, amount);
    }

    function _place(
        uint64 expiry,
        address who,
        IRateOrderBookCore.Side side,
        uint16 tick,
        uint128 notional
    ) internal returns (uint64 orderId, uint128 filled) {
        vm.prank(who);
        return book.place(expiry, side, tick, notional, false, 0);
    }

    function _place(
        address who,
        IRateOrderBookCore.Side side,
        uint16 tick,
        uint128 notional
    ) internal returns (uint64 orderId) {
        (orderId, ) = _place(EXPIRY, who, side, tick, notional);
    }

    function _take(
        uint64 expiry,
        address who,
        IRateOrderBookCore.Side side,
        uint16 limitTick,
        uint128 notional
    ) internal returns (uint128) {
        vm.prank(who);
        return book.take(expiry, side, limitTick, notional, 0, 32);
    }

    function _take(
        address who,
        IRateOrderBookCore.Side side,
        uint16 limitTick,
        uint128 notional
    ) internal returns (uint128) {
        return _take(EXPIRY, who, side, limitTick, notional);
    }

    /// @dev Observations one second either side of expiry, then finalize.
    function _settle(uint64 expiry) internal {
        vm.warp(expiry - 1);
        book.pokeSeries(expiry);
        vm.warp(expiry + 1);
        book.pokeSeries(expiry);
        book.finalize(expiry);
    }

    function _claim(uint64 expiry, address who) internal returns (uint256) {
        vm.prank(who);
        return book.claim(expiry, who);
    }

    /// @dev Opens the series expiring one day after EXPIRY (checkpoints from setUp still qualify).
    function _openNextSeries() internal returns (uint64 next) {
        next = EXPIRY + 1 days;
        vm.warp(EXPIRY + 1 hours);
        book.openSeries(next);
    }

    /// @dev Everything the account's resting orders could lose, at both ends: zero with none resting.
    function _restingLoss(uint64 expiry, address who) internal view returns (uint256) {
        IRateOrderBookCore.Account memory a = book.getAccount(expiry, who);
        return uint256(a.restingLossLo) + a.restingLossHi;
    }

    function _collateral(uint64 expiry, address who) internal view returns (uint256) {
        return book.getAccount(expiry, who).collateral;
    }
}
