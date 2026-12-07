// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Test } from "forge-std/Test.sol";
import { FundingRateOrderBook } from "../../contracts/rateorderbook/FundingRateOrderBook.sol";
import { IRateOrderBookCore } from "../../contracts/rateorderbook/interfaces/IRateOrderBookCore.sol";
import { FundingRateOrderBookBase, MockFundingSource } from "./FundingRateOrderBookBase.sol";
import { TestUSDC } from "./RateOrderBookBase.sol";

contract FundingRateOrderBookHandler is Test {
    FundingRateOrderBook internal immutable book;
    MockFundingSource internal immutable source;
    TestUSDC internal immutable usdc;
    uint256 internal immutable lastTradeTime;

    uint16 public constant LOW_TICK = 4150;
    uint16 public constant HIGH_TICK = 4230;

    /// @dev How the run settles: 0 reports through expiry, 1 the source stops reporting before
    ///      expiry (fallback from its latest hour), 2 the source reverts (fallback from the open).
    uint8 public settleMode;
    uint256 public settleDelay = 2 minutes;
    int256 public postExpiryHourly = 1.25e13;

    address[] public actors;
    uint64[] public expiries;
    uint64[] public orderIds;
    mapping(uint64 expiry => uint256) public deposited;
    mapping(uint64 expiry => uint256) public withdrawn;
    uint256 public fills;
    /// @dev Trades and withdrawals that left the acting account short of its position plus orders.
    uint256 public uncoveredAfterAction;

    constructor(
        FundingRateOrderBook book_,
        MockFundingSource source_,
        TestUSDC usdc_,
        uint64[] memory expiries_,
        address[] memory actors_
    ) {
        book = book_;
        source = source_;
        usdc = usdc_;
        expiries = expiries_;
        actors = actors_;
        lastTradeTime = expiries_[0] - book_.cutoff() - 1;
    }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    function orderCount() external view returns (uint256) {
        return orderIds.length;
    }

    function deposit(uint256 actorSeed, uint256 seriesSeed, uint256 amount) external {
        address actor = actors[actorSeed % actors.length];
        uint64 expiry = expiries[seriesSeed % expiries.length];
        amount = bound(amount, 1e6, 5_000e6);
        usdc.mint(actor, amount);
        vm.startPrank(actor);
        usdc.approve(address(book), amount);
        book.deposit(expiry, amount);
        vm.stopPrank();
        deposited[expiry] += amount;
    }

    function place(
        uint256 actorSeed,
        uint256 seriesSeed,
        uint256 sideSeed,
        uint256 tickSeed,
        uint256 notional,
        bool postOnly
    ) external {
        address actor = actors[actorSeed % actors.length];
        uint64 expiry = expiries[seriesSeed % expiries.length];
        IRateOrderBookCore.Side side = IRateOrderBookCore.Side(sideSeed % 2);
        uint16 tick = uint16(bound(tickSeed, LOW_TICK, HIGH_TICK));
        notional = bound(notional, book.minOrderNotional(), 2_000_000e6);
        vm.prank(actor);
        try book.place(expiry, side, tick, uint128(notional), postOnly, 0) returns (uint64 id, uint128 filled) {
            if (id != 0) orderIds.push(id);
            if (filled != 0) ++fills;
            _checkCovered(expiry, actor);
        } catch {}
    }

    function take(
        uint256 actorSeed,
        uint256 seriesSeed,
        uint256 sideSeed,
        uint256 tickSeed,
        uint256 notional,
        uint256 maxFills
    ) external {
        address actor = actors[actorSeed % actors.length];
        uint64 expiry = expiries[seriesSeed % expiries.length];
        IRateOrderBookCore.Side side = IRateOrderBookCore.Side(sideSeed % 2);
        uint16 tick = uint16(bound(tickSeed, LOW_TICK, HIGH_TICK));
        notional = bound(notional, book.minOrderNotional(), 3_000_000e6);
        maxFills = bound(maxFills, 1, 32);
        vm.prank(actor);
        try book.take(expiry, side, tick, uint128(notional), 0, maxFills) returns (uint128 filled) {
            if (filled != 0) ++fills;
            _checkCovered(expiry, actor);
        } catch {}
    }

    function cancel(uint256 orderSeed) external {
        if (orderIds.length == 0) return;
        uint64 id = orderIds[orderSeed % orderIds.length];
        address orderOwner = book.getOrder(id).owner;
        if (orderOwner == address(0)) return;
        uint64[] memory ids = new uint64[](1);
        ids[0] = id;
        vm.prank(orderOwner);
        book.cancel(ids);
    }

    function withdraw(uint256 actorSeed, uint256 seriesSeed, uint256 amount) external {
        address actor = actors[actorSeed % actors.length];
        uint64 expiry = expiries[seriesSeed % expiries.length];
        (, uint256 free) = book.requiredCollateral(expiry, actor);
        if (free == 0) return;
        amount = bound(amount, 1, free);
        vm.prank(actor);
        book.withdraw(expiry, amount, actor);
        withdrawn[expiry] += amount;
        _checkCovered(expiry, actor);
    }

    /// @dev Right after its own trade or withdrawal an account covers its position with any of its
    ///      orders filled. Later, without trading, only the position is sure to stay covered.
    function _checkCovered(uint64 expiry, address actor) internal {
        if (book.getAccount(expiry, actor).collateral < book.marginUsed(expiry, actor)) ++uncoveredAfterAction;
    }

    /// @dev Moves time on, and the source reports the new hours or not yet (trades then wait).
    function warp(uint256 secs, bool report) external {
        uint256 target = block.timestamp + bound(secs, 1, 2 hours);
        vm.warp(target > lastTradeTime ? lastTradeTime : target);
        if (report) source.reportNow();
    }

    /// @dev Funding for the hours reported next: -87.6% .. 175.2% a year, past both band ends.
    function setHourly(uint256 seed) external {
        source.setHourly(int256(seed % 3e14) - 1e14);
    }

    function setSettlement(uint256 mode, uint256 delay, uint256 hourlySeed) external {
        settleMode = uint8(mode % 3);
        settleDelay = bound(delay, 0, 2 days);
        postExpiryHourly = int256(hourlySeed % 3e14) - 1e14;
    }
}

