// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { AbstractReferenceRate } from "./AbstractReferenceRate.sol";

interface ICometLike {
    function getUtilization() external view returns (uint256);
    function getBorrowRate(uint256 utilization) external view returns (uint256);
    function totalBorrow() external view returns (uint256);
}

contract ReferenceRateCompound is AbstractReferenceRate {
    constructor(address _pool, string memory _description) AbstractReferenceRate(_pool, _description) {}

    function _getRate(address pool) internal view override returns (uint256 rate, bool isValid) {
        require(pool != address(0), "Pool is not set");

        // Unlike Morpho/Aave (one contract keyed by market/reserve id), each Compound III
        // Comet is its own deployment. There is no in-contract "uncreated market" to probe:
        // a misconfigured `pool` with no code reverts the staticcall (fails closed already),
        // so a successful read is treated as valid.
        uint256 utilization = ICometLike(pool).getUtilization();
        uint256 borrowRatePerSecondWad = ICometLike(pool).getBorrowRate(utilization);

        // Annualize the per-second rate, keeping 18-decimal WAD scale
        uint256 secondsPerYear = 365 days;
        uint256 annualRateWad = borrowRatePerSecondWad * secondsPerYear;
        return (annualRateWad, true);
    }

    function getTotalBorrow() external view override returns (uint256) {
        require(pool != address(0), "Pool is not set");

        uint256 totalBorrow_ = ICometLike(pool).totalBorrow();
        return totalBorrow_;
    }
}
