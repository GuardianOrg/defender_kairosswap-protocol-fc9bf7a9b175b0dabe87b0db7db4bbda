// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { SafeCast } from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import { SignedMath } from "@openzeppelin/contracts/utils/math/SignedMath.sol";

import { IFundingRateOrderBook } from "./interfaces/IFundingRateOrderBook.sol";
import { IFundingIndexSource } from "./interfaces/IFundingIndexSource.sol";
import { RateOrderBookCore } from "./RateOrderBookCore.sol";
import { RateOrderBookMath as M } from "./lib/RateOrderBookMath.sol";

/// @title FundingRateOrderBook
/// @notice Fixed-vs-floating swaps of up to `MAX_SERIES_LENGTH` on a perp's hourly funding rate
///         (Hyperliquid BTC), traded peer to peer on the shared order book (`RateOrderBookCore`). The
///         floating leg is what a perp position pays in funding over the swap: notional times the
///         sum of the hourly rates settled while it is held.
///
///         Index. The source reports C, the running total of settled hourly rates. This book trades
///         the index `FUNDING_INDEX_BASE + 1e9 * C` (RAY), offset so it stays positive when funding
///         is negative. A fill of notional N at fixed rate r and index I_e pays the receive-fixed
///         side, at settlement index I,
///
///             N*r*tau/YEAR - N*(I - I_e)/RAY  =  fixedLeg - units*I/UNIT_SCALE,
///             fixedLeg = N*I_e/RAY + N*r*tau/YEAR,   units = N*WAD,
///
///         and the pay-fixed side the negation: the index's difference, not its ratio, since funding
///         is paid on notional and does not compound.
///
///         Hours. Funding settles on the hour, and a perp pays every settlement it is held through. A
///         fill in hour h enters at C[h] and receives the settlements of hours h+1 to the expiry hour,
///         so its fixed leg and fee run over the same whole hours: every fill within an hour gets the
///         same terms. Trading waits until hour h is reported, so nobody trades on an index missing
///         a settlement that is already public.
///
///         Rates. Funding can be negative: tick 0 is `minRate`, the band centre is the last 24
///         settlements annualized and may be negative, and the band may reach below zero.
///
///         Margin. The index can fall, so the reachable settlement range is the whole band
///         [indexLo, indexHi]: there is no rising floor, and a position's requirement is fixed until
///         it trades.
///
///         Settlement. A series settles at its expiry hour's index once that hour is reported. If it
///         is still missing `ORACLE_FAILURE_GRACE` after expiry, the latest reported hour (not before
///         the series opened) is carried to expiry at the band centre. Either way the result is
///         clamped into the band.
contract FundingRateOrderBook is RateOrderBookCore, IFundingRateOrderBook {
    /// @notice Index at zero cumulative funding (RAY), leaving room for the total to go negative.
    uint256 public constant FUNDING_INDEX_BASE = 1e9 * M.RAY;
    uint256 public constant BAND_LOOKBACK_HOURS = 24;
    uint64 public constant MAX_BAND_HALF_WIDTH = 5e17; // 50%
    /// @dev Cumulative funding (WAD fraction) to index units (RAY).
    uint256 internal constant CUMULATIVE_SCALE = 1e9;
    uint256 internal constant HOURS_PER_YEAR = M.YEAR / 1 hours;

    IFundingIndexSource public immutable indexSource;
    /// @notice Fixed rate at tick 0, WAD per year; tick t quotes `minRate + t * tickSize`.
    int64 public immutable minRate;

    constructor(Config memory cfg, int64 minRate_) RateOrderBookCore(cfg) {
        if (cfg.seriesSpacing % 1 hours != 0 || cfg.expiryOffset % 1 hours != 0) revert InvalidConfig();
        int256 maxRate = int256(minRate_) + int256(uint256(cfg.maxTick) * cfg.tickSize);
        if (minRate_ < -int256(M.WAD) || maxRate > int256(M.WAD)) revert InvalidConfig();
        indexSource = IFundingIndexSource(cfg.indexSource);
        minRate = minRate_;
    }

    // ───────────────────────────── series lifecycle ─────────────────────────────

    function openSeries(uint64 expiry) external whenNotPaused nonReentrant {
        SeriesState storage s = _openSeries(expiry);

        uint256 hour = block.timestamp / 1 hours;
        uint256 index = _indexAt(hour);
        (uint256 past, bool ok) = _tryIndexAt(hour - BAND_LOOKBACK_HOURS);
        if (!ok) revert NoBandHistory();
        int256 centre = _annualRate(past, index, BAND_LOOKBACK_HOURS);

        int256 w = int256(uint256(bandHalfWidth));
        uint256 hours_ = expiry / 1 hours - hour;
        s.bandCentre = centre;
        s.indexOpen = index;
        s.indexLo = _shift(index, centre - w, hours_);
        s.indexHi = _shift(index, centre + w, hours_);

        emit SeriesOpened(
            expiry,
            index,
            s.indexLo,
            s.indexHi,
            centre,
            s.takerFeeRate,
            s.makerRebateRate,
            s.maxOpenInterest
        );
    }

    /// @notice Settles a series at or after its expiry, at the expiry hour's index. Anyone may call.
    function finalize(uint64 expiry) external nonReentrant {
        SeriesState storage s = _activeSeries(expiry);
        if (block.timestamp < expiry) revert NotExpired();

        uint256 expiryHour = expiry / 1 hours;
        (uint256 raw, bool reported) = _tryIndexAt(expiryHour);
        if (!reported) {
            if (block.timestamp < expiry + ORACLE_FAILURE_GRACE) revert NoSettlementObservation();
            raw = _fallbackIndex(s, expiryHour);
        }
        _settle(s, expiry, raw, !reported);
    }

    // ───────────────────────────── views ─────────────────────────────

    function getSeries(uint64 expiry) external view returns (Series memory) {
        SeriesState storage s = _series[expiry];
        return
            Series({
                openedAt: s.openedAt,
                finalized: s.finalized,
                fallbackSettled: s.fallbackSettled,
                takerFeeRate: s.takerFeeRate,
                makerRebateRate: s.makerRebateRate,
                maxOpenInterest: s.maxOpenInterest,
                bandCentre: s.bandCentre,
                indexOpen: s.indexOpen,
                indexLo: s.indexLo,
                indexHi: s.indexHi,
                settlementIndex: s.settlementIndex,
                indexUnitsPos: s.indexUnitsPos
            });
    }

    /// @notice Open interest in collateral-token units of notional.
    function openInterest(uint64 expiry) external view returns (uint256) {
        return _series[expiry].indexUnitsPos / M.WAD;
    }

    /// @notice The book's index at `hour`, if the source has reported it.
    function indexAt(uint256 hour) external view returns (uint256 index, bool available) {
        return _tryIndexAt(hour);
    }

    // ───────────────────────────── hooks ─────────────────────────────

    function _tradeTerms(
        SeriesState storage s,
        uint64 expiry
    ) internal view override returns (uint256 index, uint256 lo, uint256 tau) {
        return _previewTerms(s, expiry);
    }

    /// @dev Entry at the current hour's index; the fixed leg and fees run from that hour to expiry.
    function _previewTerms(
        SeriesState storage s,
        uint64 expiry
    ) internal view override returns (uint256 index, uint256 lo, uint256 tau) {
        uint256 hour = block.timestamp / 1 hours;
        index = _indexAt(hour);
        lo = s.indexLo;
        tau = expiry > hour * 1 hours ? expiry - hour * 1 hours : 0;
    }

    function _floor(SeriesState storage s, uint64) internal view override returns (uint256) {
        return s.indexLo;
    }

    function _floorView(SeriesState storage s, uint64) internal view override returns (uint256) {
        return s.indexLo;
    }

    function _legs(
        TradeContext memory ctx,
        uint16 tick,
        uint256 notional
    ) internal view override returns (uint256 fixedLeg, uint256 units) {
        int256 rate = int256(minRate) + int256(uint256(tick) * tickSize);
        uint256 accrued = Math.mulDiv(notional, SignedMath.abs(rate) * ctx.tau, M.WAD * M.YEAR);
        uint256 entry = Math.mulDiv(notional, ctx.index, M.RAY);
        fixedLeg = rate >= 0 ? entry + accrued : entry - accrued;
        units = notional * M.WAD;
    }

    function _notionalOf(uint256 units, uint256) internal pure override returns (uint256) {
        return units / M.WAD;
    }

    function _maxBandHalfWidth() internal pure override returns (uint256) {
        return MAX_BAND_HALF_WIDTH;
    }

    // ───────────────────────────── index internals ─────────────────────────────

    function _indexAt(uint256 hour) internal view returns (uint256 index) {
        bool ok;
        (index, ok) = _tryIndexAt(hour);
        if (!ok) revert HourNotReported();
    }

    /// @dev A total of 1e9 (in fraction terms) or more either way reads as unavailable: no real
    ///      funding gets there, and it keeps the index positive.
    function _tryIndexAt(uint256 hour) internal view returns (uint256 index, bool ok) {
        try indexSource.cumulativeFundingAt(hour) returns (int256 cumulative, bool available) {
            int256 bound = int256(FUNDING_INDEX_BASE / CUMULATIVE_SCALE);
            if (!available || cumulative <= -bound || cumulative >= bound) return (0, false);
            return (uint256(int256(FUNDING_INDEX_BASE) + cumulative * int256(CUMULATIVE_SCALE)), true);
        } catch {}
    }

    /// @dev The latest reported hour, not before the series opened, carried to the expiry hour at
    ///      the band centre.
    function _fallbackIndex(SeriesState storage s, uint256 expiryHour) internal view returns (uint256) {
        uint256 hour = s.openedAt / 1 hours;
        uint256 index = s.indexOpen;
        try indexSource.latestFundingHour() returns (uint256 latest) {
            if (latest > hour && latest < expiryHour) {
                (uint256 latestIndex, bool ok) = _tryIndexAt(latest);
                if (ok) (hour, index) = (latest, latestIndex);
            }
        } catch {}
        return _shift(index, s.bandCentre, expiryHour - hour);
    }

    /// @dev Annualized rate (WAD per year) implied by the index moving `from` -> `to` over `hours_`.
    function _annualRate(uint256 from, uint256 to, uint256 hours_) internal pure returns (int256) {
        return ((int256(to) - int256(from)) * int256(HOURS_PER_YEAR)) / int256(hours_ * CUMULATIVE_SCALE);
    }

    /// @dev `index` moved by `rate` (WAD per year) accrued over `hours_`.
    function _shift(uint256 index, int256 rate, uint256 hours_) internal pure returns (uint256) {
        int256 delta = (rate * int256(hours_ * CUMULATIVE_SCALE)) / int256(HOURS_PER_YEAR);
        return SafeCast.toUint256(int256(index) + delta);
    }
}
