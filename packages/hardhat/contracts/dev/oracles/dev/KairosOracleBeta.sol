// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import "../../../interfaces/External.sol";

/// @notice Legacy owner-only oracle interface. Declared here rather than in
///         `interfaces/External.sol` because `KairosOracleBeta` is its only
///         implementer and lives outside the audited scope.
interface IKairosOracleBeta {
    function setReferenceRate(int256 newRate) external;
    function getRate() external view returns (int256 rate, bool isValid);
    function decimals() external view returns (uint8);
    function description() external view returns (string memory);
}

contract KairosOracleBeta is Ownable2Step, IKairosOracleBeta {
    int256 private _referenceRate;
    string public description;
    uint256 public maxAgeSec;
    uint256 public _updatedAt;
    event ReferenceRateUpdated(int256 oldValue, int256 newValueBps);
    event MaxAgeUpdated(int256 oldValue, int256 newValue);

    constructor(string memory _description, uint256 _maxAgeSec) Ownable(msg.sender) {
        _referenceRate = 0; // 6.63% in WAD format (0.0663 * 1e18)
        description = _description;
        maxAgeSec = _maxAgeSec;
        emit ReferenceRateUpdated(0, _referenceRate);
        emit MaxAgeUpdated(0, int256(maxAgeSec));
    }

    function setReferenceRate(int256 newValue) external onlyOwner {
        require(newValue > 0, "Invalid rate attempt");
        int256 oldValue = _referenceRate;
        _referenceRate = newValue;
        _updatedAt = block.timestamp;
        emit ReferenceRateUpdated(oldValue, _referenceRate);
    }

    function setMaxAge(uint256 newValue) external onlyOwner {
        require(newValue > 0, "Invalid max age attempt");
        uint256 oldValue = maxAgeSec;
        maxAgeSec = newValue;
        emit MaxAgeUpdated(int256(oldValue), int256(maxAgeSec));
    }

    function latestRoundData()
        public
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        int256 rate = _referenceRate;

        // Only check if rate is valid if it has been set (updatedAt > 0)
        if (_updatedAt > 0) {
            require(rate > 0, "Invalid rate");
            require(block.timestamp - _updatedAt <= maxAgeSec, "Rate is stale");
        }
        // If _updatedAt is 0, the oracle is uninitialized, so we return rate=0

        return (0, rate, block.timestamp, _updatedAt, 0);
    }

    function decimals() external pure returns (uint8) {
        return 18; // Return 18 decimals (WAD format)
    }

    function getRate() external view returns (int256 rate, bool isValid) {
        rate = _referenceRate;
        uint256 updatedAt = _updatedAt;
        // Return invalid if uninitialized, non-positive, or stale
        if (updatedAt == 0 || rate <= 0 || block.timestamp - updatedAt > maxAgeSec) {
            return (0, false);
        }

        return (rate, true);
    }
}
