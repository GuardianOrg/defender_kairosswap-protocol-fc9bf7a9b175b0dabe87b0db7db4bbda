// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import "../../../interfaces/External.sol";

import "../../../lib/Utils.sol";

contract ReferenceRate is Ownable2Step, IRateOracle {
    uint256 private _referenceRate;
    uint256 private constant UPDATE_INTERVAL = 300; // 5 minutes in seconds

    event ReferenceRateUpdated(uint256 oldValue, uint256 newValueBps);

    constructor() Ownable(msg.sender) {
        _referenceRate = 0.0663e18; // 6.63% in WAD format (0.0663 * 1e18)
        emit ReferenceRateUpdated(0, _referenceRate);
    }

    function setReferenceRate(int256 newRate) external onlyOwner {
        uint256 oldValue = _referenceRate;
        _referenceRate = uint256(newRate);
        emit ReferenceRateUpdated(oldValue, _referenceRate);
    }

    // Override the getter to return a pseudo-random value between 5% and 10% (0.05 to 0.10 in WAD format)
    // Rate updates every 5 minutes using time-based modulo for deterministic but changing values
    function referenceRateWad() public view returns (uint256) {
        // Calculate which 5-minute period we're in
        uint256 timeSlot = block.timestamp / UPDATE_INTERVAL;

        // Generate a pseudo-random value based on the time slot
        uint256 min = 0.05e18;
        uint256 max = 0.10e18;
        uint256 pseudoRandom = uint256(keccak256(abi.encodePacked(timeSlot, address(this))));
        uint256 randomValue = min + (pseudoRandom % (max - min + 1));

        return randomValue;
    }

    function latestRoundData()
        public
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        uint256 rate = referenceRateWad();
        return (0, int256(rate), block.timestamp, block.timestamp, 0);
    }

    function decimals() external pure returns (uint8) {
        return 18; // Return 18 decimals (WAD format)
    }

    function description() external pure returns (string memory) {
        return "Chaos Random Rate";
    }

    function getRate() external view returns (int256 rate, bool isValid) {
        (, int256 answer, , , ) = latestRoundData();
        return (answer, true);
    }
}
