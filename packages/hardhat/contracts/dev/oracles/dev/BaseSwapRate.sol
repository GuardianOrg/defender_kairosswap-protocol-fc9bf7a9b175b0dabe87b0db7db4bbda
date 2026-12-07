// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { ERC165 } from "@openzeppelin/contracts/utils/introspection/ERC165.sol";
import { IERC165 } from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import "../../../interfaces/External.sol";
import "./ReferenceRate/AbstractReferenceRate.sol";

contract BaseSwapRate is Ownable2Step, ERC165, IRateOracle {
    uint256 private _baseSwapRate;
    address[] private _contractAddresses;
    // // hack to set scale at 6 decimals (instead of 18), since current code expects that
    // // TODO update all swap formulas to use 18 decimal scale
    // uint256 private constant SCALE_6 = 1e6;

    event BaseSwapRateUpdated(uint256 oldValue, uint256 newValueBps);
    event ContractAddressesUpdated(address[] newAddresses);

    constructor(address[] memory contractAddresses) Ownable(msg.sender) {
        _baseSwapRate = 0.0678e18; // 6.78% in WAD format (0.0678 * 1e18)
        _contractAddresses = contractAddresses;
        emit BaseSwapRateUpdated(0, _baseSwapRate);
        emit ContractAddressesUpdated(contractAddresses);
    }

    function setBaseSwapRate(uint256 newValue) external onlyOwner {
        uint256 oldValue = _baseSwapRate;
        _baseSwapRate = newValue;
        emit BaseSwapRateUpdated(oldValue, _baseSwapRate);
    }

    function setReferenceRate(int256 newRate) external onlyOwner {
        uint256 oldValue = _baseSwapRate;
        _baseSwapRate = uint256(newRate);
        emit BaseSwapRateUpdated(oldValue, _baseSwapRate);
    }

    function setContractAddresses(address[] memory newAddresses) external onlyOwner {
        _contractAddresses = newAddresses;
        emit ContractAddressesUpdated(newAddresses);
    }

    function getContractAddresses() external view returns (address[] memory) {
        return _contractAddresses;
    }

    function getContractAddress(uint256 index) external view returns (address) {
        require(index < _contractAddresses.length, "Index out of bounds");
        return _contractAddresses[index];
    }

    function getContractAddressesCount() external view returns (uint256) {
        return _contractAddresses.length;
    }

    // Override the getter to return a pseudo-random value between 5% and 7% (0.05 to 0.07 in WAD format)
    function baseSwapRateWadMock() public view returns (uint256) {
        // eg 5% in WAD format (0.05 * 1e18)
        uint256 min = 0.05e18;
        uint256 max = 0.05e18;
        uint256 pseudoRandom = uint256(
            keccak256(abi.encodePacked(block.timestamp, block.prevrandao, block.number, address(this)))
        );
        uint256 randomValue = min + (pseudoRandom % (max - min + 1));
        return randomValue;
    }

    function baseSwapRateWeightedAverage() public view returns (uint256) {
        // If no oracles are configured, return the mock rate
        if (_contractAddresses.length == 0) {
            return baseSwapRateWadMock();
        }

        uint256 totalWeightedRate = 0;
        uint256 totalBorrow = 0;

        // Iterate through all oracles
        for (uint256 i = 0; i < _contractAddresses.length; i++) {
            address oracleAddress = _contractAddresses[i];

            // Get the rate from latestRoundData
            (, int256 rateAnswer, , , ) = IChainlinkOracle(oracleAddress).latestRoundData();
            uint256 rate = uint256(rateAnswer);

            // Get the total borrow amount (in USDC 6 decimals)
            uint256 borrowAmount = AbstractReferenceRate(oracleAddress).getTotalBorrow();

            // Add to weighted sum: rate * borrowAmount
            totalWeightedRate += rate * borrowAmount;
            totalBorrow += borrowAmount;
        }

        // If no total borrow, return 100%
        if (totalBorrow == 0) {
            return 1 * 1e18;
        }

        // Calculate weighted average: totalWeightedRate / totalBorrow
        // totalWeightedRate is in (18 + 6) = 24 decimals
        // totalBorrow is in 6 decimals
        // Result: 24 - 6 = 18 decimals (perfect!)
        return totalWeightedRate / totalBorrow;
    }

    function latestRoundData()
        public
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        uint256 rate = baseSwapRateWadMock();
        return (0, int256(rate), block.timestamp, block.timestamp, 0);
    }

    function decimals() external pure returns (uint8) {
        return 18; // Return 18 decimals (WAD format)
    }

    function description() external pure returns (string memory) {
        return "Base Swap Rate Oracle";
    }

    function getRate() external view returns (int256 rate, bool isValid) {
        (, rate, , , ) = latestRoundData();
        return (rate, true);
    }

    function supportsInterface(bytes4 interfaceId) public view virtual override(ERC165) returns (bool) {
        return
            interfaceId == type(IOracleMetadata).interfaceId ||
            interfaceId == type(IRateOracle).interfaceId ||
            super.supportsInterface(interfaceId);
    }
}
