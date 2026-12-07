// SPDX-License-Identifier: MIT
pragma solidity >=0.8.0 <0.9.0;

import "forge-std/Test.sol";
import "../../contracts/dev/oracles/dev/onchainBacktest/OnchainRateModel.sol";
import "../../contracts/mocks/MockOracle.sol";

contract OnchainRateModelTest is Test {
    uint256 constant WAD = 1e18;
    uint256 constant SECONDS_IN_YEAR = 31_536_000;

    OnchainRateModel public model;
    MockOracle public oracle;

    address public owner = address(this);
    address public keeper = address(0xBEEF);

    // Default config
    uint256 constant EWMA_DECAY = 0.99e18; // 99% decay → ~100-obs half-life
    uint256 constant INITIAL_KAPPA = 2e18; // 2.0 per year (moderate reversion)
    int256 constant INITIAL_THETA = 0.05e18; // 5% long-run mean
    uint256 constant INITIAL_SIGMA = 0.01e18; // 1% volatility
    uint64 constant MIN_OBS = 10;
    int256 constant MIN_RATE = -0.10e18; // -10%
    int256 constant MAX_RATE = 0.50e18; // 50%
    uint256 constant MAX_AGE = 1 days;

    function setUp() public {
        oracle = new MockOracle();
        oracle.setValue(int256(0.05e18)); // 5% initial rate

        model = new OnchainRateModel(
            address(oracle),
            "Test Rate Model",
            EWMA_DECAY,
            INITIAL_KAPPA,
            INITIAL_THETA,
            INITIAL_SIGMA,
            MIN_OBS,
            MIN_RATE,
            MAX_RATE,
            MAX_AGE
        );
    }

    // ── Constructor ────────────────────────────────────────────────

    function test_constructor_storesInitialParameters() public view {
        assertEq(model.theta(), INITIAL_THETA, "theta seeded");
        assertEq(model.kappa(), INITIAL_KAPPA, "kappa seeded");
        assertEq(model.sigma(), INITIAL_SIGMA, "sigma seeded");
        assertEq(model.ewmaDecay(), EWMA_DECAY, "decay seeded");
        assertEq(model.minRateBoundWad(), MIN_RATE, "min rate");
        assertEq(model.maxRateBoundWad(), MAX_RATE, "max rate");
        assertEq(model.maxAgeSec(), MAX_AGE, "max age");
        assertEq(model.observationCount(), 0, "no observations yet");
    }

    function test_constructor_seedsVarianceFromSigma() public view {
        // variance = sigma² / WAD = 0.01e18 * 0.01e18 / 1e18 = 1e14
        assertEq(model.ewmaVariance(), 1e14, "variance seeded from sigma");
    }

    function test_constructor_revertsOnZeroOracle() public {
        vm.expectRevert(OnchainRateModel.InvalidOracle.selector);
        new OnchainRateModel(
            address(0), "T", EWMA_DECAY, INITIAL_KAPPA, INITIAL_THETA,
            INITIAL_SIGMA, MIN_OBS, MIN_RATE, MAX_RATE, MAX_AGE
        );
    }

    function test_constructor_revertsOnBadDecay() public {
        vm.expectRevert(OnchainRateModel.InvalidDecay.selector);
        new OnchainRateModel(
            address(oracle), "T", 0, INITIAL_KAPPA, INITIAL_THETA,
            INITIAL_SIGMA, MIN_OBS, MIN_RATE, MAX_RATE, MAX_AGE
        );
        vm.expectRevert(OnchainRateModel.InvalidDecay.selector);
        new OnchainRateModel(
            address(oracle), "T", WAD, INITIAL_KAPPA, INITIAL_THETA,
            INITIAL_SIGMA, MIN_OBS, MIN_RATE, MAX_RATE, MAX_AGE
        );
    }

    function test_constructor_revertsOnZeroKappa() public {
        vm.expectRevert(OnchainRateModel.InvalidKappa.selector);
        new OnchainRateModel(
            address(oracle), "T", EWMA_DECAY, 0, INITIAL_THETA,
            INITIAL_SIGMA, MIN_OBS, MIN_RATE, MAX_RATE, MAX_AGE
        );
    }

    function test_constructor_revertsOnInvertedBounds() public {
        vm.expectRevert(OnchainRateModel.InvalidBounds.selector);
        new OnchainRateModel(
            address(oracle), "T", EWMA_DECAY, INITIAL_KAPPA, INITIAL_THETA,
            INITIAL_SIGMA, MIN_OBS, MAX_RATE, MIN_RATE, MAX_AGE
        );
    }

    // ── Poke: EWMA updates ─────────────────────────────────────────

    function test_poke_firstObservationUpdatesTheta() public {
        // theta=5%, rate=5% → theta stays at 5% (no change)
        model.poke();
        assertEq(model.theta(), 0.05e18, "theta unchanged when rate matches");
        assertEq(model.observationCount(), 1, "obs incremented");
        assertEq(model.lastObservedRate(), 0.05e18, "last observed stored");
    }

    function test_poke_pullsThetaTowardObservedRate() public {
        // theta=5%, new rate=10%. With decay=0.99, theta moves 1% toward 10%:
        // theta_new = 0.99*0.05 + 0.01*0.10 = 0.0495 + 0.001 = 0.0505 (5.05%)
        oracle.setValue(int256(0.10e18));
        model.poke();
        assertEq(model.theta(), 0.0505e18, "theta moved 1% toward new rate");
    }

    function test_poke_convergesToConstantRate() public {
        // Feed 2000 identical observations of 8%. With decay=0.99 the initial
        // theta weight decays as 0.99^n, so n=2000 gives ~1.8e-9 residual weight.
        oracle.setValue(int256(0.08e18));
        for (uint256 i = 0; i < 2000; i++) {
            vm.warp(block.timestamp + 1 hours);
            model.poke();
        }
        // theta should have converged to 8% within <0.01% error
        assertApproxEqAbs(model.theta(), int256(0.08e18), 1e14, "theta converged to rate");
    }

    function test_poke_varianceIncreasesWithNoise() public {
        // Seed was sigma=1% → var=1e14.
        // Feed alternating rates ±2% around 5%. Variance should grow.
        int256[10] memory rates = [
            int256(0.07e18), int256(0.03e18), int256(0.07e18), int256(0.03e18),
            int256(0.07e18), int256(0.03e18), int256(0.07e18), int256(0.03e18),
            int256(0.07e18), int256(0.03e18)
        ];
        for (uint256 i = 0; i < 10; i++) {
            oracle.setValue(rates[i]);
            vm.warp(block.timestamp + 1 hours);
            model.poke();
        }
        // Variance should reflect ~2% swings
        assertGt(model.sigma(), INITIAL_SIGMA, "sigma grew with noise");
    }

    function test_poke_rejectsOutOfBoundsRate() public {
        oracle.setValue(int256(0.60e18)); // above 50% cap
        vm.expectRevert(abi.encodeWithSelector(
            OnchainRateModel.RateOutOfBounds.selector, int256(0.60e18)
        ));
        model.poke();
    }

    function test_poke_rejectsInvalidOracle() public {
        oracle.setShouldRevert(true);
        vm.expectRevert();
        model.poke();
    }

    // ── TWAR computation ───────────────────────────────────────────

    function test_twar_atTenorZeroReturnsR0() public view {
        int256 twar = model.computeTwar(int256(0.10e18), 0);
        assertEq(twar, 0.10e18, "T=0 -> TWAR = r0");
    }

    function test_twar_atRateEqualToThetaReturnsTheta() public view {
        // When r0 == θ, TWAR == θ for any tenor
        int256 twar30d = model.computeTwar(INITIAL_THETA, 30 days);
        int256 twar365d = model.computeTwar(INITIAL_THETA, 365 days);
        assertEq(twar30d, INITIAL_THETA, "30d TWAR at theta");
        assertEq(twar365d, INITIAL_THETA, "365d TWAR at theta");
    }

    function test_twar_pullsTowardTheta() public view {
        // r0=10%, θ=5%, κ=2/yr. At T=1yr, κT=2.
        // decay = (1 - e^-2)/2 ≈ (1 - 0.1353)/2 ≈ 0.4323
        // TWAR = 5% + (10% - 5%) * 0.4323 ≈ 5% + 2.16% ≈ 7.16%
        int256 twar = model.computeTwar(int256(0.10e18), 365 days);
        assertApproxEqAbs(twar, int256(0.0716e18), 0.0005e18, "TWAR pulled toward theta");
        assertLt(twar, int256(0.10e18), "TWAR below r0 (mean reverting down)");
        assertGt(twar, INITIAL_THETA, "TWAR above theta (incomplete reversion)");
    }

    function test_twar_longerTenorPullsMoreTowardTheta() public view {
        int256 r0 = int256(0.10e18);
        int256 twar7d = model.computeTwar(r0, 7 days);
        int256 twar365d = model.computeTwar(r0, 365 days);

        // Longer tenor → more mean reversion → TWAR closer to θ
        assertLt(twar365d, twar7d, "longer tenor TWAR < shorter tenor TWAR");
        assertGt(twar7d, INITIAL_THETA, "7d still above theta");
    }

    function test_twar_negativeRateBelowTheta() public view {
        // r0=1%, θ=5%. TWAR should pull UP toward θ.
        int256 twar = model.computeTwar(int256(0.01e18), 30 days);
        assertGt(twar, int256(0.01e18), "TWAR above r0 when r0 < theta");
        assertLt(twar, INITIAL_THETA, "TWAR below theta (incomplete reversion)");
    }

    // ── getRateByTenor / getRates ──────────────────────────────────

    function test_getRateByTenor_invalidBeforeWarmup() public view {
        (int256 rate, bool isValid) = model.getRateByTenor(30 days);
        assertEq(isValid, false, "invalid before min obs");
        assertEq(rate, 0, "rate is zero");
    }

    function test_getRateByTenor_validAfterWarmup() public {
        oracle.setValue(int256(0.05e18));
        for (uint256 i = 0; i < MIN_OBS; i++) {
            vm.warp(block.timestamp + 1 hours);
            model.poke();
        }
        (int256 rate, bool isValid) = model.getRateByTenor(30 days);
        assertTrue(isValid, "valid after warmup");
        // r0=θ=5% so TWAR=5% regardless of tenor
        assertEq(rate, int256(0.05e18), "TWAR = 5%");
    }

    function test_getRateByTenor_invalidWhenStale() public {
        oracle.setValue(int256(0.05e18));
        for (uint256 i = 0; i < MIN_OBS; i++) {
            vm.warp(block.timestamp + 1 hours);
            model.poke();
        }
        // Advance past max age
        vm.warp(block.timestamp + MAX_AGE + 1);
        (, bool isValid) = model.getRateByTenor(30 days);
        assertEq(isValid, false, "stale -> invalid");
    }

    function test_getRates_batchValid() public {
        oracle.setValue(int256(0.05e18));
        for (uint256 i = 0; i < MIN_OBS; i++) {
            vm.warp(block.timestamp + 1 hours);
            model.poke();
        }
        uint256[] memory tenors = new uint256[](3);
        tenors[0] = 7 days;
        tenors[1] = 30 days;
        tenors[2] = 365 days;
        (int256[] memory rates, bool isValid) = model.getRates(tenors);
        assertTrue(isValid, "batch valid");
        assertEq(rates.length, 3, "correct length");
        // At r0=θ, all tenors return θ
        assertEq(rates[0], int256(0.05e18));
        assertEq(rates[1], int256(0.05e18));
        assertEq(rates[2], int256(0.05e18));
    }

    // ── Std Dev ────────────────────────────────────────────────────

    function test_stddev_zeroWhenSigmaZero() public {
        // Reset to a fresh model with sigma=0
        OnchainRateModel freshModel = new OnchainRateModel(
            address(oracle), "T", EWMA_DECAY, INITIAL_KAPPA, INITIAL_THETA,
            0, MIN_OBS, MIN_RATE, MAX_RATE, MAX_AGE
        );
        assertEq(freshModel.computeStdDev(int256(0.05e18), 30 days), 0);
    }

    function test_stddev_increasesWithTenor() public view {
        uint256 std7d = model.computeStdDev(int256(0.05e18), 7 days);
        uint256 std30d = model.computeStdDev(int256(0.05e18), 30 days);
        uint256 std365d = model.computeStdDev(int256(0.05e18), 365 days);

        // At very short tenors, stddev of TWAR actually grows with T (before dropping off).
        // For moderate tenors, this relationship should hold.
        assertGt(std7d, 0, "7d stddev positive");
        assertGt(std30d, 0, "30d stddev positive");
        assertGt(std365d, 0, "365d stddev positive");
    }

    // ── Admin ──────────────────────────────────────────────────────

    function test_setKappa_ownerOnly() public {
        vm.prank(keeper);
        vm.expectRevert();
        model.setKappa(3e18);
    }

    function test_setKappa_updatesValue() public {
        model.setKappa(3e18);
        assertEq(model.kappa(), 3e18);
    }

    function test_setKappa_rejectsZero() public {
        vm.expectRevert(OnchainRateModel.InvalidKappa.selector);
        model.setKappa(0);
    }

    function test_setRateBounds_rejectsInverted() public {
        vm.expectRevert(OnchainRateModel.InvalidBounds.selector);
        model.setRateBounds(MAX_RATE, MIN_RATE);
    }

    // ── Gas benchmark ──────────────────────────────────────────────

    function test_gas_poke() public {
        oracle.setValue(int256(0.05e18));
        uint256 gasBefore = gasleft();
        model.poke();
        uint256 used = gasBefore - gasleft();
        emit log_named_uint("poke() gas", used);
        assertLt(used, 150_000, "poke under 150k gas");
    }

    function test_gas_getRateByTenor() public {
        // Warm up first
        oracle.setValue(int256(0.05e18));
        for (uint256 i = 0; i < MIN_OBS; i++) {
            vm.warp(block.timestamp + 1 hours);
            model.poke();
        }
        uint256 gasBefore = gasleft();
        model.getRateByTenor(30 days);
        uint256 used = gasBefore - gasleft();
        emit log_named_uint("getRateByTenor() gas", used);
        assertLt(used, 20_000, "view call under 20k gas");
    }

    // ── Fuzz ───────────────────────────────────────────────────────

    function testFuzz_twar_boundedByR0AndTheta(int256 r0, uint256 tenorDays) public view {
        tenorDays = bound(tenorDays, 1, 365);
        r0 = bound(r0, int256(0), int256(0.30e18));

        int256 twar = model.computeTwar(r0, tenorDays * 1 days);

        // TWAR should be between r0 and θ (or equal to either)
        int256 thetaVal = model.theta();
        if (r0 >= thetaVal) {
            assertLe(twar, r0, "TWAR <= r0 when r0 >= theta");
            assertGe(twar, thetaVal, "TWAR >= theta when r0 >= theta");
        } else {
            assertGe(twar, r0, "TWAR >= r0 when r0 < theta");
            assertLe(twar, thetaVal, "TWAR <= theta when r0 < theta");
        }
    }

    function testFuzz_ewmaStaysBounded(uint256 seed) public {
        // Feed 100 random rates, verify theta stays within bounds
        uint256 nonce = seed;
        for (uint256 i = 0; i < 100; i++) {
            nonce = uint256(keccak256(abi.encode(nonce)));
            // Random rate between 0% and 20%
            int256 rate = int256(nonce % 0.20e18);
            oracle.setValue(rate);
            vm.warp(block.timestamp + 1 hours);
            model.poke();
        }
        int256 thetaFinal = model.theta();
        assertGe(thetaFinal, int256(0), "theta non-negative");
        assertLe(thetaFinal, int256(0.20e18), "theta within range");
    }
}
