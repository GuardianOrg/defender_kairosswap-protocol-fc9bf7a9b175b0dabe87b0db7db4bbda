// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { IDualSidedPremiumOracle, IOracleMetadata, ITenorRateOracle } from "../../../interfaces/External.sol";
import { CreReceiverAuth } from "./CreReceiverAuth.sol";

/**
 * @title CreTenorPricingFeed
 * @notice Chainlink CRE receiver for a market's fixed-leg pricing: per tenor, the center (base rate)
 *         and the two non-negative premiums, upper for BUY_FIXED and lower for BUY_FLOATING. It serves
 *         `ITenorRateOracle` for the base-rate slots (behind `UpgradableTenorRateOracle`) and
 *         `IDualSidedPremiumOracle` for the premium slots (behind two `UpgradableSidedPremiumOracle`s).
 *
 *         Report payload: `abi.encode(uint256 observedAt, int256[] centers, uint256[] ups,
 *         uint256[] los, uint8[] sources)`, one entry per configured tenor in ascending order.
 *         `sources` tags how each center was set and is only emitted.
 *
 * @dev Reads mirror `BaseTimelockedOracle`: an exact tenor returns its point, a tenor between two
 *      points is linear in tenor, one shorter than the first point reads the first point, and one
 *      longer than the last is invalid. Everything is invalid once `observedAt` is older than
 *      `maxAge`, and before the first report. Bounds revert at intake rather than clamp, so a bad
 *      report leaves the previous quotes in place to go stale.
 */