/// @notice Two overlapping series on one funding book (one shared token balance) with a maker
///         rebate: fills, cancels, withdrawals, unreported hours and signed funding interleave across
///         both, and the run ends by settling each series late, on a stalled source or on a source
///         that reverts.
contract FundingRateOrderBookInvariantTest is FundingRateOrderBookBase {
    uint64 internal constant REBATE = 2e13;
    uint64 internal constant NOON = uint64(MIDNIGHT_OCT1 + 12 hours);

    FundingRateOrderBookHandler internal handler;
    uint64[] internal series;

    /// @dev The second series; the first expires at noon.
    function _lastExpiry() internal pure virtual returns (uint64) {
        return EXPIRY;
    }

    function setUp() public override {
        usdc = new TestUSDC();
        IRateOrderBookCore.Config memory cfg = _config();
        cfg.seriesSpacing = 12 hours;
        cfg.makerRebateRate = REBATE;
        (book, source) = _deploy(cfg, HOURLY);
        book.openSeries(NOON);
        book.openSeries(_lastExpiry());
        series.push(NOON);
        series.push(_lastExpiry());

        address[] memory actors = new address[](4);
        (actors[0], actors[1], actors[2], actors[3]) = (alice, bob, carol, dave);
        handler = new FundingRateOrderBookHandler(book, source, usdc, series, actors);

        bytes4[] memory selectors = new bytes4[](8);
        selectors[0] = FundingRateOrderBookHandler.deposit.selector;
        selectors[1] = FundingRateOrderBookHandler.place.selector;
        selectors[2] = FundingRateOrderBookHandler.take.selector;
        selectors[3] = FundingRateOrderBookHandler.cancel.selector;
        selectors[4] = FundingRateOrderBookHandler.withdraw.selector;
        selectors[5] = FundingRateOrderBookHandler.warp.selector;
        selectors[6] = FundingRateOrderBookHandler.setHourly.selector;
        selectors[7] = FundingRateOrderBookHandler.setSettlement.selector;
        targetSelector(FuzzSelector({ addr: address(handler), selectors: selectors }));
        targetContract(address(handler));

        for (uint256 s; s < series.length; ++s) {
            for (uint256 i; i < actors.length; ++i) {
                handler.deposit(i, s, 5_000e6);
            }
            handler.place(0, s, uint256(RECEIVE), 4195, 500_000e6, true);
            handler.place(1, s, uint256(PAY), 4185, 500_000e6, true);
        }
    }

    /// @dev Positive control: the handler's try/catch must not hide a path that never fills, and
    ///      the rebate must reach makers in both series.
    function test_handlerFillsWhenOrdersCrossAndPaysRebates() public {
        uint256 before = handler.fills();
        handler.take(2, 0, uint256(PAY), 4195, 100_000e6, 32);
        handler.take(3, 1, uint256(RECEIVE), 4185, 100_000e6, 32);
        assertEq(handler.fills(), before + 2, "both takes filled");
        assertGt(book.getAccount(NOON, carol).indexUnits, 0);
        assertLt(book.getAccount(series[1], dave).indexUnits, 0);
        assertGt(_collateral(NOON, alice), 5_000e6, "maker rebate credited");
        assertGt(_collateral(series[1], bob), 5_000e6, "maker rebate credited");
    }

    /// @dev Positive control: an unreported hour stops trading rather than filling at a stale index.
    function test_handlerTradesWaitForTheHourReport() public {
        handler.warp(1 hours, false);
        uint256 before = handler.fills();
        handler.take(2, 0, uint256(PAY), 4195, 100_000e6, 32);
        assertEq(handler.fills(), before, "no fill before the report");
        source.reportNow();
        handler.take(2, 0, uint256(PAY), 4195, 100_000e6, 32);
        assertEq(handler.fills(), before + 1);
    }

    function invariant_positionsAreZeroSum() public view {
        for (uint256 s; s < series.length; ++s) {
            int256 cash;
            int256 units;
            for (uint256 i; i < handler.actorCount(); ++i) {
                IRateOrderBookCore.Account memory a = book.getAccount(series[s], handler.actors(i));
                cash += a.fixedCash;
                units += a.indexUnits;
            }
            assertEq(cash, 0, "sum of fixed cash");
            assertEq(units, 0, "sum of index units");
        }
    }

    function invariant_everyPositionIsCovered() public view {
        for (uint256 s; s < series.length; ++s) {
            for (uint256 i; i < handler.actorCount(); ++i) {
                address actor = handler.actors(i);
                (uint256 required, ) = book.requiredCollateral(series[s], actor);
                uint256 used = book.marginUsed(series[s], actor);
                IRateOrderBookCore.Account memory a = book.getAccount(series[s], actor);
                assertGe(used, required, "resting orders never reduce what the position needs");
                // The position alone, whose requirement never rises without trading. What resting
                // orders add can (their losses are valued when placed), so with them the account is
                // only sure to be covered right after its own action.
                assertGe(a.collateral, required, "collateral covers the position");
            }
        }
        assertEq(handler.uncoveredAfterAction(), 0, "covered with orders filled after every trade and withdrawal");
    }

    function invariant_tokensAreConserved() public view {
        uint256 held;
        uint256 netDeposits;
        for (uint256 s; s < series.length; ++s) {
            for (uint256 i; i < handler.actorCount(); ++i) {
                held += _collateral(series[s], handler.actors(i));
            }
            netDeposits += handler.deposited(series[s]) - handler.withdrawn(series[s]);
        }
        uint256 fees = book.treasuryAccrued();
        assertEq(usdc.balanceOf(address(book)), held + fees, "balance = collateral + fees");
        assertEq(netDeposits, held + fees, "deposits net of withdrawals");
        assertEq(book.totalCollateral(), held + fees, "deposit-cap counter");
    }

    function invariant_lossSumsMatchRestingOrders() public view {
        uint256 n = handler.actorCount();
        // Per series and actor: low end, high end.
        uint256[] memory sums = new uint256[](series.length * n * 2);
        for (uint256 j; j < handler.orderCount(); ++j) {
            IRateOrderBookCore.Order memory o = book.getOrder(handler.orderIds(j));
            if (o.owner == address(0)) continue;
            for (uint256 s; s < series.length; ++s) {
                if (o.expiry != series[s]) continue;
                for (uint256 i; i < n; ++i) {
                    if (handler.actors(i) != o.owner) continue;
                    sums[(s * n + i) * 2] += o.lossLo;
                    sums[(s * n + i) * 2 + 1] += o.lossHi;
                }
            }
        }
        for (uint256 s; s < series.length; ++s) {
            for (uint256 i; i < n; ++i) {
                IRateOrderBookCore.Account memory a = book.getAccount(series[s], handler.actors(i));
                assertEq(a.restingLossLo, sums[(s * n + i) * 2], "low end = its resting orders' losses");
                assertEq(a.restingLossHi, sums[(s * n + i) * 2 + 1], "high end");
            }
        }
    }

    function invariant_bookLevelsAreConsistent() public view {
        for (uint256 e; e < series.length; ++e) {
            for (uint256 s; s < 2; ++s) {
                IRateOrderBookCore.Side side = IRateOrderBookCore.Side(s);
                for (uint16 tick = handler.LOW_TICK(); tick <= handler.HIGH_TICK(); ++tick) {
                    (uint64 head, uint64 tail, uint128 total, bool active) = book.getLevel(series[e], side, tick);
                    assertEq(active, head != 0, "bitmap bit set iff the level has orders");
                    uint256 sum;
                    uint64 last;
                    for (uint64 id = head; id != 0; ) {
                        IRateOrderBookCore.Order memory o = book.getOrder(id);
                        assertEq(o.expiry, series[e], "order in its own series' book");
                        assertEq(o.tick, tick);
                        assertEq(uint8(o.side), uint8(side));
                        assertEq(o.prev, last, "back link");
                        assertGe(o.remaining, book.minOrderNotional(), "no dust rests");
                        sum += o.remaining;
                        last = id;
                        id = o.next;
                    }
                    assertEq(last, tail, "tail");
                    assertEq(sum, total, "level total = sum of remaining");
                }
            }
        }
    }

    /// @dev Settles whatever the run left behind, the way the handler chose. Every account first
    ///      withdraws all it is allowed to after expiry; each must still claim without revert, and no
    ///      series may pay out more than was deposited into it net of withdrawals.
    function afterInvariant() public {
        uint64 noon = series[0];
        uint64 last = series[1];
        uint256[] memory out = new uint256[](2);
        uint8 mode = handler.settleMode();
        source.setHourly(handler.postExpiryHourly());

        if (mode == 0) {
            vm.warp(noon + handler.settleDelay());
            source.reportNow();
            out[0] = _withdrawAllFree(noon);
            book.finalize(noon);
            if (block.timestamp < last + handler.settleDelay()) vm.warp(last + handler.settleDelay());
            source.reportNow();
            out[1] = _withdrawAllFree(last);
            book.finalize(last);
        } else {
            if (mode == 2) source.setDown(true);
            vm.warp(last + book.ORACLE_FAILURE_GRACE());
            out[0] = _withdrawAllFree(noon);
            out[1] = _withdrawAllFree(last);
            book.finalize(noon);
            book.finalize(last);
        }

        uint256 totalOut;
        uint256 totalNet;
        for (uint256 s; s < series.length; ++s) {
            assertEq(book.getSeries(series[s]).fallbackSettled, mode != 0);
            for (uint256 i; i < handler.actorCount(); ++i) {
                out[s] += _claim(series[s], handler.actors(i));
            }
            uint256 net = handler.deposited(series[s]) - handler.withdrawn(series[s]);
            assertLe(out[s], net, "a series pays out no more than went into it");
            totalOut += out[s];
            totalNet += net;
        }
        assertEq(usdc.balanceOf(address(book)), totalNet - totalOut, "only fees and rounding stay behind");
        assertGe(usdc.balanceOf(address(book)), book.treasuryAccrued(), "fees still covered");
        assertEq(book.totalCollateral(), usdc.balanceOf(address(book)), "deposit-cap counter follows tokens");
    }

    function _withdrawAllFree(uint64 expiry) internal returns (uint256 out) {
        for (uint256 i; i < handler.actorCount(); ++i) {
            address actor = handler.actors(i);
            (, uint256 free) = book.requiredCollateral(expiry, actor);
            if (free == 0) continue;
            vm.prank(actor);
            book.withdraw(expiry, free, actor);
            out += free;
        }
    }
}
