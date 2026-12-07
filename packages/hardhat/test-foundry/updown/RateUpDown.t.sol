// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import "forge-std/Test.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";
import { RateUpDown, IProtocolAdmin } from "../../contracts/updown/RateUpDown.sol";
import { Admin } from "../../contracts/Admin.sol";
import { ICumulativeRateOracle } from "../../contracts/interfaces/External.sol";
import { MockERC20 } from "../../contracts/mocks/MockERC20.sol";
import { CumulativeIndexBorrowAave, IAavePool } from "../../contracts/oracles/cumulativeIndex/CumulativeIndexBorrowAave.sol";
import { IAaveRateStrategy } from "../../contracts/updown/RateUpDown.sol";
import { ERC20 } from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @dev The round open for betting at `ts` (RateUpDown.openRound), computed here so a vm.prank before `bet` is not
///      spent on a call to the market.
function openRoundAt(uint256 ts) pure returns (uint256 t) {
    t = ts - (ts % 1 days) + 12 hours;
    if (t <= ts) t += 1 days;
}

/// @dev Settable cumulative index (RAY), standing in for CumulativeIndexBorrowAave.
contract MockIndexSource is ICumulativeRateOracle {
    uint256 public index = 1e27;
    bool public valid = true;

    function set(uint256 index_, bool valid_) external {
        index = index_;
        valid = valid_;
    }

    function getCumulativeIndex() external view returns (uint256, bool) {
        return (index, valid);
    }

    function decimals() external pure returns (uint8) {
        return 27;
    }

    function description() external pure returns (string memory) {
        return "mock index";
    }
}

/// @dev Index source that is also its own Aave pool and rate strategy, so a curve change can be scripted.
contract MockAaveCurveSource is MockIndexSource {
    address public constant ASSET = address(0xA55E7);
    IAaveRateStrategy.InterestRateDataRay internal _curve =
        IAaveRateStrategy.InterestRateDataRay(0.92e27, 0, 0.04e27, 0.1e27);
    bool public curveReverts;

    function aavePool() external view returns (address) {
        return address(this);
    }

    function asset() external pure returns (address) {
        return ASSET;
    }

    function setSlope2(uint256 slope2) external {
        _curve.variableRateSlope2 = slope2;
    }

    function setCurveReverts(bool reverts) external {
        curveReverts = reverts;
    }

    function getReserveData(address) external view returns (IAavePool.ReserveDataLegacy memory d) {
        d.interestRateStrategyAddress = address(this);
    }

    function getInterestRateData(address reserve) external view returns (IAaveRateStrategy.InterestRateDataRay memory) {
        require(reserve == ASSET, "wrong reserve");
        require(!curveReverts, "curve unavailable");
        return _curve;
    }
}

/// @dev An Aave pool that is also the reserve's variable debt token, for the real CumulativeIndexBorrowAave adapter.
contract MockAavePool {
    uint256 public index = 1e27;

    function set(uint256 index_) external {
        index = index_;
    }

    function getReserveData(address) external view returns (IAavePool.ReserveDataLegacy memory d) {
        d.variableDebtTokenAddress = address(this);
        d.variableBorrowIndex = uint128(index);
    }

    function scaledTotalSupply() external pure returns (uint256) {
        return 1;
    }

    function getReserveNormalizedVariableDebt(address) external view returns (uint256) {
        return index;
    }
}

/// @dev ERC20 that burns 1% of every transfer, standing in for USDT with its fee switch on.
contract SkimmingToken is ERC20 {
    constructor() ERC20("Fee Token", "FEE") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = value / 100;
            super._update(from, address(0), fee);
            value -= fee;
        }
        super._update(from, to, value);
    }
}

/// @dev Shared clock, rate-path and round helpers. All warp targets derive from constants (lessons.md: via_ir).
abstract contract RateUpDownBase is Test {
    uint256 internal constant DAY0 = 1_767_225_600; // 2026-01-01 00:00:00 UTC
    uint256 internal constant T = DAY0 + 1 days + 12 hours; // round under test: locks 2026-01-02 12:00 UTC
    uint256 internal constant BET_AT = DAY0 + 18 hours; // inside [T - 24h, T)
    uint256 internal constant SETTLE_AT = T + 2 days + 20 minutes + 1;
    uint256 internal constant YEAR = 365 days;
    uint256 internal constant PCT = 1e16; // 1% APR in WAD
    uint256 internal constant BP = 1e14; // 1bp APR in WAD

    RateUpDown internal market;
    MockIndexSource internal src;

    address internal owner = makeAddr("owner");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");
    address internal treasury = makeAddr("treasury");
    /// @dev A real Admin whose PROTOCOL_MULTISIG is `treasury`: fees land in treasury's balance.
    IProtocolAdmin internal admin;

    /// @dev Hours whose checkpoint the keeper "misses" in _writePath (the index still accrues through them).
    mapping(uint256 => bool) internal skipHour;

    /// @dev Write checkpoints for hours firstHour .. firstHour + rates.length (inclusive), 60s into each hour.
    ///      rates[k] is the APR between checkpoint k and k + 1.
    function _writePath(uint256 firstHour, uint256[] memory rates) internal {
        uint256 idx = src.index();
        for (uint256 k = 0; k <= rates.length; k++) {
            if (k > 0) idx += (idx * rates[k - 1] * 1 hours) / (YEAR * 1e18);
            src.set(idx, true);
            vm.warp(firstHour + k * 1 hours + 60);
            _beforeCheckpoint(firstHour + k * 1 hours);
            if (!skipHour[firstHour + k * 1 hours]) market.checkpoint();
        }
    }

    /// @dev Like _writePath, but resumes at checkpoint `from` (rates[from-1] accrues into it).
    function _writePathFrom(uint256 firstHour, uint256[] memory rates, uint256 from) internal {
        uint256 idx = src.index();
        for (uint256 k = from; k <= rates.length; k++) {
            idx += (idx * rates[k - 1] * 1 hours) / (YEAR * 1e18);
            src.set(idx, true);
            vm.warp(firstHour + k * 1 hours + 60);
            _beforeCheckpoint(firstHour + k * 1 hours);
            if (!skipHour[firstHour + k * 1 hours]) market.checkpoint();
        }
    }

    /// @dev Hook for suites that change external state (e.g. the Aave rate curve) at a given hour.
    function _beforeCheckpoint(uint256 hour) internal virtual {}

    /// @dev Flat Day 1 at r1, flat Day 2 at r2, all 49 checkpoints of round T.
    function _flatDays(uint256 r1, uint256 r2) internal {
        uint256[] memory rates = new uint256[](48);
        for (uint256 i = 0; i < 48; i++) rates[i] = i < 24 ? r1 : r2;
        _writePath(T, rates);
    }

    function _bet(address user, bool up, uint256 amount) internal {
        vm.prank(user);
        market.bet(openRoundAt(block.timestamp), up, amount);
    }

    function _claim(address user) internal returns (uint256) {
        vm.prank(user);
        return market.claim(T);
    }

    /// @dev Accrue the mock index `count` hours at `rate` with _writePath's formula, recording nothing.
    function _accrue(uint256 count, uint256 rate) internal {
        uint256 idx = src.index();
        for (uint256 k = 0; k < count; k++) idx += (idx * rate * 1 hours) / (YEAR * 1e18);
        src.set(idx, true);
    }

    /// @dev Accrue the mock index hour by hour from `fromHour` to `toHour` at `rate`, then record toHour's checkpoint
    ///      60s into it: the closing checkpoint after a path.
    function _extend(uint256 fromHour, uint256 toHour, uint256 rate) internal {
        _accrue((toHour - fromHour) / 1 hours, rate);
        vm.warp(toHour + 60);
        market.checkpoint();
    }

    function _checkpointed(uint256 hour) internal view returns (bool) {
        (uint40 ts, , , , ) = market.checkpoints(hour);
        return ts != 0;
    }

    function _flagged(uint256 hour) internal view returns (bool flagged) {
        (, , flagged, , ) = market.checkpoints(hour);
    }

    /// @dev The simple APR between the stored checkpoints of hours `ha` < `hb`, computed here from storage.
    function _cpRate(uint256 ha, uint256 hb) internal view returns (uint256) {
        (uint40 ta, uint160 ia, , , ) = market.checkpoints(ha);
        (uint40 tb, uint160 ib, , , ) = market.checkpoints(hb);
        return Math.mulDiv(uint256(ib - ia) * YEAR, 1e18, uint256(ia) * (tb - ta));
    }

    /// @dev Plain reference for hourlyRates(t): each hour scans the stored checkpoints back (to the last recorded at
    ///      or before it) and forward (to the first recorded after it, up to lastHour). t must be after deployment.
    function _referenceRates(
        uint256 t
    ) internal view returns (uint256[48] memory rates, uint256 known, uint256 f1, uint256 f2, bool curve) {
        bool inside;
        for (uint256 k = 0; k <= 48; k++) inside = inside || _checkpointed(t + k * 1 hours);
        if (!inside) return (rates, 0, 0, 0, false); // one stretch for the whole round: no information
        uint256 last = market.lastHour();
        curve = _flagged(t);
        for (uint256 j = 0; j < 48; j++) {
            uint256 h = t + j * 1 hours;
            uint256 p = h;
            while (!_checkpointed(p)) p -= 1 hours;
            uint256 c = h + 1 hours;
            while (c <= last && !_checkpointed(c)) c += 1 hours;
            if (c > last) break; // not closed yet: this hour and the rest are unknown
            rates[j] = _cpRate(p, c);
            known++;
            if (c - p > 1 hours) {
                if (j < 24) f1++;
                else f2++;
            }
            if (_flagged(c)) curve = true;
        }
    }

    /// @dev Median of rates[from .. from + 24) by a plain sort.
    function _medianOf(uint256[48] memory rates, uint256 from) internal pure returns (uint256) {
        uint256[] memory s = new uint256[](24);
        for (uint256 i = 0; i < 24; i++) s[i] = rates[from + i];
        for (uint256 i = 0; i < 24; i++) {
            for (uint256 j = 0; j + 1 < 24 - i; j++) {
                if (s[j] > s[j + 1]) (s[j], s[j + 1]) = (s[j + 1], s[j]);
            }
        }
        return (s[11] + s[12]) / 2;
    }

    /// @dev The protocol's Admin (owned by this test) with `multisig` as PROTOCOL_MULTISIG, no fee rate, no market fee.
    function _newAdmin(address multisig) internal returns (IProtocolAdmin) {
        return IProtocolAdmin(address(new Admin(multisig, 0, address(0), 0)));
    }
}

