// SPDX-License-Identifier: MIT
pragma solidity >=0.8.0 <0.9.0;

import "forge-std/Test.sol";
import { AaveIndexBaseRateV1 } from "../../contracts/dev/oracles/AaveBaseRateOracles/AaveIndexBaseRateV1.sol";
import { MockCumulativeOnlyOracle } from "../../contracts/mocks/MockCumulativeOnlyOracle.sol";
import { ICumulativeRateOracle } from "../../contracts/interfaces/External.sol";
import { FixedPointMathLib } from "solady/src/utils/FixedPointMathLib.sol";

/// @notice Inline mocks for the Aave floor path. Keep them tiny — only what the
///         oracle's `_readFloor` calls.
contract MockAaveStrategy {
    uint256 public baseRateRay;
    bool public reverts;
    constructor(uint256 _baseRateRay) { baseRateRay = _baseRateRay; }
    function setBaseRate(uint256 r) external { baseRateRay = r; }
    function setReverts(bool r) external { reverts = r; }
    function getBaseVariableBorrowRate(address) external view returns (uint256) {
        if (reverts) revert("strategy revert");
        return baseRateRay;
    }
}

contract MockAaveDP {
    address public strategy;
    bool public reverts;
    constructor(address _strategy) { strategy = _strategy; }
    function setStrategy(address s) external { strategy = s; }
    function setReverts(bool r) external { reverts = r; }
    function getInterestRateStrategyAddress(address) external view returns (address) {
        if (reverts) revert("dp revert");
        return strategy;
    }
}

/**
 * @title AaveIndexBaseRateV1Test
 * @notice Pins the math after switching `_realizedTwar` from a linearized
 *         `(ratio − 1) · Y / W` to the exact `lnWad(ratio) · Y / W`.
 *
 *         Covers:
 *           - bootstrap gate (prev == curr → invalid)
 *           - exact ln-based realized rate
 *           - tenor-W self-consistency: `getRateByTenor(W) == (ratio − 1) · Y / W`
 *           - convexity bump: `getRateByTenor(T) == (ratio^(T/W) − 1) · Y / T`
 *           - IRM floor binds when `R0 > realized`
 *           - liveness: target past `curr.timestamp` → invalid
 */
