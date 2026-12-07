// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import "forge-std/Test.sol";
import { MorphoBaseRateBlendV1 } from "../../contracts/dev/oracles/BaseRateAverageIndex/MorphoBaseRateBlendV1.sol";
import { RawMorphoBaseRateBlendV1 } from "../../contracts/dev/oracles/BaseRateAverageIndex/RawMorphoBaseRateBlendV1.sol";
import { MockMorpho, MockAdaptiveCurveIrm } from "./MorphoBaseRateV1.t.sol";
import { IMorphoBlue } from "../../contracts/v1.1/oracles/BaseRateAverageIndex/MorphoBaseRateV1.sol";
import { MockCumulativeOnlyOracle } from "../../contracts/mocks/MockCumulativeOnlyOracle.sol";
import { CumulativeIndexBorrowMorphoBlend } from "../../contracts/dev/oracles/cumulativeIndex/CumulativeIndexBorrowMorphoBlend.sol";
import { BlendMockMorpho } from "./CumulativeIndexBorrowMorphoBlend.t.sol";
import { Market as MMarket, MarketParams as MMarketParams } from "../../contracts/v1.1/oracles/cumulativeIndex/AbstractCumulativeIndexMorpho.sol";
import { IPokeable, ICumulativeRateOracle, IOracleMetadata, ITenorRateOracle, ICompoundedTenorQuote, ISharedRingBaseRate } from "../../contracts/interfaces/External.sol";
import { IERC165 } from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { FixedPointMathLib } from "solady/src/utils/FixedPointMathLib.sol";
import { OraclePokeLib } from "../../contracts/lib/OraclePokeLib.sol";
import { UpgradableTenorRateOracle } from "../../contracts/oracles/wrappers/UpgradableTenorRateOracle.sol";
import { Utils } from "../../contracts/lib/Utils.sol";
import { Types } from "../../contracts/interfaces/Types.sol";
import { Errors } from "../../contracts/lib/Errors.sol";

/// @notice Settable stand-in for the composite source: member topology + weights + index.
contract MockBlendSource {
    address public morpho;
    bytes32 public marketId0;
    bytes32 public marketId1;
    bytes32 public marketId2;
    uint256 internal _index;
    bool internal _valid;
    uint64[3] internal _weights;

    constructor(address _morpho, bytes32 id0, bytes32 id1, bytes32 id2) {
        morpho = _morpho;
        marketId0 = id0;
        marketId1 = id1;
        marketId2 = id2;
        _index = 1e27;
        _valid = true;
    }

    function setIndex(uint256 v, bool ok) external {
        _index = v;
        _valid = ok;
    }

    function setWeights(uint64 w0, uint64 w1, uint64 w2) external {
        _weights = [w0, w1, w2];
    }

    function memberState(uint256 i) external view returns (uint192 storedIndex, uint64 weightWad) {
        return (0, _weights[i]);
    }

    function getCumulativeIndex() external view returns (uint256, bool) {
        return (_index, _valid);
    }
}

/// @notice IRM satisfying both the composite's `borrowRateView` (adapter types) and the base
///         oracle's `rateAtTarget` — used by the real-composite integration test.
contract DualIrm {
    uint256 public rate;
    int256 public rat;

    function setRate(uint256 r) external {
        rate = r;
    }

    function setRateAtTarget(int256 r) external {
        rat = r;
    }

    function borrowRateView(MMarketParams memory, MMarket memory) external view returns (uint256) {
        return rate;
    }

    function rateAtTarget(bytes32) external view returns (int256) {
        return rat;
    }
}

/// @notice Exposes the internal tenor bump for direct pins; otherwise the real oracle.
contract MorphoBaseRateBlendV1BumpHarness is MorphoBaseRateBlendV1 {
    constructor(address s, uint256 w, uint256 sp, uint64 seedTs, uint192 seedIdx)
        MorphoBaseRateBlendV1(s, w, sp, seedTs, seedIdx, "bump harness")
    {}

    function applyTenorBump(uint256 ccWad, uint256 tenorSeconds) external pure returns (uint256, bool) {
        return _applyTenorBump(ccWad, tenorSeconds);
    }
}

