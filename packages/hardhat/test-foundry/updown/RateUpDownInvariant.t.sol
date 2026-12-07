// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import "forge-std/Test.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import { RateUpDown, IProtocolAdmin } from "../../contracts/updown/RateUpDown.sol";
import { Admin } from "../../contracts/Admin.sol";
import { MockERC20 } from "../../contracts/mocks/MockERC20.sol";
import { MockIndexSource } from "./RateUpDown.t.sol";

/// @dev Drives one market through random bets, clock moves (inside and outside checkpoint windows, missed hours,
///      idle days, outages past READING_GRACE), keeper runs that miss some ticks, pokes, settlements, claims, courtesy
///      bets on both sides, fee withdrawals, settings changes and pauses. It rebuilds feesAccrued from the market's logs
///      alone, and keeps what it needs to check that the token balance covers everything owed.
contract RateUpDownHandler is Test {
    uint256 internal constant START = 1_767_225_600 + 18 hours; // 2026-01-01 18:00 UTC

    RateUpDown public immutable market;
    MockIndexSource public immutable src;
    address public immutable owner;
    address[4] internal users;

    /// @dev Every warp target derives from this ghost clock, never from block.timestamp (tasks/lessons.md: via_ir).
    uint256 public clock = START;
    /// @dev The APR the index accrues at; it drifts, so days differ and rounds get decided.
    uint256 public rate = 4e16;
    /// @dev Every round a bet started, in order.
    uint256[] public rounds;
    mapping(uint256 => bool) internal tracked;
    /// @dev Every (round, user) pair with a stake.
    uint256[] internal stakeRounds;
    address[] internal stakeUsers;
    mapping(uint256 => mapping(address => bool)) internal hasStake;

    /// @dev feesAccrued as the amounts in the logs add up (RoundSettled's fee in, FeesWithdrawn's amount out).
    uint256 public sumFeesAccrued;
    /// @dev FeesWithdrawn events whose amount disagrees with the fees logged before them.
    uint256 public mismatches;
    /// @dev Payouts that round down in decided rounds so far: the bound on dust.
    uint256 public winningStakes;

    constructor(RateUpDown market_, MockIndexSource src_, address owner_, address[4] memory users_) {
        market = market_;
        src = src_;
        owner = owner_;
        users = users_;
    }

    // ─── Actions ────────────────────────────────────────────────────────────

    function bet(uint256 who, bool up, uint256 amount) external {
        vm.warp(clock);
        _bet(who, up, amount);
    }

    /// @dev Moves the clock and accrues the index over the elapsed time. Kinds: 0 maybe still inside this hour's
    ///      window, 1 past it, 2 into the next hour's window, 3 a few hours (likely some missed), 4 nobody around for
    ///      days, 5 past READING_GRACE.
    function warp(uint256 kind, uint256 amount) external {
        uint256 dt;
        kind %= 6;
        if (kind == 0) dt = _bound(amount, 1, 20 minutes);
        else if (kind == 1) dt = _bound(amount, 20 minutes, 1 hours);
        else if (kind == 2) dt = 1 hours - (clock % 1 hours) + _bound(amount, 0, 20 minutes);
        else if (kind == 3) dt = _bound(amount, 1 hours, 6 hours);
        else if (kind == 4) dt = _bound(amount, 1 days, 4 days);
        else dt = _bound(amount, 5 days, 8 days);
        _advance(dt, amount);
    }

    /// @dev A keeper running for `count` hours: each hour it pokes inside the window, except when it misses a tick
    ///      (about one in eight), and now and then a user bets.
    /// @dev Courtesy liquidity: one user bets the same amount on both sides of the open round.
    function courtesy(uint256 who, uint256 amount) external {
        vm.warp(clock);
        _bet(who, true, amount);
        _bet(who, false, amount);
    }

    function keeperRun(uint256 count, uint256 seed) external {
        count = _bound(count, 1, 72);
        for (uint256 k = 0; k < count; k++) {
            uint256 x = uint256(keccak256(abi.encode(seed, k)));
            _advance(1 hours - (clock % 1 hours) + (x % 20) * 1 minutes, x >> 8);
            if ((x >> 16) % 8 != 0) {
                vm.recordLogs();
                market.poke();
                _readLogs();
            }
            if ((x >> 24) % 4 == 0) _bet(x >> 32, (x >> 40) % 2 == 0, x >> 48);
        }
    }

    function _advance(uint256 dt, uint256 noise) internal {
        // The APR drifts by up to 10bp either way per move, within 1% .. 20%.
        uint256 next = rate + (noise % 21) * 1e14;
        next = next < 1e16 + 1e15 ? 1e16 : next - 1e15;
        rate = next > 2e17 ? 2e17 : next;
        uint256 idx = src.index();
        idx += (idx * rate * dt) / (365 days * 1e18);
        src.set(idx, src.valid());
        clock += dt;
        vm.warp(clock);
    }

    function _bet(uint256 who, bool up, uint256 amount) internal {
        if (market.paused()) return;
        uint256 t = market.openRound();
        amount = _bound(amount, Math.max(market.minBet(), 1), 300e6);
        RateUpDown.Round memory r = market.getRound(t);
        uint256 cap = r.started ? r.maxPerSide : market.maxPerSide();
        uint256 side = r.started ? (up ? r.poolUp : r.poolDown) : 0;
        if (cap != 0 && side + amount > cap) return; // would revert SideFull
        address user = users[who % users.length];
        vm.recordLogs();
        vm.prank(user);
        market.bet(t, up, amount);
        _readLogs();
        if (!tracked[t]) {
            tracked[t] = true;
            rounds.push(t);
        }
        if (!hasStake[t][user]) {
            hasStake[t][user] = true;
            stakeRounds.push(t);
            stakeUsers.push(user);
        }
    }

    /// @dev The source answers invalid (an outage) or valid again.
    function setSourceValid(bool valid) external {
        src.set(src.index(), valid);
    }

    function poke() external {
        vm.warp(clock);
        vm.recordLogs();
        market.poke();
        _readLogs();
    }

    /// @dev settle and claim revert (TooEarly, AwaitingReading) only before they emit anything, so a caught revert
    ///      leaves no logs behind.
    function settle(uint256 i) external {
        if (rounds.length == 0) return;
        vm.warp(clock);
        vm.recordLogs();
        try market.settle(rounds[i % rounds.length]) {} catch {}
        _readLogs();
    }

    function claim(uint256 i) external {
        if (stakeRounds.length == 0) return;
        vm.warp(clock);
        uint256 k = i % stakeRounds.length;
        (uint256 t, address user) = (stakeRounds[k], stakeUsers[k]);
        if (market.stakeOf(t, user).claimed) return;
        vm.recordLogs();
        vm.prank(user);
        try market.claim(t) {} catch {}
        _readLogs();
    }

    /// @dev claimMany reverts if any listed round cannot settle, possibly after settling earlier ones, so it lists
    ///      only rounds that are settled or due (both settle in the same block).
    function claimMany(uint256 who) external {
        vm.warp(clock);
        address user = users[who % users.length];
        uint256 due = market.dueRound();
        uint256[] memory list = new uint256[](rounds.length);
        uint256 n;
        for (uint256 i = 0; i < rounds.length; i++) {
            uint256 t = rounds[i];
            if (rounds[i] == due || market.getRound(t).outcome != RateUpDown.Outcome.Pending) list[n++] = t;
        }
        assembly ("memory-safe") {
            mstore(list, n)
        }
        vm.recordLogs();
        vm.prank(user);
        market.claimMany(list);
        _readLogs();
    }

    function setSettings(uint256 cap, uint256 minBet) external {
        cap = cap % 4 == 0 ? 0 : _bound(cap, 1e6, 1_000e6);
        vm.prank(owner);
        market.setSettings(cap, _bound(minBet, 0, 2e6));
    }

    function setPaused(bool on) external {
        if (on == market.paused()) return;
        vm.prank(owner);
        if (on) market.pause();
        else market.unpause();
    }

    function withdrawFees() external {
        vm.warp(clock);
        vm.recordLogs();
        market.withdrawFees();
        _readLogs();
    }

    // ─── Ghost books ────────────────────────────────────────────────────────

    /// @dev What users are owed: stakes in pending rounds, and unclaimed payouts on settled ones, computed here from
    ///      the round's pools and fee (winners pro rata, rounded down; a tie or refund returns the stake).
    function owedToUsers() external view returns (uint256 owed) {
        for (uint256 k = 0; k < stakeRounds.length; k++) {
            RateUpDown.Round memory r = market.getRound(stakeRounds[k]);
            RateUpDown.Stake memory s = market.stakeOf(stakeRounds[k], stakeUsers[k]);
            if (r.outcome == RateUpDown.Outcome.Pending) {
                owed += uint256(s.up) + s.down;
            } else if (!s.claimed) {
                uint256 pot = uint256(r.poolUp) + r.poolDown - r.fee;
                if (r.outcome == RateUpDown.Outcome.Up) owed += Math.mulDiv(s.up, pot, r.poolUp);
                else if (r.outcome == RateUpDown.Outcome.Down) owed += Math.mulDiv(s.down, pot, r.poolDown);
                else owed += uint256(s.up) + s.down;
            }
        }
    }

    function _readLogs() internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter != address(market)) continue;
            bytes32 sig = logs[i].topics[0];
            if (sig == RateUpDown.RoundSettled.selector) {
                uint256 t = uint256(logs[i].topics[1]);
                (RateUpDown.Outcome outcome, , , , , uint256 fee) = abi.decode(
                    logs[i].data,
                    (RateUpDown.Outcome, uint256, uint256, uint256, uint256, uint256)
                );
                sumFeesAccrued += fee;
                if (outcome == RateUpDown.Outcome.Up || outcome == RateUpDown.Outcome.Down) {
                    for (uint256 u = 0; u < users.length; u++) {
                        RateUpDown.Stake memory s = market.stakeOf(t, users[u]);
                        if ((outcome == RateUpDown.Outcome.Up ? s.up : s.down) != 0) winningStakes++;
                    }
                }
            } else if (sig == RateUpDown.FeesWithdrawn.selector) {
                uint256 amount = abi.decode(logs[i].data, (uint256));
                _check(amount, sumFeesAccrued);
                sumFeesAccrued = 0;
            }
        }
    }

    function _check(uint256 reported, uint256 summed) internal {
        if (reported != summed) mismatches++;
    }
}

