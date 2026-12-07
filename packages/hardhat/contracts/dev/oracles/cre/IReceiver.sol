// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import { IERC165 } from "@openzeppelin/contracts/utils/introspection/IERC165.sol";

/// @title IReceiver - receives keystone reports
/// @notice Implementations must support the IReceiver interface through ERC165.
/// @dev Copied from the Chainlink CRE consumer-contract guide
///      (docs.chain.link/cre/guides/workflow/using-evm-client/onchain-write/building-consumer-contracts),
///      importing OpenZeppelin's IERC165 in place of the guide's identical local copy.
interface IReceiver is IERC165 {
    /// @notice Handles incoming keystone reports.
    /// @dev If this function call reverts, it can be retried with a higher gas
    /// limit. The receiver is responsible for discarding stale reports.
    /// @param metadata Report's metadata.
    /// @param report Workflow report.
    function onReport(bytes calldata metadata, bytes calldata report) external;
}
