// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.34;

/**
 * @title IVaultV2Factory
 * @notice Interface for Morpho Vault V2 Factory
 * @dev Used to create new Vault V2 instances
 */
interface IVaultV2Factory {
    /// @notice Creates a new VaultV2 instance
    /// @param owner The initial owner of the vault
    /// @param asset The underlying asset token
    /// @param salt Salt for deterministic CREATE2 deployment
    /// @return vault The address of the newly created vault
    function createVaultV2(address owner, address asset, bytes32 salt) external returns (address vault);

    /// @notice Check if an address is a vault created by this factory
    function isVaultV2(address vault) external view returns (bool);
}
