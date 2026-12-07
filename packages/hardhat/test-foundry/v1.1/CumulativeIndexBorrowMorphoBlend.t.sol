// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import "forge-std/Test.sol";
import { CumulativeIndexBorrowMorphoBlend } from "../../contracts/dev/oracles/cumulativeIndex/CumulativeIndexBorrowMorphoBlend.sol";
import { CumulativeIndexBorrowMorpho } from "../../contracts/v1.1/oracles/cumulativeIndex/CumulativeIndexBorrowMorpho.sol";
import { Market, MarketParams } from "../../contracts/v1.1/oracles/cumulativeIndex/AbstractCumulativeIndexMorpho.sol";
import { RateIndexLib } from "../../contracts/lib/RateIndexLib.sol";
import { OraclePokeLib } from "../../contracts/lib/OraclePokeLib.sol";
import { Errors } from "../../contracts/lib/Errors.sol";
import { Types } from "../../contracts/interfaces/Types.sol";
import { IPokeable, ICumulativeRateOracle, IOracleMetadata } from "../../contracts/interfaces/External.sol";
import { IERC165 } from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice Morpho mock with a PER-MARKET revert flag (the blend must distinguish one dead
///         member from a dead Morpho), typed against the adapter's own struct definitions.
contract BlendMockMorpho {
    mapping(bytes32 => Market) public markets;
    mapping(bytes32 => MarketParams) public marketParamsMap;
    mapping(bytes32 => bool) public revertsFor;

    function setMarket(bytes32 marketId, Market memory m) external {
        markets[marketId] = m;
    }

    function setMarketParams(bytes32 marketId, MarketParams memory p) external {
        marketParamsMap[marketId] = p;
    }

    function setRevertsFor(bytes32 marketId, bool r) external {
        revertsFor[marketId] = r;
    }

    function market(bytes32 id) external view returns (Market memory) {
        require(!revertsFor[id], "morpho down");
        return markets[id];
    }

    function idToMarketParams(bytes32 id) external view returns (MarketParams memory) {
        require(!revertsFor[id], "morpho down");
        return marketParamsMap[id];
    }
}

/// @notice IRM with a settable per-second WAD rate and a revert toggle.
contract BlendSettableIrm {
    uint256 public rate;
    bool public reverts;

    constructor(uint256 _rate) {
        rate = _rate;
    }

    function setRate(uint256 _rate) external {
        rate = _rate;
    }

    function setReverts(bool _reverts) external {
        reverts = _reverts;
    }

    function borrowRateView(MarketParams memory, Market memory) external view returns (uint256) {
        require(!reverts, "IRM down");
        return rate;
    }
}

/// @notice Thin harness that owns RateIndexLib storage, for end-to-end update() tests.
contract BlendRateIndexHarness {
    using RateIndexLib for RateIndexLib.RateIndex;

    RateIndexLib.RateIndex internal rateIndex;

    function initialize(address oracle, Types.RateConvention convention) external {
        rateIndex.initialize(oracle, convention);
    }

    function update(address oracle) external returns (uint256) {
        return rateIndex.update(oracle);
    }

    function getIndex(address oracle) external view returns (uint256) {
        return rateIndex.getIndex(oracle);
    }
}

/// @notice Harness exposing OraclePokeLib's live ERC-165 probe + gated poke path.
contract BlendPokeRegistryHarness {
    RateIndexLib.RateIndex internal rateIndex;

    function supportsPoke(address oracle) external view returns (bool) {
        return OraclePokeLib.supportsPoke(oracle);
    }

    function pokeVia(address oracle, uint32 minSpacingSec) external {
        OraclePokeLib.poke(rateIndex, oracle, minSpacingSec);
    }
}

contract CumulativeIndexBorrowMorphoBlendTest is Test {
    uint256 internal constant WAD = 1e18;
    uint256 internal constant RAY = 1e27;
    uint256 internal constant SETUP_TIME = 1_700_000_000;

    bytes32 internal constant ID0 = bytes32(uint256(1)); // deepest (cbBTC/USDC analogue)
    bytes32 internal constant ID1 = bytes32(uint256(2)); // wBTC/USDC analogue
    bytes32 internal constant ID2 = bytes32(uint256(3)); // wstETH/USDC analogue
    uint256 internal constant CAP1 = 0.26e18;
    uint256 internal constant CAP2 = 0.06e18;
    uint128 internal constant B0 = 302_000e18;
    uint128 internal constant B1 = 112_000e18;
    uint128 internal constant B2 = 24_000e18;
    uint256 internal constant R0 = 1e9; // per-second WAD rates (~3.2%/yr)
    uint256 internal constant R1 = 2e9;
    uint256 internal constant R2 = 3e9;

    BlendMockMorpho internal morpho;
    BlendSettableIrm internal irm0;
    BlendSettableIrm internal irm1;
    BlendSettableIrm internal irm2;
    CumulativeIndexBorrowMorphoBlend internal oracle;

    event IndexClamped(address indexed oracle, uint256 reported, uint256 floor);
    event Rebased(uint256 compositeC, uint256[3] liveIndices, uint64[3] weightsWad, uint256[3] borrowAssetsRaw);

    function setUp() public {
        vm.warp(SETUP_TIME);
        morpho = new BlendMockMorpho();
        irm0 = new BlendSettableIrm(R0);
        irm1 = new BlendSettableIrm(R1);
        irm2 = new BlendSettableIrm(R2);
        _setMember(ID0, B0, uint128(uint256(B0) * 1e6), address(irm0));
        _setMember(ID1, B1, uint128(uint256(B1) * 1e6), address(irm1));
        _setMember(ID2, B2, uint128(uint256(B2) * 1e6), address(irm2));
        oracle = _deploy(CAP1, CAP2);
    }

    // ── Helpers ──────────────────────────────────────────────────────────────

    function _deploy(uint256 c1, uint256 c2) internal returns (CumulativeIndexBorrowMorphoBlend) {
        return new CumulativeIndexBorrowMorphoBlend(address(morpho), ID0, ID1, ID2, 1, 1e6, c1, c2, "blend");
    }

    function _setMember(bytes32 id, uint128 borrowAssets, uint128 borrowShares, address irm_) internal {
        morpho.setMarket(id, Market({
            totalSupplyAssets: borrowAssets,
            totalSupplyShares: borrowShares,
            totalBorrowAssets: borrowAssets,
            totalBorrowShares: borrowShares,
            lastUpdate: uint128(block.timestamp),
            fee: 0
        }));
        morpho.setMarketParams(id, MarketParams({
            loanToken: address(0xCAFE),
            collateralToken: address(0xBEEF),
            oracle: address(0xFADE),
            irm: irm_,
            lltv: 0.8e18
        }));
    }

    /// @dev Replica of the adapter's projection + share-ratio math for hand-computed expectations.
    function _proj(uint256 assets, uint256 shares, uint256 rate, uint256 elapsed) internal pure returns (uint256) {
        if (elapsed > 0 && assets > 0) {
            uint256 x = rate * elapsed;
            uint256 second = x * x / 2 / WAD;
            uint256 taylor = x + second + second * x / 3 / WAD;
            assets += assets * taylor / WAD;
        }
        return (assets + 1) * 1e27 / (shares + 1e6);
    }

    /// @dev Seed-time index of a member set up via _setMember(id, b, b*1e6, ...).
    function _seedIndex(uint128 b) internal pure returns (uint256) {
        return (uint256(b) + 1) * 1e27 / (uint256(b) * 1e6 + 1e6);
    }

    function _honestWeights() internal pure returns (uint256 w0, uint256 w1, uint256 w2) {
        uint256 total = uint256(B0) + B1 + B2;
        w1 = Math.min(Math.mulDiv(B1, WAD, total), CAP1);
        w2 = Math.min(Math.mulDiv(B2, WAD, total), CAP2);
        w0 = WAD - w1 - w2;
    }

    function _weightOf(uint256 i) internal view returns (uint256) {
        (, uint64 w) = oracle.memberState(i);
        return w;
    }

    function _anchorOf(uint256 i) internal view returns (uint256) {
        (uint192 s, ) = oracle.memberState(i);
        return s;
    }

    // ── Constructor ──────────────────────────────────────────────────────────

    function test_constructor_zeroMorpho_reverts() public {
        vm.expectRevert(CumulativeIndexBorrowMorphoBlend.InvalidMorpho.selector);
        new CumulativeIndexBorrowMorphoBlend(address(0), ID0, ID1, ID2, 1, 1e6, CAP1, CAP2, "blend");
    }

    function test_constructor_zeroMarketId_reverts() public {
        vm.expectRevert(CumulativeIndexBorrowMorphoBlend.InvalidMarketId.selector);
        new CumulativeIndexBorrowMorphoBlend(address(morpho), ID0, bytes32(0), ID2, 1, 1e6, CAP1, CAP2, "blend");
    }

    function test_constructor_duplicateMarketId_reverts() public {
        vm.expectRevert(CumulativeIndexBorrowMorphoBlend.InvalidMarketId.selector);
        new CumulativeIndexBorrowMorphoBlend(address(morpho), ID0, ID1, ID1, 1, 1e6, CAP1, CAP2, "blend");
    }

    function test_constructor_capsSumGteWad_reverts() public {
        vm.expectRevert(CumulativeIndexBorrowMorphoBlend.InvalidCaps.selector);
        _deploy(0.6e18, 0.4e18);
    }

    function test_constructor_invalidFloors_reverts() public {
        vm.expectRevert(CumulativeIndexBorrowMorphoBlend.InvalidFloors.selector);
        new CumulativeIndexBorrowMorphoBlend(address(morpho), ID0, ID1, ID2, 0, 1e6, CAP1, CAP2, "blend");
        vm.expectRevert(CumulativeIndexBorrowMorphoBlend.InvalidFloors.selector);
        new CumulativeIndexBorrowMorphoBlend(address(morpho), ID0, ID1, ID2, 1, 1e6 - 1, CAP1, CAP2, "blend");
    }

    function test_constructor_memberBelowFloorAtSeed_reverts() public {
        _setMember(ID2, 0, 0, address(irm2));
        vm.expectRevert(abi.encodeWithSelector(CumulativeIndexBorrowMorphoBlend.SeedMemberInvalid.selector, 2));
        _deploy(CAP1, CAP2);
    }

    function test_constructor_memberUnreadableAtSeed_reverts() public {
        morpho.setRevertsFor(ID1, true);
        vm.expectRevert(abi.encodeWithSelector(CumulativeIndexBorrowMorphoBlend.SeedMemberInvalid.selector, 1));
        _deploy(CAP1, CAP2);
    }

    function test_constructor_mixedLoanTokens_reverts() public {
        morpho.setMarketParams(ID2, MarketParams({
            loanToken: address(0xD00D), // differs from the 0xCAFE the other members use
            collateralToken: address(0xBEEF),
            oracle: address(0xFADE),
            irm: address(irm2),
            lltv: 0.8e18
        }));
        vm.expectRevert(CumulativeIndexBorrowMorphoBlend.MixedLoanTokens.selector);
        _deploy(CAP1, CAP2);
    }

    function test_constructor_seedsCompositeAtRayWithCappedWeights() public view {
        assertEq(oracle.compositeLevel(), RAY, "seed composite is exactly 1e27");
        (uint256 w0, uint256 w1, uint256 w2) = _honestWeights();
        assertEq(_weightOf(0), w0, "member 0 weight is the exact remainder");
        assertEq(_weightOf(1), w1, "member 1 weight tracks borrow share (below cap)");
        assertEq(_weightOf(2), w2, "member 2 weight tracks borrow share (below cap)");
        assertEq(w0 + w1 + w2, WAD, "weights sum to WAD");
        assertEq(_anchorOf(0), _seedIndex(B0), "member 0 anchored at live index");
        assertEq(_anchorOf(1), _seedIndex(B1), "member 1 anchored at live index");
        assertEq(_anchorOf(2), _seedIndex(B2), "member 2 anchored at live index");
        assertEq(oracle.decimals(), 27, "decimals");
    }

    // ── Read ─────────────────────────────────────────────────────────────────

    function test_read_freshMarkets_returnsSeedLevel() public view {
        (uint256 level, bool ok) = oracle.getCumulativeIndex();
        assertTrue(ok, "seed-block read valid");
        assertEq(level, RAY, "seed-block read is exactly the seed composite");
    }

    function test_read_staleMembers_matchesHandComputedWeightedGrowth() public {
        vm.warp(SETUP_TIME + 1 hours);
        (uint256 w0, uint256 w1, uint256 w2) = _honestWeights();
        uint256 acc = w0 * Math.mulDiv(_proj(B0, uint256(B0) * 1e6, R0, 1 hours), RAY, _seedIndex(B0))
            + w1 * Math.mulDiv(_proj(B1, uint256(B1) * 1e6, R1, 1 hours), RAY, _seedIndex(B1))
            + w2 * Math.mulDiv(_proj(B2, uint256(B2) * 1e6, R2, 1 hours), RAY, _seedIndex(B2));
        uint256 expected = Math.mulDiv(RAY, acc, WAD * RAY);

        (uint256 level, bool ok) = oracle.getCumulativeIndex();
        assertTrue(ok, "stale read with working IRMs is valid");
        assertEq(level, expected, "live composite equals hand-computed weighted growth");
        assertGt(level, RAY, "composite accrued");
    }

    function test_read_weightedMemberIrmReverts_returnsInvalid() public {
        vm.warp(SETUP_TIME + 1 hours);
        irm1.setReverts(true);
        (uint256 level, bool ok) = oracle.getCumulativeIndex();
        assertEq(level, 0, "index must be 0 on member projection failure");
        assertFalse(ok, "weighted member with dead IRM fails the whole read closed");
    }

    function test_read_weightedMemberMarketReverts_returnsInvalid() public {
        morpho.setRevertsFor(ID2, true);
        (uint256 level, bool ok) = oracle.getCumulativeIndex();
        assertEq(level, 0);
        assertFalse(ok, "weighted member with reverting market() fails the read closed");
    }

    function test_read_weightedMemberBelowFloor_staysValidAtGrowthOne() public {
        vm.warp(SETUP_TIME + 1 hours);
        _setMember(ID2, 0, 0, address(irm2));

        (uint256 w0, uint256 w1, uint256 w2) = _honestWeights();
        assertGt(w2, 0, "control: the below-floor member still carries weight");
        uint256 acc = w0 * Math.mulDiv(_proj(B0, uint256(B0) * 1e6, R0, 1 hours), RAY, _seedIndex(B0))
            + w1 * Math.mulDiv(_proj(B1, uint256(B1) * 1e6, R1, 1 hours), RAY, _seedIndex(B1))
            + w2 * RAY;
        uint256 expected = Math.mulDiv(RAY, acc, WAD * RAY);

        (uint256 level, bool ok) = oracle.getCumulativeIndex();
        assertTrue(ok, "weighted below-floor member does not invalidate the read");
        assertEq(level, expected, "its interval is credited growth 1 on the read, as the poke will crystallize");
    }

    function test_read_member0BelowFloor_returnsInvalid() public {
        _setMember(ID0, 0, 0, address(irm0));
        (uint256 level, bool ok) = oracle.getCumulativeIndex();
        assertEq(level, 0);
        assertFalse(ok, "member 0 below floor fails the read closed: the uncapped anchor has no graceful exit");
    }

    function test_read_zeroIrmMember_staleStillValid() public {
        morpho.setMarketParams(ID1, MarketParams({
            loanToken: address(0xCAFE),
            collateralToken: address(0xBEEF),
            oracle: address(0xFADE),
            irm: address(0),
            lltv: 0.8e18
        }));
        vm.warp(SETUP_TIME + 1 hours);
        (uint256 level, bool ok) = oracle.getCumulativeIndex();
        assertTrue(ok, "no-IRM member is valid when stale (no accrual to compute)");
        assertGt(level, RAY, "other members still accrue");
    }

    function test_read_weightZeroMemberNeverQueried() public {
        // Exile member 2 (below floor at poke), then make its market revert: reads must
        // stay valid, proving weight-0 members are never queried.
        _setMember(ID2, 0, 0, address(irm2));
        oracle.poke();
        assertEq(_weightOf(2), 0, "member 2 exiled");

        morpho.setRevertsFor(ID2, true);
        vm.warp(block.timestamp + 1 hours);
        (uint256 level, bool ok) = oracle.getCumulativeIndex();
        assertTrue(ok, "read valid with exiled member's market reverting");
        assertGt(level, 0);
    }

    function test_read_sharesOnlyBelowFloor_growthOneThenExits() public {
        // The two floor conditions are independent: assets above minAssets but shares below
        // minShares must still read below-floor (growth 1, still valid) and exit at poke.
        _setMember(ID2, 1e18, 1e5, address(irm2));
        (uint256 level, bool ok) = oracle.getCumulativeIndex();
        assertTrue(ok, "shares-only floor breach does not invalidate the read");
        assertEq(level, RAY, "breached member at growth 1 alongside fresh members at growth 1");
        oracle.poke();
        assertEq(_weightOf(2), 0, "shares-only floor breach exits at poke");
    }

    function test_read_garbageIrmRate_panicsInsteadOfInvalid_parityQuirk() public {
        // Documented parity quirk shared with CumulativeIndexBorrowMorpho: checked math in
        // the try-success branch (Taylor x*x on an absurd IRM rate) Panics instead of
        // mapping to (0,false). Pinned so any future behavior change is deliberate.
        vm.warp(SETUP_TIME + 1 hours);
        irm1.setRate(2 ** 200);
        vm.expectRevert(stdError.arithmeticError);
        oracle.getCumulativeIndex();
    }

    // ── Poke: invariance & chaining ──────────────────────────────────────────

    function test_poke_emitsRebasedWithCurrentState() public {
        vm.warp(SETUP_TIME + 1 hours);
        (uint256 expectedLevel, ) = oracle.getCumulativeIndex();
        (uint256 w0, uint256 w1, uint256 w2) = _honestWeights();
        vm.expectEmit(true, true, true, true, address(oracle));
        emit Rebased(
            expectedLevel,
            [
                _proj(B0, uint256(B0) * 1e6, R0, 1 hours),
                _proj(B1, uint256(B1) * 1e6, R1, 1 hours),
                _proj(B2, uint256(B2) * 1e6, R2, 1 hours)
            ],
            [uint64(w0), uint64(w1), uint64(w2)],
            [uint256(B0), uint256(B1), uint256(B2)]
        );
        oracle.poke();
    }

    function test_poke_readInvariant_sameBlock() public {
        vm.warp(SETUP_TIME + 1 hours);
        (uint256 before_, bool okBefore) = oracle.getCumulativeIndex();
        assertTrue(okBefore);
        oracle.poke();
        (uint256 after_, bool okAfter) = oracle.getCumulativeIndex();
        assertTrue(okAfter);
        assertEq(after_, before_, "read must be bit-identical across a poke");
        assertEq(oracle.compositeLevel(), before_, "checkpoint re-anchored to the pre-poke live value");
    }

    function test_poke_readInvariant_afterWeightChangingBorrowShift() public {
        vm.warp(SETUP_TIME + 1 hours);
        // Shift borrow distribution hard (weights will change at poke) without touching
        // accrued growth semantics: fresh lastUpdate, new totals.
        _setMember(ID1, B1 * 5, uint128(uint256(B1) * 5 * 1e6), address(irm1));
        (uint256 before_, ) = oracle.getCumulativeIndex();
        oracle.poke();
        (uint256 after_, ) = oracle.getCumulativeIndex();
        assertEq(after_, before_, "weight re-sampling must not move the value");
        assertEq(_weightOf(1), CAP1, "shifted member clamped to its cap");
    }

    function test_poke_sameBlockDouble_idempotent() public {
        vm.warp(SETUP_TIME + 1 hours);
        oracle.poke();
        uint256 c = oracle.compositeLevel();
        uint256 a0 = _anchorOf(0);
        uint256 w0 = _weightOf(0);
        oracle.poke();
        assertEq(oracle.compositeLevel(), c, "second same-block poke leaves composite unchanged");
        assertEq(_anchorOf(0), a0, "anchor unchanged");
        assertEq(_weightOf(0), w0, "weight unchanged");
    }

    function test_poke_flashInflateDeflateRepoke_restoresHonestWeights() public {
        // Attacker inflates member 2's borrow and pokes; anyone re-pokes after the deflate
        // and honest weights are restored, with the composite level constant throughout.
        uint256 c = oracle.compositeLevel();
        _setMember(ID2, B2 * 100, uint128(uint256(B2) * 100 * 1e6), address(irm2));
        oracle.poke();
        assertEq(_weightOf(2), CAP2, "inflated member pinned at its cap, not its minted share");
        assertEq(oracle.compositeLevel(), c, "same-block poke is value-continuous");

        _setMember(ID2, B2, uint128(uint256(B2) * 1e6), address(irm2));
        oracle.poke();
        (, , uint256 w2) = _honestWeights();
        assertEq(_weightOf(2), w2, "same-block re-poke restores honest weights");
        assertEq(oracle.compositeLevel(), c, "composite level never moved");
    }

    function test_poke_chainedCycles_matchesHandComputedProduct() public {
        // Independent replication: the mock markets stay stale (projection covers the whole
        // window) while rates rotate between cycles; track anchors and the composite in the
        // test and compare exactly after each poke.
        uint256[3] memory anchors = [_seedIndex(B0), _seedIndex(B1), _seedIndex(B2)];
        (uint256 w0, uint256 w1, uint256 w2) = _honestWeights();
        uint256[3] memory weights = [w0, w1, w2]; // raw borrows never change → weights stable
        uint256[3] memory rates = [R0, R1, R2];
        uint256[3] memory bases = [uint256(B0), uint256(B1), uint256(B2)];
        uint256 expectedC = RAY;
        uint256 elapsed;

        for (uint256 cycle; cycle < 3; ++cycle) {
            elapsed += (cycle + 1) * 1 hours;
            vm.warp(SETUP_TIME + elapsed);

            uint256 acc;
            for (uint256 i; i < 3; ++i) {
                uint256 live = _proj(bases[i], bases[i] * 1e6, rates[i], elapsed);
                acc += weights[i] * Math.mulDiv(live, RAY, anchors[i]);
                anchors[i] = live;
            }
            expectedC = Math.mulDiv(expectedC, acc, WAD * RAY);

            oracle.poke();
            assertEq(oracle.compositeLevel(), expectedC, "chained composite matches replication");

            // Rotate rates between cycles only — a rotation after the final poke would
            // change the projection behind the final read below.
            if (cycle < 2) {
                rates[0] += 1e9;
                rates[1] += 1e9;
                rates[2] += 1e9;
                irm0.setRate(rates[0]);
                irm1.setRate(rates[1]);
                irm2.setRate(rates[2]);
            }
        }
        (uint256 level, bool ok) = oracle.getCumulativeIndex();
        assertTrue(ok);
        assertEq(level, expectedC, "final read equals chained checkpoint");
    }

    function test_poke_capClampUnderInflatedBorrow_excessToMemberZero() public {
        _setMember(ID1, 1_000_000e18, uint128(uint256(1_000_000e18) * 1e6), address(irm1));
        oracle.poke();
        assertEq(_weightOf(1), CAP1, "inflated member 1 clamped to cap exactly");
        assertEq(_weightOf(0) + _weightOf(1) + _weightOf(2), WAD, "weights sum to WAD");
        assertGt(_weightOf(0), WAD - CAP1 - CAP2, "excess flows to member 0");
    }

    // ── Poke: failure & death ────────────────────────────────────────────────

    function test_poke_weightedMemberUnknowable_revertsAndPreservesCheckpoint() public {
        vm.warp(SETUP_TIME + 1 hours);
        irm1.setReverts(true);
        uint256 c = oracle.compositeLevel();
        uint256 a1 = _anchorOf(1);
        vm.expectRevert(abi.encodeWithSelector(CumulativeIndexBorrowMorphoBlend.MemberInvalid.selector, 1));
        oracle.poke();
        assertEq(oracle.compositeLevel(), c, "checkpoint untouched after failed poke");
        assertEq(_anchorOf(1), a1, "anchor untouched after failed poke");
    }

    function test_poke_member0BelowFloor_reverts() public {
        _setMember(ID0, 0, 0, address(irm0));
        vm.expectRevert(abi.encodeWithSelector(CumulativeIndexBorrowMorphoBlend.MemberInvalid.selector, 0));
        oracle.poke();
    }

    function test_poke_member0Unknowable_reverts() public {
        morpho.setRevertsFor(ID0, true);
        vm.expectRevert(abi.encodeWithSelector(CumulativeIndexBorrowMorphoBlend.MemberInvalid.selector, 0));
        oracle.poke();
    }

    function test_poke_liveIndexAboveUint192_treatedUnknowable() public {
        // assets/shares ratio pushes the share-ratio index above uint192: 1e38 assets against
        // the 1e6 share floor reads ~5e58 > 2^192.
        _setMember(ID1, 1e38, 1e6, address(irm1));
        vm.expectRevert(abi.encodeWithSelector(CumulativeIndexBorrowMorphoBlend.MemberInvalid.selector, 1));
        oracle.poke();
        (uint256 level, bool ok) = oracle.getCumulativeIndex();
        assertEq(level, 0);
        assertFalse(ok, "oversized member index fails the read closed");
    }

    function test_poke_compositeOverflowGuard_reverts() public {
        // Mock-only absurdity: member 0's share ratio jumps ~31 orders within one interval,
        // landing newC (~1e58) above uint192 but below the checked w*growth overflow bound —
        // the window where the guard, not a Panic, must fire. Poke reverts rather than
        // storing a truncated checkpoint.
        _setMember(ID0, 3e31, 1e6, address(irm0));
        vm.expectRevert(CumulativeIndexBorrowMorphoBlend.CompositeOverflow.selector);
        oracle.poke();
    }

    // ── Exit / re-entry ──────────────────────────────────────────────────────

    function test_poke_bothCappedMembersBelowFloor_exitTogether() public {
        vm.warp(SETUP_TIME + 1 hours);
        _setMember(ID1, 0, 0, address(irm1));
        _setMember(ID2, 0, 0, address(irm2));

        (uint256 w0, uint256 w1, uint256 w2) = _honestWeights();
        uint256 acc = w0 * Math.mulDiv(_proj(B0, uint256(B0) * 1e6, R0, 1 hours), RAY, _seedIndex(B0))
            + (w1 + w2) * RAY; // both dying members' final intervals frozen at growth 1
        uint256 expectedC = Math.mulDiv(RAY, acc, WAD * RAY);

        oracle.poke();
        assertEq(oracle.compositeLevel(), expectedC, "both exits credited growth 1");
        assertEq(_weightOf(0), WAD, "member 0 carries the full weight");
        assertEq(_weightOf(1), 0, "member 1 exiled");
        assertEq(_weightOf(2), 0, "member 2 exiled");

        (uint256 level, bool ok) = oracle.getCumulativeIndex();
        assertTrue(ok, "single-member blend still reads");
        assertEq(level, expectedC, "read equals checkpoint after dual exit");
    }

    function test_poke_weightedMemberBelowFloor_gracefulExit() public {
        vm.warp(SETUP_TIME + 1 hours);
        _setMember(ID2, 0, 0, address(irm2));

        (uint256 w0, uint256 w1, uint256 w2) = _honestWeights();
        uint256 acc = w0 * Math.mulDiv(_proj(B0, uint256(B0) * 1e6, R0, 1 hours), RAY, _seedIndex(B0))
            + w1 * Math.mulDiv(_proj(B1, uint256(B1) * 1e6, R1, 1 hours), RAY, _seedIndex(B1))
            + w2 * RAY; // exiting member's final interval frozen at growth 1
        uint256 expectedC = Math.mulDiv(RAY, acc, WAD * RAY);
        uint256 staleAnchor2 = _anchorOf(2);

        oracle.poke();
        assertEq(oracle.compositeLevel(), expectedC, "exit credits growth-1 for the dying member");
        assertEq(_weightOf(2), 0, "below-floor member exiled");
        // Remaining healthy members re-weight over their own total; member 1's share
        // (112/414 > 26%) now binds at its cap.
        assertEq(_weightOf(1), CAP1, "member 1 capped after re-weighting without member 2");
        assertEq(_weightOf(0), WAD - CAP1, "member 0 absorbs the rest");
        assertEq(_anchorOf(2), staleAnchor2, "exiled member's anchor left untouched (never read)");
    }

    function test_poke_readInvariant_acrossExile() public {
        // A read taken while a weighted member is below floor must be bit-identical to the
        // checkpoint the exiling poke stores: validity and value are both poke-invariant,
        // so a settlement read never depends on a (rate-limited) SwapCore poke landing first.
        vm.warp(SETUP_TIME + 1 hours);
        _setMember(ID2, 0, 0, address(irm2));
        (uint256 before_, bool okBefore) = oracle.getCumulativeIndex();
        assertTrue(okBefore, "read valid before the exiling poke");
        assertGt(before_, RAY, "control: healthy members accrued over the interval");

        oracle.poke();
        assertEq(_weightOf(2), 0, "control: the poke exiled the member");
        (uint256 after_, bool okAfter) = oracle.getCumulativeIndex();
        assertTrue(okAfter);
        assertEq(after_, before_, "read bit-identical across the exiling poke");
        assertEq(oracle.compositeLevel(), before_, "checkpoint equals the pre-poke read");
    }

    function test_poke_recoveredMember_reanchorsBeforeReweight() public {
        // Exile member 2, let it recover at a DOUBLED share ratio, and verify re-entry
        // measures growth from the re-entry anchor — no phantom exile-period growth.
        _setMember(ID2, 0, 0, address(irm2));
        oracle.poke();
        assertEq(_weightOf(2), 0);

        vm.warp(block.timestamp + 30 days);
        // Recovered state: same borrow total, half the shares → index ~2x the old anchor.
        _setMember(ID2, B2, uint128(uint256(B2) * 1e6 / 2), address(irm2));
        // Keep the healthy members fresh so this poke isolates the re-entry effect.
        _setMember(ID0, B0, uint128(uint256(B0) * 1e6), address(irm0));
        _setMember(ID1, B1, uint128(uint256(B1) * 1e6), address(irm1));

        uint256 cBefore = oracle.compositeLevel();
        oracle.poke();
        (, , uint256 w2) = _honestWeights();
        assertEq(_weightOf(2), w2, "recovered member re-weighted");
        uint256 live2 = (uint256(B2) + 1) * 1e27 / (uint256(B2) * 1e6 / 2 + 1e6);
        assertEq(_anchorOf(2), live2, "re-anchored to live index in the same poke that granted weight");
        assertEq(oracle.compositeLevel(), cBefore, "re-entry poke is value-continuous (fresh members)");

        (uint256 level, bool ok) = oracle.getCumulativeIndex();
        assertTrue(ok);
        assertEq(level, cBefore, "no phantom growth from the exile period or the 2x anchor jump");
    }

    function test_poke_exiledUnknowableMember_doesNotBrickPoke() public {
        _setMember(ID2, 0, 0, address(irm2));
        oracle.poke();
        morpho.setRevertsFor(ID2, true);
        vm.warp(block.timestamp + 1 hours);
        oracle.poke();
        assertEq(_weightOf(2), 0, "unreadable exiled member stays exiled without bricking poke");
    }

    // ── ERC165 / registration / gas / meta ───────────────────────────────────

    function test_erc165_advertisesInterfaces() public view {
        assertTrue(oracle.supportsInterface(type(IPokeable).interfaceId), "IPokeable");
        assertTrue(oracle.supportsInterface(type(ICumulativeRateOracle).interfaceId), "ICumulativeRateOracle");
        assertTrue(oracle.supportsInterface(type(IOracleMetadata).interfaceId), "IOracleMetadata");
        assertTrue(oracle.supportsInterface(type(IERC165).interfaceId), "IERC165");
    }

    function test_supportsPoke_detectsBlendAndPokesThrough() public {
        BlendPokeRegistryHarness registry = new BlendPokeRegistryHarness();
        assertTrue(registry.supportsPoke(address(oracle)), "OraclePokeLib probe sees the blend as pokeable");

        vm.warp(SETUP_TIME + 1 hours);
        (uint256 before_, ) = oracle.getCumulativeIndex();
        registry.pokeVia(address(oracle), 60);
        assertEq(uint256(oracle.lastRebase()), block.timestamp, "OraclePokeLib-path poke reached the oracle");
        (uint256 after_, ) = oracle.getCumulativeIndex();
        assertEq(after_, before_, "lib-path poke also value-invariant");
    }

    function test_poke_gasUnderOraclePokeLimit() public {
        vm.warp(SETUP_TIME + 1 hours);
        uint256 g = gasleft();
        oracle.poke();
        uint256 used = g - gasleft();
        assertLt(used, OraclePokeLib.POKE_GAS_LIMIT, "poke must fit OraclePokeLib's forwarded gas");
    }

    // ── RateIndexLib integration ─────────────────────────────────────────────

    function test_harness_initialize_recordsSeedComposite() public {
        BlendRateIndexHarness harness = new BlendRateIndexHarness();
        harness.initialize(address(oracle), Types.RateConvention.Cumulative);
        assertEq(harness.getIndex(address(oracle)), RAY, "recorded seed index is the 1e27 composite");
    }

    function test_harness_update_failClosedMember_revertsE606() public {
        BlendRateIndexHarness harness = new BlendRateIndexHarness();
        harness.initialize(address(oracle), Types.RateConvention.Cumulative);
        vm.warp(SETUP_TIME + 1 hours);
        irm2.setReverts(true);
        vm.expectRevert(Errors.E606.selector);
        harness.update(address(oracle));
    }

    function test_harness_update_ratioMatchesBlendedMemberGrowth() public {
        // Scale invariance end-to-end: the recorded composite ratio equals the weighted
        // blend of per-member index ratios (up to composite flooring: 1 wei on ~1e27).
        BlendRateIndexHarness harness = new BlendRateIndexHarness();
        harness.initialize(address(oracle), Types.RateConvention.Cumulative);

        vm.warp(SETUP_TIME + 1 days);
        uint256 updated = harness.update(address(oracle));

        (uint256 w0, uint256 w1, uint256 w2) = _honestWeights();
        uint256 blendedRatioRay = (
            w0 * Math.mulDiv(_proj(B0, uint256(B0) * 1e6, R0, 1 days), RAY, _seedIndex(B0))
            + w1 * Math.mulDiv(_proj(B1, uint256(B1) * 1e6, R1, 1 days), RAY, _seedIndex(B1))
            + w2 * Math.mulDiv(_proj(B2, uint256(B2) * 1e6, R2, 1 days), RAY, _seedIndex(B2))
        ) / WAD;
        // The initial recorded index is exactly RAY, so the recorded level IS the growth
        // ratio in RAY; tolerance 1 wei for the composite's single final floor.
        assertApproxEqAbs(updated, blendedRatioRay, 1, "recorded composite ratio equals blended member growth");
        assertGt(updated, RAY, "index accrued over the day");
    }

    function test_harness_monotoneClamp_onCompositeMicroDip() public {
        BlendRateIndexHarness harness = new BlendRateIndexHarness();
        harness.initialize(address(oracle), Types.RateConvention.Cumulative);
        uint256 floor_ = harness.getIndex(address(oracle));

        // Dip member 0's share ratio a hair (fresh state, slightly fewer assets per share):
        // the live composite drops below the recorded floor; update() must clamp, not record.
        _setMember(ID0, B0 - 1e18, uint128(uint256(B0) * 1e6), address(irm0));
        (uint256 dipped, bool ok) = oracle.getCumulativeIndex();
        assertTrue(ok);
        assertLt(dipped, floor_, "live composite dipped below the recorded high-water");

        vm.expectEmit(true, false, false, false, address(harness));
        emit IndexClamped(address(oracle), 0, 0);
        uint256 updated = harness.update(address(oracle));
        assertEq(updated, floor_, "update clamps the dip to the high-water");
    }

    function test_degenerateBlend_capZeroBoth_matchesSingleAdapter() public {
        CumulativeIndexBorrowMorphoBlend degenerate = _deploy(0, 0);
        assertEq(uint256(WAD), _degWeight(degenerate, 0), "all weight on member 0");
        assertEq(_degWeight(degenerate, 1) + _degWeight(degenerate, 2), 0, "capped-to-zero members sidelined");

        CumulativeIndexBorrowMorpho single =
            new CumulativeIndexBorrowMorpho(address(morpho), ID0, 1, 1e6, "single");
        (uint256 seedSingle, ) = single.getCumulativeIndex();

        vm.warp(SETUP_TIME + 12 hours);
        (uint256 liveSingle, bool okSingle) = single.getCumulativeIndex();
        (uint256 blendLevel, bool okBlend) = degenerate.getCumulativeIndex();
        assertTrue(okSingle && okBlend);
        assertEq(
            blendLevel,
            Math.mulDiv(liveSingle, RAY, seedSingle),
            "degenerate blend growth equals the single-market adapter's index growth exactly"
        );
    }

    function _degWeight(CumulativeIndexBorrowMorphoBlend o, uint256 i) internal view returns (uint256) {
        (, uint64 w) = o.memberState(i);
        return w;
    }

    // ── Fuzz ─────────────────────────────────────────────────────────────────

    function testFuzz_poke_readInvarianceUnderRandomState(
        uint256 b0,
        uint256 b1,
        uint256 b2,
        uint256 r0,
        uint256 r1,
        uint256 r2,
        uint256 dt
    ) public {
        b0 = bound(b0, 1e18, 1e30);
        b1 = bound(b1, 1e18, 1e30);
        b2 = bound(b2, 1e18, 1e30);
        r0 = bound(r0, 0, 1e12);
        r1 = bound(r1, 0, 1e12);
        r2 = bound(r2, 0, 1e12);
        dt = bound(dt, 0, 30 days);

        irm0.setRate(r0);
        irm1.setRate(r1);
        irm2.setRate(r2);
        _setMember(ID0, uint128(b0), uint128(b0 * 1e6), address(irm0));
        _setMember(ID1, uint128(b1), uint128(b1 * 1e6), address(irm1));
        _setMember(ID2, uint128(b2), uint128(b2 * 1e6), address(irm2));
        vm.warp(block.timestamp + dt);

        (uint256 before_, bool okBefore) = oracle.getCumulativeIndex();
        assertTrue(okBefore, "fuzzed healthy state must read valid");
        oracle.poke();
        (uint256 after_, bool okAfter) = oracle.getCumulativeIndex();
        assertTrue(okAfter);
        assertEq(after_, before_, "poke-invariance under fuzzed state");
    }

    function testFuzz_weights_sumWadAndCapsRespected(uint256 b0, uint256 b1, uint256 b2) public {
        b0 = bound(b0, 1e18, 1e30);
        b1 = bound(b1, 1e18, 1e30);
        b2 = bound(b2, 1e18, 1e30);
        _setMember(ID0, uint128(b0), uint128(b0 * 1e6), address(irm0));
        _setMember(ID1, uint128(b1), uint128(b1 * 1e6), address(irm1));
        _setMember(ID2, uint128(b2), uint128(b2 * 1e6), address(irm2));

        oracle.poke();
        uint256 w0 = _weightOf(0);
        uint256 w1 = _weightOf(1);
        uint256 w2 = _weightOf(2);
        assertEq(w0 + w1 + w2, WAD, "weights always sum to WAD");
        assertLe(w1, CAP1, "member 1 cap respected");
        assertLe(w2, CAP2, "member 2 cap respected");
        assertGe(w0, WAD - CAP1 - CAP2, "member 0 always carries at least the uncapped remainder");
    }
}
