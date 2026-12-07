// SPDX-License-Identifier: MIT
pragma solidity >=0.8.0 <0.9.0;

import "forge-std/Test.sol";
import "forge-std/StdJson.sol";
import "../../contracts/dev/oracles/dev/lambdaBaseRate/FixedRatePricingOracleVictory.sol";
import "../../contracts/lib/SwapFormulas.sol";
import { FixedPointMathLib } from "solady/src/utils/FixedPointMathLib.sol";

// ── Reuse mocks from the unit test ──────────────────────────────────
contract BacktestMockAaveDataProvider {
    uint256 public borrowRateRay;
    uint256 public borrowIndexRay;

    constructor() {
        borrowRateRay = 0.05e27;
        borrowIndexRay = 1e27;
    }

    function setBorrowRate(uint256 _rateRay) external { borrowRateRay = _rateRay; }
    function setBorrowIndex(uint256 _indexRay) external { borrowIndexRay = _indexRay; }

    function getReserveData(address) external view returns (
        uint256, uint256, uint256, uint256, uint256,
        uint256, uint256, uint256, uint256, uint256,
        uint256, uint40
    ) {
        return (0, 0, 0, 0, 0, 0, borrowRateRay, 0, 0, 0, borrowIndexRay, uint40(block.timestamp));
    }
}

contract BacktestMockAaveIrmStrategy {
    uint256 public baseRateRay;
    uint256 public slope1Ray;

    constructor(uint256 _baseRay, uint256 _slope1Ray) {
        baseRateRay = _baseRay;
        slope1Ray = _slope1Ray;
    }

    function getBaseVariableBorrowRate() external view returns (uint256) { return baseRateRay; }
    function getVariableRateSlope1() external view returns (uint256) { return slope1Ray; }
    function getBaseVariableBorrowRate(address) external view returns (uint256) { return baseRateRay; }
    function getVariableRateSlope1(address) external view returns (uint256) { return slope1Ray; }
}

/**
 * @title FixedRatePricingOracleVictoryBacktestTest
 * @notice Historical-replay backtest of the Victory model. Reads a real Aave
 *         rate fixture, feeds it through MockAave -> Victory contract, lets
 *         the contract accumulate its own prediction errors, then measures
 *         VaR band coverage against realized rates.
 *
 * @dev The fixture contains supply-APY from DefiLlama. We treat it as the
 *      borrow APR for simplicity (both are valid rate series for model testing).
 *      The contract does all the math — we just check coverage.
 */
