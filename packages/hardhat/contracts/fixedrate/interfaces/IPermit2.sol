// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.34;

/// @notice Minimal Uniswap Permit2 `ISignatureTransfer` surface (canonical deployment
///         0x000000000022D473030F116dDEE9F6B43aC78BA3 on every chain).
interface IPermit2 {
    struct TokenPermissions {
        address token;
        uint256 amount;
    }

    struct PermitTransferFrom {
        TokenPermissions permitted;
        uint256 nonce;
        uint256 deadline;
    }

    struct SignatureTransferDetails {
        address to;
        uint256 requestedAmount;
    }

    /// @dev Signed struct: `PermitTransferFrom(TokenPermissions permitted,address spender,uint256 nonce,uint256 deadline)`
    ///      with `spender == msg.sender`; unordered nonces.
    function permitTransferFrom(
        PermitTransferFrom calldata permit,
        SignatureTransferDetails calldata transferDetails,
        address owner,
        bytes calldata signature
    ) external;
}
