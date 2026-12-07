// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

/*//////////////////////////////////////////////////////////////
    ██╗  ██╗ █████╗ ██╗██████╗  ██████╗ ███████╗
    ██║ ██╔╝██╔══██╗██║██╔══██╗██╔═══██╗██╔════╝
    █████╔╝ ███████║██║██████╔╝██║   ██║███████╗
    ██╔═██╗ ██╔══██║██║██╔══██╗██║   ██║╚════██║
    ██║  ██╗██║  ██║██║██║  ██║╚██████╔╝███████║
    ╚═╝  ╚═╝╚═╝  ╚═╝╚═╝╚═╝  ╚═╝ ╚═════╝ ╚══════╝
    
    permissionless, onchain: daily rate up/down markets
                                  RATE UP/DOWN v1
//////////////////////////////////////////////////////////////*/

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/utils/Pausable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import "@openzeppelin/contracts/utils/math/SafeCast.sol";
import { ICumulativeRateOracle } from "../interfaces/External.sol";
import { IAavePool } from "../oracles/cumulativeIndex/CumulativeIndexBorrowAave.sol";

/// @notice The two immutables every `CumulativeIndexBorrowAave` source exposes.
interface IAaveIndexSource {
    function aavePool() external view returns (address);
    function asset() external view returns (address);
}

/// @notice Aave V3.1+ interest-rate strategy (`DefaultReserveInterestRateStrategyV2`): one contract for all
///         reserves, with each reserve's curve in RAY.
interface IAaveRateStrategy {
    struct InterestRateDataRay {
        uint256 optimalUsageRatio;
        uint256 baseVariableBorrowRate;
        uint256 variableRateSlope1;
        uint256 variableRateSlope2;
    }

    function getInterestRateData(address reserve) external view returns (InterestRateDataRay memory);
}

/// @notice The protocol's Admin contract (contracts/Admin.sol); fees go to its current multisig.
interface IProtocolAdmin {
    function PROTOCOL_MULTISIG() external view returns (address);
}

/**
 * @title RateUpDown
 * @notice Daily parimutuel "will the rate go up or down?" market on a cumulative borrow index
 *         (e.g. Aave V3 USDC or USDT borrow on Ethereum).
 *
 *         Round `T` is a 12:00 UTC timestamp. Betting on it is open during [T - 24h, T). Day 1 is
 *         [T, T + 24h) and Day 2 is [T + 24h, T + 48h); both start after betting closes, so neither is
 *         known to bettors. The round resolves Up when Day 2's median hourly rate is at least TIE_BAND above
 *         Day 1's, Down when at least TIE_BAND below, and otherwise ties (everyone refunded). A round with nothing
 *         at all on one side refunds everyone. Winners split the whole pot pro rata after a fee of `FEE_BPS` of
 *         the losing pool. Fees go to the protocol multisig,
 *         `ADMIN.PROTOCOL_MULTISIG()`, read when they are withdrawn, so they follow the Admin's multisig rotations.
 *
 *         Hourly rates come from index checkpoints recorded in the first CHECKPOINT_WINDOW of each hour. The
 *         market keeps itself up to date: every bet, claim, settlement and fee withdrawal first records this
 *         hour's checkpoint if it is due, and a keeper calls `poke` on a schedule to cover quiet hours and settle
 *         rounds as soon as they can be (claims settle their own round anyway).
 *
 *         A missed checkpoint never voids a round. Hour h's rate is the simple APR between the last recorded
 *         checkpoint at or before h and the first one after h. The cumulative index makes that the exact average
 *         rate over the stretch, so with every checkpoint recorded it is the rate from h to h + 1, and a missed one
 *         makes the hours around it share their stretch's average. Every day keeps its 24 rates. The stretch
 *         covering hour T may start before T, and the one covering T + 47h ends at the round's closing checkpoint
 *         (the first at or after T + 48h), so a round settles once that exists. Inside any checkpoint window,
 *         a claim, settle or poke records it. A round with no checkpoint in [T, T + 48h] has one stretch for all
 *         48 hours: a tie. If no closing checkpoint can be recorded for READING_GRACE (the source reverts or reads
 *         unusable), the round refunds, but only while the source still reads unusable. A median of hourly rates
 *         ignores short spikes and last-hour pushes, and the cumulative index (unlike a spot rate) cannot be moved
 *         inside one transaction. Whoever records checkpoints when nobody else does chooses which hours get merged
 *         and can sway a close round. The keeper records every hour, and anyone can record.
 *
 *         Aave rate-curve changes: when built with `checkCurve`, every checkpoint also reads the reserve's
 *         interest-rate curve (kink, base rate, both slopes) and flags any change since the previous recorded
 *         checkpoint. A round refunds everyone when a checkpoint it depends on is flagged: every recorded
 *         checkpoint from T to T + 48h, plus the closing checkpoint when T + 48h was missed. Knowing ahead of time
 *         that governance or a risk steward will retune the curve is therefore worth nothing. When T was missed,
 *         the first checkpoint after it counts although its flag also covers time before lock. An unreadable curve
 *         counts as a change.
 *
 *         Liquidity is ordinary bets. Anyone may bet both sides of a round (a courtesy, e.g. the team putting the
 *         same amount on Up and Down so a round has two sides); those bets are stakes like any other, count against
 *         maxPerSide and are paid like any other. The contract holds no owner funds: only stakes, payouts not yet
 *         claimed, and fees. Every change to `feesAccrued` emits an event carrying the amount (RoundSettled's `fee`
 *         adds it, FeesWithdrawn's `amount` takes it back to 0), so it can be rebuilt from logs.
 *
 * @dev    One market per deployment: the bet token is a constructor argument (USDC, USDT, or any ERC20 that
 *         transfers plainly). Stakes are held here and paid out by transfer; a deposit that arrives short
 *         (fee-on-transfer, e.g. USDT's dormant fee switch) is rejected.
 *         Nothing the market owner does can change a round after betting closes: pause stops new bets only, a
 *         round's cap is snapshotted when it starts, and the outcome is a pure function of the stored
 *         checkpoints (except a round that never got its closing checkpoint, which after READING_GRACE refunds if
 *         the source still reads unusable). Claims are pull-based and pay msg.sender only, so a blacklisted USDC
 *         address can block nothing but its own claim (no escrow fallback needed). Ownership cannot be renounced
 *         (the owner holds no funds, but pause and settings need one).
 *         Only `withdrawFees` calls ADMIN: bets, claims, settlement and `poke` never depend on it.
 *         Payouts to a round's winners round down, so the contract can end up holding a few
 *         base units more than it owes: less than one per winning stake. That dust stays here (no sweep).
 *         Outside the protocol's audit/bounty scope (contracts/updown — built on the protocol, not part of it).
 */
