// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Ownable2Step, Ownable } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { ERC165 } from "@openzeppelin/contracts/utils/introspection/ERC165.sol";
import { ITenorRateOracle, IOracleMetadata } from "../../../interfaces/External.sol";
import { SwapFormulas } from "../../../lib/SwapFormulas.sol";
import { FixedPointMathLib } from "solady/src/utils/FixedPointMathLib.sol";

/// @notice Aave V3 ProtocolDataProvider — direct read of utilization-relevant totals
///         and the active interest rate strategy address for a given asset.
interface IAaveProtocolDataProvider {
    function getReserveData(address asset) external view returns (
        uint256, // unbacked
        uint256, // accruedToTreasuryScaled
        uint256 totalAToken,
        uint256 totalStableDebt,
        uint256 totalVariableDebt,
        uint256, // liquidityRate
        uint256, // variableBorrowRate
        uint256, // stableBorrowRate
        uint256, // averageStableBorrowRate
        uint256, // liquidityIndex
        uint256, // variableBorrowIndex
        uint40   // lastUpdateTimestamp
    );
    function getInterestRateStrategyAddress(address asset) external view returns (address);
}

/// @notice Aave V3 DefaultReserveInterestRateStrategy (V3.2+ asset-keyed ABI) — RAY (1e27).
interface IAaveRateStrategy {
    function getBaseVariableBorrowRate(address asset) external view returns (uint256);
    function getVariableRateSlope1(address asset)     external view returns (uint256);
    function getVariableRateSlope2(address asset)     external view returns (uint256);
    function getOptimalUsageRatio(address asset)      external view returns (uint256);
}

/**
 * @title AaveParametricBaseRateV1
 * @notice Kink-anchored, parametric base-rate oracle (POC). Replaces the smoothed
 *         inception-rate anchor used by `AaveIndexBaseRateV1` with the live
 *         kink rate `R0 + R1` and prices the deviation from the kink rate using
 *         off-chain-computed empirical statistics (mu^p50_above, mu^p50_below)
 *         per (utilization-bucket, tenor-bucket) cell.
 *
 *         Note on naming: unlike `AaveIndexBaseRateV1` — which produces a TWAR
 *         of *rate* via Aave's cumulative borrow index — this contract uses a TWAR
 *         of *utilization* purely as an internal bucketing input. The output base
 *         rate is parametric, not a TWAR, so the "Twar" prefix is dropped.
 *
 *         Per-call APR exponent:
 *
 *             apr = (R0 + R1)
 *                 + R2 / (1 - U*) * mu^p50_above(x, tau)
 *                 + R1 / U*       * mu^p50_below(x, tau)
 *
 *         Per-tenor APY (matches `AaveIndexBaseRateV1`'s convention):
 *
 *             baseRate(tau) = (exp(apr * tau / YEAR) - 1) * YEAR / tau
 *
 *         where:
 *           - R0, R1, R2, U* are read live from Aave's interest rate strategy
 *             on every call (RAY -> WAD), so governance changes propagate
 *             automatically without admin action.
 *           - x is the normalized distance from kink of the trailing
 *             `twarWindowSec` TWAR of utilization U:
 *               x = (U_TWAR - U*) / (1 - U*)   if U_TWAR >= U*
 *               x = (U_TWAR - U*) / U*         if U_TWAR <  U*
 *           - mu^p50_above >= 0 and mu^p50_below <= 0 by construction; both are
 *             governance-set per (xBucket, tenorBucket) cell via setMuCell /
 *             setMuBatch.
 *
 * @dev Utilization sourcing:
 *      U = (totalStableDebt + totalVariableDebt) / totalAToken
 *      read directly from `IAaveProtocolDataProvider.getReserveData`. This matches
 *      what Aave's IRM consumes (modulo unbacked / virtual accounting, which is
 *      negligible in normal markets) and is robust to IRM contract upgrades.
 *
 * @dev Utilization TWAR is integrated via the trapezoidal rule between snapshot
 *      pairs. `poke()` reads live U, integrates from the previous snapshot to
 *      `now`, and rotates curr -> prev. Reads extrapolate cumulative-U up to
 *      `now` using the live U, so the trailing window is exactly `twarWindowSec`.
 *
 * @dev POC LIMITATIONS — DO NOT DEPLOY TO PROD WITHOUT ADDRESSING:
 *      - No timelock or rate cap on `setMuCell` / `setMuBatch`. Owner key
 *        compromise enables direct base-rate manipulation. Production deployments
 *        MUST wrap behind a multisig and likely add cadence + magnitude caps
 *        before live trading.
 *      - mu tables freeze the regime at the time of the last `setMuBatch`. Aave
 *        governance changes to U* invalidate the table immediately; an off-chain
 *        admin must detect via `ReserveInterestRateStrategyChanged` and push a
 *        refreshed table. The contract has no on-chain detection.
 *      - Bucket boundary discontinuities — base rate steps when x crosses a
 *        boundary. Acceptable for POC; v2 plans kernel smoothing.
 *      - Below-kink base rate uses the median, so cross-kink jump risk is
 *        under-priced. Premiums (out of scope here) absorb tail via
 *        mu^p95_above.
 *      - Two-snapshot trapezoidal integration of U is coarse — single snapshot
 *        per `minPokeIntervalSec`. Higher poke cadence improves fidelity but
 *        costs gas.
 */