contract RateUpDownTest is RateUpDownBase {
    MockERC20 internal usdc;

    uint256 internal constant MAX = 5_000e6;
    uint256 internal constant MIN = 1e6;
    uint256 internal constant FEE_BPS = 300;
    /// @dev What the team puts on each side as courtesy liquidity.
    uint256 internal constant COURTESY = 50e6;

    /// @dev An ordinary account that bets both sides of a round (courtesy liquidity). Nothing about it is privileged.
    address internal team = makeAddr("team");

    function setUp() public {
        vm.warp(DAY0);
        src = new MockIndexSource();
        usdc = new MockERC20("USD Coin", "USDC", 6);
        admin = _newAdmin(treasury);
        market = new RateUpDown(IERC20(address(usdc)), src, false, FEE_BPS, admin, owner, MAX, MIN);

        address[5] memory users = [owner, alice, bob, carol, team];
        for (uint256 i = 0; i < users.length; i++) {
            deal(address(usdc), users[i], 100_000e6);
            vm.prank(users[i]);
            usdc.approve(address(market), type(uint256).max);
        }
        vm.warp(BET_AT);
    }

    /// @dev Courtesy liquidity: the team bets COURTESY on each side of the open round, as two ordinary bets.
    function _courtesy() internal {
        _bet(team, true, COURTESY);
        _bet(team, false, COURTESY);
    }

    // ─── Construction & clock ───────────────────────────────────────────────

    function test_constructorValidates() public {
        vm.expectRevert(RateUpDown.ZeroAddress.selector);
        new RateUpDown(IERC20(address(0)), src, false, FEE_BPS, admin, owner, 0, 0);
        vm.expectRevert(RateUpDown.ZeroAddress.selector);
        new RateUpDown(IERC20(address(usdc)), src, false, FEE_BPS, IProtocolAdmin(address(0)), owner, 0, 0);
        vm.expectRevert(RateUpDown.ZeroAddress.selector);
        new RateUpDown(IERC20(address(usdc)), ICumulativeRateOracle(address(0)), false, FEE_BPS, admin, owner, 0, 0);
        vm.expectRevert(RateUpDown.FeeTooHigh.selector);
        new RateUpDown(IERC20(address(usdc)), src, false, 1001, admin, owner, 0, 0);
        // The index floor keeps every hourly rate computation in range, so settlement can never revert.
        src.set(1e6 - 1, true);
        vm.expectRevert(RateUpDown.InvalidSource.selector);
        new RateUpDown(IERC20(address(usdc)), src, false, FEE_BPS, admin, owner, 0, 0);
        src.set(uint256(type(uint160).max) + 1, true); // checkpoints store the index as uint160
        vm.expectRevert(RateUpDown.InvalidSource.selector);
        new RateUpDown(IERC20(address(usdc)), src, false, FEE_BPS, admin, owner, 0, 0);
        src.set(type(uint160).max, true);
        new RateUpDown(IERC20(address(usdc)), src, false, FEE_BPS, admin, owner, 0, 0);
        src.set(1e6, true);
        new RateUpDown(IERC20(address(usdc)), src, false, FEE_BPS, admin, owner, 0, 0);
        src.set(1e27, false);
        vm.expectRevert(RateUpDown.InvalidSource.selector);
        new RateUpDown(IERC20(address(usdc)), src, false, FEE_BPS, admin, owner, 0, 0);
    }

    /// @dev The admin must be an Admin with its multisig set. One with none fails ZeroAddress; anything that is not
    ///      an Admin (the token, or the multisig pasted in place of the Admin) fails the deploy too.
    function test_constructorRequiresAnAdminWithAMultisig() public {
        IProtocolAdmin unset = _newAdmin(address(0));
        vm.expectRevert(RateUpDown.ZeroAddress.selector);
        new RateUpDown(IERC20(address(usdc)), src, false, FEE_BPS, unset, owner, 0, 0);
        vm.expectRevert();
        new RateUpDown(IERC20(address(usdc)), src, false, FEE_BPS, IProtocolAdmin(address(usdc)), owner, 0, 0);
        vm.expectRevert();
        new RateUpDown(IERC20(address(usdc)), src, false, FEE_BPS, IProtocolAdmin(treasury), owner, 0, 0);
        assertEq(address(market.ADMIN()), address(admin));
    }

    /// @dev The constructor records the deploy hour's checkpoint (genesis): it floors every later index and is the
    ///      predecessor of the first checkpoint recorded after it.
    function test_constructorRecordsGenesis() public {
        (uint40 ts, uint160 idx, bool flagged, uint24 prevGap, uint24 nextGap) = market.checkpoints(DAY0);
        assertEq(ts, DAY0);
        assertEq(idx, 1e27);
        assertFalse(flagged);
        assertEq(prevGap, 0, "genesis has no predecessor");
        assertEq(nextGap, 0, "nothing recorded after it yet");
        assertEq(market.lastHour(), DAY0);

        _bet(alice, true, 10e6); // BET_AT is 18:00:00: records hour DAY0 + 18h
        (, , , prevGap, ) = market.checkpoints(DAY0 + 18 hours);
        (, , , , nextGap) = market.checkpoints(DAY0);
        assertEq(prevGap, 18);
        assertEq(nextGap, 18);
        assertEq(market.lastHour(), DAY0 + 18 hours);

        vm.warp(DAY0 + 2 hours + 45 minutes); // outside a window: genesis still lands in its hour's slot
        vm.expectEmit(true, false, false, true);
        emit RateUpDown.Checkpointed(DAY0 + 2 hours, DAY0 + 2 hours + 45 minutes, 1e27, false);
        RateUpDown m = new RateUpDown(IERC20(address(usdc)), src, false, FEE_BPS, admin, owner, 0, 0);
        (ts, , , , ) = m.checkpoints(DAY0 + 2 hours);
        assertEq(ts, DAY0 + 2 hours + 45 minutes);
        assertEq(m.lastHour(), DAY0 + 2 hours);
        vm.warp(DAY0 + 2 hours + 50 minutes);
        assertFalse(m.checkpointDue());
    }

    function test_openRoundIsNextNoonUtc() public {
        vm.warp(DAY0 + 12 hours - 1);
        assertEq(market.openRound(), DAY0 + 12 hours);
        vm.warp(DAY0 + 12 hours); // betting on that round has just closed
        assertEq(market.openRound(), DAY0 + 1 days + 12 hours);
        vm.warp(BET_AT);
        assertEq(market.openRound(), T);
    }

    function test_betAtLockGoesToNextRound() public {
        vm.warp(T);
        _bet(alice, true, 10e6);
        assertEq(market.stakeOf(T, alice).up, 0);
        assertEq(market.stakeOf(T + 1 days, alice).up, 10e6);
    }

    /// @dev Review finding: bet() used to take no round, so a transaction mined after 12:00 UTC (a queued Safe
    ///      proposal, a stuck transaction) silently joined the next round at pools its sender never saw.
    function test_betMustNameTheOpenRound() public {
        vm.prank(alice);
        vm.expectRevert(RateUpDown.RoundNotOpen.selector);
        market.bet(T + 1 days, true, 10e6); // not open yet

        vm.warp(T); // betting on T has just closed
        vm.prank(alice);
        vm.expectRevert(RateUpDown.RoundNotOpen.selector);
        market.bet(T, true, 10e6);
        assertFalse(market.getRound(T).started);

        vm.prank(alice);
        market.bet(T + 1 days, true, 10e6);
        assertEq(market.stakeOf(T + 1 days, alice).up, 10e6);
    }

    // ─── Checkpoints ────────────────────────────────────────────────────────

    function test_checkpointWindow() public {
        vm.warp(T + 20 minutes + 1);
        vm.expectRevert(RateUpDown.OutsideCheckpointWindow.selector);
        market.checkpoint();

        vm.warp(T + 1 hours + 20 minutes);
        market.checkpoint();
        (uint40 ts, uint160 idx, , uint24 prevGap, uint24 nextGap) = market.checkpoints(T + 1 hours);
        assertEq(ts, T + 1 hours + 20 minutes);
        assertEq(idx, 1e27);
        assertEq(prevGap, (T + 1 hours - DAY0) / 1 hours, "back to genesis");
        assertEq(nextGap, 0);
        assertEq(market.lastHour(), T + 1 hours);

        vm.expectRevert(RateUpDown.AlreadyCheckpointed.selector);
        market.checkpoint();
    }

    function test_checkpointRejectsBadIndex() public {
        vm.warp(T);
        src.set(2e27, false);
        vm.expectRevert(RateUpDown.InvalidIndex.selector);
        market.checkpoint();

        src.set(2e27, true);
        market.checkpoint();

        vm.warp(T + 1 hours);
        src.set(2e27 - 1, true); // a decreasing index is never accepted
        vm.expectRevert(RateUpDown.InvalidIndex.selector);
        market.checkpoint();
    }

    /// @dev Day 1's rates are 1..24% out of order: its median is (12 + 13) / 2 = 12.5%.
    function test_medianOfShuffledRates() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        uint256[] memory rates = new uint256[](48);
        for (uint256 i = 0; i < 48; i++) rates[i] = i < 24 ? (((i * 7) % 24) + 1) * PCT : 4 * PCT;
        _writePath(T, rates);
        (uint256[48] memory got, uint256 known, uint256 f1, uint256 f2, ) = market.hourlyRates(T);
        assertEq(known, 48);
        assertEq(f1 + f2, 0);
        assertApproxEqAbs(got[1], 8 * PCT, 1e6);
        vm.warp(SETTLE_AT);
        market.settle(T);
        RateUpDown.Round memory r = market.getRound(T);
        assertApproxEqAbs(r.median1, (125 * PCT) / 10, 1e6);
        assertApproxEqAbs(r.median2, 4 * PCT, 1e6);
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Down));
    }

    /// @dev Skipping checkpoint T+5h: hours 4 and 5 both take the average rate from checkpoint T+4h to T+6h, which the
    ///      cumulative index gives exactly. Every other hour keeps its own rate.
    function test_missedHourSharesTheTwoHourAverage() public {
        uint256[] memory rates = new uint256[](24);
        for (uint256 i = 0; i < 24; i++) rates[i] = (((i * 7) % 24) + 1) * PCT;
        skipHour[T + 5 hours] = true;
        _writePath(T, rates);
        (uint256[48] memory got, uint256 known, uint256 f1, uint256 f2, ) = market.hourlyRates(T);
        assertEq(known, 24, "Day 1 closed at T+24h; Day 2 not yet");
        assertEq(f1, 2);
        assertEq(f2, 0);
        uint256 twoHour = _cpRate(T + 4 hours, T + 6 hours);
        assertEq(got[4], twoHour);
        assertEq(got[5], twoHour);
        assertApproxEqAbs(twoHour, (17 * PCT) / 2, 1e12); // rates[4] and rates[5] are 5% and 12%
        for (uint256 j = 0; j < 24; j++) {
            if (j == 4 || j == 5) continue;
            assertEq(got[j], _cpRate(T + j * 1 hours, T + (j + 1) * 1 hours));
        }
        for (uint256 j = 24; j < 48; j++) assertEq(got[j], 0);
    }

    /// @dev hourlyRates reports the hours whose stretch is closed so far, a prefix that grows as checkpoints arrive.
    function test_hourlyRatesKnownPrefix() public {
        uint256[] memory rates = new uint256[](11);
        for (uint256 i = 0; i < 11; i++) rates[i] = (11 - i) * PCT; // 11%, 10%, ..., 1%
        _writePath(T, rates); // checkpoints T .. T+11h
        (uint256[48] memory got, uint256 known, uint256 f1, , ) = market.hourlyRates(T);
        assertEq(known, 11);
        assertEq(f1, 0);
        assertApproxEqAbs(got[0], 11 * PCT, 1e6);
        for (uint256 j = 11; j < 48; j++) assertEq(got[j], 0);

        _extend(T + 11 hours, T + 15 hours, 3 * PCT); // nobody recorded T+12h .. T+14h
        (got, known, f1, , ) = market.hourlyRates(T);
        assertEq(known, 15);
        assertEq(f1, 4, "hours 11..14 share one stretch");
        assertEq(got[11], _cpRate(T + 11 hours, T + 15 hours));
        for (uint256 j = 12; j < 15; j++) assertEq(got[j], got[11]);
        assertApproxEqAbs(got[11], 3 * PCT, 1e12);
        for (uint256 j = 15; j < 48; j++) assertEq(got[j], 0);
    }

    function test_hourlyRatesRejectsANonRound() public {
        vm.expectRevert(RateUpDown.NotARound.selector);
        market.hourlyRates(T + 1 hours);
    }

    /// @dev A window that straddles deployment (the page reads openRound - 1d and - 2d right after deploy) returns
    ///      nothing instead of dividing by zero at genesis.
    function test_hourlyRatesBeforeDeployReturnsNothing() public {
        vm.warp(T - 2 hours);
        market = new RateUpDown(IERC20(address(usdc)), src, false, FEE_BPS, admin, owner, MAX, MIN);
        _accrue(1, 4 * PCT);
        vm.warp(T - 1 hours + 60);
        market.checkpoint();
        _accrue(1, 4 * PCT);
        vm.warp(T + 60);
        market.checkpoint();
        for (uint256 d = 1; d <= 2; d++) {
            (uint256[48] memory got, uint256 known, uint256 f1, uint256 f2, bool curve) = market.hourlyRates(
                T - d * 1 days
            );
            assertEq(known, 0);
            assertEq(f1 + f2, 0);
            assertFalse(curve);
            for (uint256 j = 0; j < 48; j++) assertEq(got[j], 0);
        }
        (, uint256 knownT, , , ) = market.hourlyRates(T);
        assertEq(knownT, 0, "round T has nothing after its first checkpoint yet");
    }

    /// @dev A market deployed at 10:45 (outside a window) whose first checkpoint after genesis comes only at T + 3h:
    ///      hours 0..2 take the rate from genesis to T + 3h, and the round settles.
    function test_firstRoundAfterDeployUsesGenesis() public {
        vm.warp(DAY0 + 10 hours + 45 minutes);
        market = new RateUpDown(IERC20(address(usdc)), src, false, FEE_BPS, admin, owner, MAX, MIN);
        address[3] memory users = [owner, alice, bob];
        for (uint256 i = 0; i < users.length; i++) {
            vm.prank(users[i]);
            usdc.approve(address(market), type(uint256).max);
        }
        vm.warp(BET_AT + 30 minutes); // outside a window: the bets record nothing
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        for (uint256 k = 0; k < 3; k++) skipHour[T + k * 1 hours] = true;
        _flatDays(4 * PCT, 5 * PCT);

        (uint256[48] memory got, uint256 known, uint256 f1, uint256 f2, ) = market.hourlyRates(T);
        assertEq(known, 48);
        assertEq(f1, 3);
        assertEq(f2, 0);
        uint256 fromGenesis = _cpRate(DAY0 + 10 hours, T + 3 hours);
        for (uint256 j = 0; j < 3; j++) assertEq(got[j], fromGenesis);
        (, , , uint24 prevGap, ) = market.checkpoints(T + 3 hours);
        assertEq(prevGap, (T + 3 hours - (DAY0 + 10 hours)) / 1 hours);
        vm.warp(SETTLE_AT);
        market.settle(T);
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Up));
    }

    // ─── Betting and limits ─────────────────────────────────────────────────

    /// @dev A round's first bet starts it with the bet alone in its pool: nothing else is placed for anyone.
    function test_firstBetStartsTheRound() public {
        _bet(alice, true, 10e6);
        RateUpDown.Round memory r = market.getRound(T);
        assertTrue(r.started);
        assertEq(r.poolUp, 10e6);
        assertEq(r.poolDown, 0);
        assertEq(r.maxPerSide, MAX);
        assertEq(usdc.balanceOf(address(market)), 10e6);
    }

    function test_roundStartedEvent() public {
        vm.expectEmit(true, false, false, true, address(market));
        emit RateUpDown.RoundStarted(T, MAX);
        _bet(alice, true, 10e6);
    }

    function test_minBet() public {
        vm.prank(alice);
        vm.expectRevert(RateUpDown.BetTooSmall.selector);
        market.bet(openRoundAt(block.timestamp), true, MIN - 1);
        vm.prank(alice);
        vm.expectRevert(RateUpDown.BetTooSmall.selector);
        market.bet(openRoundAt(block.timestamp), true, 0);
    }

    function test_limitIsPerSide() public {
        _bet(alice, true, 3_000e6);
        _bet(bob, true, 2_000e6); // exactly the limit
        vm.prank(carol);
        vm.expectRevert(RateUpDown.SideFull.selector);
        market.bet(openRoundAt(block.timestamp), true, 1e6);
        _bet(carol, false, 5_000e6); // the other side has its own limit
    }

    /// @dev Courtesy bets are ordinary stakes: they count toward maxPerSide on both sides, and a full side refuses
    ///      a courtesy bet like any other.
    function test_courtesyBetsCountTowardTheLimit() public {
        _courtesy();
        _bet(alice, true, MAX - COURTESY); // the courtesy 50 plus 4,950 fills Up
        vm.prank(bob);
        vm.expectRevert(RateUpDown.SideFull.selector);
        market.bet(openRoundAt(block.timestamp), true, 1e6);
        vm.prank(bob);
        vm.expectRevert(RateUpDown.SideFull.selector);
        market.bet(openRoundAt(block.timestamp), false, MAX - COURTESY + 1);
        _bet(bob, false, MAX - COURTESY); // Down fills the same way
        vm.prank(team);
        vm.expectRevert(RateUpDown.SideFull.selector);
        market.bet(openRoundAt(block.timestamp), true, 1e6);
        RateUpDown.Round memory r = market.getRound(T);
        assertEq(r.poolUp, MAX);
        assertEq(r.poolDown, MAX);
    }

    function test_settingsApplyFromNextRound() public {
        _bet(alice, true, 10e6);
        vm.prank(owner);
        market.setSettings(10e6, MIN);
        _bet(bob, true, 4_000e6); // round T keeps its 5,000 snapshot
        assertEq(market.getRound(T).maxPerSide, MAX);

        vm.warp(T + 1 hours); // round T + 1 day takes the new settings
        _bet(alice, true, 10e6);
        assertEq(market.getRound(T + 1 days).maxPerSide, 10e6);
    }

    function test_pauseBlocksBetsOnly() public {
        _bet(alice, true, 10e6);
        _bet(bob, false, 10e6);
        vm.prank(owner);
        market.pause();
        vm.prank(carol);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        market.bet(openRoundAt(block.timestamp), true, 10e6);

        _flatDays(4 * PCT, 5 * PCT);
        vm.warp(SETTLE_AT);
        assertGt(_claim(alice), 0);
    }

    function test_ownerOnly() public {
        vm.startPrank(alice);
        vm.expectRevert();
        market.setSettings(0, 0);
        vm.expectRevert();
        market.pause();
        vm.expectRevert();
        market.unpause();
        vm.stopPrank();
    }

    function test_settingsUpdatedEvent() public {
        vm.expectEmit(false, false, false, true, address(market));
        emit RateUpDown.SettingsUpdated(10e6, 2e6);
        vm.prank(owner);
        market.setSettings(10e6, 2e6);
        assertEq(market.maxPerSide(), 10e6);
        assertEq(market.minBet(), 2e6);
    }

    // ─── Settlement & payouts ───────────────────────────────────────────────

    function test_upRoundPaysWinnersProRata() public {
        _courtesy();
        _bet(alice, true, 100e6);
        _bet(bob, false, 300e6);
        _bet(carol, true, 50e6);
        _flatDays(4 * PCT, 5 * PCT);

        vm.warp(T + 2 days + 20 minutes); // the last checkpoint window is still open
        vm.expectRevert(RateUpDown.TooEarly.selector);
        market.settle(T);

        vm.warp(SETTLE_AT);
        market.settle(T);
        RateUpDown.Round memory r = market.getRound(T);
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Up));
        // pools: up 50 + 100 + 50 = 200, down 50 + 300 = 350; fee 3% of 350 = 10.5; net 539.5
        assertEq(r.fee, 10.5e6);
        assertEq(market.feesAccrued(), 10.5e6);

        uint256 a0 = usdc.balanceOf(alice);
        assertEq(_claim(alice), 269.75e6);
        assertEq(usdc.balanceOf(alice) - a0, 269.75e6);
        assertEq(_claim(carol), 134.875e6);
        assertEq(_claim(team), 134.875e6, "the courtesy Up stake wins like any other");
        assertEq(_claim(bob), 0);

        // Everything owed is covered and nothing is left over.
        assertEq(usdc.balanceOf(address(market)), market.feesAccrued());
        market.withdrawFees();
        assertEq(usdc.balanceOf(treasury), 10.5e6);
    }

    /// @dev Fees follow the Admin's multisig rotation: withdrawFees pays whichever multisig Admin names when it runs.
    function test_feesGoToTheCurrentMultisig() public {
        _settleWithFee();
        Admin protocolAdmin = Admin(address(admin));
        address safe = makeAddr("safe");
        protocolAdmin.queueProtocolMultisig(safe);
        vm.warp(SETTLE_AT + protocolAdmin.FEE_RATE_TIMELOCK());
        protocolAdmin.activateProtocolMultisig();

        vm.expectEmit(true, false, false, true, address(market));
        emit RateUpDown.FeesWithdrawn(safe, 10.5e6);
        market.withdrawFees();
        assertEq(usdc.balanceOf(safe), 10.5e6);
        assertEq(usdc.balanceOf(treasury), 0);
        assertEq(market.feesAccrued(), 0);
    }

    function test_withdrawFeesRevertsWhenTheAdminHasNoMultisig() public {
        _settleWithFee();
        vm.mockCall(address(admin), abi.encodeCall(IProtocolAdmin.PROTOCOL_MULTISIG, ()), abi.encode(address(0)));
        vm.expectRevert(RateUpDown.ZeroAddress.selector);
        market.withdrawFees();
    }

    /// @dev Only withdrawFees reads the admin. With PROTOCOL_MULTISIG() reverting, bets, settlement and claims go
    ///      through, and the fee waits in feesAccrued until the admin answers again.
    function test_brokenAdminBlocksOnlyFeeWithdrawal() public {
        vm.mockCallRevert(address(admin), abi.encodeCall(IProtocolAdmin.PROTOCOL_MULTISIG, ()), "admin down");
        _settleWithFee();
        assertGt(_claim(alice), 100e6);
        assertEq(_claim(bob), 0);
        vm.expectRevert(bytes("admin down"));
        market.withdrawFees();

        vm.clearMockedCalls();
        market.withdrawFees();
        assertEq(usdc.balanceOf(treasury), 10.5e6);
    }

    /// @dev Courtesy 50 / 50, alice 100 Up, bob 300 Down; the round settles Up by poke, accruing a fee of 3% of 350.
    function _settleWithFee() internal {
        _courtesy();
        _bet(alice, true, 100e6);
        _bet(bob, false, 300e6);
        _flatDays(4 * PCT, 5 * PCT);
        vm.warp(SETTLE_AT);
        (, uint256 settled) = market.poke();
        assertEq(settled, T);
        assertEq(market.feesAccrued(), 10.5e6);
    }

    function test_downRound() public {
        _courtesy();
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        _flatDays(5 * PCT, 4 * PCT);
        vm.warp(SETTLE_AT);
        assertEq(_claim(alice), 0);
        // down 150 wins up 150: fee 4.5, net 295.5, bob = 100 * 295.5 / 150 = 197
        assertEq(_claim(bob), 197e6);
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Down));
    }

    function test_tieRefundsEveryone() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 70e6);
        _flatDays(4 * PCT, 4 * PCT + BP / 2); // half a basis point: inside the tie band
        vm.warp(SETTLE_AT);
        assertEq(_claim(alice), 100e6);
        assertEq(_claim(bob), 70e6);
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Tie));
        assertEq(market.feesAccrued(), 0);
    }

    function test_twoBasisPointsIsAMove() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        _flatDays(4 * PCT, 4 * PCT + 2 * BP);
        vm.warp(SETTLE_AT);
        market.settle(T);
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Up));
    }

    function test_medianIgnoresShortSpike() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        uint256[] memory rates = new uint256[](48);
        for (uint256 i = 0; i < 48; i++) rates[i] = 4 * PCT;
        rates[35] = 14 * PCT; // a three-hour spike late on Day 2 lifts the daily mean ~125bp
        rates[36] = 14 * PCT;
        rates[37] = 14 * PCT;
        _writePath(T, rates);
        vm.warp(SETTLE_AT);
        market.settle(T);
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Tie));
    }

    /// @dev Half of Day 2 unrecorded (T+37h .. T+48h) and the round closed only at T+60h: Day 2's last 12 hours share
    ///      that stretch's average, and the round still resolves.
    function test_halfADayOfReadingsStillResolves() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        for (uint256 k = 37; k <= 48; k++) skipHour[T + k * 1 hours] = true;
        _flatDays(4 * PCT, 6 * PCT);
        vm.warp(SETTLE_AT);
        vm.expectRevert(RateUpDown.AwaitingReading.selector);
        market.settle(T);
        _extend(T + 48 hours, T + 60 hours, 6 * PCT);
        vm.recordLogs();
        market.settle(T);
        RateUpDown.Round memory r = market.getRound(T);
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Up));
        assertEq(r.filled1, 0);
        assertEq(r.filled2, 12);
        _assertRoundSettledLog(T);
        assertEq(r.median1, 39999999999999999); // final_review/test_vectors.py
        assertEq(r.median2, 60002363132393083, "6.00024%: half its hours on the 24-hour stretch's compounded average");
        assertGt(_claim(alice), 100e6);
    }

    /// @dev No checkpoint at all from T to T + 48h: one stretch covers all 48 hours, so the days cannot differ. The
    ///      round waits for its closing checkpoint, then ties (medians 0, every hour filled).
    function test_noReadingInsideTheRoundTies() public {
        _courtesy();
        _bet(alice, true, 100e6);
        vm.warp(SETTLE_AT);
        vm.prank(alice);
        vm.expectRevert(RateUpDown.AwaitingReading.selector);
        market.claim(T);
        assertEq(market.dueRound(), 0);
        _extend(T + 48 hours, T + 49 hours, 0);
        assertEq(market.dueRound(), T);
        assertEq(_claim(alice), 100e6);
        RateUpDown.Round memory r = market.getRound(T);
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Tie));
        assertEq(r.median1, 0);
        assertEq(r.median2, 0);
        assertEq(r.filled1, 24);
        assertEq(r.filled2, 24);
        assertEq(_claim(team), 2 * COURTESY);
    }

    function test_oneSidedRoundRefunds() public {
        _bet(alice, true, 100e6);
        _bet(carol, true, 20e6);
        _flatDays(4 * PCT, 5 * PCT);
        vm.warp(SETTLE_AT);
        assertEq(_claim(alice), 100e6);
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Refund));
    }

    function test_claimRules() public {
        vm.expectRevert(RateUpDown.NothingToSettle.selector);
        market.settle(T);

        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        _flatDays(4 * PCT, 5 * PCT);
        vm.warp(SETTLE_AT);
        _claim(bob); // loser: 0, still marked claimed
        vm.prank(bob);
        vm.expectRevert(RateUpDown.AlreadyClaimed.selector);
        market.claim(T);
        market.settle(T); // idempotent
    }

    function test_claimMany() public {
        _bet(alice, true, 100e6);
        vm.warp(T + 1 hours); // next round
        _bet(alice, false, 40e6);
        vm.warp(T + 3 days + 1 hours); // a window: the claim records both rounds' closing checkpoint; one-sided: refunds
        uint256[] memory rounds = new uint256[](2);
        (rounds[0], rounds[1]) = (T, T + 1 days);
        vm.prank(alice);
        assertEq(market.claimMany(rounds), 140e6);
    }

    function test_previewPayout() public {
        _courtesy();
        _bet(alice, true, 100e6);
        _bet(bob, false, 300e6);
        (uint256 ifUp, uint256 ifDown, uint256 ifRefund, uint256 claimable) = market.previewPayout(T, alice);
        // up 150 / down 350: fee 10.5, net 489.5 -> alice 100 * 489.5 / 150
        assertEq(ifUp, (uint256(100e6) * 489.5e6) / 150e6);
        assertEq(ifDown, 0);
        assertEq(ifRefund, 100e6);
        assertEq(claimable, 0);
    }

    // ─── Properties ─────────────────────────────────────────────────────────

    /// @dev Whatever users stake, an equal courtesy bet on both sides gets back at least one side's stake (max
    ///      loss = one side), and after every claim the contract holds exactly the fees, give or take dust.
    function testFuzz_courtesyBoundAndConservation(uint96 a, uint96 b, uint96 c, uint8 sides, uint8 move) public {
        uint256 amtA = bound(uint256(a), MIN, (MAX - COURTESY) / 3);
        uint256 amtB = bound(uint256(b), MIN, (MAX - COURTESY) / 3);
        uint256 amtC = bound(uint256(c), MIN, (MAX - COURTESY) / 3);
        _courtesy();
        _bet(alice, sides & 1 == 1, amtA);
        _bet(bob, sides & 2 == 2, amtB);
        _bet(carol, sides & 4 == 4, amtC);
        uint256[3] memory day2 = [3 * PCT, 4 * PCT, 5 * PCT]; // Down, Tie, Up
        _flatDays(4 * PCT, day2[move % 3]);
        vm.warp(SETTLE_AT);
        market.settle(T);
        assertGe(_claim(team), COURTESY, "courtesy lost more than one side");

        _claim(alice);
        _claim(bob);
        _claim(carol);
        uint256 owed = market.feesAccrued();
        uint256 bal = usdc.balanceOf(address(market));
        assertGe(bal, owed, "under-collateralised");
        assertLe(bal - owed, 4, "more than rounding dust left");
    }

    // ─── Review regressions ─────────────────────────────────────────────────

    /// @dev A missed hour never voids a round: the two hours around it take the two-hour average.
    function test_missedCheckpointStillResolvesAClearRound() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        skipHour[T + 30 hours] = true;
        _flatDays(4 * PCT, 5 * PCT);
        (, uint256 known, uint256 f1, uint256 f2, ) = market.hourlyRates(T);
        assertEq(known, 48);
        assertEq(f1, 0);
        assertEq(f2, 2);
        vm.warp(SETTLE_AT);
        assertGt(_claim(alice), 100e6);
        RateUpDown.Round memory r = market.getRound(T);
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Up));
        assertEq(r.filled1, 0);
        assertEq(r.filled2, 2);
    }

    /// @dev The round the old rule refunded as too close to call: Day 1's median is 4.035% and Day 2's 4.05%. With
    ///      checkpoint T+30h missed, hours 29 and 30 share their average (4.05%) and the round still resolves Up.
    function test_missedCheckpointResolvesACloseRound() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        skipHour[T + 30 hours] = true;
        _writePath(T, _alternatingPath());
        vm.warp(SETTLE_AT);
        assertGt(_claim(alice), 100e6);
        RateUpDown.Round memory r = market.getRound(T);
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Up));
        assertEq(r.median1, 40349999999999999); // final_review/test_vectors.py
        assertEq(r.median2, 40500093607305936);
        assertEq(r.filled2, 2);
    }

    /// @dev Day 1 alternates 4.00% / 4.07% (median 4.035%), Day 2 alternates 4.00% / 4.10% (median 4.05%): Up.
    function _alternatingPath() internal pure returns (uint256[] memory rates) {
        rates = new uint256[](48);
        for (uint256 i = 0; i < 48; i++) {
            rates[i] = i % 2 == 0 ? 4 * PCT : (i < 24 ? 4 * PCT + 7 * BP : 4 * PCT + 10 * BP);
        }
    }

    function test_alternatingPathResolvesUpWhenComplete() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        _writePath(T, _alternatingPath());
        vm.warp(SETTLE_AT);
        market.settle(T);
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Up));
    }

    /// @dev The reviewer's day-edge omission (skip T and T+48h). Hour 0's stretch starts at the last checkpoint
    ///      before T (the bets' DAY0 + 18h), Day 2's last ends at the closing checkpoint T+49h, and the round waits
    ///      for that one. It resolves as the complete path does.
    function test_edgeOmissionStillResolves() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        skipHour[T] = true;
        skipHour[T + 48 hours] = true;
        _writePath(T, _alternatingPath());
        vm.warp(SETTLE_AT);
        vm.expectRevert(RateUpDown.AwaitingReading.selector);
        market.settle(T);
        _extend(T + 48 hours, T + 49 hours, 4 * PCT + 10 * BP);
        market.settle(T);
        RateUpDown.Round memory r = market.getRound(T);
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Up));
        assertEq(r.filled1, 1);
        assertEq(r.filled2, 1);
        assertEq(r.median1, 40349999999999999);
        assertEq(r.median2, 40499999999999999);
    }

    /// @dev The reviewer's selective-merge omission (skip 2 of every 4 checkpoints) flipped Up to Down under the old
    ///      bridging rule. Merging hours dragged this 1.5bp round to the tie edge: it still resolves Up, by only
    ///      9.1e8 wei over TIE_BAND. A sole recorder can sway close rounds; that is the accepted trade-off for never
    ///      voiding a round over a missed tick (the keeper records every hour, and anyone can).
    function test_selectiveOmissionStillResolves() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        for (uint256 k = 1; k < 48; k += 4) {
            skipHour[T + k * 1 hours] = true;
            skipHour[T + (k + 1) * 1 hours] = true;
        }
        _writePath(T, _alternatingPath());
        vm.warp(SETTLE_AT);
        market.settle(T);
        RateUpDown.Round memory r = market.getRound(T);
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Up));
        assertEq(r.median1, 40233518112916049); // 4.02335%
        assertEq(r.median2, 40333519026160144); // 4.03335%
        assertEq(uint256(r.median2) - r.median1 - market.TIE_BAND(), 913244095);
    }

    /// @dev Skipping only checkpoint T+k, for every k: the round resolves Up every time, as the complete path does.
    function test_missedTickNeverRefunds() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        uint256 snap = vm.snapshotState();
        for (uint256 k = 0; k <= 48; k++) {
            skipHour[T + k * 1 hours] = true;
            _writePath(T, _alternatingPath());
            if (k == 48) _extend(T + 48 hours, T + 49 hours, 4 * PCT + 10 * BP);
            else vm.warp(SETTLE_AT);
            market.settle(T);
            RateUpDown.Round memory r = market.getRound(T);
            assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Up), "a single missed tick changed the result");
            assertEq(uint256(r.filled1) + r.filled2, k == 0 || k == 48 ? 1 : 2);
            vm.revertToState(snap); // also clears skipHour
        }
    }

    /// @dev Checkpoint T missed: hour 0's stretch starts at the last checkpoint before lock (T - 1h here).
    function test_missedLockCheckpointUsesTheOneBefore() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        vm.warp(T - 1 hours + 60);
        market.checkpoint();
        skipHour[T] = true;
        _writePath(T, _alternatingPath());
        (uint256[48] memory got, uint256 known, uint256 f1, uint256 f2, ) = market.hourlyRates(T);
        assertEq(known, 48);
        assertEq(f1, 1);
        assertEq(f2, 0);
        assertEq(got[0], _cpRate(T - 1 hours, T + 1 hours));
        assertApproxEqAbs(got[0], 2 * PCT, 1e12, "flat until T, then 4% for an hour: 2% over the two hours");
        for (uint256 j = 1; j < 48; j++) assertEq(got[j], _cpRate(T + j * 1 hours, T + (j + 1) * 1 hours));
        vm.warp(SETTLE_AT);
        market.settle(T);
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Up), "as with the complete path");
    }

    /// @dev Checkpoint T + 48h missed: the round waits (dueRound 0, settle and claim revert AwaitingReading, poke
    ///      settles nothing) until the next window, whose poke records the closing checkpoint and settles it.
    function test_missedClosingCheckpointWaits() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        skipHour[T + 48 hours] = true;
        _flatDays(4 * PCT, 5 * PCT);
        vm.warp(SETTLE_AT);
        assertEq(market.dueRound(), 0);
        vm.expectRevert(RateUpDown.AwaitingReading.selector);
        market.settle(T);
        vm.prank(alice);
        vm.expectRevert(RateUpDown.AwaitingReading.selector);
        market.claim(T);
        (bool checkpointed, uint256 settled) = market.poke();
        assertFalse(checkpointed);
        assertEq(settled, 0);

        _accrue(1, 5 * PCT);
        vm.warp(T + 49 hours + 60);
        (checkpointed, settled) = market.poke();
        assertTrue(checkpointed);
        assertEq(settled, T);
        RateUpDown.Round memory r = market.getRound(T);
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Up));
        assertEq(r.filled1, 0);
        assertEq(r.filled2, 1);
        (uint256[48] memory got, , , , ) = market.hourlyRates(T);
        assertEq(got[47], _cpRate(T + 47 hours, T + 49 hours));
    }

    /// @dev Whatever subset of checkpoints is recorded, a two-sided round with a closing checkpoint and no curve
    ///      change resolves Up, Down or Tie. This replaces "omission never picks the winner", which the gap fill
    ///      deliberately gives up: a missed tick costs precision, never the round.
    function testFuzz_missedHoursNeverRefund(uint256 seed, uint64 mask) public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        uint256[] memory path = new uint256[](48);
        for (uint256 i = 0; i < 48; i++) path[i] = PCT + (uint256(keccak256(abi.encode(seed, i))) % 800) * BP;
        for (uint256 k = 0; k <= 48; k++) {
            if ((mask >> k) & 1 == 1) skipHour[T + k * 1 hours] = true;
        }
        _writePath(T, path);
        _extend(T + 48 hours, T + 49 hours, 4 * PCT);
        market.settle(T);
        RateUpDown.Outcome o = market.getRound(T).outcome;
        assertTrue(o == RateUpDown.Outcome.Up || o == RateUpDown.Outcome.Down || o == RateUpDown.Outcome.Tie);
    }

    /// @dev With every checkpoint recorded the gap fill changes nothing: the medians are those of the 24 rates between
    ///      consecutive checkpoints (the old formula), the outcome follows the old rule, and no hour is filled.
    function testFuzz_completeDataMatchesTheOldMedian(uint256 seed) public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        uint256[] memory path = new uint256[](48);
        for (uint256 i = 0; i < 48; i++) {
            uint256 x = uint256(keccak256(abi.encode(seed, i)));
            // falling runs, repeats and noise
            path[i] = x % 4 == 0 ? ((48 - i) * PCT) / 4 : (x % 4 == 1 ? 4 * PCT : ((x >> 8) % 800) * BP);
        }
        _writePath(T, path);
        uint256[48] memory consecutive;
        for (uint256 j = 0; j < 48; j++) consecutive[j] = _cpRate(T + j * 1 hours, T + (j + 1) * 1 hours);
        uint256 m1 = _medianOf(consecutive, 0);
        uint256 m2 = _medianOf(consecutive, 24);
        (uint256[48] memory got, uint256 known, , , ) = market.hourlyRates(T);
        assertEq(known, 48);
        for (uint256 j = 0; j < 48; j++) assertEq(got[j], consecutive[j]);

        vm.warp(SETTLE_AT);
        market.settle(T);
        RateUpDown.Round memory r = market.getRound(T);
        assertEq(r.median1, m1);
        assertEq(r.median2, m2);
        assertEq(r.filled1, 0);
        assertEq(r.filled2, 0);
        RateUpDown.Outcome want = m2 >= m1 + BP
            ? RateUpDown.Outcome.Up
            : (m1 >= m2 + BP ? RateUpDown.Outcome.Down : RateUpDown.Outcome.Tie);
        assertEq(uint8(r.outcome), uint8(want));
    }

    /// @dev Review finding: checkpoints are floored at the index read at deployment (the genesis checkpoint), so a
    ///      glitch-low first reading cannot set up a later rate large enough to overflow settlement.
    function test_checkpointFlooredAtDeployIndex() public {
        src.set(1, true);
        vm.warp(T);
        vm.expectRevert(RateUpDown.InvalidIndex.selector);
        market.checkpoint();
    }

    function test_downSideTie() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        _flatDays(4 * PCT, 4 * PCT - BP / 2);
        vm.warp(SETTLE_AT);
        market.settle(T);
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Tie));
    }

    function test_minBetAppliesImmediately() public {
        _bet(alice, true, 10e6);
        vm.prank(owner);
        market.setSettings(MAX, 20e6);
        vm.prank(bob);
        vm.expectRevert(RateUpDown.BetTooSmall.selector);
        market.bet(openRoundAt(block.timestamp), false, 10e6);
    }

    function test_zeroBetRejectedEvenWithoutMinBet() public {
        vm.prank(owner);
        market.setSettings(MAX, 0);
        vm.prank(alice);
        vm.expectRevert(RateUpDown.BetTooSmall.selector);
        market.bet(openRoundAt(block.timestamp), true, 0);
        assertFalse(market.getRound(T).started);
    }

    // ─── Courtesy liquidity ─────────────────────────────────────────────────

    /// @dev One address on both sides (the team's courtesy bets) is paid for its winning side only. Up: pools up
    ///      200 / down 350, fee 10.5: the 50 Up returns 50 x 539.5 / 200 = 134.875 for the 100 staked.
    function test_courtesyPayoutOnUp() public {
        _courtesy();
        _bet(alice, true, 100e6);
        _bet(bob, false, 300e6);
        _bet(carol, true, 50e6);
        _flatDays(4 * PCT, 5 * PCT);
        vm.warp(SETTLE_AT);
        (uint256 ifUp, uint256 ifDown, uint256 ifRefund, ) = market.previewPayout(T, team);
        assertEq(ifUp, 134.875e6);
        assertEq(ifDown, 77_714_285, "had Down won: fee 6, 50 x 544 / 350");
        assertEq(ifRefund, 2 * COURTESY);
        vm.recordLogs();
        market.settle(T);
        _assertRoundSettledLog(T);
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Up));
        assertEq(_claim(team), 134.875e6);
    }

    /// @dev Down, with the crowd on the winning side: pools up 150 / down 350, fee 4.5. The 50 Down returns
    ///      50 x 495.5 / 350 = 70.785714 (rounded down), a loss of 29.21 on the 100 staked, under one side's stake.
    function test_courtesyPayoutOnDown() public {
        _courtesy();
        _bet(alice, true, 100e6);
        _bet(bob, false, 300e6);
        _flatDays(5 * PCT, 4 * PCT);
        vm.warp(SETTLE_AT);
        vm.recordLogs();
        market.settle(T);
        _assertRoundSettledLog(T);
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Down));
        assertEq(market.getRound(T).fee, 4.5e6);
        assertEq(_claim(team), 70_785_714);
        assertEq(_claim(bob), 424_714_285);
        assertEq(_claim(alice), 0);
        uint256 bal = usdc.balanceOf(address(market));
        assertGe(bal, market.feesAccrued());
        assertLe(bal - market.feesAccrued(), 2, "rounding dust");
    }

    function test_courtesyPayoutOnTie() public {
        _courtesy();
        _bet(alice, true, 100e6);
        _bet(bob, false, 70e6);
        _flatDays(4 * PCT, 4 * PCT);
        vm.warp(SETTLE_AT);
        vm.recordLogs();
        market.settle(T);
        _assertRoundSettledLog(T);
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Tie));
        assertEq(_claim(team), 2 * COURTESY);
    }

    /// @dev A refund (here a dead source past READING_GRACE) returns both courtesy stakes whole.
    function test_courtesyPayoutOnRefund() public {
        _courtesy();
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        vm.warp(T + 2 days);
        vm.mockCallRevert(address(src), abi.encodeWithSelector(MockIndexSource.getCumulativeIndex.selector), "down");
        vm.warp(T + 2 days + 5 days + 1);
        vm.recordLogs();
        market.settle(T);
        _assertRoundSettledLog(T);
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Refund));
        assertEq(_claim(team), 2 * COURTESY);
        assertEq(_claim(alice), 100e6);
    }

    /// @dev Courtesy bets alone make a round two-sided: alice's lone Up bet would refund, and with them it pays.
    ///      Pools up 150 / down 50, fee 1.5: alice gets 100 x 198.5 / 150, the team's 50 Up 50 x 198.5 / 150.
    function test_courtesyMakesALoneBetARound() public {
        _courtesy();
        _bet(alice, true, 100e6);
        _flatDays(4 * PCT, 5 * PCT);
        vm.warp(SETTLE_AT);
        assertEq(_claim(alice), 132_333_333);
        assertEq(_claim(team), 66_166_666);
        assertEq(market.feesAccrued(), 1.5e6);
    }

    /// @dev The RoundSettled log just recorded for round t carries what settlement stored.
    function _assertRoundSettledLog(uint256 t) internal view {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        RateUpDown.Round memory r = market.getRound(t);
        bool found;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].topics[0] != RateUpDown.RoundSettled.selector) continue;
            assertEq(uint256(logs[i].topics[1]), t);
            (
                RateUpDown.Outcome outcome,
                uint256 m1,
                uint256 m2,
                uint256 poolUp,
                uint256 poolDown,
                uint256 fee,
                bool curveChanged,
                uint256 filled1,
                uint256 filled2
            ) = abi.decode(
                    logs[i].data,
                    (RateUpDown.Outcome, uint256, uint256, uint256, uint256, uint256, bool, uint256, uint256)
                );
            assertEq(uint8(outcome), uint8(r.outcome));
            assertEq(m1, r.median1);
            assertEq(m2, r.median2);
            assertEq(poolUp, r.poolUp);
            assertEq(poolDown, r.poolDown);
            assertEq(fee, r.fee);
            assertEq(curveChanged, r.curveChanged);
            assertEq(filled1, r.filled1);
            assertEq(filled2, r.filled2);
            found = true;
        }
        assertTrue(found, "RoundSettled");
    }

    function test_claimWithoutStakeReverts() public {
        _bet(alice, true, 100e6);
        vm.warp(SETTLE_AT);
        vm.prank(carol);
        vm.expectRevert(RateUpDown.NoStake.selector);
        market.claim(T);
    }

    function test_claimManySkipsClaimedAndEmptyRounds() public {
        _bet(alice, true, 100e6);
        vm.warp(T + 3 days + 1 hours);
        vm.prank(alice);
        market.claim(T);
        uint256[] memory rounds = new uint256[](3);
        (rounds[0], rounds[1], rounds[2]) = (T, T + 1 days, T); // claimed, never started, duplicate
        vm.prank(alice);
        assertEq(market.claimMany(rounds), 0);
    }

    function test_settingsAndOwnershipGuards() public {
        vm.startPrank(owner);
        vm.expectRevert(RateUpDown.InvalidSettings.selector);
        market.setSettings(type(uint256).max, MIN);
        vm.expectRevert(RateUpDown.InvalidSettings.selector);
        market.setSettings(uint256(type(uint128).max) + 1, MIN);
        market.setSettings(type(uint128).max, MIN);
        vm.expectRevert(RateUpDown.RenounceDisabled.selector);
        market.renounceOwnership();
        vm.stopPrank();
    }

    /// @dev Review finding: one absurd but in-range index used to make settle revert on the median cast and lock
    ///      the round's funds. A glitch-high reading floors every later one: when the source drops back below it,
    ///      nothing more can be recorded, the round never gets its closing checkpoint, and it refunds once
    ///      READING_GRACE has passed (not before: the source might still recover).
    function test_glitchHighIndexRefundsAfterTheGrace() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        uint256[] memory rates = new uint256[](24);
        for (uint256 i = 0; i < 24; i++) rates[i] = 4 * PCT;
        _writePath(T, rates); // Day 1 complete
        uint256 preGlitch = src.index();
        src.set(1e45, true); // glitch at T+25h
        vm.warp(T + 25 hours + 60);
        market.checkpoint();
        src.set(preGlitch, true); // back to normal: below the floor, so every later reading is refused
        vm.warp(T + 26 hours + 60);
        assertFalse(market.checkpointDue());

        vm.warp(SETTLE_AT);
        vm.prank(alice);
        vm.expectRevert(RateUpDown.AwaitingReading.selector);
        market.claim(T);
        vm.warp(T + 2 days + 5 days); // a window, but nothing usable to record
        vm.prank(alice);
        vm.expectRevert(RateUpDown.AwaitingReading.selector);
        market.claim(T);
        assertEq(market.dueRound(), 0);

        vm.warp(T + 2 days + 5 days + 1);
        assertEq(market.dueRound(), T);
        assertEq(_claim(alice), 100e6);
        RateUpDown.Round memory r = market.getRound(T);
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Refund));
        assertFalse(r.curveChanged);
        assertEq(r.median1, 0);
        assertEq(r.median2, 0);
    }

    /// @dev Nobody records after T+47h but the source stays readable: past READING_GRACE a settle outside a window
    ///      still waits (nobody can pick a refund by settling then), and the next window's claim records the closing
    ///      checkpoint and resolves the round.
    function test_aliveSourceNeverRefundsAtTheDeadline() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        uint256[] memory rates = new uint256[](47);
        for (uint256 i = 0; i < 47; i++) rates[i] = i < 24 ? 4 * PCT : 5 * PCT;
        _writePath(T, rates); // checkpoints T .. T+47h
        _accrue(122, 5 * PCT); // T+47h .. T+169h
        vm.warp(T + 2 days + 5 days + 30 minutes);
        vm.expectRevert(RateUpDown.AwaitingReading.selector);
        market.settle(T);
        assertEq(market.dueRound(), 0);

        vm.warp(T + 2 days + 5 days + 1 hours + 60);
        assertGt(_claim(alice), 100e6);
        RateUpDown.Round memory r = market.getRound(T);
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Up));
        assertEq(r.filled2, 1, "hour 47 spans the five idle days");
    }

    /// @dev The source reverts from T+47h30m on: past READING_GRACE the round refunds (dueRound finds it, poke
    ///      settles it), but not a second earlier.
    function test_deadSourceRefundsAfterTheGrace() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        uint256[] memory rates = new uint256[](47);
        for (uint256 i = 0; i < 47; i++) rates[i] = i < 24 ? 4 * PCT : 5 * PCT;
        _writePath(T, rates);
        vm.warp(T + 47 hours + 30 minutes);
        vm.mockCallRevert(address(src), abi.encodeWithSelector(MockIndexSource.getCumulativeIndex.selector), "down");

        vm.warp(T + 2 days + 5 days);
        assertEq(market.dueRound(), 0);
        vm.expectRevert(RateUpDown.AwaitingReading.selector);
        market.settle(T);

        vm.warp(T + 2 days + 5 days + 1);
        assertEq(market.dueRound(), T);
        (bool checkpointed, uint256 settled) = market.poke();
        assertFalse(checkpointed);
        assertEq(settled, T);
        RateUpDown.Round memory r = market.getRound(T);
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Refund));
        assertFalse(r.curveChanged);
        assertEq(r.median1, 0);
        assertEq(r.median2, 0);
        assertEq(r.filled1 + r.filled2, 0, "the 47 known hours were all recorded");
        assertEq(_claim(alice), 100e6);
    }

    /// @dev Review finding: a dead source that burns all the gas it is given, instead of reverting, used to take 63/64
    ///      of what was left at every read. poke and a claim inside a window read it twice or more, so neither fit under the 16,777,216 per-transaction cap. Every read is capped at READ_GAS now.
    ///      Covered twice: the real Aave adapter burning itself, and the adapter in front of a pool that burns (its
    ///      try/catch then reads invalid). Rounds T and T + 1d lose their source after T + 47h, so neither gets its
    ///      closing checkpoint, and both are past READING_GRACE at T + 8d.
    function test_gasBurningSourceBlocksNothing() public {
        MockAavePool pool = new MockAavePool();
        CumulativeIndexBorrowAave aave = new CumulativeIndexBorrowAave(address(pool), address(0xA55E7), "aave");
        market = new RateUpDown(IERC20(address(usdc)), aave, false, FEE_BPS, admin, owner, MAX, MIN);
        address[3] memory users = [alice, bob, carol];
        for (uint256 i = 0; i < users.length; i++) {
            vm.prank(users[i]);
            usdc.approve(address(market), type(uint256).max);
        }
        _bet(alice, true, 100e6); // round T
        _bet(bob, false, 100e6);
        for (uint256 k = 0; k < 48; k++) {
            pool.set(pool.index() + 1e21);
            vm.warp(T + k * 1 hours + 60);
            market.checkpoint();
            if (k == 2) {
                _bet(alice, true, 100e6); // round T + 1d
                _bet(bob, false, 100e6);
            }
        }

        address[2] memory burners = [address(aave), address(pool)];
        for (uint256 b = 0; b < 2; b++) {
            uint256 snap = vm.snapshotState();
            vm.etch(burners[b], hex"fe"); // every call to it hits INVALID, which burns all the gas it is given
            _everyPathFitsIn5M(T + 8 days + 30 minutes); // outside a window
            _everyPathFitsIn5M(T + 8 days + 1 hours + 5 minutes); // inside one: each call also tries to record
            vm.revertToState(snap);
        }
    }

    /// @dev At `when`, from the same state each time: poke, a round's first bet, a claim and claimMany each go
    ///      through with 5M gas (worst case ~3.4M), and the dead rounds refund.
    function _everyPathFitsIn5M(uint256 when) internal {
        vm.warp(when);
        uint256 snap = vm.snapshotState();
        (, uint256 settled) = market.poke{ gas: 5_000_000 }();
        assertEq(settled, T + 1 days);
        assertEq(uint8(market.getRound(T + 1 days).outcome), uint8(RateUpDown.Outcome.Refund));
        vm.revertToState(snap);

        vm.prank(carol);
        market.bet{ gas: 5_000_000 }(openRoundAt(when), true, 10e6);
        assertTrue(market.getRound(openRoundAt(when)).started);
        vm.revertToState(snap);

        vm.prank(alice);
        assertEq(market.claim{ gas: 5_000_000 }(T), 100e6);
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Refund));
        vm.revertToState(snap);

        uint256[] memory rounds = new uint256[](2);
        (rounds[0], rounds[1]) = (T, T + 1 days);
        vm.prank(alice);
        assertEq(market.claimMany{ gas: 5_000_000 }(rounds), 200e6);
        vm.revertToState(snap);
    }

    /// @dev The read cap leaves starvation as it was. With the source alive and no closing checkpoint, settle(T) past
    ///      READING_GRACE fails at every gas amount: starving the source read leaves too little to finish settling, so
    ///      nobody can force a refund by sending just enough gas to fail the read.
    function test_starvingTheSourceReadCannotForceARefund() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        uint256[] memory rates = new uint256[](47);
        for (uint256 i = 0; i < 47; i++) rates[i] = 4 * PCT;
        _writePath(T, rates); // checkpoints T .. T+47h
        vm.warp(T + 2 days + 5 days + 30 minutes); // past READING_GRACE, outside a window
        for (uint256 g = 20_000; g < 400_000; g += 97) {
            (bool ok, ) = address(market).call{ gas: g }(abi.encodeCall(RateUpDown.settle, (T)));
            assertFalse(ok);
        }
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Pending));
    }

    /// @dev dueRound skips a newer round still waiting for its closing checkpoint and returns an older closed one.
    function test_dueRoundSkipsAWaitingRoundForAnOlderClosedOne() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        uint256[] memory rates = new uint256[](71);
        for (uint256 i = 0; i < 71; i++) rates[i] = 4 * PCT;
        _writePath(T, new uint256[](0)); // checkpoint T
        vm.warp(T + 30 minutes);
        _bet(alice, true, 10e6); // round T + 1d
        _bet(bob, false, 10e6);
        _writePathFrom(T, rates, 1); // T+1h .. T+71h; round T + 1d's closing checkpoint T+72h is missed
        vm.warp(T + 3 days + 20 minutes + 1);
        assertEq(market.dueRound(), T);
        vm.expectRevert(RateUpDown.AwaitingReading.selector);
        market.settle(T + 1 days);
        (, uint256 settled) = market.poke();
        assertEq(settled, T);
        assertEq(market.dueRound(), 0);
    }

    /// @dev Settlement reads a bounded set of slots however long the market sat idle before a round and after it.
    ///      Round t2 comes after 200 idle days, misses t2 and t2 + 48h, and gets its closing checkpoint only 300 idle
    ///      days later; settling or claiming it costs about what a round with every checkpoint does. Both are measured
    ///      from the same state, so storage pricing (cold or warm slots, first writes) is the same for both.
    function test_settleGasIsIndependentOfLatenessAndIdleness() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        _flatDays(4 * PCT, 5 * PCT); // round T: every checkpoint

        uint256 t2 = T + 200 days;
        vm.warp(t2 - 6 hours + 30 minutes); // betting on t2 is open; :30 records nothing
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        assertFalse(_checkpointed(t2 - 6 hours));
        skipHour[t2] = true;
        skipHour[t2 + 48 hours] = true;
        uint256[] memory rates = new uint256[](48);
        for (uint256 i = 0; i < 48; i++) rates[i] = i < 24 ? 4 * PCT : 5 * PCT;
        _writePath(t2, rates);
        _extend(t2 + 48 hours, t2 + 48 hours + 300 days, 5 * PCT);
        vm.warp(t2 + 48 hours + 300 days + 30 minutes); // outside the window: settle and claim record nothing

        uint256[2] memory settleGas;
        uint256[2] memory claimGas;
        uint256[2] memory rounds = [T, t2];
        for (uint256 i = 0; i < 2; i++) {
            uint256 snap = vm.snapshotState();
            uint256 g = gasleft();
            market.settle(rounds[i]);
            settleGas[i] = g - gasleft();
            assertEq(uint8(market.getRound(rounds[i]).outcome), uint8(RateUpDown.Outcome.Up));
            vm.revertToState(snap);
            vm.prank(alice);
            g = gasleft();
            market.claim(rounds[i]);
            claimGas[i] = g - gasleft();
            vm.revertToState(snap);
        }
        assertLt(settleGas[1], 400_000);
        assertLt(claimGas[1], 400_000);
        assertApproxEqAbs(settleGas[1], settleGas[0], 10_000);
        assertApproxEqAbs(claimGas[1], claimGas[0], 10_000);
    }

    /// @dev Recording reads and writes the same slots whatever the gap since the last checkpoint.
    function test_recordGasIsIndependentOfTheGap() public {
        vm.warp(T + 60);
        market.checkpoint();
        vm.warp(T + 1 hours + 60);
        uint256 g = gasleft();
        market.checkpoint();
        uint256 afterAnHour = g - gasleft();
        vm.warp(T + 1 hours + 5 * 365 days + 60);
        g = gasleft();
        market.checkpoint();
        uint256 afterFiveYears = g - gasleft();
        assertApproxEqAbs(afterFiveYears, afterAnHour, 200);
        (, , , uint24 prevGap, ) = market.checkpoints(T + 1 hours + 5 * 365 days);
        assertEq(prevGap, 5 * 365 * 24);
    }

    /// @dev Checkpoints hold the index as uint160: anything above is refused rather than truncated.
    function test_indexAboveUint160IsRefused() public {
        vm.warp(T + 60);
        src.set(uint256(type(uint160).max) + 1, true);
        assertFalse(market.checkpointDue());
        vm.expectRevert(RateUpDown.InvalidIndex.selector);
        market.checkpoint();
        (bool checkpointed, ) = market.poke();
        assertFalse(checkpointed);
        src.set(type(uint160).max, true);
        assertTrue(market.checkpointDue());
        market.checkpoint();
        (, uint160 idx, , , ) = market.checkpoints(T);
        assertEq(idx, type(uint160).max);
    }

    /// @dev The index jumps to the largest storable value during Day 2, unrecorded until T + 48h: all of Day 2 shares
    ///      one absurd rate. Settlement still goes through (the stored median saturates at uint128 max).
    function test_hugeIndexJumpNeverRevertsSettlement() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        for (uint256 k = 25; k < 48; k++) skipHour[T + k * 1 hours] = true;
        uint256[] memory rates = new uint256[](24);
        for (uint256 i = 0; i < 24; i++) rates[i] = 4 * PCT;
        _writePath(T, rates); // T .. T+24h
        src.set(type(uint160).max, true); // around T+36h, and it stays there
        vm.warp(T + 48 hours + 60);
        market.checkpoint();
        vm.warp(T + 49 hours + 60);
        market.checkpoint();
        vm.warp(SETTLE_AT + 1 hours); // after T+49h's window
        assertEq(_claim(bob), 0);
        RateUpDown.Round memory r = market.getRound(T);
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Up));
        assertEq(r.median2, type(uint128).max);
        assertEq(r.filled2, 24);
        assertGt(_claim(alice), 100e6);
    }

    // ─── Keeping itself up to date ──────────────────────────────────────────

    function test_pokeRecordsCheckpointsAndSettles() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);

        vm.warp(T + 60);
        assertTrue(market.checkpointDue());
        (bool checkpointed, uint256 settled) = market.poke();
        assertTrue(checkpointed);
        assertEq(settled, 0);
        (uint40 ts, , , , ) = market.checkpoints(T);
        assertEq(ts, T + 60);
        assertFalse(market.checkpointDue());
        (checkpointed, settled) = market.poke(); // nothing due: a no-op, not a revert
        assertFalse(checkpointed);
        assertEq(settled, 0);

        // Hours T+1h .. T+48h through the normal path, then poke settles the round.
        uint256[] memory rates = new uint256[](48);
        for (uint256 i = 0; i < 48; i++) rates[i] = i < 24 ? 4 * PCT : 5 * PCT;
        _writePathFrom(T, rates, 1);
        vm.warp(SETTLE_AT);
        assertEq(market.dueRound(), T);
        (, settled) = market.poke();
        assertEq(settled, T);
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Up));
        assertEq(market.dueRound(), 0);
    }

    function test_pokeSkipsAnInvalidIndex() public {
        vm.warp(T + 60);
        src.set(1e27, false);
        assertFalse(market.checkpointDue());
        (bool checkpointed, ) = market.poke();
        assertFalse(checkpointed);
        assertFalse(_checkpointed(T));
    }

    function test_pokeCatchesUpOnAMissedSettlement() public {
        _bet(alice, true, 100e6); // round T
        vm.warp(T + 1 hours);
        _bet(alice, false, 40e6); // round T + 1d
        // Both past their settlement time, nothing settled yet. Inside a window: the first poke records the closing
        // checkpoint both rounds wait for.
        vm.warp(T + 3 days + 1 hours + 60);
        (bool checkpointed, uint256 settled) = market.poke(); // latest due round first
        assertTrue(checkpointed);
        assertEq(settled, T + 1 days);
        assertEq(uint8(market.getRound(T + 1 days).outcome), uint8(RateUpDown.Outcome.Refund)); // one-sided
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Pending));
        (, settled) = market.poke(); // then the one before it
        assertEq(settled, T);
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Refund));
        (, settled) = market.poke();
        assertEq(settled, 0);
    }

    /// @dev Every bet, claim, settlement and fee withdrawal records the hour's checkpoint when it is due,
    ///      so the market keeps its readings while people use it, keeper or not.
    function test_everyInteractionRecordsTheHoursCheckpoint() public {
        vm.warp(T - 6 hours + 5 minutes);
        _bet(alice, true, 100e6);
        assertTrue(_checkpointed(T - 6 hours), "bet");
        vm.warp(T - 5 hours + 21 minutes); // past the window: nothing to record
        _bet(bob, false, 100e6);
        assertFalse(_checkpointed(T - 5 hours), "outside the window");

        _flatDays(4 * PCT, 5 * PCT);
        uint256 h = T + 2 days + 1 hours; // round T can settle from here on
        vm.warp(h + 1 minutes);
        _claim(alice);
        assertTrue(_checkpointed(h), "claim");

        vm.warp(h + 1 hours + 1 minutes);
        uint256[] memory rounds = new uint256[](1);
        rounds[0] = T;
        vm.prank(bob);
        market.claimMany(rounds);
        assertTrue(_checkpointed(h + 1 hours), "claimMany");

        vm.warp(h + 2 hours + 1 minutes);
        market.settle(T);
        assertTrue(_checkpointed(h + 2 hours), "settle");

        vm.warp(h + 3 hours + 1 minutes);
        market.withdrawFees();
        assertTrue(_checkpointed(h + 3 hours), "withdrawFees");
    }

    /// @dev A source that reverts or answers malformed data just leaves the hour unrecorded: it never blocks a bet
    ///      or a claim.
    function test_brokenSourceNeverBlocksBetsOrClaims() public {
        bytes memory call = abi.encodeWithSelector(MockIndexSource.getCumulativeIndex.selector);
        vm.warp(T - 6 hours + 60);
        vm.mockCallRevert(address(src), call, "source down");
        _bet(alice, true, 10e6);
        assertFalse(_checkpointed(T - 6 hours));
        assertFalse(market.checkpointDue());

        vm.mockCall(address(src), call, hex"01"); // too short to decode
        _bet(alice, true, 10e6);
        assertFalse(_checkpointed(T - 6 hours));

        vm.mockCall(address(src), call, abi.encode(uint256(2e27), uint256(2))); // not a bool
        _bet(alice, true, 10e6);
        assertFalse(_checkpointed(T - 6 hours));
        vm.expectRevert(RateUpDown.InvalidIndex.selector);
        market.checkpoint();

        vm.clearMockedCalls();
        _bet(bob, false, 10e6);
        assertTrue(_checkpointed(T - 6 hours), "recorded once the source is back");

        // A checkpoint window after settlement time, with the source down: nothing records the closing checkpoint,
        // so the claim waits, until the source has been unusable for READING_GRACE past the round's end.
        vm.warp(SETTLE_AT + 40 minutes);
        vm.mockCallRevert(address(src), call, "source down");
        vm.prank(alice);
        vm.expectRevert(RateUpDown.AwaitingReading.selector);
        market.claim(T);
        vm.warp(T + 2 days + 5 days + 1);
        assertEq(_claim(alice), 30e6);
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Refund));
    }

    /// @dev Review finding: dueRound used to look back only two rounds, so after a few idle days older unclaimed
    ///      rounds were never reached. It now looks back a week.
    function test_waitingRoundsAreFoundUpToAWeekBack() public {
        _bet(alice, true, 10e6); // round T
        vm.warp(T + 1 hours + 30 minutes);
        _bet(alice, true, 10e6); // round T + 1d
        vm.warp(T + 1 days + 1 hours + 30 minutes);
        _bet(alice, true, 10e6); // round T + 2d

        // Nothing touched the market for five days, so no round has its closing checkpoint yet: none is due. Round
        // T is past READING_GRACE, but the source reads fine, so it waits too.
        vm.warp(T + 7 days + 1 hours + 5 minutes);
        assertEq(market.dueRound(), 0);
        // poke records this hour's checkpoint, which closes all three, then settles the newest; later pokes reach
        // the older two.
        (bool checkpointed, uint256 settled) = market.poke();
        assertTrue(checkpointed);
        assertEq(settled, T + 2 days);
        (, settled) = market.poke();
        assertEq(settled, T + 1 days);
        (, settled) = market.poke();
        assertEq(settled, T);
        assertEq(market.dueRound(), 0);
    }

    /// @dev The lookback is exactly SETTLE_LOOKBACK rounds: the 7th settleable round back is found, the 8th is not.
    function test_lookbackIsExactlySevenRounds() public {
        _bet(alice, true, 10e6); // round T
        _extend(T + 2 days, T + 2 days + 1 hours, 0); // round T's closing checkpoint
        vm.warp(T + 8 days + 21 minutes); // latest settleable round T + 6d: T is the 7th
        assertEq(market.dueRound(), T);
        vm.warp(T + 9 days + 21 minutes); // latest settleable round T + 7d: T is the 8th
        assertEq(market.dueRound(), 0);
    }

    /// @dev Settlement opens one second after the last checkpoint window: at T + 2d + 20m exactly, dueRound and poke
    ///      leave round T alone (settle would revert TooEarly).
    function test_settlementOpensAfterTheLastWindow() public {
        _bet(alice, true, 10e6);
        vm.warp(T + 2 days + 20 minutes);
        assertEq(market.dueRound(), 0);
        (, uint256 settled) = market.poke();
        assertEq(settled, 0);
        vm.expectRevert(RateUpDown.TooEarly.selector);
        market.settle(T);
        vm.warp(T + 2 days + 20 minutes + 1);
        assertEq(market.dueRound(), T);
    }

    function test_roundsBeyondTheLookbackNeedAnExplicitSettle() public {
        _bet(alice, true, 10e6); // round T
        vm.warp(T + 9 days + 1 hours + 5 minutes); // T is now 8 rounds behind the latest settleable one
        assertEq(market.dueRound(), 0);
        (bool checkpointed, uint256 settled) = market.poke(); // records T's closing checkpoint, but cannot reach it
        assertTrue(checkpointed);
        assertEq(settled, 0);
        market.settle(T);
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Refund)); // one-sided
    }

    /// @dev Every recorded checkpoint links to its neighbours (prevGap back, nextGap forward), however the records
    ///      are spaced: hourly, with missed hours, or after idle stretches of weeks.
    function testFuzz_linksAreConsistent(uint256 seed) public {
        uint256[] memory recorded = new uint256[](41);
        recorded[0] = DAY0; // genesis
        uint256 n = 1;
        uint256 hour = DAY0;
        for (uint256 i = 0; i < 40; i++) {
            uint256 x = uint256(keccak256(abi.encode(seed, i)));
            hour += (x % 8 == 0 ? 1 + ((x >> 8) % 2000) : 1 + ((x >> 8) % 3)) * 1 hours;
            if ((x >> 40) % 5 == 0) continue; // nobody records this hour
            _accrue(1, 4 * PCT);
            vm.warp(hour + ((x >> 32) % 21) * 1 minutes); // anywhere in the window
            if ((x >> 48) % 2 == 0) market.checkpoint();
            else market.poke();
            recorded[n++] = hour;
        }
        assertEq(market.lastHour(), recorded[n - 1]);
        for (uint256 i = 0; i < n; i++) {
            (uint40 ts, , , uint24 prevGap, uint24 nextGap) = market.checkpoints(recorded[i]);
            assertGt(ts, 0);
            assertEq(uint256(prevGap) * 1 hours, i == 0 ? 0 : recorded[i] - recorded[i - 1], "prevGap");
            assertEq(uint256(nextGap) * 1 hours, i == n - 1 ? 0 : recorded[i + 1] - recorded[i], "nextGap");
        }
    }

    /// @dev Whenever dueRound() names a round, settling it in the same block succeeds, and poke() never reverts, over a
    ///      random 12 days of bets, hourly and missed checkpoints, idle stretches and source outages (some longer
    ///      than READING_GRACE).
    /// forge-config: default.fuzz.runs = 64
    function testFuzz_dueRoundIsAlwaysSettleable(uint256 seed) public {
        bytes memory readCall = abi.encodeWithSelector(MockIndexSource.getCumulativeIndex.selector);
        bool down;
        uint256 hour = BET_AT;
        for (uint256 step = 0; hour < BET_AT + 12 days; step++) {
            uint256 x = uint256(keccak256(abi.encode(seed, step)));
            uint256 kind = x % 32;
            if (kind == 0) {
                // the source goes down for longer than READING_GRACE
                down = true;
                vm.mockCallRevert(address(src), readCall, "down");
                hour += (5 days + 2 hours) + ((x >> 8) % 48) * 1 hours;
            } else if (kind < 4) {
                hour += (1 + ((x >> 8) % 72)) * 1 hours; // nobody around for up to three days
            } else {
                hour += (1 + ((x >> 8) % 2)) * 1 hours;
            }
            if ((x >> 16) % 8 == 0) {
                down = !down;
                if (down) vm.mockCallRevert(address(src), readCall, "down");
                else vm.clearMockedCalls();
            }
            _accrue(1, 4 * PCT + ((x >> 24) % 100) * BP);
            vm.warp(hour + ((x >> 32) % 60) * 1 minutes); // in or out of the hour's window
            if ((x >> 40) % 3 == 0) {
                _bet(alice, true, 10e6);
                _bet(bob, false, 10e6);
            }
            uint256 due = market.dueRound();
            if (due != 0) {
                uint256 snap = vm.snapshotState();
                market.settle(due);
                assertTrue(market.getRound(due).outcome != RateUpDown.Outcome.Pending);
                vm.revertToState(snap);
            }
            if ((x >> 48) % 2 == 0) market.poke();
        }
    }

    /// @dev A bet never pays for someone else's settlement.
    function test_betsLeaveSettlementToPokeAndClaims() public {
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
        _flatDays(4 * PCT, 5 * PCT);
        vm.warp(SETTLE_AT);
        _bet(carol, true, 10e6);
        assertEq(uint8(market.getRound(T).outcome), uint8(RateUpDown.Outcome.Pending));
        assertEq(market.dueRound(), T);
    }

    // ─── Token guard ────────────────────────────────────────────────────────

    function test_shortDepositIsRejected() public {
        SkimmingToken fot = new SkimmingToken();
        RateUpDown m = new RateUpDown(IERC20(address(fot)), src, false, FEE_BPS, admin, owner, 0, MIN);
        fot.mint(alice, 1_000e6);
        vm.startPrank(alice);
        fot.approve(address(m), type(uint256).max);
        vm.expectRevert(RateUpDown.UnsupportedToken.selector);
        m.bet(openRoundAt(block.timestamp), true, 100e6);
        vm.stopPrank();
    }
}

