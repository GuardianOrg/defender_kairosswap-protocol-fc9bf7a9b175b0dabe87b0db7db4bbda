// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { IFundingIndexSource } from "../interfaces/IFundingIndexSource.sol";

/// @notice Local-fork funding feed for FundingRateOrderBook. Every hour from `firstHour` up to the
///         current block's counts as reported, at the hourly rate in force for it, so moving the
///         clock needs no reports. Testing only: anyone can change the rate or stall the feed.
contract MockFundingIndexSource is IFundingIndexSource {
    /// @dev From `startHour` on, each hour adds `hourly` to the total `startCumulative` had reached.
    struct Segment {
        uint256 startHour;
        int256 startCumulative;
        int256 hourly;
    }

    uint256 public immutable firstHour;
    /// @notice While non-zero, the last hour reported: later hours stay missing, as in an outage.
    uint256 public stalledAt;
    Segment[] internal _segments;

    event HourlyRateSet(uint256 fromHour, int256 hourly);
    event Stalled(uint256 hour);
    event Resumed();

    /// @param hourly_ WAD fraction per hour (1.25e13 is 0.00125% an hour, 10.95% a year).
    constructor(uint256 firstHour_, int256 hourly_) {
        require(firstHour_ <= block.timestamp / 1 hours, "first hour in the future");
        firstHour = firstHour_;
        _segments.push(Segment(firstHour_, 0, hourly_));
    }

    /// @notice Sets the rate of every hour after the current one (which is already reported).
    function setHourly(int256 hourly_) external {
        uint256 hour = block.timestamp / 1 hours;
        Segment storage last = _segments[_segments.length - 1];
        if (last.startHour == hour) last.hourly = hourly_;
        else _segments.push(Segment(hour, _cumulative(hour), hourly_));
        emit HourlyRateSet(hour + 1, hourly_);
    }

    /// @notice Stops reporting after the current hour, or resumes (the missed hours then report too).
    function setStalled(bool stalled) external {
        if (stalled) {
            stalledAt = block.timestamp / 1 hours;
            emit Stalled(stalledAt);
        } else {
            stalledAt = 0;
            emit Resumed();
        }
    }

    function hourly() external view returns (int256) {
        return _segments[_segments.length - 1].hourly;
    }

    function latestFundingHour() public view returns (uint256) {
        return stalledAt != 0 ? stalledAt : block.timestamp / 1 hours;
    }

    function cumulativeFundingAt(uint256 hour) external view returns (int256, bool) {
        if (hour < firstHour || hour > latestFundingHour()) return (0, false);
        return (_cumulative(hour), true);
    }

    function _cumulative(uint256 hour) internal view returns (int256) {
        uint256 i = _segments.length;
        while (_segments[--i].startHour > hour) {}
        Segment storage s = _segments[i];
        return s.startCumulative + s.hourly * int256(hour - s.startHour);
    }
}
