// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { RateOrderBook } from "../../contracts/rateorderbook/RateOrderBook.sol";
import { IRateOrderBook } from "../../contracts/rateorderbook/interfaces/IRateOrderBook.sol";
import { IRateOrderBookCore } from "../../contracts/rateorderbook/interfaces/IRateOrderBookCore.sol";
import { RateOrderBookBase } from "./RateOrderBookBase.sol";
import { RateOrderBookInvariantTest } from "./RateOrderBookInvariant.t.sol";

uint32 constant LONG_SERIES = 30 days;
uint64 constant FAR = uint64(1_790_812_800 + 30 days); // 2026-10-31 00:00 UTC

/// @notice A book whose series open 30 days before expiry, one expiry a day: every tenor up to 30
///         days is the series expiring that far out.
contract RateOrderBookLongSeriesTest is RateOrderBookBase {
    uint128 internal constant N = 1_000_000e6;

    function _config() internal view override returns (IRateOrderBookCore.Config memory cfg) {
        cfg = super._config();
        cfg.seriesLength = LONG_SERIES;
    }

    function test_constructor_seriesLengthAndSpacingUpTo30Days() public {
        assertEq(book.MAX_SERIES_LENGTH(), 30 days);
        IRateOrderBookCore.Config memory cfg = _config();
        cfg.seriesSpacing = 30 days;
        new RateOrderBook(cfg, 0, 0);

        cfg.seriesLength = 30 days + 1;
        vm.expectRevert(IRateOrderBookCore.InvalidConfig.selector);
        new RateOrderBook(cfg, 0, 0);

        cfg.seriesLength = 30 days;
        cfg.seriesSpacing = 30 days + 1;
        vm.expectRevert(IRateOrderBookCore.InvalidConfig.selector);
        new RateOrderBook(cfg, 0, 0);
    }

    function test_openSeries_upTo30DaysOutWithABandOverTheWholeTerm() public {
        vm.expectRevert(IRateOrderBookCore.SeriesNotOpenYet.selector);
        book.openSeries(FAR + 1 days);

        book.openSeries(FAR);
        IRateOrderBook.Series memory s = book.getSeries(FAR);
        assertApproxEqAbs(s.bandCentre, BASE_RATE, 1e3, "centre is still the trailing 24h rate");
        uint256 dt = FAR - OPEN_TIME;
        assertEq(s.indexLo, s.indexOpen + Math.mulDiv(s.indexOpen, (s.bandCentre - BAND) * dt, WAD * YEAR));
        assertEq(s.indexHi, s.indexOpen + Math.mulDiv(s.indexOpen, (s.bandCentre + BAND) * dt, WAD * YEAR));
    }

    /// @dev The fill can be weeks before expiry and the rate changes in between. `finalize` just after
    ///      expiry takes the only post observation, so the pre one is the fill itself: interpolating
    ///      across that long gap still lands on the expiry index, since the error is bounded by the
    ///      one second between expiry and the post observation.
    function test_settlement_payoutMatchesPerFillFormulaOver30Days(uint256 fillDelay, uint256 laterRate) public {
        fillDelay = bound(fillDelay, 0, 20 days);
        laterRate = bound(laterRate, 0, 12e16);
        book.openSeries(FAR);
        _fund(FAR, alice, 50_000e6);
        _fund(FAR, bob, 50_000e6);
        _place(FAR, alice, RECEIVE, CENTRE_TICK, N);

        vm.warp(OPEN_TIME + fillDelay);
        uint256 indexAtFill = source.current();
        uint256 tau = FAR - block.timestamp;
        _take(FAR, bob, PAY, CENTRE_TICK, N);
        uint256 fee = Math.mulDiv(N, uint256(TAKER_FEE) * tau, WAD * YEAR, Math.Rounding.Ceil);

        vm.warp(block.timestamp + tau / 2);
        source.setRate(laterRate);
        vm.warp(FAR);
        uint256 atExpiry = source.current();
        vm.warp(FAR + 1);
        book.finalize(FAR);

        IRateOrderBook.Series memory s = book.getSeries(FAR);
        assertEq(s.preTimestamp, OPEN_TIME + fillDelay, "the fill is the last pre-expiry observation");
        uint256 expected = atExpiry < s.indexLo ? s.indexLo : atExpiry > s.indexHi ? s.indexHi : atExpiry;
        assertApproxEqRel(s.settlementIndex, expected, 1e10, "settles at the clamped expiry index");

        // Receive-fixed gain: N*r*tau/YEAR - N*(I*/I_e - 1).
        int256 fixedGain = int256(Math.mulDiv(N, uint256(CENTRE_TICK) * TICK_SIZE * tau, WAD * YEAR));
        int256 floatingCost = int256(Math.mulDiv(N, s.settlementIndex, indexAtFill)) - int256(uint256(N));
        int256 aliceGain = fixedGain - floatingCost;

        uint256 aliceOut = _claim(FAR, alice);
        uint256 bobOut = _claim(FAR, bob);
        assertApproxEqAbs(int256(aliceOut), 50_000e6 + aliceGain, 3);
        assertApproxEqAbs(int256(bobOut), 50_000e6 - int256(fee) - aliceGain, 3);
        assertLe(aliceOut + bobOut, 100_000e6 - fee, "claims never exceed deposits net of fees");
    }

    function test_thirtySeriesOpenAtOnceSettleIndependently() public {
        for (uint64 e = EXPIRY + 1 days; e <= FAR; e += 1 days) {
            book.openSeries(e);
        }
        uint64[2] memory traded = [EXPIRY, FAR];
        for (uint256 i; i < 2; ++i) {
            _fund(traded[i], alice, 50_000e6);
            _fund(traded[i], bob, 50_000e6);
            _place(traded[i], alice, RECEIVE, CENTRE_TICK, N);
            _take(traded[i], bob, PAY, CENTRE_TICK, N);
        }
        IRateOrderBookCore.Account memory farAlice = book.getAccount(FAR, alice);
        IRateOrderBookCore.Account memory farBob = book.getAccount(FAR, bob);

        source.setRate(8e16);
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
}

/// @notice The invariant suite with its second series 30 days out, so it trades for weeks less
///         than it lives and settles across the long gap (or through the fallback).
contract RateOrderBookLongSeriesInvariantTest is RateOrderBookInvariantTest {
    function _config() internal view override returns (IRateOrderBookCore.Config memory cfg) {
        cfg = super._config();
        cfg.seriesLength = LONG_SERIES;
    }

    function _lastExpiry() internal pure override returns (uint64) {
        return FAR;
    }
}
