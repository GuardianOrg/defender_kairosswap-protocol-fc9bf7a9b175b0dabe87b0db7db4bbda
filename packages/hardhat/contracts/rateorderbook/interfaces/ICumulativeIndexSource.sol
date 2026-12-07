// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

/// @notice The one call RateOrderBook makes to its rate source: a non-decreasing cumulative
///         index in RAY (1e27).
/// @dev Same signature as the deployed `CumulativeIndexBorrowAave` adapters, so one of those is
///      the source. Declared here so this module imports nothing from SwapCore.
interface ICumulativeIndexSource {
    function getCumulativeIndex() external view returns (uint256 cumulativeIndex, bool isValid);
}
