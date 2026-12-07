// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Types } from "../../interfaces/Types.sol";

/**
 * @title Whitelist
 * @notice Whitelist for buyers and LPs
 */
contract Whitelist is Ownable {
    mapping(address => bool) public buyerWhitelist;
    mapping(address => bool) public lpWhitelist;
    mapping(address => bool) public creatorWhitelist;

    // Arrays to track all whitelisted addresses
    address[] public buyerWhitelistAddresses;
    address[] public lpWhitelistAddresses;
    address[] public creatorWhitelistAddresses;

    bool public buyerWhitelistEnabled;
    bool public lpWhitelistEnabled;
    bool public creatorWhitelistEnabled;

    constructor() Ownable(msg.sender) {
        buyerWhitelist[msg.sender] = true;
        lpWhitelist[msg.sender] = true;
        creatorWhitelist[msg.sender] = true;

        // Add owner to all address arrays
        buyerWhitelistAddresses.push(msg.sender);
        lpWhitelistAddresses.push(msg.sender);
        creatorWhitelistAddresses.push(msg.sender);

        buyerWhitelistEnabled = false;
        lpWhitelistEnabled = false;
        creatorWhitelistEnabled = true;
    }

    function getLPWhitelist() external view returns (address[] memory) {
        return lpWhitelistAddresses;
    }

    function getBuyerWhitelist() external view returns (address[] memory) {
        return buyerWhitelistAddresses;
    }

    function getCreatorWhitelist() external view returns (address[] memory) {
        return creatorWhitelistAddresses;
    }

    function setCreatorWhitelistEnabled(bool enabled) external onlyOwner {
        creatorWhitelistEnabled = enabled;
    }

    function setBuyerWhitelistEnabled(bool enabled) external onlyOwner {
        buyerWhitelistEnabled = enabled;
    }

    function setLpWhitelistEnabled(bool enabled) external onlyOwner {
        lpWhitelistEnabled = enabled;
    }

    function addToWhitelist(address account, bool canLP) external onlyOwner {
        if (!buyerWhitelist[account]) {
            buyerWhitelist[account] = true;
            buyerWhitelistAddresses.push(account);
        }
        if (canLP && !lpWhitelist[account]) {
            lpWhitelist[account] = true;
            lpWhitelistAddresses.push(account);
        }
    }

    function addToCreatorWhitelist(address account) external onlyOwner {
        if (!creatorWhitelist[account]) {
            creatorWhitelist[account] = true;
            creatorWhitelistAddresses.push(account);
        }
    }

    function batchAddToWhitelist(address[] calldata accounts, bool canLP) external onlyOwner {
        for (uint256 i = 0; i < accounts.length; i++) {
            if (!buyerWhitelist[accounts[i]]) {
                buyerWhitelist[accounts[i]] = true;
                buyerWhitelistAddresses.push(accounts[i]);
            }
            if (canLP && !lpWhitelist[accounts[i]]) {
                lpWhitelist[accounts[i]] = true;
                lpWhitelistAddresses.push(accounts[i]);
            }
        }
    }

    function removeFromWhitelist(address account) external onlyOwner {
        buyerWhitelist[account] = false;
        lpWhitelist[account] = false;

        // Remove from buyer whitelist array
        _removeFromArray(buyerWhitelistAddresses, account);
        // Remove from LP whitelist array
        _removeFromArray(lpWhitelistAddresses, account);
    }

    function _removeFromArray(address[] storage array, address account) internal {
        for (uint256 i = 0; i < array.length; i++) {
            if (array[i] == account) {
                // Move the last element to the current position
                array[i] = array[array.length - 1];
                // Remove the last element
                array.pop();
                break;
            }
        }
    }

    function isWhitelisted(address account, Types.MarketRole role) external view returns (bool) {
        if (role == Types.MarketRole.LP) {
            if (lpWhitelistEnabled) {
                return lpWhitelist[account];
            }
            return true;
        }
        if (role == Types.MarketRole.Buyer) {
            if (buyerWhitelistEnabled) {
                return buyerWhitelist[account];
            }
            return true;
        }
        if (role == Types.MarketRole.Creator) {
            if (creatorWhitelistEnabled) {
                return creatorWhitelist[account];
            }
            return true;
        }
        return false;
    }
}
