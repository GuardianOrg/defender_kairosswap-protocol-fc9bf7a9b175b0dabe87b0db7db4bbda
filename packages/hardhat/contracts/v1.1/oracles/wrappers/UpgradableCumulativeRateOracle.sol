// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import "../../../interfaces/External.sol";
import "../../../oracles/wrappers/BaseUpgradableOracleWrapper.sol";

/**
 * @title UpgradableCumulativeRateOracle
 * @notice Upgradable wrapper around an `ICumulativeRateOracle`.
 *
 *         DEPLOYMENT POLICY (audit finding: upgradable wrappers must not front index
 *         reference rates): this wrapper must NOT be deployed in SwapCore's
 *         `referenceRateOracle` slot (`RateConvention.Cumulative` markets).
 *         `RateIndexLib` keys index history on the oracle address and records the
 *         downstream's ABSOLUTE index level, so repointing this wrapper's downstream
 *         would splice two unrelated accumulators under one history key: an upward
 *         level jump manufactures phantom floating accrual for every open swap, while
 *         a downward one is clamped to the old floor and silently freezes accrual.
 *         The emergency cutoff would also hard-revert every index update (E606),
 *         bricking settlement until the grace-period fallback terminates the market.
 *         Index reference rates are wired DIRECTLY to the first-party
 *         `oracles/cumulativeIndex` adapters. The contract is retained (audited, and still
 *         covered by the decimals-cache and interface-gate regressions) but all deploy tooling for it has been
 *         removed, and the `create-markets` task rejects the topology.
 *
 *         Required downstream interface: `ICumulativeRateOracle` (= `IOracleMetadata` +
 *         `getCumulativeIndex()`). The downstream must advertise both via ERC-165
 *         `supportsInterface`; the wrapper enforces this at construction, queue,
 *         and activate.
 *
 * @dev `getCumulativeIndex` is RAY-scaled (1e27) by convention; the wrapper does not
 *      transform the value.
 */
contract UpgradableCumulativeRateOracle is BaseUpgradableOracleWrapper, ICumulativeRateOracle {
    constructor(address _downstream, address _owner) BaseUpgradableOracleWrapper(_downstream, _owner) {}

    /// @inheritdoc ICumulativeRateOracle
    /// @dev When the emergency cutoff is engaged, returns `(0, false)` without
    ///      touching the downstream — a stable invalid response even if the
    ///      downstream has started reverting.
    function getCumulativeIndex()
        external
        view
        override
        returns (uint256 cumulativeIndex, bool isValid)
    {
        if (emergencyCutoff) return (0, false);
        return ICumulativeRateOracle(downstream).getCumulativeIndex();
    }

    function _requiredDownstreamInterfaceId() internal pure override returns (bytes4) {
        return type(ICumulativeRateOracle).interfaceId;
    }

    function _validateDownstreamHealth(address newDownstream) internal view override {
        try ICumulativeRateOracle(newDownstream).getCumulativeIndex() returns (uint256, bool ok) {
            if (!ok) revert DownstreamUnhealthy();
        } catch {
            revert DownstreamUnhealthy();
        }
    }

    function supportsInterface(bytes4 interfaceId)
        public
        view
        virtual
        override
        returns (bool)
    {
        return interfaceId == type(ICumulativeRateOracle).interfaceId
            || super.supportsInterface(interfaceId);
    }
}
