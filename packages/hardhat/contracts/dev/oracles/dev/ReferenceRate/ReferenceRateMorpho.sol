// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { AbstractReferenceRate } from "./AbstractReferenceRate.sol";

// Morpho contract structures based on actual Morpho contracts
struct MarketParams {
    address loanToken;
    address collateralToken;
    address oracle;
    address irm;
    uint256 lltv;
}

struct Market {
    uint128 totalSupplyAssets;
    uint128 totalSupplyShares;
    uint128 totalBorrowAssets;
    uint128 totalBorrowShares;
    uint128 lastUpdate;
    uint128 fee;
}

// Interface for Morpho main contract
interface IMorpho {
    function market(bytes32 id) external view returns (Market memory);
    function idToMarketParams(bytes32 id) external view returns (MarketParams memory);
    function expectedMarketBalances(
        MarketParams memory marketParams
    ) external view returns (uint256, uint256, uint256, uint256);
}

// Interface for Interest Rate Model
interface IIrm {
    function borrowRateView(MarketParams memory marketParams, Market memory market) external view returns (uint256);
}

contract ReferenceRateMorpho is AbstractReferenceRate {
    bytes32 public marketId;

    constructor(
        address _morpho,
        string memory _description,
        bytes32 _marketId
    ) AbstractReferenceRate(_morpho, _description) {
        marketId = _marketId;
    }

    function _getRate(address morphoAddress) internal view override returns (uint256 rate, bool isValid) {
        require(morphoAddress != address(0), "Morpho address is not set");

        // Get Morpho contract
        IMorpho morpho = IMorpho(morphoAddress);

        // Get current market state
        Market memory market = morpho.market(marketId);

        // An uncreated Morpho market reads back as all-zero, including lastUpdate.
        // Morpho stamps lastUpdate at createMarket and never resets it to 0, so
        // lastUpdate == 0 uniquely identifies a market that does not exist. Fail
        // closed (0, false) rather than reporting a phantom 0% rate as valid.
        if (market.lastUpdate == 0) {
            return (0, false);
        }

        // Get market parameters from Morpho (marketId is already bytes32)
        MarketParams memory marketParams = morpho.idToMarketParams(marketId);

        // Get the borrow rate from the Interest Rate Model
        if (marketParams.irm != address(0)) {
            IIrm irm = IIrm(marketParams.irm);
            uint256 borrowRate = irm.borrowRateView(marketParams, market);

            // For APR (simple annual rate), multiply by seconds per year
            // Do NOT use wTaylorCompounded as that gives APY (compounded)
            uint256 annualRate = borrowRate * 365 days;

            return (annualRate, true);
        }

        // A created market with irm == address(0) is a Morpho idle market: it
        // accrues no interest by design, so a 0% rate here is genuine and valid.
        return (0, true);
    }

    function getTotalBorrow() external view override returns (uint256) {
        require(pool != address(0), "Morpho address is not set");

        // Get Morpho contract
        IMorpho morpho = IMorpho(pool);

        // Get current market state
        Market memory market = morpho.market(marketId);

        return market.totalBorrowAssets;
    }
}
