// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import "forge-std/Test.sol";

// Selective imports so the file-level `Market`/`MarketParams` structs declared in
// ReferenceRateMorpho.sol do NOT clash with the identically-named structs declared
// in MockMorpho.sol — we only pull the contract from the former and the structs
// (which are ABI-identical) from the latter.
import { ReferenceRateMorpho } from "../../contracts/dev/oracles/dev/ReferenceRate/ReferenceRateMorpho.sol";
import { ReferenceRateAave } from "../../contracts/dev/oracles/dev/ReferenceRate/ReferenceRateAave.sol";
import { ReferenceRateCompound } from "../../contracts/dev/oracles/dev/ReferenceRate/ReferenceRateCompound.sol";
import { MockMorpho, MockIrm, Market, MarketParams } from "../../contracts/mocks/MockMorpho.sol";
import { MockAavePool } from "../../contracts/mocks/MockAavePool.sol";

/// @dev Minimal Compound III (Comet) stand-in for ReferenceRateCompound.
contract MockComet {
    uint256 public util;
    uint256 public ratePerSecond;

    function setRate(uint256 _util, uint256 _ratePerSecond) external {
        util = _util;
        ratePerSecond = _ratePerSecond;
    }

    function getUtilization() external view returns (uint256) {
        return util;
    }

    function getBorrowRate(uint256) external view returns (uint256) {
        return ratePerSecond;
    }

    function totalBorrow() external pure returns (uint256) {
        return 0;
    }
}

/// @notice Verifies that the dev reference-rate oracles fail closed — return
///         getRate() == (_, false) — when their underlying source market/reserve
///         does not exist, instead of reporting a phantom valid 0% rate.
contract ReferenceRateValidityTest is Test {
    uint256 internal constant RAY = 1e27;
    uint256 internal constant YEAR = 365 days;

    bytes32 internal constant MARKET_ID = bytes32(uint256(0xBEEF));
    address internal constant BORROW_TOKEN = address(0x1234567890123456789012345678901234567890);

    // ─────────────────────────── Morpho ───────────────────────────

    function _deployMorpho(MockMorpho morpho) internal returns (ReferenceRateMorpho) {
        return new ReferenceRateMorpho(address(morpho), "Morpho USDC borrow rate", MARKET_ID);
    }

    function _createdMarket(uint128 lastUpdate) internal pure returns (Market memory m) {
        m.lastUpdate = lastUpdate; // all other fields default to 0
    }

    function test_morpho_uncreatedMarket_failsClosed() public {
        MockMorpho morpho = new MockMorpho();
        ReferenceRateMorpho oracle = _deployMorpho(morpho);

        // Market was never created → lastUpdate == 0.
        (int256 rate, bool isValid) = oracle.getRate();
        assertEq(rate, 0, "uncreated market should report 0 rate");
        assertFalse(isValid, "uncreated market must be invalid");
    }

    function test_morpho_createdIdleMarket_validZeroRate() public {
        MockMorpho morpho = new MockMorpho();
        // Created market (lastUpdate != 0) with irm == address(0): a Morpho idle market.
        morpho.setMarket(MARKET_ID, _createdMarket(1));
        // marketParams left default → irm == address(0)
        ReferenceRateMorpho oracle = _deployMorpho(morpho);

        (int256 rate, bool isValid) = oracle.getRate();
        assertEq(rate, 0, "idle market accrues 0%");
        assertTrue(isValid, "created idle market is valid");
    }

    function test_morpho_createdWithIrm_validNonzeroRate() public {
        MockMorpho morpho = new MockMorpho();
        MockIrm irm = new MockIrm();
        uint256 ratePerSecond = 1e9; // arbitrary per-second WAD-ish rate
        irm.setBorrowRate(ratePerSecond);

        morpho.setMarket(MARKET_ID, _createdMarket(1));
        MarketParams memory params;
        params.irm = address(irm);
        morpho.setMarketParams(MARKET_ID, params);

        ReferenceRateMorpho oracle = _deployMorpho(morpho);

        (int256 rate, bool isValid) = oracle.getRate();
        assertEq(uint256(rate), ratePerSecond * YEAR, "annualized borrow rate");
        assertTrue(isValid, "created market with IRM is valid");

        // latestRoundData surfaces the same rate regardless of the validity channel.
        (, int256 answer, , , ) = oracle.latestRoundData();
        assertEq(answer, rate, "latestRoundData mirrors getRate rate");
    }

    function test_morpho_latestRoundData_uncreatedFailsClosed() public {
        MockMorpho morpho = new MockMorpho();
        ReferenceRateMorpho oracle = _deployMorpho(morpho);

        // The Chainlink-compat surface must fail closed for an invalid source rather
        // than reporting a fresh-timestamped phantom 0 that looks like a live 0% rate.
        vm.expectRevert("Reference source not valid");
        oracle.latestRoundData();
    }

    // ─────────────────────────── Aave ───────────────────────────

    function _deployAave(MockAavePool pool) internal returns (ReferenceRateAave) {
        return new ReferenceRateAave(address(pool), "Aave USDC borrow rate", BORROW_TOKEN);
    }

    function test_aave_unconfiguredReserve_failsClosed() public {
        MockAavePool pool = new MockAavePool();
        ReferenceRateAave oracle = _deployAave(pool);

        // Nothing set for BORROW_TOKEN → liquidityIndex == 0.
        (int256 rate, bool isValid) = oracle.getRate();
        assertEq(rate, 0, "unconfigured reserve should report 0 rate");
        assertFalse(isValid, "unconfigured reserve must be invalid");
    }

    function test_aave_configuredReserve_valid() public {
        MockAavePool pool = new MockAavePool();
        uint128 fivePctRay = uint128(5 * RAY / 100); // 5% in ray
        pool.setVariableBorrowRate(BORROW_TOKEN, fivePctRay); // also seeds liquidityIndex = RAY
        ReferenceRateAave oracle = _deployAave(pool);

        (int256 rate, bool isValid) = oracle.getRate();
        assertEq(uint256(rate), 5e16, "5% ray -> 5% wad");
        assertTrue(isValid, "configured reserve is valid");
    }

    function test_aave_configuredIdleReserve_validZeroRate() public {
        MockAavePool pool = new MockAavePool();
        // Configured (liquidityIndex seeded) but zero borrow rate: a genuine 0% idle reserve.
        pool.setLiquidityIndex(BORROW_TOKEN, RAY);
        ReferenceRateAave oracle = _deployAave(pool);

        (int256 rate, bool isValid) = oracle.getRate();
        assertEq(rate, 0, "idle reserve accrues 0%");
        assertTrue(isValid, "configured reserve with 0 rate is still valid");
    }

    // ─────────────────────────── Compound ───────────────────────────

    function test_compound_valid() public {
        MockComet comet = new MockComet();
        uint256 ratePerSecond = 2e9;
        comet.setRate(0.5e18, ratePerSecond);
        ReferenceRateCompound oracle = new ReferenceRateCompound(address(comet), "Compound USDC borrow rate");

        (int256 rate, bool isValid) = oracle.getRate();
        assertEq(uint256(rate), ratePerSecond * YEAR, "annualized borrow rate");
        assertTrue(isValid, "live Comet read is valid");
    }
}
