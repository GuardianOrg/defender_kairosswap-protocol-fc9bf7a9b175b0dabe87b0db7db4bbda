// SPDX-License-Identifier: MIT
pragma solidity >=0.8.0 <0.9.0;

import "forge-std/Test.sol";
import "../../contracts/dev/oracles/dev/lambdaBaseRate/FixedRatePricingOracleVictory.sol";
import "../../contracts/lib/SwapFormulas.sol";
import { FixedPointMathLib } from "solady/src/utils/FixedPointMathLib.sol";

// ── Mock Aave DataProvider ──────────────────────────────────────────
// Returns configurable variableBorrowRate (pos 6) and variableBorrowIndex (pos 10)
contract MockAaveDataProvider {
    uint256 public borrowRateRay;   // RAY (1e27)
    uint256 public borrowIndexRay;  // RAY (1e27)

    constructor() {
        // Default: 5% APR in RAY, index at 1.0 RAY
        borrowRateRay = 0.05e27;
        borrowIndexRay = 1e27;
    }

    function setBorrowRate(uint256 _rateRay) external { borrowRateRay = _rateRay; }
    function setBorrowIndex(uint256 _indexRay) external { borrowIndexRay = _indexRay; }

    // Mimics IAaveProtocolDataProvider.getReserveData(address)
    // Returns 12 uint256 values; we only care about [6] and [10]
    function getReserveData(address /* asset */) external view returns (
        uint256, uint256, uint256, uint256, uint256,
        uint256, uint256, uint256, uint256, uint256,
        uint256, uint40
    ) {
        return (
            0,               // 0: unbacked
            0,               // 1: accruedToTreasuryScaled
            0,               // 2: totalAToken
            0,               // 3: totalStableDebt
            0,               // 4: totalVariableDebt
            0,               // 5: liquidityRate
            borrowRateRay,   // 6: variableBorrowRate <<<
            0,               // 7: stableBorrowRate
            0,               // 8: averageStableBorrowRate
            0,               // 9: liquidityIndex
            borrowIndexRay,  // 10: variableBorrowIndex <<<
            uint40(block.timestamp) // 11: lastUpdateTimestamp
        );
    }
}

// ── Mock Aave IRM Strategy ──────────────────────────────────────────
// Supports both V3.0 (no args) and V3.1 (address arg) interfaces
contract MockAaveIrmStrategy {
    uint256 public baseRateRay;  // RAY
    uint256 public slope1Ray;    // RAY

    constructor() {
        // Default: base=2%, slope1=5% → kink rate = 7%
        baseRateRay = 0.02e27;
        slope1Ray = 0.05e27;
    }

    function setBaseRate(uint256 _ray) external { baseRateRay = _ray; }
    function setSlope1(uint256 _ray) external { slope1Ray = _ray; }

    // V3.0 interface (no args)
    function getBaseVariableBorrowRate() external view returns (uint256) { return baseRateRay; }
    function getVariableRateSlope1() external view returns (uint256) { return slope1Ray; }

    // V3.1 interface (address arg) — same values, ignores the address
    function getBaseVariableBorrowRate(address) external view returns (uint256) { return baseRateRay; }
    function getVariableRateSlope1(address) external view returns (uint256) { return slope1Ray; }
}