contract FixedRatePricingOracleVictoryBacktestTest is Test {
    using stdJson for string;

    uint256 constant WAD = 1e18;
    int256 constant WAD_INT = 1e18;
    uint256 constant RAY = 1e27;

    string constant DEFAULT_FIXTURE = "test-foundry/fixtures/backtest_aave_usdc_mainnet.json";
    string constant DEFAULT_OUTPUT  = "test-foundry/results/backtest_victory.json";

    address constant USDC = address(0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48);

    struct VictoryMetrics {
        uint256 tenorSeconds;
        uint256 totalSamples;
        uint256 coveredByVaR;      // realized inside [var05, var95]
        uint256 coveredByCVaR;     // realized inside [cvar05, cvar95]
        uint256 errorsAccumulated; // how many errors the contract settled
        uint256 sumSqError;        // for RMSE (WAD scale)
        uint256 sumAbsError;       // for MAE
        int256 sumSignedError;     // for bias
    }

    function test_backtest_victory_real_data() public {
        string memory fixturePath = vm.envOr("FIXTURE_PATH_OVERRIDE", DEFAULT_FIXTURE);
        string memory outputPath  = vm.envOr("OUTPUT_PATH_OVERRIDE",  DEFAULT_OUTPUT);

        // 1. Load fixture
        string memory json = vm.readFile(fixturePath);
        string memory fixtureName = json.readString(".name");
        uint256 count = json.readUint(".count");
        uint256[] memory timestamps = json.readUintArray(".timestamps");
        uint256[] memory rates = json.readUintArray(".rates");

        emit log_named_string("Fixture", fixtureName);
        emit log_named_uint("Observations", count);

        // 2. Deploy mocks + Victory contract
        vm.warp(timestamps[0]);

        BacktestMockAaveDataProvider dp = new BacktestMockAaveDataProvider();
        // IRM: base=2%, slope1=5% -> kink=7% (typical Aave USDC)
        BacktestMockAaveIrmStrategy irm = new BacktestMockAaveIrmStrategy(0.02e27, 0.05e27);

        uint256[] memory tenors = new uint256[](5);
        tenors[0] = 7 days;
        tenors[1] = 14 days;
        tenors[2] = 30 days;
        tenors[3] = 60 days;
        tenors[4] = 90 days;

        FixedRatePricingOracleVictory victory = new FixedRatePricingOracleVictory(
            address(dp),
            USDC,
            address(irm),
            "Backtest Victory",
            7 days,           // maxAgeSec (generous for backtest)
            tenors,
            10,               // minErrorObservations
            true              // returnAsApy
        );

        // Seed fallback params (conservative 100bps bands)
        for (uint256 i; i < tenors.length; i++) {
            victory.setFallbackErrorParams(tenors[i], int256(0.01e18), int256(0.015e18));
        }

        // 3. Build a simulated borrow index that compounds from the rate series.
        //    Each observation's rate is treated as an annualized APR. The index
        //    grows by rate * dt / YEAR between observations.
        uint256[] memory simulatedIndex = new uint256[](count);
        simulatedIndex[0] = 1e27; // start at 1.0 RAY
        for (uint256 i = 1; i < count; i++) {
            uint256 dt = timestamps[i] - timestamps[i - 1];
            // index_new = index_old * (1 + rate * dt / YEAR)
            // rate is in WAD, index in RAY
            uint256 rateWad = rates[i - 1];
            uint256 growth = (rateWad * dt * RAY) / (WAD * 31_536_000);
            simulatedIndex[i] = simulatedIndex[i - 1] + (simulatedIndex[i - 1] * growth) / RAY;
        }

        // 4. Replay: feed each observation through the contract
        //    Store per-observation predicted base_rate for later comparison
        int256[] memory predictedBaseRates = new int256[](count);

        for (uint256 i; i < count; i++) {
            vm.warp(timestamps[i]);

            // Set mock Aave state: rate in RAY, index from our simulation
            uint256 rateRay = (rates[i] * RAY) / WAD;
            dp.setBorrowRate(rateRay);
            dp.setBorrowIndex(simulatedIndex[i]);

            victory.poke();

            // Record the contract's base_rate prediction
            predictedBaseRates[i] = _computeBaseRate(int256(rates[i]), victory.rateAtKinkWad());
        }

        emit log_named_uint("Total pokes", count);

        // 5. For each tenor, compute:
        //    - The predicted fixed rate at each observation (what the swap buyer locks in)
        //    - The realized average rate over [obs, obs+tenor] (what floating actually paid)
        //    - Coverage: did realized fall inside the VaR/CVaR bands?
        //    - RMSE, MAE, bias of predicted vs realized
        //    Emit per-tenor parallel arrays for the notebook to chart.

        VictoryMetrics[5] memory metrics;
        uint256 dt = count > 1 ? timestamps[1] - timestamps[0] : 86400;

        // Per-tenor output arrays (parallel to timestamps)
        // We emit all 5 tenors — the notebook picks which to chart.
        int256[][] memory predictedPerTenor = new int256[][](5);
        int256[][] memory realizedPerTenor = new int256[][](5);
        int256[][] memory var05PerTenor = new int256[][](5);
        int256[][] memory var95PerTenor = new int256[][](5);
        int256[][] memory cvar05PerTenor = new int256[][](5);
        int256[][] memory cvar95PerTenor = new int256[][](5);

        for (uint256 t; t < 5; t++) {
            predictedPerTenor[t] = new int256[](count);
            realizedPerTenor[t] = new int256[](count);
            var05PerTenor[t] = new int256[](count);
            var95PerTenor[t] = new int256[](count);
            cvar05PerTenor[t] = new int256[](count);
            cvar95PerTenor[t] = new int256[](count);
        }

        // Get the end-of-replay VaR/CVaR spreads per tenor (stable after warmup)
        int256[5] memory varSpreads;
        int256[5] memory cvarSpreads;
        for (uint256 t; t < 5; t++) {
            (FixedRatePricingOracleVictory.QuoteBundle memory q, bool isValid) =
                victory.getQuoteBundle(tenors[t]);
            if (isValid) {
                varSpreads[t] = q.var95 - q.baseRate;     // symmetric half-width
                cvarSpreads[t] = q.cvar95 - q.baseRate;
            }
        }

        for (uint256 t; t < 5; t++) {
            uint256 tenor = tenors[t];
            metrics[t].tenorSeconds = tenor;
            metrics[t].errorsAccumulated = victory.getErrorCount(tenor);
            uint256 tenorSteps = tenor / dt;
            if (tenorSteps == 0) tenorSteps = 1;

            for (uint256 i; i < count; i++) {
                int256 predicted = predictedBaseRates[i];
                predictedPerTenor[t][i] = predicted;

                // Compute realized: arithmetic mean of rates[i..i+tenorSteps]
                // This is what the floating leg of a swap averages over the tenor.
                uint256 endIdx = i + tenorSteps;
                if (endIdx >= count) {
                    // Not enough forward data — sentinel
                    realizedPerTenor[t][i] = -1;
                    var05PerTenor[t][i] = 0;
                    var95PerTenor[t][i] = 0;
                    cvar05PerTenor[t][i] = 0;
                    cvar95PerTenor[t][i] = 0;
                    continue;
                }

                // Arithmetic mean of daily rates over the tenor window
                int256 sum;
                for (uint256 j = i; j < endIdx; j++) {
                    sum += int256(rates[j]);
                }
                int256 realizedAvg = sum / int256(tenorSteps);
                realizedPerTenor[t][i] = realizedAvg;

                // Bands centered on THIS observation's predicted rate
                var05PerTenor[t][i] = predicted - varSpreads[t];
                var95PerTenor[t][i] = predicted + varSpreads[t];
                cvar05PerTenor[t][i] = predicted - cvarSpreads[t];
                cvar95PerTenor[t][i] = predicted + cvarSpreads[t];

                // Coverage: is the realized average inside the bands?
                if (realizedAvg >= predicted - varSpreads[t] &&
                    realizedAvg <= predicted + varSpreads[t]) {
                    metrics[t].coveredByVaR++;
                }
                if (realizedAvg >= predicted - cvarSpreads[t] &&
                    realizedAvg <= predicted + cvarSpreads[t]) {
                    metrics[t].coveredByCVaR++;
                }

                // Error stats
                int256 diff = predicted - realizedAvg;
                uint256 absDiff = diff >= 0 ? uint256(diff) : uint256(-diff);
                metrics[t].sumSqError += (absDiff * absDiff) / WAD;
                metrics[t].sumAbsError += absDiff;
                metrics[t].sumSignedError += diff;
                metrics[t].totalSamples++;
            }
        }

        // 6. Log results
        _logMetrics(metrics, tenors);

        // 7. Write results JSON for notebook
        _writeResults(outputPath, fixtureName, count, timestamps, rates, tenors, metrics,
                      predictedPerTenor, realizedPerTenor,
                      var05PerTenor, var95PerTenor, cvar05PerTenor, cvar95PerTenor);

        // 8. Assert: at least some coverage data exists
        for (uint256 t; t < 5; t++) {
            assertGt(metrics[t].totalSamples, 0,
                string.concat("no samples for tenor ", vm.toString(tenors[t])));
        }
    }

    // ═══════════════════════════════════════════════════════════════

    function _computeBaseRate(int256 aprSpotWad, int256 rateAtKinkWad) internal pure returns (int256) {
        int256 cappedApr = aprSpotWad < rateAtKinkWad ? aprSpotWad : rateAtKinkWad;
        return FixedPointMathLib.expWad(cappedApr) - WAD_INT;
    }

    function _sqrt(uint256 y) internal pure returns (uint256) {
        if (y == 0) return 0;
        uint256 z = (y + 1) / 2;
        uint256 x = y;
        while (z < x) { x = z; z = (y / z + z) / 2; }
        return x;
    }

    function _logMetrics(VictoryMetrics[5] memory m, uint256[] memory tenors) internal {
        emit log_string("");
        emit log_string("== Victory Model Backtest Results ==");
        for (uint256 t; t < 5; t++) {
            uint256 days_ = tenors[t] / 86400;
            uint256 varCovPct = m[t].totalSamples > 0
                ? (m[t].coveredByVaR * 100) / m[t].totalSamples : 0;
            uint256 cvarCovPct = m[t].totalSamples > 0
                ? (m[t].coveredByCVaR * 100) / m[t].totalSamples : 0;
            uint256 rmse = m[t].totalSamples > 0
                ? _sqrt((m[t].sumSqError / m[t].totalSamples) * WAD) : 0;
            uint256 mae = m[t].totalSamples > 0
                ? m[t].sumAbsError / m[t].totalSamples : 0;
            int256 bias = m[t].totalSamples > 0
                ? m[t].sumSignedError / int256(m[t].totalSamples) : int256(0);
            emit log_named_uint("-- tenor_days", days_);
            emit log_named_uint("   samples", m[t].totalSamples);
            emit log_named_uint("   errors_accumulated", m[t].errorsAccumulated);
            emit log_named_uint("   rmse_bps", rmse / 1e14);
            emit log_named_uint("   mae_bps", mae / 1e14);
            emit log_named_int ("   bias_bps", bias / 1e14);
            emit log_named_uint("   var_coverage_pct", varCovPct);
            emit log_named_uint("   cvar_coverage_pct", cvarCovPct);
        }
    }

    function _writeResults(
        string memory outputPath,
        string memory fixtureName,
        uint256 count,
        uint256[] memory timestamps,
        uint256[] memory rates,
        uint256[] memory tenors,
        VictoryMetrics[5] memory metrics,
        int256[][] memory predictedPerTenor,
        int256[][] memory realizedPerTenor,
        int256[][] memory var05PerTenor,
        int256[][] memory var95PerTenor,
        int256[][] memory cvar05PerTenor,
        int256[][] memory cvar95PerTenor
    ) internal {
        string memory root = "victory";
        vm.serializeString(root, "fixture", fixtureName);
        vm.serializeString(root, "model", "victory");
        vm.serializeUint(root, "count", count);
        vm.serializeUint(root, "timestamps", timestamps);
        vm.serializeUint(root, "rates", rates);
        vm.serializeUint(root, "tenors", tenors);

        // Per-tenor parallel arrays: predicted fixed rate vs realized average rate.
        // Only emit arrays for 7d and 30d to stay within EVM memory limits.
        // All 5 tenors get scalar metrics below.
        string[5] memory dayLabels = ["7", "14", "30", "60", "90"];
        uint256[2] memory emitTenors = [uint256(0), uint256(2)]; // indices for 7d and 30d
        for (uint256 e; e < 2; e++) {
            uint256 t = emitTenors[e];
            vm.serializeInt(root,
                string.concat("predicted_", dayLabels[t], "d"), predictedPerTenor[t]);
            vm.serializeInt(root,
                string.concat("realized_", dayLabels[t], "d"), realizedPerTenor[t]);
            vm.serializeInt(root,
                string.concat("var05_", dayLabels[t], "d"), var05PerTenor[t]);
            vm.serializeInt(root,
                string.concat("var95_", dayLabels[t], "d"), var95PerTenor[t]);
            vm.serializeInt(root,
                string.concat("cvar05_", dayLabels[t], "d"), cvar05PerTenor[t]);
            vm.serializeInt(root,
                string.concat("cvar95_", dayLabels[t], "d"), cvar95PerTenor[t]);
        }
        for (uint256 t; t < 5; t++) {

            // Scalar metrics
            uint256 rmse = metrics[t].totalSamples > 0
                ? _sqrt((metrics[t].sumSqError / metrics[t].totalSamples) * WAD) : 0;
            vm.serializeUint(root,
                string.concat("samples_", dayLabels[t], "d"), metrics[t].totalSamples);
            vm.serializeUint(root,
                string.concat("rmseWad_", dayLabels[t], "d"), rmse);
            vm.serializeUint(root,
                string.concat("maeWad_", dayLabels[t], "d"),
                metrics[t].totalSamples > 0 ? metrics[t].sumAbsError / metrics[t].totalSamples : 0);
            vm.serializeInt(root,
                string.concat("biasWad_", dayLabels[t], "d"),
                metrics[t].totalSamples > 0 ? metrics[t].sumSignedError / int256(metrics[t].totalSamples) : int256(0));
            vm.serializeUint(root,
                string.concat("varCoverage_", dayLabels[t], "d"), metrics[t].coveredByVaR);
            vm.serializeUint(root,
                string.concat("cvarCoverage_", dayLabels[t], "d"), metrics[t].coveredByCVaR);
            vm.serializeUint(root,
                string.concat("errorsAccum_", dayLabels[t], "d"), metrics[t].errorsAccumulated);
        }

        string memory finalJson = vm.serializeString(root, "_end", "ok");
        vm.writeJson(finalJson, outputPath);
        emit log_named_string("Wrote Victory backtest results", outputPath);
    }
}
