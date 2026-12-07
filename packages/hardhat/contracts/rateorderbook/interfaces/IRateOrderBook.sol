// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { IRateOrderBookCore } from "./IRateOrderBookCore.sol";

/// @title IRateOrderBook
/// @notice The rate order book on a cumulative index that never falls (an Aave borrow index):
///         the floating leg is the index's growth, settlement interpolates observations either
///         side of expiry, and the margin floor rises with every observation.
interface IRateOrderBook is IRateOrderBookCore {
    /// @dev Index values are RAY. `indexLo`/`indexHi` bound the settlement index for the whole
    ///      series; `indexUnitsPos` is the sum of positive account index units (open interest).
    struct Series {
        uint64 openedAt;
        uint64 preTimestamp; // latest observation before expiry (trades and withdrawals record one too)
        uint64 postTimestamp; // first observation at or after expiry (0 until taken)
        bool finalized;
        bool fallbackSettled;
        uint64 takerFeeRate;
        uint64 makerRebateRate;
        uint128 maxOpenInterest;
        uint256 bandCentre; // WAD per year
        uint256 indexOpen;
        uint256 indexLo;
        uint256 indexHi;
        uint256 preIndex;
        uint256 postIndex;
        uint256 settlementIndex; // clamped to [indexLo, indexHi]
        uint256 indexUnitsPos;
    }

    event SeriesOpened(
        uint64 indexed expiry,
        uint256 indexOpen,
        uint256 indexLo,
        uint256 indexHi,
        uint256 bandCentre,
        uint64 takerFeeRate,
        uint64 makerRebateRate,
        uint128 maxOpenInterest
    );
    event Checkpoint(uint64 timestamp, uint256 index);
    event SettlementObservation(uint64 indexed expiry, uint64 timestamp, uint256 index, bool afterExpiry);

    error IndexUnavailable();
    error IndexRollback();
    error BandExhausted();
    error NoBandCheckpoint();
    error InvalidSeed();

    function poke() external returns (bool written);
    function pokeSeries(uint64 expiry) external;
}
