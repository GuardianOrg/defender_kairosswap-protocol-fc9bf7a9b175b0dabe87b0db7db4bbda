// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { ERC165 } from "@openzeppelin/contracts/utils/introspection/ERC165.sol";
import { ITenorRateOracle, ICumulativeRateOracle, IOracleMetadata } from "../../../interfaces/External.sol";
import { SwapFormulas } from "../../../lib/SwapFormulas.sol";
import { FixedPointMathLib } from "solady/src/utils/FixedPointMathLib.sol";

/// @notice Minimal Aave V3 interfaces for reading the IRM base rate (R0) used as the floor.
interface IAaveProtocolDataProvider {
    function getInterestRateStrategyAddress(address asset) external view returns (address);
}
interface IAaveRateStrategy {
    function getBaseVariableBorrowRate(address asset) external view returns (uint256); // RAY (1e27)
}

/**
 * @title AaveIndexBaseRateV1
 * @notice Permissionless base-rate oracle derived from a smooth trailing TWAR of an Aave
 *         cumulative borrow index over a fixed window (`twarWindowSec`, typically 12h).
 *         Applies a per-tenor convexity bump so each tenor's quoted baseRate matches the
 *         fair zero-NPV rate under flat-expectations:
 *
 *             baseRate(T) = (exp(r * T / YEAR) - 1) * YEAR / T
 *
 *         where r is the continuously-compounded annualized TWAR computed on
 *         every read as:
 *
 *             r = ln(liveIdx / interpolatedHistoricalIdx) * YEAR / twarWindowSec
 *
 *         `liveIdx` is read fresh from Aave. `interpolatedHistoricalIdx` is linearly
 *         interpolated between the two stored snapshots (`prev`, `curr`) at the target
 *         time `block.timestamp − twarWindowSec`.
 *
 * @dev Design:
 *      - Two snapshots (`prev`, `curr`) are stored. On every read, linear interpolation
 *        between them resolves an implied historical index at exactly `now − twarWindowSec`.
 *        The end of the TWAR window is always the live Aave index, so the window is a
 *        constant-length trailing one regardless of snapshot timing.
 *      - A keeper calls `poke()` at least once per `twarWindowSec`. `poke()` rotates
 *        `curr → prev` and captures the live Aave index into `curr`. Because the target
 *        time sits at the new `prev`'s timestamp right at the moment of poke, the
 *        interpolated historical value is continuous across the rotation — the quoted
 *        rate does NOT jump on poke. Poke is housekeeping on stored reference points,
 *        not a rate-producing event.
 *      - `minPokeIntervalSec` MUST be >= `twarWindowSec`; this guarantees that after
 *        any valid poke, `prev.timestamp <= now − twarWindowSec <= curr.timestamp`,
 *        so interpolation is always defined at the poke moment.
 *      - Liveness: if no poke happens within `twarWindowSec` of the last one, the target
 *        point slides past `curr.timestamp` and the oracle returns `isValid = false`
 *        until a fresh poke lands. This is a liveness concern, not a security one —
 *        no attacker can profit from staleness.
 *      - Slope is the first-order convexity derivative r² / (2*YEAR), constant across tenors.
 *      - Optional IRM floor: pass `_aaveDataProvider = address(0)` to disable. When enabled,
 *        the oracle reads the current interest-rate strategy for `asset` on every call and
 *        floors the realized TWAR at `R0` (Aave's base variable borrow rate). The realized
 *        rate cannot legitimately fall below R0 (rate is monotonic in U, U >= 0), so the
 *        floor only binds during the W-long absorption window after an upward `R0` change —
 *        giving immediate responsiveness to that case. Governance upgrades to Aave's IRM are
 *        picked up automatically on the next read.
 *      - No admin, no pause, no signer gating.
 */
