// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import "forge-std/Test.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { MockERC20 } from "../../contracts/mocks/MockERC20.sol";
import { QuestPrizes } from "../../contracts/quests/QuestPrizes.sol";

/// @notice QuestPrizes: a once-set root, once-per-wallet claims until the deadline, owner withdrawal after it.
/// Trees are hand-built here with the contract's own leaf, sorted-pair hashed as OpenZeppelin MerkleProof.
contract QuestPrizesTest is Test {
    uint256 internal constant DEADLINE = 1_798_761_600; // 1 Jan 2027 00:00 UTC
    MockERC20 internal usdc;
    QuestPrizes internal prizes;

    address internal owner = makeAddr("owner");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");
    address internal relayer = makeAddr("relayer");

    uint256 internal constant ALICE_PRIZE = 300e6;
    uint256 internal constant BOB_PRIZE = 275e6;
    uint256 internal constant CAROL_PRIZE = 25e6;
    uint256 internal constant TOTAL = ALICE_PRIZE + BOB_PRIZE + CAROL_PRIZE;

    bytes32 internal root;
    bytes32 internal aliceLeaf;
    bytes32 internal bobLeaf;
    bytes32 internal carolLeaf;

    event RootSet(bytes32 root, uint256 totalPrizes);
    event Claimed(address indexed account, uint256 amount);
    event Withdrawn(address indexed to, uint256 amount);

    function setUp() public {
        vm.warp(1_793_376_000); // 30 Oct 2026, the quest's end
        usdc = new MockERC20("USD Coin", "USDC", 6);
        prizes = new QuestPrizes(address(usdc), owner, DEADLINE);
        aliceLeaf = prizes.leaf(alice, ALICE_PRIZE);
        bobLeaf = prizes.leaf(bob, BOB_PRIZE);
        carolLeaf = prizes.leaf(carol, CAROL_PRIZE);
        // Three leaves: root = hash(hash(alice, bob), carol).
        root = _hashPair(_hashPair(aliceLeaf, bobLeaf), carolLeaf);
    }

    function _hashPair(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encode(a, b)) : keccak256(abi.encode(b, a));
    }

    function _proof(bytes32 a) internal pure returns (bytes32[] memory p) {
        p = new bytes32[](1);
        p[0] = a;
    }

    function _aliceProof() internal view returns (bytes32[] memory p) {
        p = new bytes32[](2);
        p[0] = bobLeaf;
        p[1] = carolLeaf;
    }

    function _bobProof() internal view returns (bytes32[] memory p) {
        p = new bytes32[](2);
        p[0] = aliceLeaf;
        p[1] = carolLeaf;
    }

    function _carolProof() internal view returns (bytes32[] memory) {
        return _proof(_hashPair(aliceLeaf, bobLeaf));
    }

    /// Funded with $1,000 and the root set, as it goes live.
    function _live() internal {
        usdc.mint(address(prizes), 1_000e6);
        vm.prank(owner);
        prizes.setRoot(root, TOTAL);
    }

    // ─── Deploy ──────────────────────────────────────────────────────────────

    function test_constructor_rejectsZeroTokenAndPastDeadline() public {
        vm.expectRevert(QuestPrizes.ZeroAddress.selector);
        new QuestPrizes(address(0), owner, DEADLINE);
        vm.expectRevert(abi.encodeWithSelector(QuestPrizes.DeadlineInPast.selector, block.timestamp));
        new QuestPrizes(address(usdc), owner, block.timestamp);
    }

    // ─── setRoot ─────────────────────────────────────────────────────────────

    function test_setRoot_onlyOwner() public {
        usdc.mint(address(prizes), TOTAL);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        prizes.setRoot(root, TOTAL);
    }

    function test_setRoot_refusedUntilFunded() public {
        usdc.mint(address(prizes), TOTAL - 1);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(QuestPrizes.Underfunded.selector, TOTAL - 1, TOTAL));
        prizes.setRoot(root, TOTAL);
    }

    function test_setRoot_onceOnly_andNotZero() public {
        usdc.mint(address(prizes), TOTAL);
        vm.startPrank(owner);
        vm.expectRevert(QuestPrizes.ZeroRoot.selector);
        prizes.setRoot(bytes32(0), TOTAL);
        vm.expectEmit(address(prizes));
        emit RootSet(root, TOTAL);
        prizes.setRoot(root, TOTAL);
        vm.expectRevert(QuestPrizes.RootAlreadySet.selector);
        prizes.setRoot(keccak256("other"), TOTAL);
        vm.stopPrank();
        assertEq(prizes.merkleRoot(), root);
        assertEq(prizes.totalPrizes(), TOTAL);
    }

    function test_setRoot_refusedAtDeadline() public {
        usdc.mint(address(prizes), TOTAL);
        vm.warp(DEADLINE);
        vm.prank(owner);
        vm.expectRevert(QuestPrizes.ClaimsClosed.selector);
        prizes.setRoot(root, TOTAL);
    }

    // ─── claim ───────────────────────────────────────────────────────────────

    function test_claim_paysEachWinnerOnce() public {
        _live();
        vm.expectEmit(address(prizes));
        emit Claimed(alice, ALICE_PRIZE);
        prizes.claim(alice, ALICE_PRIZE, _aliceProof());
        prizes.claim(bob, BOB_PRIZE, _bobProof());
        prizes.claim(carol, CAROL_PRIZE, _carolProof());
        assertEq(usdc.balanceOf(alice), ALICE_PRIZE);
        assertEq(usdc.balanceOf(bob), BOB_PRIZE);
        assertEq(usdc.balanceOf(carol), CAROL_PRIZE);
        assertEq(prizes.totalClaimed(), TOTAL);
        assertEq(usdc.balanceOf(address(prizes)), 1_000e6 - TOTAL);

        vm.expectRevert(QuestPrizes.AlreadyClaimed.selector);
        prizes.claim(alice, ALICE_PRIZE, _aliceProof());
    }

    function test_claim_byRelayer_paysTheWinner() public {
        _live();
        vm.prank(relayer);
        prizes.claim(bob, BOB_PRIZE, _bobProof());
        assertEq(usdc.balanceOf(bob), BOB_PRIZE);
        assertEq(usdc.balanceOf(relayer), 0);
    }

    function test_claim_rejectsWrongAmountWalletOrProof() public {
        _live();
        vm.expectRevert(QuestPrizes.InvalidProof.selector);
        prizes.claim(alice, ALICE_PRIZE + 1, _aliceProof());
        vm.expectRevert(QuestPrizes.InvalidProof.selector);
        prizes.claim(relayer, ALICE_PRIZE, _aliceProof());
        vm.expectRevert(QuestPrizes.InvalidProof.selector);
        prizes.claim(alice, ALICE_PRIZE, _bobProof());
        // An inner node is not a leaf: a two-level proof can't be shortened into a claim.
        vm.expectRevert(QuestPrizes.InvalidProof.selector);
        prizes.claim(alice, ALICE_PRIZE, _proof(carolLeaf));
    }

    function test_claim_leafBoundToChainAndContract() public {
        _live();
        QuestPrizes other = new QuestPrizes(address(usdc), owner, DEADLINE);
        assertTrue(other.leaf(alice, ALICE_PRIZE) != aliceLeaf, "another deployment's leaf differs");
        vm.chainId(8453);
        vm.expectRevert(QuestPrizes.InvalidProof.selector);
        prizes.claim(alice, ALICE_PRIZE, _aliceProof());
    }

    function test_claim_beforeRoot_reverts() public {
        usdc.mint(address(prizes), TOTAL);
        vm.expectRevert(QuestPrizes.RootNotSet.selector);
        prizes.claim(alice, ALICE_PRIZE, _aliceProof());
    }

    function test_claim_openUntilJustBeforeDeadline() public {
        _live();
        vm.warp(DEADLINE - 1);
        prizes.claim(alice, ALICE_PRIZE, _aliceProof());
        vm.warp(DEADLINE);
        vm.expectRevert(QuestPrizes.ClaimsClosed.selector);
        prizes.claim(bob, BOB_PRIZE, _bobProof());
    }

    // ─── withdraw ────────────────────────────────────────────────────────────

    function test_withdraw_onlyFromDeadline_onlyOwner_everythingLeft() public {
        _live();
        prizes.claim(alice, ALICE_PRIZE, _aliceProof());

        vm.prank(owner);
        vm.expectRevert(QuestPrizes.ClaimsStillOpen.selector);
        prizes.withdraw(owner);

        vm.warp(DEADLINE);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        prizes.withdraw(alice);

        vm.startPrank(owner);
        vm.expectRevert(QuestPrizes.ZeroAddress.selector);
        prizes.withdraw(address(0));
        uint256 left = 1_000e6 - ALICE_PRIZE;
        vm.expectEmit(address(prizes));
        emit Withdrawn(owner, left);
        prizes.withdraw(owner);
        vm.stopPrank();
        assertEq(usdc.balanceOf(owner), left);
        assertEq(usdc.balanceOf(address(prizes)), 0);
    }

    function test_renounceOwnership_disabled() public {
        vm.prank(owner);
        vm.expectRevert(QuestPrizes.RenounceDisabled.selector);
        prizes.renounceOwnership();
        assertEq(prizes.owner(), owner);
    }
}
