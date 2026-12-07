// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { MerkleProof } from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

/**
 * @title QuestPrizes
 * @notice Pays a quest's prizes: each winning wallet claims its total once, against a merkle root of
 * `(account, amount)` from the quest's final calc (packages/nextjs/scripts/competition.ts --final).
 *
 * Leaves are bound to this chain and this contract and double-hashed, the same format as
 * KrystalsDistributor, so the off-chain builder (packages/nextjs/utils/krystals/merkle.ts) is shared:
 *   keccak256(bytes.concat(keccak256(abi.encode(block.chainid, address(this), account, amount))))
 *
 * Lifecycle:
 *   1. Deploy with the prize token, the owner and the claim deadline.
 *   2. Fund it: transfer the prize money in.
 *   3. The owner sets the root and its total, once. Refused unless the contract already holds the total,
 *      so claims never open underfunded. The root can never change afterwards.
 *   4. Winners (or anyone on their behalf; the prize always goes to the winning wallet) claim until
 *      the deadline.
 *   5. From the deadline on, claims close and only the owner can withdraw what is left, never before.
 * Ownership moves in two steps and cannot be renounced, so the remainder can always be withdrawn.
 */
contract QuestPrizes is Ownable2Step {
    using SafeERC20 for IERC20;

    /// @notice The prize token (USDC).
    IERC20 public immutable token;
    /// @notice Unix seconds. Claims are open strictly before it; the owner may withdraw from it on.
    uint256 public immutable claimDeadline;

    /// @notice The winners' root; zero until set, then fixed.
    bytes32 public merkleRoot;
    /// @notice Sum of every leaf's amount, set with the root.
    uint256 public totalPrizes;
    /// @notice Amount claimed so far.
    uint256 public totalClaimed;
    /// @notice Whether a winning wallet has claimed.
    mapping(address account => bool) public claimed;

    event RootSet(bytes32 root, uint256 totalPrizes);
    event Claimed(address indexed account, uint256 amount);
    event Withdrawn(address indexed to, uint256 amount);

    error ZeroAddress();
    error ZeroRoot();
    error DeadlineInPast(uint256 deadline);
    error RootAlreadySet();
    error RootNotSet();
    error Underfunded(uint256 balance, uint256 totalPrizes);
    error ClaimsClosed();
    error ClaimsStillOpen();
    error AlreadyClaimed();
    error InvalidProof();
    error RenounceDisabled();

    constructor(address token_, address initialOwner, uint256 claimDeadline_) Ownable(initialOwner) {
        if (token_ == address(0)) revert ZeroAddress();
        if (claimDeadline_ <= block.timestamp) revert DeadlineInPast(claimDeadline_);
        token = IERC20(token_);
        claimDeadline = claimDeadline_;
    }

    /**
     * @notice Set the winners' root, once, after funding.
     * @param root Merkle root over every winner's `(account, amount)` leaf.
     * @param total Sum of every leaf's amount; the contract must already hold at least this much.
     */
    function setRoot(bytes32 root, uint256 total) external onlyOwner {
        if (root == bytes32(0)) revert ZeroRoot();
        if (merkleRoot != bytes32(0)) revert RootAlreadySet();
        if (block.timestamp >= claimDeadline) revert ClaimsClosed();
        uint256 balance = token.balanceOf(address(this));
        if (balance < total) revert Underfunded(balance, total);
        merkleRoot = root;
        totalPrizes = total;
        emit RootSet(root, total);
    }

    /**
     * @notice Pay `account` its prize. Anyone may call; the prize always goes to `account`.
     * @param account The winning wallet.
     * @param amount Its total prize, in token units.
     * @param proof Merkle proof of `(account, amount)` against `merkleRoot`.
     */
    function claim(address account, uint256 amount, bytes32[] calldata proof) external {
        if (merkleRoot == bytes32(0)) revert RootNotSet();
        if (block.timestamp >= claimDeadline) revert ClaimsClosed();
        if (claimed[account]) revert AlreadyClaimed();
        if (!MerkleProof.verifyCalldata(proof, merkleRoot, leaf(account, amount))) revert InvalidProof();

        claimed[account] = true;
        totalClaimed += amount;
        emit Claimed(account, amount);

        token.safeTransfer(account, amount);
    }

    /// @notice After the deadline, send everything left (unclaimed prizes and any surplus) to `to`.
    function withdraw(address to) external onlyOwner {
        if (block.timestamp < claimDeadline) revert ClaimsStillOpen();
        if (to == address(0)) revert ZeroAddress();
        uint256 amount = token.balanceOf(address(this));
        emit Withdrawn(to, amount);
        token.safeTransfer(to, amount);
    }

    /// @notice The leaf for `(account, amount)` under this chain and contract.
    function leaf(address account, uint256 amount) public view returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(block.chainid, address(this), account, amount))));
    }

    /// @notice Disabled: without an owner the remainder could never be withdrawn.
    function renounceOwnership() public view override onlyOwner {
        revert RenounceDisabled();
    }
}
