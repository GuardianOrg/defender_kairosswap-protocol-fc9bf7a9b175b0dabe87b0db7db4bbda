// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

/// @title IRateOrderBookCore
/// @notice What every rate order book shares: peer-to-peer fixed-vs-floating swaps on one index,
///         traded on an on-chain order book. Every swap in a series shares the series expiry; each
///         account's payout is linear in the clamped settlement index, and collateral always covers
///         its worst case, so nothing is ever liquidated. Each book defines its own index, how a fill
///         becomes legs, and how a series opens and settles.
interface IRateOrderBookCore {
    /// @dev PAY_FIXED pays the fixed rate and receives the floating leg (resting orders are bids:
    ///      the highest fixed rate they will pay). RECEIVE_FIXED is the reverse (resting orders are
    ///      asks: the lowest fixed rate they will accept).
    enum Side {
        PAY_FIXED,
        RECEIVE_FIXED
    }

    enum CancelReason {
        USER,
        EXPIRED,
        SELF_TRADE,
        UNDERFUNDED,
        DUST // a partial fill left less than the minimum order
    }

    struct Config {
        address indexSource;
        address collateralToken;
        address owner;
        address treasury;
        uint32 seriesLength; // seconds from a series' opening to its expiry
        uint32 seriesSpacing; // seconds between consecutive expiries
        uint32 expiryOffset; // expiries fall at expiryOffset + k * seriesSpacing (unix seconds)
        uint32 cutoff; // no trading in the last `cutoff` seconds before expiry
        uint64 tickSize; // WAD per year per tick
        uint16 maxTick;
        uint128 minOrderNotional; // collateral-token units
        uint64 takerFeeRate; // WAD per year, charged for the time to expiry
        uint64 makerRebateRate; // WAD per year, paid out of the taker fee
        uint128 maxOpenInterest; // collateral-token units of notional
        uint64 bandHalfWidth; // WAD per year
        uint128 maxTotalCollateral; // deposit cap, collateral-token units, across all series
    }

    /// @dev `fixedCash` and `indexUnits` encode the whole position: its payout at settlement
    ///      index I is `fixedCash + indexUnits * I / (WAD * RAY)`. `restingLossLo`/`restingLossHi`
    ///      add up what the account's resting orders would lose at each end of the reachable
    ///      settlement range if they filled (see `Order`). Collateral covers the position's payoff
    ///      at each end less that end's sum: the worst case of any combination of its orders filling.
    struct Account {
        uint256 collateral;
        int256 fixedCash;
        int256 indexUnits;
        uint128 restingLossLo;
        uint128 restingLossHi;
        bool claimed;
    }

    struct Order {
        address owner;
        uint64 expiry;
        uint16 tick;
        Side side;
        uint64 goodTill; // 0 = good until expiry; otherwise at least MIN_ORDER_LIFETIME after placing
        uint64 prev;
        uint64 next;
        uint128 remaining;
        // What the order's fill would lose at the low and high ends of the reachable settlement
        // range, valued when it was placed (0 where it would gain); a fill releases its share.
        uint128 lossLo;
        uint128 lossHi;
    }

    event Deposited(uint64 indexed expiry, address indexed account, uint256 amount);
    event Withdrawn(uint64 indexed expiry, address indexed account, address to, uint256 amount);
    event OrderPlaced(
        uint64 indexed orderId,
        uint64 indexed expiry,
        address indexed owner,
        Side side,
        uint16 tick,
        uint128 notional,
        uint64 goodTill,
        uint128 lossLo,
        uint128 lossHi
    );
    event OrderCancelled(
        uint64 indexed orderId,
        uint64 indexed expiry,
        address indexed owner,
        CancelReason reason,
        uint128 remaining,
        uint128 releasedLo, // the order's remaining losses, taken off its owner's resting sums
        uint128 releasedHi
    );
    event Filled(
        uint64 indexed orderId,
        uint64 indexed expiry,
        address indexed maker,
        address taker,
        Side makerSide,
        uint16 tick,
        uint128 notional,
        uint256 indexAtFill,
        uint256 fixedLeg,
        uint256 indexUnits,
        uint256 fee,
        uint256 rebate,
        uint128 releasedLo, // the filled part of the order's losses, taken off the maker's resting sums
        uint128 releasedHi
    );
    event Finalized(uint64 indexed expiry, uint256 rawIndex, uint256 settlementIndex, bool fallbackUsed);
    event Claimed(uint64 indexed expiry, address indexed account, address to, uint256 amount);
    event FeesCollected(address indexed treasury, uint256 amount);
    event FeesSet(uint64 takerFeeRate, uint64 makerRebateRate);
    event MaxOpenInterestSet(uint128 maxOpenInterest);
    event SeriesOpenInterestRaised(uint64 indexed expiry, uint128 maxOpenInterest);
    event MaxTotalCollateralSet(uint128 maxTotalCollateral);
    event BandHalfWidthSet(uint64 bandHalfWidth);
    event TreasurySet(address treasury);

    error InvalidConfig();
    error InvalidFees();
    error InvalidBandHalfWidth();
    error ZeroAddress();
    /// @dev A claim or withdrawal to the book itself, which would strand the tokens.
    error InvalidRecipient();
    /// @dev Ownership can be handed over (two steps) but never given up: pause and the caps need an owner.
    error RenounceDisabled();
    error ZeroAmount();
    error MisalignedExpiry();
    error SeriesExists();
    error SeriesNotOpenYet();
    error SeriesNotOpen();
    error SeriesFinalized();
    error SeriesNotFinalized();
    error TradingClosed();
    error NotExpired();
    error InvalidTick();
    error InvalidNotional();
    error InvalidGoodTill();
    error InvalidMaxFills();
    error WouldCross();
    error UnknownOrder();
    error NotOrderOwner();
    error InsufficientCollateral();
    error OpenInterestCap();
    error OpenInterestNotRaised();
    error DepositCapExceeded();
    error NoSettlementObservation();
    error AlreadyClaimed();
    error InsolventAccount();
    error FillBelowMinimum();

    function openSeries(uint64 expiry) external;
    function deposit(uint64 expiry, uint256 amount) external;
    function withdraw(uint64 expiry, uint256 amount, address to) external;
    function place(
        uint64 expiry,
        Side side,
        uint16 tick,
        uint128 notional,
        bool postOnly,
        uint64 goodTill
    ) external returns (uint64 orderId, uint128 filled);
    function take(
        uint64 expiry,
        Side side,
        uint16 limitTick,
        uint128 notional,
        uint128 minFilled,
        uint256 maxFills
    ) external returns (uint128 filled);
    function cancel(uint64[] calldata orderIds) external;
    function cleanExpired(uint64[] calldata orderIds) external returns (uint256 removed);
    function finalize(uint64 expiry) external;
    function claim(uint64 expiry, address to) external returns (uint256 amount);
    function claimInto(uint64 expiry, uint64 toExpiry) external returns (uint256 amount);
    function collectFees() external returns (uint256 amount);
}
