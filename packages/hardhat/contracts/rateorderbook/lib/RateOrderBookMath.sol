// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { SafeCast } from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @title RateOrderBookMath
/// @notice Pure payoff, margin and fee math for RateOrderBook. Rates are WAD per year, indices RAY.
/// @dev A fill of notional N at fixed rate r, index I_e and time-to-expiry tau pays the
///      receive-fixed side, at settlement index I,
///
///          N*r*tau/YEAR - N*(I/I_e - 1)  =  fixedLeg - units*I/UNIT_SCALE,
///          fixedLeg = N + N*r*tau/YEAR,   units = N*UNIT_SCALE/I_e,
///
///      and the pay-fixed side the negation. Payouts are linear in I, so an account is the pair
///      (fixedCash, indexUnits) and its worst case over an index range sits at one end of it.
library RateOrderBookMath {
    uint256 internal constant WAD = 1e18;
    uint256 internal constant RAY = 1e27;
    uint256 internal constant YEAR = 365 days;
    /// @dev Index units carry WAD of extra precision over the collateral token's own decimals.
    uint256 internal constant UNIT_SCALE = WAD * RAY;

    function legs(
        uint256 notional,
        uint256 rate,
        uint256 tau,
        uint256 index
    ) internal pure returns (uint256 fixedLeg, uint256 units) {
        fixedLeg = notional + Math.mulDiv(notional, rate * tau, WAD * YEAR);
        units = Math.mulDiv(notional, UNIT_SCALE, index);
    }

    /// @notice Value of `units` at `index`, rounded toward negative infinity.
    function unitValue(int256 units, uint256 index) internal pure returns (int256) {
        if (units >= 0) return SafeCast.toInt256(Math.mulDiv(uint256(units), index, UNIT_SCALE));
        return -SafeCast.toInt256(Math.mulDiv(uint256(-units), index, UNIT_SCALE, Math.Rounding.Ceil));
    }

    function payoff(int256 fixedCash, int256 units, uint256 index) internal pure returns (int256) {
        return fixedCash + unitValue(units, index);
    }

    /// @notice Collateral needed to cover the position's worst payout for any settlement index in
    ///         [lo, hi]: rising payouts (units > 0) are worst at lo, falling ones at hi.
    function required(int256 fixedCash, int256 units, uint256 lo, uint256 hi) internal pure returns (uint256) {
        int256 worst = payoff(fixedCash, units, units >= 0 ? lo : hi);
        return worst >= 0 ? 0 : uint256(-worst);
    }

    /// @notice `required`, with resting orders that may fill: at each end of [lo, hi] the position's
    ///         payoff there less `lossLo`/`lossHi`, what the orders would lose there if they filled.
    function requiredWithOrders(
        int256 fixedCash,
        int256 units,
        uint256 lo,
        uint256 hi,
        uint256 lossLo,
        uint256 lossHi
    ) internal pure returns (uint256) {
        int256 atLo = payoff(fixedCash, units, lo) - SafeCast.toInt256(lossLo);
        int256 atHi = payoff(fixedCash, units, hi) - SafeCast.toInt256(lossHi);
        int256 worst = atLo < atHi ? atLo : atHi;
        return worst >= 0 ? 0 : uint256(-worst);
    }

    /// @notice What a position change loses at `index` (0 if it gains there).
    function lossAt(int256 fixedCash, int256 units, uint256 index) internal pure returns (uint256) {
        int256 p = payoff(fixedCash, units, index);
        return p >= 0 ? 0 : uint256(-p);
    }

    /// @notice `notional * rate * tau / YEAR`, for fees and rebates.
    function accrual(
        uint256 notional,
        uint256 rate,
        uint256 tau,
        Math.Rounding rounding
    ) internal pure returns (uint256) {
        return Math.mulDiv(notional, rate * tau, WAD * YEAR, rounding);
    }

    /// @notice `index` grown at `rate` simple interest over `dt` seconds.
    function grow(uint256 index, uint256 rate, uint256 dt) internal pure returns (uint256) {
        return index + Math.mulDiv(index, rate * dt, WAD * YEAR);
    }

    /// @notice Simple annualised rate implied by an index moving `fromIndex` -> `toIndex` over `dt`.
    function annualRate(uint256 fromIndex, uint256 toIndex, uint256 dt) internal pure returns (uint256) {
        return Math.mulDiv(toIndex - fromIndex, WAD * YEAR, fromIndex * dt);
    }

    /// @notice Linear interpolation of the index at `t`, with t0 <= t <= t1 and i0 <= i1.
    function interpolate(uint256 t0, uint256 i0, uint256 t1, uint256 i1, uint256 t) internal pure returns (uint256) {
        if (t1 == t0) return i1;
        return i0 + Math.mulDiv(i1 - i0, t - t0, t1 - t0);
    }

    function clamp(uint256 x, uint256 lo, uint256 hi) internal pure returns (uint256) {
        if (x < lo) return lo;
        if (x > hi) return hi;
        return x;
    }
}
