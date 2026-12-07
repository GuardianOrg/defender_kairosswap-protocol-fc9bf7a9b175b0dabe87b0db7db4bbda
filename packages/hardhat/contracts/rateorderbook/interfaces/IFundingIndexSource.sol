// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

/// @notice The calls FundingRateOrderBook makes to its rate source: a perp's settled hourly funding
///         rates as a running total, keyed by hour index (unix seconds / 1 hours of the settlement).
interface IFundingIndexSource {
    /// @return cumulative Sum of every settled hourly rate through `hour`, as a fraction in WAD (an
    ///         hour at 0.00125% adds 1.25e13). Signed: funding can be negative.
    /// @return available False until `hour` is reported, and for hours before the first report.
    function cumulativeFundingAt(uint256 hour) external view returns (int256 cumulative, bool available);

    /// @notice The latest hour reported.
    function latestFundingHour() external view returns (uint256);
}
