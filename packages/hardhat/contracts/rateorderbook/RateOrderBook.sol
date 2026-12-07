// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { SafeCast } from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import { IRateOrderBook } from "./interfaces/IRateOrderBook.sol";
import { ICumulativeIndexSource } from "./interfaces/ICumulativeIndexSource.sol";
import { RateOrderBookCore } from "./RateOrderBookCore.sol";
import { RateOrderBookMath as M } from "./lib/RateOrderBookMath.sol";

/// @title RateOrderBook
/// @notice Fixed-vs-floating swaps of up to `MAX_SERIES_LENGTH` on a single cumulative index (the
///         Base Aave V3 USDC variable borrow index), traded peer to peer on the shared order book
///         (`RateOrderBookCore`). The floating leg is the index's growth over the swap.
///
///         Band. At opening the series fixes [indexLo, indexHi] by growing the index at the band
///         centre (the trailing ~24h realized rate) minus/plus `bandHalfWidth` to expiry.
///
///         Margin floor. The floor is the latest index observed before expiry (clamped into the
///         band): the index never falls, and settlement never lands below that observation, so no
///         account is ever margined against an index higher than its settlement. The floor only
///         moves up, so a requirement never rises without trading.
///
///         Settlement. Every trade and withdrawal before expiry records the index it read, and
///         anyone can add one with `pokeSeries`. The first call to `finalize` (or `pokeSeries`) at
///         or after expiry records the post-expiry index, and `finalize` interpolates between the
///         latest pre-expiry observation and that one. The result is off from the true index at
///         expiry by at most the index's growth over a stretch as long as the gap between expiry
///         and the post observation (at the rate on either side of expiry), however old the pre
///         observation is, so one call shortly after expiry settles accurately. Each account then
///         claims collateral plus its payout.
contract RateOrderBook is RateOrderBookCore, IRateOrderBook {
    using SafeCast for uint256;

    struct IndexCheckpoint {
        uint64 timestamp;
        uint192 index;
    }

    /// @dev Settlement observations either side of a series' expiry.
    struct Observations {
        uint64 preTimestamp; // latest observation before expiry
        uint64 postTimestamp; // first observation at or after expiry (0 until taken)
        uint256 preIndex;
        uint256 postIndex;
    }

    uint64 public constant MAX_BAND_HALF_WIDTH = 1e17; // 10%
    uint256 public constant CHECKPOINT_SPACING = 1 hours;
    uint256 public constant CHECKPOINT_RING = 64;
    uint256 public constant MIN_BAND_CHECKPOINT_AGE = 12 hours;
    uint256 public constant TARGET_BAND_CHECKPOINT_AGE = 24 hours;
    uint256 public constant MAX_BAND_CHECKPOINT_AGE = 48 hours;

    ICumulativeIndexSource public immutable indexSource;

    uint256 public checkpointCount;
    IndexCheckpoint[64] private _checkpoints;
    mapping(uint64 expiry => Observations) private _observations;

    /// @param seedTimestamp With `seedIndex`, a past checkpoint read from an archive node, so the first
    ///        series can open at once instead of 12h after the first `poke`; 0 for none. See `_seedCheckpoint`.
    constructor(Config memory cfg, uint64 seedTimestamp, uint256 seedIndex) RateOrderBookCore(cfg) {
        indexSource = ICumulativeIndexSource(cfg.indexSource);
        if (seedTimestamp != 0) _seedCheckpoint(seedTimestamp, seedIndex);
    }

    // ───────────────────────────── series lifecycle ─────────────────────────────

    function openSeries(uint64 expiry) external whenNotPaused nonReentrant {
        SeriesState storage s = _openSeries(expiry);

        uint256 index = _readIndex();
        uint256 centre = _bandCentre(index);
        _writeCheckpoint(index);

        uint256 w = bandHalfWidth;
        uint256 dt = expiry - block.timestamp;
        Observations storage o = _observations[expiry];
        o.preTimestamp = uint64(block.timestamp);
        o.preIndex = index;
        s.bandCentre = centre.toInt256();
        s.indexOpen = index;
        s.indexLo = M.grow(index, centre > w ? centre - w : 0, dt);
        s.indexHi = M.grow(index, centre + w, dt);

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

    /// @notice Records an index checkpoint for band centres (at most one per `CHECKPOINT_SPACING`).
    function poke() external returns (bool written) {
        written = _writeCheckpoint(_readIndex());
    }

    /// @notice Records a settlement observation: the latest one before expiry, or the first one at
    ///         or after it.
    function pokeSeries(uint64 expiry) external {
        _activeSeries(expiry);
        Observations storage o = _observations[expiry];
        uint256 index = _readIndex();
        if (index < o.preIndex) revert IndexRollback();
        if (block.timestamp < expiry) _observePre(o, expiry, index);
        else if (o.postTimestamp == 0) _observePost(o, expiry, index);
    }

    /// @notice Settles a series at or after its expiry. Anyone may call; the first call records
    ///         the post-expiry observation itself.
    function finalize(uint64 expiry) external nonReentrant {
        SeriesState storage s = _activeSeries(expiry);
        if (block.timestamp < expiry) revert NotExpired();
        Observations storage o = _observations[expiry];

        if (o.postTimestamp == 0) {
            try indexSource.getCumulativeIndex() returns (uint256 index, bool valid) {
                if (valid && index >= o.preIndex) _observePost(o, expiry, index);
            } catch {}
        }

        // Both paths settle at or above `preIndex`, the floor every margin check relied on.
        uint256 raw;
        bool fallbackUsed;
        if (o.postTimestamp != 0) {
            raw = M.interpolate(o.preTimestamp, o.preIndex, o.postTimestamp, o.postIndex, expiry);
        } else {
            // The source has not answered since expiry: carry the last observation to expiry at
            // the band centre.
            if (block.timestamp < expiry + ORACLE_FAILURE_GRACE) revert NoSettlementObservation();
            raw = M.grow(o.preIndex, uint256(s.bandCentre), expiry - o.preTimestamp);
            fallbackUsed = true;
        }
        _settle(s, expiry, raw, fallbackUsed);
    }

    // ───────────────────────────── views ─────────────────────────────

    function getSeries(uint64 expiry) external view returns (Series memory) {
        SeriesState storage s = _series[expiry];
        Observations storage o = _observations[expiry];
        return
            Series({
                openedAt: s.openedAt,
                preTimestamp: o.preTimestamp,
                postTimestamp: o.postTimestamp,
                finalized: s.finalized,
                fallbackSettled: s.fallbackSettled,
                takerFeeRate: s.takerFeeRate,
                makerRebateRate: s.makerRebateRate,
                maxOpenInterest: s.maxOpenInterest,
                bandCentre: uint256(s.bandCentre),
                indexOpen: s.indexOpen,
                indexLo: s.indexLo,
                indexHi: s.indexHi,
                preIndex: o.preIndex,
                postIndex: o.postIndex,
                settlementIndex: s.settlementIndex,
                indexUnitsPos: s.indexUnitsPos
            });
    }

    /// @notice Open interest in collateral-token units of notional, at the current index.
    function openInterest(uint64 expiry) external view returns (uint256) {
        return _notionalOf(_series[expiry].indexUnitsPos, _readIndex());
    }

    function latestCheckpoint() external view returns (uint64 timestamp, uint256 index) {
        uint256 n = checkpointCount;
        if (n == 0) return (0, 0);
        IndexCheckpoint memory cp = _checkpoints[(n - 1) % CHECKPOINT_RING];
        return (cp.timestamp, cp.index);
    }

    // ───────────────────────────── hooks ─────────────────────────────

    /// @dev Also records the index read as the latest pre-expiry observation (trading closes
    ///      before expiry), so settlement cannot land below the floor this trade is margined at.
    function _tradeTerms(
        SeriesState storage s,
        uint64 expiry
    ) internal override returns (uint256 index, uint256 lo, uint256 tau) {
        Observations storage o = _observations[expiry];
        index = _readIndex();
        if (index < o.preIndex) revert IndexRollback();
        if (index >= s.indexHi) revert BandExhausted();
        _observePre(o, expiry, index);
        lo = index > s.indexLo ? index : s.indexLo;
        tau = expiry - block.timestamp;
    }

    function _previewTerms(
        SeriesState storage s,
        uint64 expiry
    ) internal view override returns (uint256 index, uint256 lo, uint256 tau) {
        index = _readIndex();
        lo = _floorView(s, expiry);
        tau = expiry > block.timestamp ? expiry - block.timestamp : 0;
    }

    /// @dev Lowest settlement index still reachable. Before expiry the live index is recorded as an
    ///      observation first; after it the floor is the last pre-expiry observation, because the
    ///      live index keeps rising past the value settlement will use. The last observation is
    ///      always a sound floor, so a source that cannot answer never blocks a withdrawal.
    function _floor(SeriesState storage s, uint64 expiry) internal override returns (uint256) {
        Observations storage o = _observations[expiry];
        if (block.timestamp < expiry) {
            (uint256 index, bool ok) = _tryReadIndex();
            if (ok && index > o.preIndex) _observePre(o, expiry, index);
        }
        return M.clamp(o.preIndex, s.indexLo, s.indexHi);
    }

    function _floorView(SeriesState storage s, uint64 expiry) internal view override returns (uint256 floor) {
        floor = _observations[expiry].preIndex;
        if (block.timestamp < expiry) {
            (uint256 index, bool ok) = _tryReadIndex();
            if (ok && index > floor) floor = index;
        }
        return M.clamp(floor, s.indexLo, s.indexHi);
    }

    function _legs(
        TradeContext memory ctx,
        uint16 tick,
        uint256 notional
    ) internal view override returns (uint256 fixedLeg, uint256 units) {
        return M.legs(notional, uint256(tick) * tickSize, ctx.tau, ctx.index);
    }

    function _notionalOf(uint256 units, uint256 index) internal pure override returns (uint256) {
        return Math.mulDiv(units, index, M.UNIT_SCALE);
    }

    function _maxBandHalfWidth() internal pure override returns (uint256) {
        return MAX_BAND_HALF_WIDTH;
    }

    // ───────────────────────────── index internals ─────────────────────────────

    function _tryReadIndex() internal view returns (uint256 index, bool ok) {
        try indexSource.getCumulativeIndex() returns (uint256 i, bool valid) {
            return (i, valid && i != 0);
        } catch {}
    }

    /// @dev Raises the observation even within one timestamp, so the floor covers every index a
    ///      margin check used whatever the source does inside a block.
    function _observePre(Observations storage o, uint64 expiry, uint256 index) internal {
        if (block.timestamp == o.preTimestamp && index <= o.preIndex) return;
        o.preTimestamp = uint64(block.timestamp);
        o.preIndex = index;
        emit SettlementObservation(expiry, uint64(block.timestamp), index, false);
    }

    function _observePost(Observations storage o, uint64 expiry, uint256 index) internal {
        o.postTimestamp = uint64(block.timestamp);
        o.postIndex = index;
        emit SettlementObservation(expiry, uint64(block.timestamp), index, true);
    }

    function _readIndex() internal view returns (uint256 index) {
        bool valid;
        (index, valid) = indexSource.getCumulativeIndex();
        if (!valid || index == 0) revert IndexUnavailable();
    }

    function _writeCheckpoint(uint256 index) internal returns (bool) {
        uint256 n = checkpointCount;
        if (n != 0) {
            IndexCheckpoint memory last = _checkpoints[(n - 1) % CHECKPOINT_RING];
            if (block.timestamp < last.timestamp + CHECKPOINT_SPACING) return false;
            if (index < last.index) revert IndexRollback();
        }
        _storeCheckpoint(n, uint64(block.timestamp), index);
        return true;
    }

    function _storeCheckpoint(uint256 n, uint64 timestamp, uint256 index) private {
        _checkpoints[n % CHECKPOINT_RING] = IndexCheckpoint(timestamp, index.toUint192());
        checkpointCount = n + 1;
        emit Checkpoint(timestamp, index);
    }

    /// @dev Records the deployer's past checkpoint, then the live index. The deployer supplies it, so it is
    ///      held to what a real checkpoint could be: old enough to centre a band (12–48h), never above the
    ///      live index, and a realized rate since then within the book's tick range. Anyone can check it
    ///      against the index source at that time.
    function _seedCheckpoint(uint64 timestamp, uint256 index) private {
        if (
            index == 0 ||
            timestamp + MIN_BAND_CHECKPOINT_AGE > block.timestamp ||
            timestamp + MAX_BAND_CHECKPOINT_AGE < block.timestamp
        ) revert InvalidSeed();
        uint256 live = _readIndex();
        uint256 age = block.timestamp - timestamp;
        if (index > live || M.annualRate(index, live, age) > uint256(maxTick) * tickSize) revert InvalidSeed();
        _storeCheckpoint(0, timestamp, index);
        _storeCheckpoint(1, uint64(block.timestamp), live);
    }

    /// @dev Realized rate since the checkpoint aged 12–48h that is closest to 24h old.
    function _bandCentre(uint256 index) internal view returns (uint256) {
        uint256 n = checkpointCount;
        uint256 count = n < CHECKPOINT_RING ? n : CHECKPOINT_RING;
        bool found;
        uint256 bestDiff;
        IndexCheckpoint memory best;
        for (uint256 k = 1; k <= count; ++k) {
            IndexCheckpoint memory cp = _checkpoints[(n - k) % CHECKPOINT_RING];
            uint256 age = block.timestamp - cp.timestamp;
            if (age > MAX_BAND_CHECKPOINT_AGE) break;
            if (age < MIN_BAND_CHECKPOINT_AGE) continue;
            uint256 diff = age > TARGET_BAND_CHECKPOINT_AGE
                ? age - TARGET_BAND_CHECKPOINT_AGE
                : TARGET_BAND_CHECKPOINT_AGE - age;
            if (!found || diff < bestDiff) {
                found = true;
                bestDiff = diff;
                best = cp;
            }
        }
        if (!found) revert NoBandCheckpoint();
        if (index < best.index) revert IndexRollback();
        return M.annualRate(best.index, index, block.timestamp - best.timestamp);
    }
}