contract AaveIndexBaseRateV1Test is Test {
    uint256 constant WAD = 1e18;
    uint256 constant RAY = 1e27;
    uint256 constant Y   = 365 days;
    uint256 constant W   = 12 hours;

    // Hardcoded anchor — `block.timestamp` at setUp() gets inlined and confuses
    // multi-warp tests; pin it explicitly.
    uint256 constant SETUP_TIME = 1_700_000_000;

    MockCumulativeOnlyOracle src;

    function setUp() public {
        vm.warp(SETUP_TIME);
        src = new MockCumulativeOnlyOracle();
        src.setProjectionRate(0); // disable auto-projection — we pin indices directly
        src.setCumulativeIndex(RAY);
    }

    // --------------------------------------------------------------------
    // Helpers
    // --------------------------------------------------------------------

    /// @dev Deploy the oracle with the floor disabled.
    function _deployNoFloor() internal returns (AaveIndexBaseRateV1) {
        return new AaveIndexBaseRateV1(
            ICumulativeRateOracle(address(src)),
            address(0),
            address(0),
            W,
            W,
            "Test"
        );
    }

    /// @dev Deploy with an Aave-style data provider returning a fixed `R0` (RAY).
    function _deployWithFloor(uint256 r0Ray) internal returns (AaveIndexBaseRateV1, MockAaveDP, MockAaveStrategy) {
        MockAaveStrategy strat = new MockAaveStrategy(r0Ray);
        MockAaveDP dp = new MockAaveDP(address(strat));
        AaveIndexBaseRateV1 o = new AaveIndexBaseRateV1(
            ICumulativeRateOracle(address(src)),
            address(dp),
            address(0xA55E7), // any non-zero asset
            W,
            W,
            "TestFloor"
        );
        return (o, dp, strat);
    }

    /// @dev Compute `RAY * exp(R · W / Y)` for a continuously-compounded WAD rate.
    function _ratioRay(int256 rWad) internal pure returns (uint256) {
        int256 uWad = (rWad * int256(W)) / int256(Y);
        int256 fWad = FixedPointMathLib.expWad(uWad); // ratioWad
        return uint256(fWad) * (RAY / WAD);           // RAY-scaled
    }

    /// @dev Expected `getRateByTenor(T)` given continuously-compounded `r` (WAD).
    ///      `(exp(r · T / Y) − 1) · Y / T`
    function _expectedTenorRate(int256 rWad, uint256 tenor) internal pure returns (int256) {
        int256 uWad = (rWad * int256(tenor)) / int256(Y);
        int256 fWad = FixedPointMathLib.expWad(uWad);
        return ((fWad - int256(WAD)) * int256(Y)) / int256(tenor);
    }

    // --------------------------------------------------------------------
    // Tests
    // --------------------------------------------------------------------

    function test_bootstrap_invalid_until_first_poke() public {
        AaveIndexBaseRateV1 o = _deployNoFloor();
        // Constructor sets prev == curr → not bootstrapped.
        (, bool ok) = o.getRateByTenor(30 days);
        assertFalse(ok, "should be invalid pre-poke");
    }

    function test_realized_twar_matches_lnWad() public {
        // 5% continuously-compounded over the window.
        int256 R = 5e16;
        uint256 idx1 = _ratioRay(R);

        AaveIndexBaseRateV1 o = _deployNoFloor();

        // Move to t0 + W, set the live index, poke. After this:
        //   prev = (t0, RAY), curr = (t0 + W, idx1)
        //   target = (t0 + W) − W = t0 == prev.timestamp → historicalIdx = RAY
        vm.warp(SETUP_TIME + W);
        src.setCumulativeIndex(idx1);
        o.poke();

        // getRateByTenor(W) returns the simple-annualized rate at tenor W:
        //   (exp(R · W / Y) − 1) · Y / W = (ratio − 1) · Y / W
        // This is the "self-consistency" property of the lnWad/expWad pair.
        (int256 rateW, bool ok) = o.getRateByTenor(W);
        assertTrue(ok, "valid after poke");

        uint256 ratioWad = idx1 / (RAY / WAD);
        int256 expectedW = int256(((ratioWad - WAD) * Y) / W);
        assertApproxEqAbs(rateW, expectedW, 1e10, "tenor-W self-consistency");
    }

    function test_tenor_bump_matches_pure_exp() public {
        // Exercise convexity at multiple tenors. Use a high-ish rate so the
        // linearization-vs-ln difference would be measurable under the old code.
        int256 R = 30e16; // 30% APR (continuously compounded)
        uint256 idx1 = _ratioRay(R);

        AaveIndexBaseRateV1 o = _deployNoFloor();

        vm.warp(SETUP_TIME + W);
        src.setCumulativeIndex(idx1);
        o.poke();

        uint256[5] memory tenors = [uint256(7 days), 14 days, 30 days, 60 days, 90 days];
        for (uint256 i; i < tenors.length; i++) {
            (int256 actual, bool ok) = o.getRateByTenor(tenors[i]);
            assertTrue(ok, "valid");
            int256 expected = _expectedTenorRate(R, tenors[i]);
            assertApproxEqAbs(actual, expected, 1e10, "tenor bump matches exp form");
        }
    }

    /// @dev Overflow hardening for the tenor bound (review follow-up to L-10). A tenor large
    ///      enough to overflow the rate·tenor multiply (1e60) or wrap the uint->int cast
    ///      (type(uint256).max) must read invalid, never revert or return a garbage valid rate.
    function test_tenor_bump_overflowing_tenor_fails_closed() public {
        int256 R = 30e16;
        uint256 idx1 = _ratioRay(R);

        AaveIndexBaseRateV1 o = _deployNoFloor();
        vm.warp(SETUP_TIME + W);
        src.setCumulativeIndex(idx1);
        o.poke();

        (int256 r1, bool ok1) = o.getRateByTenor(type(uint256).max);
        assertFalse(ok1, "uint256-max tenor must read invalid, not wrap to a valid rate");
        assertEq(r1, 0, "invalid read returns zero rate");

        (int256 r2, bool ok2) = o.getRateByTenor(1e60);
        assertFalse(ok2, "multiply-overflowing tenor must read invalid, not revert");
        assertEq(r2, 0, "invalid read returns zero rate");
    }

    function test_floor_binds_when_R0_above_realized() public {
        int256 realizedR = 5e16;       // 5%
        uint256 r0Ray = 8e25;          // 8% in RAY (8e16 WAD * 1e9)
        uint256 idx1 = _ratioRay(realizedR);

        (AaveIndexBaseRateV1 o, , ) = _deployWithFloor(r0Ray);

        vm.warp(SETUP_TIME + W);
        src.setCumulativeIndex(idx1);
        o.poke();

        // Floor (8%) > realized (5%) → rawRate gets clamped to 8% before tenor bump.
        (int256 rate30, bool ok) = o.getRateByTenor(30 days);
        assertTrue(ok, "valid");
        int256 expected = _expectedTenorRate(int256(uint256(r0Ray) / 1e9), 30 days);
        assertApproxEqAbs(rate30, expected, 1e10, "floor binds at R0");
    }

    function test_floor_does_not_bind_when_R0_below_realized() public {
        int256 realizedR = 10e16; // 10%
        uint256 r0Ray = 3e25;     // 3% RAY — below realized
        uint256 idx1 = _ratioRay(realizedR);

        (AaveIndexBaseRateV1 o, , ) = _deployWithFloor(r0Ray);

        vm.warp(SETUP_TIME + W);
        src.setCumulativeIndex(idx1);
        o.poke();

        (int256 rate30, bool ok) = o.getRateByTenor(30 days);
        assertTrue(ok, "valid");
        int256 expected = _expectedTenorRate(realizedR, 30 days);
        assertApproxEqAbs(rate30, expected, 1e10, "floor does not bind below realized");
    }

    function test_liveness_invalid_when_keeper_falls_behind() public {
        int256 R = 5e16;
        uint256 idx1 = _ratioRay(R);

        AaveIndexBaseRateV1 o = _deployNoFloor();

        // First poke at t0 + W.
        vm.warp(SETUP_TIME + W);
        src.setCumulativeIndex(idx1);
        o.poke();

        // Read at t0 + 2W + 1 → target = curr.timestamp + 1, past the right endpoint.
        vm.warp(SETUP_TIME + 2 * W + 1);
        (, bool ok) = o.getRateByTenor(30 days);
        assertFalse(ok, "stale once keeper falls behind");
    }

    function test_floor_invalid_when_provider_reverts() public {
        int256 R = 5e16;
        uint256 idx1 = _ratioRay(R);

        (AaveIndexBaseRateV1 o, MockAaveDP dp, ) = _deployWithFloor(8e25);
        vm.warp(SETUP_TIME + W);
        src.setCumulativeIndex(idx1);
        o.poke();

        dp.setReverts(true);
        (, bool ok) = o.getRateByTenor(30 days);
        assertFalse(ok, "DP revert -> invalid");
    }

    function test_getRateByTenor_zero_returns_invalid() public {
        int256 R = 12e16;
        uint256 idx1 = _ratioRay(R);

        AaveIndexBaseRateV1 o = _deployNoFloor();
        vm.warp(SETUP_TIME + W);
        src.setCumulativeIndex(idx1);
        o.poke();

        (int256 rate, bool ok) = o.getRateByTenor(0);
        assertFalse(ok, "zero tenor must report invalid");
        assertEq(rate, 0, "zero tenor returns zero rate");
    }

    function test_getRates_zero_in_batch_returns_invalid() public {
        int256 R = 12e16;
        uint256 idx1 = _ratioRay(R);

        AaveIndexBaseRateV1 o = _deployNoFloor();
        vm.warp(SETUP_TIME + W);
        src.setCumulativeIndex(idx1);
        o.poke();

        uint256[] memory tenors = new uint256[](3);
        tenors[0] = 7 days;
        tenors[1] = 0;
        tenors[2] = 90 days;

        (int256[] memory rates, bool ok) = o.getRates(tenors);
        assertFalse(ok, "any zero in batch invalidates batch");
        for (uint256 i; i < rates.length; i++) {
            assertEq(rates[i], 0, "invalid batch must return fully-zeroed rates");
        }
    }

    function test_getRates_batches_match_single_calls() public {
        int256 R = 12e16;
        uint256 idx1 = _ratioRay(R);

        AaveIndexBaseRateV1 o = _deployNoFloor();
        vm.warp(SETUP_TIME + W);
        src.setCumulativeIndex(idx1);
        o.poke();

        uint256[] memory tenors = new uint256[](3);
        tenors[0] = 7 days;
        tenors[1] = 30 days;
        tenors[2] = 90 days;

        (int256[] memory batch, bool okBatch) = o.getRates(tenors);
        assertTrue(okBatch, "batch valid");

        for (uint256 i; i < tenors.length; i++) {
            (int256 single, bool okSingle) = o.getRateByTenor(tenors[i]);
            assertTrue(okSingle, "single valid");
            assertEq(batch[i], single, "batch matches single");
        }
    }
}