contract CreTenorPricingFeed is CreReceiverAuth, ITenorRateOracle, IDualSidedPremiumOracle {
    /// @notice Ceiling for `maxAbsRateWad`; mirrors `SwapFormulas.MAX_RATE_WAD`.
    uint256 public constant MAX_RATE_BOUND = 1e27;
    /// @notice Ceiling for `maxPremiumWad`: 100% a year, which also keeps premiums inside `uint64`.
    uint256 public constant MAX_PREMIUM_BOUND = 1e18;
    uint256 public constant MAX_TENORS = 8;
    uint256 public constant MAX_TENOR_SECONDS = 730 days;

    struct Quote {
        int128 center;
        uint64 up;
        uint64 lo;
    }

    uint256 public immutable maxAbsRateWad;
    uint256 public immutable maxPremiumWad;
    uint256 public immutable maxAge;

    uint256[] private _tenors;
    Quote[] private _quotes;
    uint256 public observedAt;
    string private _description;

    event QuotesReported(uint256 observedAt, int256[] centers, uint256[] ups, uint256[] los, uint8[] sources);

    error InvalidTenors();
    error InvalidMaxAbsRate();
    error InvalidMaxPremium();
    error InvalidMaxAge();
    error LengthMismatch();
    error ObservationInFuture(uint256 observedAt);
    error StaleObservation(uint256 observedAt, uint256 latest);
    error CenterOutOfBounds(uint256 index, int256 center);
    error PremiumOutOfBounds(uint256 index, uint256 premium);

    /// @param tenors_ Tenors in seconds, strictly ascending, nonzero, at most `MAX_TENOR_SECONDS`.
    /// @param _maxAbsRateWad Largest accepted |center| in WAD.
    /// @param _maxPremiumWad Largest accepted premium in WAD, at most `MAX_PREMIUM_BOUND`.
    /// @param _maxAge Seconds after `observedAt` that quotes stay valid.
    constructor(
        address _forwarder,
        bytes32 _expectedWorkflowId,
        uint256[] memory tenors_,
        uint256 _maxAbsRateWad,
        uint256 _maxPremiumWad,
        uint256 _maxAge,
        uint256 _changeDelay,
        string memory description_,
        address _owner
    ) CreReceiverAuth(_forwarder, _expectedWorkflowId, _changeDelay, _owner) {
        uint256 n = tenors_.length;
        if (n == 0 || n > MAX_TENORS) revert InvalidTenors();
        for (uint256 i = 0; i < n; i++) {
            if (tenors_[i] == 0 || tenors_[i] > MAX_TENOR_SECONDS) revert InvalidTenors();
            if (i > 0 && tenors_[i] <= tenors_[i - 1]) revert InvalidTenors();
            _tenors.push(tenors_[i]);
            _quotes.push();
        }
        if (_maxAbsRateWad == 0 || _maxAbsRateWad > MAX_RATE_BOUND) revert InvalidMaxAbsRate();
        if (_maxPremiumWad == 0 || _maxPremiumWad > MAX_PREMIUM_BOUND) revert InvalidMaxPremium();
        if (_maxAge == 0) revert InvalidMaxAge();
        maxAbsRateWad = _maxAbsRateWad;
        maxPremiumWad = _maxPremiumWad;
        maxAge = _maxAge;
        _description = description_;
    }

    // ============ Report intake ============

    function onReport(bytes calldata metadata, bytes calldata report) external {
        _authenticate(metadata);
        (uint256 at, int256[] memory centers, uint256[] memory ups, uint256[] memory los, uint8[] memory sources) =
            abi.decode(report, (uint256, int256[], uint256[], uint256[], uint8[]));

        uint256 n = _tenors.length;
        if (centers.length != n || ups.length != n || los.length != n || sources.length != n) revert LengthMismatch();
        if (at > block.timestamp) revert ObservationInFuture(at);
        if (at <= observedAt) revert StaleObservation(at, observedAt);

        int256 bound = int256(maxAbsRateWad);
        uint256 premiumBound = maxPremiumWad;
        for (uint256 i = 0; i < n; i++) {
            if (centers[i] > bound || centers[i] < -bound) revert CenterOutOfBounds(i, centers[i]);
            if (ups[i] > premiumBound) revert PremiumOutOfBounds(i, ups[i]);
            if (los[i] > premiumBound) revert PremiumOutOfBounds(i, los[i]);
            // Safe narrowing: |center| <= MAX_RATE_BOUND fits int128; premiums <= 1e18 fit uint64.
            _quotes[i] = Quote({ center: int128(centers[i]), up: uint64(ups[i]), lo: uint64(los[i]) });
        }
        observedAt = at;
        emit QuotesReported(at, centers, ups, los, sources);
    }

    // ============ Reads ============

    /// @inheritdoc ITenorRateOracle
    function getRateByTenor(uint256 tenorSeconds) external view returns (int256 rate, bool isValid) {
        return _read(_center, tenorSeconds);
    }

    /// @inheritdoc ITenorRateOracle
    function getRates(uint256[] calldata tenorSeconds) external view returns (int256[] memory, bool) {
        return _readBatch(_center, tenorSeconds);
    }

    /// @inheritdoc IDualSidedPremiumOracle
    function getUpRateByTenor(uint256 tenorSeconds) external view returns (int256 rate, bool isValid) {
        return _read(_up, tenorSeconds);
    }

    /// @inheritdoc IDualSidedPremiumOracle
    function getLoRateByTenor(uint256 tenorSeconds) external view returns (int256 rate, bool isValid) {
        return _read(_lo, tenorSeconds);
    }

    /// @inheritdoc IDualSidedPremiumOracle
    function getUpRates(uint256[] calldata tenorSeconds) external view returns (int256[] memory, bool) {
        return _readBatch(_up, tenorSeconds);
    }

    /// @inheritdoc IDualSidedPremiumOracle
    function getLoRates(uint256[] calldata tenorSeconds) external view returns (int256[] memory, bool) {
        return _readBatch(_lo, tenorSeconds);
    }

    /// @notice The configured tenors, in seconds.
    function tenors() external view returns (uint256[] memory) {
        return _tenors;
    }

    /// @notice Stored point quotes per configured tenor, regardless of freshness.
    function quotes() external view returns (Quote[] memory) {
        return _quotes;
    }

    /// @inheritdoc IOracleMetadata
    function decimals() external pure returns (uint8) {
        return 18;
    }

    /// @inheritdoc IOracleMetadata
    function description() external view returns (string memory) {
        return _description;
    }

    /// @inheritdoc CreReceiverAuth
    function supportsInterface(bytes4 interfaceId) public view override returns (bool) {
        return interfaceId == type(ITenorRateOracle).interfaceId
            || interfaceId == type(IDualSidedPremiumOracle).interfaceId
            || interfaceId == type(IOracleMetadata).interfaceId
            || super.supportsInterface(interfaceId);
    }

    // ============ Internal ============

    function _center(Quote memory q) private pure returns (int256) {
        return q.center;
    }

    function _up(Quote memory q) private pure returns (int256) {
        return int256(uint256(q.up));
    }

    function _lo(Quote memory q) private pure returns (int256) {
        return int256(uint256(q.lo));
    }

    function _fresh() private view returns (bool) {
        uint256 at = observedAt;
        return at != 0 && block.timestamp - at <= maxAge;
    }

    function _read(
        function(Quote memory) pure returns (int256) field,
        uint256 tenorSeconds
    ) private view returns (int256, bool) {
        if (!_fresh()) return (0, false);
        return _at(field, _tenors, _quotes, tenorSeconds);
    }

    /// @dev Valid only when every requested tenor is; rates of a rejected batch are not meaningful.
    function _readBatch(
        function(Quote memory) pure returns (int256) field,
        uint256[] calldata tenorSeconds
    ) private view returns (int256[] memory rates, bool) {
        rates = new int256[](tenorSeconds.length);
        if (!_fresh()) return (rates, false);
        uint256[] memory points = _tenors;
        Quote[] memory values = _quotes;
        for (uint256 i = 0; i < tenorSeconds.length; i++) {
            bool ok;
            (rates[i], ok) = _at(field, points, values, tenorSeconds[i]);
            if (!ok) return (rates, false);
        }
        return (rates, true);
    }

    function _at(
        function(Quote memory) pure returns (int256) field,
        uint256[] memory points,
        Quote[] memory values,
        uint256 tenorSeconds
    ) private pure returns (int256, bool) {
        uint256 last = points.length - 1;
        if (tenorSeconds > points[last]) return (0, false);
        if (tenorSeconds <= points[0]) return (field(values[0]), true);
        uint256 i = 1;
        while (points[i] < tenorSeconds) i++;
        int256 a = field(values[i - 1]);
        int256 b = field(values[i]);
        // Tenor gaps are below MAX_TENOR_SECONDS and |rates| below MAX_RATE_BOUND: no overflow.
        int256 rate = a + ((b - a) * int256(tenorSeconds - points[i - 1])) / int256(points[i] - points[i - 1]);
        return (rate, true);
    }
}
