// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import "@openzeppelin/contracts/utils/math/Math.sol";
import { IChainlinkOracle } from "../../../interfaces/External.sol";

contract SimpleOracle {
    address public immutable baseOracle;
    address public immutable quoteOracle;
    string public description;

    constructor(address _baseOracle, address _quoteOracle, string memory _description) {
        baseOracle = _baseOracle;
        quoteOracle = _quoteOracle;
        description = _description;
    }

    function decimals() external pure returns (uint8) {
        return 18;
    }

    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        uint256 price = getPrice();
        return (0, int256(price), block.timestamp, block.timestamp, 0);
    }

    function getPrice() public view returns (uint256) {
        // Get base price
        (, int256 basePrice, , , ) = IChainlinkOracle(baseOracle).latestRoundData();
        uint8 baseDecimals = IChainlinkOracle(baseOracle).decimals();

        // Get quote price
        (, int256 quotePrice, , , ) = IChainlinkOracle(quoteOracle).latestRoundData();
        uint8 quoteDecimals = IChainlinkOracle(quoteOracle).decimals();

        // Convert to same decimals (use 18 as standard)
        (bool success, uint256 basePriceNormalized) = Math.tryMul(uint256(basePrice), 10 ** (18 - baseDecimals));
        require(success, "Base price multiplication overflow");

        (bool success2, uint256 quotePriceNormalized) = Math.tryMul(uint256(quotePrice), 10 ** (18 - quoteDecimals));
        require(success2, "Quote price multiplication overflow");

        // Calculate final price (base/quote) using OpenZeppelin Math
        return Math.mulDiv(basePriceNormalized, 1e18, quotePriceNormalized);
    }
}

contract OracleFactory {
    event OracleCreated(
        address indexed baseOracle,
        address indexed quoteOracle,
        address indexed newOracle,
        string description
    );

    function deployOracle(address baseOracle, address quoteOracle) external returns (address) {
        require(baseOracle != address(0), "Invalid base oracle");
        require(quoteOracle != address(0), "Invalid quote oracle");

        // Get descriptions from both oracles
        string memory baseDesc = IChainlinkOracle(baseOracle).description();
        string memory quoteDesc = IChainlinkOracle(quoteOracle).description();

        // Create combined description (e.g., "BTC/USDC")
        string memory description = string(abi.encodePacked(baseDesc, " / ", quoteDesc));

        SimpleOracle oracle = new SimpleOracle(baseOracle, quoteOracle, description);
        emit OracleCreated(baseOracle, quoteOracle, address(oracle), description);
        return address(oracle);
    }
}
