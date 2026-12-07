// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { BaseTimelockedOracle } from "../../../oracles/BaseTimelockedOracle.sol";

/**
 * @title FixedRatePricingOracle
 * @notice Oracle that stores tenor-bucketed TWAR forecasts posted by an off-chain pricing engine.
 *         Forecasts include confidence intervals for downstream risk premium calibration.
 *
 *         Forecast updates require EIP-712 signatures from N-of-M authorized signers (e.g. AWS KMS).
 *         All admin and circuit breaker configuration is inherited from BaseTimelockedOracle.
 *
 * @dev Extends BaseTimelockedOracle with Forecast-specific storage, CI validation, and posting logic.
 */
contract FixedRatePricingOracle is BaseTimelockedOracle {
    // ============ Constants ============

    // H-02: the signed digest binds to `observedAt`, NOT to the on-chain
    // `forecastNonce`. A confirmation-dependent nonce let an untrusted relayer
    // holding two same-nonce quorum packets land the stale one and burn the
    // fresher correction (the nonce advances on whichever confirms first).
    // Replay/ordering is now enforced solely by strictly-increasing `observedAt`.
    bytes32 public constant FORECAST_UPDATE_TYPEHASH =
        keccak256(
            "ForecastUpdate(uint256 deadline,uint256 observedAt,bytes32 tenorsHash,bytes32 baseRatesHash,bytes32 ciLowersHash,bytes32 ciUppersHash,bytes32 stdDevsHash)"
        );

    // ============ Structs ============

    struct Forecast {
        int256 baseRate; // Median TWAR forecast (WAD)
        int256 ciLower; // 5th percentile confidence bound (WAD)
        int256 ciUpper; // 95th percentile confidence bound (WAD)
        uint256 stdDev; // Standard deviation (WAD)
        uint256 updatedAt; // Timestamp of last update
    }

    // ============ State ============

    /// @notice Forecasts keyed by tenor in seconds
    mapping(uint256 => Forecast) public forecasts;

    // ============ Events ============

    event ForecastUpdated(
        uint256 indexed tenorSeconds,
        int256 baseRate,
        int256 ciLower,
        int256 ciUpper,
        uint256 stdDev
    );

    // ============ Errors ============

    error CIInvalid(uint256 tenorSeconds);

    // ============ Constructor ============

    constructor(
        string memory _description,
        uint256 _maxAgeSec,
        uint256 _maxRateChangeWad,
        int256 _maxRateBoundWad,
        int256 _minRateBoundWad,
        int256 _absoluteMaxRate,
        int256 _absoluteMinRate,
        uint256 _minUpdateIntervalSec,
        uint256[] memory _tenorBuckets,
        address[] memory _initialSigners,
        uint256 _requiredSignatures,
        bool _isPausable
    )
        BaseTimelockedOracle(
            _description,
            _maxAgeSec,
            _maxRateChangeWad,
            _maxRateBoundWad,
            _minRateBoundWad,
            _absoluteMaxRate,
            _absoluteMinRate,
            _minUpdateIntervalSec,
            _tenorBuckets,
            _initialSigners,
            _requiredSignatures,
            _isPausable,
            "KairosFixedRateOracle",
            "2"
        )
    {}

    // ============ Virtual Hook ============

    function _getStoredRate(uint256 tenorSeconds) internal view override returns (int256 rate, uint256 updatedAt) {
        Forecast storage f = forecasts[tenorSeconds];
        return (f.baseRate, f.updatedAt);
    }

    /// @inheritdoc BaseTimelockedOracle
    /// @dev Wipe every tenor bucket so a forced bound activation leaves the oracle
    ///      in a "no-prior-post" state. The next `postForecasts` will skip the
    ///      delta check (prevUpdatedAt == 0) and land any in-bounds curve in a
    ///      single transaction.
    function _resetStoredRates() internal override {
        uint256 len = tenorBuckets.length;
        for (uint256 i = 0; i < len; i++) {
            delete forecasts[tenorBuckets[i]];
        }
    }

    // ============ Forecast Posting ============

    /**
     * @notice Post forecasts for multiple tenor buckets in a single transaction.
     *         Requires EIP-712 signatures from at least `requiredSignatures` authorized signers.
     * @param tenors Array of tenor durations in seconds (must match tenorBuckets entries)
     * @param baseRates Array of median TWAR forecasts (WAD)
     * @param ciLowers Array of 5th percentile bounds (WAD)
     * @param ciUppers Array of 95th percentile bounds (WAD)
     * @param stdDevs Array of standard deviations (WAD)
     * @param observedAt Signer-attested time the off-chain forecast was observed (unix seconds).
     *        Range-checked against `maxAgeSec` and stored as each forecast's data timestamp,
     *        so a payload delayed between observation and relay cannot read as fresh.
     * @param deadline Timestamp after which the signatures are no longer valid
     * @param signatures Array of EIP-712 signatures from authorized signers (sorted by signer address)
     */
    function postForecasts(
        uint256[] calldata tenors,
        int256[] calldata baseRates,
        int256[] calldata ciLowers,
        int256[] calldata ciUppers,
        uint256[] calldata stdDevs,
        uint256 observedAt,
        uint256 deadline,
        bytes[] calldata signatures
    ) external {
        _requireFreshObservation(observedAt);

        // Compute EIP-712 digest
        bytes32 structHash = keccak256(
            abi.encode(
                FORECAST_UPDATE_TYPEHASH,
                deadline,
                observedAt,
                keccak256(abi.encodePacked(tenors)),
                keccak256(abi.encodePacked(baseRates)),
                keccak256(abi.encodePacked(ciLowers)),
                keccak256(abi.encodePacked(ciUppers)),
                keccak256(abi.encodePacked(stdDevs))
            )
        );
        bytes32 digest = _hashTypedDataV4(structHash);

        // Verify signatures and increment nonce
        _verifySignatures(digest, deadline, signatures);

        // Validate and store — `observedAt` is the data freshness timestamp.
        _validateAndStoreForecasts(tenors, baseRates, ciLowers, ciUppers, stdDevs, observedAt);
    }

    // ============ View Functions ============

    /**
     * @notice Returns the full forecast struct for a given tenor (no interpolation)
     * @param tenorSeconds The tenor to query
     * @return The Forecast struct for the exact tenor bucket
     */
    function getForecast(uint256 tenorSeconds) external view returns (Forecast memory) {
        return forecasts[tenorSeconds];
    }

    // ============ Internal ============

    function _validateAndStoreForecasts(
        uint256[] calldata tenors,
        int256[] calldata baseRates,
        int256[] calldata ciLowers,
        int256[] calldata ciUppers,
        uint256[] calldata stdDevs,
        uint256 updateTimestamp
    ) internal {
        uint256 len = tenors.length;
        if (ciLowers.length != len || ciUppers.length != len || stdDevs.length != len) revert ArrayLengthMismatch();

        // Core validation: bounds, rate change, interval, tenor matching. `updateTimestamp`
        // is the signer-attested observation time; the breaker keys off it, not block time.
        _validateCoreRateConstraints(tenors, baseRates, updateTimestamp);

        // CI validation + storage
        for (uint256 i = 0; i < len; i++) {
            if (ciLowers[i] > baseRates[i] || ciUppers[i] < baseRates[i]) {
                revert CIInvalid(tenors[i]);
            }

            forecasts[tenors[i]] = Forecast({
                baseRate: baseRates[i],
                ciLower: ciLowers[i],
                ciUpper: ciUppers[i],
                stdDev: stdDevs[i],
                updatedAt: updateTimestamp
            });

            emit ForecastUpdated(tenors[i], baseRates[i], ciLowers[i], ciUppers[i], stdDevs[i]);
        }
    }
}
