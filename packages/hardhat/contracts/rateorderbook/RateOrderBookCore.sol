// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { Multicall } from "@openzeppelin/contracts/utils/Multicall.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { SafeCast } from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import { IRateOrderBookCore } from "./interfaces/IRateOrderBookCore.sol";
import { RateOrderBookMath as M } from "./lib/RateOrderBookMath.sol";
import { TickBitmap } from "./lib/TickBitmap.sol";

/// @title RateOrderBookCore
/// @notice The order book every rate book shares: series, collateral, orders, matching, fees, caps
///         and pause. A book built on it supplies its index through the hooks at the end of this
///         contract (the index and margin range a trade uses, how a fill becomes legs, the
///         withdrawal floor, how open interest is measured) and opens and settles its own series.
///
///         Series. Expiries fall every `seriesSpacing` seconds; a series opens `seriesLength` before
///         its expiry and trades until `cutoff` before it. Every fill in a series covers
///         [fill time, expiry], so positions in a series are fungible and net against each other.
///
///         Band. At opening the book fixes [indexLo, indexHi], and the settlement index is clamped
///         into it, which bounds every payout.
///
///         Margin. An account's payout is linear in the settlement index, so its worst case is at
///         one end of the reachable range [floor, indexHi], where the floor is the book's lowest
///         reachable settlement index. Collateral must cover the worst case after every trade and
///         withdrawal. Without trading the position's requirement never rises (the upper end is fixed
///         and the floor never falls), so nothing is ever liquidated.
///         What resting orders add can rise: their losses are valued when placed, while a rising
///         floor lowers a receive-fixed position's payoff at the low end. An account can then show
///         nothing free, or fail a further trade, until it cancels; its position stays covered.
///
///         Orders. A resting order records what its fill would lose at each end of the reachable
///         range, valued when it is placed, and an account sums these per end. Payouts are linear,
///         so collateral covering the position's payoff at each end less that end's sum covers any
///         combination of its orders filling. A bid only loses at the low end and an offer at the
///         high end, so a two-sided quote is margined for its larger side, and an order that would
///         reduce the position adds little or nothing. The values can drift below what a later fill
///         needs, so the maker is re-checked at fill time and an underfunded order is cancelled
///         rather than filled; a taker never reverts on it.
///
///         Caps. `maxOpenInterest` bounds a series' notional (the owner can raise it on a live
///         series); `maxTotalCollateral` bounds the collateral held across all series. Both only
///         stop new exposure or deposits: withdrawals and claims are never capped.
///
///         Batching. `multicall` runs several of this contract's calls in one transaction as the
///         caller (deposit + take, claimInto + place to roll into the next series, cancel + place),
///         each with its own checks; one failing call reverts the batch.
abstract contract RateOrderBookCore is IRateOrderBookCore, Ownable2Step, Pausable, ReentrancyGuard, Multicall {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;

    struct Level {
        uint64 head;
        uint64 tail;
        uint128 total;
    }

    /// @dev What every book stores for a series. Index values are RAY. `indexUnitsPos` is the sum
    ///      of positive account index units (open interest).
    struct SeriesState {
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

    /// @dev Per-trade values shared by every fill in one `place`/`take`.
    struct TradeContext {
        uint64 expiry;
        uint256 index;
        uint256 lo; // lowest reachable settlement index
        uint256 hi; // indexHi
        uint256 tau; // seconds the fixed leg and fees accrue for
        uint64 takerFeeRate;
        uint64 makerRebateRate;
    }

    /// @notice Fills per `place`/`take` at most (the caller's `maxFills` is bounded by it).
    uint256 public constant MAX_FILLS = 32;
    /// @notice Resting orders one walk may visit, fills and cancellations of expired, underfunded or
    ///         self-trade orders together: dead orders cost a taker gas, never its fill budget.
    uint256 public constant MAX_VISITS = 128;
    /// @notice Shortest life an order with a `goodTill` may have. An order that expires sooner
    ///         would sit dead at the front of the book, costing takers visits at no risk to its
    ///         owner; this keeps it live and fillable for a while first.
    uint256 public constant MIN_ORDER_LIFETIME = 15 minutes;
    uint64 public constant MAX_TAKER_FEE_RATE = 25e14; // 25 bp per year
    uint64 public constant MIN_BAND_HALF_WIDTH = 1e15; // 10 bp
    uint256 public constant MAX_SERIES_LENGTH = 30 days;
    uint256 public constant ORACLE_FAILURE_GRACE = 7 days;

    IERC20 public immutable collateralToken;
    uint32 public immutable seriesLength;
    uint32 public immutable seriesSpacing;
    uint32 public immutable expiryOffset;
    uint32 public immutable cutoff;
    uint64 public immutable tickSize;
    uint16 public immutable maxTick;
    uint128 public immutable minOrderNotional;

    address public treasury;
    uint64 public takerFeeRate;
    uint64 public makerRebateRate;
    uint64 public bandHalfWidth;
    uint128 public maxOpenInterest;
    uint128 public maxTotalCollateral;
    uint256 public treasuryAccrued;
    /// @notice Tokens held for accounts and fees across all series (deposits less withdrawals,
    ///         claims paid and fees collected): what the deposit cap bounds.
    uint256 public totalCollateral;

    uint64 public nextOrderId = 1;

    mapping(uint64 expiry => SeriesState) internal _series;
    mapping(uint64 expiry => mapping(address account => Account)) private _accounts;
    /// @dev Word key: side << 8 | (tick >> 8).
    mapping(uint64 expiry => mapping(uint256 key => uint256 word)) private _bitmap;
    /// @dev Level key: side << 16 | tick.
    mapping(uint64 expiry => mapping(uint256 key => Level)) private _levels;
    mapping(uint64 orderId => Order) private _orders;

    constructor(Config memory cfg) Ownable(cfg.owner) {
        if (cfg.indexSource == address(0) || cfg.collateralToken == address(0) || cfg.treasury == address(0)) {
            revert ZeroAddress();
        }
        if (cfg.seriesLength == 0 || cfg.seriesLength > MAX_SERIES_LENGTH) revert InvalidConfig();
        if (cfg.seriesSpacing == 0 || cfg.seriesSpacing > MAX_SERIES_LENGTH) revert InvalidConfig();
        if (cfg.expiryOffset >= cfg.seriesSpacing || cfg.cutoff >= cfg.seriesLength) revert InvalidConfig();
        if (cfg.tickSize == 0 || cfg.maxTick == 0 || uint256(cfg.maxTick) * cfg.tickSize > M.WAD) {
            revert InvalidConfig();
        }
        if (cfg.minOrderNotional == 0 || cfg.maxOpenInterest == 0 || cfg.maxTotalCollateral == 0) {
            revert InvalidConfig();
        }
        _checkFees(cfg.takerFeeRate, cfg.makerRebateRate);
        _checkBand(cfg.bandHalfWidth);

        collateralToken = IERC20(cfg.collateralToken);
        seriesLength = cfg.seriesLength;
        seriesSpacing = cfg.seriesSpacing;
        expiryOffset = cfg.expiryOffset;
        cutoff = cfg.cutoff;
        tickSize = cfg.tickSize;
        maxTick = cfg.maxTick;
        minOrderNotional = cfg.minOrderNotional;

        treasury = cfg.treasury;
        takerFeeRate = cfg.takerFeeRate;
        makerRebateRate = cfg.makerRebateRate;
        bandHalfWidth = cfg.bandHalfWidth;
        maxOpenInterest = cfg.maxOpenInterest;
        maxTotalCollateral = cfg.maxTotalCollateral;
    }

    // ───────────────────────────── series lifecycle ─────────────────────────────

    function claim(uint64 expiry, address to) external nonReentrant returns (uint256 amount) {
        _checkRecipient(to);
        amount = _settleAccount(expiry);

        // Saturating: the counter must never stand between an account and its payout.
        uint256 total = totalCollateral;
        totalCollateral = total > amount ? total - amount : 0;
        if (amount != 0) collateralToken.safeTransfer(to, amount);
        emit Claimed(expiry, msg.sender, to, amount);
    }

    /// @notice Claims a settled series straight into the caller's collateral in a live one, with no
    ///         token transfer. The tokens never leave the book, so the deposit cap is not re-applied.
    ///         Emits `Claimed` (to this contract) and `Deposited`, so each series' flows still add up.
    function claimInto(uint64 expiry, uint64 toExpiry) external whenNotPaused nonReentrant returns (uint256 amount) {
        _activeSeries(toExpiry);
        amount = _settleAccount(expiry);
        _accounts[toExpiry][msg.sender].collateral += amount;
        emit Claimed(expiry, msg.sender, address(this), amount);
        emit Deposited(toExpiry, msg.sender, amount);
    }

    // ───────────────────────────── collateral ─────────────────────────────

    function deposit(uint64 expiry, uint256 amount) external whenNotPaused nonReentrant {
        if (amount == 0) revert ZeroAmount();
        _activeSeries(expiry);
        uint256 total = totalCollateral + amount;
        if (total > maxTotalCollateral) revert DepositCapExceeded();
        totalCollateral = total;
        _accounts[expiry][msg.sender].collateral += amount;
        collateralToken.safeTransferFrom(msg.sender, address(this), amount);
        emit Deposited(expiry, msg.sender, amount);
    }

    function withdraw(uint64 expiry, uint256 amount, address to) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        _checkRecipient(to);
        SeriesState storage s = _activeSeries(expiry);
        Account storage a = _accounts[expiry][msg.sender];
        if (a.collateral < amount) revert InsufficientCollateral();
        a.collateral -= amount;
        totalCollateral -= amount;

        _requireSolvent(a, _floor(s, expiry), s.indexHi);

        collateralToken.safeTransfer(to, amount);
        emit Withdrawn(expiry, msg.sender, to, amount);
    }

    // ───────────────────────────── trading ─────────────────────────────

    function place(
        uint64 expiry,
        Side side,
        uint16 tick,
        uint128 notional,
        bool postOnly,
        uint64 goodTill
    ) external whenNotPaused nonReentrant returns (uint64 orderId, uint128 filled) {
        if (tick > maxTick) revert InvalidTick();
        if (goodTill != 0 && goodTill < block.timestamp + MIN_ORDER_LIFETIME) revert InvalidGoodTill();
        (SeriesState storage s, TradeContext memory ctx) = _tradeContext(expiry);
        // The upper bound keeps an order priced where it needs no lock from swelling its level.
        if (notional < minOrderNotional || notional > s.maxOpenInterest) revert InvalidNotional();

        Side opposite = _opposite(side);
        bool crossing = _crosses(expiry, opposite, tick);
        if (crossing) {
            if (postOnly) revert WouldCross();
            filled = _match(s, ctx, side, tick, notional, MAX_FILLS);
            // A walk that ran out of fills or visits can leave orders the remainder would cross.
            crossing = filled < notional && _crosses(expiry, opposite, tick);
        }

        Account storage a = _accounts[expiry][msg.sender];
        uint128 rest = notional - filled;
        if (!crossing && rest >= minOrderNotional) orderId = _rest(ctx, a, side, tick, rest, goodTill);
        _requireSolvent(a, ctx.lo, ctx.hi);
    }

    /// @param minFilled Reverts unless at least this much fills, so a book that moved before the
    ///        transaction landed cannot leave the caller with less than they meant to trade.
    function take(
        uint64 expiry,
        Side side,
        uint16 limitTick,
        uint128 notional,
        uint128 minFilled,
        uint256 maxFills
    ) external whenNotPaused nonReentrant returns (uint128 filled) {
        if (limitTick > maxTick) revert InvalidTick();
        // Below the minimum, a taker could cancel a resting order as dust without really trading.
        if (notional < minOrderNotional) revert InvalidNotional();
        if (maxFills == 0 || maxFills > MAX_FILLS) revert InvalidMaxFills();
        (SeriesState storage s, TradeContext memory ctx) = _tradeContext(expiry);
        filled = _match(s, ctx, side, limitTick, notional, maxFills);
        if (filled < minFilled) revert FillBelowMinimum();
        _requireSolvent(_accounts[expiry][msg.sender], ctx.lo, ctx.hi);
    }

    function cancel(uint64[] calldata orderIds) external nonReentrant {
        for (uint256 i; i < orderIds.length; ++i) {
            Order storage o = _orders[orderIds[i]];
            if (o.owner == address(0)) revert UnknownOrder();
            if (o.owner != msg.sender) revert NotOrderOwner();
            _cancel(orderIds[i], o, CancelReason.USER);
        }
    }

    /// @notice Removes resting orders that have expired, releasing their owners' margin. Anyone may
    ///         call it: an expired order only uses up takers' visits and blocks post-only orders that
    ///         would cross it. Ids that are gone or still live are skipped, so a batch built from a
    ///         slightly stale view never reverts.
    function cleanExpired(uint64[] calldata orderIds) external nonReentrant returns (uint256 removed) {
        for (uint256 i; i < orderIds.length; ++i) {
            Order storage o = _orders[orderIds[i]];
            if (o.owner == address(0) || o.goodTill == 0 || block.timestamp <= o.goodTill) continue;
            _cancel(orderIds[i], o, CancelReason.EXPIRED);
            ++removed;
        }
    }

    function collectFees() external nonReentrant returns (uint256 amount) {
        amount = treasuryAccrued;
        if (amount == 0) revert ZeroAmount();
        treasuryAccrued = 0;
        totalCollateral -= amount;
        collateralToken.safeTransfer(treasury, amount);
        emit FeesCollected(treasury, amount);
    }

    // ───────────────────────────── admin ─────────────────────────────
    // Series parameters are snapshotted when a series opens; changes reach only later series,
    // except `raiseSeriesOpenInterest`. The deposit cap is global and applies at once.

    function setFees(uint64 takerFeeRate_, uint64 makerRebateRate_) external onlyOwner {
        _checkFees(takerFeeRate_, makerRebateRate_);
        takerFeeRate = takerFeeRate_;
        makerRebateRate = makerRebateRate_;
        emit FeesSet(takerFeeRate_, makerRebateRate_);
    }

    function setMaxOpenInterest(uint128 maxOpenInterest_) external onlyOwner {
        maxOpenInterest = maxOpenInterest_;
        emit MaxOpenInterestSet(maxOpenInterest_);
    }

    /// @notice Raises a live series' open-interest cap, e.g. after offsetting accounts filled it.
    ///         Raise-only, so orders resting under the old cap stay valid.
    function raiseSeriesOpenInterest(uint64 expiry, uint128 maxOpenInterest_) external onlyOwner {
        SeriesState storage s = _activeSeries(expiry);
        if (maxOpenInterest_ <= s.maxOpenInterest) revert OpenInterestNotRaised();
        s.maxOpenInterest = maxOpenInterest_;
        emit SeriesOpenInterestRaised(expiry, maxOpenInterest_);
    }

    /// @notice Caps `totalCollateral`. Lowering it below the current total only stops deposits.
    function setMaxTotalCollateral(uint128 maxTotalCollateral_) external onlyOwner {
        maxTotalCollateral = maxTotalCollateral_;
        emit MaxTotalCollateralSet(maxTotalCollateral_);
    }

    function setBandHalfWidth(uint64 bandHalfWidth_) external onlyOwner {
        _checkBand(bandHalfWidth_);
        bandHalfWidth = bandHalfWidth_;
        emit BandHalfWidthSet(bandHalfWidth_);
    }

    function setTreasury(address treasury_) external onlyOwner {
        _checkRecipient(treasury_);
        treasury = treasury_;
        emit TreasurySet(treasury_);
    }

    /// @notice Stops opening series, placing, taking and new collateral (deposits, claims into
    ///         another series). Cancels, cleaning expired orders, withdrawals, settlement and claims to
    ///         a wallet are never paused.
    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Disabled: a book without an owner could never be unpaused or have its caps changed.
    ///         Hand it over with `transferOwnership` and `acceptOwnership` instead.
    function renounceOwnership() public pure override {
        revert RenounceDisabled();
    }

    // ───────────────────────────── views ─────────────────────────────

    function getAccount(uint64 expiry, address account) external view returns (Account memory) {
        return _accounts[expiry][account];
    }

    function getOrder(uint64 orderId) external view returns (Order memory) {
        return _orders[orderId];
    }

    function getLevel(
        uint64 expiry,
        Side side,
        uint16 tick
    ) external view returns (uint64 head, uint64 tail, uint128 total, bool active) {
        Level storage l = _levels[expiry][_levelKey(side, tick)];
        return (l.head, l.tail, l.total, TickBitmap.isSet(_bitmap[expiry], uint256(side) << 8, tick));
    }

    /// @notice Best resting price on `side`: the highest bid (PAY_FIXED) or lowest ask (RECEIVE_FIXED).
    function bestTick(uint64 expiry, Side side) external view returns (bool found, uint16 tick, uint128 total) {
        (found, tick) = side == Side.RECEIVE_FIXED
            ? TickBitmap.nextAtOrAbove(_bitmap[expiry], uint256(side) << 8, 0, maxTick)
            : TickBitmap.nextAtOrBelow(_bitmap[expiry], uint256(side) << 8, maxTick, 0);
        if (found) total = _levels[expiry][_levelKey(side, tick)].total;
    }

    /// @notice Collateral the account's position needs now, and what is free to withdraw once its
    ///         resting orders are covered too.
    function requiredCollateral(uint64 expiry, address account) external view returns (uint256 required, uint256 free) {
        uint256 used;
        (required, used) = _margins(expiry, account);
        uint256 collateral = _accounts[expiry][account].collateral;
        free = collateral > used ? collateral - used : 0;
    }

    /// @notice Collateral the account must hold: its position's worst case with any combination of
    ///         its resting orders filled.
    function marginUsed(uint64 expiry, address account) external view returns (uint256 used) {
        (, used) = _margins(expiry, account);
    }

    /// @notice Collateral a resting order of this size would need if placed now by an account with no
    ///         position or other orders. Against a position it can need less: one that reduces the
    ///         position adds little or nothing.
    function previewLock(uint64 expiry, Side side, uint16 tick, uint128 notional) external view returns (uint128) {
        SeriesState storage s = _series[expiry];
        if (s.openedAt == 0) revert SeriesNotOpen();
        (uint256 index, uint256 lo, uint256 tau) = _previewTerms(s, expiry);
        TradeContext memory ctx = TradeContext({
            expiry: expiry,
            index: index,
            lo: lo,
            hi: s.indexHi,
            tau: tau,
            takerFeeRate: s.takerFeeRate,
            makerRebateRate: s.makerRebateRate
        });
        (uint128 lossLo, uint128 lossHi) = _orderLosses(ctx, side, tick, notional);
        return lossLo > lossHi ? lossLo : lossHi;
    }

    // ───────────────────────────── hooks ─────────────────────────────

    /// @dev The index, lowest reachable settlement index and accrual time a trade now uses, after
    ///      the book's own checks on the index. May record what settlement must respect.
    function _tradeTerms(
        SeriesState storage s,
        uint64 expiry
    ) internal virtual returns (uint256 index, uint256 lo, uint256 tau);

    /// @dev The same terms for a read-only preview.
    function _previewTerms(
        SeriesState storage s,
        uint64 expiry
    ) internal view virtual returns (uint256 index, uint256 lo, uint256 tau);

    /// @dev Lowest reachable settlement index for a withdrawal; may record an observation.
    function _floor(SeriesState storage s, uint64 expiry) internal virtual returns (uint256);

    function _floorView(SeriesState storage s, uint64 expiry) internal view virtual returns (uint256);

    /// @dev Legs of a fill of `notional` at `tick`: at settlement index I the receive-fixed side is
    ///      paid `fixedLeg - units * I / UNIT_SCALE` and the pay-fixed side the negation.
    function _legs(
        TradeContext memory ctx,
        uint16 tick,
        uint256 notional
    ) internal view virtual returns (uint256 fixedLeg, uint256 units);

    /// @dev Notional, in collateral-token units, that `units` index units stand for at `index`.
    function _notionalOf(uint256 units, uint256 index) internal pure virtual returns (uint256);

    function _maxBandHalfWidth() internal pure virtual returns (uint256);

    // ───────────────────────────── series internals ─────────────────────────────

    /// @dev Opening checks and the parameters a series snapshots; the book then fixes its band.
    function _openSeries(uint64 expiry) internal returns (SeriesState storage s) {
        s = _series[expiry];
        if (s.openedAt != 0) revert SeriesExists();
        if (expiry < expiryOffset || (expiry - expiryOffset) % seriesSpacing != 0) revert MisalignedExpiry();
        if (block.timestamp + seriesLength < expiry) revert SeriesNotOpenYet();
        if (block.timestamp + cutoff >= expiry) revert TradingClosed();
        s.openedAt = uint64(block.timestamp);
        s.takerFeeRate = takerFeeRate;
        s.makerRebateRate = makerRebateRate;
        s.maxOpenInterest = maxOpenInterest;
    }

    function _settle(SeriesState storage s, uint64 expiry, uint256 raw, bool fallbackUsed) internal {
        s.settlementIndex = M.clamp(raw, s.indexLo, s.indexHi);
        s.finalized = true;
        s.fallbackSettled = fallbackUsed;
        emit Finalized(expiry, raw, s.settlementIndex, fallbackUsed);
    }

    /// @dev Closes the caller's account in a finalized series: its collateral plus payout.
    function _settleAccount(uint64 expiry) internal returns (uint256 amount) {
        SeriesState storage s = _series[expiry];
        if (!s.finalized) revert SeriesNotFinalized();
        Account storage a = _accounts[expiry][msg.sender];
        if (a.claimed) revert AlreadyClaimed();

        int256 value = a.collateral.toInt256() + M.payoff(a.fixedCash, a.indexUnits, s.settlementIndex);
        if (value < 0) revert InsolventAccount();
        amount = uint256(value);

        // The loss sums stay: orders left resting can still be cancelled, which releases them.
        a.collateral = 0;
        a.fixedCash = 0;
        a.indexUnits = 0;
        a.claimed = true;
    }

    // ───────────────────────────── matching internals ─────────────────────────────

    /// @dev Walks the opposite side best-first, price then time, filling at each resting order's
    ///      tick. Stops after `maxFills` fills or `MAX_VISITS` orders visited, cancelled ones included.
    function _match(
        SeriesState storage s,
        TradeContext memory ctx,
        Side takerSide,
        uint16 limitTick,
        uint128 want,
        uint256 maxFills
    ) internal returns (uint128 filled) {
        Side makerSide = _opposite(takerSide);
        bool ascending = makerSide == Side.RECEIVE_FIXED;
        uint256 base = uint256(makerSide) << 8;
        mapping(uint256 => uint256) storage bitmap = _bitmap[ctx.expiry];
        uint256 unitsBefore = s.indexUnitsPos;
        uint256 fills;
        uint256 visits;
        uint256 cursor = ascending ? 0 : maxTick;

        while (filled < want && fills < maxFills && visits < MAX_VISITS) {
            (bool found, uint16 tick) = ascending
                ? TickBitmap.nextAtOrAbove(bitmap, base, cursor, limitTick)
                : TickBitmap.nextAtOrBelow(bitmap, base, cursor, limitTick);
            if (!found) break;
            cursor = tick;

            uint64 id = _levels[ctx.expiry][_levelKey(makerSide, tick)].head;
            while (id != 0 && filled < want && fills < maxFills && visits < MAX_VISITS) {
                ++visits;
                Order storage o = _orders[id];
                uint64 next = o.next;
                if (o.owner == msg.sender) {
                    _cancel(id, o, CancelReason.SELF_TRADE);
                } else if (o.goodTill != 0 && block.timestamp > o.goodTill) {
                    _cancel(id, o, CancelReason.EXPIRED);
                } else {
                    uint128 n = o.remaining < want - filled ? o.remaining : want - filled;
                    if (_fill(s, ctx, id, o, n)) {
                        filled += n;
                        ++fills;
                    }
                }
                id = next;
            }
        }

        if (s.indexUnitsPos > unitsBefore && _notionalOf(s.indexUnitsPos, ctx.index) > s.maxOpenInterest)
            revert OpenInterestCap();
    }

    /// @return filled False when the maker could not cover the fill and the order was cancelled.
    function _fill(
        SeriesState storage s,
        TradeContext memory ctx,
        uint64 id,
        Order storage o,
        uint128 n
    ) internal returns (bool filled) {
        Account storage maker = _accounts[ctx.expiry][o.owner];
        Account storage taker = _accounts[ctx.expiry][msg.sender];

        (uint256 fixedLeg, uint256 units) = _legs(ctx, o.tick, n);
        // The maker's deltas; the taker takes the negation.
        int256 dCash = o.side == Side.RECEIVE_FIXED ? fixedLeg.toInt256() : -fixedLeg.toInt256();
        int256 dUnits = o.side == Side.RECEIVE_FIXED ? -units.toInt256() : units.toInt256();

        // The filled share of the order's losses (rounded down, so what stays resting keeps at least
        // its share) comes off the maker's resting sums; the fill itself now sits in the position.
        (uint128 relLo, uint128 relHi) = n == o.remaining
            ? (o.lossLo, o.lossHi)
            : (uint128((uint256(o.lossLo) * n) / o.remaining), uint128((uint256(o.lossHi) * n) / o.remaining));
        uint256 rebate = M.accrual(n, ctx.makerRebateRate, ctx.tau, Math.Rounding.Floor);
        int256 makerCash = maker.fixedCash + dCash;
        int256 makerUnits = maker.indexUnits + dUnits;
        uint256 makerCollateral = maker.collateral + rebate;
        if (
            makerCollateral <
            M.requiredWithOrders(
                makerCash,
                makerUnits,
                ctx.lo,
                ctx.hi,
                maker.restingLossLo - relLo,
                maker.restingLossHi - relHi
            )
        ) {
            _cancel(id, o, CancelReason.UNDERFUNDED);
            return false;
        }

        uint256 fee = M.accrual(n, ctx.takerFeeRate, ctx.tau, Math.Rounding.Ceil);
        if (taker.collateral < fee) revert InsufficientCollateral();
        // Emitted before the writes below (none touch its values) so the legs leave the stack.
        emit Filled(
            id,
            ctx.expiry,
            o.owner,
            msg.sender,
            o.side,
            o.tick,
            n,
            ctx.index,
            fixedLeg,
            units,
            fee,
            rebate,
            relLo,
            relHi
        );
        int256 takerUnits = taker.indexUnits - dUnits;
        s.indexUnitsPos =
            s.indexUnitsPos -
            _positive(maker.indexUnits) -
            _positive(taker.indexUnits) +
            _positive(makerUnits) +
            _positive(takerUnits);

        maker.fixedCash = makerCash;
        maker.indexUnits = makerUnits;
        maker.collateral = makerCollateral;
        maker.restingLossLo -= relLo;
        maker.restingLossHi -= relHi;
        taker.fixedCash -= dCash;
        taker.indexUnits = takerUnits;
        taker.collateral -= fee;
        treasuryAccrued += fee - rebate;

        o.lossLo -= relLo;
        o.lossHi -= relHi;
        o.remaining -= n;
        _levels[ctx.expiry][_levelKey(o.side, o.tick)].total -= n;

        // A remainder under the minimum would only spend later takers' visits.
        if (o.remaining == 0) _removeOrder(id, o);
        else if (o.remaining < minOrderNotional) _cancel(id, o, CancelReason.DUST);
        return true;
    }

    function _rest(
        TradeContext memory ctx,
        Account storage a,
        Side side,
        uint16 tick,
        uint128 notional,
        uint64 goodTill
    ) internal returns (uint64 orderId) {
        (uint128 lossLo, uint128 lossHi) = _orderLosses(ctx, side, tick, notional);
        orderId = nextOrderId++;
        Order storage o = _orders[orderId];
        o.owner = msg.sender;
        o.expiry = ctx.expiry;
        o.tick = tick;
        o.side = side;
        o.goodTill = goodTill;
        o.remaining = notional;
        o.lossLo = lossLo;
        o.lossHi = lossHi;
        a.restingLossLo += lossLo;
        a.restingLossHi += lossHi;

        Level storage l = _levels[ctx.expiry][_levelKey(side, tick)];
        uint64 tail = l.tail;
        if (tail == 0) {
            l.head = orderId;
            TickBitmap.set(_bitmap[ctx.expiry], uint256(side) << 8, tick);
        } else {
            _orders[tail].next = orderId;
            o.prev = tail;
        }
        l.tail = orderId;
        l.total += notional;

        emit OrderPlaced(orderId, ctx.expiry, msg.sender, side, tick, notional, goodTill, lossLo, lossHi);
    }

    function _cancel(uint64 id, Order storage o, CancelReason reason) internal {
        Account storage a = _accounts[o.expiry][o.owner];
        a.restingLossLo -= o.lossLo;
        a.restingLossHi -= o.lossHi;
        emit OrderCancelled(id, o.expiry, o.owner, reason, o.remaining, o.lossLo, o.lossHi);
        _removeOrder(id, o);
    }

    function _removeOrder(uint64 id, Order storage o) internal {
        uint64 expiry = o.expiry;
        Level storage l = _levels[expiry][_levelKey(o.side, o.tick)];
        l.total -= o.remaining;
        uint64 prev = o.prev;
        uint64 next = o.next;
        if (prev == 0) l.head = next;
        else _orders[prev].next = next;
        if (next == 0) l.tail = prev;
        else _orders[next].prev = prev;
        if (l.head == 0) TickBitmap.clear(_bitmap[expiry], uint256(o.side) << 8, o.tick);
        delete _orders[id];
    }

    /// @dev What the order's fill, now at its own tick, would lose at each end of [lo, hi].
    function _orderLosses(
        TradeContext memory ctx,
        Side side,
        uint16 tick,
        uint128 notional
    ) internal view returns (uint128 lossLo, uint128 lossHi) {
        (uint256 fixedLeg, uint256 units) = _legs(ctx, tick, notional);
        int256 cash = side == Side.RECEIVE_FIXED ? fixedLeg.toInt256() : -fixedLeg.toInt256();
        int256 u = side == Side.RECEIVE_FIXED ? -units.toInt256() : units.toInt256();
        lossLo = M.lossAt(cash, u, ctx.lo).toUint128();
        lossHi = M.lossAt(cash, u, ctx.hi).toUint128();
    }

    function _crosses(uint64 expiry, Side restingSide, uint16 tick) internal view returns (bool found) {
        uint256 base = uint256(restingSide) << 8;
        (found, ) = restingSide == Side.RECEIVE_FIXED
            ? TickBitmap.nextAtOrAbove(_bitmap[expiry], base, 0, tick)
            : TickBitmap.nextAtOrBelow(_bitmap[expiry], base, maxTick, tick);
    }

    // ───────────────────────────── shared internals ─────────────────────────────

    function _tradeContext(uint64 expiry) internal returns (SeriesState storage s, TradeContext memory ctx) {
        s = _activeSeries(expiry);
        if (block.timestamp + cutoff >= expiry) revert TradingClosed();
        (uint256 index, uint256 lo, uint256 tau) = _tradeTerms(s, expiry);
        ctx = TradeContext({
            expiry: expiry,
            index: index,
            lo: lo,
            hi: s.indexHi,
            tau: tau,
            takerFeeRate: s.takerFeeRate,
            makerRebateRate: s.makerRebateRate
        });
    }

    function _activeSeries(uint64 expiry) internal view returns (SeriesState storage s) {
        s = _series[expiry];
        if (s.openedAt == 0) revert SeriesNotOpen();
        if (s.finalized) revert SeriesFinalized();
    }

    function _margins(uint64 expiry, address account) internal view returns (uint256 required, uint256 used) {
        SeriesState storage s = _series[expiry];
        Account storage a = _accounts[expiry][account];
        if (s.finalized) {
            // Nothing fills any more: only the position counts.
            required = M.required(a.fixedCash, a.indexUnits, s.settlementIndex, s.settlementIndex);
            return (required, required);
        }
        uint256 lo = _floorView(s, expiry);
        required = M.required(a.fixedCash, a.indexUnits, lo, s.indexHi);
        used = _required(a, lo, s.indexHi);
    }

    function _requireSolvent(Account storage a, uint256 lo, uint256 hi) internal view {
        if (a.collateral < _required(a, lo, hi)) revert InsufficientCollateral();
    }

    /// @dev Collateral the account needs: its position's worst case with any of its orders filled.
    function _required(Account storage a, uint256 lo, uint256 hi) internal view returns (uint256) {
        return M.requiredWithOrders(a.fixedCash, a.indexUnits, lo, hi, a.restingLossLo, a.restingLossHi);
    }

    /// @dev Tokens sent to the book itself would sit outside every account, with no way out.
    function _checkRecipient(address to) internal view {
        if (to == address(0)) revert ZeroAddress();
        if (to == address(this)) revert InvalidRecipient();
    }

    function _checkFees(uint64 takerFeeRate_, uint64 makerRebateRate_) internal pure {
        if (takerFeeRate_ > MAX_TAKER_FEE_RATE || makerRebateRate_ > takerFeeRate_) revert InvalidFees();
    }

    function _checkBand(uint64 bandHalfWidth_) internal pure {
        if (bandHalfWidth_ < MIN_BAND_HALF_WIDTH || bandHalfWidth_ > _maxBandHalfWidth()) {
            revert InvalidBandHalfWidth();
        }
    }

    function _opposite(Side side) internal pure returns (Side) {
        return side == Side.PAY_FIXED ? Side.RECEIVE_FIXED : Side.PAY_FIXED;
    }

    function _levelKey(Side side, uint16 tick) internal pure returns (uint256) {
        return (uint256(side) << 16) | tick;
    }

    function _positive(int256 x) internal pure returns (uint256) {
        return x > 0 ? uint256(x) : 0;
    }
}
