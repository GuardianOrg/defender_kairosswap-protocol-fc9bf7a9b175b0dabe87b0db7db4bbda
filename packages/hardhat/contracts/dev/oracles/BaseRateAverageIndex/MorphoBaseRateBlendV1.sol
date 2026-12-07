// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { ERC165 } from "@openzeppelin/contracts/utils/introspection/ERC165.sol";
import { Ownable2Step, Ownable } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { ITenorRateOracle, ICumulativeRateOracle, IOracleMetadata, IPokeable, ICompoundedTenorQuote, ISharedRingBaseRate } from "../../../interfaces/External.sol";
import { FixedPointMathLib } from "solady/src/utils/FixedPointMathLib.sol";

/// @notice Minimal Morpho Blue interface. `idToMarketParams` is used at construction to
///         resolve each member market's IRM; `market` is read on the view path to project
///         each member's IRM target rate forward through the interval since that market
///         last accrued (`Market.lastUpdate`). Layout mirrors `AbstractCumulativeIndexMorpho`.
interface IMorphoBlue {
    struct MarketParams {
        address loanToken;
        address collateralToken;
        address oracle;
        address irm;
        uint256 lltv;
    }
    struct Market {
        uint128 totalSupplyAssets;
        uint128 totalSupplyShares;
        uint128 totalBorrowAssets;
        uint128 totalBorrowShares;
        uint128 lastUpdate;
        uint128 fee;
    }
    function idToMarketParams(bytes32 id) external view returns (MarketParams memory);
    function market(bytes32 id) external view returns (Market memory);
}

/// @notice Minimal Morpho AdaptiveCurveIrm interface. `rateAtTarget` mirrors Morpho's
///         public storage mapping `mapping(Id => int256) public rateAtTarget`. Returns
///         a per-second WAD-scaled rate as of the market's last accrual; projected forward
///         to the current block by `_projectRateAtTarget` before use as the long-end anchor.
interface IAdaptiveCurveIrm {
    function rateAtTarget(bytes32 id) external view returns (int256);
}

/// @notice Member-topology surface of `CumulativeIndexBorrowMorphoBlend`. The constructor
///         derives the Morpho core, the three member market ids and (via Morpho) their IRMs
///         from the source itself — binding by construction, replacing the single-market
///         contract's `SourceMarketMismatch`/`IrmMismatch` checks. `memberState` exposes the
///         composite's live checkpoint weights, which `_targetCc` uses to blend the members'
///         projected IRM targets with the same weights that govern the composite's accrual.
interface IBlendedCumulativeSource {
    function morpho() external view returns (address);
    function marketId0() external view returns (bytes32);
    function marketId1() external view returns (bytes32);
    function marketId2() external view returns (bytes32);
    function memberState(uint256 i) external view returns (uint192 storedIndex, uint64 weightWad);
}

/**
 * @title MorphoBaseRateBlendV1
 * @notice Permissionless base-rate oracle for the 3-market Morpho borrow-index blend
 *         (`CumulativeIndexBorrowMorphoBlend`). Blends the trailing realized CC rate of the
 *         COMPOSITE index with the borrow-weighted blend of the member IRMs' CC
 *         rates-at-target, via the same closed-form tenor-aware mean-reversion weight as
 *         `MorphoBaseRateV1`. Standalone replica of that (audited) contract — it is not
 *         modified; only the source binding and the target leg differ:
 *
 *             spotCc       = ln(liveComposite / historicalComposite) · YEAR / twarWindowSec
 *             targetCc     = Σ wᵢ · rateAtTargetᵢ(projected) · YEAR         (composite weights)
 *             w(T)         = (1 − exp(−λ·T)) / (λ·T)
 *             ccBlend(T)   = clamp(w(T)·spotCc + (1 − w(T))·targetCc,
 *                                  targetCc / C, targetCc · C)
 *             baseRate(T)  = (e^(ccBlend·T/YEAR) − 1) · YEAR / T
 *
 *         The composite's log-growth IS the borrow-weighted realized rate of its members, so
 *         the whole spot leg (ring, interpolation, high-water/rollback guards, freshness
 *         gate) transfers verbatim — the composite is RAY-scaled, seeded at exactly 1e27,
 *         and monotone-ratcheted by the same poke clamp.
 *
 *         Leg coherence: the target leg reads the composite's CURRENT checkpoint weights
 *         (`memberState`), the same weights governing the composite's accrual right now;
 *         the spot leg's realized growth carries the historical interval weights of the
 *         trailing window. Weight shifts, member exiles and re-entries inside the window
 *         make the two legs diverge by bounded amounts that the `targetCc·[1/C, C]` clamp
 *         absorbs (see `_blendAndClamp`). A member the composite has exiled (weight 0)
 *         is skipped by the target leg and contributes nothing to composite growth —
 *         both legs exclude it coherently.
 *
 * @dev Fail-closed coherence: every view reads the spot leg first, so a composite
 *      `(0,false)` (member 0 unhealthy, or a weighted member unknowable) short-circuits
 *      before member IRMs are touched. A weighted member below its exposure floor does NOT
 *      invalidate the composite (it reads at growth 1 until the composite's next poke exiles
 *      it), so this oracle's views and `poke()` stay live through a member wind-down; the
 *      target leg keeps blending that member's IRM at its stale weight until then, a
 *      bounded divergence the clamp absorbs.
 *
 * @dev Deployment constraint: every member of the anchoring composite must have a live
 *      AdaptiveCurve IRM — an `irm == address(0)` member (tolerated by the composite as a
 *      no-accrual market) has no rate-at-target for the long end, and Morpho market params
 *      are immutable (ids are params-hashes), so the constructor's rejection is permanent
 *      coverage. This applies to cap-0 (permanently sidelined) members too: deploy-time
 *      strictness is cheap, and a dead-IRM member that ever carried weight would
 *      permanently invalidate reads.
 *
 * @dev Cold-start guard: `rateAtTarget(idᵢ) == 0` for any member means Morpho has never
 *      accrued that market and the long-end anchor is undefined; the constructor rejects it
 *      (`MemberIrmColdStart`) and the view path fails closed if it ever reads as such.
 *
 * @dev Permissionless `poke()`, mandatory seed observation, ring mechanics, admin
 *      `maxLiveGapSec` gate, and the residual-bias caveats are all inherited verbatim from
 *      `MorphoBaseRateV1` — see its NatSpec for the full rationale of each.
 */
