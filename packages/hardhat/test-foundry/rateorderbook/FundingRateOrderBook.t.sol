// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { SignedMath } from "@openzeppelin/contracts/utils/math/SignedMath.sol";
import { FundingRateOrderBook } from "../../contracts/rateorderbook/FundingRateOrderBook.sol";
import { IRateOrderBookCore } from "../../contracts/rateorderbook/interfaces/IRateOrderBookCore.sol";
import { IFundingRateOrderBook } from "../../contracts/rateorderbook/interfaces/IFundingRateOrderBook.sol";
import { FundingRateOrderBookBase, MockFundingSource } from "./FundingRateOrderBookBase.sol";

contract FundingRateOrderBookTest is FundingRateOrderBookBase {
    uint128 internal constant N = 1_000_000e6;
    uint256 internal constant OPEN_HOUR = OPEN_TIME / 1 hours;
    uint256 internal constant EXPIRY_HOUR = EXPIRY / 1 hours;

    // ───────────────────────────── configuration ─────────────────────────────

    function test_constructor_requiresWholeHoursAndASaneRateRange() public {
        IRateOrderBookCore.Config memory cfg = _config();
        cfg.indexSource = address(source);

        cfg.seriesSpacing = 90 minutes;
        vm.expectRevert(IRateOrderBookCore.InvalidConfig.selector);
        new FundingRateOrderBook(cfg, MIN_RATE);

        cfg.seriesSpacing = 1 days;
        cfg.expiryOffset = 30 minutes;
        vm.expectRevert(IRateOrderBookCore.InvalidConfig.selector);
        new FundingRateOrderBook(cfg, MIN_RATE);

        cfg.expiryOffset = 0;
        vm.expectRevert(IRateOrderBookCore.InvalidConfig.selector);
        new FundingRateOrderBook(cfg, -1e18 - 1);
        vm.expectRevert(IRateOrderBookCore.InvalidConfig.selector);
        new FundingRateOrderBook(cfg, 6e17 + 1); // the top tick would quote above 100%
        new FundingRateOrderBook(cfg, 6e17);
    }

    function test_setBandHalfWidth_allowsUpToHalf() public {
        uint64 max = book.MAX_BAND_HALF_WIDTH();
        assertEq(max, 5e17);
        vm.startPrank(owner);
        vm.expectRevert(IRateOrderBookCore.InvalidBandHalfWidth.selector);
        book.setBandHalfWidth(max + 1);
        book.setBandHalfWidth(max);
        vm.stopPrank();
    }

    // ───────────────────────────── series opening ─────────────────────────────

    function test_openSeries_bandFromTheLast24Settlements() public view {
        IFundingRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        int256 centre = HOURLY * 8760;
        assertEq(s.bandCentre, centre, "24 settlements annualized");
        assertEq(s.indexOpen, _indexOf(OPEN_HOUR));
        assertEq(EXPIRY_HOUR - OPEN_HOUR, 23);
        assertEq(s.indexLo, _shift(s.indexOpen, centre - int256(uint256(BAND)), 23));
        assertEq(s.indexHi, _shift(s.indexOpen, centre + int256(uint256(BAND)), 23));
        assertEq(s.takerFeeRate, TAKER_FEE);
    }

    function test_openSeries_negativeFundingPutsTheBandBelowZero() public {
        (FundingRateOrderBook b, ) = _deploy(_config(), -3e13); // -26.28% a year
        b.openSeries(EXPIRY);
        IFundingRateOrderBook.Series memory s = b.getSeries(EXPIRY);
        assertEq(s.bandCentre, -3e13 * 8760);
        assertLt(s.indexHi, s.indexOpen, "even the band top is negative funding");
        assertLt(s.indexLo, s.indexHi);
    }

    function test_openSeries_needsTheCurrentHourAnd24HoursOfHistory() public {
        MockFundingSource young = new MockFundingSource(OPEN_HOUR - 10, HOURLY);
        young.reportNow();
        IRateOrderBookCore.Config memory cfg = _config();
        cfg.indexSource = address(young);
        FundingRateOrderBook b = new FundingRateOrderBook(cfg, MIN_RATE);
        vm.expectRevert(IFundingRateOrderBook.NoBandHistory.selector);
        b.openSeries(EXPIRY);

        uint64 next = EXPIRY + 1 days;
        vm.warp(EXPIRY + 1 minutes);
        vm.expectRevert(IFundingRateOrderBook.HourNotReported.selector);
        book.openSeries(next);
        source.reportNow();
        book.openSeries(next);
        assertEq(book.getSeries(next).indexOpen, _indexOf(EXPIRY_HOUR));
    }

    // ───────────────────────────── trading ─────────────────────────────

    function test_trading_waitsUntilTheCurrentHourIsReported() public {
        _fund(alice, 10_000e6);
        vm.warp(OPEN_TIME + 1 hours);
        vm.prank(alice);
        vm.expectRevert(IFundingRateOrderBook.HourNotReported.selector);
        book.place(EXPIRY, RECEIVE, CENTRE_TICK, MIN_ORDER, false, 0);
        vm.expectRevert(IFundingRateOrderBook.HourNotReported.selector);
        book.previewLock(EXPIRY, RECEIVE, CENTRE_TICK, MIN_ORDER);

        source.reportNow();
        assertGt(_place(alice, RECEIVE, CENTRE_TICK, MIN_ORDER), 0);
    }

    function test_fill_sameTermsAnywhereInTheHour() public {
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        _fund(carol, 10_000e6);
        _place(alice, RECEIVE, CENTRE_TICK, 2 * N);
        _take(bob, PAY, CENTRE_TICK, N); // 01:05
        vm.warp(MIDNIGHT_OCT1 + 1 hours + 55 minutes);
        _take(carol, PAY, CENTRE_TICK, N); // 01:55, same hour

        IRateOrderBookCore.Account memory b = book.getAccount(EXPIRY, bob);
        IRateOrderBookCore.Account memory c = book.getAccount(EXPIRY, carol);
        assertEq(b.fixedCash, c.fixedCash);
        assertEq(b.indexUnits, c.indexUnits);
        assertEq(b.collateral, c.collateral, "same fee");
    }

    function test_fill_legsAtANegativeFixedRate() public {
        uint16 tick = ZERO_TICK - 200; // -1%
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        _place(alice, RECEIVE, tick, N);
        _take(bob, PAY, tick, N);

        uint256 tau = EXPIRY - OPEN_HOUR * 1 hours;
        uint256 entry = Math.mulDiv(N, _indexOf(OPEN_HOUR), RAY);
        uint256 fixedPaid = Math.mulDiv(N, 1e16 * tau, WAD * YEAR);
        IRateOrderBookCore.Account memory a = book.getAccount(EXPIRY, alice);
        assertEq(a.fixedCash, int256(entry - fixedPaid), "receive-fixed pays a negative fixed rate");
        assertEq(a.indexUnits, -int256(uint256(N) * WAD));
        assertEq(book.getAccount(EXPIRY, bob).fixedCash, -a.fixedCash);
        assertEq(book.openInterest(EXPIRY), N);
    }

    function test_openInterestCap_countsNotional() public {
        vm.prank(owner);
        book.setMaxOpenInterest(1_500_000e6);
        uint64 next = EXPIRY + 1 days;
        _warpReported(EXPIRY + 5 minutes);
        book.openSeries(next);
        _fund(next, alice, 10_000e6);
        _fund(next, bob, 10_000e6);
        vm.startPrank(alice);
        book.place(next, RECEIVE, CENTRE_TICK, 1_500_000e6, false, 0);
        book.place(next, RECEIVE, CENTRE_TICK, 1_000_000e6, false, 0);
        vm.stopPrank();

        vm.startPrank(bob);
        book.take(next, PAY, CENTRE_TICK, N, 0, 32);
        assertEq(book.openInterest(next), N);
        vm.expectRevert(IRateOrderBookCore.OpenInterestCap.selector);
        book.take(next, PAY, CENTRE_TICK, 600_000e6, 0, 32);
        vm.stopPrank();
    }

    // ───────────────────────────── margin ─────────────────────────────

    function test_requiredCollateral_fixedUntilItTrades(uint256 seed) public {
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        _place(alice, RECEIVE, CENTRE_TICK + 30, N);
        _take(bob, PAY, CENTRE_TICK + 30, N);
        (uint256 aliceReq, ) = book.requiredCollateral(EXPIRY, alice);
        (uint256 bobReq, ) = book.requiredCollateral(EXPIRY, bob);
        assertGt(aliceReq, 0);
        assertGt(bobReq, 0);

        for (uint256 i; i < 6; ++i) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            source.setHourly(int256(seed % 3e14) - 1e14);
            _warpReported(block.timestamp + bound(seed >> 128, 1, 3 hours));
            (uint256 a, ) = book.requiredCollateral(EXPIRY, alice);
            (uint256 b, ) = book.requiredCollateral(EXPIRY, bob);
            assertEq(a, aliceReq, "receive-fixed requirement moved");
            assertEq(b, bobReq, "pay-fixed requirement moved");
        }
    }

    function test_withdraw_worksWhileTheSourceIsDown() public {
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        _place(alice, RECEIVE, CENTRE_TICK, N);
        _take(bob, PAY, CENTRE_TICK, N);
        vm.warp(block.timestamp + 1 hours);
        source.setDown(true);

        (uint256 required, uint256 free) = book.requiredCollateral(EXPIRY, bob);
        assertGt(required, 0, "pay-fixed margined at the band bottom");
        vm.prank(bob);
        book.withdraw(EXPIRY, free, bob);
        (, free) = book.requiredCollateral(EXPIRY, alice);
        vm.prank(alice);
        book.withdraw(EXPIRY, free, alice);
    }

    // ───────────────────────────── settlement ─────────────────────────────

    function test_settlement_payoutMatchesPerFillFormula(
        uint256 fillHours,
        uint256 tickSeed,
        uint256 beforeSeed,
        uint256 afterSeed
    ) public {
        fillHours = bound(fillHours, 0, 22);
        uint16 tick = uint16(bound(tickSeed, 1000, 7000)); // -5% .. 25%
        int256 hourlyBefore = int256(beforeSeed % 1.5e14) - 5e13; // -43.8% .. 87.6% a year
        int256 hourlyAfter = int256(afterSeed % 1.5e14) - 5e13;

        source.setHourly(hourlyBefore);
        _warpReported(OPEN_TIME + fillHours * 1 hours);
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        _place(alice, RECEIVE, tick, N);
        uint256 hour = block.timestamp / 1 hours;
        uint256 entry = _indexOf(hour);
        uint256 tau = EXPIRY - hour * 1 hours;
        _take(bob, PAY, tick, N);
        uint256 fee = Math.mulDiv(N, uint256(TAKER_FEE) * tau, WAD * YEAR, Math.Rounding.Ceil);

        source.setHourly(hourlyAfter);
        _settle(EXPIRY);
        IFundingRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        assertFalse(s.fallbackSettled);
        assertEq(s.settlementIndex, _clamp(_indexOf(EXPIRY_HOUR), s.indexLo, s.indexHi), "expiry hour, clamped");

        // Receive-fixed gain: N*r*tau/YEAR - N*(I* - I_e)/RAY.
        int256 rate = _rate(tick);
        uint256 fixedAbs = Math.mulDiv(N, SignedMath.abs(rate) * tau, WAD * YEAR);
        int256 fixedGain = rate >= 0 ? int256(fixedAbs) : -int256(fixedAbs);
        int256 floatingCost = ((int256(s.settlementIndex) - int256(entry)) * int256(uint256(N))) / int256(RAY);
        int256 aliceGain = fixedGain - floatingCost;

        uint256 aliceOut = _claim(EXPIRY, alice);
        uint256 bobOut = _claim(EXPIRY, bob);
        assertApproxEqAbs(int256(aliceOut), 10_000e6 + aliceGain, 3);
        assertApproxEqAbs(int256(bobOut), 10_000e6 - int256(fee) - aliceGain, 3);
        assertLe(aliceOut + bobOut, 20_000e6 - fee, "claims never exceed deposits net of fees");
    }

    function test_settlement_clampsAtBandTop() public {
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        _place(alice, RECEIVE, CENTRE_TICK, N);
        _take(bob, PAY, CENTRE_TICK, N);
        (uint256 aliceReq, ) = book.requiredCollateral(EXPIRY, alice);

        source.setHourly(2e14);
        _settle(EXPIRY);
        IFundingRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        assertEq(s.settlementIndex, s.indexHi);
        assertApproxEqAbs(_claim(EXPIRY, alice), 10_000e6 - aliceReq, 1, "loss is exactly the band-top worst case");
    }

    function test_settlement_clampsAtBandBottom() public {
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        _place(alice, RECEIVE, CENTRE_TICK, N);
        _take(bob, PAY, CENTRE_TICK, N);
        (uint256 bobReq, ) = book.requiredCollateral(EXPIRY, bob);
        uint256 bobCollateral = _collateral(EXPIRY, bob);

        source.setHourly(-2e14);
        _settle(EXPIRY);
        IFundingRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        assertEq(s.settlementIndex, s.indexLo);
        assertApproxEqAbs(_claim(EXPIRY, bob), bobCollateral - bobReq, 1, "loss is exactly the band-bottom worst case");
        assertGt(_claim(EXPIRY, alice), 10_000e6);
    }

    function test_finalize_waitsForTheExpiryHour() public {
        vm.expectRevert(IRateOrderBookCore.NotExpired.selector);
        book.finalize(EXPIRY);

        vm.warp(EXPIRY + 10 minutes);
        vm.expectRevert(IRateOrderBookCore.NoSettlementObservation.selector);
        book.finalize(EXPIRY);

        source.reportNow();
        book.finalize(EXPIRY);
        IFundingRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        assertTrue(s.finalized);
        assertFalse(s.fallbackSettled);
        assertEq(s.settlementIndex, _indexOf(EXPIRY_HOUR));
        assertEq(s.settlementIndex, _shift(s.indexOpen, s.bandCentre, 23), "funding stayed on the centre");
    }

    function test_finalize_fallbackCarriesTheLatestHourAtTheCentre() public {
        source.setHourly(3e13);
        _warpReported(EXPIRY - 5 hours); // the source goes quiet after this hour
        uint256 lastHour = EXPIRY_HOUR - 5;

        vm.warp(EXPIRY + 1 hours);
        vm.expectRevert(IRateOrderBookCore.NoSettlementObservation.selector);
        book.finalize(EXPIRY);

        vm.warp(EXPIRY + book.ORACLE_FAILURE_GRACE());
        book.finalize(EXPIRY);
        IFundingRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        assertTrue(s.fallbackSettled);
        uint256 expected = _shift(_indexOf(lastHour), s.bandCentre, 5);
        assertLt(expected, s.indexHi, "inside the band, so the clamp does not hide the path");
        assertEq(s.settlementIndex, expected);
        assertGt(s.settlementIndex, _shift(s.indexOpen, s.bandCentre, 23), "the reported hours count");
    }

    function test_finalize_fallbackFromTheOpenWhenTheSourceReverts() public {
        source.setDown(true);
        vm.warp(EXPIRY + book.ORACLE_FAILURE_GRACE());
        book.finalize(EXPIRY);
        IFundingRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        assertTrue(s.fallbackSettled);
        assertEq(s.settlementIndex, _shift(s.indexOpen, s.bandCentre, 23));
    }

    function test_claim_paysEveryoneAfterSettlement() public {
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        _place(alice, RECEIVE, CENTRE_TICK, N);
        _take(bob, PAY, CENTRE_TICK, N);
        _settle(EXPIRY);
        uint256 out = _claim(EXPIRY, alice) + _claim(EXPIRY, bob);
        book.collectFees();
        assertLe(usdc.balanceOf(address(book)), 2, "only rounding dust left");
        assertEq(out + usdc.balanceOf(treasury) + usdc.balanceOf(address(book)), 20_000e6);
    }
}
