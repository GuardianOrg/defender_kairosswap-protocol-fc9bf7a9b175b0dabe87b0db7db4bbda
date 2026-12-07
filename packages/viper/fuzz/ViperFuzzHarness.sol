// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.34;

// Import paths assume this file lives at packages/hardhat/test-foundry/fuzz/
// after activation (see ../packages/viper/fuzz/README.md). It deliberately does
// NOT import forge-std — Echidna/Medusa drive it directly, no cheatcodes needed.
import "../../contracts/SwapCore.sol";
import "../../contracts/Admin.sol";
import "../../contracts/mocks/MockOracle.sol";
import "../../contracts/interfaces/Types.sol";
import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Minimal mintable 6-decimal token (USDC-like), same shape as BaseTest.TestERC20.
contract FuzzToken is ERC20 {
    constructor() ERC20("Fuzz USDC", "fUSDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @title ViperFuzzHarness
/// @notice Echidna/Medusa property-fuzzing harness for KairosSwap. The harness is
///         the single actor: it deploys the full stack in its constructor (mirroring
///         BaseTest), then exposes fuzzable action functions and `property_*`
///         invariants that must always hold. Counterexamples surface exactly the
///         solvency / accounting breaks the Viper invariant catalog encodes.
///
/// Run (after activation):
///   medusa fuzz --config medusa.json
///   echidna . --contract ViperFuzzHarness --config echidna.yaml
contract ViperFuzzHarness {
    uint256 internal constant MIN_SHARE_PRICE = 1e12;

    SwapCore public swapCore;
    Admin public admin;
    FuzzToken public token;
    MockOracle public referenceRateOracle;
    MockOracle public baseSwapRateOracle;
    MockOracle public riskPremiumOracle;

    bytes32 public fixedMarketId;
    bytes32 public floatingMarketId;

    bytes32[] internal swapIds;

    constructor() {
        admin = new Admin(address(0), 0, address(0), 0);
        swapCore = new SwapCore(address(admin));

        referenceRateOracle = new MockOracle();
        baseSwapRateOracle = new MockOracle();
        riskPremiumOracle = new MockOracle();
        referenceRateOracle.setValue(0.05e18); // 5% ref rate
        baseSwapRateOracle.setValue(0.05e18); // 5% base rate
        riskPremiumOracle.setValue(0.001e18); // 0.1% premium

        token = new FuzzToken();

        (fixedMarketId, floatingMarketId) = swapCore.createMarket(
            address(referenceRateOracle),
            address(baseSwapRateOracle), // fixedBaseSwapRateOracle
            address(baseSwapRateOracle), // floatingBaseSwapRateOracle
            address(token),
            0.95e18, // leverageMultiplier
            86400, // swapTerm (1 day)
            0.01e18, // utilFeeSlopeWad
            0.7e18, // kinkUtilization
            0.05e18, // maxKinkFeeWad
            true, // earlyExitAllowed
            0.01e18, // earlyExitFee
            0.05e18, // liquidationIncentive
            25, // numBuckets
            3600, // bucketInterval
            address(riskPremiumOracle), // fixed risk premium oracle
            address(riskPremiumOracle), // floating risk premium oracle
            false, // lpWhitelistEnabled
            1, // minCollateral
            Types.RateConvention.Cumulative,
            0, // buyRateLimitWad
            false, // capEarlyExitGain
            address(0), // expectedFeeToken
            0, // maxFeeAmount
            type(uint256).max // deadline
        );
    }

    // ── Helpers ────────────────────────────────────────────────────────
    function _market(uint256 seed) internal view returns (bytes32) {
        return seed % 2 == 0 ? fixedMarketId : floatingMarketId;
    }

    function _fund(uint256 amount) internal {
        token.mint(address(this), amount);
        token.approve(address(swapCore), amount);
    }

    // ── Fuzzable actions (the fuzzer calls these with random inputs) ─────
    function supply(uint256 amount, uint256 marketSeed) public {
        amount = 1e6 + (amount % 1_000_000e6);
        _fund(amount);
        try swapCore.supplyCollateral(_market(marketSeed), amount, address(this), 0) {} catch {}
    }

    function withdraw(uint256 marketSeed) public {
        try swapCore.withdrawCollateral(_market(marketSeed), type(uint256).max, address(this), address(this), 0, 0) {}
        catch {}
    }

    function buy(uint256 notional, uint256 marketSeed) public {
        notional = 100e6 + (notional % 100_000e6);
        _fund(notional); // generous: collateral+fees are a fraction of notional
        try swapCore.buySwap(_market(marketSeed), notional, address(this), type(int256).max, type(uint256).max, notional)
        returns (bytes32 id) {
            swapIds.push(id);
        } catch {}
    }

    function settle(uint256 seed) public {
        if (swapIds.length == 0) return;
        bytes32[] memory one = new bytes32[](1);
        one[0] = swapIds[seed % swapIds.length];
        try swapCore.makePayment(one) {} catch {}
    }

    function liquidate(uint256 seed) public {
        if (swapIds.length == 0) return;
        try swapCore.liquidateSwap(swapIds[seed % swapIds.length]) {} catch {}
    }

    function poke(uint256 marketSeed) public {
        try swapCore.updateMarketRateIndex(_market(marketSeed)) {} catch {}
    }

    function moveRefRate(uint256 v) public {
        // Bounded oracle move — exercises index/solvency invariants under drift.
        int256 rate = int256(0.01e18 + (v % 0.5e18));
        referenceRateOracle.setValue(rate);
    }

    // ── Invariants (must always hold; a false return is a counterexample) ─
    /// @notice INV-SETTLE-SOLVENCY: core balance covers the sum of pool principal.
    function property_solvency() public view returns (bool) {
        bytes32[] memory ids = swapCore.getAllMarketIds();
        uint256 sumCollateral;
        for (uint256 i = 0; i < ids.length; i++) {
            (, uint256 totalCollateral,) = swapCore.getPoolMetrics(ids[i]);
            sumCollateral += totalCollateral;
        }
        return token.balanceOf(address(swapCore)) >= sumCollateral;
    }

    /// @notice INV-POOL-LOCKED-LE-TOTAL: locked collateral never exceeds total.
    function property_lockedLeTotal() public view returns (bool) {
        bytes32[] memory ids = swapCore.getAllMarketIds();
        for (uint256 i = 0; i < ids.length; i++) {
            (, uint256 totalCollateral, uint256 locked) = swapCore.getPoolMetrics(ids[i]);
            if (locked > totalCollateral) return false;
        }
        return true;
    }

    /// @notice INV-SHARE-PRICE-FLOOR: share price never drops below MIN_SHARE_PRICE.
    function property_sharePriceFloor() public view returns (bool) {
        bytes32[] memory ids = swapCore.getAllMarketIds();
        for (uint256 i = 0; i < ids.length; i++) {
            (uint256 totalShares,,) = swapCore.getPoolMetrics(ids[i]);
            if (totalShares > 0 && swapCore.getPoolSharePrice(ids[i]) < MIN_SHARE_PRICE) return false;
        }
        return true;
    }
}
