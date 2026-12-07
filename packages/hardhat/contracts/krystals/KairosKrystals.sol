// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/Pausable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title KairosTimeKrystals
 * @dev ERC20 token for points system with transfer restrictions and flexible minting
 * @author Your Name
 */
contract KairosTimeKrystals is ERC20, Ownable2Step, Pausable, ReentrancyGuard {
    // Transfer restrictions
    bool public transfersEnabled = false;
    // Minting restrictions
    bool public mintingEnabled = true;

    uint256 public maxMintPerTx = 100000 * 10 ** 18; // 100k tokens max per transaction

    // Events
    event TransfersToggled(bool enabled);
    event MintingToggled(bool enabled);

    event TokensMinted(address indexed to, uint256 amount, string reason);
    event BatchMinted(address[] recipients, uint256[] amounts, string reason);

    // Minter role management
    mapping(address => bool) private approvedMinters;
    event ApprovedMinterAdded(address indexed account);
    event ApprovedMinterRemoved(address indexed account);

    // Modifiers
    modifier transfersAllowed() {
        require(transfersEnabled, "KairosTimeKrystals: transfers are currently disabled");
        _;
    }

    modifier mintingAllowed() {
        require(mintingEnabled, "KairosTimeKrystals: minting is currently disabled");
        _;
    }

    modifier onlyApprovedMinter() {
        require(
            msg.sender == owner() || approvedMinters[msg.sender],
            "KairosTimeKrystals: caller is not an approved minter"
        );
        _;
    }

    constructor() ERC20("KairosTimeKrystals", "KTK") Ownable(msg.sender) {
        // Initial supply of 0 - all tokens will be minted as rewards
    }

    /**
     * @dev Mint tokens to a single address
     * @param to Address to mint tokens to
     * @param amount Amount of tokens to mint
     * @param reason Reason for minting (for tracking purposes)
     */
    function mint(
        address to,
        uint256 amount,
        string memory reason
    ) external onlyApprovedMinter mintingAllowed nonReentrant {
        _mint(to, amount);
        emit TokensMinted(to, amount, reason);
    }

    /**
     * @dev Mint tokens to multiple addresses in batch
     * @param recipients Array of addresses to mint tokens to
     * @param amounts Array of amounts to mint (must match recipients length)
     * @param reason Reason for minting (for tracking purposes)
     */
    function batchMint(
        address[] memory recipients,
        uint256[] memory amounts,
        string memory reason
    ) external onlyApprovedMinter mintingAllowed nonReentrant {
        require(recipients.length == amounts.length, "KairosTimeKrystals: arrays length mismatch");
        require(recipients.length > 0, "KairosTimeKrystals: empty arrays");
        require(recipients.length <= 100, "KairosTimeKrystals: too many recipients");

        uint256 totalAmount = 0;
        for (uint256 i = 0; i < amounts.length; i++) {
            require(amounts[i] <= maxMintPerTx, "KairosTimeKrystals: amount exceeds max mint per transaction");
            totalAmount += amounts[i];
        }

        for (uint256 i = 0; i < recipients.length; i++) {
            _mint(recipients[i], amounts[i]);
        }

        emit BatchMinted(recipients, amounts, reason);
    }

    /**
     * @dev Check if an address is an approved minter (owner is implicitly approved)
     */
    function isApprovedMinter(address account) external view returns (bool) {
        return account == owner() || approvedMinters[account];
    }

    /**
     * @dev Owner can add an approved minter
     */
    function addApprovedMinter(address account) external onlyOwner {
        require(account != address(0), "KairosTimeKrystals: zero address");
        require(!approvedMinters[account], "KairosTimeKrystals: already approved");
        approvedMinters[account] = true;
        emit ApprovedMinterAdded(account);
    }

    /**
     * @dev Owner can remove an approved minter
     */
    function removeApprovedMinter(address account) external onlyOwner {
        require(approvedMinters[account], "KairosTimeKrystals: not approved");
        approvedMinters[account] = false;
        emit ApprovedMinterRemoved(account);
    }

    /**
     * @dev Override transfer to check if transfers are enabled
     * Allows burning to address(0) and to contract itself regardless of transfer restrictions
     */
    function transfer(address to, uint256 amount) public virtual override whenNotPaused returns (bool) {
        // Allow burning to address(0) or to contract itself regardless of transfer restrictions
        if (to == address(0) || to == address(this)) {
            return super.transfer(to, amount);
        }

        // For all other transfers, check if transfers are enabled
        require(transfersEnabled, "KairosTimeKrystals: transfers are currently disabled");
        return super.transfer(to, amount);
    }

    /**
     * @dev Override transferFrom to check if transfers are enabled
     * Allows burning to address(0) and to contract itself regardless of transfer restrictions
     */
    function transferFrom(
        address from,
        address to,
        uint256 amount
    ) public virtual override whenNotPaused returns (bool) {
        // Allow burning to address(0) or to contract itself regardless of transfer restrictions
        if (to == address(0) || to == address(this)) {
            return super.transferFrom(from, to, amount);
        }

        // For all other transfers, check if transfers are enabled
        require(transfersEnabled, "KairosTimeKrystals: transfers are currently disabled");
        return super.transferFrom(from, to, amount);
    }

    /**
     * @dev Enable or disable transfers
     * @param enabled Whether transfers should be enabled
     */
    function setTransfersEnabled(bool enabled) external onlyOwner {
        transfersEnabled = enabled;
        emit TransfersToggled(enabled);
    }

    /**
     * @dev Enable or disable minting
     * @param enabled Whether minting should be enabled
     */
    function setMintingEnabled(bool enabled) external onlyOwner {
        mintingEnabled = enabled;
        emit MintingToggled(enabled);
    }

    /**
     * @dev Set maximum tokens that can be minted per transaction
     * @param newLimit New maximum mint per transaction
     */
    function setMaxMintPerTx(uint256 newLimit) external onlyOwner {
        maxMintPerTx = newLimit;
    }

    /**
     * @dev Pause all token operations
     */
    function pause() external onlyOwner {
        _pause();
    }

    /**
     * @dev Unpause all token operations
     */
    function unpause() external onlyOwner {
        _unpause();
    }
}
