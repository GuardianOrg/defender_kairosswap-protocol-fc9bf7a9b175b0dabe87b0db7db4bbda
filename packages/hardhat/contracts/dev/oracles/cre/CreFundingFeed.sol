// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { AggregatorV3Interface } from "@chainlink/contracts/src/v0.8/shared/interfaces/AggregatorV3Interface.sol";
import { SafeCast } from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import { CreReceiverAuth } from "./CreReceiverAuth.sol";
import { OraclePokeLib } from "../../../lib/OraclePokeLib.sol";

interface IMarketRateIndex {
    function updateMarketRateIndex(bytes32 marketId) external returns (uint256);
}

/**
 * @title CreFundingFeed
 * @notice Chainlink CRE receiver for a perp's settled hourly funding (Hyperliquid BTC). It keeps the
 *         running total of the hourly rates, hour by hour, and serves it two ways:
 *         - `AggregatorV3Interface`: the latest hour's rate, annualized, for a SwapCore `SpotRate`
 *           reference market behind `ChainlinkAdapter`;
 *         - `cumulativeFundingAt` / `latestFundingHour`: the running total, for FundingRateOrderBook
 *           (its `IFundingIndexSource`).
 *
 *         Report payload: `abi.encode(uint256 firstHour, int256[] hourlyRatesWad, uint256[] settledAts)`,
 *         consecutive hours from `firstHour`, where an hour is unix seconds / 1 hours of its settlement
 *         and a rate is that hour's funding as a fraction in WAD (0.00125% is 1.25e13). A `settledAt` of 0
 *         marks an hour the source never settled (e.g. a chain halt): its rate must be 0, it must be at
 *         least `MIN_UNSETTLED_AGE_HOURS` old, and the workflow reports one only once a later hour has
 *         settled. It cannot be a report's last hour, except in a full report of nothing but unsettled
 *         hours that continues the history, which is how a gap of `MAX_HOURS_PER_REPORT` hours or more
 *         is caught up.
 *
 * @dev History is append-only. A report must start at the hour after the latest one, so no hour is
 *      skipped or rewritten, and the next run catches up after a missed one.
 *
 *      Checkpoint on report: RateIndexLib applies the rate read at update time to the whole interval
 *      since the previous update, and updates are permissionless, so without a checkpoint any caller
 *      could choose whether an inter-report slice accrues at the old or the new rate. Once
 *      `checkpointTarget` is set, each report writes its hours, updates that market's index while
 *      `latestHour` still names the previous hour (closing the interval at the stored rate), and only
 *      then publishes the new hours. A catch-up report's earlier hours change only the running total:
 *      SwapCore accrued that time at the rate it was shown, and next reads the report's last hour.
 *
 *      `forwarder.report()` is permissionless and the submitter picks the gas, so the checkpoint runs
 *      with a guaranteed budget: below `MIN_CHECKPOINT_GAS` the report reverts (the forwarder records a
 *      failed, retryable transmission) instead of publishing with a starved checkpoint. A checkpoint that
 *      fails despite the full budget is genuine (e.g. a wrapper cutoff) and is skipped with
 *      `CheckpointFailed`, so a broken market never blocks the feed.
 *
 *      Outages: past the adapter's `maxAge` every update reverts E606, but updates made before then
 *      locked part of the gap at the stored rate. So during its own checkpoint the feed reports its
 *      latest hour as current (`updatedAt = block.timestamp`), and the recovering report closes the rest
 *      of the gap at that rate too. Outside the checkpoint, freshness is the settlement time.
 *
 *      Workflow changeover: activating a new workflow ID keeps the previous one accepted until the owner
 *      retires it, so a new workflow version can run alongside the old one with no hour unreported, and
 *      the old one stays a fallback until the new one is trusted. Retiring is immediate (it only narrows
 *      who may report); adding an ID always waits out the timelock.
 */
