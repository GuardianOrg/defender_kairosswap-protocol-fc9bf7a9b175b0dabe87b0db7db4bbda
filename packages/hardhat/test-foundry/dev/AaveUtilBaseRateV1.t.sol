// SPDX-License-Identifier: MIT
pragma solidity >=0.8.0 <0.9.0;

import "forge-std/Test.sol";
import "../../contracts/dev/oracles/AaveBaseRateOracles/AaveUtilBaseRateV1.sol";
import { SwapFormulas } from "../../contracts/lib/SwapFormulas.sol";
import { FixedPointMathLib } from "solady/src/utils/FixedPointMathLib.sol";

// ============ Inline mocks ============

/// @dev Aave V3 ProtocolDataProvider mock with reserve totals + strategy mapping.
contract MockAaveDataProviderV2 {
    struct Reserve {
        uint256 totalAToken;
        uint256 totalStableDebt;
        uint256 totalVariableDebt;
        address strategy;
    }
    mapping(address => Reserve) public reserves;
    bool public dpRevert;

    function setReserve(address asset, uint256 totalAToken, uint256 totalStableDebt, uint256 totalVariableDebt) external {
        reserves[asset].totalAToken = totalAToken;
        reserves[asset].totalStableDebt = totalStableDebt;
        reserves[asset].totalVariableDebt = totalVariableDebt;
    }
    function setStrategy(address asset, address strategy) external {
        reserves[asset].strategy = strategy;
    }
    function setRevert(bool v) external { dpRevert = v; }

    function getReserveData(address asset) external view returns (
        uint256, uint256, uint256, uint256, uint256, uint256, uint256, uint256, uint256, uint256, uint256, uint40
    ) {
        require(!dpRevert, "dp-revert");
        Reserve memory r = reserves[asset];
        return (
            0, 0,
            r.totalAToken,
            r.totalStableDebt,
            r.totalVariableDebt,
            0, 0, 0, 0, 0, 0, uint40(0)
        );
    }

    function getInterestRateStrategyAddress(address asset) external view returns (address) {
        require(!dpRevert, "dp-revert");
        return reserves[asset].strategy;
    }
}

/// @dev Aave V3 DefaultReserveInterestRateStrategy mock — RAY units.
contract MockAaveRateStrategyV2 {
    uint256 public r0Ray;
    uint256 public r1Ray;
    uint256 public r2Ray;
    uint256 public ustarRay;
    bool public revertR0;
    bool public revertR1;
    bool public revertR2;
    bool public revertU;

    function set(uint256 _r0, uint256 _r1, uint256 _r2, uint256 _ustar) external {
        r0Ray = _r0; r1Ray = _r1; r2Ray = _r2; ustarRay = _ustar;
    }
    function setRevertR0(bool v) external { revertR0 = v; }
    function setRevertR1(bool v) external { revertR1 = v; }
    function setRevertR2(bool v) external { revertR2 = v; }
    function setRevertU(bool v) external { revertU = v; }

    function getBaseVariableBorrowRate(address) external view returns (uint256) {
        require(!revertR0, "r0-revert"); return r0Ray;
    }
    function getVariableRateSlope1(address) external view returns (uint256) {
        require(!revertR1, "r1-revert"); return r1Ray;
    }
    function getVariableRateSlope2(address) external view returns (uint256) {
        require(!revertR2, "r2-revert"); return r2Ray;
    }
    function getOptimalUsageRatio(address) external view returns (uint256) {
        require(!revertU, "u-revert"); return ustarRay;
    }
}

// ============ Test contract ============

