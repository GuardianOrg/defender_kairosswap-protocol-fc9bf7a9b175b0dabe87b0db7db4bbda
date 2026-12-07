// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Test } from "forge-std/Test.sol";
import { RateOrderBook } from "../../contracts/rateorderbook/RateOrderBook.sol";
import { IRateOrderBookCore } from "../../contracts/rateorderbook/interfaces/IRateOrderBookCore.sol";
import { RateOrderBookBase, MockIndexSource, TestUSDC } from "./RateOrderBookBase.sol";

contract RateOrderBookHandler is Test {
    RateOrderBook internal immutable book;
    MockIndexSource internal immutable source;
    TestUSDC internal immutable usdc;
    uint256 internal immutable lastTradeTime;

    uint16 public constant LOW_TICK = 960;
    uint16 public constant HIGH_TICK = 1040;

    address[] public actors;
    uint64[] public expiries;
    uint64[] public orderIds;
    mapping(uint64 expiry => uint256) public deposited;
    mapping(uint64 expiry => uint256) public withdrawn;
    uint256 public fills;
    /// @dev Trades and withdrawals that left the acting account short of its position plus orders.
    uint256 public uncoveredAfterAction;

    /// @dev How the run settles, fuzzed like any other action: how late the first post-expiry
    ///      observation lands, the rate after expiry, and whether the source goes dark instead.
    uint256 public settleDelay = 1;
    uint256 public postExpiryRate = 5e16;
    bool public sourceDownAtExpiry;

    constructor(
        RateOrderBook book_,
        MockIndexSource source_,
        TestUSDC usdc_,
        uint64[] memory expiries_,
        address[] memory actors_
    ) {
        book = book_;
        source = source_;
        usdc = usdc_;
        expiries = expiries_;
        actors = actors_;
        // Both series stay open for trading for the whole run.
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

    function warp(uint256 secs) external {
        uint256 target = block.timestamp + bound(secs, 1, 2 hours);
        vm.warp(target > lastTradeTime ? lastTradeTime : target);
    }

    function setRate(uint256 rate) external {
        source.setRate(bound(rate, 0, 9e16));
    }

    function observe(uint256 seriesSeed) external {
        book.pokeSeries(expiries[seriesSeed % expiries.length]);
    }

    function setSettlement(uint256 delay, uint256 rate, bool down) external {
        settleDelay = bound(delay, 0, 2 days);
        postExpiryRate = bound(rate, 0, 9e16);
        sourceDownAtExpiry = down;
    }
}

/// @notice Two overlapping series on one book (one shared token balance) with a maker rebate:
///         fills, cancels, withdrawals and observations interleave across both, and the run ends
///         by settling each series late, after a rate change, or through the outage fallback.
contract RateOrderBookInvariantTest is RateOrderBookBase {
    uint64 internal constant REBATE = 2e13; // 0.2 bp per year of the 0.5 bp taker fee
    /// @dev Series opened at OPEN_TIME on a 12h spacing: one expiring at noon, one at `_lastExpiry()`.
    uint64 internal constant NOON = uint64(MIDNIGHT_OCT1 + 12 hours);

    RateOrderBookHandler internal handler;
    uint64[] internal series;

    function _lastExpiry() internal pure virtual returns (uint64) {
        return EXPIRY;
    }

    function setUp() public override {
        vm.warp(SETUP_TIME);
        source = new MockIndexSource(BASE_RATE);
        usdc = new TestUSDC();
        IRateOrderBookCore.Config memory cfg = _config();
        cfg.seriesSpacing = 12 hours;
        cfg.makerRebateRate = REBATE;
        book = new RateOrderBook(cfg, 0, 0);
        book.poke();
        vm.warp(OPEN_TIME);
        book.openSeries(NOON);
        book.openSeries(_lastExpiry());
        series.push(NOON);
        series.push(_lastExpiry());

        address[] memory actors = new address[](4);
        (actors[0], actors[1], actors[2], actors[3]) = (alice, bob, carol, dave);
        handler = new RateOrderBookHandler(book, source, usdc, series, actors);

        bytes4[] memory selectors = new bytes4[](9);
        selectors[0] = RateOrderBookHandler.deposit.selector;
        selectors[1] = RateOrderBookHandler.place.selector;
        selectors[2] = RateOrderBookHandler.take.selector;
        selectors[3] = RateOrderBookHandler.cancel.selector;
        selectors[4] = RateOrderBookHandler.withdraw.selector;
        selectors[5] = RateOrderBookHandler.warp.selector;
        selectors[6] = RateOrderBookHandler.setRate.selector;
        selectors[7] = RateOrderBookHandler.observe.selector;
        selectors[8] = RateOrderBookHandler.setSettlement.selector;
        targetSelector(FuzzSelector({ addr: address(handler), selectors: selectors }));
        targetContract(address(handler));

        // Seed both sides of both series so random takes usually find something to fill.
        for (uint256 s; s < series.length; ++s) {
            for (uint256 i; i < actors.length; ++i) {
                handler.deposit(i, s, 5_000e6);
            }
            handler.place(0, s, uint256(RECEIVE), 1005, 500_000e6, true);
            handler.place(1, s, uint256(PAY), 995, 500_000e6, true);
        }
    }

    /// @dev Positive control: the handler's try/catch must not hide a path that never fills, and
    ///      the rebate must actually reach makers in both series.
    function test_handlerFillsWhenOrdersCrossAndPaysRebates() public {
        uint256 before = handler.fills();
        handler.take(2, 0, uint256(PAY), 1005, 100_000e6, 32);
        handler.take(3, 1, uint256(RECEIVE), 995, 100_000e6, 32);
        assertEq(handler.fills(), before + 2, "both takes filled");
        assertGt(book.getAccount(NOON, carol).indexUnits, 0);
        assertLt(book.getAccount(series[1], dave).indexUnits, 0);
        assertGt(_collateral(NOON, alice), 5_000e6, "maker rebate credited");
        assertGt(_collateral(series[1], bob), 5_000e6, "maker rebate credited");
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

    /// @dev Settles whatever the run left behind, the way the handler chose: late, with a different
    ///      rate after expiry, or through the outage fallback. Every account first withdraws all it
    ///      is allowed to after expiry; each must still claim without revert, and no series may pay
    ///      out more than was deposited into it net of withdrawals.
    function afterInvariant() public {
        uint64 noon = series[0];
        uint64 last = series[1];
        uint256[] memory out = new uint256[](2);

        vm.warp(noon);
        source.setRate(handler.postExpiryRate());
        if (handler.sourceDownAtExpiry()) {
            source.setDown(true);
            vm.warp(last + book.ORACLE_FAILURE_GRACE());
            out[0] = _withdrawAllFree(noon);
            out[1] = _withdrawAllFree(last);
            book.finalize(noon);
            book.finalize(last);
        } else {
            vm.warp(noon + handler.settleDelay());
            out[0] = _withdrawAllFree(noon);
            book.finalize(noon);
            if (block.timestamp < last + handler.settleDelay()) vm.warp(last + handler.settleDelay());
            out[1] = _withdrawAllFree(last);
            book.finalize(last);
        }

        uint256 totalOut;
        uint256 totalNet;
        for (uint256 s; s < series.length; ++s) {
            assertEq(book.getSeries(series[s]).fallbackSettled, handler.sourceDownAtExpiry());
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