contract MorphoBaseRateBlendV1Test is Test {
    uint256 internal constant WAD = 1e18;
    uint256 internal constant RAY = 1e27;
    uint256 internal constant Y = 365 days;
    uint256 internal constant W = 24 hours;
    uint256 internal constant SPACING = 4 hours; // 7 × 4h = 28h ≥ 24h
    uint256 internal constant SETUP_TIME = 1_700_000_000;

    bytes32 internal constant ID0 = bytes32(uint256(0xB0));
    bytes32 internal constant ID1 = bytes32(uint256(0xB1));
    bytes32 internal constant ID2 = bytes32(uint256(0xB2));

    uint64 internal constant W0 = uint64(0.5e18);
    uint64 internal constant W1 = uint64(0.3e18);
    uint64 internal constant W2 = uint64(0.2e18);

    int256 internal constant RPS0 = int256(5e16) / int256(Y); // ~5% CC per year
    int256 internal constant RPS1 = int256(8e16) / int256(Y);
    int256 internal constant RPS2 = int256(3e16) / int256(Y);

    MockMorpho internal morpho;
    MockAdaptiveCurveIrm internal irmA;
    MockAdaptiveCurveIrm internal irmB;
    MockAdaptiveCurveIrm internal irmC;
    MockBlendSource internal src;

    event Poked(uint256 timestamp, uint256 rayIndex, uint8 head, uint8 count, bool advanced);
    event IndexClamped(uint256 reported, uint256 floor);
    event MaxLiveGapUpdated(uint256 oldMaxLiveGapSec, uint256 newMaxLiveGapSec);

    function setUp() public {
        vm.warp(SETUP_TIME);
        morpho = new MockMorpho();
        irmA = new MockAdaptiveCurveIrm();
        irmB = new MockAdaptiveCurveIrm();
        irmC = new MockAdaptiveCurveIrm();
        irmA.setRate(ID0, RPS0);
        irmB.setRate(ID1, RPS1);
        irmC.setRate(ID2, RPS2);
        morpho.setIrm(ID0, address(irmA));
        morpho.setIrm(ID1, address(irmB));
        morpho.setIrm(ID2, address(irmC));
        // All members at exactly target utilization: projection is an identity on the
        // stored rate no matter how far tests warp (the neutralization trick from
        // MorphoBaseRateV1.t.sol). Projection tests override per market.
        _setUtilMarket(ID0, 0.9e18);
        _setUtilMarket(ID1, 0.9e18);
        _setUtilMarket(ID2, 0.9e18);
        src = new MockBlendSource(address(morpho), ID0, ID1, ID2);
        src.setWeights(W0, W1, W2);
    }

    // ── Helpers ──────────────────────────────────────────────────────────────

    function _setUtilMarket(bytes32 id, uint256 utilWad) internal {
        IMorphoBlue.Market memory m;
        m.totalSupplyAssets = 1_000_000e18;
        m.totalBorrowAssets = uint128((uint256(1_000_000e18) * utilWad) / WAD);
        m.lastUpdate = uint128(block.timestamp);
        morpho.setMarket(id, m);
    }

    function _deploy() internal returns (MorphoBaseRateBlendV1) {
        return new MorphoBaseRateBlendV1(
            address(src), W, SPACING, uint64(SETUP_TIME - W), uint192(RAY), "Morpho blend baseRate v1"
        );
    }

    /// @dev Current blended target CC from the live mock IRM rates and constant weights.
    function _blendedTargetCc() internal view returns (uint256) {
        uint256 acc = uint256(W0) * (uint256(irmA.rateAtTarget(ID0)) * Y)
            + uint256(W1) * (uint256(irmB.rateAtTarget(ID1)) * Y)
            + uint256(W2) * (uint256(irmC.rateAtTarget(ID2)) * Y);
        return acc / WAD;
    }

    /// @dev Set the live composite index for a desired spot CC. Exact-inverse only while
    ///      block.timestamp == SETUP_TIME (offset-0 interpolation → historicalIdx == RAY).
    function _setLiveForSpotCc(uint256 ccWad) internal {
        int256 uWad = (int256(ccWad) * int256(W)) / int256(Y);
        uint256 ratioWad = uint256(FixedPointMathLib.expWad(uWad));
        src.setIndex(ratioWad * (RAY / WAD), true);
    }

    /// @dev The spot CC the contract computes at SETUP_TIME for a given live index
    ///      (historicalIdx == RAY exactly at offset-0).
    function _expectedSpotCc(uint256 liveIdx) internal pure returns (uint256) {
        uint256 ratioWad = (liveIdx * WAD) / RAY;
        return uint256((FixedPointMathLib.lnWad(int256(ratioWad)) * int256(Y)) / int256(W));
    }

    // Independent reimplementation ladder (mirrors MorphoBaseRateV1.t.sol conventions).
    function _expectedW(uint256 tenorSeconds) internal pure returns (uint256) {
        int256 lambdaT = (int256(50e18) / int256(Y)) * int256(tenorSeconds);
        int256 expNeg = FixedPointMathLib.expWad(-lambdaT);
        return uint256(((int256(WAD) - expNeg) * int256(WAD)) / lambdaT);
    }

    function _tenorBump(uint256 ccWad, uint256 tenorSeconds) internal pure returns (uint256) {
        int256 uWad = (int256(ccWad) * int256(tenorSeconds)) / int256(Y);
        int256 fWad = FixedPointMathLib.expWad(uWad);
        return uint256(((fWad - int256(WAD)) * int256(Y)) / int256(tenorSeconds));
    }

    /// @dev Full-pipeline replica: blend, clamp to targetCc·[1/4, 4], tenor-bump.
    function _expectedQuote(uint256 spotCc, uint256 targetCc, uint256 tenorSeconds) internal pure returns (uint256) {
        uint256 w = _expectedW(tenorSeconds);
        uint256 ccBlend = (w * spotCc + (WAD - w) * targetCc) / WAD;
        uint256 lower = targetCc / 4;
        uint256 upper = targetCc * 4;
        if (ccBlend < lower) ccBlend = lower;
        if (ccBlend > upper) ccBlend = upper;
        return _tenorBump(ccBlend, tenorSeconds);
    }

    /// @dev Ground-truth AdaptiveCurve endRateAtTarget — mirrors the canonical law.
    function _projRate(int256 startRps, uint256 utilWad, uint256 elapsed) internal pure returns (int256) {
        uint256 norm = utilWad > 0.9e18 ? WAD - 0.9e18 : 0.9e18;
        int256 err = ((int256(utilWad) - int256(0.9e18)) * int256(WAD)) / int256(norm);
        int256 speed = ((int256(50e18) / int256(Y)) * err) / int256(WAD);
        int256 la = speed * int256(elapsed);
        if (la > 90e18) la = 90e18;
        else if (la < -90e18) la = -90e18;
        int256 p = (startRps * FixedPointMathLib.expWad(la)) / int256(WAD);
        int256 minR = int256(0.001e18) / int256(Y);
        int256 maxR = int256(2e18) / int256(Y);
        if (p < minR) p = minR;
        else if (p > maxR) p = maxR;
        return p;
    }

    // ── Constructor ──────────────────────────────────────────────────────────

    function test_constructor_rejects_zero_source() public {
        vm.expectRevert(MorphoBaseRateBlendV1.ZeroAddress.selector);
        new MorphoBaseRateBlendV1(address(0), W, SPACING, uint64(SETUP_TIME - W), uint192(RAY), "x");
    }

    function test_constructor_rejects_wrong_type_source() public {
        // A single-market source has no member-topology surface — derivation reverts.
        MockCumulativeOnlyOracle single = new MockCumulativeOnlyOracle();
        vm.expectRevert();
        new MorphoBaseRateBlendV1(address(single), W, SPACING, uint64(SETUP_TIME - W), uint192(RAY), "x");
    }

    function test_constructor_member_irm_zero_reverts() public {
        morpho.setIrm(ID1, address(0)); // falls back to defaultIrm == address(0)
        vm.expectRevert(abi.encodeWithSelector(MorphoBaseRateBlendV1.MemberIrmZero.selector, 1));
        _deploy();
    }

    function test_constructor_member_cold_start_reverts_even_at_weight_zero() public {
        // Strictness pin: a weight-0 (sidelined) member's cold IRM still rejects the deploy.
        src.setWeights(uint64(0.7e18), uint64(0.3e18), 0);
        irmC.setRate(ID2, 0);
        vm.expectRevert(abi.encodeWithSelector(MorphoBaseRateBlendV1.MemberIrmColdStart.selector, 2));
        _deploy();
    }

    function test_constructor_member_negative_rate_reverts() public {
        irmA.setRate(ID0, -1);
        vm.expectRevert(abi.encodeWithSelector(MorphoBaseRateBlendV1.MemberIrmColdStart.selector, 0));
        _deploy();
    }

    function test_constructor_reverting_member_irm_bubbles() public {
        irmB.setShouldRevert(true);
        vm.expectRevert("irm revert");
        _deploy();
    }

    function test_constructor_derives_bindings_from_source() public {
        MorphoBaseRateBlendV1 o = _deploy();
        assertEq(address(o.blendSource()), address(src), "blend source bound");
        assertEq(address(o.morpho()), address(morpho), "morpho derived");
        assertEq(o.marketId0(), ID0, "id0 derived");
        assertEq(o.marketId1(), ID1, "id1 derived");
        assertEq(o.marketId2(), ID2, "id2 derived");
        assertEq(address(o.irm0()), address(irmA), "irm0 resolved");
        assertEq(address(o.irm1()), address(irmB), "irm1 resolved");
        assertEq(address(o.irm2()), address(irmC), "irm2 resolved");
    }

    function test_constructor_source_invalid_or_overflowing_seed_read() public {
        src.setIndex(0, false);
        vm.expectRevert(MorphoBaseRateBlendV1.SourceInvalid.selector);
        _deploy();

        src.setIndex(uint256(type(uint192).max) + 1, true);
        vm.expectRevert(MorphoBaseRateBlendV1.IndexOverflow.selector);
        _deploy();
    }

    function test_constructor_window_spacing_and_seed_validations() public {
        vm.expectRevert(MorphoBaseRateBlendV1.ZeroInterval.selector);
        new MorphoBaseRateBlendV1(address(src), 0, SPACING, uint64(SETUP_TIME - W), uint192(RAY), "x");
        vm.expectRevert(MorphoBaseRateBlendV1.ZeroInterval.selector);
        new MorphoBaseRateBlendV1(address(src), W, 0, uint64(SETUP_TIME - W), uint192(RAY), "x");
        // Retention: spacing·(N−1) < window.
        vm.expectRevert(MorphoBaseRateBlendV1.InvalidSpacing.selector);
        new MorphoBaseRateBlendV1(address(src), W, W / 8, uint64(SETUP_TIME - W), uint192(RAY), "x");
        // Spacing above the freshness-gap cap (2W).
        vm.expectRevert(MorphoBaseRateBlendV1.InvalidSpacing.selector);
        new MorphoBaseRateBlendV1(address(src), W, 2 * W + 1, uint64(SETUP_TIME - W), uint192(RAY), "x");
        // Seed bounds.
        vm.expectRevert(MorphoBaseRateBlendV1.InvalidSeed.selector);
        new MorphoBaseRateBlendV1(address(src), W, SPACING, 0, uint192(RAY), "x");
        vm.expectRevert(MorphoBaseRateBlendV1.InvalidSeed.selector);
        new MorphoBaseRateBlendV1(address(src), W, SPACING, uint64(SETUP_TIME - W + 1), uint192(RAY), "x");
        vm.expectRevert(MorphoBaseRateBlendV1.InvalidSeed.selector);
        new MorphoBaseRateBlendV1(address(src), W, SPACING, uint64(SETUP_TIME - 2 * W - 1), uint192(RAY), "x");
        vm.expectRevert(MorphoBaseRateBlendV1.InvalidSeed.selector);
        new MorphoBaseRateBlendV1(address(src), W, SPACING, uint64(SETUP_TIME - W), 0, "x");
        vm.expectRevert(MorphoBaseRateBlendV1.InvalidSeed.selector);
        new MorphoBaseRateBlendV1(address(src), W, SPACING, uint64(SETUP_TIME - W), uint192(RAY + 1), "x");
    }

    function test_constructor_initializes_storage() public {
        MorphoBaseRateBlendV1 o = _deploy();
        (uint64 ts0, uint192 ray0) = o.observations(0);
        (uint64 ts1, uint192 ray1) = o.observations(1);
        assertEq(ts0, uint64(SETUP_TIME - W), "seed slot ts");
        assertEq(ray0, uint192(RAY), "seed slot index");
        assertEq(ts1, uint64(SETUP_TIME), "head slot ts");
        assertEq(ray1, uint192(RAY), "head slot index");
        assertEq(o.head(), 1, "head");
        assertEq(o.count(), 2, "count");
        assertEq(o.lastAdvanceTimestamp(), uint64(SETUP_TIME), "lastAdvance");
        assertEq(o.maxLiveGapSec(), W, "initial gap = window");
        assertEq(o.maxLiveGapSecCap(), 2 * W, "gap cap = 2 windows");
        assertEq(o.decimals(), 18, "decimals");
    }

    // ── Blended target leg ───────────────────────────────────────────────────

    function test_blended_target_exact_weighted_sum_in_pipeline() public {
        MorphoBaseRateBlendV1 o = _deploy();
        _setLiveForSpotCc(10e16); // ~10% CC spot
        (uint256 liveIdx, ) = src.getCumulativeIndex();
        uint256 expected = _expectedQuote(_expectedSpotCc(liveIdx), _blendedTargetCc(), 30 days);
        (int256 actual, bool ok) = o.getRateByTenor(30 days);
        assertTrue(ok, "valid quote");
        assertEq(uint256(actual), expected, "pipeline quote matches weighted-sum target replica exactly");
    }

    function test_blended_target_weight_zero_member_skipped_before_calls() public {
        src.setWeights(uint64(0.7e18), uint64(0.3e18), 0);
        MorphoBaseRateBlendV1 o = _deploy();
        irmC.setShouldRevert(true);
        (, bool ok) = o.getRateByTenor(30 days);
        assertTrue(ok, "weight-0 member's dead IRM must not be queried");

        // Re-weight the member: now its IRM failure fails the read closed.
        src.setWeights(uint64(0.6e18), uint64(0.3e18), uint64(0.1e18));
        (int256 rate, bool ok2) = o.getRateByTenor(30 days);
        assertEq(rate, 0);
        assertFalse(ok2, "weighted member's dead IRM fails closed");
    }

    function test_blended_target_member_failures_fail_all_views_closed() public {
        MorphoBaseRateBlendV1 o = _deploy();
        RawMorphoBaseRateBlendV1 raw = new RawMorphoBaseRateBlendV1(o);
        irmB.setShouldRevert(true);

        (, bool ok1) = o.getRateByTenor(30 days);
        assertFalse(ok1, "getRateByTenor fails closed");
        uint256[] memory tenors = new uint256[](2);
        tenors[0] = 7 days;
        tenors[1] = 30 days;
        (, bool ok2) = o.getRates(tenors);
        assertFalse(ok2, "getRates fails closed");
        (, bool ok3) = o.blendedCcForTenor(30 days);
        assertFalse(ok3, "blendedCcForTenor fails closed");
        (, bool ok4) = raw.getRateByTenor(30 days);
        assertFalse(ok4, "raw twin fails closed");
    }

    function test_blended_target_rps_zero_or_negative_invalid() public {
        MorphoBaseRateBlendV1 o = _deploy();
        irmB.setRate(ID1, 0);
        (, bool ok) = o.getRateByTenor(30 days);
        assertFalse(ok, "zero rateAtTarget fails closed");
        irmB.setRate(ID1, -5);
        (, ok) = o.getRateByTenor(30 days);
        assertFalse(ok, "negative rateAtTarget fails closed");
    }

    function test_blended_target_huge_rps_fails_closed_pre_multiply() public {
        MorphoBaseRateBlendV1 o = _deploy();
        irmC.setRate(ID2, 1e12); // > 90e18/4/YEAR ≈ 7.13e11
        (, bool ok) = o.getRateByTenor(30 days);
        assertFalse(ok, "out-of-spec member rate fails closed before the projection multiply");
    }

    function test_blended_target_member_lastUpdate_zero_invalid() public {
        MorphoBaseRateBlendV1 o = _deploy();
        IMorphoBlue.Market memory empty;
        morpho.setMarket(ID1, empty);
        (, bool ok) = o.getRateByTenor(30 days);
        assertFalse(ok, "weighted member with uninitialized market fails closed");
    }

    function test_blended_target_per_member_projection_divergence() public {
        MorphoBaseRateBlendV1 o = _deploy();
        _setUtilMarket(ID0, 1e18); // 100% — target rises
        _setUtilMarket(ID1, 0.5e18); // 50% — target decays
        _setUtilMarket(ID2, 0.9e18); // at target — identity
        vm.warp(SETUP_TIME + 12 hours);

        uint256 expectedTarget = (
            uint256(W0) * (uint256(_projRate(RPS0, 1e18, 12 hours)) * Y)
            + uint256(W1) * (uint256(_projRate(RPS1, 0.5e18, 12 hours)) * Y)
            + uint256(W2) * (uint256(_projRate(RPS2, 0.9e18, 12 hours)) * Y)
        ) / WAD;
        // Live index untouched (== RAY) ⇒ spot leg reads exactly 0 at the interpolated
        // boundary; use a long tenor so the lower clamp does not bind.
        uint256 expected = _expectedQuote(0, expectedTarget, 90 days);
        (int256 actual, bool ok) = o.getRateByTenor(90 days);
        assertTrue(ok);
        assertEq(uint256(actual), expected, "per-member projected targets blend exactly");
        assertGt(
            uint256(_projRate(RPS0, 1e18, 12 hours)),
            uint256(RPS0),
            "positive-control: over-target member projected upward"
        );
    }

    function test_blended_target_weights_below_wad_understate_documented() public {
        // The oracle trusts the composite's Σw == WAD invariant; a mock source violating it
        // proportionally understates the target. Documents the reliance.
        src.setWeights(uint64(0.5e18), uint64(0.3e18), 0);
        MorphoBaseRateBlendV1 o = _deploy();
        uint256 partialTarget = (
            uint256(W0) * (uint256(RPS0) * Y) + uint256(W1) * (uint256(RPS1) * Y)
        ) / WAD;
        uint256 expected = _expectedQuote(0, partialTarget, 90 days);
        (int256 actual, bool ok) = o.getRateByTenor(90 days);
        assertTrue(ok);
        assertEq(uint256(actual), expected, "0.8-weighted sum passes through undefended");
    }

    function test_clamp_anchored_to_blended_target_upper() public {
        MorphoBaseRateBlendV1 o = _deploy();
        _setLiveForSpotCc(50e16); // extreme spot → blend exceeds 4·target at short tenor
        uint256 expected = _tenorBump(_blendedTargetCc() * 4, 7 days);
        (int256 actual, bool ok) = o.getRateByTenor(7 days);
        assertTrue(ok);
        assertEq(uint256(actual), expected, "clamped to blendedTargetCc*C, then bumped");
    }

    function test_clamp_anchored_to_blended_target_lower() public {
        MorphoBaseRateBlendV1 o = _deploy();
        // Flat composite (live == RAY): spot == 0; short tenor → lower clamp binds.
        uint256 expected = _tenorBump(_blendedTargetCc() / 4, 1 days);
        (int256 actual, bool ok) = o.getRateByTenor(1 days);
        assertTrue(ok);
        assertEq(uint256(actual), expected, "clamped to blendedTargetCc/C, then bumped");
    }

    function test_blended_target_rps_at_pre_multiply_bound_boundary() public {
        MorphoBaseRateBlendV1 o = _deploy();
        int256 bound = int256(uint256(90e18) / 4 / Y); // MAX_EXP_INPUT_WAD / C / YEAR
        irmC.setRate(ID2, bound);
        (, bool okAt) = o.getRateByTenor(30 days);
        assertTrue(okAt, "rate exactly at the pre-multiply bound is accepted");
        irmC.setRate(ID2, bound + 1);
        (, bool okAbove) = o.getRateByTenor(30 days);
        assertFalse(okAbove, "one wei above the bound fails closed");
    }

    function test_blended_target_dust_weights_fail_closed_not_panic() public {
        // Hostile-source PoC from review: weights summing to a few wei make the blended
        // target land in [1, C), whose clamp floor truncates to zero and would have
        // reached _applyTenorBump's division. Must fail closed, not Panic.
        src.setWeights(40, 0, 0); // acc = 40 * (rps0*Y) ~= 2e18 → blended == 2 < CURVE_STEEPNESS
        MorphoBaseRateBlendV1 o = _deploy();
        (int256 rate, bool ok) = o.getRateByTenor(1 days);
        assertEq(rate, 0);
        assertFalse(ok, "dust-weight blended target fails closed below CURVE_STEEPNESS");
    }

    function test_blended_target_projection_clamps_to_min_and_max_in_blend() public {
        MorphoBaseRateBlendV1 o = _deploy();
        int256 minR = int256(0.001e18) / int256(Y);
        int256 maxR = int256(2e18) / int256(Y);
        irmA.setRate(ID0, maxR / 2);
        irmB.setRate(ID1, minR * 2);
        _setUtilMarket(ID0, 1e18); // err = +1 → projection amplifies toward MAX
        _setUtilMarket(ID1, 0); // err = -1 → projection decays toward MIN
        _setUtilMarket(ID2, 0.9e18); // identity

        // 6 days at ±max error saturates both clamps (e^(50*6/365) ≈ 2.27x). Poke every
        // SPACING so the ring keeps a live left anchor across the warp.
        uint256 steps = 6 days / SPACING;
        for (uint256 i = 1; i <= steps; ++i) {
            vm.warp(SETUP_TIME + i * SPACING);
            o.poke();
        }

        uint256 expectedTarget = (
            uint256(W0) * (uint256(maxR) * Y) + uint256(W1) * (uint256(minR) * Y) + uint256(W2) * (uint256(RPS2) * Y)
        ) / WAD;
        // Static index → spot == 0; long tenor keeps the lower clamp from binding.
        uint256 expected = _expectedQuote(0, expectedTarget, 90 days);
        (int256 actual, bool ok) = o.getRateByTenor(90 days);
        assertTrue(ok);
        assertEq(uint256(actual), expected, "MIN- and MAX-clamped member projections blend exactly");
    }

    function test_getRates_mixed_invalid_tenor_fails_whole_batch() public {
        MorphoBaseRateBlendV1 o = _deploy();
        uint256[] memory tenors = new uint256[](2);
        tenors[0] = 30 days;
        tenors[1] = 0;
        (, bool ok) = o.getRates(tenors);
        assertFalse(ok, "any invalid tenor invalidates the whole batch");
    }

    function test_blendedCcForTenor_tenor_gates() public {
        MorphoBaseRateBlendV1 o = _deploy();
        (, bool ok0) = o.blendedCcForTenor(0);
        assertFalse(ok0, "zero tenor invalid");
        (, bool okMax) = o.blendedCcForTenor(uint256(type(uint32).max) + 1);
        assertFalse(okMax, "above-max tenor invalid");
    }

    // ── Spot leg / poke / validity gates ─────────────────────────────────────

    function test_instant_validity_at_deploy() public {
        MorphoBaseRateBlendV1 o = _deploy();
        RawMorphoBaseRateBlendV1 raw = new RawMorphoBaseRateBlendV1(o);
        (, bool ok) = o.getRateByTenor(30 days);
        assertTrue(ok, "parent valid from the deploy block");
        (, bool okRaw) = raw.getRateByTenor(30 days);
        assertTrue(okRaw, "raw twin valid from the deploy block");
    }

    function test_tenor_gates() public {
        MorphoBaseRateBlendV1 o = _deploy();
        (, bool ok0) = o.getRateByTenor(0);
        assertFalse(ok0, "zero tenor invalid");
        (, bool okMax) = o.getRateByTenor(uint256(type(uint32).max) + 1);
        assertFalse(okMax, "above-max tenor invalid");
    }

    function test_poke_advance_sameBlock_and_tooEarly() public {
        MorphoBaseRateBlendV1 o = _deploy();
        vm.warp(SETUP_TIME + 1);
        vm.expectRevert(MorphoBaseRateBlendV1.TooEarly.selector);
        o.poke();

        vm.warp(SETUP_TIME + SPACING);
        src.setIndex(RAY + 1e21, true);
        vm.expectEmit(true, true, true, true);
        emit Poked(SETUP_TIME + SPACING, RAY + 1e21, 2, 3, true);
        o.poke();
        assertEq(o.head(), 2, "advanced head");

        src.setIndex(RAY + 2e21, true);
        o.poke(); // same-block dedup replaces head in place
        (, uint192 ray) = o.observations(2);
        assertEq(uint256(ray), RAY + 2e21, "same-block poke refreshed head");
        assertEq(o.head(), 2, "no extra advance");
    }

    function test_poke_clamps_non_monotone_source_and_fails_on_invalid() public {
        MorphoBaseRateBlendV1 o = _deploy();
        vm.warp(SETUP_TIME + SPACING);
        src.setIndex(RAY - 100, true);
        vm.expectEmit(true, true, true, true);
        emit IndexClamped(RAY - 100, RAY);
        o.poke();
        (, uint192 ray) = o.observations(2);
        assertEq(uint256(ray), RAY, "sub-wei dip ratcheted up");

        vm.warp(SETUP_TIME + 2 * SPACING);
        src.setIndex(0, false);
        vm.expectRevert(MorphoBaseRateBlendV1.SourceInvalid.selector);
        o.poke();
    }

    function test_rollback_guard_and_sub_tolerance_dip() public {
        MorphoBaseRateBlendV1 o = _deploy();
        src.setIndex(RAY / 2, true); // material drop vs high-water RAY
        (, bool ok) = o.getRateByTenor(30 days);
        assertFalse(ok, "beyond-tolerance rollback fails closed");

        src.setIndex(RAY - 100, true); // sub-tolerance dip (tolerance = 1e-6 relative)
        (, bool ok2) = o.getRateByTenor(30 days);
        assertTrue(ok2, "sub-tolerance dip clamps up and stays valid");
    }

    function test_left_anchor_staleness_gate_and_admin_cap() public {
        MorphoBaseRateBlendV1 o = _deploy();
        vm.warp(SETUP_TIME + 2 * W); // gap == W == maxLiveGapSec — boundary, still valid
        (, bool okAtGap) = o.getRateByTenor(30 days);
        assertTrue(okAtGap, "gap at bound valid");
        vm.warp(SETUP_TIME + 2 * W + 1);
        (, bool okPast) = o.getRateByTenor(30 days);
        assertFalse(okPast, "gap past bound invalid");

        vm.expectEmit(true, true, true, true);
        emit MaxLiveGapUpdated(W, 2 * W);
        o.setMaxLiveGapSec(2 * W);
        // Widening alone no longer re-validates this read: its chord (2W + 1) exceeds the
        // chord-width cap. Recovery takes a poke plus one window from the fresh anchor.
        (, bool okWidened) = o.getRateByTenor(30 days);
        assertFalse(okWidened, "chord cap holds regardless of the widened gate");
        o.poke();
        vm.warp(block.timestamp + W);
        (, bool okRecovered) = o.getRateByTenor(30 days);
        assertTrue(okRecovered, "recovery poke plus one window restores validity");

        vm.expectRevert(MorphoBaseRateBlendV1.MaxLiveGapTooLarge.selector);
        o.setMaxLiveGapSec(2 * W + 1);

        vm.prank(makeAddr("rando"));
        vm.expectRevert();
        o.setMaxLiveGapSec(W);
    }

    function test_poke_rejects_live_index_overflow() public {
        MorphoBaseRateBlendV1 o = _deploy();
        vm.warp(SETUP_TIME + SPACING);
        src.setIndex(uint256(type(uint192).max) + 1, true);
        vm.expectRevert(MorphoBaseRateBlendV1.IndexOverflow.selector);
        o.poke();
    }

    function test_poke_gasUnderOraclePokeLimit() public {
        // The blend base poke is the heaviest in the family (composite 3-member read +
        // ring write); pin it under OraclePokeLib's forwarded budget. Mock-based — a
        // mainnet-fork measurement remains the deploy-checklist item.
        MorphoBaseRateBlendV1 o = _deploy();
        vm.warp(SETUP_TIME + SPACING);
        uint256 g = gasleft();
        o.poke();
        uint256 used = g - gasleft();
        assertLt(used, OraclePokeLib.POKE_GAS_LIMIT, "poke must fit OraclePokeLib's forwarded gas");
    }

    function test_chord_width_capped_at_two_windows_under_widened_gap() public {
        // Mirror of the MorphoBaseRateV1 chord-cap pins: with maxLiveGapSec widened to its
        // cap, a 2.5W chord (stored-right after a recovery poke, or live-fallback without
        // one) must be rejected; exactly 2W passes.
        MorphoBaseRateBlendV1 o = _deploy();
        o.setMaxLiveGapSec(2 * W);
        vm.warp(SETUP_TIME + (5 * W) / 2);
        (, bool okFallback) = o.getRateByTenor(30 days);
        assertFalse(okFallback, "live-fallback chord above 2W rejected");
        o.poke();
        (, bool okStored) = o.getRateByTenor(30 days);
        assertFalse(okStored, "stored-right chord above 2W rejected");
    }

    function test_chord_width_at_exactly_two_windows_still_valid() public {
        MorphoBaseRateBlendV1 o = _deploy();
        o.setMaxLiveGapSec(2 * W);
        vm.warp(SETUP_TIME + 2 * W);
        o.poke();
        (, bool ok) = o.getRateByTenor(30 days);
        assertTrue(ok, "chord at exactly 2W passes the cap (boundary no-op)");
    }

    // ── Raw twin ─────────────────────────────────────────────────────────────

    function test_raw_roundtrip_bit_exact_and_dominated() public {
        MorphoBaseRateBlendV1 o = _deploy();
        RawMorphoBaseRateBlendV1 raw = new RawMorphoBaseRateBlendV1(o);
        _setLiveForSpotCc(10e16);

        uint256[3] memory tenors = [uint256(7 days), 30 days, 90 days];
        for (uint256 i; i < 3; ++i) {
            (uint256 cc, bool okCc) = o.blendedCcForTenor(tenors[i]);
            (int256 rawRate, bool okRaw) = raw.getRateByTenor(tenors[i]);
            (int256 bumped, bool okBump) = o.getRateByTenor(tenors[i]);
            assertTrue(okCc && okRaw && okBump);
            assertEq(uint256(rawRate), cc, "raw quote IS the shared ccBlend");
            assertEq(uint256(bumped), _tenorBump(uint256(rawRate), tenors[i]), "bump(raw) reproduces bumped quote");
            assertLt(uint256(rawRate), uint256(bumped), "compounded dominates raw");
        }
    }

    function test_raw_getRates_matches_individual() public {
        MorphoBaseRateBlendV1 o = _deploy();
        RawMorphoBaseRateBlendV1 raw = new RawMorphoBaseRateBlendV1(o);
        uint256[] memory tenors = new uint256[](2);
        tenors[0] = 7 days;
        tenors[1] = 30 days;
        (int256[] memory rates, bool ok) = raw.getRates(tenors);
        assertTrue(ok);
        (int256 r0, ) = raw.getRateByTenor(7 days);
        (int256 r1, ) = raw.getRateByTenor(30 days);
        assertEq(rates[0], r0, "batch matches individual");
        assertEq(rates[1], r1, "batch matches individual");
    }

    function test_ring_identity_and_metadata() public {
        MorphoBaseRateBlendV1 o = _deploy();
        RawMorphoBaseRateBlendV1 raw = new RawMorphoBaseRateBlendV1(o);
        assertEq(o.baseRateRing(), address(o), "parent ring identity is itself");
        assertEq(raw.baseRateRing(), address(o), "raw ring identity is its parent");
        assertTrue(o.isCompoundedTenorQuote(), "parent advertises bumped quotes");
        assertFalse(raw.isCompoundedTenorQuote(), "raw advertises simple quotes");
        assertEq(raw.decimals(), 18, "raw forwards decimals");

        vm.expectRevert(RawMorphoBaseRateBlendV1.ZeroAddress.selector);
        new RawMorphoBaseRateBlendV1(MorphoBaseRateBlendV1(address(0)));
    }

    function test_erc165_sets_on_parent_and_raw() public {
        MorphoBaseRateBlendV1 o = _deploy();
        RawMorphoBaseRateBlendV1 raw = new RawMorphoBaseRateBlendV1(o);
        bytes4[5] memory ids = [
            type(IOracleMetadata).interfaceId,
            type(ITenorRateOracle).interfaceId,
            type(IPokeable).interfaceId,
            type(ICompoundedTenorQuote).interfaceId,
            type(ISharedRingBaseRate).interfaceId
        ];
        for (uint256 i; i < 5; ++i) {
            assertTrue(o.supportsInterface(ids[i]), "parent advertises interface");
            assertTrue(raw.supportsInterface(ids[i]), "raw advertises interface");
        }
        assertTrue(o.supportsInterface(type(IERC165).interfaceId), "parent IERC165");
    }

    function test_raw_poke_forwards_to_parent() public {
        MorphoBaseRateBlendV1 o = _deploy();
        RawMorphoBaseRateBlendV1 raw = new RawMorphoBaseRateBlendV1(o);
        vm.warp(SETUP_TIME + SPACING);
        raw.poke();
        assertEq(o.head(), 2, "raw.poke() advanced the parent ring");
    }

    function test_wrapped_pair_shared_ring_gate() public {
        MorphoBaseRateBlendV1 o = _deploy();
        RawMorphoBaseRateBlendV1 raw = new RawMorphoBaseRateBlendV1(o);
        UpgradableTenorRateOracle wFixed = new UpgradableTenorRateOracle(
            30 days, Types.RateConvention.Cumulative, address(o), address(this)
        );
        UpgradableTenorRateOracle wFloating = new UpgradableTenorRateOracle(
            30 days, Types.RateConvention.Cumulative, address(raw), address(this)
        );
        assertEq(wFixed.baseRateRing(), address(o), "fixed wrapper froze the parent ring");
        assertEq(wFloating.baseRateRing(), address(o), "floating wrapper froze the same ring");
        // E615 passes for the wrapped pair (and the bare pair).
        Utils.enforceSharedBaseRing(address(wFixed), address(wFloating));
        Utils.enforceSharedBaseRing(address(o), address(raw));

        // Miswiring a raw twin AGAINST A WRAPPER yields a divergent ring identity → E615.
        RawMorphoBaseRateBlendV1 miswired = new RawMorphoBaseRateBlendV1(
            MorphoBaseRateBlendV1(address(wFixed))
        );
        assertEq(miswired.baseRateRing(), address(wFixed), "miswired twin points at the wrapper");
        vm.expectRevert(Errors.E615.selector);
        Utils.enforceSharedBaseRing(address(wFixed), address(miswired));
    }

    function test_tenor_bump_floor_engages_and_pins_at_degenerate_tenor() public {
        // Replica of the MorphoBaseRateV1 pin: at T = 1s rounding amplification (YEAR/T per
        // wei) dominates the convexity margin (which rounds to zero below ~4.4%), so the
        // unfloored bump can land below the input CC rate. Sweep ~1% rates, require the dip
        // to actually occur, and pin the quote to max(unfloored, cc) throughout.
        MorphoBaseRateBlendV1BumpHarness h = new MorphoBaseRateBlendV1BumpHarness(
            address(src), W, SPACING, uint64(SETUP_TIME - W), uint192(RAY)
        );
        uint256 engaged;
        for (uint256 k; k < 64; ++k) {
            uint256 cc = 1e16 + k * 1_234_567;
            uint256 unfloored = _tenorBump(cc, 1);
            (uint256 bumped, bool ok) = h.applyTenorBump(cc, 1);
            assertTrue(ok);
            if (unfloored < cc) ++engaged;
            assertEq(bumped, unfloored > cc ? unfloored : cc, "quote == max(unfloored bump, cc)");
        }
        assertGt(engaged, 0, "positive control: the unfloored bump dips below cc for some inputs, so the floor is load-bearing");

        RawMorphoBaseRateBlendV1 raw = new RawMorphoBaseRateBlendV1(h);
        (int256 rawRate, bool okRaw) = raw.getRateByTenor(1);
        (int256 bumpedQuote, bool okBump) = h.getRateByTenor(1);
        assertTrue(okRaw && okBump, "degenerate tenor reads valid");
        assertGe(bumpedQuote, rawRate, "compounded >= raw at the degenerate-tenor boundary");
    }

    // ── Integration: real composite source ───────────────────────────────────

    BlendMockMorpho internal bm;
    DualIrm[3] internal dualIrms;
    uint256[3] internal rcBorrows = [uint256(270_000e18), 90_000e18, 18_000e18];
    uint256[3] internal rcRates = [uint256(1e9), 2e9, 3e9]; // per-second WAD borrow rates

    /// @dev Deploys a real composite at SETUP_TIME − W over three DualIrm members at exactly
    ///      90% utilization (projection identity for the target leg); caps 26%/6% do not
    ///      bind at these borrows. Leaves block.timestamp at the composite's deploy time.
    function _deployRealComposite() internal returns (CumulativeIndexBorrowMorphoBlend) {
        vm.warp(SETUP_TIME - W);
        bm = new BlendMockMorpho();
        bytes32[3] memory ids = [ID0, ID1, ID2];
        for (uint256 i; i < 3; ++i) {
            dualIrms[i] = new DualIrm();
            dualIrms[i].setRate(rcRates[i]);
            dualIrms[i].setRateAtTarget(int256((i + 4) * 1e16) / int256(Y)); // 4%/5%/6% CC
            bm.setMarket(ids[i], MMarket({
                totalSupplyAssets: uint128(rcBorrows[i] * 10 / 9),
                totalSupplyShares: uint128(rcBorrows[i] * 1e6),
                totalBorrowAssets: uint128(rcBorrows[i]),
                totalBorrowShares: uint128(rcBorrows[i] * 1e6),
                lastUpdate: uint128(block.timestamp),
                fee: 0
            }));
            bm.setMarketParams(ids[i], MMarketParams({
                loanToken: address(0xCAFE),
                collateralToken: address(0xBEEF),
                oracle: address(0xFADE),
                irm: address(dualIrms[i]),
                lltv: 0.8e18
            }));
        }
        return new CumulativeIndexBorrowMorphoBlend(address(bm), ID0, ID1, ID2, 1, 1e6, 0.26e18, 0.06e18, "composite");
    }

    /// @dev Member i's seed-time index (the composite's stored anchor) for the fixture above.
    function _rcSeedIndex(uint256 i) internal view returns (uint256) {
        return (rcBorrows[i] + 1) * 1e27 / (rcBorrows[i] * 1e6 + 1e6);
    }

    /// @dev Member i's index after projecting `elapsed` at its IRM's current rate (Morpho Taylor).
    function _rcProjectedIndex(uint256 i, uint256 elapsed) internal view returns (uint256) {
        uint256 b = rcBorrows[i];
        uint256 x = dualIrms[i].rate() * elapsed;
        uint256 second = x * x / 2 / WAD;
        uint256 taylor = x + second + second * x / 3 / WAD;
        uint256 projAssets = b + b * taylor / WAD;
        return (projAssets + 1) * 1e27 / (b * 1e6 + 1e6);
    }

    /// @dev Borrow-share weights over the healthy set, capped 26%/6%, member 0 the remainder.
    function _rcWeights(bool healthy2) internal view returns (uint256 w0, uint256 w1, uint256 w2) {
        uint256 total = rcBorrows[0] + rcBorrows[1] + (healthy2 ? rcBorrows[2] : 0);
        w1 = Math.min(Math.mulDiv(rcBorrows[1], WAD, total), 0.26e18);
        w2 = healthy2 ? Math.min(Math.mulDiv(rcBorrows[2], WAD, total), 0.06e18) : 0;
        w0 = WAD - w1 - w2;
    }

    /// @dev Σ wᵢ · rateAtTargetᵢ · Y / WAD at the given weights (90%-util identity projection).
    function _rcTargetCc(uint256 w0, uint256 w1, uint256 w2) internal view returns (uint256) {
        uint256 acc = w0 * (uint256(dualIrms[0].rat()) * Y)
            + w1 * (uint256(dualIrms[1].rat()) * Y)
            + w2 * (uint256(dualIrms[2].rat()) * Y);
        return acc / WAD;
    }

    function test_integration_real_composite_both_legs_exact() public {
        // Composite deployed one window before the base oracle; live borrow-rate accrual
        // drives the spot leg via the composite's Taylor projection.
        CumulativeIndexBorrowMorphoBlend composite = _deployRealComposite();
        vm.warp(SETUP_TIME); // one window later; members stale W, composite projects live
        MorphoBaseRateBlendV1 o = new MorphoBaseRateBlendV1(
            address(composite), W, SPACING, uint64(SETUP_TIME - W), uint192(RAY), "blend base (integration)"
        );
        RawMorphoBaseRateBlendV1 raw = new RawMorphoBaseRateBlendV1(o);

        // Expected spot: the composite's live level from independently projected member
        // growths at hand-computed weights, then ln-ratio over the window.
        (uint256 w0, uint256 w1, uint256 w2) = _rcWeights(true);
        uint256 acc = w0 * Math.mulDiv(_rcProjectedIndex(0, W), RAY, _rcSeedIndex(0))
            + w1 * Math.mulDiv(_rcProjectedIndex(1, W), RAY, _rcSeedIndex(1))
            + w2 * Math.mulDiv(_rcProjectedIndex(2, W), RAY, _rcSeedIndex(2));
        uint256 liveComposite = Math.mulDiv(RAY, acc, WAD * RAY);
        uint256 expectedSpot = _expectedSpotCc(liveComposite);
        uint256 expectedTarget = _rcTargetCc(w0, w1, w2);

        (int256 quote, bool ok) = o.getRateByTenor(30 days);
        assertTrue(ok, "integration quote valid");
        assertEq(uint256(quote), _expectedQuote(expectedSpot, expectedTarget, 30 days), "both legs exact vs replica");
        assertGt(expectedSpot, 0, "positive-control: spot leg realized nonzero accrual");

        (int256 rawQuote, ) = raw.getRateByTenor(30 days);
        (uint256 cc, ) = o.blendedCcForTenor(30 days);
        assertEq(uint256(rawQuote), cc, "raw reads the same ccBlend against the real composite");
        assertEq(uint256(quote), _tenorBump(cc, 30 days), "round-trip bit-exact against the real composite");
    }

    function test_integration_real_composite_member_exile_mid_window() public {
        // Member 2's borrow side winds down to dust mid-window with no composite poke. Both
        // legs must stay live: the spot leg credits the member growth 1, the target leg keeps
        // blending its IRM at the stale checkpoint weight until the composite's poke exiles
        // it, and the composite level is continuous across that poke.
        CumulativeIndexBorrowMorphoBlend composite = _deployRealComposite();
        // Slow member 2 so its uncredited window growth (w2 · (g2 − 1) ≈ 1.2e-7 of the level)
        // stays inside the base oracle's rollback tolerance once it exits.
        dualIrms[2].setRate(3e7);

        vm.warp(SETUP_TIME);
        MorphoBaseRateBlendV1 o = new MorphoBaseRateBlendV1(
            address(composite), W, SPACING, uint64(SETUP_TIME - W), uint192(RAY), "blend base (exile)"
        );
        RawMorphoBaseRateBlendV1 raw = new RawMorphoBaseRateBlendV1(o);

        (uint256 w0, uint256 w1, uint256 w2) = _rcWeights(true);
        uint256 g0 = Math.mulDiv(_rcProjectedIndex(0, W), RAY, _rcSeedIndex(0));
        uint256 g1 = Math.mulDiv(_rcProjectedIndex(1, W), RAY, _rcSeedIndex(1));
        uint256 g2 = Math.mulDiv(_rcProjectedIndex(2, W), RAY, _rcSeedIndex(2));
        uint256 liveHealthy = Math.mulDiv(RAY, w0 * g0 + w1 * g1 + w2 * g2, WAD * RAY);
        uint256 liveExile = Math.mulDiv(RAY, w0 * g0 + w1 * g1 + w2 * RAY, WAD * RAY);
        assertLt(liveExile, liveHealthy, "control: member 2 accrued over the window, so the growth-1 credit is observable");

        bm.setMarket(ID2, MMarket({
            totalSupplyAssets: 0,
            totalSupplyShares: 0,
            totalBorrowAssets: 0,
            totalBorrowShares: 0,
            lastUpdate: uint128(SETUP_TIME),
            fee: 0
        }));
        (, uint64 w2Stored) = composite.memberState(2);
        assertGt(w2Stored, 0, "control: still weighted, nothing has poked");

        (uint256 live, bool okC) = composite.getCumulativeIndex();
        assertTrue(okC, "composite valid through the wind-down");
        assertEq(live, liveExile, "member 2 credited growth 1 on the read");

        uint256 spot = _expectedSpotCc(liveExile);
        (int256 qStale, bool okS) = o.getRateByTenor(30 days);
        assertTrue(okS, "base quote valid with no poke having landed");
        assertEq(
            uint256(qStale),
            _expectedQuote(spot, _rcTargetCc(w0, w1, w2), 30 days),
            "target leg still blends member 2 at its stale weight; spot leg at growth 1"
        );
        (int256 rawStale, ) = raw.getRateByTenor(30 days);
        assertLe(rawStale, qStale, "raw <= compounded through the wind-down");

        // This oracle's own poke does not revert during the wind-down: same-block refresh,
        // with the sub-tolerance dip ratcheted up to the head's high-water.
        o.poke();
        (, uint192 headRay) = o.observations(o.head());
        assertEq(uint256(headRay), liveHealthy, "ring high-water kept across the dip");

        // The composite's poke exiles the member value-continuously; the target leg re-weights.
        composite.poke();
        (, uint64 w2After) = composite.memberState(2);
        assertEq(w2After, 0, "member 2 exiled");
        (uint256 liveAfter, ) = composite.getCumulativeIndex();
        assertEq(liveAfter, liveExile, "composite level continuous across the exile");

        (uint256 w0x, uint256 w1x, ) = _rcWeights(false);
        (int256 qExiled, bool okE) = o.getRateByTenor(30 days);
        assertTrue(okE, "base quote valid after the exile");
        assertEq(
            uint256(qExiled),
            _expectedQuote(spot, _rcTargetCc(w0x, w1x, 0), 30 days),
            "target leg drops member 2 at the re-sampled weights; spot leg unchanged"
        );
        assertNotEq(qExiled, qStale, "control: the re-weight moved the target leg");
        (int256 rawExiled, ) = raw.getRateByTenor(30 days);
        assertLe(rawExiled, qExiled, "raw <= compounded after the exile");
    }
}
