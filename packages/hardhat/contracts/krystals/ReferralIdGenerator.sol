// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

/**
 * @title ReferralIdGenerator
 * @notice Generates deterministic referral IDs from wallet addresses using keccak256 + base62 encoding
 * @dev Matches the JavaScript implementation in ShareWithFriendsBanner.tsx for on-chain verification
 */
contract ReferralIdGenerator {
    // Base62 character set (must match JavaScript: 0-9, a-z, A-Z)
    bytes constant BASE62_CHARS = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

    /**
     * @dev Generate referral ID from wallet address (matches JavaScript keccak256 + base62 implementation)
     * @param walletAddress The wallet address to generate ID from
     * @return referralId 8-character base62 encoded string
     */
    function generateReferralId(address walletAddress) public pure returns (string memory) {
        // Convert address to lowercase hex string (with 0x prefix)
        string memory addrStr = _toLowerHexString(walletAddress);

        // Hash the lowercase address string using keccak256
        bytes32 hash = keccak256(bytes(addrStr));

        // Take first 8 bytes (64 bits) from the hash
        uint64 num = uint64(uint256(hash) >> 192);

        // Convert to base62 (8 characters)
        return _toBase62(num, 8);
    }

    /**
     * @dev Verify that a referral ID matches a wallet address
     * @param walletAddress The wallet address to verify
     * @param referralId The referral ID to check
     * @return isValid True if the referral ID matches the wallet address
     */
    function verifyReferralId(address walletAddress, string memory referralId) public pure returns (bool) {
        return keccak256(bytes(generateReferralId(walletAddress))) == keccak256(bytes(referralId));
    }

    /**
     * @dev Convert a uint64 to base62 string with specified length
     * @param num The number to convert
     * @param length The desired string length (will pad with '0' if needed)
     * @return result Base62 encoded string
     */
    function _toBase62(uint64 num, uint8 length) internal pure returns (string memory) {
        bytes memory result = new bytes(length);

        // Convert to base62 from right to left
        for (uint8 i = 0; i < length; i++) {
            uint8 index = length - 1 - i;
            result[index] = BASE62_CHARS[num % 62];
            num = num / 62;
        }

        return string(result);
    }

    /**
     * @dev Convert address to lowercase hex string (e.g., "0xabcd...")
     * @param addr The address to convert
     * @return Lowercase hex string with 0x prefix
     */
    function _toLowerHexString(address addr) internal pure returns (string memory) {
        bytes memory addrBytes = abi.encodePacked(addr);
        bytes memory result = new bytes(42); // "0x" + 40 hex chars
        result[0] = "0";
        result[1] = "x";

        for (uint256 i = 0; i < 20; i++) {
            uint8 b = uint8(addrBytes[i]);
            result[2 + i * 2] = _toHexChar(b >> 4);
            result[3 + i * 2] = _toHexChar(b & 0x0f);
        }

        return string(result);
    }

    /**
     * @dev Convert a nibble (0-15) to lowercase hex character
     * @param nibble The nibble value (0-15)
     * @return Hex character ('0'-'9' or 'a'-'f')
     */
    function _toHexChar(uint8 nibble) internal pure returns (bytes1) {
        if (nibble < 10) {
            return bytes1(nibble + 48); // '0'-'9' (ASCII 48-57)
        }
        return bytes1(nibble + 87); // 'a'-'f' (ASCII 97-102)
    }
}
