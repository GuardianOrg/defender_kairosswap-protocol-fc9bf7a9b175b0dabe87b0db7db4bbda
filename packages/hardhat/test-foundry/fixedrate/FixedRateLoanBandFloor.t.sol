// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import "../base/BaseTest.sol";

/// @notice The fixed-rate loan UI discloses a protection band. Its floor — a BUY_FIXED buyer liquidated
///         because the floating rate collapsed — only exists at leverage > 1: the buyer prefunds 1/L of the
///         full-term fixed leg (Liquidation.t.sol pins the unreachable L <= 1 case). Mainnet loan markets run at
///         L = 1.75–2, so this pins that the floor is real there.
contract FixedRateLoanBandFloorTest is BaseTest {
    uint256 internal constant T0 = 1_700_000_000;
    uint256 internal constant NOTIONAL = 100_000e6;

    bytes32 internal levered; // BUY_FIXED at L = 2

    function setUp() public override {
        vm.warp(T0);
        super.setUp();
        (levered, ) = swapCore.createMarket(
            address(referenceRateOracle),
            address(baseSwapRateOracle),
            address(floatingBaseSwapRateOracle),
            address(token),
            2e18,
            DEFAULT_SWAP_TERM,
            DEFAULT_UTIL_SLOPE,
            DEFAULT_KINK_UTIL,
            DEFAULT_MAX_KINK_FEE,
            true,
            DEFAULT_EARLY_EXIT_FEE,
            DEFAULT_LIQ_INCENTIVE,
            DEFAULT_NUM_BUCKETS,
            DEFAULT_BUCKET_INTERVAL,
            address(riskPremiumOracle),
            address(riskPremiumOracle),
            false,
            1,
            Types.RateConvention.Cumulative,
            0, // buyRateLimitWad
            false, // capEarlyExitGain
            address(0),
            0,
            type(uint256).max
        );
        _supplyCollateral(lp1, levered, 10_000_000e6);
    }

    /// @dev Floating collapses to 0 right after entry. The buyer's prefund covers ~T/L of the fixed leg,
    ///      so the position survives the first half of the term and is liquidatable after it.
    function test_buyerSideLiquidationIsReachableAtMainnetLeverage() public {
        bytes32 swapId = _buySwap(buyer1, levered, NOTIONAL);
        _setOracleRate(referenceRateOracle, 0);

        vm.warp(T0 + (DEFAULT_SWAP_TERM * 4) / 10); // 40% of the term: prefund still covers the fixed leg
        vm.expectRevert(Errors.E507.selector); // neither side liquidatable yet
        swapCore.liquidateSwap(swapId);

        vm.warp(T0 + (DEFAULT_SWAP_TERM * 9) / 10); // 90%: fixed accrued > prefund
        vm.prank(liquidator);
        swapCore.liquidateSwap(swapId);
        (, , , bool settled) = _getSwapState(swapId);
        assertTrue(settled, "buyer liquidated: the band has a floor at L = 2");
    }
}
