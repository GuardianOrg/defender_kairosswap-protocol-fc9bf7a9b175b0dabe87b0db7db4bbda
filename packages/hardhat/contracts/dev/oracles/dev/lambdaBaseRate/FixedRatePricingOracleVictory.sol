// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

import { ITenorRateOracle, IOracleMetadata } from "../../../../interfaces/External.sol";
import { SwapFormulas } from "../../../../lib/SwapFormulas.sol";
import { FixedPointMathLib } from "solady/src/utils/FixedPointMathLib.sol";
import { Types } from "../../../../interfaces/Types.sol";

/**
 * @title FixedRatePricingOracleVictory
 * @notice "Victory Model" — autonomous on-chain borrow-rate forecasting with
 *         empirical VaR/CVaR bands derived from the contract's own prediction
 *         error history.
 *
 * @dev Implements the "Forecast Projected Rate" specification:
 *
 *   POINT ESTIMATE (base_rate):
 *     Cap the live Aave borrow APR at the rate-at-kink APR, then convert to APY:
 *       base_rate = exp(min(apr_spot, apr_at_kink)) - 1
 *
 *   EMPIRICAL QUANTILES:
 *     From the per-tenor ring buffer of historical prediction errors,
 *     compute e_p5 (5th percentile), e_med (median), e_p95 (95th percentile).
 *
 *   SYMMETRIZE VaR:
 *     Take the wider of the two tails around the median and mirror it:
 *       tail_max = max(e_med - e_p5, e_p95 - e_med)
 *       var05 = base_rate - tail_max
 *       var95 = base_rate + tail_max
 *
 *   SYMMETRIZE CVaR:
 *     Symmetrize the tail-mean distances so severity is priced consistently:
 *       cvar_lo_dist = e_med - mean(errors <= e_p5)
 *       cvar_hi_dist = mean(errors >= e_p95) - e_med
 *       tail_cvar = max(cvar_lo_dist, cvar_hi_dist)
 *       cvar05 = base_rate - tail_cvar
 *       cvar95 = base_rate + tail_cvar
 *
 *   SANITY CHECK:
 *       cvar05 <= var05 < base_rate < var95 <= cvar95
 *
 *   ERROR TRACKING:
 *     Every poke() stores the current base_rate prediction + Aave's
 *     variableBorrowIndex per tenor. When a future poke() finds a matured
 *     prediction, it settles the error:
 *       realized_rate = (index_now / index_entry - 1) * YEAR / tenor
 *       error = predicted_base_rate - realized_rate
 *     Errors are inserted into a sorted ring buffer per tenor.
 *     Percentiles are O(1) index lookups on the sorted buffer.
 *
 *   Implements ITenorRateOracle for SwapCore compatibility.
 */
