// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { SignedMath } from "@openzeppelin/contracts/utils/math/SignedMath.sol";
import { FundingRateOrderBook } from "../../contracts/rateorderbook/FundingRateOrderBook.sol";
import { IRateOrderBookCore } from "../../contracts/rateorderbook/interfaces/IRateOrderBookCore.sol";
import { IFundingRateOrderBook } from "../../contracts/rateorderbook/interfaces/IFundingRateOrderBook.sol";
import { FundingRateOrderBookBase } from "./FundingRateOrderBookBase.sol";
import { FundingRateOrderBookInvariantTest } from "./FundingRateOrderBookInvariant.t.sol";

uint32 constant LONG_FUNDING_SERIES = 30 days;
uint64 constant FAR_FUNDING_EXPIRY = uint64(1_790_812_800 + 30 days); // 2026-10-31 00:00 UTC

/// @notice A funding book whose series open 30 days before expiry, one expiry a day.
contract FundingRateOrderBookLongSeriesTest is FundingRateOrderBookBase {
    uint128 internal constant N = 1_000_000e6;
    /// @dev Covers a fill late in the series after the index drifted toward one band end: the band is
    ///      fixed at the open, so the far end is farther from a late entry.
    uint256 internal constant DEPOSIT = 100_000e6;
    uint64 internal constant FAR = FAR_FUNDING_EXPIRY;
    uint256 internal constant OPEN_HOUR = OPEN_TIME / 1 hours;
    uint256 internal constant FAR_HOUR = FAR / 1 hours;

    function _config() internal view override returns (IRateOrderBookCore.Config memory cfg) {
        cfg = super._config();
        cfg.seriesLength = LONG_FUNDING_SERIES;
    }

    function test_constructor_seriesLengthAndSpacingUpTo30Days() public {
        IRateOrderBookCore.Config memory cfg = _config();
        cfg.indexSource = address(source);
        cfg.seriesSpacing = 30 days;
        new FundingRateOrderBook(cfg, MIN_RATE);

        cfg.seriesLength = 30 days + 1;
        vm.expectRevert(IRateOrderBookCore.InvalidConfig.selector);
        new FundingRateOrderBook(cfg, MIN_RATE);

        cfg.seriesLength = 30 days;
        cfg.seriesSpacing = 31 days;
        vm.expectRevert(IRateOrderBookCore.InvalidConfig.selector);
        new FundingRateOrderBook(cfg, MIN_RATE);
    }

    function test_openSeries_upTo30DaysOutWithABandOverTheWholeTerm() public {
        vm.expectRevert(IRateOrderBookCore.SeriesNotOpenYet.selector);
        book.openSeries(FAR + 1 days);

        book.openSeries(FAR);
        IFundingRateOrderBook.Series memory s = book.getSeries(FAR);
        int256 centre = HOURLY * 8760;
        assertEq(s.bandCentre, centre, "centre is still the last 24 settlements");
        assertEq(FAR_HOUR - OPEN_HOUR, 30 * 24 - 1);
        assertEq(s.indexLo, _shift(s.indexOpen, centre - int256(uint256(BAND)), FAR_HOUR - OPEN_HOUR));
        assertEq(s.indexHi, _shift(s.indexOpen, centre + int256(uint256(BAND)), FAR_HOUR - OPEN_HOUR));
    }

    function test_settlement_payoutMatchesPerFillFormulaOver30Days(
        uint256 fillHours,
        uint256 tickSeed,
        uint256 beforeSeed,
        uint256 afterSeed
    ) public {
        fillHours = bound(fillHours, 0, 20 * 24);
        uint16 tick = uint16(bound(tickSeed, 1000, 7000)); // -5% .. 25%
        int256 hourlyBefore = int256(beforeSeed % 1.5e14) - 5e13; // -43.8% .. 87.6% a year
        int256 hourlyAfter = int256(afterSeed % 1.5e14) - 5e13;

        book.openSeries(FAR);
        source.setHourly(hourlyBefore);
        _warpReported(OPEN_TIME + fillHours * 1 hours);
        _fundTwo(FAR);
        _placeIn(FAR, alice, RECEIVE, tick);
        uint256 hour = block.timestamp / 1 hours;
        uint256 entry = _indexOf(hour);
        uint256 tau = FAR - hour * 1 hours;
        _takeIn(FAR, bob, PAY, tick);
        uint256 fee = Math.mulDiv(N, uint256(TAKER_FEE) * tau, WAD * YEAR, Math.Rounding.Ceil);

        _warpReported(block.timestamp + tau / 2);
        source.setHourly(hourlyAfter);
        _settle(FAR);
        IFundingRateOrderBook.Series memory s = book.getSeries(FAR);
        assertFalse(s.fallbackSettled);
        assertEq(s.settlementIndex, _clamp(_indexOf(FAR_HOUR), s.indexLo, s.indexHi), "expiry hour, clamped");

        // Receive-fixed gain: N*r*tau/YEAR - N*(I* - I_e)/RAY.
        int256 rate = _rate(tick);
        uint256 fixedAbs = Math.mulDiv(N, SignedMath.abs(rate) * tau, WAD * YEAR);
        int256 fixedGain = rate >= 0 ? int256(fixedAbs) : -int256(fixedAbs);
        int256 floatingCost = ((int256(s.settlementIndex) - int256(entry)) * int256(uint256(N))) / int256(RAY);
        int256 aliceGain = fixedGain - floatingCost;

        uint256 aliceOut = _claim(FAR, alice);
        uint256 bobOut = _claim(FAR, bob);
        assertApproxEqAbs(int256(aliceOut), int256(DEPOSIT) + aliceGain, 3);
        assertApproxEqAbs(int256(bobOut), int256(DEPOSIT) - int256(fee) - aliceGain, 3);
        assertLe(aliceOut + bobOut, 2 * DEPOSIT - fee, "claims never exceed deposits net of fees");
    }

    function test_finalize_fallbackCarriesTheLatestHourAtTheCentreOverWeeks() public {
        book.openSeries(FAR);
        source.setHourly(3e13);
        _warpReported(OPEN_TIME + 5 days); // the source goes quiet after this hour
        uint256 lastHour = (OPEN_TIME + 5 days) / 1 hours;

        vm.warp(FAR + book.ORACLE_FAILURE_GRACE());
        book.finalize(FAR);
        IFundingRateOrderBook.Series memory s = book.getSeries(FAR);
        assertTrue(s.fallbackSettled);
        uint256 expected = _shift(_indexOf(lastHour), s.bandCentre, FAR_HOUR - lastHour);
        assertLt(expected, s.indexHi, "inside the band, so the clamp does not hide the path");
        assertEq(s.settlementIndex, expected);
    }

    function test_thirtySeriesOpenAtOnceSettleIndependently() public {
        for (uint64 e = EXPIRY + 1 days; e <= FAR; e += 1 days) {
            book.openSeries(e);
        }
        uint64[2] memory traded = [EXPIRY, FAR];
        for (uint256 i; i < 2; ++i) {
            _fundTwo(traded[i]);
            _placeIn(traded[i], alice, RECEIVE, CENTRE_TICK);
            _takeIn(traded[i], bob, PAY, CENTRE_TICK);
        }
        IRateOrderBookCore.Account memory farAlice = book.getAccount(FAR, alice);
        IRateOrderBookCore.Account memory farBob = book.getAccount(FAR, bob);

        source.setHourly(2e13);
        _settle(EXPIRY);
        _claim(EXPIRY, alice);
        _claim(EXPIRY, bob);
        assertFalse(book.getSeries(FAR).finalized);
        assertEq(abi.encode(book.getAccount(FAR, alice)), abi.encode(farAlice), "far account untouched");
        assertEq(abi.encode(book.getAccount(FAR, bob)), abi.encode(farBob), "far account untouched");

        _settle(FAR);
        _claim(FAR, alice);
        _claim(FAR, bob);
        assertApproxEqAbs(usdc.balanceOf(address(book)), book.treasuryAccrued(), 4, "only fees and rounding stay");
    }

    function _fundTwo(uint64 expiry) internal {
        _fund(expiry, alice, DEPOSIT);
        _fund(expiry, bob, DEPOSIT);
    }

    function _placeIn(uint64 expiry, address who, IRateOrderBookCore.Side side, uint16 tick) internal {
        vm.prank(who);
        book.place(expiry, side, tick, N, false, 0);
    }

    function _takeIn(uint64 expiry, address who, IRateOrderBookCore.Side side, uint16 tick) internal {
        vm.prank(who);
        assertEq(book.take(expiry, side, tick, N, 0, 32), N, "filled");
    }
}

/// @notice The invariant suite with its second series 30 days out, settled across weeks of
///         reported hours, on a stalled source or on a reverting one. The band is ±5% so the seeded
///         makers' deposits still cover their orders over 30 days; the handler's funding runs far
///         past both ends.
contract FundingRateOrderBookLongSeriesInvariantTest is FundingRateOrderBookInvariantTest {
    function _config() internal view override returns (IRateOrderBookCore.Config memory cfg) {
        cfg = super._config();
        cfg.seriesLength = LONG_FUNDING_SERIES;
        cfg.bandHalfWidth = 5e16;
    }

    function _lastExpiry() internal pure override returns (uint64) {
        return FAR_FUNDING_EXPIRY;
    }
}