contract AaveParametricBaseRateV1 is ITenorRateOracle, Ownable2Step, ReentrancyGuard, ERC165 {

    // ============ Constants ============

    uint256 public constant SECONDS_IN_YEAR = 365 days;
    uint256 public constant WAD = 1e18;
    int256  public constant WAD_INT = 1e18;

    /// @notice Upper bound on the per-tenor compounding exponent u = apr·T/YEAR (WAD) that
    ///         `_applyTenorBump` exponentiates. Kept below both expWad's input ceiling
    ///         (~135.3e18) and the int256-overflow threshold of the post-exp scaling
    ///         (`(fWad - WAD)·YEAR` overflows once u exceeds ~118e18). A read whose exponent
    ///         exceeds this returns isValid=false instead of reverting. A real rate·tenor
    ///         product never approaches it (u = apr·T/YEAR; even 200% APR over 100y is ~2).
    int256 internal constant MAX_BUMP_EXPONENT_WAD = 100e18;

    /// @notice Number of utilization buckets along the normalized x axis. Boundaries
    ///         (in WAD): -0.50, -0.20, -0.05, 0.00, +0.05, +0.20, +0.50. Bucket 3 is
    ///         (-0.05, 0.00] (closed at 0); bucket 4 is (0.00, +0.05].
    uint8 public constant X_BUCKETS = 8;

    // ============ Immutables ============

    IAaveProtocolDataProvider public immutable aaveDataProvider;
    address public immutable asset;

    /// @notice Trailing TWAR window length for utilization in seconds (e.g., 12 hours).
    uint256 public immutable twarWindowSec;

    /// @notice Minimum seconds between consecutive pokes. Must be >= twarWindowSec
    ///         to guarantee that immediately after rotation, prev/curr bracket the
    ///         TWAR target time.
    uint256 public immutable minPokeIntervalSec;

    // ============ Storage ============

    /// @dev Tenor bucket boundaries in seconds, strictly increasing. A tenor `tau`
    ///      maps to the smallest index `i` with `tau <= tenorBucketsSec[i]`; tenors
    ///      longer than the last boundary clamp to the last bucket.
    uint256[] public tenorBucketsSec;

    string private _description;

    /// @dev Snapshot of utilization plus the trapezoidal integral of U over time.
    ///      Packed into one storage slot: 8 + 8 + 16 = 32 bytes.
    ///      - utilWad in [0, WAD] -> uint64 with headroom (WAD ~= 2^60).
    ///      - cumUtilWadSec in WAD-seconds -> uint128 holds ~1e13 years at U=1.
    struct Checkpoint {
        uint64  timestamp;
        uint64  utilWad;
        uint128 cumUtilWadSec;
    }
    Checkpoint public prev;
    Checkpoint public curr;

    /// @dev mu cell stored per (xBucket, tenorBucket). Two int64 values + a bool
    ///      packed into one storage slot. WAD-scaled — values are bounded in
    ///      [-WAD, WAD] for above (>= 0) and below (<= 0).
    struct MuCell {
        int64  muAboveWad;
        int64  muBelowWad;
        bool   populated;
    }
    /// @notice mu table indexed as muTable[xBucketIdx][tenorBucketIdx].
    mapping(uint8 => mapping(uint8 => MuCell)) public muTable;

    // ============ Events ============

    event Poked(uint64 timestamp, uint64 utilWad, uint128 cumUtilWadSec);
    event MuCellUpdated(uint8 indexed xBucket, uint8 indexed tenorBucket, int64 muAboveWad, int64 muBelowWad);

    // ============ Errors ============

    error ZeroAddress();
    error ZeroInterval();
    error PokeIntervalTooShort();
    error TenorBucketsEmpty();
    error TenorBucketsNotMonotonic();
    error TooSoon();
    error InvalidUtilization();
    error InvalidIrm();
    error MuAboveNegative();
    error MuBelowPositive();
    error MuOutOfRange();
    error BucketIndexOOB();
    error BatchLengthMismatch();

    // ============ Constructor ============

    /**
     * @param _aaveDataProvider Aave V3 ProtocolDataProvider (for U + strategy address).
     * @param _asset            Aave reserve asset.
     * @param _twarWindowSec    Trailing utilization-TWAR window length in seconds.
     * @param _minPokeIntervalSec Minimum seconds between pokes; must be >= twarWindowSec.
     * @param _tenorBucketsSec  Strictly increasing tenor bucket upper boundaries in seconds.
     * @param desc_             Human-readable description.
     */
    constructor(
        address _aaveDataProvider,
        address _asset,
        uint256 _twarWindowSec,
        uint256 _minPokeIntervalSec,
        uint256[] memory _tenorBucketsSec,
        string memory desc_
    ) Ownable(msg.sender) {
        if (_aaveDataProvider == address(0)) revert ZeroAddress();
        if (_asset == address(0)) revert ZeroAddress();
        if (_twarWindowSec == 0) revert ZeroInterval();
        if (_minPokeIntervalSec < _twarWindowSec) revert PokeIntervalTooShort();
        if (_tenorBucketsSec.length == 0) revert TenorBucketsEmpty();
        for (uint256 i = 1; i < _tenorBucketsSec.length; i++) {
            if (_tenorBucketsSec[i] <= _tenorBucketsSec[i - 1]) revert TenorBucketsNotMonotonic();
        }

        aaveDataProvider = IAaveProtocolDataProvider(_aaveDataProvider);
        asset = _asset;
        twarWindowSec = _twarWindowSec;
        minPokeIntervalSec = _minPokeIntervalSec;
        tenorBucketsSec = _tenorBucketsSec;
        _description = desc_;

        // Seed both checkpoints to the same value so reads return invalid until the
        // first real poke produces a non-degenerate prev/curr pair.
        (uint256 uWad, bool uOk) = _readU();
        if (!uOk) revert InvalidUtilization();

        Checkpoint memory seed = Checkpoint({
            timestamp: uint64(block.timestamp),
            utilWad: uint64(uWad),
            cumUtilWadSec: 0
        });
        prev = seed;
        curr = seed;
    }

    // ============ Metadata ============

    function decimals() external pure returns (uint8) {
        return 18;
    }

    function description() external view returns (string memory) {
        return _description;
    }

    function tenorBucketCount() external view returns (uint256) {
        return tenorBucketsSec.length;
    }

    /// @inheritdoc ERC165
    function supportsInterface(bytes4 interfaceId) public view virtual override(ERC165) returns (bool) {
        return interfaceId == type(IOracleMetadata).interfaceId
            || interfaceId == type(ITenorRateOracle).interfaceId
            || super.supportsInterface(interfaceId);
    }

    // ============ Mutation ============

    /// @notice Permissionless utilization snapshot rotation. Reads live U, integrates
    ///         the trapezoidal area between the previous snapshot and `now`, and
    ///         rotates curr -> prev with the new measurement.
    function poke() external nonReentrant {
        if (block.timestamp < uint256(curr.timestamp) + minPokeIntervalSec) revert TooSoon();

        (uint256 uWad, bool ok) = _readU();
        if (!ok) revert InvalidUtilization();

        uint256 dt = block.timestamp - uint256(curr.timestamp);
        // Trapezoidal: area = (U_prev + U_now) / 2 * dt.
        // (uWad + curr.utilWad) <= 2*WAD < 2^61, dt typically < 2^32, product < 2^93 — fits uint128.
        uint256 areaWadSec = (uint256(curr.utilWad) + uWad) * dt / 2;
        uint128 newCum = curr.cumUtilWadSec + uint128(areaWadSec);

        prev = curr;
        curr = Checkpoint({
            timestamp: uint64(block.timestamp),
            utilWad: uint64(uWad),
            cumUtilWadSec: newCum
        });
        emit Poked(curr.timestamp, curr.utilWad, curr.cumUtilWadSec);
    }

    // ============ Admin (μ table) ============

    /// @notice Set a single (xBucket, tenorBucket) mu cell. Sign constraints enforced:
    ///         muAboveWad must be >= 0, muBelowWad must be <= 0; both bounded by [-WAD, WAD].
    function setMuCell(
        uint8 xBucket,
        uint8 tenorBucket,
        int64 muAboveWad,
        int64 muBelowWad
    ) external onlyOwner {
        _validateAndStore(xBucket, tenorBucket, muAboveWad, muBelowWad);
    }

    /// @notice Batch update many (xBucket, tenorBucket) cells in one call. All four
    ///         arrays must be the same length.
    function setMuBatch(
        uint8[] calldata xBuckets,
        uint8[] calldata tenorBuckets,
        int64[] calldata muAboves,
        int64[] calldata muBelows
    ) external onlyOwner {
        uint256 len = xBuckets.length;
        if (tenorBuckets.length != len || muAboves.length != len || muBelows.length != len) {
            revert BatchLengthMismatch();
        }
        for (uint256 i = 0; i < len; i++) {
            _validateAndStore(xBuckets[i], tenorBuckets[i], muAboves[i], muBelows[i]);
        }
    }

    function _validateAndStore(uint8 xBucket, uint8 tenorBucket, int64 muAboveWad, int64 muBelowWad) internal {
        if (xBucket >= X_BUCKETS) revert BucketIndexOOB();
        if (tenorBucket >= tenorBucketsSec.length) revert BucketIndexOOB();
        if (muAboveWad < 0) revert MuAboveNegative();
        if (muBelowWad > 0) revert MuBelowPositive();
        if (muAboveWad > int64(int256(WAD)) || muBelowWad < -int64(int256(WAD))) revert MuOutOfRange();

        muTable[xBucket][tenorBucket] = MuCell({
            muAboveWad: muAboveWad,
            muBelowWad: muBelowWad,
            populated: true
        });
        emit MuCellUpdated(xBucket, tenorBucket, muAboveWad, muBelowWad);
    }

    // ============ Views (ITenorRateOracle) ============

    function getRateByTenor(uint256 tenorSeconds) external view returns (int256 rate, bool isValid) {
        (int256 aprWad, bool ok) = _baseRateApr(tenorSeconds);
        if (!ok) return (0, false);
        (int256 bumped, bool bok) = _applyTenorBump(aprWad, tenorSeconds);
        if (!bok) return (0, false);
        return (bumped, true);
    }

    function getRates(uint256[] calldata tenorSecondsArr) external view returns (int256[] memory rates, bool isValid) {
        rates = new int256[](tenorSecondsArr.length);
        // Pricing inputs that don't depend on tenor — read once.
        (uint256 uTwar, bool twarOk) = _utilizationTwar();
        (uint256 R0, uint256 R1, uint256 R2, uint256 ustar, bool irmOk) = _readIrm();
        if (!twarOk || !irmOk) return (rates, false);
        if (ustar == 0 || ustar >= WAD) return (rates, false);

        int256 xWad = _normalizedX(uTwar, ustar);
        uint8 xIdx = _xBucketIdx(xWad);

        for (uint256 i = 0; i < tenorSecondsArr.length; i++) {
            uint256 tau = tenorSecondsArr[i];
            uint8 tIdx = _tenorBucketIdx(tau);
            MuCell memory cell = muTable[xIdx][tIdx];
            if (!cell.populated) return (new int256[](tenorSecondsArr.length), false);

            int256 aprWad = _aprFromComponents(R0, R1, R2, ustar, cell.muAboveWad, cell.muBelowWad);
            (int256 bumped, bool bok) = _applyTenorBump(aprWad, tau);
            if (!bok) return (rates, false);
            rates[i] = bumped;
        }
        return (rates, true);
    }

    // ============ Internal: pricing pipeline ============

    /// @dev End-to-end pricing for a single tenor. Returns the APR exponent (WAD)
    ///      pre-tenor-bump, plus a validity flag.
    function _baseRateApr(uint256 tenorSeconds) internal view returns (int256 aprWad, bool ok) {
        (uint256 uTwar, bool twarOk) = _utilizationTwar();
        if (!twarOk) return (0, false);
        (uint256 R0, uint256 R1, uint256 R2, uint256 ustar, bool irmOk) = _readIrm();
        if (!irmOk) return (0, false);
        if (ustar == 0 || ustar >= WAD) return (0, false);

        int256 xWad = _normalizedX(uTwar, ustar);
        uint8 xIdx = _xBucketIdx(xWad);
        uint8 tIdx = _tenorBucketIdx(tenorSeconds);

        MuCell memory cell = muTable[xIdx][tIdx];
        if (!cell.populated) return (0, false);

        return (_aprFromComponents(R0, R1, R2, ustar, cell.muAboveWad, cell.muBelowWad), true);
    }

    /// @dev apr = (R0 + R1) + (R2/(1-U*)) * muAbove + (R1/U*) * muBelow, all WAD.
    function _aprFromComponents(
        uint256 R0,
        uint256 R1,
        uint256 R2,
        uint256 ustar,
        int64 muAboveWad,
        int64 muBelowWad
    ) internal pure returns (int256 aprWad) {
        // Caller has already gated on 0 < ustar < WAD.
        int256 oneMinusUstar = int256(WAD - ustar);
        int256 ustarInt = int256(ustar);

        // R2/(1-U*) and R1/U* are both WAD-scale rate-per-unit-utilization slopes.
        int256 aboveSlope = int256(R2) * WAD_INT / oneMinusUstar;  // WAD
        int256 belowSlope = int256(R1) * WAD_INT / ustarInt;       // WAD

        int256 aboveTerm = aboveSlope * int256(muAboveWad) / WAD_INT;  // WAD; >= 0
        int256 belowTerm = belowSlope * int256(muBelowWad) / WAD_INT;  // WAD; <= 0

        aprWad = int256(R0 + R1) + aboveTerm + belowTerm;
    }

    /// @dev baseRate(tau) = (exp(apr * tau / YEAR) - 1) * YEAR / tau, all WAD. Matches
    ///      the existing `AaveIndexBaseRateV1._applyTenorBump`. For non-positive
    ///      apr we passthrough — the convexity bump is monotone-increasing only when
    ///      apr > 0; the convention elsewhere is to leave non-positive rates as-is.
    function _applyTenorBump(int256 aprWad, uint256 tenorSeconds) internal pure returns (int256 bumped, bool ok) {
        // Zero tenor is invalid: the final divide-by-tenor would panic for a positive rate, and the
        // non-positive shortcut below would otherwise mark a zero tenor valid. Fail closed here so
        // the pure helper rejects it consistently regardless of caller.
        if (tenorSeconds == 0) return (0, false);
        if (aprWad <= 0) return (aprWad, true);
        // Bound the tenor BEFORE multiplying so an extreme tenorSeconds fails closed
        // (isValid=false) instead of overflowing the aprWad*tenor product (revert) or wrapping
        // the uint->int cast. Dividing first keeps the bound itself overflow-free; any tenor at
        // or below it keeps aprWad*tenor <= MAX_BUMP_EXPONENT_WAD*YEAR, well inside int256.
        uint256 maxTenor = uint256((MAX_BUMP_EXPONENT_WAD * int256(SECONDS_IN_YEAR)) / aprWad);
        if (tenorSeconds > maxTenor) return (0, false);
        int256 uWad = (aprWad * int256(tenorSeconds)) / int256(SECONDS_IN_YEAR);
        int256 fWad = FixedPointMathLib.expWad(uWad);
        return (((fWad - WAD_INT) * int256(SECONDS_IN_YEAR)) / int256(tenorSeconds), true);
    }

    // ============ Internal: utilization TWAR ============

    /// @dev Returns the trailing-window TWAR of utilization over (now - W, now].
    ///      Linear interpolation between prev/curr resolves cumUtil at the historical
    ///      endpoint; the live U extends curr's cumUtil up to `now` via trapezoidal
    ///      integration. Invalid when not bootstrapped, source read fails, the target
    ///      time slides past curr (keeper fell behind), or the chain is too young.
    function _utilizationTwar() internal view returns (uint256 uTwarWad, bool ok) {
        if (prev.timestamp == curr.timestamp) return (0, false); // not bootstrapped

        if (block.timestamp < twarWindowSec) return (0, false);
        uint256 targetTime = block.timestamp - twarWindowSec;

        // Target must be bracketed by prev/curr. With minPokeIntervalSec >= twarWindowSec
        // we always have prev.timestamp <= now - W <= curr.timestamp immediately after a
        // valid poke; if the keeper falls behind, target slides past curr -> invalid.
        if (targetTime > uint256(curr.timestamp)) return (0, false);
        if (targetTime < uint256(prev.timestamp)) return (0, false);

        (uint256 uLive, bool uOk) = _readU();
        if (!uOk) return (0, false);

        // Linear interpolation of cumUtil at the historical endpoint.
        uint256 span = uint256(curr.timestamp) - uint256(prev.timestamp);
        uint256 offset = targetTime - uint256(prev.timestamp);
        uint256 pCum = uint256(prev.cumUtilWadSec);
        uint256 cCum = uint256(curr.cumUtilWadSec);
        // cCum >= pCum because U is non-negative; prev<=curr in time.
        uint256 cumAtTarget = pCum + ((cCum - pCum) * offset) / span;

        // Trapezoidal extension from curr.timestamp up to now using live U.
        uint256 dt = block.timestamp - uint256(curr.timestamp);
        uint256 cumAtNow = cCum + ((uint256(curr.utilWad) + uLive) * dt) / 2;

        // Average over the window.
        uTwarWad = (cumAtNow - cumAtTarget) / twarWindowSec;
        if (uTwarWad > WAD) uTwarWad = WAD; // defensive cap; rounding can never exceed by >1 ulp
        return (uTwarWad, true);
    }

    /// @dev Direct read of U from Aave's data provider. Matches the IRM's input:
    ///      U = totalDebt / totalAToken. Robust to IRM contract upgrades because
    ///      it doesn't depend on the IRM formula's shape.
    function _readU() internal view returns (uint256 uWad, bool ok) {
        try aaveDataProvider.getReserveData(asset) returns (
            uint256, uint256, uint256 totalAToken, uint256 totalStableDebt, uint256 totalVariableDebt,
            uint256, uint256, uint256, uint256, uint256, uint256, uint40
        ) {
            if (totalAToken == 0) return (0, false);
            uint256 totalDebt = totalStableDebt + totalVariableDebt;
            uWad = (totalDebt * WAD) / totalAToken;
            if (uWad > WAD) uWad = WAD; // defensive
            return (uWad, true);
        } catch {
            return (0, false);
        }
    }

    // ============ Internal: IRM scalars ============

    /// @dev Reads (R0, R1, R2, U*) from Aave's currently-active rate strategy for
    ///      `asset`. Convert RAY -> WAD (divide by 1e9). Wrapped in try/catch so
    ///      Aave failures produce isValid=false instead of reverting reads.
    function _readIrm() internal view returns (uint256 R0, uint256 R1, uint256 R2, uint256 ustar, bool ok) {
        address strategy;
        try aaveDataProvider.getInterestRateStrategyAddress(asset) returns (address s) {
            strategy = s;
        } catch {
            return (0, 0, 0, 0, false);
        }
        if (strategy == address(0)) return (0, 0, 0, 0, false);

        try IAaveRateStrategy(strategy).getBaseVariableBorrowRate(asset) returns (uint256 r0Ray) {
            try IAaveRateStrategy(strategy).getVariableRateSlope1(asset) returns (uint256 r1Ray) {
                try IAaveRateStrategy(strategy).getVariableRateSlope2(asset) returns (uint256 r2Ray) {
                    try IAaveRateStrategy(strategy).getOptimalUsageRatio(asset) returns (uint256 uRay) {
                        return (r0Ray / 1e9, r1Ray / 1e9, r2Ray / 1e9, uRay / 1e9, true);
                    } catch { return (0, 0, 0, 0, false); }
                } catch { return (0, 0, 0, 0, false); }
            } catch { return (0, 0, 0, 0, false); }
        } catch { return (0, 0, 0, 0, false); }
    }

    // ============ Internal: bucketing ============

    /// @dev Normalized signed distance from kink in WAD. >= 0 above kink, < 0 below.
    ///      Range is [-WAD, +WAD]. Caller has gated on 0 < ustar < WAD so neither
    ///      denominator can be zero.
    function _normalizedX(uint256 uTwar, uint256 ustar) internal pure returns (int256 xWad) {
        if (uTwar >= ustar) {
            uint256 num = uTwar - ustar;
            uint256 den = WAD - ustar;
            xWad = int256((num * WAD) / den);
        } else {
            uint256 num = ustar - uTwar;
            xWad = -int256((num * WAD) / ustar);
        }
    }

    /// @dev Map signed normalized x (WAD) to one of 8 buckets. Boundaries match
    ///      the spec: {-0.5, -0.2, -0.05, 0, +0.05, +0.2, +0.5}, with bucket 3
    ///      closed at 0 (i.e., x=0 falls into the "(-0.05, 0]" bucket).
    function _xBucketIdx(int256 xWad) internal pure returns (uint8) {
        if (xWad <= -5e17) return 0; // x <= -0.50
        if (xWad <= -2e17) return 1; // (-0.50, -0.20]
        if (xWad <= -5e16) return 2; // (-0.20, -0.05]
        if (xWad <= 0)     return 3; // (-0.05, 0.00]
        if (xWad <= 5e16)  return 4; // ( 0.00, +0.05]
        if (xWad <= 2e17)  return 5; // (+0.05, +0.20]
        if (xWad <= 5e17)  return 6; // (+0.20, +0.50]
        return 7;                    // > +0.50
    }

    /// @dev Step lookup over `tenorBucketsSec`. Tenors above the last boundary
    ///      clamp to the last bucket; tenors at or below the first boundary fall
    ///      into bucket 0.
    function _tenorBucketIdx(uint256 tau) internal view returns (uint8) {
        uint256 len = tenorBucketsSec.length;
        for (uint256 i = 0; i < len; i++) {
            if (tau <= tenorBucketsSec[i]) return uint8(i);
        }
        return uint8(len - 1);
    }
}
