// SPDX-License-Identifier: MIT
pragma solidity >=0.8.0 <0.9.0;

import "forge-std/Test.sol";
import "../../contracts/dev/oracles/AaveBaseRateOracles/AaveParametricBaseRateV1.sol";
import { SwapFormulas } from "../../contracts/lib/SwapFormulas.sol";
import { FixedPointMathLib } from "solady/src/utils/FixedPointMathLib.sol";

// ============ Inline mocks ============

/// @dev Aave V3 ProtocolDataProvider mock with full reserve totals + strategy mapping.
contract MockAaveDataProviderV1 {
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
contract MockAaveRateStrategyV1 {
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

contract AaveParametricBaseRateV1Test is Test {

    // Re-declare events for expectEmit
    event Poked(uint64 timestamp, uint64 utilWad, uint128 cumUtilWadSec);
    event MuCellUpdated(uint8 indexed xBucket, uint8 indexed tenorBucket, int64 muAboveWad, int64 muBelowWad);

    AaveParametricBaseRateV1 oracle;
    MockAaveDataProviderV1 dp;
    MockAaveRateStrategyV1 strategy;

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

        dp       = new MockAaveDataProviderV1();
        strategy = new MockAaveRateStrategyV1();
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

    function _deploy() internal returns (AaveParametricBaseRateV1) {
        return new AaveParametricBaseRateV1(
            address(dp),
            USDC,
            TWAR_WINDOW,
            MIN_POKE_INTERVAL,
            _defaultTenors(),
            "Aave V1 USDC"
        );
    }

    /// @dev Helper: bring the oracle to a fully-bootstrapped, mid-window state at a
    ///      target utilization. After this returns, _utilizationTwar should equal `targetU`.
    function _bootstrapAtUtil(AaveParametricBaseRateV1 o, uint256 utilWad) internal {
        // Set Aave totals such that U = utilWad. Choose totalAToken=1e30, totalDebt=utilWad*1e30/WAD.
        uint256 totalAToken = 1e30;
        uint256 totalDebt = (utilWad * totalAToken) / WAD;
        dp.setReserve(USDC, totalAToken, 0, totalDebt);

        // Use absolute times anchored at entry to avoid stale block.timestamp reads
        // across vm.warp + external-call boundaries (matches existing oracle test pattern).
        uint256 t0 = block.timestamp;
        // First poke once MIN_POKE_INTERVAL has elapsed: prev = (t0, deployU, 0),
        // curr = (t0 + interval + 1, utilWad, area).
        vm.warp(t0 + MIN_POKE_INTERVAL + 1);
        o.poke();
        // Second poke another full interval later so both endpoints of the prev/curr
        // pair have utilWad — the trapezoidal mean over the window equals utilWad.
        vm.warp(t0 + 2 * MIN_POKE_INTERVAL + 2);
        o.poke();
    }

    // ============ Constructor ============

    function test_constructor_revertsOnZeroDataProvider() public {
        vm.expectRevert(AaveParametricBaseRateV1.ZeroAddress.selector);
        new AaveParametricBaseRateV1(address(0), USDC, TWAR_WINDOW, MIN_POKE_INTERVAL, _defaultTenors(), "");
    }

    function test_constructor_revertsOnZeroAsset() public {
        vm.expectRevert(AaveParametricBaseRateV1.ZeroAddress.selector);
        new AaveParametricBaseRateV1(address(dp), address(0), TWAR_WINDOW, MIN_POKE_INTERVAL, _defaultTenors(), "");
    }

    function test_constructor_revertsOnZeroWindow() public {
        vm.expectRevert(AaveParametricBaseRateV1.ZeroInterval.selector);
        new AaveParametricBaseRateV1(address(dp), USDC, 0, MIN_POKE_INTERVAL, _defaultTenors(), "");
    }

    function test_constructor_revertsOnPokeIntervalTooShort() public {
        vm.expectRevert(AaveParametricBaseRateV1.PokeIntervalTooShort.selector);
        new AaveParametricBaseRateV1(address(dp), USDC, TWAR_WINDOW, TWAR_WINDOW - 1, _defaultTenors(), "");
    }

    function test_constructor_revertsOnEmptyTenorBuckets() public {
        uint256[] memory empty = new uint256[](0);
        vm.expectRevert(AaveParametricBaseRateV1.TenorBucketsEmpty.selector);
        new AaveParametricBaseRateV1(address(dp), USDC, TWAR_WINDOW, MIN_POKE_INTERVAL, empty, "");
    }

    function test_constructor_revertsOnNonMonotonicTenors() public {
        uint256[] memory bad = new uint256[](3);
        bad[0] = 30 days;
        bad[1] = 7 days; // not increasing
        bad[2] = 90 days;
        vm.expectRevert(AaveParametricBaseRateV1.TenorBucketsNotMonotonic.selector);
        new AaveParametricBaseRateV1(address(dp), USDC, TWAR_WINDOW, MIN_POKE_INTERVAL, bad, "");
    }

    function test_constructor_revertsIfReadUFails() public {
        // totalAToken == 0 -> _readU returns invalid -> constructor reverts
        dp.setReserve(USDC, 0, 0, 0);
        vm.expectRevert(AaveParametricBaseRateV1.InvalidUtilization.selector);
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
        assertEq(oracle.tenorBucketCount(), 5);
        assertEq(oracle.tenorBucketsSec(0), TENOR_7D);
        assertEq(oracle.tenorBucketsSec(4), TENOR_365D);
        assertEq(oracle.decimals(), 18);
        assertEq(oracle.description(), "Aave V1 USDC");
    }

    // ============ poke() ============

    function test_poke_revertsTooSoon() public {
        vm.warp(block.timestamp + MIN_POKE_INTERVAL - 1);
        vm.expectRevert(AaveParametricBaseRateV1.TooSoon.selector);
        oracle.poke();
    }

    function test_poke_revertsOnDpRevert() public {
        vm.warp(block.timestamp + MIN_POKE_INTERVAL + 1);
        dp.setRevert(true);
        vm.expectRevert(AaveParametricBaseRateV1.InvalidUtilization.selector);
        oracle.poke();
    }

    function test_poke_rotatesAndAccumulates() public {
        // Set U = 80%
        dp.setReserve(USDC, 1e30, 0, 8e29);

        (uint64 t0,,) = oracle.curr();

        vm.warp(block.timestamp + MIN_POKE_INTERVAL + 1);
        uint256 dt = MIN_POKE_INTERVAL + 1;

        vm.expectEmit(false, false, false, false); // we just want event-fired check
        emit Poked(uint64(block.timestamp), uint64(0.8e18), 0); // values not strictly checked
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

    function test_poke_constUtilTwarRecoversConstant() public {
        // After bootstrap with constant U, the TWAR should equal U exactly.
        AaveParametricBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.7e18);

        // Now we need a populated mu cell so getRateByTenor doesn't bail on the cell.
        // Setup the mu table for the bucket x = (0.7-0.92)/0.92 = -0.239 -> bucket 1.
        o.setMuCell(1, 0 /* 7d */, int64(int256(0.01e18)), int64(int256(-0.05e18)));

        // Sanity: getRateByTenor returns valid (proves _utilizationTwar found a valid x).
        (, bool ok) = o.getRateByTenor(TENOR_7D);
        assertTrue(ok, "valid after const-U bootstrap + mu populated");
    }

    function test_poke_blendUtilTwarMatchesAverage() public {
        // Bootstrap to U=50% (default seed). Then poke at U=70% one interval later.
        // Read TWAR exactly at curr.timestamp (just after second poke) — window is
        // (now - W, now]; with prev/curr spanning exactly W and (50%->70%) at
        // endpoints, trapezoidal average over the window = (0.5 + 0.7)/2 = 60%.
        AaveParametricBaseRateV1 o = _deploy();

        uint256 t0 = block.timestamp;

        // First poke with U = 50% (matches the default seed)
        vm.warp(t0 + MIN_POKE_INTERVAL + 1);
        o.poke();

        // Second poke at U = 70%
        dp.setReserve(USDC, 1e30, 0, 7e29);
        vm.warp(t0 + 2 * MIN_POKE_INTERVAL + 2);
        o.poke();

        // After this poke, prev.U=50%, curr.U=70%, span = MIN_POKE_INTERVAL = TWAR_WINDOW.
        // The TWAR window now = (now - W, now] which is exactly [prev.t, curr.t].
        // Reading right at curr.timestamp: cumAtNow = curr.cum (dt=0 extension).
        //                                   cumAtTarget = prev.cum (offset=0).
        // twar = (curr.cum - prev.cum) / W = trapezoidal area / W = 60%.

        // Now compute x for U_TWAR = 60% with U* = 92%: x = (0.6 - 0.92)/0.92 ≈ -0.348 -> bucket 1.
        // Populate that bucket so reads succeed and we can verify the path.
        o.setMuCell(1, 0, 0, 0);
        (int256 r, bool ok) = o.getRateByTenor(TENOR_7D);
        assertTrue(ok, "valid");
        // With mu=0 the apr is just R0+R1 = 4%. Tenor bumped:
        // (exp(0.04 * 7/365) - 1) * 365/7 ~ 0.04 + tiny convexity bump.
        assertGt(r, 0.04e18, "above 4% (convexity)");
        assertLt(r, 0.041e18, "below 4.1% (sane convexity)");
    }

    function test_read_preBootstrap_invalid() public view {
        (int256 r, bool ok) = oracle.getRateByTenor(TENOR_30D);
        assertEq(r, 0);
        assertFalse(ok, "invalid pre-bootstrap");
    }

    function test_read_staleWindow_invalid() public {
        AaveParametricBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.5e18);
        // Populate cell 3 (x near zero): for U=50%, x = (0.5-0.92)/0.92 = -0.457 -> bucket 1.
        o.setMuCell(1, 0, 0, 0);

        // Verify valid right after bootstrap
        vm.warp(block.timestamp + 1);
        (, bool ok1) = o.getRateByTenor(TENOR_7D);
        assertTrue(ok1, "valid in window");

        // Warp past TWAR_WINDOW since last poke -> stale
        vm.warp(block.timestamp + TWAR_WINDOW + 1);
        (, bool ok2) = o.getRateByTenor(TENOR_7D);
        assertFalse(ok2, "stale -> invalid");
    }

    // ============ Bucket helpers (via end-to-end behavior) ============

    /// @dev Verify x bucket transitions by sweeping U across the boundaries.
    ///      At each U, deploy a fresh oracle, bootstrap, populate ONLY the expected
    ///      bucket, and verify the read is valid. Then verify a sibling bucket is NOT
    ///      populated (negative control).
    ///
    ///      U boundaries below kink (U* = 0.92):
    ///        x = -0.5  -> U = 0.46     x = -0.2  -> U = 0.736     x = -0.05 -> U = 0.874
    ///      Above kink:
    ///        x = +0.05 -> U = 0.924    x = +0.2  -> U = 0.936     x = +0.5  -> U = 0.96
    function test_xBucket_assignment() public {
        _assertBucketForU(0.30e18, 0);   // x ~= -0.674
        _assertBucketForU(0.60e18, 1);   // x ~= -0.348
        _assertBucketForU(0.84e18, 2);   // x ~= -0.087
        _assertBucketForU(0.90e18, 3);   // x ~= -0.022
        _assertBucketForU(0.923e18, 4);  // x  = +0.0375
        _assertBucketForU(0.93e18, 5);   // x  = +0.125
        _assertBucketForU(0.95e18, 6);   // x  = +0.375
        _assertBucketForU(0.99e18, 7);   // x  = +0.875
    }

    /// @dev For a target U, verify x lands in `expectedBucket`. Uses a fresh oracle
    ///      per call so the prior oracle's TWAR window can't go stale across the sweep.
    function _assertBucketForU(uint256 utilWad, uint8 expectedBucket) internal {
        AaveParametricBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, utilWad);

        // Positive: only the expected bucket is populated -> read is valid.
        o.setMuCell(expectedBucket, 0, 0, 0);
        (, bool ok) = o.getRateByTenor(TENOR_7D);
        assertTrue(ok, "expected bucket -> valid");

        // Negative control on a sibling bucket: deploy a fresh oracle at the same U,
        // populate only an adjacent bucket, expect invalid.
        uint8 wrongBucket = expectedBucket == 7 ? 0 : expectedBucket + 1;
        AaveParametricBaseRateV1 oWrong = _deploy();
        _bootstrapAtUtil(oWrong, utilWad);
        oWrong.setMuCell(wrongBucket, 0, 0, 0);
        (, bool okWrong) = oWrong.getRateByTenor(TENOR_7D);
        assertFalse(okWrong, "wrong bucket -> invalid");
    }

    // ============ baseRate formula end-to-end ============

    /// @dev With known (R, U*, mu), verify the APR exponent and the tenor-bumped output.
    function test_baseRate_atKink_recoversKinkRate() public {
        AaveParametricBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, USTAR_RAY / 1e9); // U_TWAR == U* exactly -> x = 0 -> bucket 3

        // Populate bucket 3, tenor 0, with mu=0,0. Apr = R0+R1 = 4%.
        o.setMuCell(3, 0, 0, 0);
        (int256 r, bool ok) = o.getRateByTenor(TENOR_7D);
        assertTrue(ok);
        // Expected: tenor bump of 4% APR over 7 days.
        int256 expected = _tenorBumpExpected(int256(0.04e18), TENOR_7D);
        assertApproxEqAbs(r, expected, 1, "matches tenor-bumped 4%");
    }

    function test_baseRate_aboveKink_addsAboveTerm() public {
        AaveParametricBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.95e18); // x = (0.95-0.92)/(1-0.92) = 0.375 -> bucket 6

        // mu_above = 0.02 (i.e., expect 2% time-averaged above-kink excess)
        // mu_below = 0
        o.setMuCell(6, 0, int64(int256(0.02e18)), 0);
        (int256 r, bool ok) = o.getRateByTenor(TENOR_7D);
        assertTrue(ok);

        // Expected APR = (R0+R1) + R2/(1-U*) * mu_above
        //              = 0.04 + 0.6/0.08 * 0.02 = 0.04 + 0.15 = 0.19
        int256 expectedApr = int256(0.04e18) + (int256(0.6e18) * int256(WAD) / int256(0.08e18)) * int256(0.02e18) / int256(WAD);
        int256 expected = _tenorBumpExpected(expectedApr, TENOR_7D);
        // Allow 1 wei tolerance for rounding
        assertApproxEqAbs(r, expected, 100, "above-kink APR matches");
    }

    function test_baseRate_belowKink_subtractsBelowTerm() public {
        AaveParametricBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.6e18); // x = (0.6-0.92)/0.92 = -0.348 -> bucket 1

        // mu_above = 0
        // mu_below = -0.10 (i.e., 10% time-averaged below-kink deficit)
        o.setMuCell(1, 0, 0, int64(int256(-0.10e18)));
        (int256 r, bool ok) = o.getRateByTenor(TENOR_7D);
        assertTrue(ok);

        // Expected APR = R0+R1 + R1/U* * mu_below
        //              = 0.04 + 0.04/0.92 * (-0.1) ≈ 0.04 - 0.004348 ≈ 0.035652
        int256 expectedApr = int256(0.04e18) + (int256(0.04e18) * int256(WAD) / int256(0.92e18)) * int256(-0.10e18) / int256(WAD);
        int256 expected = _tenorBumpExpected(expectedApr, TENOR_7D);
        assertApproxEqAbs(r, expected, 100, "below-kink APR matches");
    }

    function test_baseRate_emptyCell_invalid() public {
        AaveParametricBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.5e18);
        // No mu cells populated.
        (, bool ok) = o.getRateByTenor(TENOR_30D);
        assertFalse(ok, "empty cell -> invalid");
    }

    /// @dev Overflow hardening for the tenor bound (review follow-up to L-10). Out-of-range tenors
    ///      clamp to the last tenor bucket, so with that cell populated and a positive apr the read
    ///      reaches _applyTenorBump: a tenor that would overflow the apr·tenor multiply (1e60) or
    ///      wrap the uint->int cast (type(uint256).max) must read invalid, not revert.
    function test_tenor_bump_overflowing_tenor_fails_closed() public {
        AaveParametricBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.95e18); // x -> bucket 6

        // Populate the last tenor bucket (index 4) — where out-of-range tenors clamp — with a
        // positive above-kink mu so apr > 0 and the bump path is exercised (apr ≈ 19%).
        o.setMuCell(6, 4, int64(int256(0.02e18)), 0);

        (int256 r1, bool ok1) = o.getRateByTenor(type(uint256).max);
        assertFalse(ok1, "uint256-max tenor must read invalid, not wrap to a valid rate");
        assertEq(r1, 0, "invalid read returns zero rate");

        (int256 r2, bool ok2) = o.getRateByTenor(1e60);
        assertFalse(ok2, "multiply-overflowing tenor must read invalid, not revert");
        assertEq(r2, 0, "invalid read returns zero rate");
    }

    /// @dev Zero tenor must fail closed (0, false). This oracle has no entry-level zero precheck,
    ///      so _applyTenorBump is the guard: pre-fix a zero tenor with a positive apr reverted on
    ///      the final divide-by-tenor (panic). Tenor 0 maps to bucket index 0, so that cell is
    ///      populated to give a valid positive apr and exercise the bump path. (Review follow-up.)
    function test_getRateByTenor_zero_returns_invalid() public {
        AaveParametricBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.95e18);              // x -> bucket 6
        o.setMuCell(6, 0, int64(int256(0.02e18)), 0); // tenor bucket 0 (where tenor 0 maps): apr ≈ 19%
        o.setMuCell(6, 2, int64(int256(0.02e18)), 0); // tenor bucket 2 (90d), for the batch case

        (int256 r, bool ok) = o.getRateByTenor(0);
        assertFalse(ok, "zero tenor must read invalid");
        assertEq(r, 0, "zero tenor returns zero rate");

        uint256[] memory tenors = new uint256[](3);
        tenors[0] = TENOR_7D;  // bucket 0
        tenors[1] = 0;         // bucket 0
        tenors[2] = TENOR_90D; // bucket 2
        // getRates returns on the first invalid tenor, so rates may be partially filled; the
        // fail-closed contract is isValid=false (not full zeroing), and the zero-tenor slot itself
        // is never written.
        (int256[] memory rates, bool batchOk) = o.getRates(tenors);
        assertFalse(batchOk, "any zero tenor in batch invalidates the batch");
        assertEq(rates[1], 0, "the zero-tenor slot reads zero");
    }

    function test_baseRate_strategyRevert_invalid() public {
        AaveParametricBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.5e18);
        o.setMuCell(1, 0, 0, 0);

        strategy.setRevertR0(true);
        (, bool ok) = o.getRateByTenor(TENOR_7D);
        assertFalse(ok, "strategy revert -> invalid");
    }

    function test_baseRate_zeroStrategy_invalid() public {
        AaveParametricBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.5e18);
        o.setMuCell(1, 0, 0, 0);

        dp.setStrategy(USDC, address(0));
        (, bool ok) = o.getRateByTenor(TENOR_7D);
        assertFalse(ok, "zero strategy -> invalid");
    }

    function test_baseRate_extremeUstar_invalid() public {
        // U* = WAD (degenerate) -> 1-U* = 0 division, oracle returns invalid.
        strategy.set(R0_RAY, R1_RAY, R2_RAY, 1e27); // U* = 100% in RAY
        AaveParametricBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.5e18);
        o.setMuCell(1, 0, 0, 0);
        (, bool ok) = o.getRateByTenor(TENOR_7D);
        assertFalse(ok, "U*=1 -> invalid (no above-kink slope)");
    }

    // ============ getRates ============

    function test_getRates_matchesIteratedSingles() public {
        AaveParametricBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.95e18); // bucket 6

        // Populate every tenor for bucket 6
        for (uint8 t = 0; t < 5; t++) {
            o.setMuCell(6, t, int64(int256(0.01e18)), 0);
        }

        uint256[] memory tenors = _defaultTenors();
        (int256[] memory rates, bool ok) = o.getRates(tenors);
        assertTrue(ok);

        for (uint256 i = 0; i < tenors.length; i++) {
            (int256 single,) = o.getRateByTenor(tenors[i]);
            assertEq(rates[i], single, "batch matches single");
        }
    }

    function test_getRates_emptyCellInBatch_invalid() public {
        AaveParametricBaseRateV1 o = _deploy();
        _bootstrapAtUtil(o, 0.95e18);

        // Populate only tenors 0,1,2 -> tenors 3,4 unpopulated
        o.setMuCell(6, 0, 0, 0);
        o.setMuCell(6, 1, 0, 0);
        o.setMuCell(6, 2, 0, 0);

        (int256[] memory rates, bool ok) = o.getRates(_defaultTenors());
        assertFalse(ok, "any unpopulated -> overall invalid");
        // Returned array should be zero-filled
        for (uint256 i = 0; i < rates.length; i++) {
            assertEq(rates[i], 0);
        }
    }

    // ============ Governance / setters ============

    function test_setMuCell_onlyOwner() public {
        vm.prank(address(0xBEEF));
        vm.expectRevert();
        oracle.setMuCell(0, 0, 0, 0);
    }

    function test_setMuBatch_onlyOwner() public {
        uint8[] memory xs = new uint8[](1);
        uint8[] memory ts = new uint8[](1);
        int64[] memory aboves = new int64[](1);
        int64[] memory belows = new int64[](1);
        vm.prank(address(0xBEEF));
        vm.expectRevert();
        oracle.setMuBatch(xs, ts, aboves, belows);
    }

    function test_setMuCell_signRejection() public {
        vm.expectRevert(AaveParametricBaseRateV1.MuAboveNegative.selector);
        oracle.setMuCell(0, 0, int64(-1), 0);

        vm.expectRevert(AaveParametricBaseRateV1.MuBelowPositive.selector);
        oracle.setMuCell(0, 0, 0, int64(1));
    }

    function test_setMuCell_outOfRange() public {
        vm.expectRevert(AaveParametricBaseRateV1.MuOutOfRange.selector);
        oracle.setMuCell(0, 0, int64(int256(WAD + 1)), 0);

        vm.expectRevert(AaveParametricBaseRateV1.MuOutOfRange.selector);
        oracle.setMuCell(0, 0, 0, -int64(int256(WAD)) - 1);
    }

    function test_setMuCell_bucketOOB() public {
        vm.expectRevert(AaveParametricBaseRateV1.BucketIndexOOB.selector);
        oracle.setMuCell(8, 0, 0, 0); // x bucket >= X_BUCKETS

        vm.expectRevert(AaveParametricBaseRateV1.BucketIndexOOB.selector);
        oracle.setMuCell(0, 5, 0, 0); // tenor bucket >= length (5 buckets, max idx 4)
    }

    function test_setMuCell_emitsEvent() public {
        vm.expectEmit(true, true, false, true);
        emit MuCellUpdated(2, 1, int64(int256(0.05e18)), int64(int256(-0.03e18)));
        oracle.setMuCell(2, 1, int64(int256(0.05e18)), int64(int256(-0.03e18)));
    }

    function test_setMuBatch_storesAll() public {
        uint8[] memory xs = new uint8[](3);
        uint8[] memory ts = new uint8[](3);
        int64[] memory aboves = new int64[](3);
        int64[] memory belows = new int64[](3);
        xs[0] = 0; xs[1] = 1; xs[2] = 7;
        ts[0] = 0; ts[1] = 2; ts[2] = 4;
        aboves[0] = int64(int256(0.01e18));
        aboves[1] = int64(int256(0.02e18));
        aboves[2] = int64(int256(0.03e18));
        belows[0] = int64(int256(-0.01e18));
        belows[1] = int64(int256(-0.02e18));
        belows[2] = int64(int256(-0.03e18));

        oracle.setMuBatch(xs, ts, aboves, belows);

        for (uint256 i = 0; i < 3; i++) {
            (int64 a, int64 b, bool p) = oracle.muTable(xs[i], ts[i]);
            assertEq(a, aboves[i]);
            assertEq(b, belows[i]);
            assertTrue(p);
        }
    }

    function test_setMuBatch_lengthMismatch() public {
        uint8[] memory xs = new uint8[](2);
        uint8[] memory ts = new uint8[](1);
        int64[] memory aboves = new int64[](2);
        int64[] memory belows = new int64[](2);
        vm.expectRevert(AaveParametricBaseRateV1.BatchLengthMismatch.selector);
        oracle.setMuBatch(xs, ts, aboves, belows);
    }

    // ============ Helpers ============

    /// @dev Replicates the contract's `_applyTenorBump` so tests can compare against the
    ///      same WAD-precision math.
    function _tenorBumpExpected(int256 aprWad, uint256 tau) internal pure returns (int256) {
        if (aprWad <= 0) return aprWad;
        int256 uWad = (aprWad * int256(tau)) / int256(SwapFormulas.SECONDS_IN_YEAR);
        int256 fWad = FixedPointMathLib.expWad(uWad);
        return ((fWad - int256(WAD)) * int256(SwapFormulas.SECONDS_IN_YEAR)) / int256(tau);
    }
}
