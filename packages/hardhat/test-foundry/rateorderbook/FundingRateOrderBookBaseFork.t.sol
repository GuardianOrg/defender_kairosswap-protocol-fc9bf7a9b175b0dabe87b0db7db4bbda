// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Test } from "forge-std/Test.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { FundingRateOrderBook } from "../../contracts/rateorderbook/FundingRateOrderBook.sol";
import { IFundingRateOrderBook } from "../../contracts/rateorderbook/interfaces/IFundingRateOrderBook.sol";
import { IRateOrderBookCore } from "../../contracts/rateorderbook/interfaces/IRateOrderBookCore.sol";
import { CreFundingFeed } from "../../contracts/dev/oracles/cre/CreFundingFeed.sol";

/// @notice The funding book at its launch config (deploy/rateorderbook/02_deploy_funding_rate_order_book.ts)
///         on the CRE funding feed deployed on Base: a series opened on the feed's real history, then hours
///         after the fork block delivered as the forwarder would, under the feed's pinned workflow ID.
///         Skips unless BASE_FORK_RPC_URL is set (optionally pinned with BASE_FORK_BLOCK, after the feed's
///         deploy).
contract FundingRateOrderBookBaseForkTest is Test {
    address internal constant BASE_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    /// @dev deployments/base/CreFundingFeed_hl_btc.json
    address internal constant FEED = 0x037c26656c63008EfdF18712E284BeD95fd31014;

    int64 internal constant MIN_RATE = -3e17;
    uint64 internal constant TICK_SIZE = 5e13;
    uint64 internal constant BAND = 1e17;
    /// @dev Hyperliquid's baseline funding, 0.00125% an hour (10.95% a year).
    int256 internal constant BASELINE_HOURLY = 125e11;
    uint128 internal constant NOTIONAL = 1_000_000e6;
    uint256 internal constant DEPOSIT = 2_000e6;

    FundingRateOrderBook internal book;
    CreFundingFeed internal feed = CreFundingFeed(FEED);
    address internal maker = makeAddr("maker");
    address internal taker = makeAddr("taker");
    bool internal forkReady;

    function setUp() public {
        string memory rpc = vm.envOr("BASE_FORK_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return;
        uint256 forkBlock = vm.envOr("BASE_FORK_BLOCK", uint256(0));
        if (forkBlock == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, forkBlock);
        if (FEED.code.length == 0) {
            emit log("SKIPPED: the fork block is before the CRE funding feed's deploy");
            return;
        }
        forkReady = true;

        book = new FundingRateOrderBook(
            IRateOrderBookCore.Config({
                indexSource: FEED,
                collateralToken: BASE_USDC,
                owner: address(this),
                treasury: makeAddr("treasury"),
                seriesLength: 1 days,
                seriesSpacing: 1 days,
                expiryOffset: 0,
                cutoff: 15 minutes,
                tickSize: TICK_SIZE,
                maxTick: 20_000,
                minOrderNotional: 10_000e6,
                takerFeeRate: 25e13,
                makerRebateRate: 0,
                maxOpenInterest: 100_000_000e6,
                maxTotalCollateral: 10_000e6,
                bandHalfWidth: BAND
            }),
            MIN_RATE
        );
    }

    modifier onFork() {
        if (!forkReady) {
            vm.skip(true);
            return;
        }
        _;
    }

    function test_fork_feedIsPinnedAndCurrent() public onFork {
        assertTrue(feed.expectedWorkflowId() != bytes32(0), "pinned to a workflow");
        uint256 latest = feed.latestFundingHour();
        assertGe(latest + 1, block.timestamp / 1 hours, "reported through the current or previous hour");
        (, bool banded) = feed.cumulativeFundingAt(latest - 24);
        assertTrue(banded, "the 24 hours a series opens on");
    }

    /// @dev A whole day at the baseline rate: the band centres on the feed's real trailing 24 hours, a
    ///      trade at the centre, settlement on the expiry hour as reported, and every token accounted for.
    function test_fork_dayOnLiveFeed() public onFork {
        uint64 expiry = _openNextSeries();
        IFundingRateOrderBook.Series memory s = book.getSeries(expiry);
        uint256 hour = (expiry - 1 days) / 1 hours;
        (int256 now_, ) = feed.cumulativeFundingAt(hour);
        (int256 past, ) = feed.cumulativeFundingAt(hour - 24);
        assertEq(s.bandCentre, ((now_ - past) * 8760) / 24, "centre is the feed's trailing 24h, annualized");

        _trade(expiry, _tickOf(s.bandCentre));
        _settleAt(expiry, BASELINE_HOURLY);

        s = book.getSeries(expiry);
        assertFalse(s.fallbackSettled, "settled on the feed, not the fallback");
        (uint256 reported, ) = book.indexAt(expiry / 1 hours);
        assertEq(s.settlementIndex, _clamp(reported, s.indexLo, s.indexHi), "the expiry hour, clamped");
        _assertZeroSum(expiry);
    }

    /// @dev Funding far past the band: settlement clamps at the band's top, the pay-fixed side wins the
    ///      most the band allows, and the book still pays out exactly what it holds.
    function test_fork_spikeClampsAtBand() public onFork {
        uint64 expiry = _openNextSeries();
        IFundingRateOrderBook.Series memory s = book.getSeries(expiry);
        _trade(expiry, _tickOf(s.bandCentre));
        _settleAt(expiry, 5e15); // 0.5% an hour, about 4,380% a year

        s = book.getSeries(expiry);
        assertEq(s.settlementIndex, s.indexHi, "clamped at the band's top");
        vm.prank(taker);
        uint256 takerOut = book.claim(expiry, taker);
        vm.prank(maker);
        uint256 makerOut = book.claim(expiry, maker);
        assertGt(takerOut, DEPOSIT, "pay fixed wins");
        assertLt(makerOut, DEPOSIT, "receive fixed loses");
        assertApproxEqAbs(makerOut + takerOut + book.treasuryAccrued(), 2 * DEPOSIT, 2, "zero-sum");
    }

    /// @dev Trading waits each hour until the feed reports it, then resumes.
    function test_fork_tradingWaitsForTheHour() public onFork {
        uint64 expiry = _openNextSeries();
        uint16 tick = _tickOf(book.getSeries(expiry).bandCentre);
        _fund(expiry, maker);
        _fund(expiry, taker);
        vm.prank(maker);
        book.place(expiry, IRateOrderBookCore.Side.RECEIVE_FIXED, tick, NOTIONAL, true, 0);

        // Times from the expiry: block.timestamp can read stale after a warp in the same function.
        uint256 nextHour = expiry - 1 days + 1 hours;
        vm.warp(nextHour + 10);
        vm.prank(taker);
        vm.expectRevert(IFundingRateOrderBook.HourNotReported.selector);
        book.take(expiry, IRateOrderBookCore.Side.PAY_FIXED, tick, NOTIONAL, 0, 32);

        vm.warp(nextHour + 40);
        _reportThrough(nextHour / 1 hours, BASELINE_HOURLY);
        vm.prank(taker);
        assertEq(book.take(expiry, IRateOrderBookCore.Side.PAY_FIXED, tick, NOTIONAL, 0, 32), NOTIONAL);
    }

    // ───────────────────────────── helpers ─────────────────────────────

    /// @dev Moves to five minutes past the next midnight, reports every hour to it, and opens the series
    ///      expiring a day later.
    function _openNextSeries() internal returns (uint64 expiry) {
        uint256 midnight = (block.timestamp / 1 days + 1) * 1 days;
        vm.warp(midnight + 5 minutes);
        _reportThrough(midnight / 1 hours, BASELINE_HOURLY);
        expiry = uint64(midnight + 1 days);
        book.openSeries(expiry);
    }

    /// @dev Both fund the series; the maker rests receive-fixed at `tick` and the taker lifts it.
    function _trade(uint64 expiry, uint16 tick) internal {
        _fund(expiry, maker);
        _fund(expiry, taker);
        vm.prank(maker);
        book.place(expiry, IRateOrderBookCore.Side.RECEIVE_FIXED, tick, NOTIONAL, true, 0);
        vm.prank(taker);
        assertEq(book.take(expiry, IRateOrderBookCore.Side.PAY_FIXED, tick, NOTIONAL, 0, 32), NOTIONAL);
    }

    /// @dev Reports every hour through expiry at `hourly`, just after expiry, then finalizes.
    function _settleAt(uint64 expiry, int256 hourly) internal {
        vm.warp(expiry + 2 minutes);
        _reportThrough(expiry / 1 hours, hourly);
        book.finalize(expiry);
    }

    /// @dev Delivers hours after the feed's latest through `hour` as the forwarder would: settled 30 s past
    ///      each hour, at most 24 to a report.
    function _reportThrough(uint256 hour, int256 hourly) internal {
        address forwarder = feed.forwarder();
        bytes memory metadata = abi.encodePacked(
            feed.expectedWorkflowId(),
            bytes10("hl-fundin"),
            address(0),
            bytes2(0x0001)
        );
        uint256 next = feed.latestFundingHour() + 1;
        while (next <= hour) {
            uint256 n = hour - next + 1 > 24 ? 24 : hour - next + 1;
            int256[] memory rates = new int256[](n);
            uint256[] memory settledAts = new uint256[](n);
            for (uint256 i; i < n; ++i) {
                rates[i] = hourly;
                settledAts[i] = (next + i) * 1 hours + 30;
            }
            vm.prank(forwarder);
            feed.onReport(metadata, abi.encode(next, rates, settledAts));
            next += n;
        }
    }

    function _fund(uint64 expiry, address who) internal {
        deal(BASE_USDC, who, DEPOSIT);
        vm.startPrank(who);
        IERC20(BASE_USDC).approve(address(book), DEPOSIT);
        book.deposit(expiry, DEPOSIT);
        vm.stopPrank();
    }

    function _assertZeroSum(uint64 expiry) internal {
        vm.prank(maker);
        uint256 makerOut = book.claim(expiry, maker);
        vm.prank(taker);
        uint256 takerOut = book.claim(expiry, taker);
        uint256 paidOut = makerOut + takerOut + book.treasuryAccrued();
        assertLe(paidOut, 2 * DEPOSIT, "never pays out more than deposited");
        assertApproxEqAbs(paidOut, 2 * DEPOSIT, 2, "zero-sum up to rounding dust");
    }

    /// @dev The tick nearest `rate` (WAD per year).
    function _tickOf(int256 rate) internal pure returns (uint16) {
        return uint16(uint256((rate - MIN_RATE + int256(uint256(TICK_SIZE / 2))) / int256(uint256(TICK_SIZE))));
    }

    function _clamp(uint256 x, uint256 lo, uint256 hi) internal pure returns (uint256) {
        return
            x < lo
                ? lo
                : x > hi
                    ? hi
                    : x;
    }
}
