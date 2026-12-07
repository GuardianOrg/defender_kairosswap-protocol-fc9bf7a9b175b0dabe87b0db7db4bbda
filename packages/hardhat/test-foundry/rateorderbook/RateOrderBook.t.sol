// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";
import { RateOrderBook } from "../../contracts/rateorderbook/RateOrderBook.sol";
import { IRateOrderBook } from "../../contracts/rateorderbook/interfaces/IRateOrderBook.sol";
import { IRateOrderBookCore } from "../../contracts/rateorderbook/interfaces/IRateOrderBookCore.sol";
import { RateOrderBookBase } from "./RateOrderBookBase.sol";

contract RateOrderBookTest is RateOrderBookBase {
    uint128 internal constant N = 1_000_000e6;

    // ───────────────────────────── series opening ─────────────────────────────

    function test_openSeries_bandFromTrailingRealizedRate() public view {
        IRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        assertApproxEqAbs(s.bandCentre, BASE_RATE, 1e3, "centre = trailing 24h rate");
        uint256 dt = EXPIRY - OPEN_TIME;
        assertEq(s.indexLo, s.indexOpen + Math.mulDiv(s.indexOpen, (s.bandCentre - BAND) * dt, WAD * YEAR));
        assertEq(s.indexHi, s.indexOpen + Math.mulDiv(s.indexOpen, (s.bandCentre + BAND) * dt, WAD * YEAR));
        assertEq(s.preTimestamp, OPEN_TIME);
        assertEq(s.takerFeeRate, TAKER_FEE);
    }

    function test_openSeries_revertsWithoutBandCheckpoint() public {
        RateOrderBook fresh = new RateOrderBook(_config(), 0, 0);
        vm.expectRevert(IRateOrderBook.NoBandCheckpoint.selector);
        fresh.openSeries(EXPIRY);
    }

    // ───────────────────────────── seeded checkpoint ─────────────────────────────

    function test_seed_opensFirstSeriesAtOnce() public {
        // The index at SETUP_TIME, 24h before now, as an archive read would return it.
        RateOrderBook seeded = new RateOrderBook(_config(), uint64(SETUP_TIME), 1e27);
        assertEq(seeded.checkpointCount(), 2, "seed + live");
        (uint64 ts, uint256 index) = seeded.latestCheckpoint();
        assertEq(ts, OPEN_TIME);
        assertEq(index, source.current());

        seeded.openSeries(EXPIRY);
        assertApproxEqAbs(seeded.getSeries(EXPIRY).bandCentre, BASE_RATE, 1e3, "centre from the seed");
    }

    function test_seed_ageMustBe12To48Hours() public {
        new RateOrderBook(_config(), uint64(OPEN_TIME - 12 hours), 1e27);
        new RateOrderBook(_config(), uint64(OPEN_TIME - 48 hours), 1e27);

        vm.expectRevert(IRateOrderBook.InvalidSeed.selector);
        new RateOrderBook(_config(), uint64(OPEN_TIME - 12 hours + 1), 1e27);
        vm.expectRevert(IRateOrderBook.InvalidSeed.selector);
        new RateOrderBook(_config(), uint64(OPEN_TIME - 48 hours - 1), 1e27);
        vm.expectRevert(IRateOrderBook.InvalidSeed.selector);
        new RateOrderBook(_config(), uint64(OPEN_TIME + 1), 1e27);
    }

    function test_seed_indexMustBeNonZeroAndNotAboveLive() public {
        new RateOrderBook(_config(), uint64(SETUP_TIME), source.current());

        vm.expectRevert(IRateOrderBook.InvalidSeed.selector);
        new RateOrderBook(_config(), uint64(SETUP_TIME), 0);
        uint256 above = source.current() + 1;
        vm.expectRevert(IRateOrderBook.InvalidSeed.selector);
        new RateOrderBook(_config(), uint64(SETUP_TIME), above);
    }

    function test_seed_rateMustBeWithinTickRange() public {
        uint256 live = source.current();
        uint256 maxRate = uint256(book.maxTick()) * book.tickSize();
        // An index 24h back that implies just over the top tick's rate since then.
        uint256 low = live - Math.mulDiv(live, (maxRate + 1e15) * 1 days, WAD * YEAR);
        vm.expectRevert(IRateOrderBook.InvalidSeed.selector);
        new RateOrderBook(_config(), uint64(OPEN_TIME - 1 days), low);

        uint256 ok = live - Math.mulDiv(live, (maxRate - 1e15) * 1 days, WAD * YEAR);
        new RateOrderBook(_config(), uint64(OPEN_TIME - 1 days), ok);
    }

    function test_seed_revertsWhenTheIndexIsUnavailable() public {
        source.setValid(false);
        vm.expectRevert(IRateOrderBook.IndexUnavailable.selector);
        new RateOrderBook(_config(), uint64(SETUP_TIME), 1e27);
    }

    function test_openSeries_rejectsMisalignedEarlyAndDuplicate() public {
        vm.expectRevert(IRateOrderBookCore.MisalignedExpiry.selector);
        book.openSeries(EXPIRY + 1);
        vm.expectRevert(IRateOrderBookCore.SeriesNotOpenYet.selector);
        book.openSeries(EXPIRY + 1 days);
        vm.expectRevert(IRateOrderBookCore.SeriesExists.selector);
        book.openSeries(EXPIRY);
    }

    // ───────────────────────────── matching ─────────────────────────────

    function test_take_fillsBestPriceThenTime() public {
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        _fund(carol, 10_000e6);
        _fund(dave, 10_000e6);
        uint64 aliceId = _place(alice, RECEIVE, 1020, 200_000e6);
        uint64 bobId = _place(bob, RECEIVE, 1020, 200_000e6);
        uint64 carolId = _place(carol, RECEIVE, 1010, 200_000e6);

        uint128 filled = _take(dave, PAY, 1020, 300_000e6);
        assertEq(filled, 300_000e6);

        assertEq(book.getOrder(carolId).owner, address(0), "best price filled first");
        assertEq(book.getOrder(aliceId).remaining, 100_000e6, "earlier order at the next price");
        assertEq(book.getOrder(bobId).remaining, 200_000e6, "later order untouched");
        (uint64 head, , uint128 total, bool active) = book.getLevel(EXPIRY, RECEIVE, 1020);
        assertEq(head, aliceId);
        assertEq(total, 300_000e6);
        assertTrue(active);
        (, , , bool emptiedActive) = book.getLevel(EXPIRY, RECEIVE, 1010);
        assertFalse(emptiedActive, "emptied level leaves the bitmap");
        assertGt(book.getAccount(EXPIRY, dave).indexUnits, 0, "pay-fixed holds positive index units");
    }

    function test_take_respectsLimitTick() public {
        _fund(alice, 10_000e6);
        _fund(dave, 10_000e6);
        _place(alice, RECEIVE, 1030, 200_000e6);
        assertEq(_take(dave, PAY, 1020, 100_000e6), 0);
    }

    function test_place_crossingRemainderRests() public {
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        _place(alice, RECEIVE, 1000, 200_000e6);
        (uint64 id, uint128 filled) = _place(EXPIRY, bob, PAY, 1005, 500_000e6);
        assertEq(filled, 200_000e6);
        assertGt(id, 0);
        (bool found, uint16 tick, uint128 total) = book.bestTick(EXPIRY, PAY);
        assertTrue(found);
        assertEq(tick, 1005);
        assertEq(total, 300_000e6);
    }

    function test_place_postOnlyRevertsWhenCrossing() public {
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        _place(alice, RECEIVE, 1000, 200_000e6);
        vm.prank(bob);
        vm.expectRevert(IRateOrderBookCore.WouldCross.selector);
        book.place(EXPIRY, PAY, 1000, 200_000e6, true, 0);
    }

    function test_place_rejectsBelowMinimumAndBadInputs() public {
        _fund(alice, 10_000e6);
        vm.startPrank(alice);
        vm.expectRevert(IRateOrderBookCore.InvalidNotional.selector);
        book.place(EXPIRY, RECEIVE, 1000, MIN_ORDER - 1, false, 0);
        vm.expectRevert(IRateOrderBookCore.InvalidTick.selector);
        book.place(EXPIRY, RECEIVE, MAX_TICK + 1, MIN_ORDER, false, 0);
        vm.expectRevert(IRateOrderBookCore.InvalidGoodTill.selector);
        book.place(EXPIRY, RECEIVE, 1000, MIN_ORDER, false, uint64(block.timestamp));
        vm.stopPrank();
    }

    function test_place_goodTillHasAMinimumLifetime() public {
        uint64 shortest = uint64(block.timestamp + book.MIN_ORDER_LIFETIME());
        _fund(alice, 10_000e6);
        vm.startPrank(alice);
        vm.expectRevert(IRateOrderBookCore.InvalidGoodTill.selector);
        book.place(EXPIRY, RECEIVE, 1000, MIN_ORDER, false, shortest - 1);
        (uint64 id, ) = book.place(EXPIRY, RECEIVE, 1000, MIN_ORDER, false, shortest);
        vm.stopPrank();

        // Live, and fillable, until then.
        vm.warp(shortest);
        _fund(bob, 10_000e6);
        assertEq(_take(bob, PAY, 1000, MIN_ORDER), MIN_ORDER);
        assertEq(book.getOrder(id).owner, address(0));
    }

    function test_selfTrade_cancelsRestingOrder() public {
        _fund(alice, 10_000e6);
        uint64 id = _place(alice, RECEIVE, 1000, 200_000e6);
        assertGt(_restingLoss(EXPIRY, alice), 0);
        assertEq(_take(alice, PAY, 1000, 200_000e6), 0);
        assertEq(book.getOrder(id).owner, address(0));
        assertEq(_restingLoss(EXPIRY, alice), 0);
    }

    function test_expiredOrder_isRemovedNotFilled() public {
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        vm.prank(alice);
        (uint64 id, ) = book.place(EXPIRY, RECEIVE, 1000, 200_000e6, false, uint64(block.timestamp + 1 hours));
        vm.warp(block.timestamp + 2 hours);
        assertEq(_take(bob, PAY, 1000, 200_000e6), 0);
        assertEq(book.getOrder(id).owner, address(0));
        assertEq(_restingLoss(EXPIRY, alice), 0);
    }

    function test_underfundedMaker_isCancelledNotFilled() public {
        source.setRate(0); // flat index: a high fixed rate's credit shrinks with time while the band cap does not
        uint16 tick = 1200; // 6%
        uint128 lock = book.previewLock(EXPIRY, RECEIVE, tick, 100_000e6);
        assertGt(lock, 0);
        _fund(alice, lock);
        uint64 id = _place(alice, RECEIVE, tick, 100_000e6);

        vm.warp(block.timestamp + 6 hours);
        _fund(bob, 10_000e6);
        assertEq(_take(bob, PAY, tick, 100_000e6), 0, "taker is not filled against an underfunded maker");
        assertEq(book.getOrder(id).owner, address(0), "order cancelled");
        IRateOrderBookCore.Account memory a = book.getAccount(EXPIRY, alice);
        assertEq(_restingLoss(EXPIRY, alice), 0);
        assertEq(a.indexUnits, 0);
    }

    function test_cancel_onlyByOwner() public {
        _fund(alice, 10_000e6);
        uint64 id = _place(alice, RECEIVE, 1000, 200_000e6);
        uint64[] memory ids = new uint64[](1);
        ids[0] = id;
        vm.prank(bob);
        vm.expectRevert(IRateOrderBookCore.NotOrderOwner.selector);
        book.cancel(ids);
        vm.prank(alice);
        book.cancel(ids);
        assertEq(_restingLoss(EXPIRY, alice), 0);
        vm.prank(alice);
        vm.expectRevert(IRateOrderBookCore.UnknownOrder.selector);
        book.cancel(ids);
    }

    function test_take_revertsOnceBandExhausted() public {
        source.setRate(50e16);
        vm.warp(block.timestamp + 4 hours);
        _fund(alice, 10_000e6);
        vm.prank(alice);
        vm.expectRevert(IRateOrderBook.BandExhausted.selector);
        book.place(EXPIRY, RECEIVE, 1000, MIN_ORDER, false, 0);
    }

    function test_take_revertsAtCutoff() public {
        _fund(alice, 10_000e6);
        vm.warp(EXPIRY - CUTOFF);
        vm.prank(alice);
        vm.expectRevert(IRateOrderBookCore.TradingClosed.selector);
        book.place(EXPIRY, RECEIVE, 1000, MIN_ORDER, false, 0);
    }

    /// @dev A one-wei take would otherwise cancel a minimum-size order as dust at no real cost.
    function test_take_belowTheMinimumIsRejected() public {
        _fund(alice, 10_000e6);
        uint64 id = _place(alice, RECEIVE, CENTRE_TICK, MIN_ORDER);
        _fund(bob, 10_000e6);
        vm.prank(bob);
        vm.expectRevert(IRateOrderBookCore.InvalidNotional.selector);
        book.take(EXPIRY, PAY, CENTRE_TICK, MIN_ORDER - 1, 0, 32);
        assertEq(book.getOrder(id).remaining, MIN_ORDER);
    }

    function test_take_revertsWhenTakerCannotCover() public {
        _fund(alice, 10_000e6);
        _place(alice, RECEIVE, 1000, 1_000_000e6);
        _fund(bob, 1e6);
        vm.prank(bob);
        vm.expectRevert(IRateOrderBookCore.InsufficientCollateral.selector);
        book.take(EXPIRY, PAY, 1000, 1_000_000e6, 0, 32);
    }

    // ───────────────────────────── fees ─────────────────────────────

    function test_fees_takerFeeFundsRebateAndTreasury() public {
        vm.prank(owner);
        book.setFees(TAKER_FEE, 2e13);
        uint64 next = _openNextSeries();
        _fund(next, alice, 10_000e6);
        _fund(next, bob, 10_000e6);
        _place(next, alice, RECEIVE, CENTRE_TICK, N);
        _take(next, bob, PAY, CENTRE_TICK, N);

        uint256 tau = next - block.timestamp;
        uint256 fee = Math.mulDiv(N, uint256(TAKER_FEE) * tau, WAD * YEAR, Math.Rounding.Ceil);
        uint256 rebate = Math.mulDiv(N, 2e13 * tau, WAD * YEAR);
        assertEq(_collateral(next, bob), 10_000e6 - fee);
        assertEq(_collateral(next, alice), 10_000e6 + rebate);
        assertEq(book.treasuryAccrued(), fee - rebate);

        book.collectFees();
        assertEq(usdc.balanceOf(treasury), fee - rebate);
        assertEq(book.treasuryAccrued(), 0);
    }

    function test_setFees_bounds() public {
        vm.startPrank(owner);
        vm.expectRevert(IRateOrderBookCore.InvalidFees.selector);
        book.setFees(TAKER_FEE, TAKER_FEE + 1);
        uint64 maxFee = book.MAX_TAKER_FEE_RATE();
        assertEq(maxFee, 25e14, "25 bp per year");
        vm.expectRevert(IRateOrderBookCore.InvalidFees.selector);
        book.setFees(maxFee + 1, 0);
        book.setFees(maxFee, maxFee);
        vm.stopPrank();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        book.setFees(0, 0);
    }

    function test_parameterChanges_onlyReachLaterSeries() public {
        vm.prank(owner);
        book.setFees(2e13, 0);
        assertEq(book.getSeries(EXPIRY).takerFeeRate, TAKER_FEE);
        assertEq(book.getSeries(_openNextSeries()).takerFeeRate, 2e13);
    }

    // ───────────────────────────── collateral ─────────────────────────────

    function test_withdraw_onlyFreeCollateral() public {
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        _place(alice, RECEIVE, CENTRE_TICK, N);
        _take(bob, PAY, CENTRE_TICK, N);

        (, uint256 free) = book.requiredCollateral(EXPIRY, bob);
        vm.prank(bob);
        vm.expectRevert(IRateOrderBookCore.InsufficientCollateral.selector);
        book.withdraw(EXPIRY, free + 1, bob);
        vm.prank(bob);
        book.withdraw(EXPIRY, free, bob);
        assertEq(usdc.balanceOf(bob), free);
    }

    function test_requiredCollateral_neverRisesWithoutTrading(uint256 seed) public {
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        _place(alice, RECEIVE, 1030, N);
        _take(bob, PAY, 1030, N);
        (uint256 aliceReq, ) = book.requiredCollateral(EXPIRY, alice);
        (uint256 bobReq, ) = book.requiredCollateral(EXPIRY, bob);

        for (uint256 i; i < 6; ++i) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            source.setRate(bound(seed, 0, 12e16));
            vm.warp(block.timestamp + bound(seed >> 128, 1, 3 hours));
            (uint256 a, ) = book.requiredCollateral(EXPIRY, alice);
            (uint256 b, ) = book.requiredCollateral(EXPIRY, bob);
            assertLe(a, aliceReq, "receive-fixed requirement rose");
            assertLe(b, bobReq, "pay-fixed requirement rose");
            (aliceReq, bobReq) = (a, b);
        }
    }

    /// @dev What resting orders add can rise without a trade: their losses are valued when placed, and
    ///      a rising floor lowers a receive-fixed position's payoff at the low end. The position's own
    ///      requirement still doesn't rise, the account still settles, and cancelling frees the rest.
    function test_marginUsed_canRiseWithRestingOrdersButThePositionStaysCovered() public {
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        _place(alice, RECEIVE, CENTRE_TICK, N);
        _take(bob, PAY, CENTRE_TICK, N);
        uint64 bid = _place(alice, PAY, 1100, 5 * N);
        (, uint256 free) = book.requiredCollateral(EXPIRY, alice);
        vm.prank(alice);
        book.withdraw(EXPIRY, free, alice);
        (uint256 positionBefore, ) = book.requiredCollateral(EXPIRY, alice);
        uint256 usedBefore = book.marginUsed(EXPIRY, alice);
        assertEq(_collateral(EXPIRY, alice), usedBefore, "fully used");

        vm.warp(EXPIRY - 2 hours);
        (uint256 positionAfter, uint256 freeAfter) = book.requiredCollateral(EXPIRY, alice);
        uint256 usedAfter = book.marginUsed(EXPIRY, alice);
        assertGt(usedAfter, usedBefore, "orders' share rose with no trade");
        assertGt(usedAfter, _collateral(EXPIRY, alice), "now short with its orders counted");
        assertEq(freeAfter, 0);
        assertLe(positionAfter, positionBefore, "the position's requirement did not rise");
        assertGe(_collateral(EXPIRY, alice), positionAfter, "the position is covered");

        uint64[] memory ids = new uint64[](1);
        ids[0] = bid;
        vm.prank(alice);
        book.cancel(ids);
        (, freeAfter) = book.requiredCollateral(EXPIRY, alice);
        assertGt(freeAfter, 0, "cancelling frees collateral again");
        _settle(EXPIRY);
        _claim(EXPIRY, alice);
    }

    // ───────────────────────────── settlement ─────────────────────────────

    function test_settlement_payoutMatchesPerFillFormula(uint256 fillDelay, uint256 realizedRate) public {
        fillDelay = bound(fillDelay, 0, EXPIRY - CUTOFF - OPEN_TIME - 1);
        realizedRate = bound(realizedRate, 0, 12e16);
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        _place(alice, RECEIVE, CENTRE_TICK, N);

        vm.warp(OPEN_TIME + fillDelay);
        source.setRate(realizedRate);
        uint256 indexAtFill = source.current();
        uint256 tau = EXPIRY - block.timestamp;
        _take(bob, PAY, CENTRE_TICK, N);
        uint256 fee = Math.mulDiv(N, uint256(TAKER_FEE) * tau, WAD * YEAR, Math.Rounding.Ceil);

        _settle(EXPIRY);
        IRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        vm.warp(EXPIRY);
        uint256 expected = source.current();
        if (expected < s.indexLo) expected = s.indexLo;
        if (expected > s.indexHi) expected = s.indexHi;
        assertApproxEqAbs(s.settlementIndex, expected, 2, "settlement index = clamped index at expiry");

        // Receive-fixed gain: N*r*tau/YEAR - N*(I*/I_e - 1).
        int256 fixedGain = int256(Math.mulDiv(N, uint256(CENTRE_TICK) * TICK_SIZE * tau, WAD * YEAR));
        int256 floatingCost = int256(Math.mulDiv(N, s.settlementIndex, indexAtFill)) - int256(uint256(N));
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

        source.setRate(40e16);
        _settle(EXPIRY);
        IRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        assertEq(s.settlementIndex, s.indexHi);
        uint256 aliceOut = _claim(EXPIRY, alice);
        assertApproxEqAbs(aliceOut, 10_000e6 - aliceReq, 1, "loss is exactly the band-top worst case");
    }

    function test_settlement_clampsAtBandBottom() public {
        source.setRate(0);
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        _place(alice, RECEIVE, CENTRE_TICK, N);
        _take(bob, PAY, CENTRE_TICK, N);
        _settle(EXPIRY);
        IRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        assertEq(s.settlementIndex, s.indexLo);
        assertGt(_claim(EXPIRY, alice), 10_000e6);
    }

    function test_finalize_settlesOnTheFirstCallAfterExpiry() public {
        vm.expectRevert(IRateOrderBookCore.NotExpired.selector);
        book.finalize(EXPIRY);

        // Nothing observed since the series opened: one call just after expiry still settles.
        vm.warp(EXPIRY + 5);
        book.finalize(EXPIRY);
        IRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        assertTrue(s.finalized);
        assertEq(s.preTimestamp, OPEN_TIME);
        vm.warp(EXPIRY);
        assertApproxEqAbs(s.settlementIndex, source.current(), 2, "interpolated across the whole series");
    }

    function test_observations_tradesAndPokesRecordTheLatestBeforeExpiry() public {
        vm.warp(OPEN_TIME + 3 hours);
        book.pokeSeries(EXPIRY);
        assertEq(book.getSeries(EXPIRY).preTimestamp, OPEN_TIME + 3 hours, "a poke at any time before expiry");

        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        _place(alice, RECEIVE, CENTRE_TICK, N);
        vm.warp(OPEN_TIME + 5 hours);
        _take(bob, PAY, CENTRE_TICK, N);
        IRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        assertEq(s.preTimestamp, OPEN_TIME + 5 hours, "a trade records the index it read");
        assertEq(s.preIndex, source.current());
    }

    function test_finalize_takesItsOwnPostObservation() public {
        vm.warp(EXPIRY - 60);
        book.pokeSeries(EXPIRY);
        vm.warp(EXPIRY + 2);
        book.finalize(EXPIRY);
        IRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        assertEq(s.postTimestamp, EXPIRY + 2);
        assertFalse(s.fallbackSettled);
    }

    function test_finalize_fallsBackWhenSourceStaysDown() public {
        vm.warp(EXPIRY - 60);
        book.pokeSeries(EXPIRY);
        source.setDown(true);
        vm.warp(EXPIRY + 1);
        vm.expectRevert(IRateOrderBookCore.NoSettlementObservation.selector);
        book.finalize(EXPIRY);

        vm.warp(EXPIRY + book.ORACLE_FAILURE_GRACE());
        book.finalize(EXPIRY);
        IRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        assertTrue(s.fallbackSettled);
        assertEq(s.preTimestamp, EXPIRY - 60);
        uint256 path = s.preIndex + Math.mulDiv(s.preIndex, s.bandCentre * 60, WAD * YEAR);
        assertEq(s.settlementIndex, path, "last observation carried to expiry at the band centre");
    }

    function test_claim_toOtherAddressOnce() public {
        _fund(alice, 10_000e6);
        _settle(EXPIRY);
        vm.prank(alice);
        book.claim(EXPIRY, carol);
        assertEq(usdc.balanceOf(carol), 10_000e6);
        vm.prank(alice);
        vm.expectRevert(IRateOrderBookCore.AlreadyClaimed.selector);
        book.claim(EXPIRY, carol);
    }

    function test_claim_revertsBeforeFinalize() public {
        vm.prank(alice);
        vm.expectRevert(IRateOrderBookCore.SeriesNotFinalized.selector);
        book.claim(EXPIRY, alice);
    }

    // ───────────────────────────── batching ─────────────────────────────

    function test_multicall_depositAndTakeInOneTransaction() public {
        _fund(alice, 10_000e6);
        _place(alice, RECEIVE, CENTRE_TICK, N);
        usdc.mint(bob, 1_000e6);
        vm.prank(bob);
        usdc.approve(address(book), 1_000e6);

        bytes[] memory calls = new bytes[](2);
        calls[0] = abi.encodeCall(book.deposit, (EXPIRY, 1_000e6));
        calls[1] = abi.encodeCall(book.take, (EXPIRY, PAY, CENTRE_TICK, N, 0, 32));
        vm.prank(bob);
        bytes[] memory results = book.multicall(calls);

        assertEq(abi.decode(results[1], (uint128)), N, "take result returned");
        IRateOrderBookCore.Account memory a = book.getAccount(EXPIRY, bob);
        assertGt(a.indexUnits, 0, "bob holds the pay-fixed position");
        assertLt(a.collateral, 1_000e6, "fee taken from the deposit made in the same transaction");
    }

    function test_multicall_revertsAsAWhole() public {
        _fund(alice, 10_000e6);
        _place(alice, RECEIVE, CENTRE_TICK, N);
        usdc.mint(bob, 1e6);
        vm.prank(bob);
        usdc.approve(address(book), 1e6);

        bytes[] memory calls = new bytes[](2);
        calls[0] = abi.encodeCall(book.deposit, (EXPIRY, 1e6));
        calls[1] = abi.encodeCall(book.take, (EXPIRY, PAY, CENTRE_TICK, N, 0, 32)); // 1 USDC cannot cover it
        vm.prank(bob);
        vm.expectRevert(IRateOrderBookCore.InsufficientCollateral.selector);
        book.multicall(calls);

        assertEq(book.getAccount(EXPIRY, bob).collateral, 0, "deposit rolled back");
        assertEq(usdc.balanceOf(bob), 1e6);
    }

    function test_multicall_claimAndRollIntoNextSeries() public {
        _fund(alice, 10_000e6);
        _settle(EXPIRY);
        uint64 next = _openNextSeries();
        vm.prank(alice);
        usdc.approve(address(book), 10_000e6);

        bytes[] memory calls = new bytes[](2);
        calls[0] = abi.encodeCall(book.claim, (EXPIRY, alice));
        calls[1] = abi.encodeCall(book.deposit, (next, 10_000e6));
        vm.prank(alice);
        book.multicall(calls);

        assertTrue(book.getAccount(EXPIRY, alice).claimed);
        assertEq(_collateral(next, alice), 10_000e6);
        assertEq(usdc.balanceOf(alice), 0);
    }

    // ───────────────────────────── limits and pause ─────────────────────────────

    function test_openInterestCap() public {
        vm.prank(owner);
        book.setMaxOpenInterest(1_000_000e6);
        uint64 next = _openNextSeries();
        _fund(next, alice, 10_000e6);
        _fund(next, bob, 10_000e6);
        _place(next, alice, RECEIVE, CENTRE_TICK, 1_000_000e6);
        _place(next, alice, RECEIVE, CENTRE_TICK, 500_000e6);
        assertEq(_take(next, bob, PAY, CENTRE_TICK, 600_000e6), 600_000e6);
        vm.prank(bob);
        vm.expectRevert(IRateOrderBookCore.OpenInterestCap.selector);
        book.take(next, PAY, CENTRE_TICK, 600_000e6, 0, 32);
    }

    function test_pause_blocksTradingButNotExits() public {
        _fund(alice, 10_000e6);
        uint64 id = _place(alice, RECEIVE, CENTRE_TICK, 200_000e6);
        vm.prank(owner);
        book.pause();

        vm.startPrank(alice);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        book.place(EXPIRY, RECEIVE, CENTRE_TICK, MIN_ORDER, false, 0);
        // No new money goes into a paused book.
        vm.expectRevert(Pausable.EnforcedPause.selector);
        book.deposit(EXPIRY, 1);
        vm.stopPrank();

        uint64[] memory ids = new uint64[](1);
        ids[0] = id;
        vm.prank(alice);
        book.cancel(ids);
        vm.prank(alice);
        book.withdraw(EXPIRY, 1_000e6, alice);
        _settle(EXPIRY);
        assertEq(_claim(EXPIRY, alice), 9_000e6);
    }

    // ───────────────────────────── settlement floor ─────────────────────────────
    // Settlement never lands below an index a margin check relied on, so every account can claim
    // and no series is paid out of another's collateral.

    /// @dev Self-paired attacker: pay fixed at the band top against its own receive-fixed order,
    ///      wait out expiry until the live index passes indexHi, withdraw, and let the winning
    ///      side be paid from another series. The floor keeps the losing side margined.
    function test_floor_postExpiryWithdrawCannotDrainAnotherSeries() public {
        uint128 notional = 10_000_000e6;
        uint16 bandTopTick = 1300;
        _fund(bob, 1_000e6);
        _place(bob, RECEIVE, bandTopTick, notional);
        _fund(alice, 8_000e6);
        _take(alice, PAY, bandTopTick, notional);

        uint64 next = _openNextSeries();
        _fund(next, carol, 10_000e6);

        vm.warp(EXPIRY + 8 hours); // nobody has finalized
        assertGt(source.current(), book.getSeries(EXPIRY).indexHi, "live index is past the band top");
        _withdrawFree(EXPIRY, alice);
        book.finalize(EXPIRY);

        uint256 attackerOut = usdc.balanceOf(alice) + _claim(EXPIRY, alice) + _claim(EXPIRY, bob);
        assertLe(attackerOut, 9_000e6, "no profit from the shared balance");
        assertGe(usdc.balanceOf(address(book)), _collateral(next, carol), "carol stays covered");
    }

    function test_floor_withdrawJustAfterExpiryLeavesAccountSolvent() public {
        _fund(bob, 10_000e6);
        _place(bob, RECEIVE, CENTRE_TICK + 20, N);
        _fund(alice, 10_000e6);
        _take(alice, PAY, CENTRE_TICK + 20, N);

        vm.warp(EXPIRY - 1);
        book.pokeSeries(EXPIRY);
        vm.warp(EXPIRY + 9 minutes);
        book.pokeSeries(EXPIRY);
        _withdrawFree(EXPIRY, alice);
        book.finalize(EXPIRY);
        assertGe(_value(EXPIRY, alice), 0);
        _claim(EXPIRY, alice);
    }

    /// @dev Nobody observes near expiry, the rate falls afterwards and the post observation lands
    ///      a day late: the interpolation would sag below the last trade's index without the floor.
    function test_floor_latePostObservationStaysAboveTheLastTrade() public {
        vm.warp(EXPIRY - 2 hours);
        _fund(bob, 10_000e6);
        _place(bob, RECEIVE, CENTRE_TICK, N);
        _fund(alice, 12e6); // just above her 11.42 requirement, so nothing else observes the index
        _take(alice, PAY, CENTRE_TICK, N);
        uint256 tradeIndex = source.current();

        vm.warp(EXPIRY);
        source.setRate(2e16);
        vm.warp(EXPIRY + 23 hours);
        book.finalize(EXPIRY);
        assertGe(book.getSeries(EXPIRY).settlementIndex, tradeIndex);
        assertGe(_value(EXPIRY, alice), 0);
        _claim(EXPIRY, alice);
    }

    function test_floor_fallbackStaysAboveTheLastObservation() public {
        vm.warp(OPEN_TIME + 10 hours);
        source.setRate(7e16); // above the 5% band centre the fallback would otherwise use
        vm.warp(EXPIRY - 2 hours);
        _fund(bob, 10_000e6);
        _place(bob, RECEIVE, CENTRE_TICK, N);
        _fund(alice, 1_000e6);
        _take(alice, PAY, CENTRE_TICK, N);
        _withdrawFree(EXPIRY, alice);

        vm.warp(EXPIRY - 30 minutes);
        source.setDown(true);
        vm.warp(EXPIRY + book.ORACLE_FAILURE_GRACE());
        book.finalize(EXPIRY);
        IRateOrderBook.Series memory s = book.getSeries(EXPIRY);
        assertTrue(s.fallbackSettled);
        assertGe(s.settlementIndex, s.preIndex);
        assertGe(_value(EXPIRY, alice), 0);
        _claim(EXPIRY, alice);
    }

    /// @dev The last observation is always a sound floor, so neither side is stuck while the
    ///      source cannot answer.
    function test_withdraw_worksWhileTheSourceIsDown() public {
        _fund(alice, 10_000e6);
        _place(alice, RECEIVE, CENTRE_TICK, N);
        _fund(bob, 10_000e6);
        _take(bob, PAY, CENTRE_TICK, N);
        vm.warp(block.timestamp + 1 hours);
        source.setDown(true);
        vm.prank(alice);
        book.withdraw(EXPIRY, 1_000e6, alice);
        (uint256 required, uint256 free) = book.requiredCollateral(EXPIRY, bob);
        assertGt(required, 0, "pay-fixed margined at the last observation");
        vm.prank(bob);
        book.withdraw(EXPIRY, free, bob);
    }

    // ───────────────────────────── book hygiene ─────────────────────────────

    function test_place_remainderThatStillCrossesIsNotRested() public {
        _fund(bob, 100_000e6);
        for (uint256 i; i < 33; ++i) _place(bob, RECEIVE, CENTRE_TICK, MIN_ORDER);
        _fund(alice, 100_000e6);
        (uint64 id, uint128 filled) = _place(EXPIRY, alice, PAY, CENTRE_TICK, 40 * MIN_ORDER);
        assertEq(filled, 32 * MIN_ORDER, "fill budget spent");
        assertEq(id, 0, "remainder dropped");
        (bool bidFound, , ) = book.bestTick(EXPIRY, PAY);
        assertFalse(bidFound, "book not crossed");
        assertEq(_restingLoss(EXPIRY, alice), 0);
    }

    function test_fill_cancelsARemainderBelowTheMinimum() public {
        _fund(bob, 10_000e6);
        uint64 id = _place(bob, RECEIVE, CENTRE_TICK, 2 * MIN_ORDER);
        _fund(alice, 10_000e6);
        _take(alice, PAY, CENTRE_TICK, MIN_ORDER + 1);
        assertEq(book.getOrder(id).owner, address(0), "dust remainder cancelled");
        assertEq(_restingLoss(EXPIRY, bob), 0, "its lock released");
        (, , , bool active) = book.getLevel(EXPIRY, RECEIVE, CENTRE_TICK);
        assertFalse(active);
    }

    /// @dev Orders on the shortest allowed life, stacked ahead of real liquidity, cost a taker
    ///      visits but not fills once they expire.
    function test_take_expiredWallDoesNotSpendTheFillBudget() public {
        uint64 shortest = uint64(block.timestamp + book.MIN_ORDER_LIFETIME());
        _fund(alice, 10_000e6);
        _place(alice, RECEIVE, CENTRE_TICK + 10, 1_000_000e6);
        _fund(carol, 100e6);
        vm.startPrank(carol);
        for (uint256 i; i < 32; ++i) {
            book.place(EXPIRY, RECEIVE, CENTRE_TICK + 5, MIN_ORDER, false, shortest);
        }
        vm.stopPrank();
        vm.warp(shortest + 1);

        _fund(bob, 10_000e6);
        assertEq(_take(bob, PAY, CENTRE_TICK + 10, 500_000e6), 500_000e6);
        assertEq(_restingLoss(EXPIRY, carol), 0, "expired orders cleared");
    }

    function test_take_visitsAreBounded() public {
        uint256 visits = book.MAX_VISITS();
        uint64 shortest = uint64(block.timestamp + book.MIN_ORDER_LIFETIME());
        _fund(alice, 10_000e6);
        _place(alice, RECEIVE, CENTRE_TICK + 10, 1_000_000e6);
        _fund(carol, 1_000e6);
        vm.startPrank(carol);
        for (uint256 i; i < visits; ++i) {
            book.place(EXPIRY, RECEIVE, CENTRE_TICK + 5, MIN_ORDER, false, shortest);
        }
        vm.stopPrank();
        vm.warp(shortest + 1);

        _fund(bob, 10_000e6);
        assertEq(_take(bob, PAY, CENTRE_TICK + 10, 500_000e6), 0, "walk stops after MAX_VISITS");
        assertEq(_take(bob, PAY, CENTRE_TICK + 10, 500_000e6), 500_000e6, "the next take reaches liquidity");
    }

    function test_place_notionalCappedAtSeriesOpenInterest() public {
        vm.prank(owner);
        book.setMaxOpenInterest(10_000_000e6);
        uint64 next = _openNextSeries();
        // An ask above the band top locks nothing, so only the cap stops it swelling its level.
        assertEq(book.previewLock(next, RECEIVE, 2000, 10_000_000e6), 0);
        vm.startPrank(dave);
        vm.expectRevert(IRateOrderBookCore.InvalidNotional.selector);
        book.place(next, RECEIVE, 2000, 10_000_000e6 + 1, true, 0);
        book.place(next, RECEIVE, 2000, 10_000_000e6, true, 0);
        vm.stopPrank();
    }

    // ───────────────────────────── caps ─────────────────────────────

    function test_raiseSeriesOpenInterest_reopensAFilledCap() public {
        vm.prank(owner);
        book.setMaxOpenInterest(10_000_000e6);
        uint64 next = _openNextSeries();
        // Two offsetting accounts fill the cap for about a dollar of fees.
        _fund(next, carol, 2_000e6);
        _fund(next, dave, 2_000e6);
        _place(next, carol, RECEIVE, CENTRE_TICK, 10_000_000e6);
        _take(next, dave, PAY, CENTRE_TICK, 10_000_000e6);

        _fund(next, alice, 10_000e6);
        _fund(next, bob, 10_000e6);
        _place(next, alice, RECEIVE, CENTRE_TICK, 100_000e6);
        vm.prank(bob);
        vm.expectRevert(IRateOrderBookCore.OpenInterestCap.selector);
        book.take(next, PAY, CENTRE_TICK, 100_000e6, 0, 32);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        book.raiseSeriesOpenInterest(next, 20_000_000e6);
        vm.startPrank(owner);
        vm.expectRevert(IRateOrderBookCore.OpenInterestNotRaised.selector);
        book.raiseSeriesOpenInterest(next, 10_000_000e6);
        book.raiseSeriesOpenInterest(next, 20_000_000e6);
        vm.stopPrank();
        assertEq(_take(next, bob, PAY, CENTRE_TICK, 100_000e6), 100_000e6);
    }

    function test_depositCap_boundsCollateralAcrossSeries() public {
        vm.prank(owner);
        book.setMaxTotalCollateral(30_000e6);
        _fund(alice, 10_000e6);
        uint64 next = _openNextSeries();
        _fund(next, bob, 20_000e6);

        usdc.mint(carol, 1);
        vm.startPrank(carol);
        usdc.approve(address(book), 1);
        vm.expectRevert(IRateOrderBookCore.DepositCapExceeded.selector);
        book.deposit(next, 1);
        vm.stopPrank();

        vm.prank(bob);
        book.withdraw(next, 5_000e6, bob);
        _fund(next, carol, 5_000e6);
        assertEq(book.totalCollateral(), 30_000e6);
    }

    function test_depositCap_tracksCollateralPlusFeesThroughSettlement() public {
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        _place(alice, RECEIVE, CENTRE_TICK, N);
        _take(bob, PAY, CENTRE_TICK, N);
        assertEq(book.totalCollateral(), 20_000e6, "fees move inside the total");

        vm.prank(owner);
        book.setMaxTotalCollateral(1); // below the total: deposits stop, exits don't
        vm.prank(alice);
        book.withdraw(EXPIRY, 1_000e6, alice);
        _settle(EXPIRY);
        _claim(EXPIRY, alice);
        _claim(EXPIRY, bob);
        book.collectFees();
        assertEq(book.totalCollateral(), usdc.balanceOf(address(book)), "only rounding dust left");
        assertLe(book.totalCollateral(), 2);
    }

    /// @dev A loser who lost everything has no reason to claim; the winner's payout already took
    ///      that collateral, so it must not stay counted against the cap.
    function test_depositCap_counterFollowsTokensWhenALoserNeverClaims() public {
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
        _place(alice, RECEIVE, CENTRE_TICK, 10_000_000e6);
        _take(bob, PAY, CENTRE_TICK, 10_000_000e6);
        source.setRate(5e17); // settles at the band top: alice loses the most she can
        _settle(EXPIRY);
        _claim(EXPIRY, bob);
        assertEq(book.totalCollateral(), usdc.balanceOf(address(book)));
    }

    function _withdrawFree(uint64 expiry, address who) internal {
        (, uint256 free) = book.requiredCollateral(expiry, who);
        vm.prank(who);
        book.withdraw(expiry, free, who);
    }

    function _value(uint64 expiry, address who) internal view returns (int256) {
        IRateOrderBookCore.Account memory a = book.getAccount(expiry, who);
        int256 units = a.indexUnits;
        uint256 settle = book.getSeries(expiry).settlementIndex;
        int256 unitValue = units >= 0
            ? int256(Math.mulDiv(uint256(units), settle, 1e45))
            : -int256(Math.mulDiv(uint256(-units), settle, 1e45, Math.Rounding.Ceil));
        return int256(a.collateral) + a.fixedCash + unitValue;
    }
}
