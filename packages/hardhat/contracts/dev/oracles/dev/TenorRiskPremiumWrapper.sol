// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import "../../../interfaces/External.sol";

/**
 * @title TenorRiskPremiumWrapper
 * @notice Thin wrapper that reads a specific tenor's risk rate from a RiskRateOracle
 *         and exposes it via IRateOracle.getRate() for SwapCore's riskPremiumOracle slot.
 *
 * @dev Immutable — no owner, no admin. Safe to deploy and forget.
 *      One wrapper per market, configured with the market's swap tenor.
 */
contract TenorRiskPremiumWrapper is IRateOracle {
    /// @notice The RiskRateOracle that stores per-tenor risk rates
    address public immutable riskRateOracle;

    /// @notice The tenor (in seconds) this wrapper reads from the RiskRateOracle
    uint256 public immutable tenorSeconds;

    /// @notice Human-readable description (e.g., "Aave USDC 30d Risk Premium")
    string public description;

    constructor(address _riskRateOracle, uint256 _tenorSeconds, string memory _description) {
        riskRateOracle = _riskRateOracle;
        tenorSeconds = _tenorSeconds;
        description = _description;
    }

    /// @notice Returns the risk rate for this wrapper's configured tenor
    function getRate() external view override returns (int256 rate, bool isValid) {
        return ITenorRateOracle(riskRateOracle).getRateByTenor(tenorSeconds);
    }

    /// @notice Returns 18 (WAD format)
    function decimals() external pure override returns (uint8) {
        return 18;
    }
}