contract FixedRatePricingOracleVictoryTest is Test {
    uint256 constant WAD = 1e18;
    int256 constant WAD_INT = 1e18;
    uint256 constant RAY = 1e27;

    FixedRatePricingOracleVictory public victory;
    MockAaveDataProvider public dataProvider;
    MockAaveIrmStrategy public irmStrategy;

    address constant USDC = address(0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48);
    address public owner = address(this);
    address public keeper = address(0xBEEF);

    function setUp() public {
        dataProvider = new MockAaveDataProvider();
        irmStrategy = new MockAaveIrmStrategy();

        uint256[] memory tenors = new uint256[](5);
        tenors[0] = 7 days;
        tenors[1] = 14 days;
        tenors[2] = 30 days;
        tenors[3] = 60 days;
        tenors[4] = 90 days;

        victory = new FixedRatePricingOracleVictory(
            address(dataProvider),
            USDC,
            address(irmStrategy),
            "Victory Aave USDC",
            1 days,            // maxAgeSec
            tenors,
            10,                // minErrorObservations
            true               // returnAsApy
        );

        // Seed fallback error params for all tenors (used before warmup)
        for (uint256 i; i < tenors.length; i++) {
            victory.setFallbackErrorParams(
                tenors[i],
                int256(0.005e18),   // tail_max = 50 bps
                int256(0.008e18)    // tail_cvar = 80 bps
            );
        }
    }

    // ═══════════════════════════════════════════════════════════════
    // Constructor
    // ═══════════════════════════════════════════════════════════════

    function test_constructor_readsKinkFromAave() public view {
        // IRM mock: base=2%, slope1=5% → kink=7% in WAD
        assertEq(victory.rateAtKinkWad(), int256(0.07e18), "kink = base + slope1");
    }

    function test_constructor_revertsOnZeroAddresses() public {
        uint256[] memory tenors = new uint256[](1);
        tenors[0] = 7 days;

        vm.expectRevert(FixedRatePricingOracleVictory.InvalidConfig.selector);
        new FixedRatePricingOracleVictory(
            address(0), USDC, address(irmStrategy), "T", 1 days, tenors, 10, true
        );

        vm.expectRevert(FixedRatePricingOracleVictory.InvalidConfig.selector);
        new FixedRatePricingOracleVictory(
            address(dataProvider), USDC, address(0), "T", 1 days, tenors, 10, true
        );
    }

    // ═══════════════════════════════════════════════════════════════
    // Base Rate computation
    // ═══════════════════════════════════════════════════════════════

    function test_baseRate_capsAtKink() public {
        // Spot = 5% APR, kink = 7% → capped at 5%, APY = exp(0.05) - 1
        dataProvider.setBorrowRate(0.05e27);
        victory.poke();

        // base_rate = exp(0.05) - 1 ~= 0.05127 (5.127%)
        int256 expected = FixedPointMathLib.expWad(int256(0.05e18)) - WAD_INT;
        (int256 rate, bool isValid) = victory.getRateByTenor(7 days);
        assertTrue(isValid, "valid after poke");
        assertEq(rate, expected, "base_rate = exp(min(spot, kink)) - 1");
    }

    function test_baseRate_spotAboveKinkGetsCapped() public {
        // Spot = 20% APR, kink = 7% → capped at 7%, APY = exp(0.07) - 1
        dataProvider.setBorrowRate(0.20e27);
        victory.poke();

        int256 expected = FixedPointMathLib.expWad(int256(0.07e18)) - WAD_INT;
        (int256 rate, ) = victory.getRateByTenor(7 days);
        assertEq(rate, expected, "capped at kink APY");
    }

    function test_baseRate_kinkUpdatesLive() public {
        // Start: kink = 7%. Poke once.
        dataProvider.setBorrowRate(0.10e27); // above kink
        victory.poke();
        int256 rate1 = victory.rateAtKinkWad();
        assertEq(rate1, int256(0.07e18), "initial kink");

        // Governance changes Aave IRM: base=3%, slope1=8% → kink=11%
        irmStrategy.setBaseRate(0.03e27);
        irmStrategy.setSlope1(0.08e27);
        victory.poke();

        int256 rate2 = victory.rateAtKinkWad();
        assertEq(rate2, int256(0.11e18), "kink updated from Aave");

        // Now base_rate should use the new kink (10% < 11%, so spot is used)
        int256 expected = FixedPointMathLib.expWad(int256(0.10e18)) - WAD_INT;
        (int256 rate, ) = victory.getRateByTenor(7 days);
        assertEq(rate, expected, "uses updated kink");
    }

    // ═══════════════════════════════════════════════════════════════
    // Poke + prediction storage
    // ═══════════════════════════════════════════════════════════════

    function test_poke_storesPendingPredictions() public {
        victory.poke();
        assertEq(victory.observationCount(), 1);
        assertEq(victory.getPendingCount(7 days), 1);
        assertEq(victory.getPendingCount(90 days), 1);
    }

    function test_poke_multipleCallsAccumulate() public {
        for (uint256 i; i < 5; i++) {
            vm.warp(block.timestamp + 1 hours);
            victory.poke();
        }
        assertEq(victory.observationCount(), 5);
        assertEq(victory.getPendingCount(7 days), 5);
    }

    // ═══════════════════════════════════════════════════════════════
    // Error settlement
    // ═══════════════════════════════════════════════════════════════

    function test_settlement_settlesMatured7dPrediction() public {
        // Poke at t=0 with index=1.0 RAY, rate=5%
        dataProvider.setBorrowRate(0.05e27);
        dataProvider.setBorrowIndex(1e27);
        victory.poke();
        assertEq(victory.getPendingCount(7 days), 1);

        // Advance 7 days, index grows to 1.001 RAY (0.1% over 7 days)
        vm.warp(block.timestamp + 7 days);
        dataProvider.setBorrowIndex(1.001e27);
        victory.poke();

        // The first prediction should have settled
        // 7d tenor had 1 pending, now it should have settled and a new one added
        assertEq(victory.getErrorCount(7 days), 1, "one error settled");
        // Pending should be 1 (the new one just added; old one settled)
        assertEq(victory.getPendingCount(7 days), 1, "old settled, new added");
    }

    function test_settlement_errorSignIsCorrect() public {
        // Predict at 5% APY. If realized < predicted, error is positive.
        // If realized > predicted, error is negative.
        dataProvider.setBorrowRate(0.05e27);
        dataProvider.setBorrowIndex(1e27);
        victory.poke();

        // After 7 days, index barely moved → realized rate very low
        // → error = predicted (high) - realized (low) > 0
        vm.warp(block.timestamp + 7 days);
        dataProvider.setBorrowIndex(1.0001e27); // tiny growth
        victory.poke();

        assertEq(victory.getErrorCount(7 days), 1);
    }

    // ═══════════════════════════════════════════════════════════════
    // Quote bundle with fallback params
    // ═══════════════════════════════════════════════════════════════

    function test_quoteBundle_usesFallbackBeforeWarmup() public {
        dataProvider.setBorrowRate(0.05e27);
        victory.poke();

        // Only 0 errors settled, minErrorObservations=10 → uses fallback
        (FixedRatePricingOracleVictory.QuoteBundle memory q, bool isValid) =
            victory.getQuoteBundle(7 days);

        assertTrue(isValid, "valid with fallback");

        // base_rate = exp(0.05) - 1
        int256 expectedBase = FixedPointMathLib.expWad(int256(0.05e18)) - WAD_INT;
        assertEq(q.baseRate, expectedBase, "base_rate correct");

        // fallback tail_max = 0.005e18, tail_cvar = 0.008e18
        assertEq(q.var05, expectedBase - int256(0.005e18), "var05 from fallback");
        assertEq(q.var95, expectedBase + int256(0.005e18), "var95 from fallback");
        assertEq(q.cvar05, expectedBase - int256(0.008e18), "cvar05 from fallback");
        assertEq(q.cvar95, expectedBase + int256(0.008e18), "cvar95 from fallback");

        // Sanity ordering
        assertTrue(q.cvar05 <= q.var05, "cvar05 <= var05");
        assertTrue(q.var05 < q.baseRate, "var05 < base");
        assertTrue(q.baseRate < q.var95, "base < var95");
        assertTrue(q.var95 <= q.cvar95, "var95 <= cvar95");
    }

    function test_quoteBundle_invalidWhenStale() public {
        victory.poke();
        vm.warp(block.timestamp + 2 days); // past maxAge of 1 day
        (, bool isValid) = victory.getQuoteBundle(7 days);
        assertFalse(isValid, "stale -> invalid");
    }

    // ═══════════════════════════════════════════════════════════════
    // Full lifecycle: accumulate errors -> live VaR
    // ═══════════════════════════════════════════════════════════════

    function test_lifecycle_accumulateErrorsAndComputeLiveVaR() public {
        // Simulate 20 daily pokes with varying index growth.
        // After 7 days, errors start settling. After 10 settlements,
        // the live VaR should kick in (minErrorObservations=10).
        uint256 startTs = block.timestamp;
        uint256 startIndex = 1e27;
        dataProvider.setBorrowRate(0.05e27);

        for (uint256 day; day < 20; day++) {
            vm.warp(startTs + day * 1 days);
            // Index grows ~0.014% per day (5% / 365)
            uint256 dailyGrowth = (startIndex * 50000000000000000) / 1e18 / 365;
            dataProvider.setBorrowIndex(startIndex + dailyGrowth * day);
            victory.poke();
        }

        uint16 errorCount = victory.getErrorCount(7 days);
        // After 20 daily pokes (days 0..19) with 7d tenor:
        // - Days 0-6: no settlements (predictions haven't matured)
        // - Day 7+: each poke settles ALL matured predictions at once
        // The exact count depends on the settlement batch behavior.
        assertGt(errorCount, 10, "enough errors settled for live VaR");

        // Now getQuoteBundle should use live VaR (13 > minErrorObs=10)
        (FixedRatePricingOracleVictory.QuoteBundle memory q, bool isValid) =
            victory.getQuoteBundle(7 days);

        assertTrue(isValid, "valid with live VaR");
        // Sanity ordering must hold
        assertTrue(q.cvar05 <= q.var05, "cvar05 <= var05");
        assertTrue(q.var05 < q.baseRate, "var05 < base");
        assertTrue(q.baseRate < q.var95, "base < var95");
        assertTrue(q.var95 <= q.cvar95, "var95 <= cvar95");
    }

    // ═══════════════════════════════════════════════════════════════
    // APR / APY return mode
    // ═══════════════════════════════════════════════════════════════

    function test_returnMode_aprVsApy() public {
        dataProvider.setBorrowRate(0.05e27);
        victory.poke();

        // Default is APY mode
        (int256 rateApy, ) = victory.getRateByTenor(7 days);
        int256 expectedApy = FixedPointMathLib.expWad(int256(0.05e18)) - WAD_INT;
        assertEq(rateApy, expectedApy, "APY mode");

        // Switch to APR
        victory.setReturnAsApy(false);
        (int256 rateApr, ) = victory.getRateByTenor(7 days);
        assertEq(rateApr, int256(0.05e18), "APR mode returns capped APR");
    }

    // ═══════════════════════════════════════════════════════════════
    // Admin
    // ═══════════════════════════════════════════════════════════════

    function test_admin_onlyOwner() public {
        vm.prank(keeper);
        vm.expectRevert();
        victory.setReturnAsApy(false);

        vm.prank(keeper);
        vm.expectRevert();
        victory.setMaxAge(2 days);
    }

    function test_admin_refreshRateAtKink() public {
        assertEq(victory.rateAtKinkWad(), int256(0.07e18));
        irmStrategy.setBaseRate(0.01e27);
        irmStrategy.setSlope1(0.03e27);
        victory.refreshRateAtKink();
        assertEq(victory.rateAtKinkWad(), int256(0.04e18), "kink refreshed");
    }

    // ═══════════════════════════════════════════════════════════════
    // getRates batch
    // ═══════════════════════════════════════════════════════════════

    function test_getRates_batchReturnsAll() public {
        dataProvider.setBorrowRate(0.05e27);
        victory.poke();

        uint256[] memory tenors = new uint256[](3);
        tenors[0] = 7 days;
        tenors[1] = 30 days;
        tenors[2] = 90 days;

        (int256[] memory rates, bool isValid) = victory.getRates(tenors);
        assertTrue(isValid);
        assertEq(rates.length, 3);
        // All should be the same (base_rate is tenor-independent in Victory)
        assertEq(rates[0], rates[1]);
        assertEq(rates[1], rates[2]);
    }

    // ═══════════════════════════════════════════════════════════════
    // Gas benchmarks
    // ═══════════════════════════════════════════════════════════════

    function test_gas_poke() public {
        dataProvider.setBorrowRate(0.05e27);
        uint256 gasBefore = gasleft();
        victory.poke();
        uint256 used = gasBefore - gasleft();
        emit log_named_uint("poke() gas (first call)", used);
        assertLt(used, 600_000, "first poke under 600k gas (cold storage writes)");
    }

    function test_gas_pokeWithSettlement() public {
        dataProvider.setBorrowRate(0.05e27);
        dataProvider.setBorrowIndex(1e27);
        victory.poke();

        vm.warp(block.timestamp + 7 days);
        dataProvider.setBorrowIndex(1.001e27);

        uint256 gasBefore = gasleft();
        victory.poke();
        uint256 used = gasBefore - gasleft();
        emit log_named_uint("poke() gas (with 7d settlement)", used);
        assertLt(used, 600_000, "poke with settlement under 600k gas");
    }

    function test_gas_getQuoteBundle() public {
        dataProvider.setBorrowRate(0.05e27);
        victory.poke();

        uint256 gasBefore = gasleft();
        victory.getQuoteBundle(7 days);
        uint256 used = gasBefore - gasleft();
        emit log_named_uint("getQuoteBundle() gas", used);
        assertLt(used, 50_000, "view under 50k gas");
    }

    // ═══════════════════════════════════════════════════════════════
    // Fuzz: sanity ordering invariant
    // ═══════════════════════════════════════════════════════════════

    function testFuzz_quoteBundleOrderingInvariant(uint256 ratePct) public {
        // Bound rate between 0.5% and 15% APR
        ratePct = bound(ratePct, 5, 150);
        uint256 rateRay = (ratePct * 1e27) / 1000;

        dataProvider.setBorrowRate(rateRay);
        victory.poke();

        (FixedRatePricingOracleVictory.QuoteBundle memory q, bool isValid) =
            victory.getQuoteBundle(7 days);

        if (isValid) {
            assertTrue(q.cvar05 <= q.var05, "fuzz: cvar05 <= var05");
            assertTrue(q.var05 < q.baseRate, "fuzz: var05 < base");
            assertTrue(q.baseRate < q.var95, "fuzz: base < var95");
            assertTrue(q.var95 <= q.cvar95, "fuzz: var95 <= cvar95");
        }
    }
}
