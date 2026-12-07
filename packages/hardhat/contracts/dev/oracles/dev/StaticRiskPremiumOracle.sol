// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { ERC165 } from "@openzeppelin/contracts/utils/introspection/ERC165.sol";
import "../../../interfaces/External.sol";

/**
 * @title StaticRiskPremiumOracle
 * @notice A simple oracle that returns a fixed risk premium value
 * @dev Used to add a static spread to swap rates. Advertises `IRateOracle` and
 *      `IOracleMetadata` via ERC-165 so it can sit downstream of an
 *      `UpgradableRateOracle` wrapper.
 */
contract StaticRiskPremiumOracle is IRateOracle, ERC165 {
    int256 private immutable _rate;
    uint8 private immutable _decimals;
    string public description;

    /**
     * @param rate The static risk premium value (e.g., 1e15 for 0.1% in 18 decimals)
     * @param decimals_ The number of decimals for the rate
     * @param description_ Human-readable description of this oracle
     */
    constructor(int256 rate, uint8 decimals_, string memory description_) {
        require(rate >= 0, "Risk premium cannot be negative");
        _rate = rate;
        _decimals = decimals_;
        description = description_;
    }

    function getRate() external view override returns (int256, bool) {
        return (_rate, true);
    }

    function decimals() external view override returns (uint8) {
        return _decimals;
    }

    function setReferenceRate(int256) external pure {
        // Static oracle does not support rate updates
        // This function is required by the IRateOracle interface but does nothing
    }

    /// @inheritdoc ERC165
    function supportsInterface(bytes4 interfaceId) public view virtual override(ERC165) returns (bool) {
        return interfaceId == type(IRateOracle).interfaceId
            || interfaceId == type(IOracleMetadata).interfaceId
            || super.supportsInterface(interfaceId);
    }
}
