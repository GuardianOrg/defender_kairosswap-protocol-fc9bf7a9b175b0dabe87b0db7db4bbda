// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import "../../../interfaces/External.sol";

/**
 * @title TWAPOracle
 * @notice TWAP oracle using a continuously compounding rate index with circular buffer for history
 */
contract TWAPOracle is Ownable2Step, IRateOracle {
    struct Checkpoint {
        uint32 timestamp;
        uint256 rateIndex;
    }

    /// @notice Address of the reference spot rate contract
    address public referenceSpotRateAddress;

    /// @notice Current rate index (starts at 1e18, compounds over time)
    uint256 public currentRateIndex;

    /// @notice Last update timestamp
    uint256 public lastUpdate;

    /// @notice Maximum age in seconds before oracle is considered stale
    uint256 public maxAgeSec;

    /// @notice Circular buffer of checkpoints (stores up to 1440 checkpoints = 30 days at 30min intervals)
    Checkpoint[1440] public checkpoints;

    /// @notice Current position in circular buffer
    uint256 public currentCheckpointIndex;

    /// @notice Total number of checkpoints stored (caps at buffer size)
    uint256 public checkpointCount;

    /// @notice Precision constant (1e18 = 100%)
    uint256 public constant WAD = 1e18;

    /// @notice Seconds in a year for annualized rate calculations
    uint256 public constant SECONDS_IN_YEAR = 365 days;

    /// @notice Buffer size
    uint256 public constant BUFFER_SIZE = 1440;

    string public description;

    event RateUpdated(int256 spotRate, uint256 newRateIndex, uint256 timestamp);
    event ReferenceSpotRateAddressUpdated(address indexed oldAddress, address indexed newAddress);
    event MaxAgeSecUpdated(uint256 oldMaxAgeSec, uint256 newMaxAgeSec);

    error OracleStale();
    error InvalidAddress();
    error InvalidMaxAge();
    error InvalidRate();

    constructor(address _referenceSpotRateAddress, uint256 _maxAgeSec, string memory _description) Ownable(msg.sender) {
        if (_referenceSpotRateAddress == address(0)) revert InvalidAddress();
        if (_maxAgeSec == 0) revert InvalidMaxAge();

        description = _description;

        referenceSpotRateAddress = _referenceSpotRateAddress;
        maxAgeSec = _maxAgeSec;
        currentRateIndex = WAD;
        lastUpdate = block.timestamp;

        // Store initial checkpoint
        checkpoints[0] = Checkpoint({ timestamp: uint32(block.timestamp), rateIndex: WAD });
        checkpointCount = 1;

        (int256 initialRate, bool isValid) = IReferenceRate(_referenceSpotRateAddress).getRate();
        if (!isValid) revert InvalidRate();

        emit RateUpdated(initialRate, WAD, block.timestamp);
    }

    function decimals() external pure returns (uint8) {
        return 18; // Return 18 decimals (WAD format)
    }

    function updateTWAPRate() public onlyOwner {
        (int256 spotRate, bool isValid) = IReferenceRate(referenceSpotRateAddress).getRate();
        if (!isValid) revert InvalidRate();

        uint256 elapsed = block.timestamp - lastUpdate;
        if (elapsed == 0) return;

        uint256 rateWad = uint256(spotRate);
        uint256 newRateIndex = calculateNewRateIndex(currentRateIndex, rateWad, elapsed);

        currentRateIndex = newRateIndex;
        lastUpdate = block.timestamp;

        // Move to next position in circular buffer
        currentCheckpointIndex = (currentCheckpointIndex + 1) % BUFFER_SIZE;

        // Store new checkpoint (overwrites oldest if buffer is full)
        checkpoints[currentCheckpointIndex] = Checkpoint({
            timestamp: uint32(block.timestamp),
            rateIndex: newRateIndex
        });

        // Increment count until buffer is full
        if (checkpointCount < BUFFER_SIZE) {
            checkpointCount++;
        }

        emit RateUpdated(spotRate, newRateIndex, block.timestamp);
    }

    function setReferenceRate(int256 notUsedRate) external onlyOwner {
        // For compatibility with IRateOracle interface
        updateTWAPRate();
    }

    function calculateNewRateIndex(
        uint256 currentIndex,
        uint256 rateWad,
        uint256 secondsElapsed
    ) public pure returns (uint256) {
        // rateWad is an annualized rate in WAD format (e.g., 0.07e18 for 7% annual)
        // To get the rate for secondsElapsed period:
        // rate_for_period = annual_rate * (secondsElapsed / SECONDS_IN_YEAR)
        //                 = (rateWad * secondsElapsed) / SECONDS_IN_YEAR
        // New index = currentIndex * (1 + rate_for_period)
        //           = currentIndex * (WAD + (rateWad * secondsElapsed) / SECONDS_IN_YEAR) / WAD
        return (currentIndex * (WAD + (rateWad * secondsElapsed) / SECONDS_IN_YEAR)) / WAD;
    }

    /**
     * @notice Get average rate for any arbitrary window up to 30 days
     * @param windowSeconds Window size in seconds (up to 30 days)
     * @return Average annualized rate over the window in WAD
     * @dev If insufficient history exists, uses the oldest available checkpoint
     */
    function getRateWindow(uint256 windowSeconds) public view returns (uint256) {
        if (block.timestamp - lastUpdate > maxAgeSec) {
            revert OracleStale();
        }

        // Get current spot rate and calculate fresh rate index
        (int256 spotRate, bool isValid) = IReferenceRate(referenceSpotRateAddress).getRate();
        if (!isValid) revert InvalidRate();

        uint256 elapsed = block.timestamp - lastUpdate;
        uint256 freshRateIndex = currentRateIndex;
        if (elapsed > 0) {
            uint256 rateWad = uint256(spotRate);
            freshRateIndex = calculateNewRateIndex(currentRateIndex, rateWad, elapsed);
        }

        uint256 targetTimestamp = block.timestamp - windowSeconds;

        // Find nearest checkpoint to target timestamp (or oldest if target is before all history)
        uint256 oldCheckpointIndex = _findNearestCheckpoint(targetTimestamp);
        Checkpoint memory oldCheckpoint = checkpoints[oldCheckpointIndex];

        uint256 indexRatio = Math.mulDiv(freshRateIndex, WAD, oldCheckpoint.rateIndex);
        uint256 timeElapsed = block.timestamp - oldCheckpoint.timestamp;

        return ((indexRatio - WAD) * SECONDS_IN_YEAR) / timeElapsed;
    }

    function getRate() external view virtual returns (int256 rate, bool isValid) {
        uint256 getRate24h = getRateWindow(24 hours);
        int256 answer = int256(getRate24h);
        return (answer, true);
    }

    /**
     * @notice Find checkpoint nearest to (but not after) target timestamp using binary search
     * @param targetTimestamp Target timestamp to search for
     * @return Index in circular buffer of nearest checkpoint
     */
    function _findNearestCheckpoint(uint256 targetTimestamp) internal view returns (uint256) {
        if (checkpointCount == 0) return 0;
        if (checkpointCount == 1) return 0;

        // Get oldest checkpoint index in circular buffer
        uint256 oldestIndex = checkpointCount < BUFFER_SIZE ? 0 : (currentCheckpointIndex + 1) % BUFFER_SIZE;

        // Check if target is before oldest checkpoint - return oldest
        if (checkpoints[oldestIndex].timestamp > targetTimestamp) {
            return oldestIndex;
        }

        // Check if target is after current checkpoint - return current
        if (checkpoints[currentCheckpointIndex].timestamp <= targetTimestamp) {
            return currentCheckpointIndex;
        }

        // Binary search in the circular buffer
        uint256 left = 0;
        uint256 right = checkpointCount - 1;

        while (left < right) {
            uint256 mid = (left + right + 1) / 2;
            uint256 midIndex = (oldestIndex + mid) % BUFFER_SIZE;

            if (checkpoints[midIndex].timestamp <= targetTimestamp) {
                left = mid;
            } else {
                right = mid - 1;
            }
        }

        return (oldestIndex + left) % BUFFER_SIZE;
    }

    function getCurrentRateIndex() external view returns (uint256) {
        return currentRateIndex;
    }

    function setReferenceSpotRateAddress(address _referenceSpotRateAddress) external onlyOwner {
        if (_referenceSpotRateAddress == address(0)) revert InvalidAddress();
        address oldAddress = referenceSpotRateAddress;
        referenceSpotRateAddress = _referenceSpotRateAddress;
        emit ReferenceSpotRateAddressUpdated(oldAddress, _referenceSpotRateAddress);
    }

    function setMaxAgeSec(uint256 _maxAgeSec) external onlyOwner {
        if (_maxAgeSec == 0) revert InvalidMaxAge();
        uint256 oldMaxAgeSec = maxAgeSec;
        maxAgeSec = _maxAgeSec;
        emit MaxAgeSecUpdated(oldMaxAgeSec, _maxAgeSec);
    }

    /**
     * @notice Get checkpoint at specific buffer index
     * @param index Buffer index (0 to BUFFER_SIZE-1)
     * @return timestamp Checkpoint timestamp
     * @return rateIndex Rate index at checkpoint
     */
    function getCheckpoint(uint256 index) external view returns (uint32 timestamp, uint256 rateIndex) {
        require(index < BUFFER_SIZE, "Index out of bounds");
        Checkpoint memory checkpoint = checkpoints[index];
        return (checkpoint.timestamp, checkpoint.rateIndex);
    }
}

interface IReferenceRate {
    function getRate() external view returns (int256 rate, bool isValid);
}