/// @dev Solvency and fee accounting invariants over random use of one market (handler above).
contract RateUpDownInvariantTest is Test {
    uint256 internal constant DAY0 = 1_767_225_600; // 2026-01-01 00:00:00 UTC

    RateUpDown internal market;
    MockIndexSource internal src;
    MockERC20 internal usdc;
    RateUpDownHandler internal handler;
    address internal owner = makeAddr("owner");
    address internal treasury = makeAddr("treasury");

    function setUp() public {
        vm.warp(DAY0);
        src = new MockIndexSource();
        usdc = new MockERC20("USD Coin", "USDC", 6);
        IProtocolAdmin admin = IProtocolAdmin(address(new Admin(treasury, 0, address(0), 0)));
        market = new RateUpDown(IERC20(address(usdc)), src, false, 300, admin, owner, 1_000e6, 1e6);
        address[4] memory users = [makeAddr("alice"), makeAddr("bob"), makeAddr("carol"), makeAddr("dave")];
        handler = new RateUpDownHandler(market, src, owner, users);
        for (uint256 i = 0; i < users.length; i++) {
            deal(address(usdc), users[i], 1_000_000e6);
            vm.prank(users[i]);
            usdc.approve(address(market), type(uint256).max);
        }
        vm.warp(DAY0 + 18 hours);

        bytes4[] memory selectors = new bytes4[](12);
        selectors[0] = RateUpDownHandler.bet.selector;
        selectors[1] = RateUpDownHandler.warp.selector;
        selectors[2] = RateUpDownHandler.setSourceValid.selector;
        selectors[3] = RateUpDownHandler.poke.selector;
        selectors[4] = RateUpDownHandler.settle.selector;
        selectors[5] = RateUpDownHandler.claim.selector;
        selectors[6] = RateUpDownHandler.claimMany.selector;
        selectors[7] = RateUpDownHandler.courtesy.selector;
        selectors[8] = RateUpDownHandler.setSettings.selector;
        selectors[9] = RateUpDownHandler.setPaused.selector;
        selectors[10] = RateUpDownHandler.withdrawFees.selector;
        selectors[11] = RateUpDownHandler.keeperRun.selector;
        targetSelector(FuzzSelector({ addr: address(handler), selectors: selectors }));
        targetContract(address(handler));
    }

    /// @dev The token balance is the fees, the users' pending stakes and unclaimed payouts, plus rounding dust:
    ///      winners' payouts round down, by less than one base unit each.
    function invariant_balanceCoversEverythingOwed() public view {
        uint256 owed = market.feesAccrued() + handler.owedToUsers();
        uint256 balance = usdc.balanceOf(address(market));
        assertGe(balance, owed, "under-collateralised");
        assertLe(balance - owed, handler.winningStakes(), "more dust than rounded-down payouts");
    }

    /// @dev The logs alone rebuild feesAccrued: RoundSettled's fee adds, FeesWithdrawn's amount empties it.
    function invariant_logsRebuildFeesAccrued() public view {
        assertEq(handler.sumFeesAccrued(), market.feesAccrued(), "feesAccrued from logged amounts");
        assertEq(handler.mismatches(), 0, "a withdrawal disagrees with the fees logged before it");
    }
}