contract AaveUtilBaseRateV1Test is Test {

    event Poked(uint64 timestamp, uint64 utilWad, uint128 cumUtilWadSec);

    AaveUtilBaseRateV1 oracle;
    MockAaveDataProviderV2 dp;
    MockAaveRateStrategyV2 strategy;

    address constant USDC = address(0xAAA);

    uint256 constant TWAR_WINDOW       = 12 hours;
    uint256 constant MIN_POKE_INTERVAL = 12 hours;

    uint256 constant TENOR_7D   = 7 days;
    uint256 constant TENOR_30D  = 30 days;
    uint256 constant TENOR_90D  = 90 days;
    uint256 constant TENOR_180D = 180 days;
    uint256 constant TENOR_365D = 365 days;

    // Aave-realistic params: R0=0%, R1=4%, R2=60%, U*=92% (in RAY = 1e27).
    uint256 constant R0_RAY    = 0;
    uint256 constant R1_RAY    = 4e25;     // 4%
    uint256 constant R2_RAY    = 60e25;    // 60%
    uint256 constant USTAR_RAY = 92e25;    // 92%

    // WAD constants
    uint256 constant WAD = 1e18;

    function setUp() public {
        vm.warp(1_700_000_000);

        dp       = new MockAaveDataProviderV2();
        strategy = new MockAaveRateStrategyV2();
        strategy.set(R0_RAY, R1_RAY, R2_RAY, USTAR_RAY);
        dp.setStrategy(USDC, address(strategy));
        // Seed the reserve so constructor's _readU() succeeds. U = 50%.
        dp.setReserve(USDC, 1_000_000e6, 0, 500_000e6);

        oracle = _deploy();
    }

    function _defaultTenors() internal pure returns (uint256[] memory t) {
        t = new uint256[](5);
        t[0] = TENOR_7D;
        t[1] = TENOR_30D;
        t[2] = TENOR_90D;
        t[3] = TENOR_180D;
        t[4] = TENOR_365D;
    }

    function _deploy() internal returns (AaveUtilBaseRateV1) {
        return new AaveUtilBaseRateV1(
            address(dp),
            USDC,
            TWAR_WINDOW,
            MIN_POKE_INTERVAL,
            "Aave TWAR V2 USDC"
        );
    }

    /// @dev Bring the oracle to a fully-bootstrapped, mid-window state at a constant
    ///      target utilization. After this returns, U_TWAR equals `utilWad`.
    function _bootstrapAtUtil(AaveUtilBaseRateV1 o, uint256 utilWad) internal {
        uint256 totalAToken = 1e30;
        uint256 totalDebt = (utilWad * totalAToken) / WAD;
        dp.setReserve(USDC, totalAToken, 0, totalDebt);

        uint256 t0 = block.timestamp;
        // First poke once MIN_POKE_INTERVAL has elapsed.
        vm.warp(t0 + MIN_POKE_INTERVAL + 1);
        o.poke();
        // Second poke another full interval later so both endpoints have utilWad.
        vm.warp(t0 + 2 * MIN_POKE_INTERVAL + 2);
        o.poke();
    }

    // ============ Constructor ============

    function test_constructor_revertsOnZeroDataProvider() public {
        vm.expectRevert(AaveUtilBaseRateV1.ZeroAddress.selector);
        new AaveUtilBaseRateV1(address(0), USDC, TWAR_WINDOW, MIN_POKE_INTERVAL, "");
    }

    function test_constructor_revertsOnZeroAsset() public {
        vm.expectRevert(AaveUtilBaseRateV1.ZeroAddress.selector);
        new AaveUtilBaseRateV1(address(dp), address(0), TWAR_WINDOW, MIN_POKE_INTERVAL, "");
    }

    function test_constructor_revertsOnZeroWindow() public {
        vm.expectRevert(AaveUtilBaseRateV1.ZeroInterval.selector);
        new AaveUtilBaseRateV1(address(dp), USDC, 0, MIN_POKE_INTERVAL, "");
    }

    function test_constructor_revertsOnPokeIntervalTooShort() public {
        vm.expectRevert(AaveUtilBaseRateV1.PokeIntervalTooShort.selector);
        new AaveUtilBaseRateV1(address(dp), USDC, TWAR_WINDOW, TWAR_WINDOW - 1, "");
    }

    function test_constructor_revertsIfReadUFails() public {
        dp.setReserve(USDC, 0, 0, 0);
        vm.expectRevert(AaveUtilBaseRateV1.InvalidUtilization.selector);
        _deploy();
    }

    function test_constructor_seedsCheckpointsIdentically() public view {
        (uint64 pT, uint64 pU, uint128 pC) = oracle.prev();
        (uint64 cT, uint64 cU, uint128 cC) = oracle.curr();
        assertEq(pT, cT, "timestamps equal");
        assertEq(pU, cU, "util equal");
        assertEq(pC, cC, "cum equal");
        assertEq(uint256(cT), block.timestamp);
        assertEq(uint256(cC), 0, "cum starts at zero");
    }

    function test_constructor_storesParams() public view {
        assertEq(oracle.twarWindowSec(), TWAR_WINDOW);
        assertEq(oracle.minPokeIntervalSec(), MIN_POKE_INTERVAL);
        assertEq(oracle.decimals(), 18);
        assertEq(oracle.description(), "Aave TWAR V2 USDC");
    }

    // ============ poke() ============

    function test_poke_revertsTooSoon() public {
        vm.warp(block.timestamp + MIN_POKE_INTERVAL - 1);
        vm.expectRevert(AaveUtilBaseRateV1.TooSoon.selector);
        oracle.poke();
    }

    function test_poke_revertsOnDpRevert() public {
        vm.warp(block.timestamp + MIN_POKE_INTERVAL + 1);
        dp.setRevert(true);
        vm.expectRevert(AaveUtilBaseRateV1.InvalidUtilization.selector);
        oracle.poke();
    }

    function test_poke_rotatesAndAccumulates() public {
        // Set U = 80%
        dp.setReserve(USDC, 1e30, 0, 8e29);

        (uint64 t0,,) = oracle.curr();

        vm.warp(block.timestamp + MIN_POKE_INTERVAL + 1);
        uint256 dt = MIN_POKE_INTERVAL + 1;

        oracle.poke();

        (uint64 newPrevT, uint64 newPrevU, uint128 newPrevC) = oracle.prev();
        (uint64 newCurrT, uint64 newCurrU, uint128 newCurrC) = oracle.curr();

        assertEq(newPrevT, t0, "prev gets old curr.t");
        assertEq(newPrevU, uint64(0.5e18), "prev keeps initial 50% U");
        assertEq(newPrevC, 0, "prev cum was 0");

        assertEq(newCurrT, uint64(block.timestamp));
        assertEq(newCurrU, uint64(0.8e18));
        // Trapezoidal area = (0.5 + 0.8)/2 * dt = 0.65 * dt (in WAD)
        uint128 expected = uint128(uint256(0.65e18) * dt);
        assertEq(newCurrC, expected, "trapezoidal cum");
    }

    function test_read_preBootstrap_invalid() public view {
        (int256 r, bool ok) = oracle.getRateByTenor(TENOR_30D);
        assertEq(r, 0);
        assertFalse(ok, "invalid pre-bootstrap");
    }

    function test_read_staleWindow_invalid() public {
        AaveUtilBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.5e18);

        // Verify valid right after bootstrap
        vm.warp(block.timestamp + 1);
        (, bool ok1) = o.getRateByTenor(TENOR_7D);
        assertTrue(ok1, "valid in window");

        // Warp past TWAR_WINDOW since last poke -> stale
        vm.warp(block.timestamp + TWAR_WINDOW + 1);
        (, bool ok2) = o.getRateByTenor(TENOR_7D);
        assertFalse(ok2, "stale -> invalid");
    }

    // ============ baseRate formula end-to-end ============

    /// @dev At U_TWAR == U*, both branches collapse to apr = R0 + R1 (the kink rate).
    function test_baseRate_atKink_recoversKinkRate() public {
        AaveUtilBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, USTAR_RAY / 1e9); // U_TWAR == U*

        (int256 r, bool ok) = o.getRateByTenor(TENOR_7D);
        assertTrue(ok);
        // Expected APR = R0 + R1 = 0 + 4% = 4%, then tenor-bumped over 7 days.
        int256 expected = _tenorBumpExpected(int256(0.04e18), TENOR_7D);
        assertApproxEqAbs(r, expected, 1, "matches tenor-bumped 4%");
    }

    /// @dev Below kink: apr = R0 + (U_TWAR / U*) * R1
    function test_baseRate_belowKink_linearInR1() public {
        // U_TWAR = 0.46 (half of U*=0.92) -> apr = 0 + (0.5)*0.04 = 0.02
        AaveUtilBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.46e18);

        (int256 r, bool ok) = o.getRateByTenor(TENOR_7D);
        assertTrue(ok);

        // Expected APR = (0.46/0.92) * 0.04 = 0.02
        int256 expectedApr = int256((uint256(0.46e18) * uint256(0.04e18)) / uint256(0.92e18));
        int256 expected = _tenorBumpExpected(expectedApr, TENOR_7D);
        assertApproxEqAbs(r, expected, 100, "below-kink APR matches");
    }

    /// @dev Above kink: apr = R0 + R1 + ((U_TWAR - U*) / (1 - U*)) * R2
    function test_baseRate_aboveKink_addsR2Slope() public {
        // U_TWAR = 0.95 -> excess = 0.03 / 0.08 = 0.375
        // apr = 0 + 0.04 + 0.375 * 0.6 = 0.04 + 0.225 = 0.265
        AaveUtilBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.95e18);

        (int256 r, bool ok) = o.getRateByTenor(TENOR_7D);
        assertTrue(ok);

        uint256 excessTerm = ((0.95e18 - 0.92e18) * 0.6e18) / (WAD - 0.92e18);
        int256 expectedApr = int256(0.04e18 + excessTerm);
        int256 expected = _tenorBumpExpected(expectedApr, TENOR_7D);
        assertApproxEqAbs(r, expected, 100, "above-kink APR matches");
    }

    /// @dev Far above kink, rate should approach R0 + R1 + R2 (when U_TWAR -> 1).
    function test_baseRate_atFullUtilization_recoversCap() public {
        AaveUtilBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 1e18); // U_TWAR = 100%

        (int256 r, bool ok) = o.getRateByTenor(TENOR_7D);
        assertTrue(ok);

        // apr = R0 + R1 + R2 = 0 + 0.04 + 0.6 = 0.64
        int256 expected = _tenorBumpExpected(int256(0.64e18), TENOR_7D);
        assertApproxEqAbs(r, expected, 100, "U=1 -> apr = R0+R1+R2");
    }

    /// @dev At U_TWAR = 0, apr collapses to R0.
    function test_baseRate_atZeroUtil_recoversR0() public {
        // Use non-zero R0 so we can distinguish from the apr<=0 short-circuit path.
        strategy.set(2e25 /* 2% */, R1_RAY, R2_RAY, USTAR_RAY);
        AaveUtilBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0); // U_TWAR = 0

        (int256 r, bool ok) = o.getRateByTenor(TENOR_7D);
        assertTrue(ok);

        int256 expected = _tenorBumpExpected(int256(0.02e18), TENOR_7D);
        assertApproxEqAbs(r, expected, 100, "U=0 -> apr = R0");
    }

    function test_baseRate_strategyRevert_invalid() public {
        AaveUtilBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.5e18);

        strategy.setRevertR0(true);
        (, bool ok) = o.getRateByTenor(TENOR_7D);
        assertFalse(ok, "strategy revert -> invalid");
    }

    /// @dev Overflow hardening for the tenor bound (review follow-up to L-10). With a clearly
    ///      positive apr (U=95% above kink), a tenor that would overflow the apr·tenor multiply
    ///      (1e60) or wrap the uint->int cast (type(uint256).max) must read invalid, not revert.
    function test_tenor_bump_overflowing_tenor_fails_closed() public {
        AaveUtilBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.95e18); // apr ≈ 26.5% > 0 — bump path is live

        (int256 r1, bool ok1) = o.getRateByTenor(type(uint256).max);
        assertFalse(ok1, "uint256-max tenor must read invalid, not wrap to a valid rate");
        assertEq(r1, 0, "invalid read returns zero rate");

        (int256 r2, bool ok2) = o.getRateByTenor(1e60);
        assertFalse(ok2, "multiply-overflowing tenor must read invalid, not revert");
        assertEq(r2, 0, "invalid read returns zero rate");
    }

    /// @dev Zero tenor must fail closed (0, false). This oracle has no entry-level zero precheck,
    ///      so _applyTenorBump is the guard: pre-fix a zero tenor with a positive apr reverted on
    ///      the final divide-by-tenor (panic) instead of returning invalid. (Review follow-up.)
    function test_getRateByTenor_zero_returns_invalid() public {
        AaveUtilBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.95e18); // apr ≈ 26.5% > 0 — the path that div-by-zero panicked pre-fix

        (int256 r, bool ok) = o.getRateByTenor(0);
        assertFalse(ok, "zero tenor must read invalid");
        assertEq(r, 0, "zero tenor returns zero rate");

        uint256[] memory tenors = new uint256[](3);
        tenors[0] = TENOR_7D;
        tenors[1] = 0;
        tenors[2] = TENOR_90D;
        // getRates returns on the first invalid tenor, so rates may be partially filled; the
        // fail-closed contract is isValid=false (not full zeroing), and the zero-tenor slot itself
        // is never written.
        (int256[] memory rates, bool batchOk) = o.getRates(tenors);
        assertFalse(batchOk, "any zero tenor in batch invalidates the batch");
        assertEq(rates[1], 0, "the zero-tenor slot reads zero");
    }

    function test_baseRate_zeroStrategy_invalid() public {
        AaveUtilBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.5e18);

        dp.setStrategy(USDC, address(0));
        (, bool ok) = o.getRateByTenor(TENOR_7D);
        assertFalse(ok, "zero strategy -> invalid");
    }

    function test_baseRate_extremeUstar_invalid() public {
        // U* = WAD (degenerate) -> 1-U* = 0 division, oracle returns invalid.
        strategy.set(R0_RAY, R1_RAY, R2_RAY, 1e27); // U* = 100% in RAY
        AaveUtilBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.5e18);
        (, bool ok) = o.getRateByTenor(TENOR_7D);
        assertFalse(ok, "U*=1 -> invalid");
    }

    function test_baseRate_zeroUstar_invalid() public {
        // U* = 0 -> division by zero in below-kink branch -> invalid.
        strategy.set(R0_RAY, R1_RAY, R2_RAY, 0);
        AaveUtilBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.5e18);
        (, bool ok) = o.getRateByTenor(TENOR_7D);
        assertFalse(ok, "U*=0 -> invalid");
    }

    /// @dev Live IRM read: changing Aave's strategy parameters between reads
    ///      changes the quoted rate without any admin call on the oracle.
    function test_baseRate_pickUpsLiveIrmChanges() public {
        AaveUtilBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.46e18);

        (int256 r1,) = o.getRateByTenor(TENOR_7D);

        // Bump R1 from 4% to 8%
        strategy.set(R0_RAY, 8e25, R2_RAY, USTAR_RAY);

        (int256 r2,) = o.getRateByTenor(TENOR_7D);
        assertGt(r2, r1, "rate moves with live R1 change");
    }

    // ============ getRates ============

    function test_getRates_matchesIteratedSingles() public {
        AaveUtilBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.95e18);

        uint256[] memory tenors = _defaultTenors();
        (int256[] memory rates, bool ok) = o.getRates(tenors);
        assertTrue(ok);

        for (uint256 i = 0; i < tenors.length; i++) {
            (int256 single,) = o.getRateByTenor(tenors[i]);
            assertEq(rates[i], single, "batch matches single");
        }
    }

    function test_getRates_staleWindow_invalid() public {
        AaveUtilBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.5e18);

        vm.warp(block.timestamp + TWAR_WINDOW + 1);
        (int256[] memory rates, bool ok) = o.getRates(_defaultTenors());
        assertFalse(ok);
        for (uint256 i = 0; i < rates.length; i++) {
            assertEq(rates[i], 0);
        }
    }

    // ============ U_TWAR blending ============

    function test_uTwar_blendMatchesAverage() public {
        // Bootstrap at U=50%, then poke at U=70% one full interval later. Reading at
        // exactly curr.timestamp gives a TWAR window of [prev.t, curr.t] with
        // trapezoidal mean (0.5 + 0.7)/2 = 60%.
        // apr = R0 + (0.6/0.92)*R1 = 0 + (0.6/0.92)*0.04 ≈ 0.02609
        AaveUtilBaseRateV1 o = _deploy();

        uint256 t0 = block.timestamp;
        vm.warp(t0 + MIN_POKE_INTERVAL + 1);
        o.poke();

        dp.setReserve(USDC, 1e30, 0, 7e29);
        vm.warp(t0 + 2 * MIN_POKE_INTERVAL + 2);
        o.poke();

        (int256 r, bool ok) = o.getRateByTenor(TENOR_7D);
        assertTrue(ok);

        int256 expectedApr = int256((uint256(0.6e18) * uint256(0.04e18)) / uint256(0.92e18));
        int256 expected = _tenorBumpExpected(expectedApr, TENOR_7D);
        // Slight rounding drift acceptable across the dt=0 boundary.
        assertApproxEqAbs(r, expected, 1e10, "blended TWAR matches");
    }

    // ============ Helpers ============

    /// @dev Replicates the contract's `_applyTenorBump` so tests can compare against
    ///      the same WAD-precision math.
    function _tenorBumpExpected(int256 aprWad, uint256 tau) internal pure returns (int256) {
        if (aprWad <= 0) return aprWad;
        int256 uWad = (aprWad * int256(tau)) / int256(SwapFormulas.SECONDS_IN_YEAR);
        int256 fWad = FixedPointMathLib.expWad(uWad);
        return ((fWad - int256(WAD)) * int256(SwapFormulas.SECONDS_IN_YEAR)) / int256(tau);
    }
}
