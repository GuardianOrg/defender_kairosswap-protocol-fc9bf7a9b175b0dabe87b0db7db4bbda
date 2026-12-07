// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Test } from "forge-std/Test.sol";
import { FundingRateOrderBook } from "../../contracts/rateorderbook/FundingRateOrderBook.sol";
import { IRateOrderBookCore } from "../../contracts/rateorderbook/interfaces/IRateOrderBookCore.sol";
import { IFundingIndexSource } from "../../contracts/rateorderbook/interfaces/IFundingIndexSource.sol";
import { TestUSDC } from "./RateOrderBookBase.sol";

/// @notice Hourly funding feed: each reported hour adds the current hourly rate to the running total.
contract MockFundingSource is IFundingIndexSource {
    mapping(uint256 hour => int256) public cumulative;
    uint256 public immutable firstHour;
    uint256 internal _latest;
    int256 public hourly; // WAD fraction per hour
    bool public down;

    constructor(uint256 firstHour_, int256 hourly_) {
        firstHour = firstHour_;
        _latest = firstHour_;
        hourly = hourly_;
    }

    function setHourly(int256 hourly_) external {
        hourly = hourly_;
    }

    function setDown(bool down_) external {
        down = down_;
    }

    /// @notice Reports every hour after the latest one through `hour` at the current rate.
    function reportThrough(uint256 hour) public {
        for (uint256 h = _latest + 1; h <= hour; ++h) {
            cumulative[h] = cumulative[h - 1] + hourly;
        }
        if (hour > _latest) _latest = hour;
    }

    function reportNow() external {
        reportThrough(block.timestamp / 1 hours);
    }

    function latestFundingHour() external view returns (uint256) {
        require(!down, "source down");
        return _latest;
    }

    function cumulativeFundingAt(uint256 hour) external view returns (int256, bool) {
        require(!down, "source down");
        if (hour < firstHour || hour > _latest) return (0, false);
        return (cumulative[hour], true);
    }
}

abstract contract FundingRateOrderBookBase is Test {
    uint256 internal constant WAD = 1e18;
    uint256 internal constant RAY = 1e27;
    uint256 internal constant YEAR = 365 days;
    uint256 internal constant INDEX_BASE = 1e36;

    uint256 internal constant MIDNIGHT_OCT1 = 1_790_812_800; // 2026-10-01 00:00:00 UTC
    uint256 internal constant HISTORY_START = MIDNIGHT_OCT1 - 2 days;
    uint256 internal constant OPEN_TIME = MIDNIGHT_OCT1 + 1 hours + 5 minutes;
    uint64 internal constant EXPIRY = uint64(MIDNIGHT_OCT1 + 1 days); // 2026-10-02 00:00 UTC
    uint32 internal constant CUTOFF = 15 minutes;

    uint64 internal constant TICK_SIZE = 5e13; // 0.5 bp
    uint16 internal constant MAX_TICK = 8000; // -10% .. 30%
    int64 internal constant MIN_RATE = -1e17; // -10%
    uint16 internal constant ZERO_TICK = 2000; // 0%
    uint128 internal constant MIN_ORDER = 10_000e6;
    uint64 internal constant TAKER_FEE = 5e13; // 0.5 bp per year
    uint64 internal constant BAND = 2e17; // ±20%
    int256 internal constant HOURLY = 1.25e13; // 0.00125% an hour = 10.95% a year
    uint16 internal constant CENTRE_TICK = 4190; // 10.95%

    IRateOrderBookCore.Side internal constant PAY = IRateOrderBookCore.Side.PAY_FIXED;
    IRateOrderBookCore.Side internal constant RECEIVE = IRateOrderBookCore.Side.RECEIVE_FIXED;

    FundingRateOrderBook internal book;
    MockFundingSource internal source;
    TestUSDC internal usdc;

    address internal owner = makeAddr("owner");
    address internal treasury = makeAddr("treasury");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");
    address internal dave = makeAddr("dave");

    function setUp() public virtual {
        usdc = new TestUSDC();
        (book, source) = _deploy(_config(), HOURLY);
        book.openSeries(EXPIRY);
    }

    /// @dev A source with two days of history at `hourly`, reported through OPEN_TIME's hour.
    function _deploy(
        IRateOrderBookCore.Config memory cfg,
        int256 hourly
    ) internal returns (FundingRateOrderBook b, MockFundingSource src) {
        vm.warp(OPEN_TIME);
        src = new MockFundingSource(HISTORY_START / 1 hours, hourly);
        src.reportNow();
        cfg.indexSource = address(src);
        b = new FundingRateOrderBook(cfg, MIN_RATE);
    }

    function _config() internal view virtual returns (IRateOrderBookCore.Config memory) {
        return
            IRateOrderBookCore.Config({
                indexSource: address(1), // replaced by _deploy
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

    /// @dev Moves to `t` and reports every hour up to it.
    function _warpReported(uint256 t) internal {
        vm.warp(t);
        source.reportNow();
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
        address who,
        IRateOrderBookCore.Side side,
        uint16 tick,
        uint128 notional
    ) internal returns (uint64 id) {
        vm.prank(who);
        (id, ) = book.place(EXPIRY, side, tick, notional, false, 0);
    }

    function _take(
        address who,
        IRateOrderBookCore.Side side,
        uint16 limitTick,
        uint128 notional
    ) internal returns (uint128) {
        vm.prank(who);
        return book.take(EXPIRY, side, limitTick, notional, 0, 32);
    }

    /// @dev Reports the expiry hour just after expiry, then finalizes.
    function _settle(uint64 expiry) internal {
        _warpReported(expiry + 2 minutes);
        book.finalize(expiry);
    }

    function _claim(uint64 expiry, address who) internal returns (uint256) {
        vm.prank(who);
        return book.claim(expiry, who);
    }

    /// @dev Everything the account's resting orders could lose, at both ends: zero with none resting.
    function _restingLoss(uint64 expiry, address who) internal view returns (uint256) {
        IRateOrderBookCore.Account memory a = book.getAccount(expiry, who);
        return uint256(a.restingLossLo) + a.restingLossHi;
    }

    function _collateral(uint64 expiry, address who) internal view returns (uint256) {
        return book.getAccount(expiry, who).collateral;
    }

    function _rate(uint16 tick) internal pure returns (int256) {
        return int256(MIN_RATE) + int256(uint256(tick) * TICK_SIZE);
    }

    /// @dev The book's index at `hour` as the source reported it.
    function _indexOf(uint256 hour) internal view returns (uint256) {
        return uint256(int256(INDEX_BASE) + source.cumulative(hour) * 1e9);
    }

    function _clamp(uint256 x, uint256 lo, uint256 hi) internal pure returns (uint256) {
        return
            x < lo
                ? lo
                : x > hi
                    ? hi
                    : x;
    }

    /// @dev `index` moved by `rate` (WAD per year) over `hours_`, as the book computes it.
    function _shift(uint256 index, int256 rate, uint256 hours_) internal pure returns (uint256) {
        return uint256(int256(index) + (rate * int256(hours_ * 1e9)) / 8760);
    }
}
