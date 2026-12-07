// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.34;

/// @notice Aave V3 variable debt token credit-delegation surface (`ICreditDelegationToken`).
interface ICreditDelegationToken {
    function approveDelegation(address delegatee, uint256 amount) external;

    function borrowAllowance(address fromUser, address toUser) external view returns (uint256);

    /// @dev EIP-712 `DelegationWithSig(address delegatee,uint256 value,uint256 nonce,uint256 deadline)`,
    ///      domain `(name(), "1", chainid, debtToken)`. Verified with `ecrecover` only (no ERC-1271).
    function delegationWithSig(
        address delegator,
        address delegatee,
        uint256 value,
        uint256 deadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}