contract FixedRatePricingOracleVictory is Ownable2Step, ITenorRateOracle {
    // ============ Constants ============

    uint256 public constant WAD = 1e18;
    int256 public constant WAD_INT = 1e18;
    uint256 public constant SECONDS_IN_YEAR = 31_536_000;
    uint256 public constant ERROR_BUFFER_SIZE = 90;

    // ============ Structs ============

    /// @notice A pending prediction awaiting settlement after its tenor expires
    struct Prediction {
        int256 baseRate; // predicted base_rate at time of prediction (WAD)
        uint256 entryIndex; // variableBorrowIndex at prediction time (RAY)
        uint48 timestamp; // block.timestamp when prediction was made
    }

    /// @notice Full quote output per the spec
    struct QuoteBundle {
        int256 baseRate; // point estimate (WAD)
        int256 var05; // 5th percentile VaR bound (WAD)
        int256 var95; // 95th percentile VaR bound (WAD)
        int256 cvar05; // conditional VaR lower bound (WAD)
        int256 cvar95; // conditional VaR upper bound (WAD)
    }

    /// @notice Per-tenor state: sorted error buffer + pending prediction queue
    struct TenorState {
        // ── Sorted error ring buffer ──
        // Kept sorted on every insert so percentile reads are O(1).
        // When full, the oldest error is evicted and the new one is
        // inserted in sorted position.
        int256[90] errors; // fixed-size sorted buffer (ERROR_BUFFER_SIZE)
        uint16 errorCount; // valid entries (0..90)
        uint16 errorOldestIdx; // index of the chronologically oldest error (for eviction)
        // Parallel array tracking insertion order for eviction
        uint16[90] insertionOrder; // maps chronological position → sorted index
        uint16 insertionHead; // next chronological slot to overwrite
        // ── Pending prediction FIFO ──
        // Circular buffer holding predictions that haven't matured yet.
        // Size: 400 slots covers up to ~13 months of daily pokes (enough for 365d tenor).
        Prediction[400] pending;
        uint16 pendingHead; // oldest unsettled prediction
        uint16 pendingCount; // number of pending predictions
    }

    // ============ State ============

    /// @notice Human-readable description
    string public description;

    /// @notice The upstream Aave data provider (reads variableBorrowRate + variableBorrowIndex)
    address public aaveDataProvider;
    /// @notice The Aave reserve token address (e.g. USDC)
    address public borrowToken;
    /// @notice Aave V3 interest rate strategy contract (reads slope1, baseRate for kink calc)
    address public aaveIrmStrategy;

    /// @notice Cached rate-at-kink in WAD APR, refreshed on each poke() from on-chain IRM.
    ///         rateAtKink = (baseVariableBorrowRate + variableRateSlope1) converted from RAY to WAD.
    ///         Forecasts are capped here because above-kink rates are transient utilization spikes.
    int256 public rateAtKinkWad;

    /// @notice If true, getRateByTenor() returns APY. If false, returns APR.
    bool public returnAsApy;

    /// @notice Maximum staleness for rates to be considered valid (seconds)
    uint256 public maxAgeSec;

    /// @notice Latest observed spot rate from the reference oracle (WAD, APR)
    int256 public lastObservedRate;

    /// @notice Latest observed variableBorrowIndex from Aave (RAY)
    uint256 public lastObservedIndex;

    /// @notice Timestamp of the last poke()
    uint64 public lastUpdateTimestamp;

    /// @notice Total poke() calls
    uint64 public observationCount;

    /// @notice Minimum error observations before VaR bands are computed from the buffer
    ///         (uses fallback params below this threshold)
    uint16 public minErrorObservations;

    /// @notice Configured tenor buckets in seconds
    uint256[] public tenorBuckets;

    /// @notice Per-tenor state (indexed by position in tenorBuckets array)
    mapping(uint256 => TenorState) internal _tenorState;

    /// @notice Fallback error params per tenor (used before ring buffer is warm)
    mapping(uint256 => int256) public fallbackTailMax;
    mapping(uint256 => int256) public fallbackTailCvar;

    // ============ Events ============

    event Poked(int256 observedRate, uint256 observedIndex, int256 baseRate, uint64 observationCount);

    event ErrorSettled(uint256 indexed tenorSeconds, int256 predictedRate, int256 realizedRate, int256 error);

    event QuoteBundleRead(
        uint256 indexed tenorSeconds,
        int256 baseRate,
        int256 var05,
        int256 var95,
        int256 cvar05,
        int256 cvar95
    );

    // ============ Errors ============

    error InvalidConfig();
    error OracleReadFailed();
    error RateOutOfBounds(int256 rate);
    error Stale();
    error NotWarmed();
    error SanityCheckFailed();

    // ============ Constructor ============

    /**
     * @param _aaveDataProvider Aave V3 PoolDataProvider address
     * @param _borrowToken      The reserve asset (e.g. USDC)
     * @param _aaveIrmStrategy  Aave V3 interest rate strategy contract
     * @param _description      Human-readable oracle description
     * @param _maxAgeSec        Staleness threshold in seconds
     * @param _tenorBuckets     Sorted array of tenor durations in seconds
     * @param _minErrorObs      Minimum error observations before using live VaR
     * @param _returnAsApy      If true, getRateByTenor returns APY; else APR
     */
    constructor(
        address _aaveDataProvider,
        address _borrowToken,
        address _aaveIrmStrategy,
        string memory _description,
        uint256 _maxAgeSec,
        uint256[] memory _tenorBuckets,
        uint16 _minErrorObs,
        bool _returnAsApy
    ) Ownable(msg.sender) {
        if (_aaveDataProvider == address(0) || _borrowToken == address(0)) revert InvalidConfig();
        if (_aaveIrmStrategy == address(0)) revert InvalidConfig();
        if (_maxAgeSec == 0 || _tenorBuckets.length == 0) revert InvalidConfig();

        aaveDataProvider = _aaveDataProvider;
        borrowToken = _borrowToken;
        aaveIrmStrategy = _aaveIrmStrategy;
        description = _description;
        maxAgeSec = _maxAgeSec;
        tenorBuckets = _tenorBuckets;
        minErrorObservations = _minErrorObs;
        returnAsApy = _returnAsApy;

        // Read initial kink rate from Aave's on-chain IRM
        rateAtKinkWad = _readRateAtKink();
    }

    // ============ Core: poke() ============

    /**
     * @notice Read the current Aave borrow rate + index, store predictions
     *         per tenor, and settle any matured predictions. Permissionless.
     */
    function poke() external {
        // Step 1: Read live state from Aave PoolDataProvider.
        //         getReserveData returns 12 fields; we need:
        //           [6] variableBorrowRate (RAY per second)
        //           [10] variableBorrowIndex (RAY cumulative)
        (uint256 borrowRateRay, uint256 borrowIndexRay) = _readAave();

        // Convert borrow rate from RAY (1e27) to WAD (1e18)
        int256 aprSpotWad = int256((borrowRateRay * WAD) / 1e27);

        // Bounds check
        if (aprSpotWad < 0 || aprSpotWad > 2e18) revert RateOutOfBounds(aprSpotWad);

        // Refresh rate-at-kink from Aave's on-chain IRM strategy.
        // rateAtKink = baseVariableBorrowRate + variableRateSlope1 (both RAY, converted to WAD).
        // This is the borrow rate at optimal utilization — above this, rates spike
        // on slope2 which represents transient utilization crunches, not equilibrium.
        rateAtKinkWad = _readRateAtKink();

        // Step 2-3: Compute base_rate per spec:
        //   base_rate = exp(min(apr_spot, apr_at_kink)) - 1
        int256 baseRate = _computeBaseRate(aprSpotWad);

        // Update global state
        lastObservedRate = aprSpotWad;
        lastObservedIndex = borrowIndexRay;
        lastUpdateTimestamp = uint64(block.timestamp);
        observationCount++;

        // Step 4-5: For each tenor, store prediction and settle matured ones
        uint256 len = tenorBuckets.length;
        for (uint256 i; i < len; i++) {
            uint256 tenor = tenorBuckets[i];
            TenorState storage ts = _tenorState[tenor];

            // Settle any matured predictions first
            _settlePending(ts, tenor, borrowIndexRay);

            // Store new prediction
            _pushPrediction(ts, baseRate, borrowIndexRay);
        }

        emit Poked(aprSpotWad, borrowIndexRay, baseRate, observationCount);
    }

    // ============ Core: getQuoteBundle() ============

    /**
     * @notice Returns the full (base_rate, var05, var95, cvar05, cvar95) quote
     *         bundle for a given tenor. Pure view — computes everything from
     *         stored state without mutating.
     *
     * @dev Implements the spec's "Forecast Projected Rate" Job 3 formulas:
     *
     *   1. base_rate = exp(min(lastObservedRate, rateAtKink)) - 1
     *   2. Load sorted error buffer for this tenor
     *   3. Compute e_p5, e_med, e_p95 (direct index into sorted buffer)
     *   4. Symmetrize VaR: tail_max = max(e_med - e_p5, e_p95 - e_med)
     *   5. Symmetrize CVaR: tail_cvar = max(cvar_lo_dist, cvar_hi_dist)
     *   6. Sanity: cvar05 <= var05 < base_rate < var95 <= cvar95
     */
    function getQuoteBundle(uint256 tenorSeconds) external view returns (QuoteBundle memory quote, bool isValid) {
        if (block.timestamp - lastUpdateTimestamp > maxAgeSec) return (quote, false);
        if (observationCount == 0) return (quote, false);

        // Step 1: Compute live base_rate
        quote.baseRate = _computeBaseRate(lastObservedRate);

        // Step 2-5: Compute VaR/CVaR bands
        TenorState storage ts = _tenorState[tenorSeconds];
        (int256 tailMax, int256 tailCvar) = _computeTailParams(ts, tenorSeconds);

        // Step 4: Symmetrize VaR
        //   var05 = base_rate - tail_max
        //   var95 = base_rate + tail_max
        quote.var05 = quote.baseRate - tailMax;
        quote.var95 = quote.baseRate + tailMax;

        // Step 5: Symmetrize CVaR
        //   cvar05 = base_rate - tail_cvar
        //   cvar95 = base_rate + tail_cvar
        quote.cvar05 = quote.baseRate - tailCvar;
        quote.cvar95 = quote.baseRate + tailCvar;

        // Step 6: Sanity check per spec:
        //   cvar05 <= var05 < base_rate < var95 <= cvar95
        // If sanity fails (e.g. during warmup with degenerate data),
        // return invalid rather than revert — caller can check isValid.
        if (
            quote.cvar05 > quote.var05 ||
            quote.var05 >= quote.baseRate ||
            quote.baseRate >= quote.var95 ||
            quote.var95 > quote.cvar95
        ) {
            return (quote, false);
        }

        isValid = true;
    }

    // ============ ITenorRateOracle ============

    /// @inheritdoc IOracleMetadata
    function decimals() external pure returns (uint8) {
        return 18;
    }

    /// @inheritdoc ITenorRateOracle
    function getRateByTenor(uint256 /* tenorSeconds */) external view returns (int256 rate, bool isValid) {
        if (block.timestamp - lastUpdateTimestamp > maxAgeSec) return (0, false);
        if (observationCount == 0) return (0, false);

        int256 baseRate = _computeBaseRate(lastObservedRate);

        // Return as APY or APR based on owner config
        if (!returnAsApy) {
            // Convert APY back to APR for callers expecting APR.
            // APY = exp(APR) - 1  →  APR = ln(1 + APY)
            // For small rates this is ~= APY. For exactness we'd need lnWad,
            // but since base_rate is already computed from APR, just return
            // the capped APR directly.
            rate = lastObservedRate < rateAtKinkWad ? lastObservedRate : rateAtKinkWad;
        } else {
            rate = baseRate;
        }
        isValid = true;
    }

    /// @inheritdoc ITenorRateOracle
    function getRates(uint256[] calldata tenorSeconds) external view returns (int256[] memory rates, bool isValid) {
        uint256 len = tenorSeconds.length;
        rates = new int256[](len);
        if (block.timestamp - lastUpdateTimestamp > maxAgeSec) return (rates, false);
        if (observationCount == 0) return (rates, false);

        int256 rate;
        if (!returnAsApy) {
            rate = lastObservedRate < rateAtKinkWad ? lastObservedRate : rateAtKinkWad;
        } else {
            rate = _computeBaseRate(lastObservedRate);
        }
        for (uint256 i; i < len; i++) {
            rates[i] = rate;
        }
        isValid = true;
    }

    // ============ View: Error Buffer Stats ============

    /// @notice Returns the number of settled errors for a given tenor
    function getErrorCount(uint256 tenorSeconds) external view returns (uint16) {
        return _tenorState[tenorSeconds].errorCount;
    }

    /// @notice Returns the number of pending (unsettled) predictions for a tenor
    function getPendingCount(uint256 tenorSeconds) external view returns (uint16) {
        return _tenorState[tenorSeconds].pendingCount;
    }

    // ============ Admin ============

    /// @notice Force-refresh the cached rateAtKink from Aave's on-chain IRM.
    ///         Normally refreshed on every poke(), but can be called manually
    ///         if the IRM strategy was upgraded between pokes.
    function refreshRateAtKink() external {
        rateAtKinkWad = _readRateAtKink();
    }

    function setReturnAsApy(bool flag) external onlyOwner {
        returnAsApy = flag;
    }

    function setMaxAge(uint256 newMaxAge) external onlyOwner {
        if (newMaxAge == 0) revert InvalidConfig();
        maxAgeSec = newMaxAge;
    }

    function setMinErrorObservations(uint16 newMin) external onlyOwner {
        minErrorObservations = newMin;
    }

    function setFallbackErrorParams(uint256 tenorSeconds, int256 tailMax, int256 tailCvar) external onlyOwner {
        fallbackTailMax[tenorSeconds] = tailMax;
        fallbackTailCvar[tenorSeconds] = tailCvar;
    }

    function setAaveDataProvider(address newProvider) external onlyOwner {
        if (newProvider == address(0)) revert InvalidConfig();
        aaveDataProvider = newProvider;
    }

    function setAaveIrmStrategy(address newStrategy) external onlyOwner {
        if (newStrategy == address(0)) revert InvalidConfig();
        aaveIrmStrategy = newStrategy;
        rateAtKinkWad = _readRateAtKink();
    }

    // ============ Internal: Base Rate ============

    /**
     * @notice Compute base_rate per spec:
     *   base_rate = exp(min(apr_spot, apr_at_kink)) - 1
     *
     * @dev Caps the forecast at the kink rate because above-kink rates are
     *      transient utilization spikes (not sustainable equilibria), then
     *      converts APR to APY via continuous compounding: APY = e^APR - 1.
     */
    function _computeBaseRate(int256 aprSpotWad) internal view returns (int256) {
        // Cap at rate-at-kink: min(apr_spot, apr_at_kink)
        int256 cappedApr = aprSpotWad < rateAtKinkWad ? aprSpotWad : rateAtKinkWad;
        // APR -> APY: exp(apr) - 1  (all in WAD)
        return FixedPointMathLib.expWad(cappedApr) - WAD_INT;
    }

    // ============ Internal: Aave Reader ============

    /**
     * @notice Read variableBorrowRate and variableBorrowIndex from Aave's
     *         PoolDataProvider in a single external call.
     * @dev Uses the same IAaveProtocolDataProvider interface as ReferenceRateAave.
     *      Returns (borrowRateRay, borrowIndexRay).
     */
    function _readAave() internal view returns (uint256 borrowRateRay, uint256 borrowIndexRay) {
        // Aave V3 getReserveData returns 12 fields:
        //   [6] variableBorrowRate (RAY/sec)
        //   [10] variableBorrowIndex (RAY cumulative)
        (bool success, bytes memory data) = aaveDataProvider.staticcall(
            abi.encodeWithSignature("getReserveData(address)", borrowToken)
        );
        if (!success || data.length < 352) revert OracleReadFailed();

        // Decode positions 6 and 10 from the tuple (each uint256 = 32 bytes)
        assembly {
            borrowRateRay := mload(add(data, add(32, mul(6, 32)))) // offset 6
            borrowIndexRay := mload(add(data, add(32, mul(10, 32)))) // offset 10
        }

        if (borrowIndexRay == 0) revert OracleReadFailed();
    }

    /**
     * @notice Read the rate-at-kink directly from Aave's on-chain IRM strategy.
     *
     * @dev Rate at kink = baseVariableBorrowRate + variableRateSlope1.
     *      Both are in RAY (1e27). Converted to WAD (1e18) for internal use.
     *
     *      On Aave V3.0: strategy is per-reserve, functions take no args.
     *        strategy.getBaseVariableBorrowRate() + strategy.getVariableRateSlope1()
     *      On Aave V3.1+: single shared strategy, functions take reserve address.
     *        strategy.getBaseVariableBorrowRate(reserve) + strategy.getVariableRateSlope1(reserve)
     *
     *      We try V3.1 (with reserve arg) first, fall back to V3.0 (no arg).
     */
    function _readRateAtKink() internal view returns (int256) {
        uint256 baseRateRay;
        uint256 slope1Ray;

        // Try V3.1 interface first: functions take reserve address as argument
        (bool ok1, bytes memory d1) = aaveIrmStrategy.staticcall(
            abi.encodeWithSignature("getBaseVariableBorrowRate(address)", borrowToken)
        );
        (bool ok2, bytes memory d2) = aaveIrmStrategy.staticcall(
            abi.encodeWithSignature("getVariableRateSlope1(address)", borrowToken)
        );

        if (ok1 && d1.length >= 32 && ok2 && d2.length >= 32) {
            baseRateRay = abi.decode(d1, (uint256));
            slope1Ray = abi.decode(d2, (uint256));
        } else {
            // Fall back to V3.0 interface: no arguments
            (ok1, d1) = aaveIrmStrategy.staticcall(abi.encodeWithSignature("getBaseVariableBorrowRate()"));
            (ok2, d2) = aaveIrmStrategy.staticcall(abi.encodeWithSignature("getVariableRateSlope1()"));
            if (!ok1 || d1.length < 32 || !ok2 || d2.length < 32) revert OracleReadFailed();
            baseRateRay = abi.decode(d1, (uint256));
            slope1Ray = abi.decode(d2, (uint256));
        }

        // rateAtKink = (baseRate + slope1) converted from RAY to WAD
        uint256 kinkRay = baseRateRay + slope1Ray;
        return int256((kinkRay * WAD) / 1e27);
    }

    // ============ Internal: Prediction Queue ============

    /**
     * @notice Push a new prediction into the tenor's pending FIFO.
     */
    function _pushPrediction(TenorState storage ts, int256 baseRate, uint256 indexRay) internal {
        uint16 tail = (ts.pendingHead + ts.pendingCount) % 400;
        ts.pending[tail] = Prediction({ baseRate: baseRate, entryIndex: indexRay, timestamp: uint48(block.timestamp) });
        if (ts.pendingCount < 400) {
            ts.pendingCount++;
        } else {
            // Buffer full — advance head (drop oldest prediction)
            ts.pendingHead = (ts.pendingHead + 1) % 400;
        }
    }

    /**
     * @notice Settle all matured predictions for a tenor.
     *
     * @dev For each matured prediction:
     *   realized_rate = (index_now / index_entry - 1) * YEAR / tenor
     *   error = predicted_base_rate - realized_rate
     *
     *   This matches SwapFormulas.deriveRateFromIndex(), which is what the
     *   on-chain swap contract uses at settlement. The error is then inserted
     *   into the sorted ring buffer.
     */
    function _settlePending(TenorState storage ts, uint256 tenorSeconds, uint256 currentIndexRay) internal {
        while (ts.pendingCount > 0) {
            Prediction storage pred = ts.pending[ts.pendingHead];
            if (block.timestamp < pred.timestamp + tenorSeconds) break; // not matured

            // Compute realized rate using the same formula as swap settlement:
            //   rate = (closingIndex / entryIndex - 1) * YEAR / elapsed
            int256 realizedRate = SwapFormulas.deriveRateFromIndex(
                pred.entryIndex,
                currentIndexRay,
                tenorSeconds,
                Types.RateConvention.Cumulative
            );

            // Error = predicted - realized  (positive = over-forecast)
            int256 error = pred.baseRate - realizedRate;

            // Insert into sorted error buffer
            _insertError(ts, error);

            emit ErrorSettled(tenorSeconds, pred.baseRate, realizedRate, error);

            // Advance FIFO head
            ts.pendingHead = (ts.pendingHead + 1) % 400;
            ts.pendingCount--;
        }
    }

    // ============ Internal: Sorted Error Buffer ============

    /**
     * @notice Insert an error into the sorted ring buffer, maintaining sort order.
     *
     * @dev If the buffer is not full, append and shift to maintain sort.
     *      If full, evict the chronologically oldest entry, then insert
     *      the new value in its sorted position.
     *
     *      The buffer is kept sorted so that percentile reads in
     *      getQuoteBundle() are O(1) index lookups.
     */
    function _insertError(TenorState storage ts, int256 newError) internal {
        uint16 count = ts.errorCount;

        if (count < ERROR_BUFFER_SIZE) {
            // Buffer not full — insert in sorted position
            // Find insertion point (binary search on sorted array)
            uint16 pos = _findInsertionPoint(ts.errors, count, newError);
            // Shift right to make room
            for (uint16 j = count; j > pos; j--) {
                ts.errors[j] = ts.errors[j - 1];
            }
            ts.errors[pos] = newError;
            ts.errorCount = count + 1;
        } else {
            // Buffer full — evict chronologically oldest, insert new
            // Find and remove the oldest entry
            uint16 removeIdx = ts.insertionOrder[ts.insertionHead];

            // Shift left to close the gap
            for (uint16 j = removeIdx; j < count - 1; j++) {
                ts.errors[j] = ts.errors[j + 1];
            }
            // Update insertion order indices that shifted
            for (uint16 j; j < uint16(ERROR_BUFFER_SIZE); j++) {
                if (ts.insertionOrder[j] > removeIdx) {
                    ts.insertionOrder[j]--;
                }
            }

            // Find insertion point for new value in the now (count-1) sorted array
            uint16 pos = _findInsertionPoint(ts.errors, count - 1, newError);
            // Shift right
            for (uint16 j = count - 1; j > pos; j--) {
                ts.errors[j] = ts.errors[j - 1];
            }
            ts.errors[pos] = newError;

            // Update insertion order indices that shifted
            for (uint16 j; j < uint16(ERROR_BUFFER_SIZE); j++) {
                if (ts.insertionOrder[j] >= pos && j != ts.insertionHead) {
                    ts.insertionOrder[j]++;
                }
            }
            // Record this new entry's sorted position
            ts.insertionOrder[ts.insertionHead] = pos;
            ts.insertionHead = (ts.insertionHead + 1) % uint16(ERROR_BUFFER_SIZE);
        }
    }

    /**
     * @notice Binary search for the insertion point in a sorted int256 array.
     * @return The index where newValue should be inserted to maintain sort order.
     */
    function _findInsertionPoint(int256[90] storage arr, uint16 count, int256 newValue) internal view returns (uint16) {
        if (count == 0) return 0;
        uint16 lo = 0;
        uint16 hi = count;
        while (lo < hi) {
            uint16 mid = (lo + hi) / 2;
            if (arr[mid] < newValue) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        return lo;
    }

    // ============ Internal: Tail Parameter Computation ============

    /**
     * @notice Compute tail_max (for VaR) and tail_cvar (for CVaR) from the
     *         sorted error buffer, or fall back to owner-seeded params.
     *
     * @dev Implements the spec's symmetrization formulas:
     *
     *   Empirical quantiles from sorted buffer:
     *     e_p5  = errors[floor(count * 0.05)]
     *     e_med = errors[floor(count * 0.50)]
     *     e_p95 = errors[floor(count * 0.95)]
     *
     *   Symmetrize VaR:
     *     tail_max = max(e_med - e_p5, e_p95 - e_med)
     *
     *   Symmetrize CVaR:
     *     cvar_lo_dist = e_med - mean(errors[0..p5_idx])
     *     cvar_hi_dist = mean(errors[p95_idx..count]) - e_med
     *     tail_cvar = max(cvar_lo_dist, cvar_hi_dist)
     */
    function _computeTailParams(
        TenorState storage ts,
        uint256 tenorSeconds
    ) internal view returns (int256 tailMax, int256 tailCvar) {
        uint16 count = ts.errorCount;

        // Fall back to owner-seeded params if not enough observations
        if (count < minErrorObservations) {
            return (fallbackTailMax[tenorSeconds], fallbackTailCvar[tenorSeconds]);
        }

        // Percentile indices (0-based) into the sorted error buffer
        uint16 p5Idx = (count * 5) / 100;
        uint16 medIdx = count / 2;
        uint16 p95Idx = (count * 95) / 100;

        int256 e_p5 = ts.errors[p5Idx];
        int256 e_med = ts.errors[medIdx];
        int256 e_p95 = ts.errors[p95Idx];

        // Symmetrize VaR: take the wider tail and mirror it
        //   tail_max = max(e_med - e_p5, e_p95 - e_med)
        int256 loTail = e_med - e_p5;
        int256 hiTail = e_p95 - e_med;
        tailMax = loTail > hiTail ? loTail : hiTail;

        // Symmetrize CVaR: compute conditional tail means
        //   cvar_lo_dist = e_med - mean(errors <= e_p5)
        //   cvar_hi_dist = mean(errors >= e_p95) - e_med
        //   tail_cvar = max(cvar_lo_dist, cvar_hi_dist)
        int256 sumLo;
        uint16 countLo;
        for (uint16 j; j <= p5Idx; j++) {
            sumLo += ts.errors[j];
            countLo++;
        }
        int256 meanLo = countLo > 0 ? sumLo / int16(countLo) : e_p5;

        int256 sumHi;
        uint16 countHi;
        for (uint16 j = p95Idx; j < count; j++) {
            sumHi += ts.errors[j];
            countHi++;
        }
        int256 meanHi = countHi > 0 ? sumHi / int16(countHi) : e_p95;

        int256 cvarLoDist = e_med - meanLo;
        int256 cvarHiDist = meanHi - e_med;
        tailCvar = cvarLoDist > cvarHiDist ? cvarLoDist : cvarHiDist;

        // CVaR must be >= VaR (tail mean is further out than tail quantile)
        if (tailCvar < tailMax) tailCvar = tailMax;
    }
}
