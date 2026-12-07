// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { ICumulativeIndexSource } from "../interfaces/ICumulativeIndexSource.sol";

/// @notice Testnet cumulative index for RateOrderBook whose rate moves by itself, so a book on it
///         has something to trade without anyone feeding it. The rate is `BASE_RATE` plus four
///         triangle waves of unrelated periods (4h, 17h, 61h, 9d), between 2% and 18% a year, and
///         the index is its exact integral in closed form (simple interest from `origin`, the
///         book's own convention): no storage, no updates, never decreasing. Not any real rate.
contract MockVolatileIndexSource is ICumulativeIndexSource {
    uint256 public constant INITIAL_INDEX = 1e27;
    uint256 public constant BASE_RATE = 10e16; // 10%, WAD per year

    uint256 private constant WAD = 1e18;
    uint256 private constant YEAR = 365 days;

    /// @notice Where the index starts, 30 days before the deploy, so past indexes exist to seed a
    ///         book's first band from (`indexAt`).
    uint256 public immutable origin;

    string public constant description = "Volatile mock index (testnet)";

    constructor() {
        origin = block.timestamp - 30 days;
    }

    function getCumulativeIndex() external view returns (uint256, bool) {
        return (indexAt(block.timestamp), true);
    }

    /// @notice The index at `t` (at or after `origin`).
    function indexAt(uint256 t) public view returns (uint256) {
        uint256 elapsed = t - origin;
        int256 accrued = int256(BASE_RATE * elapsed);
        (, int256 w) = _wave(elapsed, 4 hours, 1.5e16);
        accrued += w;
        (, w) = _wave(elapsed, 17 hours, 2.5e16);
        accrued += w;
        (, w) = _wave(elapsed, 61 hours, 2e16);
        accrued += w;
        (, w) = _wave(elapsed, 9 days, 2e16);
        accrued += w;
        // The waves' amplitudes sum to 8%, under BASE_RATE, so `accrued` is never negative.
        return INITIAL_INDEX + Math.mulDiv(INITIAL_INDEX, uint256(accrued), WAD * YEAR);
    }

    /// @notice The instantaneous rate at `t`, WAD per year: the index's slope, for display.
    function rateAt(uint256 t) public view returns (uint256) {
        uint256 elapsed = t - origin;
        int256 rate = int256(BASE_RATE);
        (int256 r, ) = _wave(elapsed, 4 hours, 1.5e16);
        rate += r;
        (r, ) = _wave(elapsed, 17 hours, 2.5e16);
        rate += r;
        (r, ) = _wave(elapsed, 61 hours, 2e16);
        rate += r;
        (r, ) = _wave(elapsed, 9 days, 2e16);
        return uint256(rate + r);
    }

    /// @dev A triangle wave of `amplitude` (from -amplitude at the start of each period up to
    ///      +amplitude halfway) at `elapsed`, and its integral since 0 in rate-seconds. A whole
    ///      period integrates to 0, so only the current one counts.
    function _wave(uint256 elapsed, uint256 period, int256 amplitude) private pure returns (int256 rate, int256 integral) {
        int256 s = int256(elapsed % period);
        int256 p = int256(period);
        if (2 * s <= p) {
            rate = (amplitude * (4 * s - p)) / p;
            integral = (amplitude * (2 * s * s - s * p)) / p;
        } else {
            rate = (amplitude * (3 * p - 4 * s)) / p;
            integral = (amplitude * (3 * s * p - 2 * s * s - p * p)) / p;
        }
    }
}
