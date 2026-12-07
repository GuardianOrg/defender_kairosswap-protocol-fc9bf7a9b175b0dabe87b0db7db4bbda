// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { AbstractReferenceRate } from "./AbstractReferenceRate.sol";

// Interface for Aave V3 Protocol Data Provider
interface IAaveProtocolDataProvider {
    function getReserveData(
        address asset
    )
        external
        view
        returns (
            uint256, // configuration (unnamed)
            uint256 accruedToTreasuryScaled,
            uint256 totalAToken,
            uint256, // totalStableDebt (unnamed)
            uint256 totalVariableDebt,
            uint256 liquidityRate,
            uint256 variableBorrowRate, // This is what we want!
            uint256, // stableBorrowRate (unnamed)
            uint256, // averageStableRate (unnamed)
            uint256 liquidityIndex,
            uint256 variableBorrowIndex,
            uint40 lastUpdateTimestamp
        );
}

contract ReferenceRateAave is AbstractReferenceRate {
    address public immutable borrowToken;

    constructor(
        address _pool,
        string memory _description,
        address _borrowToken
    ) AbstractReferenceRate(_pool, _description) {
        require(_borrowToken != address(0), "Borrow token is not set");
        borrowToken = _borrowToken;
    }

    function _getRate(address pool) internal view override returns (uint256 rate, bool isValid) {
        require(pool != address(0), "Pool is not set");

        // Call Aave Protocol Data Provider
        IAaveProtocolDataProvider aaveDataProvider = IAaveProtocolDataProvider(pool);

        // We want variableBorrowRate (index 6) and liquidityIndex (index 9). An
        // unconfigured reserve returns all-zero data; Aave seeds liquidityIndex to
        // RAY at reserve init and it is never 0 afterwards, so it is the reliable
        // "reserve exists" signal (more so than lastUpdateTimestamp, which is 0
        // until the reserve's first interaction).
        (, , , , , , uint256 variableBorrowRate, , , uint256 liquidityIndex, , ) = aaveDataProvider.getReserveData(
            borrowToken
        );

        // Fail closed on an unconfigured reserve rather than reporting a phantom 0% rate.
        if (liquidityIndex == 0) {
            return (0, false);
        }

        // Convert the rate from ray (1e27) to WAD (1e18)
        uint256 rateInWad = (variableBorrowRate * 1e18) / 1e27;
        return (rateInWad, true);
    }

    function getTotalBorrow() external view override returns (uint256) {
        require(pool != address(0), "Pool is not set");

        // Call Aave Protocol Data Provider
        IAaveProtocolDataProvider aaveDataProvider = IAaveProtocolDataProvider(pool);
        (, , , uint256 totalStableDebt, uint256 totalVariableDebt, , , , , , , ) = aaveDataProvider.getReserveData(
            borrowToken
        );
        return totalStableDebt + totalVariableDebt;
    }
}
