// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.34;

/// @notice Minimal Aave V3 Pool surface used by the fixed-rate loan router.
interface IAaveV3Pool {
    struct ReserveConfigurationMap {
        uint256 data;
    }

    /// @dev Aave V3 `DataTypes.ReserveDataLegacy` — the 15-field shape `getReserveData` has returned
    ///      since V3.0 (same struct as `CumulativeIndexBorrowAave`'s `IAavePool`).
    struct ReserveDataLegacy {
        ReserveConfigurationMap configuration;
        uint128 liquidityIndex;
        uint128 currentLiquidityRate;
        uint128 variableBorrowIndex;
        uint128 currentVariableBorrowRate;
        uint128 currentStableBorrowRate;
        uint40 lastUpdateTimestamp;
        uint16 id;
        address aTokenAddress;
        address stableDebtTokenAddress;
        address variableDebtTokenAddress;
        address interestRateStrategyAddress;
        uint128 accruedToTreasury;
        uint128 unbacked;
        uint128 isolationModeTotalDebt;
    }

    function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode) external;

    function borrow(
        address asset,
        uint256 amount,
        uint256 interestRateMode,
        uint16 referralCode,
        address onBehalfOf
    ) external;

    function getReserveData(address asset) external view returns (ReserveDataLegacy memory);

    function getUserAccountData(
        address user
    )
        external
        view
        returns (
            uint256 totalCollateralBase,
            uint256 totalDebtBase,
            uint256 availableBorrowsBase,
            uint256 currentLiquidationThreshold,
            uint256 ltv,
            uint256 healthFactor
        );
}
