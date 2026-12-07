// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import "forge-std/Test.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Pausable } from "@openzeppelin/contracts/utils/Pausable.sol";
import { KairosTimeKrystals } from "../../contracts/krystals/KairosKrystals.sol";
import { KrystalsDistributor } from "../../contracts/krystals/KrystalsDistributor.sol";

/// @notice KrystalsDistributor against the real KTK token.
/// Two layers: hand-built trees over this test's own deployment (access control, pausing,
/// accounting edges), and the fixture written by `packages/nextjs/utils/krystals/merkle.test.ts`,
/// which pins the off-chain tree builder and the on-chain leaf to the same bytes.
contract KrystalsDistributorTest is Test {
    /// The deployed ceiling: 21B Krystals less KTK already on Base; any large value works here.
    uint256 internal constant MAX = 21_000_000_000e18;
    KairosTimeKrystals internal ktk;
    KrystalsDistributor internal distributor;

    /// Root poster (the krystals lambda's KMS key in production).
    address internal safe = makeAddr("safe");
    /// Owner: pauses, unpauses, replaces the root poster.
    address internal admin = makeAddr("admin");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");
    address internal relayer = makeAddr("relayer");

    event RootUpdated(uint256 indexed epoch, bytes32 root, uint256 totalCumulative);
    event Claimed(address indexed account, uint256 amount, uint256 cumulative, uint256 indexed epoch);
    event TokensMinted(address indexed to, uint256 amount, string reason);
    event RootPosterSet(address indexed previousPoster, address indexed newPoster);

    function setUp() public {
        ktk = new KairosTimeKrystals();
        distributor = _deployLive();
        ktk.addApprovedMinter(address(distributor));
    }

    /// A distributor past the owner's first unpause, as every claim test needs it.
    function _deployLive() internal returns (KrystalsDistributor d) {
        d = new KrystalsDistributor(address(ktk), admin, safe, MAX);
        vm.prank(admin);
        d.unpause();
    }

    // ─── Tree helpers (sorted-pair hashing, as OpenZeppelin MerkleProof) ───────────────────────

    function _hashPair(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encode(a, b)) : keccak256(abi.encode(b, a));
    }

    /// The chain id is a parameter, not read here: under via_ir the optimizer may reuse one
    /// `chainid()` read across a call, so a mid-test `vm.chainId` would not reach this helper.
    function _leafFor(
        uint256 chainId,
        address at,
        address account,
        uint256 cumulative
    ) internal pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(chainId, at, account, cumulative))));
    }

    function _leaf(address account, uint256 cumulative) internal view returns (bytes32) {
        return _leafFor(block.chainid, address(distributor), account, cumulative);
    }

    struct Tree3 {
        bytes32 root;
        bytes32[] proofA;
        bytes32[] proofB;
        bytes32[] proofC;
    }

    /// Three leaves: root = H(H(a, b), c), so c's proof is one node and a/b's are two.
    function _tree3(uint256 a, uint256 b, uint256 c) internal view returns (Tree3 memory t) {
        return _tree3For(block.chainid, address(distributor), a, b, c);
    }

    function _tree3For(
        uint256 chainId,
        address at,
        uint256 a,
        uint256 b,
        uint256 c
    ) internal view returns (Tree3 memory t) {
        bytes32 la = _leafFor(chainId, at, alice, a);
        bytes32 lb = _leafFor(chainId, at, bob, b);
        bytes32 lc = _leafFor(chainId, at, carol, c);
        bytes32 ab = _hashPair(la, lb);
        t.root = _hashPair(ab, lc);
        t.proofA = new bytes32[](2);
        t.proofA[0] = lb;
        t.proofA[1] = lc;
        t.proofB = new bytes32[](2);
        t.proofB[0] = la;
        t.proofB[1] = lc;
        t.proofC = new bytes32[](1);
        t.proofC[0] = ab;
    }

    function _publish(Tree3 memory t, uint256 total) internal {
        vm.prank(safe);
        distributor.setRoot(t.root, total);
    }

    // ─── Construction ──────────────────────────────────────────────────────────────────────────

    function test_constructor_setsTokenAndOwner() public view {
        assertEq(address(distributor.krystals()), address(ktk));
        assertEq(distributor.owner(), admin);
        assertEq(distributor.rootPoster(), safe);
        assertEq(distributor.merkleRoot(), bytes32(0));
        assertEq(distributor.epoch(), 0);
    }

    function test_constructor_rejectsZeroToken() public {
        vm.expectRevert(KrystalsDistributor.ZeroAddress.selector);
        new KrystalsDistributor(address(0), admin, safe, MAX);
    }

    function test_constructor_rejectsZeroOwner() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new KrystalsDistributor(address(ktk), address(0), safe, MAX);
    }

    // ─── setRoot ───────────────────────────────────────────────────────────────────────────────

    function test_setRoot_onlyRootPoster() public {
        vm.expectRevert(abi.encodeWithSelector(KrystalsDistributor.NotRootPoster.selector, alice));
        vm.prank(alice);
        distributor.setRoot(bytes32(uint256(1)), 1);
        // Not even the owner: it must go through setRootPoster, which is on-chain and visible.
        vm.expectRevert(abi.encodeWithSelector(KrystalsDistributor.NotRootPoster.selector, admin));
        vm.prank(admin);
        distributor.setRoot(bytes32(uint256(1)), 1);
    }

    function test_setRoot_rejectsZeroRoot() public {
        vm.expectRevert(KrystalsDistributor.ZeroRoot.selector);
        vm.prank(safe);
        distributor.setRoot(bytes32(0), 1);
    }

    function test_setRoot_rejectsDecreasingTotal() public {
        vm.prank(safe);
        distributor.setRoot(bytes32(uint256(1)), 100);
        vm.expectRevert(abi.encodeWithSelector(KrystalsDistributor.TotalDecreased.selector, 100, 99));
        vm.prank(safe);
        distributor.setRoot(bytes32(uint256(2)), 99);
    }

    function test_setRoot_equalTotalAllowed_epochCountsUp() public {
        vm.expectEmit(true, false, false, true, address(distributor));
        emit RootUpdated(1, bytes32(uint256(1)), 100);
        vm.prank(safe);
        distributor.setRoot(bytes32(uint256(1)), 100);

        vm.expectEmit(true, false, false, true, address(distributor));
        emit RootUpdated(2, bytes32(uint256(2)), 100);
        vm.prank(safe);
        distributor.setRoot(bytes32(uint256(2)), 100);

        assertEq(distributor.epoch(), 2);
        assertEq(distributor.merkleRoot(), bytes32(uint256(2)));
        assertEq(distributor.totalCumulative(), 100);
    }

    function test_setRoot_allowedWhilePaused() public {
        vm.prank(admin);
        distributor.pause();
        vm.prank(safe);
        distributor.setRoot(bytes32(uint256(1)), 1);
        assertEq(distributor.epoch(), 1);
    }

    // ─── Hard ceiling ───────────────────────────────────────────────────────────────────────────

    function test_constructor_rejectsZeroMax() public {
        vm.expectRevert(KrystalsDistributor.ZeroMax.selector);
        new KrystalsDistributor(address(ktk), admin, safe, 0);
    }

    function test_setRoot_atMaxAllowed_aboveMaxRejected() public {
        vm.prank(safe);
        distributor.setRoot(bytes32(uint256(1)), MAX);
        assertEq(distributor.totalCumulative(), MAX);

        vm.expectRevert(abi.encodeWithSelector(KrystalsDistributor.TotalAboveMax.selector, MAX + 1, MAX));
        vm.prank(safe);
        distributor.setRoot(bytes32(uint256(2)), MAX + 1);
    }

    function test_maxTotalCumulative_isImmutable() public view {
        assertEq(distributor.maxTotalCumulative(), MAX);
    }

    // ─── claim ─────────────────────────────────────────────────────────────────────────────────

    function test_claim_mintsCumulativeAndRecordsIt() public {
        Tree3 memory t = _tree3(100e18, 50e18, 7e18);
        _publish(t, 157e18);

        vm.expectEmit(true, true, false, true, address(distributor));
        emit Claimed(alice, 100e18, 100e18, 1);
        vm.expectEmit(true, false, false, true, address(ktk));
        emit TokensMinted(alice, 100e18, "points");
        uint256 minted = distributor.claim(alice, 100e18, t.proofA);

        assertEq(minted, 100e18);
        assertEq(ktk.balanceOf(alice), 100e18);
        assertEq(distributor.claimed(alice), 100e18);
        assertEq(distributor.totalClaimed(), 100e18);
        assertEq(ktk.totalSupply(), 100e18);
    }

    function test_claim_sameProofTwice_reverts() public {
        Tree3 memory t = _tree3(100e18, 50e18, 7e18);
        _publish(t, 157e18);
        distributor.claim(alice, 100e18, t.proofA);

        vm.expectRevert(KrystalsDistributor.NothingToClaim.selector);
        distributor.claim(alice, 100e18, t.proofA);
        assertEq(ktk.balanceOf(alice), 100e18);
    }

    function test_claim_newRootPaysOnlyTheDifference() public {
        Tree3 memory t1 = _tree3(100e18, 50e18, 7e18);
        _publish(t1, 157e18);
        distributor.claim(alice, 100e18, t1.proofA);

        Tree3 memory t2 = _tree3(130e18, 50e18, 9e18);
        _publish(t2, 189e18);

        vm.expectEmit(true, true, false, true, address(distributor));
        emit Claimed(alice, 30e18, 130e18, 2);
        assertEq(distributor.claim(alice, 130e18, t2.proofA), 30e18);
        assertEq(ktk.balanceOf(alice), 130e18);
        assertEq(distributor.claimed(alice), 130e18);
    }

    function test_claim_skippedRootsStillPayInFull() public {
        _publish(_tree3(100e18, 50e18, 7e18), 157e18);
        _publish(_tree3(120e18, 60e18, 7e18), 187e18);
        Tree3 memory t3 = _tree3(150e18, 60e18, 8e18);
        _publish(t3, 218e18);

        // Bob never claimed roots 1 or 2; root 3 carries his whole lifetime total.
        assertEq(distributor.claim(bob, 60e18, t3.proofB), 60e18);
        assertEq(ktk.balanceOf(bob), 60e18);
    }

    function test_claim_oldRootProofRejectedAfterUpdate() public {
        Tree3 memory t1 = _tree3(100e18, 50e18, 7e18);
        _publish(t1, 157e18);
        _publish(_tree3(130e18, 50e18, 9e18), 189e18);

        vm.expectRevert(KrystalsDistributor.InvalidProof.selector);
        distributor.claim(alice, 100e18, t1.proofA);
    }

    function test_claim_unchangedAccountInNewRoot_reverts() public {
        Tree3 memory t1 = _tree3(100e18, 50e18, 7e18);
        _publish(t1, 157e18);
        distributor.claim(bob, 50e18, t1.proofB);

        Tree3 memory t2 = _tree3(130e18, 50e18, 9e18);
        _publish(t2, 189e18);
        vm.expectRevert(KrystalsDistributor.NothingToClaim.selector);
        distributor.claim(bob, 50e18, t2.proofB);
    }

    function test_claim_lowerCumulativeThanClaimed_reverts() public {
        // A faulty later root that lowers an account mints nothing and can't claw anything back.
        Tree3 memory t1 = _tree3(100e18, 50e18, 7e18);
        _publish(t1, 157e18);
        distributor.claim(alice, 100e18, t1.proofA);

        Tree3 memory t2 = _tree3(80e18, 70e18, 7e18);
        _publish(t2, 157e18);
        vm.expectRevert(KrystalsDistributor.NothingToClaim.selector);
        distributor.claim(alice, 80e18, t2.proofA);
        assertEq(ktk.balanceOf(alice), 100e18);
    }

    function test_claim_wrongAmount_reverts() public {
        Tree3 memory t = _tree3(100e18, 50e18, 7e18);
        _publish(t, 157e18);
        vm.expectRevert(KrystalsDistributor.InvalidProof.selector);
        distributor.claim(alice, 100e18 + 1, t.proofA);
    }

    function test_claim_proofForAnotherAccount_reverts() public {
        Tree3 memory t = _tree3(100e18, 50e18, 7e18);
        _publish(t, 157e18);
        vm.expectRevert(KrystalsDistributor.InvalidProof.selector);
        distributor.claim(bob, 100e18, t.proofA);
    }

    function test_claim_beforeAnyRoot_reverts() public {
        vm.expectRevert(KrystalsDistributor.InvalidProof.selector);
        distributor.claim(alice, 1, new bytes32[](0));
    }

    function test_claim_leafFromAnotherChain_reverts() public {
        assertTrue(block.chainid != 1);
        Tree3 memory mainnetTree = _tree3For(1, address(distributor), 100e18, 50e18, 7e18);
        _publish(mainnetTree, 157e18);

        vm.expectRevert(KrystalsDistributor.InvalidProof.selector);
        distributor.claim(alice, 100e18, mainnetTree.proofA);
    }

    function test_claim_leafForAnotherDistributor_reverts() public {
        KrystalsDistributor other = _deployLive();
        ktk.addApprovedMinter(address(other));
        Tree3 memory t = _tree3(100e18, 50e18, 7e18);
        vm.prank(safe);
        other.setRoot(t.root, 157e18);

        vm.expectRevert(KrystalsDistributor.InvalidProof.selector);
        other.claim(alice, 100e18, t.proofA);
    }

    function test_claim_singleLeafTree_emptyProof() public {
        bytes32 root = _leaf(alice, 5e18);
        vm.prank(safe);
        distributor.setRoot(root, 5e18);
        assertEq(distributor.claim(alice, 5e18, new bytes32[](0)), 5e18);
    }

    function test_claim_relayerClaimsForAccount() public {
        Tree3 memory t = _tree3(100e18, 50e18, 7e18);
        _publish(t, 157e18);

        vm.prank(relayer);
        distributor.claim(carol, 7e18, t.proofC);
        assertEq(ktk.balanceOf(carol), 7e18);
        assertEq(ktk.balanceOf(relayer), 0);
    }

    function test_claim_whilePaused_reverts_thenResumes() public {
        Tree3 memory t = _tree3(100e18, 50e18, 7e18);
        _publish(t, 157e18);
        vm.prank(admin);
        distributor.pause();

        vm.expectRevert(Pausable.EnforcedPause.selector);
        distributor.claim(alice, 100e18, t.proofA);

        vm.prank(admin);
        distributor.unpause();
        distributor.claim(alice, 100e18, t.proofA);
        assertEq(ktk.balanceOf(alice), 100e18);
    }

    function test_pause_unpause_onlyOwner() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        vm.prank(alice);
        distributor.pause();
        // The root poster can only post roots.
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, safe));
        vm.prank(safe);
        distributor.pause();

        vm.prank(admin);
        distributor.pause();
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, safe));
        vm.prank(safe);
        distributor.unpause();
    }

    // ─── Roles ──────────────────────────────────────────────────────────────────────────────────

    function test_constructor_startsPaused_setsPoster() public {
        vm.expectEmit(true, true, false, false);
        emit RootPosterSet(address(0), safe);
        KrystalsDistributor fresh = new KrystalsDistributor(address(ktk), admin, safe, MAX);
        assertTrue(fresh.paused());
        assertEq(fresh.rootPoster(), safe);
    }

    function test_constructor_rejectsZeroRootPoster() public {
        vm.expectRevert(KrystalsDistributor.ZeroAddress.selector);
        new KrystalsDistributor(address(ktk), admin, address(0), MAX);
    }

    function test_claim_beforeFirstUnpause_reverts() public {
        KrystalsDistributor fresh = new KrystalsDistributor(address(ktk), admin, safe, MAX);
        ktk.addApprovedMinter(address(fresh));
        vm.prank(safe);
        fresh.setRoot(_leafFor(block.chainid, address(fresh), alice, 5e18), 5e18);

        vm.expectRevert(Pausable.EnforcedPause.selector);
        fresh.claim(alice, 5e18, new bytes32[](0));
    }

    function test_rootPoster_cannotAdminister() public {
        vm.startPrank(safe);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, safe));
        distributor.setRootPoster(safe);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, safe));
        distributor.transferOwnership(safe);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, safe));
        distributor.renounceOwnership();
        vm.stopPrank();
    }

    function test_setRootPoster_rotatesKey() public {
        address newPoster = makeAddr("newPoster");
        vm.expectEmit(true, true, false, false, address(distributor));
        emit RootPosterSet(safe, newPoster);
        vm.prank(admin);
        distributor.setRootPoster(newPoster);
        assertEq(distributor.rootPoster(), newPoster);

        vm.expectRevert(abi.encodeWithSelector(KrystalsDistributor.NotRootPoster.selector, safe));
        vm.prank(safe);
        distributor.setRoot(bytes32(uint256(1)), 1);
        vm.prank(newPoster);
        distributor.setRoot(bytes32(uint256(1)), 1);
        assertEq(distributor.epoch(), 1);
    }

    function test_setRootPoster_rejectsZero() public {
        vm.expectRevert(KrystalsDistributor.ZeroAddress.selector);
        vm.prank(admin);
        distributor.setRootPoster(address(0));
    }

    function test_renounceOwnership_disabled() public {
        vm.expectRevert(KrystalsDistributor.RenounceDisabled.selector);
        vm.prank(admin);
        distributor.renounceOwnership();
        assertEq(distributor.owner(), admin);
    }

    function test_claim_cannotExceedDeclaredTotal() public {
        // A malformed tree whose leaves sum past the Safe-signed total: claims stop at the total.
        Tree3 memory t = _tree3(100e18, 50e18, 7e18);
        _publish(t, 120e18);
        distributor.claim(alice, 100e18, t.proofA);

        vm.expectRevert(abi.encodeWithSelector(KrystalsDistributor.ExceedsTotal.selector, 150e18, 120e18));
        distributor.claim(bob, 50e18, t.proofB);
        // Carol still fits under the total.
        distributor.claim(carol, 7e18, t.proofC);
        assertEq(distributor.totalClaimed(), 107e18);
    }

    function test_claim_withoutMinterRole_revertsAndRollsBack() public {
        Tree3 memory t = _tree3(100e18, 50e18, 7e18);
        _publish(t, 157e18);
        ktk.removeApprovedMinter(address(distributor));

        vm.expectRevert("KairosTimeKrystals: caller is not an approved minter");
        distributor.claim(alice, 100e18, t.proofA);
        assertEq(distributor.claimed(alice), 0);
        assertEq(distributor.totalClaimed(), 0);
    }

    function test_claim_ktkMintingDisabled_reverts() public {
        Tree3 memory t = _tree3(100e18, 50e18, 7e18);
        _publish(t, 157e18);
        ktk.setMintingEnabled(false);

        vm.expectRevert("KairosTimeKrystals: minting is currently disabled");
        distributor.claim(alice, 100e18, t.proofA);
    }

    function test_claim_worksWhileKtkTransfersDisabledAndPaused() public {
        // KTK's pause and transfer switch gate transfers, not mints.
        Tree3 memory t = _tree3(100e18, 50e18, 7e18);
        _publish(t, 157e18);
        ktk.pause();
        assertFalse(ktk.transfersEnabled());
        distributor.claim(alice, 100e18, t.proofA);
        assertEq(ktk.balanceOf(alice), 100e18);
    }

    function test_claimable_view() public {
        Tree3 memory t = _tree3(100e18, 50e18, 7e18);
        _publish(t, 157e18);
        assertEq(distributor.claimable(alice, 100e18), 100e18);
        distributor.claim(alice, 100e18, t.proofA);
        assertEq(distributor.claimable(alice, 100e18), 0);
        assertEq(distributor.claimable(alice, 130e18), 30e18);
        assertEq(distributor.claimable(alice, 90e18), 0);
    }

    function test_ownership_twoStep() public {
        address newAdmin = makeAddr("newAdmin");
        vm.prank(admin);
        distributor.transferOwnership(newAdmin);
        assertEq(distributor.owner(), admin);
        vm.prank(newAdmin);
        distributor.acceptOwnership();
        assertEq(distributor.owner(), newAdmin);

        // The new owner pauses; the old one no longer can.
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, admin));
        vm.prank(admin);
        distributor.pause();
        vm.prank(newAdmin);
        distributor.pause();
        assertTrue(distributor.paused());
    }

    // ─── Fuzz: across any sequence of rising roots, an account ends with its last cumulative ────

    function testFuzz_claimsAcrossRoots_totalEqualsLastCumulative(uint64[4] memory steps, uint8 claimMask) public {
        uint256 a;
        uint256 b;
        uint256 c;
        uint256 total;
        for (uint256 i = 0; i < steps.length; i++) {
            a += steps[i];
            b += uint256(steps[i]) / 3;
            c += uint256(steps[i]) % 1e18;
            total = a + b + c;
            if (total == 0) continue;
            Tree3 memory t = _tree3(a, b, c);
            _publish(t, total);
            // Claim this root only on the epochs the mask selects; skipped roots never cost anything.
            if (claimMask & (1 << i) != 0 && a > distributor.claimed(alice)) {
                distributor.claim(alice, a, t.proofA);
            }
            if (i == steps.length - 1) {
                if (a > distributor.claimed(alice)) distributor.claim(alice, a, t.proofA);
                if (b > 0) distributor.claim(bob, b, t.proofB);
                if (c > 0) distributor.claim(carol, c, t.proofC);
            }
        }
        assertEq(ktk.balanceOf(alice), a);
        assertEq(ktk.balanceOf(bob), b);
        assertEq(ktk.balanceOf(carol), c);
        assertEq(distributor.totalClaimed(), a + b + c);
        assertEq(ktk.totalSupply(), a + b + c);
    }

    // ─── Fixture from the TypeScript builder: same leaf, same tree, same proofs ─────────────────

    function test_fixture_tsBuilderProofsClaimOnChain() public {
        string memory json = vm.readFile("test-foundry/fixtures/krystals-tree.json");
        uint256 chainId = vm.parseJsonUint(json, ".chainId");
        address at = vm.parseJsonAddress(json, ".distributor");

        vm.chainId(chainId);
        deployCodeTo("KrystalsDistributor.sol:KrystalsDistributor", abi.encode(address(ktk), admin, safe, MAX), at);
        KrystalsDistributor pinned = KrystalsDistributor(at);
        vm.prank(admin);
        pinned.unpause();
        ktk.addApprovedMinter(at);

        for (uint256 r = 0; r < 2; r++) {
            string memory base = string.concat(".roots[", vm.toString(r), "]");
            vm.prank(safe);
            pinned.setRoot(
                vm.parseJsonBytes32(json, string.concat(base, ".root")),
                vm.parseJsonUint(json, string.concat(base, ".totalCumulative"))
            );

            uint256 count = r == 0 ? 5 : 6;
            for (uint256 i = 0; i < count; i++) {
                string memory claimPath = string.concat(base, ".claims[", vm.toString(i), "]");
                address account = vm.parseJsonAddress(json, string.concat(claimPath, ".account"));
                uint256 cumulative = vm.parseJsonUint(json, string.concat(claimPath, ".cumulative"));
                bytes32[] memory proof = vm.parseJsonBytes32Array(json, string.concat(claimPath, ".proof"));

                assertEq(pinned.leaf(account, cumulative), _leafFor(chainId, at, account, cumulative));
                if (cumulative > pinned.claimed(account)) {
                    pinned.claim(account, cumulative, proof);
                } else {
                    vm.expectRevert(KrystalsDistributor.NothingToClaim.selector);
                    pinned.claim(account, cumulative, proof);
                }
                assertEq(ktk.balanceOf(account), cumulative);
            }
            assertEq(pinned.totalClaimed(), pinned.totalCumulative());
        }
    }
}
