// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { IRateOracle } from "../../../../interfaces/External.sol";

abstract contract AbstractReferenceRate is IRateOracle {
    string public description;
    address public pool;

    constructor(address _pool, string memory _description) {
        require(_pool != address(0), "Pool is not set");
        description = _description;
        pool = _pool;
    }

    function decimals() external pure returns (uint8) {
        return 18;
    }

    function latestRoundData()
        public
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        // Chainlink-compatible surface: fail closed when the underlying source does not
        // exist, rather than reporting a fresh-timestamped phantom 0 that a Chainlink-style
        // consumer cannot tell apart from a genuine live 0% rate. Core protocol accounting
        // reads validity through getRate() (which never routes here); this guard protects
        // any external integrator that only reads latestRoundData().
        (uint256 rate, bool isValid) = _getRate(pool);
        require(isValid, "Reference source not valid");
        return (0, int256(rate), block.timestamp, block.timestamp, 0);
    }

    /// @dev Returns the source rate and whether the underlying source is a real,
    ///      created market/reserve. A child MUST return isValid=false (rather than a
    ///      phantom 0 rate) when the source does not exist, so getRate() can fail closed.
    function _getRate(address pool) internal view virtual returns (uint256 rate, bool isValid);

    function getTotalBorrow() external view virtual returns (uint256);

    function getRate() external view virtual returns (int256 rate, bool isValid) {
        (uint256 r, bool ok) = _getRate(pool);
        return (int256(r), ok);
    }

    function setReferenceRate(int256 newRate) external virtual {
        // Default implementation does nothing - can be overridden by child contracts
        // This is required by the IRateOracle interface
    }
}
