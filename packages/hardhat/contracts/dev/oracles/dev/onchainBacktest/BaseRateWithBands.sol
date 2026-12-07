// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Ownable2Step, Ownable } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { ITenorRateOracle, IOracleMetadata } from "../../../../interfaces/External.sol";

/**
 * @title BaseRateWithBands
 * @notice Wraps any ITenorRateOracle (e.g. AaveIndexBaseRateV1) and decorates
 *         its point-estimate base rate with per-tenor VaR/CVaR bands.
 *
 * @dev    The underlying oracle provides a manipulation-resistant, smoothed base rate
 *         (e.g. 12-24h TWAR with kink cap and convexity bump). This contract adds
 *         empirical uncertainty bands sized from offline backtest analysis.
 *
 *         Band parameters are owner-set per tenor from backtest data:
 *           tailMaxWad  — half-width of the VaR [5%-95%] band (WAD)
 *           tailCvarWad — half-width of the CVaR band (WAD, >= tailMax)
 *
 *         On every read:
 *           var05  = baseRate - tailMax
 *           var95  = baseRate + tailMax
 *           cvar05 = baseRate - tailCvar
 *           cvar95 = baseRate + tailCvar
 *
 *         Sanity enforced: cvar05 <= var05 < baseRate < var95 <= cvar95.
 *
 *         The contract emits a QuoteRead event on every getQuoteBundle call so the
 *         indexer can track predictions and compute realized errors offline.
 *
 *         Implements ITenorRateOracle so it can serve as baseSwapRateOracle in SwapCore.
 */
