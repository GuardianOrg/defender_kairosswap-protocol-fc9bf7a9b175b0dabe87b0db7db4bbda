// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Test } from "forge-std/Test.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { RateOrderBook } from "../../contracts/rateorderbook/RateOrderBook.sol";
import { IRateOrderBook } from "../../contracts/rateorderbook/interfaces/IRateOrderBook.sol";
import { IRateOrderBookCore } from "../../contracts/rateorderbook/interfaces/IRateOrderBookCore.sol";
import { ICumulativeIndexSource } from "../../contracts/rateorderbook/interfaces/ICumulativeIndexSource.sol";
import { CumulativeIndexBorrowCompound } from "../../contracts/v1.1/oracles/cumulativeIndex/CumulativeIndexBorrowCompound.sol";

/// @notice A full day of a book on a live Base index source: checkpoints, open, a trade, settlement and
///         claims, with the source read through the day. Skips unless BASE_FORK_RPC_URL is set
///         (optionally pinned with BASE_FORK_BLOCK).
abstract contract RateOrderBookBaseForkBase is Test {
    address internal constant BASE_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;

    uint128 internal constant NOTIONAL = 5_000_000e6;
    uint256 internal constant DEPOSIT = 2_000e6;

    RateOrderBook internal book;
    /// @dev The index source the book reads.
    address internal source;
    address internal maker = makeAddr("maker");
    address internal taker = makeAddr("taker");
    bool internal forkReady;

    /// @dev The index source for the book under test: a deployed one, or one deployed on the fork.
    function _indexSource() internal virtual returns (address);

    /// @dev That the source tracks the market the deploy script expects.
    function _checkSource() internal view virtual;

    function setUp() public {
        string memory rpc = vm.envOr("BASE_FORK_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return;
        uint256 forkBlock = vm.envOr("BASE_FORK_BLOCK", uint256(0));
        if (forkBlock == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, forkBlock);
        forkReady = true;
        source = _indexSource();

        book = new RateOrderBook(
            IRateOrderBookCore.Config({
                indexSource: source,
                collateralToken: BASE_USDC,
                owner: address(this),
                treasury: makeAddr("treasury"),
                seriesLength: 1 days,
                seriesSpacing: 1 days,
                expiryOffset: 0,
                cutoff: 15 minutes,
                tickSize: 5e13,
                maxTick: 6000,
                minOrderNotional: 10_000e6,
                takerFeeRate: 5e13,
                makerRebateRate: 0,
                maxOpenInterest: type(uint128).max,
                maxTotalCollateral: type(uint128).max,
                bandHalfWidth: 15e15
            }),
            0,
            0
        );
    }

    modifier onFork() {
        if (!forkReady) {
            vm.skip(true);
            return;
        }
        _;
    }

    function test_fork_sourceTracksExpectedMarket() public onFork {
        _checkSource();
        (uint256 index, bool valid) = ICumulativeIndexSource(source).getCumulativeIndex();
        assertTrue(valid, "source reports a valid index");
        assertGt(index, 1e27, "a RAY index that has accrued");
    }

    function test_fork_fullDayLifecycle() public onFork {
        // Two checkpoints a day apart, then open the next whole-day series an hour after midnight.
        book.poke();
        vm.warp(block.timestamp + 24 hours);
        book.poke();
        uint256 midnight = (block.timestamp / 1 days + 1) * 1 days;
        vm.warp(midnight + 1 hours);
        uint64 expiry = uint64(midnight + 1 days);
        book.openSeries(expiry);

        IRateOrderBook.Series memory s = book.getSeries(expiry);
        assertGt(s.bandCentre, 0, "live trailing rate");
        uint16 tick = uint16(s.bandCentre / book.tickSize());

        _fund(expiry, maker);
        _fund(expiry, taker);
        vm.prank(maker);
        book.place(expiry, IRateOrderBookCore.Side.RECEIVE_FIXED, tick, NOTIONAL, true, 0);
        vm.prank(taker);
        assertEq(book.take(expiry, IRateOrderBookCore.Side.PAY_FIXED, tick, NOTIONAL, 0, 32), NOTIONAL);

        // Through the day the source stays valid and never falls (a projected index included).
        uint256 last = _index();
        for (uint256 t = midnight + 6 hours; t < expiry; t += 6 hours) {
            vm.warp(t);
            book.pokeSeries(expiry);
            uint256 index = _index();
            assertGe(index, last, "index never falls");
            last = index;
        }

        vm.warp(expiry - 2);
        book.pokeSeries(expiry);
        vm.warp(expiry + 2);
        book.pokeSeries(expiry);
        book.finalize(expiry);

        s = book.getSeries(expiry);
        assertFalse(s.fallbackSettled, "settled on the source, not the fallback");
        assertGe(s.settlementIndex, s.indexLo);
        assertLe(s.settlementIndex, s.indexHi);
        assertGt(s.settlementIndex, s.indexOpen, "the index grew over the series");
        vm.prank(maker);
        uint256 makerOut = book.claim(expiry, maker);
        vm.prank(taker);
        uint256 takerOut = book.claim(expiry, taker);
        uint256 paidOut = makerOut + takerOut + book.treasuryAccrued();
        assertLe(paidOut, 2 * DEPOSIT, "never pays out more than deposited");
        assertApproxEqAbs(paidOut, 2 * DEPOSIT, 2, "zero-sum up to rounding dust");
    }

    /// @dev Two days with the flows a market maker uses daily: a partial fill, withdrawals of free
    ///      collateral, claiming a settled series into the next one, trading again, and claiming to the
    ///      wallet. Every token out, fees included, equals what went in.
    function test_fork_twoDaysWithdrawPartialFillClaimInto() public onFork {
        book.poke();
        vm.warp(block.timestamp + 24 hours);
        book.poke();
        uint256 midnight = (block.timestamp / 1 days + 1) * 1 days;
        vm.warp(midnight + 1 hours);
        uint64 day1 = uint64(midnight + 1 days);
        uint64 day2 = day1 + 1 days;
        book.openSeries(day1);
        uint16 tick = uint16(book.getSeries(day1).bandCentre / book.tickSize());

        _fund(day1, maker);
        _fund(day1, taker);

        // A partial fill: 2M of a 5M resting order, which keeps the rest.
        vm.prank(maker);
        (uint64 orderId, ) = book.place(day1, IRateOrderBookCore.Side.RECEIVE_FIXED, tick, NOTIONAL, true, 0);
        vm.prank(taker);
        assertEq(book.take(day1, IRateOrderBookCore.Side.PAY_FIXED, tick, 2_000_000e6, 0, 32), 2_000_000e6);
        assertEq(book.getOrder(orderId).remaining, NOTIONAL - 2_000_000e6, "the rest still rests");

        // Both withdraw half of what their positions and orders leave free.
        uint256 withdrawn = _withdrawHalfFree(day1, maker) + _withdrawHalfFree(day1, taker);
        assertGt(withdrawn, 0);

        // Through the day: the index never falls, and the checkpoints the next series opens on.
        uint256 last = _index();
        for (uint256 t = midnight + 6 hours; t < day1; t += 6 hours) {
            vm.warp(t);
            book.poke();
            book.pokeSeries(day1);
            uint256 index = _index();
            assertGe(index, last, "index never falls");
            last = index;
        }
        vm.warp(day1 - 2);
        book.pokeSeries(day1);

        // Day 2 opens just after day 1 ends; day 1 settles and both roll their results into day 2.
        vm.warp(day1 + 2);
        book.pokeSeries(day1);
        book.finalize(day1);
        assertFalse(book.getSeries(day1).fallbackSettled, "day 1 settled on the source");
        book.openSeries(day2);
        vm.prank(maker);
        uint256 makerRolled = book.claimInto(day1, day2);
        vm.prank(taker);
        uint256 takerRolled = book.claimInto(day1, day2);
        assertEq(book.getAccount(day2, maker).collateral, makerRolled);
        assertEq(book.getAccount(day2, taker).collateral, takerRolled);
        assertTrue(book.getAccount(day1, maker).claimed && book.getAccount(day1, taker).claimed);

        // Day 2: the other way round, the maker bidding and the taker receiving fixed.
        uint16 tick2 = uint16(book.getSeries(day2).bandCentre / book.tickSize());
        vm.prank(maker);
        book.place(day2, IRateOrderBookCore.Side.PAY_FIXED, tick2, NOTIONAL, true, 0);
        vm.prank(taker);
        assertEq(book.take(day2, IRateOrderBookCore.Side.RECEIVE_FIXED, tick2, 1_000_000e6, 0, 32), 1_000_000e6);

        vm.warp(day2 - 2);
        book.pokeSeries(day2);
        vm.warp(day2 + 2);
        book.pokeSeries(day2);
        book.finalize(day2);
        IRateOrderBook.Series memory s = book.getSeries(day2);
        assertFalse(s.fallbackSettled, "day 2 settled on the source");
        assertGe(s.settlementIndex, s.indexLo);
        assertLe(s.settlementIndex, s.indexHi);

        vm.prank(maker);
        uint256 makerOut = book.claim(day2, maker);
        vm.prank(taker);
        uint256 takerOut = book.claim(day2, taker);

        // Everything that went in came out to the two wallets or the treasury.
        uint256 out = withdrawn + makerOut + takerOut;
        assertEq(IERC20(BASE_USDC).balanceOf(maker) + IERC20(BASE_USDC).balanceOf(taker), out);
        assertLe(out + book.treasuryAccrued(), 2 * DEPOSIT, "never pays out more than deposited");
        assertApproxEqAbs(out + book.treasuryAccrued(), 2 * DEPOSIT, 4, "zero-sum up to rounding dust");
        assertApproxEqAbs(
            IERC20(BASE_USDC).balanceOf(address(book)),
            book.treasuryAccrued(),
            4,
            "book holds only fees"
        );
    }

    function _withdrawHalfFree(uint64 expiry, address who) internal returns (uint256 amount) {
        (, uint256 free) = book.requiredCollateral(expiry, who);
        amount = free / 2;
        vm.prank(who);
        book.withdraw(expiry, amount, who);
    }

    function _index() internal view returns (uint256 index) {
        bool valid;
        (index, valid) = ICumulativeIndexSource(source).getCumulativeIndex();
        assertTrue(valid, "source reports a valid index");
    }

    function _fund(uint64 expiry, address who) internal {
        deal(BASE_USDC, who, DEPOSIT);
        vm.startPrank(who);
        IERC20(BASE_USDC).approve(address(book), DEPOSIT);
        book.deposit(expiry, DEPOSIT);
        vm.stopPrank();
    }
}

interface IAaveIndexSource {
    function aavePool() external view returns (address);
    function asset() external view returns (address);
}

interface ICompoundIndexSource {
    function comet() external view returns (address);
}

/// @notice The Aave book: Base Aave V3 USDC variable borrow.
contract RateOrderBookBaseForkTest is RateOrderBookBaseForkBase {
    /// @dev deployments/base/CumulativeIndexBorrowAave_aave_v3_usdc_borrow.json
    address internal constant USDC_BORROW_INDEX = 0xDF0812F3A05f9E43688e8Bc31ADd2E7b672ce19B;
    address internal constant AAVE_POOL = 0xA238Dd80C259a72e81d7e4664a9801593F98d1c5;

    function _indexSource() internal pure override returns (address) {
        return USDC_BORROW_INDEX;
    }

    function _checkSource() internal view override {
        assertEq(IAaveIndexSource(USDC_BORROW_INDEX).aavePool(), AAVE_POOL, "Aave V3 Base pool");
        assertEq(IAaveIndexSource(USDC_BORROW_INDEX).asset(), BASE_USDC, "USDC reserve");
    }
}

/// @notice The Compound book: Base Compound V3 cUSDCv3 borrow, whose source projects Comet's index forward
///         from its last accrual. The books get their own source from the current adapter code
///         (deploy/rateorderbook/00_deploy_order_book_index_sources.ts), deployed here on the fork the same way.
contract RateOrderBookBaseForkCompoundTest is RateOrderBookBaseForkBase {
    address internal constant COMET_USDC = 0xb125E6687d4313864e53df431d5425969c15Eb2F;

    function _indexSource() internal override returns (address) {
        return
            address(new CumulativeIndexBorrowCompound(COMET_USDC, "Compound V3 Base USDC borrow index (order books)"));
    }

    function _checkSource() internal view override {
        assertEq(ICompoundIndexSource(source).comet(), COMET_USDC, "Base cUSDCv3");
    }
}