contract MorphoBaseRateBlendV1 is ITenorRateOracle, IPokeable, ReentrancyGuard, ERC165, Ownable2Step {
    // ============ Constants ============

    uint256 public constant SECONDS_IN_YEAR = 365 days;
    uint256 public constant WAD = 1e18;

    /// @notice Ring-buffer length. Mirrors `MorphoBaseRateV1` / `IndexBaseRateV1`.
    uint8 public constant N = 8;

    /// @notice Per-second WAD of Morpho's `ADJUSTMENT_SPEED = 50e18 / 365 days` (λ).
    int256 public constant LAMBDA_PER_SECOND_WAD = int256(50e18) / int256(SECONDS_IN_YEAR);

    /// @notice Morpho's `ConstantsLib.CURVE_STEEPNESS = 4` — the IRM envelope multiplier
    ///         on the blended CC rate (`targetCc·[1/C, C]`); see `_blendAndClamp`.
    uint256 public constant CURVE_STEEPNESS = 4;

    /// @notice Morpho's `ConstantsLib.TARGET_UTILIZATION = 0.9e18`.
    uint256 public constant TARGET_UTILIZATION_WAD = 0.9e18;

    /// @notice Morpho's `ConstantsLib.MIN_RATE_AT_TARGET` (per-second WAD).
    int256 public constant MIN_RATE_AT_TARGET = int256(0.001e18) / int256(SECONDS_IN_YEAR);

    /// @notice Morpho's `ConstantsLib.MAX_RATE_AT_TARGET` (per-second WAD).
    int256 public constant MAX_RATE_AT_TARGET = int256(2e18) / int256(SECONDS_IN_YEAR);

    /// @notice Upper bound on `tenorSeconds` accepted by the view entry points; matches
    ///         `Market.swapTerm`'s uint32 in SwapCore. See `MorphoBaseRateV1`.
    uint256 public constant MAX_TENOR_SECONDS = type(uint32).max;

    /// @notice Upper bound on the per-tenor compounding exponent in `_applyTenorBump`.
    int256 internal constant MAX_BUMP_EXPONENT_WAD = 100e18;

    /// @notice Rollback tolerance for the `_realizedSpotCc` high-water guard (WAD-relative).
    uint256 public constant ROLLBACK_TOLERANCE_WAD = 1e12; // 1e-6 relative (0.0001%)

    /// @notice Fail-closed bound on read-path CC magnitudes and `expWad` inputs. Applied
    ///         per member to the stored IRM rate before the projection multiply
    ///         (`rps · C · YEAR` bounded against it) — the blended targetCc is a convex
    ///         combination of per-member values each under the bound, so the clamp's
    ///         `targetCc · CURVE_STEEPNESS` multiply stays in-domain by construction.
    int256 internal constant MAX_EXP_INPUT_WAD = 90e18;

    // ============ Immutables ============

    /// @notice The composite cumulative borrow-index source — RAY-scaled, seeded at exactly
    ///         1e27, monotone modulo the sub-wei rounding drift `poke()` clamps. MUST be a
    ///         `CumulativeIndexBorrowMorphoBlend`; the constructor derives the member
    ///         topology from it, so a wrong-typed source fails the deploy loudly.
    ICumulativeRateOracle public immutable source;

    /// @notice Same address as `source`, typed for the member-topology surface.
    IBlendedCumulativeSource public immutable blendSource;

    /// @notice Morpho Blue core, derived from the composite. Read on the view path
    ///         (`morpho.market(idᵢ)`) to project each member's stored IRM target forward.
    IMorphoBlue public immutable morpho;

    /// @notice Member market ids, derived from the composite (member 0 is its uncapped
    ///         deepest anchor and always carries weight).
    bytes32 public immutable marketId0;
    bytes32 public immutable marketId1;
    bytes32 public immutable marketId2;

    /// @notice Per-member AdaptiveCurve IRMs, resolved via `morpho.idToMarketParams` at
    ///         construction. The Morpho-side binding is permanent (market params are
    ///         immutable), so the deploy-time resolution is permanent coverage.
    IAdaptiveCurveIrm public immutable irm0;
    IAdaptiveCurveIrm public immutable irm1;
    IAdaptiveCurveIrm public immutable irm2;

    /// @notice Trailing window length in seconds — K in the spec.
    uint256 public immutable twarWindowSec;

    /// @notice Minimum seconds between distinct ring-buffer slot advances.
    uint256 public immutable minSpacingSec;

    /// @notice Immutable upper bound on `maxLiveGapSec` (2 · twarWindowSec).
    uint256 public immutable maxLiveGapSecCap;

    // ============ Storage ============

    string private _description;

    struct Observation {
        uint64 timestamp;
        uint192 rayIndex;
    }

    Observation[N] public observations;
    uint8 public head;
    uint8 public count;
    /// @notice Wall-clock timestamp of the last ring-slot advance. Decoupled from the
    ///         head observation's timestamp so non-advancing pokes cannot push the
    ///         advancement threshold forward.
    uint64 public lastAdvanceTimestamp;

    /// @notice Maximum seconds the left interpolation anchor may sit before the TWAR
    ///         boundary. Admin-tunable via `setMaxLiveGapSec`, capped at `maxLiveGapSecCap`.
    uint256 public maxLiveGapSec;

    // ============ Events ============

    event Poked(uint256 timestamp, uint256 rayIndex, uint8 head, uint8 count, bool advanced);
    event MaxLiveGapUpdated(uint256 oldMaxLiveGapSec, uint256 newMaxLiveGapSec);
    /// @notice Emitted when a live source read sits below the running high-water and is
    ///         clamped up before storage. Mirrors `MorphoBaseRateV1.IndexClamped`.
    event IndexClamped(uint256 reported, uint256 floor);

    // ============ Errors ============

    error SourceInvalid();
    error MemberIrmZero(uint256 memberIndex);
    error MemberIrmColdStart(uint256 memberIndex);
    error IndexOverflow();
    error ZeroAddress();
    error ZeroInterval();
    error InvalidSpacing();
    error InvalidSeed();
    error TooEarly();
    error MaxLiveGapTooLarge();

    // ============ Constructor ============

    /**
     * @param _source           The `CumulativeIndexBorrowMorphoBlend` composite source. The
     *                          Morpho core, member ids and member IRMs are all derived from
     *                          it — there are no separate market/IRM parameters to mis-wire.
     * @param _twarWindowSec    Trailing window in seconds. K in the spec.
     * @param _minSpacingSec    Min seconds between distinct ring-buffer slot advances.
     *                          Must satisfy `_minSpacingSec · (N − 1) ≥ _twarWindowSec`.
     * @param _seedTimestamp    Seed observation timestamp (≤ block.timestamp − window).
     * @param _seedRayIndex     Seed observation composite index (RAY). `> 0` and `≤` the
     *                          live composite reading at deploy time.
     * @param desc_             Human-readable description.
     */
    constructor(
        address _source,
        uint256 _twarWindowSec,
        uint256 _minSpacingSec,
        uint64 _seedTimestamp,
        uint192 _seedRayIndex,
        string memory desc_
    ) Ownable(msg.sender) {
        if (_source == address(0)) revert ZeroAddress();
        if (_twarWindowSec == 0) revert ZeroInterval();
        if (_minSpacingSec == 0) revert ZeroInterval();
        // Ring retention: N − 1 minimum-spacing pokes must still span the window.
        if (_minSpacingSec * (N - 1) < _twarWindowSec) revert InvalidSpacing();

        // Derive the member topology from the composite. A wrong-typed source reverts here
        // (no `marketId0()` selector); the composite's own constructor guarantees the ids
        // are nonzero and pairwise distinct and morpho is nonzero.
        IBlendedCumulativeSource bs = IBlendedCumulativeSource(_source);
        address morphoAddr = bs.morpho();
        if (morphoAddr == address(0)) revert ZeroAddress();
        bytes32[3] memory ids = [bs.marketId0(), bs.marketId1(), bs.marketId2()];

        // Resolve and validate each member's IRM: it must exist (the composite tolerates
        // irm-0 no-accrual members; the target leg cannot) and must be past cold-start
        // (`rateAtTarget > 0`), including cap-0 members — see contract NatSpec. A revert
        // from Morpho or the IRM here is a loud, correct deploy failure.
        address[3] memory irms;
        for (uint256 i; i < 3; ++i) {
            IMorphoBlue.MarketParams memory mp = IMorphoBlue(morphoAddr).idToMarketParams(ids[i]);
            if (mp.irm == address(0)) revert MemberIrmZero(i);
            if (IAdaptiveCurveIrm(mp.irm).rateAtTarget(ids[i]) <= 0) revert MemberIrmColdStart(i);
            irms[i] = mp.irm;
        }

        source = ICumulativeRateOracle(_source);
        blendSource = bs;
        morpho = IMorphoBlue(morphoAddr);
        marketId0 = ids[0];
        marketId1 = ids[1];
        marketId2 = ids[2];
        irm0 = IAdaptiveCurveIrm(irms[0]);
        irm1 = IAdaptiveCurveIrm(irms[1]);
        irm2 = IAdaptiveCurveIrm(irms[2]);
        twarWindowSec = _twarWindowSec;
        minSpacingSec = _minSpacingSec;
        // Seed at one window; admin can tighten but never widen past the cap.
        maxLiveGapSec = _twarWindowSec;
        maxLiveGapSecCap = 2 * _twarWindowSec;
        // Keeper liveness: spacing must not exceed the widest configurable freshness gap.
        // Mirrors `MorphoBaseRateV1`.
        if (_minSpacingSec > maxLiveGapSecCap) revert InvalidSpacing();
        _description = desc_;

        (uint256 idx, bool ok) = source.getCumulativeIndex();
        if (!ok) revert SourceInvalid();
        // Bounds-check against the packed Observation field width — silent truncation
        // would corrupt the monotonicity invariants the poke/interpolation paths rely on.
        if (idx > type(uint192).max) revert IndexOverflow();

        // Seed validation — mandatory; eliminates a post-deploy dead zone. Bounds mirror
        // `MorphoBaseRateV1` (at/before the TWAR boundary, within the initial freshness
        // gate's reach, positive, at or below the live reading).
        if (block.timestamp < _twarWindowSec) revert InvalidSeed();
        if (_seedTimestamp == 0) revert InvalidSeed();
        if (uint256(_seedTimestamp) > block.timestamp - _twarWindowSec) revert InvalidSeed();
        if (block.timestamp > uint256(_seedTimestamp) + 2 * _twarWindowSec) revert InvalidSeed();
        if (_seedRayIndex == 0) revert InvalidSeed();
        if (uint256(_seedRayIndex) > idx) revert InvalidSeed();

        observations[0] = Observation({ timestamp: _seedTimestamp, rayIndex: _seedRayIndex });
        observations[1] = Observation({ timestamp: uint64(block.timestamp), rayIndex: uint192(idx) });
        head = 1;
        count = 2;
        lastAdvanceTimestamp = uint64(block.timestamp);
    }

    // ============ Metadata ============

    function decimals() external pure returns (uint8) {
        return 18;
    }

    function description() external view returns (string memory) {
        return _description;
    }

    function supportsInterface(bytes4 interfaceId) public view virtual override(ERC165) returns (bool) {
        return interfaceId == type(IOracleMetadata).interfaceId
            || interfaceId == type(ITenorRateOracle).interfaceId
            || interfaceId == type(IPokeable).interfaceId
            || interfaceId == type(ICompoundedTenorQuote).interfaceId
            || interfaceId == type(ISharedRingBaseRate).interfaceId
            || super.supportsInterface(interfaceId);
    }

    // ============ Admin ============

    /// @notice Tightens or relaxes the left-anchor freshness gate. Bounded above by the
    ///         immutable `maxLiveGapSecCap`. Same availability/quality trade-offs as
    ///         `MorphoBaseRateV1.setMaxLiveGapSec` — see its NatSpec. Widening cannot
    ///         re-validate reads whose chord exceeds 2 · twarWindowSec (chord-width
    ///         invariant in `_realizedSpotCc`).
    function setMaxLiveGapSec(uint256 newMaxLiveGapSec) external onlyOwner {
        if (newMaxLiveGapSec > maxLiveGapSecCap) revert MaxLiveGapTooLarge();
        uint256 old = maxLiveGapSec;
        maxLiveGapSec = newMaxLiveGapSec;
        emit MaxLiveGapUpdated(old, newMaxLiveGapSec);
    }

    // ============ Mutation ============

    /// @notice Permissionless. Reads the live composite index and writes it to the buffer.
    ///         Advance / same-block-dedup mechanics identical to `MorphoBaseRateV1.poke`.
    ///         Reverts `SourceInvalid` while the composite fails closed (member 0 unhealthy
    ///         or a weighted member unknowable); transient failures heal on retry.
    function poke() external nonReentrant {
        bool advanced = block.timestamp >= uint256(lastAdvanceTimestamp) + minSpacingSec;
        bool sameBlock = uint256(observations[head].timestamp) == block.timestamp;
        if (!advanced && !sameBlock) revert TooEarly();

        (uint256 idx, bool ok) = source.getCumulativeIndex();
        if (!ok) revert SourceInvalid();
        // Clamp the stored value up to the running high-water — the composite crystallizes
        // its members' sub-wei rounding dips, so the ratchet keeps the buffer monotone;
        // a material live drop is caught by the `_realizedSpotCc` high-water guard instead.
        uint256 lastIdx = uint256(observations[head].rayIndex);
        if (idx < lastIdx) {
            emit IndexClamped(idx, lastIdx);
            idx = lastIdx;
        }
        if (idx > type(uint192).max) revert IndexOverflow();

        if (advanced) {
            head = (head + 1) % N;
            if (count < N) count++;
            lastAdvanceTimestamp = uint64(block.timestamp);
        }
        observations[head] = Observation({
            timestamp: uint64(block.timestamp),
            rayIndex: uint192(idx)
        });
        emit Poked(block.timestamp, idx, head, count, advanced);
    }

    // ============ Views ============

    function getRateByTenor(uint256 tenorSeconds) external view returns (int256 rate, bool isValid) {
        if (tenorSeconds == 0 || tenorSeconds > MAX_TENOR_SECONDS) return (0, false);
        (uint256 spotCcWad, bool spotOk) = _realizedSpotCc();
        if (!spotOk) return (0, false);
        (uint256 targetCcWad, bool targetOk) = _targetCc();
        if (!targetOk) return (0, false);
        uint256 ccBlendWad = _blendAndClamp(_wTenor(tenorSeconds), spotCcWad, targetCcWad);
        (uint256 baseRateWad, bool quoteOk) = _ccToTenorRate(ccBlendWad, tenorSeconds);
        if (!quoteOk) return (0, false);
        return (int256(baseRateWad), true);
    }

    function getRates(uint256[] calldata tenorSeconds) external view returns (int256[] memory rates, bool isValid) {
        rates = new int256[](tenorSeconds.length);
        for (uint256 i = 0; i < tenorSeconds.length; i++) {
            if (tenorSeconds[i] == 0 || tenorSeconds[i] > MAX_TENOR_SECONDS) return (rates, false);
        }
        (uint256 spotCcWad, bool spotOk) = _realizedSpotCc();
        if (!spotOk) return (rates, false);
        (uint256 targetCcWad, bool targetOk) = _targetCc();
        if (!targetOk) return (rates, false);
        for (uint256 i = 0; i < tenorSeconds.length; i++) {
            uint256 ccBlendWad = _blendAndClamp(_wTenor(tenorSeconds[i]), spotCcWad, targetCcWad);
            (uint256 baseRateWad, bool quoteOk) = _ccToTenorRate(ccBlendWad, tenorSeconds[i]);
            if (!quoteOk) return (rates, false);
            rates[i] = int256(baseRateWad);
        }
        return (rates, true);
    }

    /// @notice Advertises full-tenor compounded-equivalent (bumped) quotes; the raw twin
    ///         (`RawMorphoBaseRateBlendV1`) returns `false`.
    function isCompoundedTenorQuote() external view virtual returns (bool) {
        return true;
    }

    /// @notice The blended, IRM-clamped per-tenor CC rate fed to the final compounding
    ///         transform. Exposed so a bound `RawMorphoBaseRateBlendV1` view reads THIS
    ///         oracle's observation ring — same shared-ccBlend guarantee as
    ///         `MorphoBaseRateV1.blendedCcForTenor` (compounded ≥ raw at every block).
    function blendedCcForTenor(uint256 tenorSeconds) external view returns (uint256 ccWad, bool ok) {
        if (tenorSeconds == 0 || tenorSeconds > MAX_TENOR_SECONDS) return (0, false);
        (uint256 spotCcWad, bool spotOk) = _realizedSpotCc();
        if (!spotOk) return (0, false);
        (uint256 targetCcWad, bool targetOk) = _targetCc();
        if (!targetOk) return (0, false);
        return (_blendAndClamp(_wTenor(tenorSeconds), spotCcWad, targetCcWad), true);
    }

    /// @notice This oracle owns its observation ring; its ring identity is its own address.
    ///         A bound `RawMorphoBaseRateBlendV1` returns this same address (E615).
    function baseRateRing() external view virtual returns (address) {
        return address(this);
    }

    /// @notice Helper for off-chain inspection — youngest observation at-or-before `targetTime`.
    function findLeftAnchorIndex(uint256 targetTime) external view returns (uint8 idx, bool found) {
        (, bool hasLeft, uint8 leftIdx, , ) = _findBracket(targetTime);
        return (leftIdx, hasLeft);
    }

    // ============ Internal ============

    /// @dev Realized CC rate of the composite over the trailing window —
    ///      `spotCc = ln(liveIdx / historicalIdx) · YEAR / W`. Verbatim replica of
    ///      `MorphoBaseRateV1._realizedSpotCc`; the composite's log-growth is by
    ///      construction the borrow-weighted realized rate of its members.
    function _realizedSpotCc() internal view returns (uint256 spotCcWad, bool ok) {
        (uint256 liveIdx, bool sourceOk) = source.getCumulativeIndex();
        if (!sourceOk) return (0, false);
        if (liveIdx > type(uint192).max) return (0, false);

        // Reject a material rollback below the running high-water (real source decrease,
        // not the sub-wei drift poke() clamps). Mirrors `MorphoBaseRateV1` (#879).
        uint256 highWater = uint256(observations[head].rayIndex);
        if (liveIdx < highWater && highWater - liveIdx > (highWater * ROLLBACK_TOLERANCE_WAD) / WAD) {
            return (0, false);
        }

        if (block.timestamp < twarWindowSec) return (0, false);
        uint256 targetTime = block.timestamp - twarWindowSec;

        (Observation memory left, bool hasLeft, , Observation memory right, bool hasRight)
            = _findBracket(targetTime);
        if (!hasLeft) return (0, false);

        // Read-side counterpart to the poke() clamp — sub-wei drift only, post-guard.
        if (liveIdx < uint256(left.rayIndex)) liveIdx = uint256(left.rayIndex);

        if (targetTime - uint256(left.timestamp) > maxLiveGapSec) return (0, false);

        // Right anchor: stored observation if available, else live read as fallback.
        uint256 rightTs;
        uint256 rightRay;
        if (hasRight) {
            rightTs  = uint256(right.timestamp);
            rightRay = uint256(right.rayIndex);
        } else {
            rightTs  = block.timestamp;
            rightRay = liveIdx;
        }

        // Chord-width invariant, both anchor paths — mirrors MorphoBaseRateV1: the implicit
        // geometric bound (twarWindowSec + maxLiveGapSec) is enforced in its deploy-time
        // form (2 · twarWindowSec) so the worst interpolation chord stays independent of
        // admin widening of maxLiveGapSec; a no-op at the default gap.
        if (rightTs - uint256(left.timestamp) > 2 * twarWindowSec) return (0, false);

        // Geometric (log-space) interpolation at targetTime — exact for a constant-CC-rate
        // source. Domain/rounding rationale mirrors `MorphoBaseRateV1._realizedSpotCc`.
        uint256 span   = rightTs - uint256(left.timestamp);
        uint256 offset = targetTime - uint256(left.timestamp);
        uint256 lRay   = uint256(left.rayIndex);
        int256 lnRatioWad = FixedPointMathLib.lnWad(int256((rightRay * WAD) / lRay));
        if (lnRatioWad > 0) lnRatioWad -= 1;
        int256 expWeighted = FixedPointMathLib.expWad((lnRatioWad * int256(offset)) / int256(span));
        if (expWeighted > int256(WAD)) expWeighted -= 1;
        uint256 historicalIdx = FixedPointMathLib.fullMulDiv(lRay, uint256(expWeighted), WAD);

        if (liveIdx < historicalIdx) liveIdx = historicalIdx;
        uint256 ratioWad = (liveIdx * WAD) / historicalIdx;
        if (ratioWad < WAD) return (0, false);

        // spotCc = ln(ratio) · YEAR / W; fail closed on out-of-spec magnitudes.
        int256 rCc = (FixedPointMathLib.lnWad(int256(ratioWad)) * int256(SECONDS_IN_YEAR))
            / int256(twarWindowSec);
        if (rCc > MAX_EXP_INPUT_WAD) return (0, false);
        return (uint256(rCc), true);
    }

    /// @dev `targetCc = Σ wᵢ · rateAtTargetᵢ(projected) · YEAR` — the composite-weighted
    ///      blend of the member IRMs' projected CC rates-at-target. Weights are the
    ///      composite's live checkpoint (`memberState`), which sum to exactly WAD with
    ///      member 0 always weighted (composite invariants), so the division is a true
    ///      weighted mean and the result is strictly positive. The weight-0 skip runs
    ///      strictly before any member external call: an exiled member's dead IRM or
    ///      market must not fail the read. Each weighted member replicates the single
    ///      contract's per-market sequence — bound the STORED rate before the projection
    ///      multiply (projection Panics are not absorbed by the try/catch, and the
    ///      `elapsed == 0` path returns the stored rate unchanged), then project through
    ///      the idle interval. Any weighted member's failure fails the whole leg closed.
    function _targetCc() internal view returns (uint256 targetCcWad, bool ok) {
        uint256 acc;
        for (uint256 i; i < 3; ++i) {
            (, uint64 w) = blendSource.memberState(i);
            if (w == 0) continue;

            bytes32 id = _memberId(i);
            int256 storedRps;
            try _memberIrm(i).rateAtTarget(id) returns (int256 rps) {
                if (rps <= 0) return (0, false);
                if (uint256(rps) > uint256(MAX_EXP_INPUT_WAD) / CURVE_STEEPNESS / SECONDS_IN_YEAR) {
                    return (0, false);
                }
                storedRps = rps;
            } catch {
                return (0, false);
            }

            (int256 projectedRps, bool projOk) = _projectRateAtTarget(id, storedRps);
            if (!projOk || projectedRps <= 0) return (0, false);

            // Per-term bound: w ≤ 1e18, projected·YEAR ≤ 22.5e18 (pre-multiply bound on
            // the elapsed==0 path; [MIN,MAX]-clamped otherwise) ⇒ ≤ 2.25e37 per term.
            acc += uint256(w) * (uint256(projectedRps) * SECONDS_IN_YEAR);
        }
        // For the real composite this is >= YEAR (member 0 always weighted at >= 0.68e18;
        // projection floored at Morpho's MIN rate) — same implicit floor as the single-market
        // oracle. The CURVE_STEEPNESS gate is the defensive fail-closed for a degenerate
        // source (dust weights): it keeps the clamp's lower band `targetCc / C` at >= 1, the
        // precondition `_applyTenorBump` needs to never divide by a zero CC rate.
        uint256 blended = acc / WAD;
        return (blended, blended >= CURVE_STEEPNESS);
    }

    /// @dev Projects a member's stored `rateAtTarget` forward to the current block via the
    ///      canonical AdaptiveCurve adaptation law. Verbatim replica of
    ///      `MorphoBaseRateV1._projectRateAtTarget`, parameterized by member market id.
    function _projectRateAtTarget(bytes32 id, int256 startRps) internal view returns (int256 endRps, bool ok) {
        IMorphoBlue.Market memory m;
        try morpho.market(id) returns (IMorphoBlue.Market memory mkt) {
            m = mkt;
        } catch {
            return (0, false);
        }
        if (m.lastUpdate == 0) return (0, false);
        uint256 elapsed = block.timestamp - uint256(m.lastUpdate);
        if (elapsed == 0) return (startRps, true);

        uint256 utilWad = m.totalSupplyAssets == 0
            ? 0
            : (uint256(m.totalBorrowAssets) * WAD) / uint256(m.totalSupplyAssets);

        uint256 normFactor = utilWad > TARGET_UTILIZATION_WAD
            ? (WAD - TARGET_UTILIZATION_WAD)
            : TARGET_UTILIZATION_WAD;
        int256 err = ((int256(utilWad) - int256(TARGET_UTILIZATION_WAD)) * int256(WAD)) / int256(normFactor);

        int256 speed = (LAMBDA_PER_SECOND_WAD * err) / int256(WAD);
        int256 linearAdaptation = speed * int256(elapsed);

        if (linearAdaptation > MAX_EXP_INPUT_WAD) {
            linearAdaptation = MAX_EXP_INPUT_WAD;
        } else if (linearAdaptation < -MAX_EXP_INPUT_WAD) {
            linearAdaptation = -MAX_EXP_INPUT_WAD;
        }

        int256 projected = (startRps * FixedPointMathLib.expWad(linearAdaptation)) / int256(WAD);

        if (projected < MIN_RATE_AT_TARGET) {
            projected = MIN_RATE_AT_TARGET;
        } else if (projected > MAX_RATE_AT_TARGET) {
            projected = MAX_RATE_AT_TARGET;
        }
        return (projected, true);
    }

    /// @dev w(T) = (1 − exp(−λT)) / (λT). Verbatim replica.
    function _wTenor(uint256 tenorSeconds) internal pure returns (uint256 wWad) {
        int256 lambdaT = LAMBDA_PER_SECOND_WAD * int256(tenorSeconds);
        int256 expNeg = FixedPointMathLib.expWad(-lambdaT);
        int256 numerator = int256(WAD) - expNeg;
        return uint256((numerator * int256(WAD)) / lambdaT);
    }

    /// @dev Closed-form CC blend + defense-in-depth clamp to the blended IRM envelope
    ///      `targetCc · [1/C, C]`. The band is exact for the INSTANTANEOUS current-weight
    ///      blend (each member's rate ∈ rateAtTargetᵢ·[1/C, C]; the weighted mean is
    ///      linear, so it lies in blendedTarget·[1/C, C]). The realized spot leg adds
    ///      bounded, upward-only wedges the band must absorb: the composite compounds an
    ///      arithmetic mixture of member growths (Jensen), intra-interval weight drift
    ///      favors faster-growing members, and window weights are historical while the
    ///      envelope uses current weights — all clamped toward the current blended target,
    ///      the defensive direction. `_targetCc` bounded each member pre-multiply, so the
    ///      upper-bound multiply is in-domain. Off-chain monitoring should diff pre- vs
    ///      post-clamp to flag activations.
    function _blendAndClamp(uint256 wWad, uint256 spotCcWad, uint256 targetCcWad)
        internal
        pure
        returns (uint256)
    {
        uint256 ccBlend = (wWad * spotCcWad + (WAD - wWad) * targetCcWad) / WAD;
        uint256 lowerWad = targetCcWad / CURVE_STEEPNESS;
        uint256 upperWad = targetCcWad * CURVE_STEEPNESS;
        if (ccBlend < lowerWad) ccBlend = lowerWad;
        if (ccBlend > upperWad) ccBlend = upperWad;
        return ccBlend;
    }

    /// @dev Final transform to the linear rate SwapCore charges. Base: compounded-equivalent
    ///      bump; the raw twin quotes the CC rate directly. Verbatim replica.
    function _ccToTenorRate(uint256 ccWad, uint256 tenorSeconds)
        internal
        pure
        virtual
        returns (uint256 rateWad, bool ok)
    {
        return _applyTenorBump(ccWad, tenorSeconds);
    }

    /// @dev baseRate(T) = (e^(rCc·T/YEAR) − 1) · YEAR / T, floored at rCc. Verbatim replica
    ///      of `MorphoBaseRateV1._applyTenorBump`, including the floor that keeps the
    ///      paired compounded ≥ raw ordering true by construction against rounding dust
    ///      at degenerate (sub-minute) tenors.
    function _applyTenorBump(uint256 ccWad, uint256 tenorSeconds) internal pure returns (uint256 bumped, bool ok) {
        int256 rCc = int256(ccWad);
        uint256 maxTenor = uint256((MAX_BUMP_EXPONENT_WAD * int256(SECONDS_IN_YEAR)) / rCc);
        if (tenorSeconds > maxTenor) return (0, false);
        int256 uWad = (rCc * int256(tenorSeconds)) / int256(SECONDS_IN_YEAR);
        int256 fWad = FixedPointMathLib.expWad(uWad);
        uint256 raw = uint256(((fWad - int256(WAD)) * int256(SECONDS_IN_YEAR)) / int256(tenorSeconds));
        return (raw > ccWad ? raw : ccWad, true);
    }

    /// @dev Bracketing lookup around `targetTime`. Verbatim replica.
    function _findBracket(uint256 targetTime)
        internal
        view
        returns (
            Observation memory left,
            bool hasLeft,
            uint8 leftIdx,
            Observation memory right,
            bool hasRight
        )
    {
        uint8 c = count;
        if (c == 0) return (left, false, 0, right, false);
        uint8 h = head;
        for (uint8 i = 0; i < c; i++) {
            uint8 ringIdx = uint8((uint256(h) + N - i) % N);
            Observation memory obs = observations[ringIdx];
            if (uint256(obs.timestamp) <= targetTime) {
                return (obs, true, ringIdx, right, hasRight);
            }
            right = obs;
            hasRight = true;
        }
        return (left, false, 0, right, hasRight);
    }

    function _memberId(uint256 i) private view returns (bytes32) {
        if (i == 0) return marketId0;
        return i == 1 ? marketId1 : marketId2;
    }

    function _memberIrm(uint256 i) private view returns (IAdaptiveCurveIrm) {
        if (i == 0) return irm0;
        return i == 1 ? irm1 : irm2;
    }
}
