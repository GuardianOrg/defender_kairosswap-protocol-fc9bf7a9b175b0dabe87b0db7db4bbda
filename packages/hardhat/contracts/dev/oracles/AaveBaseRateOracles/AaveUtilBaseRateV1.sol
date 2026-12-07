// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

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
 * @title AaveUtilBaseRateV1
 * @notice Permissionless base-rate oracle that applies Aave's piecewise variable-borrow
 *         IRM to a trailing TWAR of utilization (typically 12 hours). Sister to
 *         `AaveIndexBaseRateV1`, which TWARs the cumulative borrow index of *rate*;
 *         this contract TWARs *utilization* and re-prices it through Aave's IRM scalars
 *         on every read.
 *
 *         APR exponent (WAD):
 *
 *             U_TWAR <= U*:   apr = R0 + (U_TWAR / U*) * R1
 *             U_TWAR >  U*:   apr = R0 + R1 + ((U_TWAR - U*) / (1 - U*)) * R2
 *
 *         Per-tenor APY (matches the existing oracles' convention):
 *
 *             baseRate(tau) = (exp(apr * tau / YEAR) - 1) * YEAR / tau
 *
 *         R0, R1, R2, U* are read live from Aave's interest rate strategy on every
 *         call (RAY -> WAD), so governance changes propagate automatically without
 *         admin action.
 *
 * @dev Utilization sourcing matches `AaveParametricBaseRateV1`:
 *      U = (totalStableDebt + totalVariableDebt) / totalAToken
 *      read directly from `IAaveProtocolDataProvider.getReserveData`. Robust to IRM
 *      contract upgrades because it doesn't depend on the IRM formula's shape.
 *
 * @dev Utilization TWAR is integrated via the trapezoidal rule between snapshot
 *      pairs. `poke()` reads live U, integrates from the previous snapshot to `now`,
 *      and rotates curr -> prev. Reads extrapolate cumulative-U up to `now` using the
 *      live U, so the trailing window is exactly `twarWindowSec`.
 *
 * @dev Liveness: if no poke happens within `twarWindowSec` of the last one, the TWAR
 *      target slides past `curr.timestamp` and the oracle returns `isValid = false`
 *      until a fresh poke lands. No admin, no pause, no signer gating.
 */
contract AaveUtilBaseRateV1 is ITenorRateOracle, ReentrancyGuard, ERC165 {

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

    string private _description;

    /// @dev Snapshot of utilization plus the trapezoidal integral of U over time.
    ///      Packed into one storage slot: 8 + 8 + 16 = 32 bytes.
    struct Checkpoint {
        uint64  timestamp;
        uint64  utilWad;
        uint128 cumUtilWadSec;
    }
    Checkpoint public prev;
    Checkpoint public curr;

    // ============ Events ============

    event Poked(uint64 timestamp, uint64 utilWad, uint128 cumUtilWadSec);

    // ============ Errors ============

    error ZeroAddress();
    error ZeroInterval();
    error PokeIntervalTooShort();
    error TooSoon();
    error InvalidUtilization();

    // ============ Constructor ============

    /**
     * @param _aaveDataProvider Aave V3 ProtocolDataProvider (for U + strategy address).
     * @param _asset            Aave reserve asset.
     * @param _twarWindowSec    Trailing utilization-TWAR window length in seconds.
     * @param _minPokeIntervalSec Minimum seconds between pokes; must be >= twarWindowSec.
     * @param desc_             Human-readable description.
     */
    constructor(
        address _aaveDataProvider,
        address _asset,
        uint256 _twarWindowSec,
        uint256 _minPokeIntervalSec,
        string memory desc_
    ) {
        if (_aaveDataProvider == address(0)) revert ZeroAddress();
        if (_asset == address(0)) revert ZeroAddress();
        if (_twarWindowSec == 0) revert ZeroInterval();
        if (_minPokeIntervalSec < _twarWindowSec) revert PokeIntervalTooShort();

        aaveDataProvider = IAaveProtocolDataProvider(_aaveDataProvider);
        asset = _asset;
        twarWindowSec = _twarWindowSec;
        minPokeIntervalSec = _minPokeIntervalSec;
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

    // ============ Views (ITenorRateOracle) ============

    function getRateByTenor(uint256 tenorSeconds) external view returns (int256 rate, bool isValid) {
        (int256 aprWad, bool ok) = _baseRateApr();
        if (!ok) return (0, false);
        (int256 bumped, bool bok) = _applyTenorBump(aprWad, tenorSeconds);
        if (!bok) return (0, false);
        return (bumped, true);
    }

    function getRates(uint256[] calldata tenorSecondsArr) external view returns (int256[] memory rates, bool isValid) {
        rates = new int256[](tenorSecondsArr.length);
        (int256 aprWad, bool ok) = _baseRateApr();
        if (!ok) return (rates, false);

        for (uint256 i = 0; i < tenorSecondsArr.length; i++) {
            (int256 bumped, bool bok) = _applyTenorBump(aprWad, tenorSecondsArr[i]);
            if (!bok) return (rates, false);
            rates[i] = bumped;
        }
        return (rates, true);
    }

    // ============ Internal: pricing pipeline ============

    /// @dev End-to-end pricing of the tenor-independent APR exponent (WAD), plus a
    ///      validity flag. Reads U_TWAR and the live IRM scalars from Aave on every call.
    function _baseRateApr() internal view returns (int256 aprWad, bool ok) {
        (uint256 uTwar, bool twarOk) = _utilizationTwar();
        if (!twarOk) return (0, false);
        (uint256 R0, uint256 R1, uint256 R2, uint256 ustar, bool irmOk) = _readIrm();
        if (!irmOk) return (0, false);
        if (ustar == 0 || ustar >= WAD) return (0, false);

        return (_aavePiecewiseApr(R0, R1, R2, ustar, uTwar), true);
    }

    /// @dev Aave V3 piecewise variable-borrow IRM applied to U_TWAR. All inputs WAD.
    ///      Caller has gated on 0 < ustar < WAD, so neither denominator is zero.
    ///        U <= U*:  apr = R0 + (U / U*) * R1
    ///        U >  U*:  apr = R0 + R1 + ((U - U*) / (1 - U*)) * R2
    function _aavePiecewiseApr(
        uint256 R0,
        uint256 R1,
        uint256 R2,
        uint256 ustar,
        uint256 uTwar
    ) internal pure returns (int256 aprWad) {
        if (uTwar <= ustar) {
            // (uTwar * R1) / ustar — both numerator factors are <= WAD so no overflow.
            uint256 belowTerm = (uTwar * R1) / ustar;
            return int256(R0 + belowTerm);
        } else {
            uint256 aboveTerm = ((uTwar - ustar) * R2) / (WAD - ustar);
            return int256(R0 + R1 + aboveTerm);
        }
    }

    /// @dev baseRate(tau) = (exp(apr * tau / YEAR) - 1) * YEAR / tau, all WAD. Matches
    ///      `AaveParametricBaseRateV1._applyTenorBump` and `AaveIndexBaseRateV1._applyTenorBump`.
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
}
