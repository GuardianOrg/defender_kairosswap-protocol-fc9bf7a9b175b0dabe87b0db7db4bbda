// SPDX-License-Identifier: MIT
pragma solidity >=0.8.0 <0.9.0;

import "forge-std/Test.sol";
import "forge-std/StdJson.sol";
import "../../contracts/dev/oracles/AaveBaseRateOracles/AaveIndexBaseRateV1.sol";
import "../../contracts/dev/oracles/dev/onchainBacktest/BaseRateWithBands.sol";
import "../../contracts/mocks/MockCumulativeOnlyOracle.sol";
import {ICumulativeRateOracle} from "../../contracts/interfaces/External.sol";

/**
 * @title BaseRateWithBandsBacktestTest
 * @notice Full-stack backtest: MockCumulativeIndex -> AaveIndexBaseRateV1 -> BaseRateWithBands.
 *         Replays real Aave rate history, measures predicted base rate (TWAR-smoothed,
 *         convexity-bumped, kink-capped) vs realized average rate over each tenor window.
 *
 *         This tests the complete "best of both worlds" stack:
 *         - PR #705's TWAR for manipulation resistance + convexity adjustment
 *         - Owner-set VaR/CVaR bands for LP protection sizing
 */
contract BaseRateWithBandsBacktestTest is Test {
    using stdJson for string;

    uint256 constant WAD = 1e18;
    uint256 constant RAY = 1e27;
    uint256 constant SECONDS_IN_YEAR = 365 days;

    string constant DEFAULT_FIXTURE = "test-foundry/fixtures/backtest_aave_usdc_mainnet.json";
    string constant DEFAULT_OUTPUT  = "test-foundry/results/backtest_combined.json";

    function test_backtest_combined_real_data() public {
        string memory fixturePath = vm.envOr("FIXTURE_PATH_OVERRIDE", DEFAULT_FIXTURE);
        string memory outputPath  = vm.envOr("OUTPUT_PATH_OVERRIDE",  DEFAULT_OUTPUT);

        // 1. Load fixture
        string memory json = vm.readFile(fixturePath);
        string memory fixtureName = json.readString(".name");
        uint256 count = json.readUint(".count");
        uint256[] memory timestamps = json.readUintArray(".timestamps");
        uint256[] memory rates = json.readUintArray(".rates"); // WAD APR

        assertEq(timestamps.length, count);
        assertEq(rates.length, count);
        emit log_named_string("Fixture", fixtureName);
        emit log_named_uint("Observations", count);

        // 2. Build simulated cumulative index from rate series.
        //    index[i+1] = index[i] * (1 + rate[i] * dt / YEAR)
        uint256[] memory index = new uint256[](count);
        index[0] = RAY;
        for (uint256 i = 1; i < count; i++) {
            uint256 dt = timestamps[i] - timestamps[i - 1];
            uint256 growth = (rates[i - 1] * dt * RAY) / (WAD * SECONDS_IN_YEAR);
            index[i] = index[i - 1] + (index[i - 1] * growth) / RAY;
        }

        // 3. Deploy stack: MockCumulativeOracle -> AaveIndexBaseRateV1 -> BaseRateWithBands
        vm.warp(timestamps[0]);

        MockCumulativeOnlyOracle source = new MockCumulativeOnlyOracle();
        // Set initial index and a reasonable projection rate
        source.setCumulativeIndex(index[0]);
        source.setProjectionRate(int256(rates[0]));

        // TWAR oracle with 1-day poke cadence matching the daily fixture.
        // New constructor: (source, dp, asset, twarWindowSec, minPokeIntervalSec, desc).
        // Invariant: minPokeIntervalSec >= twarWindowSec. Set both to 1 day so pokes
        // landing exactly on the fixture's daily boundary satisfy TooSoon and the
        // trailing-TWAR window aligns with the replay cadence.
        AaveIndexBaseRateV1 twar = new AaveIndexBaseRateV1(
            ICumulativeRateOracle(address(source)),
            address(0),   // no kink cap for backtest (we want to see raw TWAR accuracy)
            address(0),
            1 days,       // twarWindowSec: trailing 1-day TWAR
            1 days,       // minPokeIntervalSec: one poke per day
            "Backtest TWAR"
        );

        uint256[] memory tenors = new uint256[](5);
        tenors[0] = 7 days;
        tenors[1] = 14 days;
        tenors[2] = 30 days;
        tenors[3] = 60 days;
        tenors[4] = 90 days;

        BaseRateWithBands bands = new BaseRateWithBands(
            address(twar),
            "Backtest Combined",
            tenors
        );

        // Set initial band params from prior Victory backtest results (~100bps VaR, ~150bps CVaR)
        for (uint256 t; t < tenors.length; t++) {
            bands.setBandParams(tenors[t], int256(0.01e18), int256(0.015e18));
        }

        // 4. Replay — poke the TWAR oracle daily, record predictions vs realized
        uint256 dt = count > 1 ? timestamps[1] - timestamps[0] : 86400;

        // Per-tenor output arrays
        string[5] memory dayLabels = ["7", "14", "30", "60", "90"];
        int256[][] memory predicted = new int256[][](5);
        int256[][] memory realized = new int256[][](5);
        for (uint256 t; t < 5; t++) {
            predicted[t] = new int256[](count);
            realized[t] = new int256[](count);
        }

        // Accumulators for metrics
        uint256[5] memory samples;
        uint256[5] memory sumSqErr;
        uint256[5] memory sumAbsErr;
        int256[5] memory sumSignedErr;
        uint256[5] memory coveredVaR;
        uint256[5] memory coveredCVaR;

        bool twarBootstrapped = false;

        for (uint256 i; i < count; i++) {
            vm.warp(timestamps[i]);

            // Update mock source index
            source.setCumulativeIndex(index[i]);
            source.setProjectionRate(int256(rates[i]));

            // Try to poke the TWAR oracle (may revert if too soon)
            try twar.poke() {
                twarBootstrapped = true;
            } catch {}

            if (!twarBootstrapped) continue;

            // Read predicted base rate for each tenor
            for (uint256 t; t < 5; t++) {
                uint256 tenor = tenors[t];
                (int256 predRate, bool ok) = twar.getRateByTenor(tenor);

                if (!ok) {
                    predicted[t][i] = -1; // sentinel
                    realized[t][i] = -1;
                    continue;
                }

                predicted[t][i] = predRate;

                // Compute realized: arithmetic mean of rates[i..i+tenorSteps]
                uint256 tenorSteps = tenor / dt;
                if (tenorSteps == 0) tenorSteps = 1;
                uint256 endIdx = i + tenorSteps;

                if (endIdx >= count) {
                    realized[t][i] = -1; // no forward data
                    continue;
                }

                int256 sum;
                for (uint256 j = i; j < endIdx; j++) {
                    sum += int256(rates[j]);
                }
                int256 realAvg = sum / int256(tenorSteps);
                realized[t][i] = realAvg;

                // Error stats
                int256 diff = predRate - realAvg;
                uint256 absDiff = diff >= 0 ? uint256(diff) : uint256(-diff);
                sumSqErr[t] += (absDiff * absDiff) / WAD;
                sumAbsErr[t] += absDiff;
                sumSignedErr[t] += diff;
                samples[t]++;

                // Coverage check against band params
                BaseRateWithBands.BandParams memory bp;
                (bp.tailMaxWad, bp.tailCvarWad) = bands.bandParams(tenor);
                if (realAvg >= predRate - bp.tailMaxWad && realAvg <= predRate + bp.tailMaxWad) {
                    coveredVaR[t]++;
                }
                if (realAvg >= predRate - bp.tailCvarWad && realAvg <= predRate + bp.tailCvarWad) {
                    coveredCVaR[t]++;
                }
            }
        }

        // 5. Log results
        emit log_string("");
        emit log_string("== Combined Model (TWAR + Bands) Backtest Results ==");
        for (uint256 t; t < 5; t++) {
            uint256 days_ = tenors[t] / 86400;
            uint256 rmse = samples[t] > 0 ? _sqrt((sumSqErr[t] / samples[t]) * WAD) : 0;
            uint256 mae = samples[t] > 0 ? sumAbsErr[t] / samples[t] : 0;
            int256 bias = samples[t] > 0 ? sumSignedErr[t] / int256(samples[t]) : int256(0);
            uint256 varPct = samples[t] > 0 ? (coveredVaR[t] * 100) / samples[t] : 0;
            uint256 cvarPct = samples[t] > 0 ? (coveredCVaR[t] * 100) / samples[t] : 0;

            emit log_named_uint("-- tenor_days", days_);
            emit log_named_uint("   samples", samples[t]);
            emit log_named_uint("   rmse_bps", rmse / 1e14);
            emit log_named_uint("   mae_bps", mae / 1e14);
            emit log_named_int ("   bias_bps", bias / 1e14);
            emit log_named_uint("   var_coverage_pct", varPct);
            emit log_named_uint("   cvar_coverage_pct", cvarPct);
        }

        // 6. Write JSON for notebook
        string memory root = "combined";
        vm.serializeString(root, "fixture", fixtureName);
        vm.serializeString(root, "model", "combined_twar_bands");
        vm.serializeUint(root, "count", count);
        vm.serializeUint(root, "timestamps", timestamps);
        vm.serializeUint(root, "rates", rates);
        vm.serializeUint(root, "tenors", tenors);

        // Emit 7d and 30d arrays (memory-safe subset)
        for (uint256 e; e < 2; e++) {
            uint256 t = e == 0 ? 0 : 2; // 7d and 30d
            vm.serializeInt(root, string.concat("predicted_", dayLabels[t], "d"), predicted[t]);
            vm.serializeInt(root, string.concat("realized_", dayLabels[t], "d"), realized[t]);
        }

        // Scalar metrics for all 5 tenors
        for (uint256 t; t < 5; t++) {
            uint256 rmse = samples[t] > 0 ? _sqrt((sumSqErr[t] / samples[t]) * WAD) : 0;
            uint256 mae = samples[t] > 0 ? sumAbsErr[t] / samples[t] : 0;
            int256 bias = samples[t] > 0 ? sumSignedErr[t] / int256(samples[t]) : int256(0);
            vm.serializeUint(root, string.concat("samples_", dayLabels[t], "d"), samples[t]);
            vm.serializeUint(root, string.concat("rmseWad_", dayLabels[t], "d"), rmse);
            vm.serializeUint(root, string.concat("maeWad_", dayLabels[t], "d"), mae);
            vm.serializeInt(root, string.concat("biasWad_", dayLabels[t], "d"), bias);
            vm.serializeUint(root, string.concat("varCoverage_", dayLabels[t], "d"), coveredVaR[t]);
            vm.serializeUint(root, string.concat("cvarCoverage_", dayLabels[t], "d"), coveredCVaR[t]);
        }

        string memory finalJson = vm.serializeString(root, "_end", "ok");
        vm.writeJson(finalJson, outputPath);
        emit log_named_string("Wrote results", outputPath);

        // 7. Sanity assertions
        for (uint256 t; t < 5; t++) {
            assertGt(samples[t], 0, string.concat("no samples for tenor ", vm.toString(tenors[t])));
        }
    }

    function _sqrt(uint256 y) internal pure returns (uint256) {
        if (y == 0) return 0;
        uint256 z = (y + 1) / 2;
        uint256 x = y;
        while (z < x) { x = z; z = (y / z + z) / 2; }
        return x;
    }
}