contract AaveIndexBaseRateV1 is ITenorRateOracle, ReentrancyGuard, ERC165 {

    // ============ Constants ============

    uint256 public constant SECONDS_IN_YEAR = 365 days;
    uint256 public constant WAD = 1e18;

    /// @notice Upper bound on the per-tenor compounding exponent u = r·T/YEAR (WAD) that
    ///         `_applyTenorBump` exponentiates. Kept below both expWad's input ceiling
    ///         (~135.3e18) and the int256-overflow threshold of the post-exp scaling
    ///         (`(fWad - WAD)·YEAR` overflows once u exceeds ~118e18). A read whose exponent
    ///         exceeds this returns isValid=false instead of reverting. A real rate·tenor
    ///         product never approaches it (u = r·T/YEAR; even 200% APR over 100y is ~2).
    int256 internal constant MAX_BUMP_EXPONENT_WAD = 100e18;

    // ============ Immutables ============

    ICumulativeRateOracle public immutable source;

    /// @notice Trailing TWAR window length in seconds (e.g., 12 hours).
    ///         The oracle quotes the annualized growth of the Aave index over
    ///         (now − twarWindowSec, now].
    uint256 public immutable twarWindowSec;

    /// @notice Minimum seconds between consecutive pokes. Must be >= twarWindowSec
    ///         to guarantee the new `prev` is old enough to bracket the TWAR target
    ///         immediately after rotation.
    uint256 public immutable minPokeIntervalSec;

    /// @notice Aave ProtocolDataProvider. address(0) disables the floor.
    IAaveProtocolDataProvider public immutable aaveDataProvider;

    /// @notice Aave reserve asset used to look up the current interest-rate strategy.
    ///         Ignored when `aaveDataProvider == address(0)`.
    address public immutable asset;

    // ============ Storage ============

    string private _description;

    struct Checkpoint {
        uint64 timestamp;
        uint192 rayIndex;
    }

    /// @notice Older of the two stored snapshots. Left endpoint of the interpolation
    ///         range used to derive the historical index at `now − twarWindowSec`.
    Checkpoint public prev;

    /// @notice Newer of the two stored snapshots. Right endpoint of the interpolation
    ///         range. Promoted to `prev` on the next poke.
    Checkpoint public curr;

    // ============ Events ============

    event Poked(uint256 timestamp, uint256 rayIndex);

    // ============ Errors ============

    error SourceInvalid();
    error TooSoon();
    error IndexNonMonotonic();
    error ZeroAddress();
    error ZeroInterval();
    error PokeIntervalTooShort();

    // ============ Constructor ============

    /**
     * @param _source             Aave cumulative-index source for this asset/side.
     * @param _aaveDataProvider   Aave ProtocolDataProvider. Pass address(0) to disable the floor.
     * @param _asset              Aave reserve asset (required if floor enabled; ignored otherwise).
     * @param _twarWindowSec      Trailing TWAR window length in seconds (e.g., 12 hours).
     * @param _minPokeIntervalSec Minimum seconds between consecutive pokes. Must be >= twarWindowSec.
     * @param desc_               Human-readable oracle description.
     */
    constructor(
        ICumulativeRateOracle _source,
        address _aaveDataProvider,
        address _asset,
        uint256 _twarWindowSec,
        uint256 _minPokeIntervalSec,
        string memory desc_
    ) {
        if (address(_source) == address(0)) revert ZeroAddress();
        if (_twarWindowSec == 0) revert ZeroInterval();
        // minPokeIntervalSec must be >= twarWindowSec so that immediately after any
        // valid poke, prev.timestamp <= now - twarWindowSec (bracketing holds).
        if (_minPokeIntervalSec < _twarWindowSec) revert PokeIntervalTooShort();
        if (_aaveDataProvider != address(0) && _asset == address(0)) revert ZeroAddress();

        source = _source;
        aaveDataProvider = IAaveProtocolDataProvider(_aaveDataProvider);
        asset = _asset;
        twarWindowSec = _twarWindowSec;
        minPokeIntervalSec = _minPokeIntervalSec;
        _description = desc_;

        (uint256 idx, bool ok) = _source.getCumulativeIndex();
        if (!ok) revert SourceInvalid();
        curr = Checkpoint({ timestamp: uint64(block.timestamp), rayIndex: uint192(idx) });
        prev = curr;
    }

    // ============ Metadata ============

    function decimals() external pure returns (uint8) {
        return 18;
    }

    function description() external view returns (string memory) {
        return _description;
    }

    /// @inheritdoc ERC165
    function supportsInterface(bytes4 interfaceId) public view virtual override(ERC165) returns (bool) {
        return interfaceId == type(IOracleMetadata).interfaceId
            || interfaceId == type(ITenorRateOracle).interfaceId
            || super.supportsInterface(interfaceId);
    }

    // ============ Mutation ============

    /// @notice Permissionless snapshot refresh — promotes `curr` to `prev` and captures
    ///         the live Aave index into `curr`. Gated by `minPokeIntervalSec` so that
    ///         the target time `now − twarWindowSec` is always bracketed by the stored
    ///         snapshot pair immediately after rotation.
    /// @dev    Poke only updates stored reference points; the interpolated historical
    ///         index at the target time is continuous across rotation, so the quoted
    ///         rate does NOT jump on poke.
    function poke() external nonReentrant {
        if (block.timestamp < uint256(curr.timestamp) + minPokeIntervalSec) revert TooSoon();

        (uint256 idx, bool ok) = source.getCumulativeIndex();
        if (!ok) revert SourceInvalid();
        if (idx < curr.rayIndex) revert IndexNonMonotonic();

        prev = curr;
        curr = Checkpoint({ timestamp: uint64(block.timestamp), rayIndex: uint192(idx) });
        emit Poked(block.timestamp, idx);
    }

    // ============ Views ============

    function getRateByTenor(uint256 tenorSeconds) external view returns (int256 rate, bool isValid) {
        if (tenorSeconds == 0) return (0, false);
        (int256 r, bool ok) = _realizedTwar();
        if (!ok) return (0, false);
        (int256 bumped, bool bok) = _applyTenorBump(r, tenorSeconds);
        if (!bok) return (0, false);
        return (bumped, true);
    }

    function getRates(uint256[] calldata tenorSeconds) external view returns (int256[] memory rates, bool isValid) {
        rates = new int256[](tenorSeconds.length);
        for (uint256 i = 0; i < tenorSeconds.length; i++) {
            if (tenorSeconds[i] == 0) return (rates, false);
        }
        (int256 r, bool ok) = _realizedTwar();
        if (!ok) return (rates, false);
        for (uint256 i = 0; i < tenorSeconds.length; i++) {
            (int256 bumped, bool bok) = _applyTenorBump(r, tenorSeconds[i]);
            if (!bok) return (rates, false);
            rates[i] = bumped;
        }
        return (rates, true);
    }

    // ============ Internal ============

    /// @dev Returns the continuously-compounded annualized TWAR over (now − twarWindowSec, now], using
    ///      linear interpolation between `prev` and `curr` to resolve the historical
    ///      Aave index at the start of the window. Floored at Aave's `R0` if
    ///      `aaveDataProvider` is configured.
    ///
    ///      Invalid when:
    ///        - Not yet bootstrapped (prev == curr).
    ///        - Source oracle invalid or live index below the last snapshot.
    ///        - Target time past `curr.timestamp` (keeper fell behind — needs fresh poke).
    ///        - IRM floor configured and Aave call reverts.
    function _realizedTwar() internal view returns (int256 rWad, bool ok) {
        if (prev.timestamp == curr.timestamp) return (0, false); // not bootstrapped

        (uint256 liveIdx, bool sourceOk) = source.getCumulativeIndex();
        if (!sourceOk) return (0, false);
        if (liveIdx < uint256(curr.rayIndex)) return (0, false);

        // TWAR target: exactly `twarWindowSec` ago.
        // If the chain is too young, refuse rather than underflow.
        if (block.timestamp < twarWindowSec) return (0, false);
        uint256 targetTime = block.timestamp - twarWindowSec;

        // Target must be bracketed by the stored snapshot pair.
        //   targetTime > curr.timestamp → keeper fell behind; oracle stale until next poke.
        //   targetTime < prev.timestamp → impossible if minPokeIntervalSec >= twarWindowSec,
        //     but guarded defensively.
        if (targetTime > uint256(curr.timestamp)) return (0, false);
        if (targetTime < uint256(prev.timestamp)) return (0, false);

        // Linear interpolation: historicalIdx = prev + (curr − prev) * (target − prev.ts) / span
        uint256 span = uint256(curr.timestamp) - uint256(prev.timestamp);
        uint256 offset = targetTime - uint256(prev.timestamp);
        uint256 pRay = uint256(prev.rayIndex);
        uint256 cRay = uint256(curr.rayIndex);
        // curr.rayIndex >= prev.rayIndex by IndexNonMonotonic guard on poke.
        uint256 historicalIdx = pRay + ((cRay - pRay) * offset) / span;

        if (liveIdx < historicalIdx) return (0, false);

        // Ratio of current-to-historical, scaled to WAD.
        uint256 ratioWad = (liveIdx * WAD) / historicalIdx;
        if (ratioWad < WAD) return (0, false);

        // Continuously-compounded annualized rate over the fixed TWAR window.
        // ln(ratio) is exact; pairs symmetrically with the expWad in _applyTenorBump.
        int256 rawRate = (FixedPointMathLib.lnWad(int256(ratioWad)) * int256(SECONDS_IN_YEAR))
            / int256(twarWindowSec);

        // Optional: floor at Aave's R0 (base variable borrow rate) for the asset.
        if (address(aaveDataProvider) != address(0)) {
            (uint256 floorWad, bool floorOk) = _readFloor();
            if (!floorOk) return (0, false);
            if (rawRate < int256(floorWad)) rawRate = int256(floorWad);
        }

        return (rawRate, true);
    }

    /// @dev Reads `R0` (base variable borrow rate) from Aave's current rate strategy for
    ///      `asset` as the floor (WAD). Uses try/catch so Aave failures produce
    ///      `isValid=false` rather than reverting reads.
    function _readFloor() internal view returns (uint256 floorWad, bool ok) {
        try aaveDataProvider.getInterestRateStrategyAddress(asset) returns (address strategy) {
            if (strategy == address(0)) return (0, false);
            try IAaveRateStrategy(strategy).getBaseVariableBorrowRate(asset) returns (uint256 baseRay) {
                return (baseRay / 1e9, true); // RAY → WAD
            } catch { return (0, false); }
        } catch { return (0, false); }
    }

    /// @dev baseRate(T) = (expWad(r·T/YEAR) − 1) · YEAR / T, all WAD.
    function _applyTenorBump(int256 rWad, uint256 tenorSeconds) internal pure returns (int256 bumped, bool ok) {
        // Zero tenor is invalid: the final divide-by-tenor would panic for a positive rate, and the
        // non-positive shortcut below would otherwise mark a zero tenor valid. Fail closed here so
        // the pure helper rejects it consistently regardless of caller.
        if (tenorSeconds == 0) return (0, false);
        if (rWad <= 0) return (rWad, true);
        // Bound the tenor BEFORE multiplying so an extreme tenorSeconds fails closed
        // (isValid=false) instead of overflowing the rWad*tenor product (revert) or wrapping the
        // uint->int cast. Dividing first keeps the bound itself overflow-free; any tenor at or
        // below it keeps rWad*tenor <= MAX_BUMP_EXPONENT_WAD*YEAR, well inside int256.
        uint256 maxTenor = uint256((MAX_BUMP_EXPONENT_WAD * int256(SECONDS_IN_YEAR)) / rWad);
        if (tenorSeconds > maxTenor) return (0, false);
        int256 uWad = (rWad * int256(tenorSeconds)) / int256(SECONDS_IN_YEAR);
        int256 fWad = FixedPointMathLib.expWad(uWad);
        return (((fWad - int256(WAD)) * int256(SECONDS_IN_YEAR)) / int256(tenorSeconds), true);
    }
}
