// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import "../../../interfaces/ISwapCore.sol";
import "../../../interfaces/External.sol";
import "../../../lib/Utils.sol";
import "../../../lib/Errors.sol";
import { Types } from "../../../interfaces/Types.sol";

contract ImpliedBaseRate is Ownable2Step, ITenorRateOracle {
    uint256 private constant WAD = 1e18;

    ISwapCore public swapCore;
    bytes32 public correspondingMarketId;
    string public description;
    uint8 public constant decimals = 18;
    uint256 public maxAdjustmentImpliedBaseRate = 0.03e18; // 3% in WAD

    constructor(address _swapCore, bytes32 _correspondingMarketId) Ownable(msg.sender) {
        swapCore = ISwapCore(_swapCore);

        correspondingMarketId = _correspondingMarketId;
        Types.Market memory correspondingMarket = swapCore.markets(_correspondingMarketId);

        string memory refDesc = IRateOracle(correspondingMarket.referenceRateOracle).description();

        string memory rateTypeStr = correspondingMarket.rateType == Types.RateType.BUY_FIXED ? " Variable" : " Fixed";

        description = string(abi.encodePacked(refDesc, rateTypeStr, " IBR"));
    }

    function getRate() external view returns (int256 rate, bool isValid) {
        // This oracle provides implied base rates for swaps (can be negative)
        int256 impliedBaseRate = getBaseRate(correspondingMarketId, 0);
        return (impliedBaseRate, true);
    }

    /// @inheritdoc ITenorRateOracle
    function getRateByTenor(uint256 /* tenorSeconds */) external view returns (int256 rate, bool isValid) {
        // ImpliedBaseRate is tenor-agnostic: rate is derived from market liquidity imbalance
        int256 impliedRate = getBaseRate(correspondingMarketId, 0);
        return (impliedRate, true);
    }

    /// @inheritdoc ITenorRateOracle
    /// @dev ImpliedBaseRate is tenor-agnostic — every tenor returns the same imbalance-adjusted rate.
    function getRates(uint256[] calldata tenorSeconds)
        external view returns (int256[] memory rates, bool isValid)
    {
        int256 impliedRate = getBaseRate(correspondingMarketId, 0);
        rates = new int256[](tenorSeconds.length);
        for (uint256 i = 0; i < tenorSeconds.length; i++) {
            rates[i] = impliedRate;
        }
        return (rates, true);
    }

    /**
     * @notice Calculates the base rate for a swap based on market conditions and trade size
     * @dev This function orchestrates the base rate calculation by:
     *      1. Checking for direct oracle rates (returns immediately if available)
     *      2. Gathering market liquidity data from both fixed and variable markets
     *      3. Calculating the imbalance-adjusted rate
     *
     * @param crsMarketId The market ID of the corresponding market (fixed/variable pair)
     * @param tradeSize The size of the trade in the base token units
     * @return baseRate The calculated base rate for the swap (in WAD format, e.g., 0.05e18 = 5%), can be negative
     */
    function getBaseRate(bytes32 crsMarketId, uint256 tradeSize) public view returns (int256) {
        Types.Market memory market = swapCore.markets(crsMarketId);

        // Get reference rate and current market (can be negative)
        int256 referenceRate = Utils.getOracleRate(market.referenceRateOracle);
        bytes32 currentMarketId = market.correspondingMarketId;
        Types.Market memory currentMarket = swapCore.markets(currentMarketId);

        // Calculate available liquidity for both markets (uses absolute value of rate)
        uint256 correspondingAvailableLiquidity = SwapFormulas.calculateAvailableLiquidity(
            swapCore.totalLPAvailableCollateral(crsMarketId),
            referenceRate,
            market.swapTerm,
            market.leverageMultiplier
        );

        uint256 currentAvailableLiquidity = SwapFormulas.calculateAvailableLiquidity(
            swapCore.totalLPAvailableCollateral(currentMarketId),
            referenceRate,
            currentMarket.swapTerm,
            currentMarket.leverageMultiplier
        );

        // Determine which market is fixed vs variable and assign liquidity accordingly
        uint256 fixedLiquidity;
        uint256 variableLiquidity;

        if (currentMarket.rateType == Types.RateType.BUY_FIXED) {
            // Current market is fixed rate
            fixedLiquidity = currentAvailableLiquidity;
            variableLiquidity = correspondingAvailableLiquidity;
        } else {
            // Current market is variable rate
            fixedLiquidity = correspondingAvailableLiquidity;
            variableLiquidity = currentAvailableLiquidity;
        }

        // Calculate the imbalance-adjusted rate (can return negative)
        return
            _calculateImbalanceAdjustedRate(
                fixedLiquidity,
                variableLiquidity,
                currentMarket.rateType,
                tradeSize,
                referenceRate,
                maxAdjustmentImpliedBaseRate
            );
    }

    function setReferenceRate(int256 /* notUsedRate */) external onlyOwner {
        // Legacy no-op, retained for backward compatibility with crank scripts
    }

    function setMaxAdjustmentImpliedBaseRate(uint256 _newValue) external onlyOwner {
        maxAdjustmentImpliedBaseRate = _newValue;
    }

    function setCorrespondingMarketId(bytes32 _newMarketId) external onlyOwner {
        correspondingMarketId = _newMarketId;
    }

    /**
     * @notice Calculates base rate adjustment based on market liquidity imbalance
     * @dev This function implements the core logic for determining base rate adjustments
     *      based on the relative liquidity between fixed and variable rate markets.
     *
     *      The algorithm:
     *      - Calculate standardized ratio: fixedLiquidity / variableLiquidity
     *      - If ratio < 1: Fixed market is busier → rates rise (add adjustment)
     *      - If ratio > 1: Variable market is busier → rates fall (subtract adjustment)
     *      - If ratio = 1: Markets balanced → return reference rate
     *
     * @param fixedLiquidity Available liquidity in the fixed rate market (in WAD)
     * @param variableLiquidity Available liquidity in the variable rate market (in WAD)
     * @param currentMarketRateType The rate type of the current market (0 = fixed, 1 = variable)
     * @param tradeSize The size of the trade to apply as impact (in WAD)
     * @param referenceRate The reference rate from oracle (in WAD), can be negative
     * @param maxAdjustment Maximum allowed adjustment to prevent extreme rate swings (in WAD)
     * @return baseRate The calculated base rate with imbalance adjustment applied (in WAD), can be negative
     */
    function _calculateImbalanceAdjustedRate(
        uint256 fixedLiquidity,
        uint256 variableLiquidity,
        Types.RateType currentMarketRateType,
        uint256 tradeSize,
        int256 referenceRate,
        uint256 maxAdjustment
    ) internal pure returns (int256) {
        // Handle edge cases
        if (fixedLiquidity == 0 || variableLiquidity == 0) {
            return referenceRate;
        }

        // Apply trade impact to the correct market
        if (currentMarketRateType == Types.RateType.BUY_FIXED) {
            // Current market is fixed rate - reduce fixed liquidity
            if (tradeSize > fixedLiquidity) revert Errors.E702();
            fixedLiquidity -= tradeSize;
        } else {
            // Current market is variable rate - reduce variable liquidity
            if (tradeSize > variableLiquidity) revert Errors.E702();
            variableLiquidity -= tradeSize;
        }

        // Standardized ratio: fixedLiquidity / variableLiquidity
        uint256 standardizedRatio = (fixedLiquidity * WAD) / variableLiquidity;

        if (standardizedRatio < WAD) {
            // Fixed market busy (low liquidity) → expect rates to rise
            int256 adjustment = int256(((WAD - standardizedRatio) * maxAdjustment) / WAD);
            return referenceRate + adjustment;
        } else if (standardizedRatio > WAD) {
            // Variable market busy (low liquidity) → expect rates to fall
            uint256 rawAdjustment = ((standardizedRatio - WAD) * maxAdjustment) / WAD;

            // Cap adjustment at maxAdjustment
            if (rawAdjustment > maxAdjustment) {
                rawAdjustment = maxAdjustment;
            }

            // With signed rates, we can go negative - no floor needed
            return referenceRate - int256(rawAdjustment);
        } else {
            // Balanced markets
            return referenceRate;
        }
    }
}