contract CreFundingFeed is CreReceiverAuth, AggregatorV3Interface {
    using SafeCast for int256;
    using SafeCast for uint256;

    /// @notice Ceiling for `maxAbsHourlyRateWad`: 10% an hour (Hyperliquid caps funding at 4%).
    uint256 public constant MAX_HOURLY_RATE_BOUND = 1e17;
    uint256 public constant MAX_HOURS_PER_REPORT = 24;
    /// @notice An unsettled hour must be at least this many hours old: never a future or current hour,
    ///         and never one that may only be late. The workflow's `skipAfterHours` must not be lower.
    uint256 public constant MIN_UNSETTLED_AGE_HOURS = 6;
    uint256 public constant HOURS_PER_YEAR = 8760;
    /// @notice Budget for the checkpoint call, derived like `Utils.ADJUDICATION_CALL_GAS`: up to three
    ///         capped oracle pokes plus the index update, so a failure within it is genuine.
    uint256 public constant CHECKPOINT_CALL_GAS = 3 * OraclePokeLib.POKE_GAS_LIMIT + 1_000_000;
    /// @notice CHECKPOINT_CALL_GAS grossed up for EIP-150's 63/64 forwarding, plus headroom for
    ///         publishing the report after the call.
    uint256 public constant MIN_CHECKPOINT_GAS = (CHECKPOINT_CALL_GAS * 64) / 63 + 100_000;

    struct Hour {
        int192 cumulative; // WAD fraction: every hourly rate through this hour
        uint64 settledAt; // 0 for an hour the source never settled
    }

    uint256 public immutable maxAbsHourlyRateWad;

    uint64 public firstHour;
    uint64 public latestHour; // 0 before the first report
    bytes32 public previousWorkflowId;
    address public checkpointTarget;
    bytes32 public checkpointMarketId;
    string private _description;

    mapping(uint256 hour => Hour) private _hours;
    bool private transient _checkpointing;

    event HourReported(uint256 indexed hour, int256 hourlyRateWad, int256 cumulativeWad, uint256 settledAt);
    event CheckpointTargetSet(address indexed target, bytes32 indexed marketId);
    event CheckpointFailed(bytes32 indexed marketId, uint256 indexed hour);
    event PreviousWorkflowIdRetired(bytes32 indexed workflowId);

    error InvalidMaxAbsRate();
    error EmptyReport();
    error TooManyHours(uint256 count);
    error LengthMismatch();
    error NonConsecutiveHour(uint256 expected, uint256 received);
    error UnsettledLastHour(uint256 hour);
    error UnsettledHourNotZero(uint256 hour);
    error UnsettledHourTooRecent(uint256 hour);
    error HourMismatch(uint256 hour, uint256 settledAt);
    error SettlementInFuture(uint256 settledAt);
    error RateOutOfBounds(uint256 hour, int256 hourlyRateWad);
    error NoDataForRound(uint80 roundId);
    error CheckpointTargetAlreadySet();
    error InsufficientCheckpointGas(uint256 available);
    error NoPreviousWorkflowId();

    /// @param _forwarder Chainlink forwarder allowed to deliver reports (`MockKeystoneForwarder` for
    ///        `--broadcast` simulation, `KeystoneForwarder` when deployed).
    /// @param _expectedWorkflowId Workflow ID reports must carry; zero accepts any workflow until pinned.
    /// @param _maxAbsHourlyRateWad Largest accepted |hourly rate| in WAD, e.g. 0.04e18 for 4%/hour.
    /// @param _changeDelay Timelock on forwarder / workflow-ID changes; use days, not seconds, in production.
    /// @param _owner Admin (multisig) for the timelocked setters.
    constructor(
        address _forwarder,
        bytes32 _expectedWorkflowId,
        uint256 _maxAbsHourlyRateWad,
        uint256 _changeDelay,
        string memory description_,
        address _owner
    ) CreReceiverAuth(_forwarder, _expectedWorkflowId, _changeDelay, _owner) {
        if (_maxAbsHourlyRateWad == 0 || _maxAbsHourlyRateWad > MAX_HOURLY_RATE_BOUND) revert InvalidMaxAbsRate();
        maxAbsHourlyRateWad = _maxAbsHourlyRateWad;
        _description = description_;
    }

    // ============ Report intake ============

    function onReport(bytes calldata metadata, bytes calldata report) external {
        _authenticate(metadata);
        (uint256 first, int256[] memory rates, uint256[] memory settledAts) = abi.decode(
            report,
            (uint256, int256[], uint256[])
        );

        uint256 n = rates.length;
        if (n == 0) revert EmptyReport();
        if (n > MAX_HOURS_PER_REPORT) revert TooManyHours(n);
        if (settledAts.length != n) revert LengthMismatch();
        uint256 latest = latestHour;
        if (latest != 0 && first != latest + 1) revert NonConsecutiveHour(latest + 1, first);
        uint256 last = first + n - 1;

        int256 bound = int256(maxAbsHourlyRateWad);
        int256 cumulative = latest == 0 ? int256(0) : int256(_hours[latest].cumulative);
        uint256 nowHour = block.timestamp / 1 hours;
        bool anySettled;
        for (uint256 i; i < n; ++i) {
            uint256 hour = first + i;
            int256 rate = rates[i];
            uint256 settledAt = settledAts[i];
            if (settledAt == 0) {
                if (rate != 0) revert UnsettledHourNotZero(hour);
                if (hour + MIN_UNSETTLED_AGE_HOURS > nowHour) revert UnsettledHourTooRecent(hour);
            } else {
                if (settledAt > block.timestamp) revert SettlementInFuture(settledAt);
                if (hour != settledAt / 1 hours) revert HourMismatch(hour, settledAt);
                anySettled = true;
            }
            if (rate > bound || rate < -bound) revert RateOutOfBounds(hour, rate);
            cumulative += rate;
            // Safe narrowing: settledAt <= block.timestamp, and |cumulative| grows by at most 0.1e18 an hour.
            _hours[hour] = Hour({ cumulative: cumulative.toInt192(), settledAt: uint64(settledAt) });
            emit HourReported(hour, rate, cumulative, settledAt);
        }
        // A settled last hour pins the unsettled hours before it. The one exception is a full report of
        // nothing but unsettled hours continuing the history, so a gap of MAX_HOURS_PER_REPORT hours or
        // more still advances; the age check above keeps it in the past.
        if (settledAts[n - 1] == 0 && (anySettled || n < MAX_HOURS_PER_REPORT || latest == 0)) {
            revert UnsettledLastHour(last);
        }

        _checkpoint(last);
        if (latest == 0) firstHour = first.toUint64();
        latestHour = last.toUint64();
    }

    // ============ Running total (FundingRateOrderBook) ============

    /// @return cumulative Sum of every reported hourly rate through `hour`, as a WAD fraction.
    /// @return available False before the first report and outside [firstHour, latestHour].
    function cumulativeFundingAt(uint256 hour) external view returns (int256 cumulative, bool available) {
        uint256 latest = latestHour;
        if (latest == 0 || hour < firstHour || hour > latest) return (0, false);
        return (_hours[hour].cumulative, true);
    }

    function latestFundingHour() external view returns (uint256) {
        return latestHour;
    }

    // ============ AggregatorV3Interface (SwapCore SpotRate) ============

    function decimals() external pure returns (uint8) {
        return 18;
    }

    function description() external view returns (string memory) {
        return _description;
    }

    function version() external pure returns (uint256) {
        return 1;
    }

    /// @notice The hour's rate, annualized. An unsettled hour reads 0 with timestamps of 0.
    function getRoundData(
        uint80 roundId
    ) external view returns (uint80, int256 answer, uint256 startedAt, uint256 updatedAt, uint80) {
        uint256 latest = latestHour;
        if (latest == 0 || roundId < firstHour || roundId > latest) revert NoDataForRound(roundId);
        uint256 settledAt = _hours[roundId].settledAt;
        return (roundId, _annualRate(roundId), settledAt, settledAt, roundId);
    }

    /// @notice The latest hour's rate, annualized; zeros before the first report (`ChainlinkAdapter`
    ///         treats `updatedAt == 0` as invalid).
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        uint256 latest = latestHour;
        if (latest == 0) return (0, 0, 0, 0, 0);
        uint256 settledAt = _hours[latest].settledAt;
        roundId = uint80(latest);
        updatedAt = _checkpointing ? block.timestamp : settledAt;
        return (roundId, _annualRate(latest), settledAt, updatedAt, roundId);
    }

    // ============ Workflow changeover ============

    /// @notice Activates the queued workflow ID and keeps the one it replaces accepted until retired.
    function activateWorkflowIdChange() public override {
        bytes32 replaced = expectedWorkflowId;
        super.activateWorkflowIdChange();
        previousWorkflowId = replaced;
    }

    /// @notice Stops accepting the previous workflow ID. Immediate: it only narrows who may report.
    function retirePreviousWorkflowId() external onlyOwner {
        bytes32 previous = previousWorkflowId;
        if (previous == bytes32(0)) revert NoPreviousWorkflowId();
        delete previousWorkflowId;
        emit PreviousWorkflowIdRetired(previous);
    }

    /// @dev The previous workflow ID stays accepted while it is set.
    function _alsoAccepts(bytes32 workflowId) internal view override returns (bool) {
        bytes32 previous = previousWorkflowId;
        return previous != bytes32(0) && workflowId == previous;
    }

    // ============ Checkpoint target ============

    /// @notice One-shot wiring of the market whose index is checkpointed on each report. Set after the
    ///         market exists (market creation needs this feed to already serve a valid reading).
    ///         The index is keyed by oracle, so one market checkpoints every market sharing the oracle.
    function setCheckpointTarget(address target, bytes32 marketId) external onlyOwner {
        if (target == address(0)) revert ZeroAddress();
        if (checkpointTarget != address(0)) revert CheckpointTargetAlreadySet();
        checkpointTarget = target;
        checkpointMarketId = marketId;
        emit CheckpointTargetSet(target, marketId);
    }

    // ============ Internals ============

    /// @dev Closes the market's open interval at the stored rate; `latestHour` has not moved yet.
    function _checkpoint(uint256 hour) internal {
        address target = checkpointTarget;
        if (target == address(0)) return;
        if (gasleft() < MIN_CHECKPOINT_GAS) revert InsufficientCheckpointGas(gasleft());
        bytes32 marketId = checkpointMarketId;
        _checkpointing = true;
        (bool ok, ) = target.call{ gas: CHECKPOINT_CALL_GAS }(
            abi.encodeCall(IMarketRateIndex.updateMarketRateIndex, (marketId))
        );
        _checkpointing = false;
        if (!ok) emit CheckpointFailed(marketId, hour);
    }

    function _annualRate(uint256 hour) internal view returns (int256) {
        int256 cumulative = _hours[hour].cumulative;
        int256 hourly = hour == firstHour ? cumulative : cumulative - _hours[hour - 1].cumulative;
        return hourly * int256(HOURS_PER_YEAR);
    }
}
