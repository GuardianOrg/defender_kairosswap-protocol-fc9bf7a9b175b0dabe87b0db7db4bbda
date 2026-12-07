// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Types } from "../interfaces/Types.sol";
import "../lib/Views.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/Pausable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IKairosKrystals {
    function mint(address to, uint256 amount, string memory reason) external;
}

interface IKlaimKrystalsOld {
    function swapHasBeenClaimed(bytes32 swapId) external view returns (bool);
}

contract KlaimKrystals is Ownable, Pausable, ReentrancyGuard {
    Views public immutable views;
    IKairosKrystals public immutable kairosKrystals;
    IKlaimKrystalsOld public immutable oldKlaimKrystals;

    // Track which swaps have been claimed
    mapping(bytes32 => bool) public swapHasBeenClaimed;

    // Track total claimed across all users
    uint256 public totalClaimed;

    // Events
    event TokensClaimed(address indexed user, uint256 amount, bytes32[] swapIds);
    event ClaimingPaused(address account);
    event ClaimingUnpaused(address account);
    event BonusMultiplierUpdated(uint256 newBonusMultiplier);

    constructor(address _views, address _kairosKrystals, address _oldKlaimKrystals) Ownable(msg.sender) {
        views = Views(_views);
        kairosKrystals = IKairosKrystals(_kairosKrystals);
        oldKlaimKrystals = IKlaimKrystalsOld(_oldKlaimKrystals);
    }

    uint256 public constant SIX_TO_18_MULTIPLIER = 10 ** (18 - 6);
    uint256 public bonusMultiplier = 1;
    uint256 public constant MAX_BATCH_SIZE = 100;

    /**
     * @notice Calculate how many Krystals a user can claim for the given swaps (view)
     * @param user The address to check claimable amount for
     * @param swapIds Array of swap IDs to check
     * @return claimableAmount The total amount of Krystals that can be claimed
     * @return claimableSwapIds The swap IDs that are eligible
     */
    function klaimable(
        address user,
        bytes32[] calldata swapIds
    ) external view returns (uint256 claimableAmount, bytes32[] memory claimableSwapIds) {
        claimableSwapIds = new bytes32[](swapIds.length);
        uint256 claimedIndex = 0;

        for (uint256 i = 0; i < swapIds.length; i++) {
            Types.SwapPosition memory swap = views.viewSwap(swapIds[i]);

            if (swap.userAddress != user) continue;

            if (_isEligible(swapIds[i], swap)) {
                claimableSwapIds[claimedIndex++] = swapIds[i];
                claimableAmount += _calculateKrystals(swap);
            }
        }

        assembly {
            mstore(claimableSwapIds, claimedIndex)
        }
    }

    /**
     * @notice Claim Krystals for specified eligible swaps
     * @param swapIds Array of swap IDs to claim for
     * @return claimedAmount The total amount of Krystals claimed
     * @return claimedSwapIds Array of swap IDs that were claimed
     */
    function klaim(
        bytes32[] calldata swapIds
    ) external nonReentrant whenNotPaused returns (uint256 claimedAmount, bytes32[] memory claimedSwapIds) {
        require(swapIds.length <= MAX_BATCH_SIZE);

        // Deduplicate swapIds
        bytes32[] memory uniqueSwapIds = new bytes32[](swapIds.length);
        uint256 uniqueCount;
        for (uint256 i; i < swapIds.length; i++) {
            bool isDuplicate;
            for (uint256 j; j < uniqueCount; j++) {
                if (swapIds[i] == uniqueSwapIds[j]) {
                    isDuplicate = true;
                    break;
                }
            }
            if (!isDuplicate) {
                uniqueSwapIds[uniqueCount++] = swapIds[i];
            }
        }
        assembly {
            mstore(uniqueSwapIds, uniqueCount)
        }

        claimedSwapIds = new bytes32[](uniqueCount);
        uint256 claimedIndex;

        for (uint256 i = 0; i < uniqueSwapIds.length; i++) {
            Types.SwapPosition memory swap = views.viewSwap(uniqueSwapIds[i]);

            if (swap.userAddress != msg.sender) continue;

            if (_isEligible(uniqueSwapIds[i], swap)) {
                swapHasBeenClaimed[uniqueSwapIds[i]] = true;
                claimedSwapIds[claimedIndex++] = uniqueSwapIds[i];
                claimedAmount += _calculateKrystals(swap);
            }
        }

        assembly {
            mstore(claimedSwapIds, claimedIndex)
        }

        require(claimedAmount > 0, "No Krystals to claim");

        // EFFECTS: Update state before external calls (CEI pattern)
        totalClaimed += claimedAmount;

        // INTERACTIONS: External calls last (CEI pattern)
        kairosKrystals.mint(msg.sender, claimedAmount, "Swap completion reward");

        emit TokensClaimed(msg.sender, claimedAmount, claimedSwapIds);

        return (claimedAmount, claimedSwapIds);
    }

    function _isEligible(bytes32 swapId, Types.SwapPosition memory swap) internal view returns (bool) {
        return !swapHasBeenClaimed[swapId] &&
            !_claimedOnOldContract(swapId) &&
            swap.settled &&
            !swap.isEarlyExit;
    }

    function _calculateKrystals(Types.SwapPosition memory swap) internal view returns (uint256) {
        uint32 swapTerm = views.getSwapTerm(swap.marketId);
        uint256 termMultiplier = swapTerm / 60 / 60;
        return swap.collateralBalance *
            (termMultiplier > 0 ? termMultiplier : 1) *
            SIX_TO_18_MULTIPLIER *
            bonusMultiplier;
    }

    function _claimedOnOldContract(bytes32 swapId) internal view returns (bool) {
        if (address(oldKlaimKrystals) == address(0)) return false;
        return oldKlaimKrystals.swapHasBeenClaimed(swapId);
    }

    /**
     * @notice Pause claiming functionality (owner only)
     */
    function pauseClaiming() external onlyOwner {
        _pause();
        emit ClaimingPaused(msg.sender);
    }

    /**
     * @notice Unpause claiming functionality (owner only)
     */
    function unpauseClaiming() external onlyOwner {
        _unpause();
        emit ClaimingUnpaused(msg.sender);
    }

    function setBonusMultiplier(uint256 newBonusMultiplier) external onlyOwner {
        bonusMultiplier = newBonusMultiplier;
        emit BonusMultiplierUpdated(newBonusMultiplier);
    }
}