contract RateUpDownCurveTest is RateUpDownBase {
    MockERC20 internal usdc;
    MockAaveCurveSource internal aave;
    uint256 internal changeCurveAt; // hour at which the next checkpoint sees a new curve (0 = never)
    uint256 internal breakCurveAt; // hour at which the curve read starts failing (0 = never)
    uint256 internal fixCurveAt; // hour at which it works again (0 = never)
    uint256 internal changeMaskFrom; // with curveChanges: bit k changes the curve before hour changeMaskFrom + k hours
    uint64 internal curveChanges;
    uint256 internal slope2 = 0.1e27;

    function setUp() public {
        vm.warp(DAY0);
        aave = new MockAaveCurveSource();
        src = aave;
        usdc = new MockERC20("USD Coin", "USDC", 6);
        admin = _newAdmin(treasury);
        market = new RateUpDown(IERC20(address(usdc)), src, true, 300, admin, owner, 5_000e6, 1e6);
        address[3] memory users = [owner, alice, bob];
        for (uint256 i = 0; i < users.length; i++) {
            deal(address(usdc), users[i], 100_000e6);
            vm.prank(users[i]);
            usdc.approve(address(market), type(uint256).max);
        }
        vm.warp(BET_AT);
        _bet(alice, true, 100e6);
        _bet(bob, false, 100e6);
    }

    function _beforeCheckpoint(uint256 hour) internal override {
        if (hour == changeCurveAt) aave.setSlope2(0.15e27);
        if (
            curveChanges != 0 &&
            hour >= changeMaskFrom &&
            (curveChanges >> ((hour - changeMaskFrom) / 1 hours)) & 1 == 1
        ) {
            aave.setSlope2(++slope2); // a curve unlike every earlier one
        }
        if (hour == breakCurveAt) aave.setCurveReverts(true);
        if (hour == fixCurveAt) aave.setCurveReverts(false);
    }

    function _settledOutcome() internal returns (RateUpDown.Round memory r) {
        _flatDays(4 * PCT, 5 * PCT);
        vm.warp(SETTLE_AT);
        market.settle(T);
        r = market.getRound(T);
    }

    function test_constructorRequiresAReadableCurve() public {
        aave.setCurveReverts(true);
        vm.expectRevert(RateUpDown.CurveUnreadable.selector);
        new RateUpDown(IERC20(address(usdc)), src, true, 300, admin, owner, 0, 0);
    }

    function test_unchangedCurveResolves() public {
        bytes32 h0 = market.curveHash();
        RateUpDown.Round memory r = _settledOutcome();
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Up));
        assertFalse(r.curveChanged);
        assertEq(market.curveHash(), h0);
    }

    function test_curveChangeDuringDay2Refunds() public {
        changeCurveAt = T + 30 hours;
        RateUpDown.Round memory r = _settledOutcome();
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Refund));
        assertTrue(r.curveChanged);
        assertTrue(_flagged(T + 30 hours));
        vm.prank(alice);
        assertEq(market.claim(T), 100e6);
    }

    /// @dev A change in Day 2's last hour is flagged at checkpoint T + 48h, the round's last: it refunds.
    function test_curveChangeFlaggedAtTheLastCheckpointRefunds() public {
        changeCurveAt = T + 48 hours;
        RateUpDown.Round memory r = _settledOutcome();
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Refund));
        assertTrue(r.curveChanged);
    }

    function test_curveChangeDuringDay1Refunds() public {
        changeCurveAt = T + 1 hours;
        assertEq(uint8(_settledOutcome().outcome), uint8(RateUpDown.Outcome.Refund));
    }

    /// @dev Review finding: checkpoint T can be recorded up to 20 minutes after lock, so a change it flags may have
    ///      happened after betting closed (here at T + 60s). It refunds.
    function test_curveChangeAfterLockBeforeCheckpointTRefunds() public {
        changeCurveAt = T;
        RateUpDown.Round memory r = _settledOutcome();
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Refund));
        assertTrue(r.curveChanged);
    }

    /// @dev A change flagged at checkpoint T - 1h happened while the round was still open to bets: public before
    ///      lock, so it does not refund.
    function test_curveChangeBeforeTheLastPreLockCheckpointDoesNotRefund() public {
        vm.warp(T - 1 hours + 60);
        aave.setSlope2(0.15e27);
        market.checkpoint();
        assertTrue(_flagged(T - 1 hours));
        RateUpDown.Round memory r = _settledOutcome();
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Up));
        assertFalse(r.curveChanged);
    }

    /// @dev Review finding: try/catch does not catch decode failures. Malformed curve replies (short data, a
    ///      strategy with no code) now flag the checkpoint instead of reverting it, and a bet still goes through.
    function test_malformedCurveRepliesFlagInsteadOfReverting() public {
        bytes memory curveCall = abi.encodeWithSelector(IAaveRateStrategy.getInterestRateData.selector, aave.ASSET());
        vm.warp(T + 60);
        vm.mockCall(address(aave), curveCall, hex"0102");
        _bet(alice, true, 10e6); // records checkpoint T
        assertTrue(_flagged(T), "short reply");

        IAavePool.ReserveDataLegacy memory d;
        d.interestRateStrategyAddress = makeAddr("no code");
        vm.mockCall(
            address(aave),
            abi.encodeWithSelector(IAavePool.getReserveData.selector, aave.ASSET()),
            abi.encode(d)
        );
        vm.warp(T + 1 hours + 60);
        market.checkpoint();
        assertTrue(_flagged(T + 1 hours), "strategy without code");
    }

    /// @dev Aave V3.4+ exposes the strategy as RESERVE_INTEREST_RATE_STRATEGY(); it is preferred over the
    ///      deprecated getReserveData field. Pointing it at a strategy with a different curve flags one change.
    function test_readsTheV34StrategyGetterFirst() public {
        MockAaveCurveSource other = new MockAaveCurveSource();
        other.setSlope2(0.2e27);
        vm.mockCall(address(aave), abi.encodeWithSignature("RESERVE_INTEREST_RATE_STRATEGY()"), abi.encode(other));
        vm.warp(T + 60);
        market.checkpoint();
        assertTrue(_flagged(T), "new strategy, new curve");
        vm.warp(T + 1 hours + 60);
        market.checkpoint();
        assertFalse(_flagged(T + 1 hours), "same curve as last time");
    }

    function test_unreadableCurveFailsClosed() public {
        breakCurveAt = T + 10 hours;
        fixCurveAt = T + 11 hours; // readable again with the same curve: only T+10h is flagged
        RateUpDown.Round memory r = _settledOutcome();
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Refund));
        assertTrue(_flagged(T + 10 hours));
        assertFalse(_flagged(T + 11 hours));
    }

    /// @dev T + 48h missed: Day 2's last stretch ends at the closing checkpoint T + 49h, whose flag covers it.
    function test_curveChangeInTheClosingStretchRefunds() public {
        skipHour[T + 48 hours] = true;
        _flatDays(4 * PCT, 5 * PCT);
        aave.setSlope2(0.15e27);
        _extend(T + 48 hours, T + 49 hours, 5 * PCT);
        assertTrue(_flagged(T + 49 hours));
        market.settle(T);
        RateUpDown.Round memory r = market.getRound(T);
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Refund));
        assertTrue(r.curveChanged);
    }

    /// @dev With T + 48h recorded, a change flagged at the next checkpoint is after the round: it resolves.
    function test_curveChangeAfterTheClosingCheckpointDoesNotRefund() public {
        _flatDays(4 * PCT, 5 * PCT);
        aave.setSlope2(0.15e27);
        _extend(T + 48 hours, T + 49 hours, 5 * PCT);
        assertTrue(_flagged(T + 49 hours));
        market.settle(T);
        RateUpDown.Round memory r = market.getRound(T);
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Up));
        assertFalse(r.curveChanged);
    }

    /// @dev T missed: the first checkpoint after it (T + 1h) counts, although its flag also covers time before lock.
    function test_curveChangeBeforeAMissedLockCheckpointRefunds() public {
        skipHour[T] = true;
        changeCurveAt = T + 1 hours;
        RateUpDown.Round memory r = _settledOutcome();
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Refund));
        assertTrue(r.curveChanged);
    }

    /// @dev T missed: hour 0's stretch starts at checkpoint T - 1h, but that checkpoint's flag covers only time
    ///      before it, while the round was open to bets. It does not count.
    function test_flagOnTheCheckpointBeforeAMissedLockDoesNotCount() public {
        vm.warp(T - 1 hours + 60);
        aave.setSlope2(0.15e27);
        market.checkpoint();
        assertTrue(_flagged(T - 1 hours));
        skipHour[T] = true;
        RateUpDown.Round memory r = _settledOutcome();
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Up));
        assertFalse(r.curveChanged);
        assertEq(r.filled1, 1);
    }

    /// @dev No checkpoint from T to T + 48h: a tie on no information, whatever the closing checkpoint flags.
    function test_noReadingInsideTheRoundTiesEvenWithAClosingFlag() public {
        aave.setSlope2(0.15e27);
        vm.warp(SETTLE_AT);
        vm.expectRevert(RateUpDown.AwaitingReading.selector);
        market.settle(T);
        _extend(T + 48 hours, T + 49 hours, 4 * PCT);
        assertTrue(_flagged(T + 49 hours));
        market.settle(T);
        RateUpDown.Round memory r = market.getRound(T);
        assertEq(uint8(r.outcome), uint8(RateUpDown.Outcome.Tie));
        assertFalse(r.curveChanged);
        assertEq(r.filled1, 24);
        assertEq(r.filled2, 24);
    }

    /// @dev hourlyRates against a plain reference (each hour scans the stored checkpoints back and forward for its
    ///      nearest recorded neighbours): rates, known, filled counts and the curve flag, for random rates, random
    ///      missed hours over [T - 6h, T + 54h], random curve changes, and a closing checkpoint at T + 55h or none
    ///      (the round may still be waiting). When closed, settle's medians, outcome and filled counts match too;
    ///      when not, it waits.
    function testFuzz_fillMatchesAReference(uint256 seed, uint64 skipMask, uint64 changeMask) public {
        changeMaskFrom = T - 6 hours;
        curveChanges = changeMask;
        uint256[] memory path = new uint256[](60);
        for (uint256 i = 0; i < 60; i++) {
            uint256 x = uint256(keccak256(abi.encode(seed, i)));
            path[i] = x % 4 == 0 ? ((60 - i) * PCT) / 6 : (x % 4 == 1 ? 4 * PCT : ((x >> 8) % 800) * BP);
        }
        for (uint256 k = 0; k <= 60; k++) {
            if ((skipMask >> k) & 1 == 1) skipHour[T - 6 hours + k * 1 hours] = true;
        }
        _writePath(T - 6 hours, path); // T - 6h .. T + 54h
        bool forceClose = (skipMask >> 63) & 1 == 1;
        if (forceClose) _extend(T + 54 hours, T + 55 hours, 4 * PCT);

        (uint256[48] memory want, uint256 wantKnown, uint256 wantF1, uint256 wantF2, bool wantCurve) = _referenceRates(
            T
        );
        (uint256[48] memory got, uint256 known, uint256 f1, uint256 f2, bool curve) = market.hourlyRates(T);
        assertEq(known, wantKnown, "known");
        assertEq(f1, wantF1, "filled1");
        assertEq(f2, wantF2, "filled2");
        assertEq(curve, wantCurve, "curve flag");
        for (uint256 j = 0; j < 48; j++) assertEq(got[j], want[j]);

        vm.warp(forceClose ? T + 55 hours + 30 minutes : T + 54 hours + 30 minutes); // outside a window
        if (market.lastHour() < T + 48 hours) {
            assertEq(market.dueRound(), 0);
            vm.expectRevert(RateUpDown.AwaitingReading.selector);
            market.settle(T);
            return;
        }
        market.settle(T);
        RateUpDown.Round memory r = market.getRound(T);
        RateUpDown.Outcome outcome;
        if (wantKnown == 48) {
            uint256 m1 = _medianOf(want, 0);
            uint256 m2 = _medianOf(want, 24);
            assertEq(r.median1, m1);
            assertEq(r.median2, m2);
            assertEq(r.filled1, wantF1);
            assertEq(r.filled2, wantF2);
            if (wantCurve) outcome = RateUpDown.Outcome.Refund;
            else if (m2 >= m1 + BP) outcome = RateUpDown.Outcome.Up;
            else if (m1 >= m2 + BP) outcome = RateUpDown.Outcome.Down;
            else outcome = RateUpDown.Outcome.Tie;
        } else {
            assertEq(wantKnown, 0, "closed: every hour known, or none (no checkpoint inside the round)");
            assertEq(r.median1 + r.median2, 0);
            assertEq(r.filled1, 24);
            assertEq(r.filled2, 24);
            outcome = RateUpDown.Outcome.Tie;
        }
        assertEq(uint8(r.outcome), uint8(outcome));
        assertEq(r.curveChanged, wantCurve);
    }
}
