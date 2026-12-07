// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";
import { MerkleProof } from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

interface IKairosTimeKrystals {
    function mint(address to, uint256 amount, string memory reason) external;
}

/**
 * @title KrystalsDistributor
 * @notice Mints Krystals (KTK) against a cumulative merkle root of every account's lifetime points.
 *
 * Each root commits to `(account, cumulative)` for every account, where `cumulative` is the
 * account's lifetime total since Season 0, never a weekly delta. `claim` mints
 * `cumulative - claimed[account]` and records the new high-water mark, so:
 *   - claiming the same proof twice mints nothing (it reverts with `NothingToClaim`);
 *   - a newer root only ever pays the difference;
 *   - a missed week costs nothing, since the next root still carries the full total.
 *
 * Leaves are bound to this chain and this contract, and double-hashed against second-preimage
 * attacks (the OpenZeppelin StandardMerkleTree leaf format):
 *   keccak256(bytes.concat(keccak256(abi.encode(block.chainid, address(this), account, cumulative))))
 *
 * Two roles:
 *   - `rootPoster` (an automated key) can only publish roots.
 *   - The owner (a human key) pauses and unpauses claims and replaces the root poster. Ownership
 *     moves in two steps and cannot be renounced, so someone can always pause.
 * `totalCumulative`, the sum over every leaf, may never decrease or exceed the immutable
 * `maxTotalCumulative`, and lifetime minting through this contract can never exceed
 * `totalCumulative`. So whoever holds either key, nothing can ever be minted through this contract
 * beyond `maxTotalCumulative`.
 *
 * The contract deploys paused: the owner unpauses once the first root has been checked.
 *
 * This contract must be an approved minter on KTK.
 */
contract KrystalsDistributor is Ownable2Step, Pausable {
    /// @notice Reason string passed to `KTK.mint`, visible in its `TokensMinted` event.
    string public constant MINT_REASON = "points";

    IKairosTimeKrystals public immutable krystals;
    /// @notice Hard ceiling on `totalCumulative`, fixed at deploy (the season's cap less KTK minted elsewhere).
    uint256 public immutable maxTotalCumulative;

    /// @notice Current merkle root over `(account, cumulative)` leaves.
    bytes32 public merkleRoot;
    /// @notice Sum of every leaf's `cumulative` in the current root (18 decimals).
    uint256 public totalCumulative;
    /// @notice Number of roots published; the first root is epoch 1.
    uint256 public epoch;
    /// @notice Lifetime amount minted through this contract (18 decimals).
    uint256 public totalClaimed;
    /// @notice Lifetime amount minted to each account; only ever increases.
    mapping(address account => uint256 amount) public claimed;
    /// @notice The only account that can publish roots.
    address public rootPoster;

    event RootUpdated(uint256 indexed epoch, bytes32 root, uint256 totalCumulative);
    event Claimed(address indexed account, uint256 amount, uint256 cumulative, uint256 indexed epoch);
    event RootPosterSet(address indexed previousPoster, address indexed newPoster);

    error ZeroAddress();
    error ZeroRoot();
    error TotalDecreased(uint256 current, uint256 proposed);
    error TotalAboveMax(uint256 proposed, uint256 max);
    error ZeroMax();
    error InvalidProof();
    error NothingToClaim();
    error ExceedsTotal(uint256 totalClaimedAfter, uint256 totalCumulative);
    error NotRootPoster(address caller);
    error RenounceDisabled();

    constructor(
        address krystals_,
        address initialOwner,
        address initialRootPoster,
        uint256 maxTotalCumulative_
    ) Ownable(initialOwner) {
        if (krystals_ == address(0)) revert ZeroAddress();
        if (maxTotalCumulative_ == 0) revert ZeroMax();
        krystals = IKairosTimeKrystals(krystals_);
        maxTotalCumulative = maxTotalCumulative_;
        _setRootPoster(initialRootPoster);
        _pause();
    }

    /**
     * @notice Publish a new cumulative root.
     * @param newRoot Merkle root over every account's lifetime `(account, cumulative)` leaf.
     * @param newTotalCumulative Sum of every leaf's `cumulative`; may not decrease or exceed `maxTotalCumulative`.
     */
    function setRoot(bytes32 newRoot, uint256 newTotalCumulative) external {
        if (msg.sender != rootPoster) revert NotRootPoster(msg.sender);
        if (newRoot == bytes32(0)) revert ZeroRoot();
        // `claim` keeps totalClaimed <= totalCumulative, so a non-decreasing total stays above it too.
        if (newTotalCumulative < totalCumulative) revert TotalDecreased(totalCumulative, newTotalCumulative);
        if (newTotalCumulative > maxTotalCumulative) revert TotalAboveMax(newTotalCumulative, maxTotalCumulative);

        merkleRoot = newRoot;
        totalCumulative = newTotalCumulative;
        uint256 newEpoch = ++epoch;
        emit RootUpdated(newEpoch, newRoot, newTotalCumulative);
    }

    /**
     * @notice Mint `account`'s unclaimed Krystals. Anyone may call; Krystals always go to `account`.
     * @param account The leaf's account, which receives the mint.
     * @param cumulative The account's lifetime total in the current root (18 decimals).
     * @param proof Merkle proof of `(account, cumulative)` against `merkleRoot`.
     * @return amount The amount minted.
     */
    function claim(
        address account,
        uint256 cumulative,
        bytes32[] calldata proof
    ) external whenNotPaused returns (uint256 amount) {
        if (!MerkleProof.verifyCalldata(proof, merkleRoot, leaf(account, cumulative))) revert InvalidProof();

        uint256 already = claimed[account];
        if (cumulative <= already) revert NothingToClaim();
        amount = cumulative - already;

        uint256 newTotalClaimed = totalClaimed + amount;
        if (newTotalClaimed > totalCumulative) revert ExceedsTotal(newTotalClaimed, totalCumulative);

        claimed[account] = cumulative;
        totalClaimed = newTotalClaimed;
        emit Claimed(account, amount, cumulative, epoch);

        krystals.mint(account, amount, MINT_REASON);
    }

    /// @notice Amount `account` could claim now with a valid proof of `cumulative`.
    function claimable(address account, uint256 cumulative) external view returns (uint256) {
        uint256 already = claimed[account];
        return cumulative > already ? cumulative - already : 0;
    }

    /// @notice The leaf for `(account, cumulative)` under this chain and contract.
    function leaf(address account, uint256 cumulative) public view returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(block.chainid, address(this), account, cumulative))));
    }

    /// @notice Stop claims. Roots can still be published while paused.
    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Replace the root poster, e.g. to rotate its key.
    function setRootPoster(address newPoster) external onlyOwner {
        _setRootPoster(newPoster);
    }

    /// @notice Disabled: without an owner nobody could pause claims or replace the root poster.
    function renounceOwnership() public view override onlyOwner {
        revert RenounceDisabled();
    }

    function _setRootPoster(address newPoster) private {
        if (newPoster == address(0)) revert ZeroAddress();
        emit RootPosterSet(rootPoster, newPoster);
        rootPoster = newPoster;
    }
}
