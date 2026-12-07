// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { IRateOrderBookCore } from "./IRateOrderBookCore.sol";

/// @title IFundingRateOrderBook
/// @notice The rate order book on a perp's hourly funding: the floating leg is the funding settled
///         while a swap is held, fills and settlement run on whole hours, and rates may be negative.
interface IFundingRateOrderBook is IRateOrderBookCore {
    /// @dev Index values are RAY (see FundingRateOrderBook). `indexLo`/`indexHi` bound the
    ///      settlement index for the whole series; `indexUnitsPos` is the sum of positive account
    ///      index units (open interest).
    struct Series {
        uint64 openedAt;
        bool finalized;
        bool fallbackSettled;
        uint64 takerFeeRate;
        uint64 makerRebateRate;
        uint128 maxOpenInterest;
        int256 bandCentre; // WAD per year
        uint256 indexOpen;
        uint256 indexLo;
        uint256 indexHi;
        uint256 settlementIndex; // clamped to [indexLo, indexHi]
        uint256 indexUnitsPos;
    }

    event SeriesOpened(
        uint64 indexed expiry,
        uint256 indexOpen,
        uint256 indexLo,
        uint256 indexHi,
        int256 bandCentre,
        uint64 takerFeeRate,
        uint64 makerRebateRate,
        uint128 maxOpenInterest
    );

    error HourNotReported();
    error NoBandHistory();
}