contract RateUpDown is Ownable2Step, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;

    enum Outcome {
        Pending,
        Up,
        Down,
        Tie,
        Refund
    }

    struct Checkpoint {
        uint40 timestamp; // 0 = not recorded
        uint160 index;
        bool curveChanged; // the reserve's rate curve differed from the previous checkpoint's, or was unreadable
        uint24 prevGap; // hours back to the previous recorded checkpoint (0 only on the genesis checkpoint)
        uint24 nextGap; // hours forward to the next recorded checkpoint (0 until one is recorded)
    } // 40 + 160 + 8 + 24 + 24 = 256 bits: one slot

    struct Round {
        uint128 poolUp;
        uint128 poolDown;
        uint128 maxPerSide; // cap on each side's pool, snapshotted at the round's first bet (0 = none)
        uint128 median1; // WAD APR, set at settlement
        uint128 median2; // WAD APR, set at settlement
        uint128 fee;
        bool started;
        Outcome outcome;
        bool curveChanged; // refunded because a checkpoint the round depends on flagged an Aave rate-curve change
        // Day 1 / Day 2 hours whose stretch spans more than one hour (a checkpoint around them was missed), set at
        // settlement. For a dead-source refund they count only the hours that were known.
        uint8 filled1;
        uint8 filled2;
    }

    struct Stake {
        uint128 up;
        uint128 down;
        bool claimed;
    }

    uint256 public constant HOUR = 1 hours;
    uint256 public constant DAY = 1 days;
    uint256 public constant YEAR = 365 days;
    uint256 public constant WAD = 1e18;
    /// @notice Rounds lock at 12:00 UTC.
    uint256 public constant LOCK_OFFSET = 12 hours;
    /// @notice A checkpoint for hour `h` can be written during [h, h + CHECKPOINT_WINDOW]. Wide enough for two
    ///         keeper runs on a 15-minute schedule starting on the hour; the first caller fixes the timestamp.
    uint256 public constant CHECKPOINT_WINDOW = 20 minutes;
    /// @notice Hourly rates per day; see the contract notes for how a missed checkpoint is filled.
    uint256 public constant READINGS_PER_DAY = 24;
    /// @notice How long after t + 48h a round still without its closing checkpoint may refund, and then only while
    ///         the source reads nothing usable. dueRound still reaches such a round for two more days.
    uint256 public constant READING_GRACE = 5 days;
    /// @notice Smallest index a source may start at, so no hourly rate computation can overflow.
    uint256 public constant MIN_SOURCE_INDEX = 1e6;
    /// @notice How many rounds back `dueRound` looks for one still waiting to settle (a week of nobody touching the
    ///         market); each step is one storage read.
    uint256 public constant SETTLE_LOOKBACK = 7;
    /// @notice Median moves smaller than this (1bp, WAD APR) are a tie.
    uint256 public constant TIE_BAND = 1e14;
    uint256 public constant MAX_FEE_BPS = 1000;
    uint256 private constant BPS = 10_000;
    /// @dev Gas each external read (index source, Aave pool, rate strategy) may use. A real read costs 10-30k; the cap
    ///      stops a dead source that burns the gas it is given from taking 63/64 of the transaction's at every read.
    uint256 private constant READ_GAS = 1_000_000;

    IERC20 public immutable TOKEN;
    ICumulativeRateOracle public immutable SOURCE;
    uint256 public immutable FEE_BPS;
    /// @notice The protocol's Admin; `withdrawFees` pays its PROTOCOL_MULTISIG() at the time of the call.
    IProtocolAdmin public immutable ADMIN;
    /// @notice Whether checkpoints watch the source reserve's Aave rate curve (see the contract notes).
    bool public immutable CHECK_CURVE;
    IAavePool public immutable AAVE_POOL;
    address public immutable AAVE_ASSET;

    uint256 public maxPerSide;
    uint256 public minBet;

    /// @notice Fees not yet withdrawn to ADMIN.PROTOCOL_MULTISIG().
    uint256 public feesAccrued;
    /// @notice Hour of the latest recorded checkpoint (the genesis hour at deployment). Round t has its closing
    ///         checkpoint once lastHour >= t + 48h.
    uint256 public lastHour;
    /// @notice Fingerprint of the rate curve at the last readable checkpoint (CHECK_CURVE only).
    bytes32 public curveHash;

    mapping(uint256 => Checkpoint) public checkpoints; // hour start => checkpoint
    mapping(uint256 => Round) private _rounds; // lock time T => round
    mapping(uint256 => mapping(address => Stake)) private _stakes;

    event Checkpointed(uint256 indexed hour, uint256 timestamp, uint256 index, bool curveChanged);
    event RoundStarted(uint256 indexed round, uint256 maxPerSide);
    event BetPlaced(uint256 indexed round, address indexed user, bool up, uint256 amount);
    event RoundSettled(
        uint256 indexed round,
        Outcome outcome,
        uint256 median1,
        uint256 median2,
        uint256 poolUp,
        uint256 poolDown,
        uint256 fee,
        bool curveChanged,
        uint256 filled1,
        uint256 filled2
    );
    event Claimed(uint256 indexed round, address indexed user, uint256 amount);
    event SettingsUpdated(uint256 maxPerSide, uint256 minBet);
    event FeesWithdrawn(address indexed treasury, uint256 amount);

    error ZeroAddress();
    error FeeTooHigh();
    error InvalidSource();
    error OutsideCheckpointWindow();
    error AlreadyCheckpointed();
    error InvalidIndex();
    error BetTooSmall();
    error SideFull();
    error NotARound();
    error NothingToSettle();
    error TooEarly();
    error AwaitingReading();
    error AlreadyClaimed();
    error InvalidSettings();
    error NoStake();
    error RenounceDisabled();
    error UnsupportedToken();
    error CurveUnreadable();
    error RoundNotOpen();

    constructor(
        IERC20 token,
        ICumulativeRateOracle source,
        bool checkCurve,
        uint256 feeBps,
        IProtocolAdmin admin,
        address initialOwner,
        uint256 maxPerSide_,
        uint256 minBet_
    ) Ownable(initialOwner) {
        if (address(token) == address(0) || address(source) == address(0) || address(admin) == address(0)) {
            revert ZeroAddress();
        }
        // A high-level call, so an address that is not an Admin (no code, no such getter) reverts the deploy.
        if (admin.PROTOCOL_MULTISIG() == address(0)) revert ZeroAddress();
        if (feeBps > MAX_FEE_BPS) revert FeeTooHigh();
        (uint256 index, bool valid) = source.getCumulativeIndex();
        if (!valid || index < MIN_SOURCE_INDEX || index > type(uint160).max) revert InvalidSource();
        IAavePool pool;
        address asset;
        if (checkCurve) {
            // The source must be a CumulativeIndexBorrowAave on an Aave V3.1+ reserve whose curve reads now.
            pool = IAavePool(IAaveIndexSource(address(source)).aavePool());
            asset = IAaveIndexSource(address(source)).asset();
            (bool ok, bytes32 hash) = _readCurve(pool, asset);
            if (!ok) revert CurveUnreadable();
            curveHash = hash;
        }
        TOKEN = token;
        SOURCE = source;
        FEE_BPS = feeBps;
        ADMIN = admin;
        CHECK_CURVE = checkCurve;
        AAVE_POOL = pool;
        AAVE_ASSET = asset;
        // Genesis checkpoint: floors every later index, and gives every later checkpoint a recorded predecessor
        // (a round whose lock-hour checkpoint is missed starts its first stretch there).
        uint256 hour = block.timestamp - (block.timestamp % HOUR);
        checkpoints[hour] = Checkpoint(uint40(block.timestamp), uint160(index), false, 0, 0);
        lastHour = hour;
        emit Checkpointed(hour, block.timestamp, index, false);
        _setSettings(maxPerSide_, minBet_);
    }

    // ─── Checkpoints ────────────────────────────────────────────────────────

    /// @notice Record the index for the current hour. Anyone may call, once per hour, in its first
    ///         CHECKPOINT_WINDOW. With CHECK_CURVE it also notes whether the Aave rate curve changed. `poke` (and
    ///         every bet, claim and settlement) does the same without reverting.
    function checkpoint() external {
        uint256 hour = block.timestamp - (block.timestamp % HOUR);
        if (block.timestamp - hour > CHECKPOINT_WINDOW) revert OutsideCheckpointWindow();
        if (checkpoints[hour].timestamp != 0) revert AlreadyCheckpointed();
        (uint256 index, bool ok) = _readIndex();
        if (!ok) revert InvalidIndex();
        _record(hour, index);
    }

    /// @notice Record this hour's checkpoint and settle a round waiting for settlement, whichever are due.
    ///         Anyone may call (a keeper does, on a schedule). Never reverts.
    /// @return checkpointed Whether this call recorded the hour's checkpoint.
    /// @return settledRound The round this call settled, or 0.
    function poke() external returns (bool checkpointed, uint256 settledRound) {
        checkpointed = _tryCheckpoint();
        settledRound = dueRound();
        if (settledRound != 0) _settle(settledRound);
    }

    // ─── Betting ────────────────────────────────────────────────────────────

    /// @notice Bet `amount` on round `round`, which must be the one open for betting (see `openRound`). Naming it
    ///         means a transaction that mines after betting closes fails (RoundNotOpen) instead of landing in the
    ///         next round at pools its sender never saw.
    function bet(uint256 round, bool up, uint256 amount) external nonReentrant whenNotPaused {
        if (amount == 0 || amount < minBet) revert BetTooSmall();
        uint256 t = openRound();
        if (round != t) revert RoundNotOpen();
        _tryCheckpoint();
        Round storage r = _rounds[t];
        if (!r.started) _startRound(t, r);

        uint256 side = up ? r.poolUp : r.poolDown;
        if (r.maxPerSide != 0 && side + amount > r.maxPerSide) revert SideFull();

        uint128 amt = amount.toUint128();
        Stake storage s = _stakes[t][msg.sender];
        if (up) {
            r.poolUp += amt;
            s.up += amt;
        } else {
            r.poolDown += amt;
            s.down += amt;
        }
        _take(msg.sender, amount);
        emit BetPlaced(t, msg.sender, up, amount);
    }

    // ─── Settlement & claims ────────────────────────────────────────────────

    /// @notice Resolve round `t`. Anyone may call once Day 2's last checkpoint window has closed (TooEarly before)
    ///         and the round has its closing checkpoint, which a call inside any hour's checkpoint window records
    ///         itself (AwaitingReading otherwise). After READING_GRACE, a round whose source still reads unusable
    ///         refunds instead. Idempotent.
    function settle(uint256 t) external {
        _tryCheckpoint();
        _settle(t);
    }

    /// @notice Claim winnings or refunds for round `t`, settling it first if needed.
    function claim(uint256 t) external nonReentrant returns (uint256 amount) {
        _tryCheckpoint();
        Stake storage s = _stakes[t][msg.sender];
        if (s.up == 0 && s.down == 0) revert NoStake();
        if (s.claimed) revert AlreadyClaimed();
        return _claim(t, s);
    }

    /// @notice Claim several rounds; rounds the caller has no stake in or already claimed are skipped.
    function claimMany(uint256[] calldata rounds) external nonReentrant returns (uint256 total) {
        _tryCheckpoint();
        for (uint256 i = 0; i < rounds.length; i++) {
            Stake storage s = _stakes[rounds[i]][msg.sender];
            if (s.claimed || (s.up == 0 && s.down == 0)) continue;
            total += _claim(rounds[i], s);
        }
    }

    // ─── Owner ──────────────────────────────────────────────────────────────

    /// @notice The cap applies to rounds that have not started yet (snapshotted at a round's first bet); minBet
    ///         applies immediately. maxPerSide 0 = no cap.
    function setSettings(uint256 maxPerSide_, uint256 minBet_) external onlyOwner {
        _setSettings(maxPerSide_, minBet_);
    }

    /// @notice Disabled: the owner holds no funds, but without one nobody could pause or change settings again.
    function renounceOwnership() public pure override {
        revert RenounceDisabled();
    }

    /// @notice Stops new bets only. Settlement and claims always stay open.
    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Send accrued fees to the protocol multisig, ADMIN.PROTOCOL_MULTISIG() as of this call. Anyone may call.
    function withdrawFees() external nonReentrant {
        _tryCheckpoint();
        uint256 amount = feesAccrued;
        if (amount == 0) return;
        address treasury = ADMIN.PROTOCOL_MULTISIG();
        if (treasury == address(0)) revert ZeroAddress();
        feesAccrued = 0;
        TOKEN.safeTransfer(treasury, amount);
        emit FeesWithdrawn(treasury, amount);
    }

    // ─── Views ──────────────────────────────────────────────────────────────

    /// @notice The round currently open for betting: the next 12:00 UTC strictly after now.
    function openRound() public view returns (uint256 t) {
        t = block.timestamp - (block.timestamp % DAY) + LOCK_OFFSET;
        if (t <= block.timestamp) t += DAY;
    }

    function getRound(uint256 t) external view returns (Round memory) {
        return _rounds[t];
    }

    function stakeOf(uint256 t, address user) external view returns (Stake memory) {
        return _stakes[t][user];
    }

    /// @notice What `user` would receive from round `t` if it resolved Up, Down, or as a tie/refund, at the
    ///         current pools. Once settled, `claimable` is the actual payout (0 after claiming).
    function previewPayout(
        uint256 t,
        address user
    ) external view returns (uint256 ifUp, uint256 ifDown, uint256 ifRefund, uint256 claimable) {
        Round memory r = _rounds[t];
        Stake memory s = _stakes[t][user];
        ifRefund = uint256(s.up) + s.down;
        if (s.up != 0) ifUp = _winnerPayout(s.up, r.poolUp, r.poolDown);
        if (s.down != 0) ifDown = _winnerPayout(s.down, r.poolDown, r.poolUp);
        if (r.outcome != Outcome.Pending && !s.claimed) claimable = _payoutOf(_rounds[t], _stakes[t][user]);
    }

    /// @notice Round t's 48 hourly rates (WAD APR; Day 1 then Day 2) as settlement uses them. Hour h takes the
    ///         simple APR between the last recorded checkpoint at or before h and the first one after h; the cumulative
    ///         index makes that the exact average rate over the stretch. `known` is how many leading hours have their
    ///         stretch closed so far; the rest read 0 and fill in as checkpoints arrive. known is 48 once the round has
    ///         a checkpoint at or after t + 48h, unless it has none in [t, t + 48h] at all, which settlement treats as
    ///         a tie. filled1/filled2: known hours of each day whose stretch spans more than one hour. curveChanged: a
    ///         checkpoint the round depends on, among those recorded so far, flagged an Aave rate-curve change. All
    ///         zero for a t before the market existed.
    function hourlyRates(
        uint256 t
    )
        public
        view
        returns (uint256[48] memory rates, uint256 known, uint256 filled1, uint256 filled2, bool curveChanged)
    {
        if (t % DAY != LOCK_OFFSET) revert NotARound();
        uint256 aHour = t;
        Checkpoint memory a = checkpoints[t];
        uint256 recorded = a.timestamp != 0 ? 1 : 0; // bit i: checkpoint t + i hours is recorded
        curveChanged = a.curveChanged;
        for (uint256 i = 1; i <= 2 * READINGS_PER_DAY; i++) {
            uint256 h = t + i * HOUR;
            Checkpoint memory b = checkpoints[h];
            if (b.timestamp == 0) continue;
            recorded |= 1 << i;
            if (a.timestamp == 0) {
                // Checkpoint t was missed: the first stretch starts at the last checkpoint before t. That checkpoint's
                // flag covers only time before lock, so it does not count.
                if (b.prevGap == 0) return (rates, 0, 0, 0, false); // b is genesis: t predates the market
                aHour = h - uint256(b.prevGap) * HOUR;
                a = checkpoints[aHour];
            }
            if (b.curveChanged) curveChanged = true;
            uint256 rate = _rate(a, b);
            for (; known < i; known++) rates[known] = rate;
            (a, aHour) = (b, h);
        }
        if (known < 2 * READINGS_PER_DAY && a.timestamp != 0 && a.nextGap != 0) {
            // Checkpoint t + 48h was missed: Day 2's last stretch closes at the first checkpoint after it, whose flag
            // covers that stretch.
            Checkpoint memory c = checkpoints[aHour + uint256(a.nextGap) * HOUR];
            if (c.curveChanged) curveChanged = true;
            uint256 rate = _rate(a, c);
            for (; known < 2 * READINGS_PER_DAY; known++) rates[known] = rate;
        }
        // Hour j's stretch is longer than the hour exactly when checkpoint j or j + 1 is missing.
        for (uint256 j = 0; j < known; j++) {
            if (((recorded >> j) & 3) != 3) {
                if (j < READINGS_PER_DAY) filled1++;
                else filled2++;
            }
        }
    }

    /// @notice Whether this hour's checkpoint is open, unrecorded, and the source reads cleanly right now.
    function checkpointDue() public view returns (bool) {
        uint256 hour = block.timestamp - (block.timestamp % HOUR);
        if (block.timestamp - hour > CHECKPOINT_WINDOW || checkpoints[hour].timestamp != 0) return false;
        (, bool ok) = _readIndex();
        return ok;
    }

    /// @notice The latest round that started, is still pending and can settle now: past its settlement time with
    ///         its closing checkpoint, or past READING_GRACE with the source unusable. Looks back up to
    ///         SETTLE_LOOKBACK rounds; 0 when there is none. Older ones need an explicit `settle` or `claim`.
    function dueRound() public view returns (uint256) {
        uint256 settleDelay = 2 * DAY + CHECKPOINT_WINDOW;
        if (block.timestamp <= settleDelay + LOCK_OFFSET) return 0;
        uint256 latest = block.timestamp - settleDelay - 1; // settle needs now > T + settleDelay
        uint256 t = latest - ((latest - LOCK_OFFSET) % DAY);
        for (uint256 i = 0; i < SETTLE_LOOKBACK; i++) {
            Round storage r = _rounds[t];
            if (r.started && r.outcome == Outcome.Pending) {
                (bool closed, bool sourceDead) = _closure(t);
                if (closed || sourceDead) return t;
            }
            if (t < DAY) break;
            t -= DAY;
        }
        return 0;
    }

    // ─── Internals ──────────────────────────────────────────────────────────

    /// @dev Records the hour's checkpoint if it is due and the source reads cleanly. Never reverts: both reads
    ///      are low-level, gas-capped and checked, so a failing or malformed source can never block a bet or claim.
    function _tryCheckpoint() private returns (bool) {
        uint256 hour = block.timestamp - (block.timestamp % HOUR);
        if (block.timestamp - hour > CHECKPOINT_WINDOW || checkpoints[hour].timestamp != 0) return false;
        (uint256 index, bool ok) = _readIndex();
        if (!ok) return false;
        _record(hour, index);
        return true;
    }

    /// @dev The source's index, and whether it is usable as the next checkpoint (valid, not below the last one,
    ///      fits a checkpoint). A reverting or malformed reply, or one that needs more than READ_GAS, reads as
    ///      unusable.
    function _readIndex() private view returns (uint256 index, bool ok) {
        (bool success, bytes memory data) = address(SOURCE).staticcall{ gas: READ_GAS }(
            abi.encodeCall(ICumulativeRateOracle.getCumulativeIndex, ())
        );
        if (!success || data.length < 64) return (0, false);
        (uint256 i, uint256 valid) = abi.decode(data, (uint256, uint256));
        return (i, valid == 1 && i >= checkpoints[lastHour].index && i <= type(uint160).max);
    }

    function _record(uint256 hour, uint256 index) private {
        uint256 prev = lastHour;
        uint24 gap = uint24((hour - prev) / HOUR); // >= 1: only the current hour's empty slot is ever recorded
        checkpoints[prev].nextGap = gap; // slot already warm (read by _readIndex)
        lastHour = hour;
        bool changed;
        if (CHECK_CURVE) {
            (bool ok, bytes32 hash) = _readCurve(AAVE_POOL, AAVE_ASSET);
            if (!ok) {
                changed = true; // fail closed: an unreadable curve may have changed
            } else if (hash != curveHash) {
                changed = true;
                curveHash = hash;
            }
        }
        checkpoints[hour] = Checkpoint(uint40(block.timestamp), uint160(index), changed, gap, 0);
        emit Checkpointed(hour, block.timestamp, index, changed);
    }

    /// @dev Whether round t has its closing checkpoint (lastHour only grows), and if not, whether it may refund
    ///      instead: READING_GRACE has passed and the source still gives nothing usable. While the source reads
    ///      cleanly, a late round waits for the next window, so nobody can choose a refund by settling outside one.
    function _closure(uint256 t) private view returns (bool closed, bool sourceDead) {
        closed = lastHour >= t + 2 * DAY;
        if (!closed && block.timestamp > t + 2 * DAY + READING_GRACE) {
            (, bool ok) = _readIndex();
            sourceDead = !ok;
        }
    }

    function _settle(uint256 t) private {
        Round storage r = _rounds[t];
        if (r.outcome != Outcome.Pending) return;
        if (!r.started) revert NothingToSettle();
        // Strictly after the last checkpoint window, so no reading can land in the same block after settling.
        if (block.timestamp <= t + 2 * DAY + CHECKPOINT_WINDOW) revert TooEarly();
        (bool closed, bool sourceDead) = _closure(t);
        if (!closed && !sourceDead) revert AwaitingReading();

        (uint256[48] memory rates, uint256 known, uint256 f1, uint256 f2, bool curveChanged) = hourlyRates(t);
        uint256 m1;
        uint256 m2;
        if (known == 2 * READINGS_PER_DAY) {
            (m1, m2) = (_median(rates, 0), _median(rates, READINGS_PER_DAY));
        } else if (closed) {
            // No checkpoint in [t, t + 48h]: one stretch covers all 48 hours, so the days cannot differ (a tie).
            (f1, f2) = (READINGS_PER_DAY, READINGS_PER_DAY);
        }
        uint256 poolUp = r.poolUp;
        uint256 poolDown = r.poolDown;
        Outcome outcome;
        if (!closed || curveChanged || poolUp == 0 || poolDown == 0) outcome = Outcome.Refund;
        else if (m2 >= m1 + TIE_BAND) outcome = Outcome.Up;
        else if (m1 >= m2 + TIE_BAND) outcome = Outcome.Down;
        else outcome = Outcome.Tie;

        uint256 fee;
        if (outcome == Outcome.Up || outcome == Outcome.Down) {
            fee = ((outcome == Outcome.Up ? poolDown : poolUp) * FEE_BPS) / BPS;
            feesAccrued += fee;
        }

        r.outcome = outcome;
        // Saturate rather than revert: a garbage reading must never block a refund.
        r.median1 = uint128(Math.min(m1, type(uint128).max));
        r.median2 = uint128(Math.min(m2, type(uint128).max));
        r.fee = fee.toUint128();
        r.curveChanged = curveChanged;
        r.filled1 = uint8(f1);
        r.filled2 = uint8(f2);
        emit RoundSettled(t, outcome, m1, m2, poolUp, poolDown, fee, curveChanged, f1, f2);
    }

    /// @dev Settles round `t` if needed and pays the caller's payout for it (`s` = the caller's unclaimed stake).
    function _claim(uint256 t, Stake storage s) private returns (uint256 amount) {
        _settle(t);
        s.claimed = true;
        amount = _payoutOf(_rounds[t], s);
        if (amount != 0) TOKEN.safeTransfer(msg.sender, amount);
        emit Claimed(t, msg.sender, amount);
    }

    function _startRound(uint256 t, Round storage r) private {
        r.started = true;
        r.maxPerSide = maxPerSide.toUint128();
        emit RoundStarted(t, r.maxPerSide);
    }

    function _payoutOf(Round storage r, Stake storage s) private view returns (uint256) {
        Outcome o = r.outcome;
        if (o == Outcome.Up) return s.up == 0 ? 0 : _settledPayout(s.up, r.poolUp, r.poolDown, r.fee);
        if (o == Outcome.Down) return s.down == 0 ? 0 : _settledPayout(s.down, r.poolDown, r.poolUp, r.fee);
        return uint256(s.up) + s.down; // Tie or Refund
    }

    function _rate(Checkpoint memory a, Checkpoint memory b) private pure returns (uint256) {
        return Math.mulDiv(uint256(b.index - a.index) * YEAR, WAD, uint256(a.index) * (b.timestamp - a.timestamp));
    }

    /// @dev Median of rates[from .. from + 24): the mean of the 12th and 13th smallest.
    function _median(uint256[48] memory rates, uint256 from) private pure returns (uint256) {
        uint256[] memory s = new uint256[](READINGS_PER_DAY);
        for (uint256 k = 0; k < READINGS_PER_DAY; k++) _insertSorted(s, k, rates[from + k]);
        return (s[11] + s[12]) / 2;
    }

    function _settledPayout(uint256 stake, uint256 win, uint256 lose, uint256 fee) private pure returns (uint256) {
        return Math.mulDiv(stake, win + lose - fee, win);
    }

    function _winnerPayout(uint256 stake, uint256 win, uint256 lose) private view returns (uint256) {
        return _settledPayout(stake, win, lose, (lose * FEE_BPS) / BPS);
    }

    function _take(address from, uint256 amount) private {
        uint256 balanceBefore = TOKEN.balanceOf(address(this));
        TOKEN.safeTransferFrom(from, address(this), amount);
        // The books assume every stake arrives in full; refuse a token that skims transfers.
        if (TOKEN.balanceOf(address(this)) - balanceBefore != amount) revert UnsupportedToken();
    }

    /// @dev Inserts `value` into the ascending `sorted[0 .. count)`, shifting larger entries up one place. The
    ///      caller guarantees count < sorted.length. Assembly skips the per-shift bounds checks (the sort is most of
    ///      a settlement's gas when rates fall all day).
    function _insertSorted(uint256[] memory sorted, uint256 count, uint256 value) private pure {
        assembly ("memory-safe") {
            let data := add(sorted, 0x20)
            let j := count
            for {} gt(j, 0) {
                j := sub(j, 1)
            } {
                let prev := mload(add(data, shl(5, sub(j, 1))))
                if iszero(gt(prev, value)) {
                    break
                }
                mstore(add(data, shl(5, j)), prev)
            }
            mstore(add(data, shl(5, j)), value)
        }
    }

    /// @dev Fingerprint of the reserve's rate curve, or ok = false when any read fails or returns something
    ///      malformed (low-level and checked, so this never reverts). The strategy address is left out on
    ///      purpose: Aave can move a reserve to a new strategy contract with the same curve.
    function _readCurve(IAavePool pool, address asset) private view returns (bool ok, bytes32 hash) {
        address strategy = _rateStrategy(pool, asset);
        if (strategy == address(0) || strategy.code.length == 0) return (false, bytes32(0));
        (bool success, bytes memory data) = strategy.staticcall{ gas: READ_GAS }(
            abi.encodeCall(IAaveRateStrategy.getInterestRateData, (asset))
        );
        if (!success || data.length < 128) return (false, bytes32(0)); // InterestRateDataRay: 4 words
        return (true, keccak256(data));
    }

    /// @dev The reserve's interest-rate strategy: Aave V3.4+ exposes one for all reserves as
    ///      `RESERVE_INTEREST_RATE_STRATEGY()`; earlier versions keep it in `getReserveData` (word 11 of
    ///      ReserveDataLegacy). 0 when neither reads cleanly.
    function _rateStrategy(IAavePool pool, address asset) private view returns (address) {
        (bool success, bytes memory data) = address(pool).staticcall{ gas: READ_GAS }(
            abi.encodeWithSignature("RESERVE_INTEREST_RATE_STRATEGY()")
        );
        if (success && data.length == 32) {
            uint256 word = abi.decode(data, (uint256));
            if (word != 0 && word >> 160 == 0) return address(uint160(word));
        }
        (success, data) = address(pool).staticcall{ gas: READ_GAS }(abi.encodeCall(IAavePool.getReserveData, (asset)));
        if (!success || data.length < 15 * 32) return address(0); // ReserveDataLegacy: 15 words
        uint256 slot11;
        assembly ("memory-safe") {
            slot11 := mload(add(data, 384)) // 32 (length) + 11 * 32
        }
        return slot11 >> 160 == 0 ? address(uint160(slot11)) : address(0);
    }

    function _setSettings(uint256 maxPerSide_, uint256 minBet_) private {
        // Snapshotted as uint128 when a round starts; reject a value that would make that revert.
        if (maxPerSide_ > type(uint128).max) revert InvalidSettings();
        maxPerSide = maxPerSide_;
        minBet = minBet_;
        emit SettingsUpdated(maxPerSide_, minBet_);
    }
}