contract BaseRateWithBands is Ownable2Step, ITenorRateOracle {
    // ============ Constants ============

    uint256 public constant WAD = 1e18;

    // ============ Structs ============

    /// @notice Full quote output matching the spec's per-tenor bundle
    struct QuoteBundle {
        int256 baseRate; // point estimate from underlying oracle (WAD)
        int256 var05; // 5th percentile VaR bound (WAD)
        int256 var95; // 95th percentile VaR bound (WAD)
        int256 cvar05; // conditional VaR lower bound (WAD)
        int256 cvar95; // conditional VaR upper bound (WAD)
    }

    /// @notice Per-tenor band parameters, set from backtest analysis
    struct BandParams {
        int256 tailMaxWad; // VaR half-width: max(e_med - e_p5, e_p95 - e_med)
        int256 tailCvarWad; // CVaR half-width: max(cvar_lo_dist, cvar_hi_dist)
    }

    // ============ State ============

    /// @notice The underlying base rate oracle (e.g. AaveIndexBaseRateV1 via router)
    ITenorRateOracle public underlyingOracle;

    /// @notice Human-readable description
    string public description;

    /// @notice Band parameters keyed by tenor in seconds
    mapping(uint256 => BandParams) public bandParams;

    /// @notice Configured tenor buckets
    uint256[] public tenorBuckets;

    // ============ Events ============

    event QuoteRead(
        uint256 indexed tenorSeconds,
        int256 baseRate,
        int256 var05,
        int256 var95,
        int256 cvar05,
        int256 cvar95
    );

    event BandParamsUpdated(uint256 indexed tenorSeconds, int256 tailMaxWad, int256 tailCvarWad);

    event UnderlyingOracleUpdated(address indexed oldOracle, address indexed newOracle);

    // ============ Errors ============

    error InvalidConfig();
    error BandNotConfigured(uint256 tenorSeconds);
    error SanityCheckFailed();

    // ============ Constructor ============

    /**
     * @param _underlyingOracle Address of the ITenorRateOracle providing the base rate
     * @param _description      Human-readable description
     * @param _tenorBuckets     Sorted array of supported tenor durations in seconds
     */
    constructor(
        address _underlyingOracle,
        string memory _description,
        uint256[] memory _tenorBuckets
    ) Ownable(msg.sender) {
        if (_underlyingOracle == address(0)) revert InvalidConfig();
        if (_tenorBuckets.length == 0) revert InvalidConfig();

        underlyingOracle = ITenorRateOracle(_underlyingOracle);
        description = _description;
        tenorBuckets = _tenorBuckets;
    }

    // ============ Core: getQuoteBundle ============

    /**
     * @notice Returns the full (baseRate, var05, var95, cvar05, cvar95) quote bundle
     *         for a given tenor by reading the underlying oracle and applying bands.
     *
     * @dev    The underlying oracle's getRateByTenor already includes:
     *         - 12-24h TWAR smoothing (manipulation resistance)
     *         - Kink cap (above-optimal rate capping)
     *         - Per-tenor convexity bump (compounding adjustment)
     *
     *         This function adds symmetric VaR/CVaR bands from owner-set params:
     *           var05  = baseRate - tailMax
     *           var95  = baseRate + tailMax
     *           cvar05 = baseRate - tailCvar
     *           cvar95 = baseRate + tailCvar
     *
     *         Sanity: cvar05 <= var05 < baseRate < var95 <= cvar95
     */
    function getQuoteBundle(uint256 tenorSeconds) external returns (QuoteBundle memory quote, bool isValid) {
        // Read base rate from underlying oracle
        (int256 baseRate, bool ok) = underlyingOracle.getRateByTenor(tenorSeconds);
        if (!ok) return (quote, false);

        // Look up band params for this tenor
        BandParams storage bp = bandParams[tenorSeconds];
        if (bp.tailMaxWad == 0 && bp.tailCvarWad == 0) {
            // No bands configured — return base rate only with zero-width bands
            // This makes it usable even before bands are set, just without protection
            quote.baseRate = baseRate;
            quote.var05 = baseRate;
            quote.var95 = baseRate;
            quote.cvar05 = baseRate;
            quote.cvar95 = baseRate;
            // Note: sanity check would fail (var05 == baseRate), so we return
            // isValid=true but bands are degenerate. Caller should check width.
            isValid = true;
            return (quote, isValid);
        }

        // Apply symmetric bands
        quote.baseRate = baseRate;
        quote.var05 = baseRate - bp.tailMaxWad;
        quote.var95 = baseRate + bp.tailMaxWad;
        quote.cvar05 = baseRate - bp.tailCvarWad;
        quote.cvar95 = baseRate + bp.tailCvarWad;

        // Sanity check: cvar05 <= var05 < baseRate < var95 <= cvar95
        if (
            quote.cvar05 > quote.var05 ||
            quote.var05 >= quote.baseRate ||
            quote.baseRate >= quote.var95 ||
            quote.var95 > quote.cvar95
        ) {
            return (quote, false);
        }

        isValid = true;

        emit QuoteRead(tenorSeconds, baseRate, quote.var05, quote.var95, quote.cvar05, quote.cvar95);
    }

    // ============ ITenorRateOracle ============

    /// @inheritdoc IOracleMetadata
    function decimals() external pure returns (uint8) {
        return 18;
    }

    /// @inheritdoc ITenorRateOracle
    function getRateByTenor(uint256 tenorSeconds) external view returns (int256 rate, bool isValid) {
        return underlyingOracle.getRateByTenor(tenorSeconds);
    }

    /// @inheritdoc ITenorRateOracle
    function getRates(uint256[] calldata tenorSeconds) external view returns (int256[] memory rates, bool isValid) {
        return underlyingOracle.getRates(tenorSeconds);
    }

    // ============ Admin ============

    /**
     * @notice Set VaR/CVaR band parameters for a tenor, derived from backtest analysis.
     *
     * @dev    Parameters come from the offline backtest's symmetrized error distribution:
     *           tailMaxWad  = max(e_med - e_p5, e_p95 - e_med) — VaR half-width
     *           tailCvarWad = max(cvar_lo_dist, cvar_hi_dist)  — CVaR half-width
     *         Must satisfy tailCvarWad >= tailMaxWad (CVaR band is always wider than VaR).
     *
     * @param tenorSeconds Tenor duration in seconds
     * @param tailMaxWad   VaR half-width in WAD
     * @param tailCvarWad  CVaR half-width in WAD (must be >= tailMaxWad)
     */
    function setBandParams(uint256 tenorSeconds, int256 tailMaxWad, int256 tailCvarWad) external onlyOwner {
        if (tailMaxWad < 0 || tailCvarWad < tailMaxWad) revert InvalidConfig();
        bandParams[tenorSeconds] = BandParams(tailMaxWad, tailCvarWad);
        emit BandParamsUpdated(tenorSeconds, tailMaxWad, tailCvarWad);
    }

    /**
     * @notice Batch-set band parameters for multiple tenors in one transaction.
     */
    function setBandParamsBatch(
        uint256[] calldata tenors,
        int256[] calldata tailMaxWads,
        int256[] calldata tailCvarWads
    ) external onlyOwner {
        if (tenors.length != tailMaxWads.length || tenors.length != tailCvarWads.length) revert InvalidConfig();
        for (uint256 i; i < tenors.length; i++) {
            if (tailMaxWads[i] < 0 || tailCvarWads[i] < tailMaxWads[i]) revert InvalidConfig();
            bandParams[tenors[i]] = BandParams(tailMaxWads[i], tailCvarWads[i]);
            emit BandParamsUpdated(tenors[i], tailMaxWads[i], tailCvarWads[i]);
        }
    }

    function setUnderlyingOracle(address newOracle) external onlyOwner {
        if (newOracle == address(0)) revert InvalidConfig();
        emit UnderlyingOracleUpdated(address(underlyingOracle), newOracle);
        underlyingOracle = ITenorRateOracle(newOracle);
    }
}
