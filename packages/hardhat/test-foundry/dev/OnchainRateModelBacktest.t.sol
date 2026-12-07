// SPDX-License-Identifier: MIT
pragma solidity >=0.8.0 <0.9.0;

import "forge-std/Test.sol";
import "forge-std/StdJson.sol";
import "../../contracts/dev/oracles/dev/onchainBacktest/OnchainRateModel.sol";
import "../../contracts/mocks/MockOracle.sol";

/**
 * @title OnchainRateModelBacktestTest
 * @notice Historical-replay backtest of OnchainRateModel. Reads a fixture JSON
 *         file (fetched from DefiLlama or generated synthetically), feeds the
 *         rates through a MockOracle, pokes the REAL OnchainRateModel contract
 *         on each observation, then compares its predicted TWARs to the
 *         realized TWARs computed off-chain.
 *
 * @dev    This test exercises the actual on-chain CIR math — no Python
 *         reimplementation. If it passes, the contract's closed-form TWAR is
 *         within tolerance of realized averages on the given rate history.
 *
 *         The synthetic fixture (backtest_synth.json) is a deterministic CIR
 *         sample path that CI can replay without network access. Real-pool
 *         fixtures are generated separately via fetch_backtest_fixture.py.
 */
contract OnchainRateModelBacktestTest is Test {
    using stdJson for string;

    uint256 constant WAD = 1e18;
    uint256 constant WARMUP = 20; // Observations before we trust forecasts

    // Both overridable via env vars so the sweep script can run many configs
    // without editing source:
    //   FIXTURE_PATH_OVERRIDE=test-foundry/fixtures/backtest_fast.json
    //   OUTPUT_PATH_OVERRIDE=test-foundry/results/backtest_fast.json
    string constant DEFAULT_FIXTURE_PATH = "test-foundry/fixtures/backtest_synth.json";
    string constant DEFAULT_OUTPUT_PATH  = "test-foundry/results/backtest_results.json";

    /// @dev Metrics computed per tenor
    struct TenorMetrics {
        uint256 tenorSeconds;
        uint256 sampleCount;
        uint256 rmseWad;
        uint256 maeWad;
        int256 biasWad;               // signed: positive = over-prediction
        uint256 requiredPremium95Wad; // Risk premium for 95% LP win rate (one-sided)
    }

    /// @dev Captured per-observation model state + predictions, all in memory.
    ///      Bundled into a struct so the replay function can populate them
    ///      and the serializer can consume them without blowing the stack.
    struct Capture {
        int256[] observedRates;         // [count]
        int256[] theta;                 // [count]
        uint256[] sigma;                // [count]
        int256[][] predictedTwars;      // [7][count]
        uint256[][] predictedStdDevs;   // [7][count] — from contract's computeStdDev
    }

    function setUp() public {}

    // ═══════════════════════════════════════════════════════════════
    // Main backtest
    // ═══════════════════════════════════════════════════════════════

    function test_backtest_synthetic_accuracy() public {
        string memory fixturePath = vm.envOr("FIXTURE_PATH_OVERRIDE", DEFAULT_FIXTURE_PATH);
        string memory outputPath  = vm.envOr("OUTPUT_PATH_OVERRIDE",  DEFAULT_OUTPUT_PATH);

        // 1. Load fixture
        string memory json = vm.readFile(fixturePath);
        string memory fixtureName = json.readString(".name");
        uint256 count = json.readUint(".count");
        uint256 initialTheta = json.readUint(".initialThetaWad");
        uint256 initialSigma = json.readUint(".initialSigmaWad");
        uint256 kappaWad = json.readUint(".kappaWad");
        uint256[] memory timestamps = json.readUintArray(".timestamps");
        uint256[] memory rates = json.readUintArray(".rates");
        uint256[] memory tenors = json.readUintArray(".tenors");

        assertEq(timestamps.length, count, "timestamp count mismatch");
        assertEq(rates.length, count, "rates count mismatch");
        assertEq(tenors.length, 7, "expected 7 tenor buckets");

        emit log_named_string("Fixture", fixtureName);
        emit log_named_uint("Observations", count);

        // 2. Read all 7 realized TWAR arrays up front
        int256[][] memory realized = new int256[][](7);
        for (uint256 t = 0; t < 7; t++) {
            realized[t] = _readRealized(json, t);
        }

        // 3. Pre-allocate in-memory capture arrays
        Capture memory cap = _initCapture(count, 7);

        // 4. Deploy model + oracle
        vm.warp(timestamps[0]);
        MockOracle oracle = new MockOracle();
        oracle.setValue(int256(rates[0]));

        // ewmaDecay can be overridden by the EWMA_DECAY_WAD env var so we
        // can run a parameter sweep without editing source. Default: 0.99e18.
        uint256 ewmaDecay = vm.envOr("EWMA_DECAY_WAD", uint256(0.99e18));
        emit log_named_uint("ewmaDecay", ewmaDecay);

        OnchainRateModel model = new OnchainRateModel(
            address(oracle),
            "Backtest",
            ewmaDecay,                  // ewmaDecay (env override supported)
            kappaWad,                   // kappa from fixture
            int256(initialTheta),       // initialTheta from fixture
            initialSigma,               // initialSigma from fixture
            uint64(WARMUP),             // minObservations
            -0.10e18,                   // min rate bound
            2.0e18,                     // max rate bound (200% — wide enough for real DeFi tails)
            7 days                      // maxAge
        );

        // 5. Run the unified replay (populates capture arrays + returns metrics)
        TenorMetrics[7] memory metrics = _replayAndMeasure(
            model, oracle, tenors, realized, timestamps, rates, cap
        );

        // 6. Log summary
        _logMetrics(metrics);

        // 7. Write the full results JSON for the notebook
        _writeResults(outputPath, fixtureName, count, tenors, timestamps, rates, realized, metrics, cap);

        // 8. Assertions — smoke test only. Real DeFi borrow-rate history
        //    can have RMSE in the hundreds of bps during stress periods; the
        //    backtest's job is to produce the JSON, not to pass/fail on
        //    accuracy. Tighten these numbers per-fixture once we know what
        //    "good" looks like for each pool.
        for (uint256 t = 0; t < 7; t++) {
            assertGt(metrics[t].sampleCount, 0,
                string.concat("no samples for tenor ", vm.toString(tenors[t])));
            // Sanity cap: if RMSE exceeds 50% WAD something is very broken.
            assertLt(metrics[t].rmseWad, 0.5e18,
                string.concat("RMSE absurdly high for tenor ", vm.toString(tenors[t])));
        }
    }

    function _initCapture(uint256 count, uint256 numTenors) internal pure returns (Capture memory cap) {
        cap.observedRates     = new int256[](count);
        cap.theta             = new int256[](count);
        cap.sigma             = new uint256[](count);
        cap.predictedTwars    = new int256[][](numTenors);
        cap.predictedStdDevs  = new uint256[][](numTenors);
        for (uint256 t = 0; t < numTenors; t++) {
            cap.predictedTwars[t] = new int256[](count);
            cap.predictedStdDevs[t] = new uint256[](count);
            // Initialize with -1 sentinel (no prediction yet). stddev arrays
            // default to 0 which is a sensible "no band" sentinel.
            for (uint256 i = 0; i < count; i++) {
                cap.predictedTwars[t][i] = int256(-1);
            }
        }
    }

    // ═══════════════════════════════════════════════════════════════
    // Internal replay + metric computation
    // ═══════════════════════════════════════════════════════════════

    /// @dev Flat accumulators per tenor, kept outside the stack to avoid
    ///      "stack too deep" in the tight inner loop.
    struct Accum {
        uint256 sumSq;
        uint256 sumAbs;
        int256 sumSigned;
        uint256 samples;
        uint256 excessCount;
    }

    /**
     * @notice Single unified replay: poke the model once per observation,
     *         then query every tenor's TWAR and accumulate error stats.
     *         This mirrors how a live keeper + the pricing consumer interact
     *         with the contract.
     */
    function _replayAndMeasure(
        OnchainRateModel model,
        MockOracle oracle,
        uint256[] memory tenors,
        int256[][] memory realized,
        uint256[] memory timestamps,
        uint256[] memory rates,
        Capture memory cap
    ) internal returns (TenorMetrics[7] memory metrics) {
        uint256 count = rates.length;
        uint64 warmup = model.minObservations();

        Accum[7] memory acc;
        // Each tenor has its own error array for percentile computation
        uint256[][] memory excessErrors = new uint256[][](7);
        for (uint256 t = 0; t < 7; t++) {
            excessErrors[t] = new uint256[](count);
            metrics[t].tenorSeconds = tenors[t];
        }

        for (uint256 i = 0; i < count; i++) {
            vm.warp(timestamps[i]);
            oracle.setValue(int256(rates[i]));
            model.poke();

            // Capture model state for this step (always — useful pre-warmup too)
            cap.observedRates[i] = int256(rates[i]);
            cap.theta[i] = model.theta();
            cap.sigma[i] = model.sigma();

            if (i + 1 < warmup) continue;

            // Query all tenors from the current state
            for (uint256 t = 0; t < 7; t++) {
                (int256 twar, bool isValid) = model.getRateByTenor(tenors[t]);
                if (!isValid) continue;

                // Record the prediction + its analytical stddev (for CI bands)
                cap.predictedTwars[t][i] = twar;
                cap.predictedStdDevs[t][i] =
                    model.computeStdDev(model.lastObservedRate(), tenors[t]);

                // Skip metric accumulation when realized is not available
                if (i >= realized[t].length) continue;
                int256 actual = realized[t][i];
                if (actual < 0) continue; // sentinel: no forward data

                int256 diff = twar - actual;
                uint256 absDiff = diff >= 0 ? uint256(diff) : uint256(-diff);

                acc[t].sumSq += (absDiff * absDiff) / WAD;
                acc[t].sumAbs += absDiff;
                acc[t].sumSigned += diff;
                acc[t].samples++;

                // One-sided LP-loss magnitude (realized > predicted)
                if (actual > twar) {
                    excessErrors[t][acc[t].excessCount++] = uint256(actual - twar);
                }
            }
        }

        // Finalize metrics
        for (uint256 t = 0; t < 7; t++) {
            if (acc[t].samples > 0) {
                metrics[t].rmseWad = _sqrt((acc[t].sumSq / acc[t].samples) * WAD);
                metrics[t].maeWad = acc[t].sumAbs / acc[t].samples;
                metrics[t].biasWad = acc[t].sumSigned / int256(acc[t].samples);
                metrics[t].sampleCount = acc[t].samples;
            }
            if (acc[t].excessCount > 0) {
                metrics[t].requiredPremium95Wad =
                    _percentile(excessErrors[t], acc[t].excessCount, 95);
            }
        }
    }

    function _readRealized(string memory json, uint256 tenorIdx) internal pure returns (int256[] memory) {
        string memory key;
        if (tenorIdx == 0) key = ".realized_7d";
        else if (tenorIdx == 1) key = ".realized_14d";
        else if (tenorIdx == 2) key = ".realized_30d";
        else if (tenorIdx == 3) key = ".realized_60d";
        else if (tenorIdx == 4) key = ".realized_90d";
        else if (tenorIdx == 5) key = ".realized_180d";
        else key = ".realized_365d";
        return json.readIntArray(key);
    }

    function _logMetrics(TenorMetrics[7] memory metrics) internal {
        emit log_string("");
        emit log_string("== Backtest Metrics per Tenor (values in bps, 1 bp = 1e14 WAD) ==");
        for (uint256 t = 0; t < 7; t++) {
            uint256 days_ = metrics[t].tenorSeconds / 86400;
            emit log_named_uint("-- tenor_days", days_);
            emit log_named_uint("   samples", metrics[t].sampleCount);
            emit log_named_uint("   rmse_bps", metrics[t].rmseWad / 1e14);
            emit log_named_uint("   mae_bps", metrics[t].maeWad / 1e14);
            emit log_named_int ("   bias_bps", metrics[t].biasWad / 1e14);
            emit log_named_uint("   premium95_bps", metrics[t].requiredPremium95Wad / 1e14);
        }
    }

    // ═══════════════════════════════════════════════════════════════
    // JSON output
    // ═══════════════════════════════════════════════════════════════

    /**
     * @notice Serialize the full backtest result to JSON so the notebook can
     *         chart predicted-vs-realized without re-running any math.
     *
     *         Layout:
     *         {
     *           fixture: string,
     *           count: uint,
     *           tenors: uint[],
     *           timestamps: uint[],     // from fixture (copied through)
     *           observedRates: int[],   // what the oracle returned each step
     *           theta: int[],           // model θ per step (WAD)
     *           sigma: uint[],          // model σ per step (WAD)
     *           predicted_<N>d: int[],  // predicted TWAR per step, -1 = no prediction
     *           realized_<N>d: int[],   // realized TWAR per step, -1 = no forward data
     *           metrics_<N>d: { sampleCount, rmseWad, maeWad, biasWad, premium95Wad }
     *         }
     */
    function _writeResults(
        string memory outputPath,
        string memory fixtureName,
        uint256 count,
        uint256[] memory tenors,
        uint256[] memory timestamps,
        uint256[] memory rates,
        int256[][] memory realized,
        TenorMetrics[7] memory metrics,
        Capture memory cap
    ) internal {
        string memory root = "backtest";
        vm.serializeString(root, "fixture", fixtureName);
        vm.serializeUint(root, "count", count);
        vm.serializeUint(root, "tenors", tenors);
        vm.serializeUint(root, "timestamps", timestamps);
        vm.serializeUint(root, "rates", rates);
        vm.serializeInt(root, "observedRates", cap.observedRates);
        vm.serializeInt(root, "theta", cap.theta);
        vm.serializeUint(root, "sigma", cap.sigma);

        // Per-tenor: predicted + realized arrays plus flat metric keys.
        // Flat keys avoid stdJson nested-object quirks — the notebook just
        // pivots them back into a DataFrame on load.
        string[7] memory dayLabels = ["7", "14", "30", "60", "90", "180", "365"];
        for (uint256 t = 0; t < 7; t++) {
            vm.serializeInt(root,
                string.concat("predicted_", dayLabels[t], "d"), cap.predictedTwars[t]);
            vm.serializeInt(root,
                string.concat("realized_", dayLabels[t], "d"), realized[t]);
            vm.serializeUint(root,
                string.concat("stddev_", dayLabels[t], "d"), cap.predictedStdDevs[t]);

            vm.serializeUint(root,
                string.concat("samples_", dayLabels[t], "d"), metrics[t].sampleCount);
            vm.serializeUint(root,
                string.concat("rmseWad_", dayLabels[t], "d"), metrics[t].rmseWad);
            vm.serializeUint(root,
                string.concat("maeWad_", dayLabels[t], "d"), metrics[t].maeWad);
            vm.serializeInt(root,
                string.concat("biasWad_", dayLabels[t], "d"), metrics[t].biasWad);
            vm.serializeUint(root,
                string.concat("premium95Wad_", dayLabels[t], "d"), metrics[t].requiredPremium95Wad);
        }

        // Echo the ewmaDecay we used so the notebook can label sweep runs
        uint256 ewmaDecayUsed = vm.envOr("EWMA_DECAY_WAD", uint256(0.99e18));
        vm.serializeUint(root, "ewmaDecayWad", ewmaDecayUsed);

        // Final serialize call returns the full JSON string — write it.
        string memory finalJson = vm.serializeString(root, "_end", "ok");
        vm.writeJson(finalJson, outputPath);
        emit log_named_string("Wrote backtest results", outputPath);
    }

    // ═══════════════════════════════════════════════════════════════
    // Pure helpers
    // ═══════════════════════════════════════════════════════════════

    function _sqrt(uint256 y) internal pure returns (uint256) {
        if (y == 0) return 0;
        uint256 z = (y + 1) / 2;
        uint256 r = y;
        while (z < r) {
            r = z;
            z = (y / z + z) / 2;
        }
        return r;
    }

    /// @dev Nth percentile of the first `n` elements of `values` via insertion sort.
    ///      n is typically < 200 here (one entry per backtest observation),
    ///      so O(n²) is fine.
    function _percentile(uint256[] memory values, uint256 n, uint256 p) internal pure returns (uint256) {
        if (n == 0) return 0;
        // Insertion sort
        for (uint256 i = 1; i < n; i++) {
            uint256 key = values[i];
            uint256 j = i;
            while (j > 0 && values[j - 1] > key) {
                values[j] = values[j - 1];
                j--;
            }
            values[j] = key;
        }
        uint256 idx = (n * p) / 100;
        if (idx >= n) idx = n - 1;
        return values[idx];
    }

}
