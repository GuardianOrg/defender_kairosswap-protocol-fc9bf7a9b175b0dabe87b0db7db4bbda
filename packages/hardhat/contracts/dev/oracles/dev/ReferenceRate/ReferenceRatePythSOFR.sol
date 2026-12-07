// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import "@pythnetwork/pyth-sdk-solidity/IPyth.sol";
import "@pythnetwork/pyth-sdk-solidity/PythStructs.sol";

contract PythSOFR {
    IPyth pythContract;

    // SOFR price feed id
    // 0x0f5fd558019a7cad9eaa012cd7228c65f2b7ed31db3f66ec557087a769df0f67
    bytes32 priceFeedId;

    /**
     * @param _pythContract The address of the Pyth contract
     * @param _priceFeedId The price feed id of the SOFR price feed
     */
    constructor(address _pythContract, bytes32 _priceFeedId) {
        // The IPyth interface from pyth-sdk-solidity provides the methods to interact with the Pyth contract.
        // Instantiate it with the Pyth contract address from https://docs.pyth.network/price-feeds/contract-addresses/evm
        pythContract = IPyth(_pythContract);
        priceFeedId = _priceFeedId;
    }

    function _getGetRateNoOlderThan(uint256 secondsAgo) internal view returns (PythStructs.Price memory) {
        uint256 age = secondsAgo;
        PythStructs.Price memory currentRate = pythContract.getPriceNoOlderThan(priceFeedId, age);
        // uint256 scaleFactor = 10 ** (18 + currentRate.expo);
        // currentRate.price = currentRate.price / currentRate.conf;
        return currentRate;
    }

    function _pythToRoundData(
        PythStructs.Price memory result
    )
        internal
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        int64 rate = result.price;
        int32 expo = result.expo;
        uint256 publishTime = result.publishTime;

        // Convert to int256 for proper scaling
        int256 rateInt256 = int256(rate);
        int256 expoInt256 = int256(expo);
        int256 scaleFactor = 18 + expoInt256;

        // Scale the rate by the scale factor - convert exponentiation result to int256
        int256 rateWad = rateInt256 * int256(10 ** uint256(scaleFactor));

        return (0, rateWad, block.timestamp, publishTime, 0);
    }

    /**
     * This method is an example of how to interact with the Pyth contract.
     * Fetch the priceUpdate from Hermes and pass it to the Pyth contract to update the prices.
     * Add the priceUpdate argument to any method on your contract that needs to read the Pyth price.
     * See https://docs.pyth.network/price-feeds/fetch-price-updates for more information on how to fetch the priceUpdate.
     */
    function getRate() public view returns (PythStructs.Price memory) {
        // Read the current price from a price feed if it is less than 60 seconds old.
        // Each price feed (e.g., ETH/USD) is identified by a price feed ID.
        // The complete list of feed IDs is available at https://docs.pyth.network/price-feeds/price-feeds
        // bytes32 priceFeedId = 0x0f5fd558019a7cad9eaa012cd7228c65f2b7ed31db3f66ec557087a769df0f67; // SOFR
        PythStructs.Price memory result = pythContract.getPriceUnsafe(priceFeedId);

        return (result);
    }

    function latestRoundDataNoOlderThan(
        uint256 secondsAgo
    )
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        return _pythToRoundData(_getGetRateNoOlderThan(secondsAgo));
    }

    function decimals() external pure returns (uint8) {
        return 18;
    }

    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        PythStructs.Price memory result = getRate();
        return _pythToRoundData(result);
    }
}
