/* eslint-disable @typescript-eslint/no-unused-vars */
import { ethers } from "hardhat";
import { KairosKrystals } from "../typechain-types";
import { MerkleTree } from "merkletreejs";
import { keccak256 } from "ethers";

/**
 * Complete example of how to use Merkle Claims for KairosKrystals
 * This shows the full workflow from setup to claiming
 */

async function main() {
  console.log("🌳 Merkle Claims Example for KairosKrystals");
  console.log("=" * 60);

  const [owner, user1, user2, user3, user4, user5] = await ethers.getSigners();

  // Deploy contract
  const KairosKrystalsFactory = await ethers.getContractFactory("KairosKrystals");
  const kairosKrystals = await KairosKrystalsFactory.deploy();
  await kairosKrystals.waitForDeployment();

  console.log("Contract deployed to:", await kairosKrystals.getAddress());

  // STEP 1: Create your claim data (off-chain)
  console.log("\n📋 STEP 1: Create Claim Data");
  console.log("-".repeat(40));

  const claimData = [
    { address: user1.address, amount: ethers.parseEther("1000"), reason: "Early adopter" },
    { address: user2.address, amount: ethers.parseEther("2500"), reason: "Active trader" },
    { address: user3.address, amount: ethers.parseEther("500"), reason: "New user" },
    { address: user4.address, amount: ethers.parseEther("5000"), reason: "VIP member" },
    { address: user5.address, amount: ethers.parseEther("1500"), reason: "Referral bonus" },
  ];

  console.log("Claim data created:");
  claimData.forEach((claim, i) => {
    console.log(
      `  ${i + 1}. ${claim.address.slice(0, 8)}... - ${ethers.formatEther(claim.amount)} KK (${claim.reason})`,
    );
  });

  // STEP 2: Generate Merkle Tree (off-chain)
  console.log("\n🌳 STEP 2: Generate Merkle Tree");
  console.log("-".repeat(40));

  // Create leaves (each leaf represents one claim)
  const leaves = claimData.map(claim =>
    keccak256(ethers.solidityPacked(["address", "uint256"], [claim.address, claim.amount])),
  );

  // Build the merkle tree
  const tree = new MerkleTree(leaves, keccak256, { sortPairs: true });
  const root = tree.getHexRoot();

  console.log("✓ Merkle tree generated");
  console.log(`Root: ${root}`);
  console.log(`Total claims: ${claimData.length}`);

  // STEP 3: Set Merkle Root in Contract (on-chain)
  console.log("\n🔗 STEP 3: Set Merkle Root in Contract");
  console.log("-".repeat(40));

  // Set claim period (30 days from now, or 0 for no expiration)
  const claimPeriodEnd = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;

  const setRootTx = await kairosKrystals.setMerkleRoot(root, claimPeriodEnd);
  await setRootTx.wait();

  console.log("✓ Merkle root set in contract");
  console.log(`Claim period ends: ${new Date(claimPeriodEnd * 1000).toLocaleString()}`);

  // Verify the root was set
  const [contractRoot, contractEndTime, isActive] = await kairosKrystals.getClaimInfo();
  console.log(`Contract root: ${contractRoot}`);
  console.log(`Claim period active: ${isActive}`);

  // STEP 4: Users Claim Their Tokens (on-chain)
  console.log("\n💰 STEP 4: Users Claim Tokens");
  console.log("-".repeat(40));

  for (let i = 0; i < claimData.length; i++) {
    const claim = claimData[i];
    const userSigner = await ethers.getSigner(claim.address);

    console.log(`\nUser ${i + 1} (${claim.address.slice(0, 8)}...):`);

    // Generate proof for this specific claim
    const leaf = keccak256(ethers.solidityPacked(["address", "uint256"], [claim.address, claim.amount]));
    const proof = tree.getHexProof(leaf);

    // Check if user can claim
    const canClaim = await kairosKrystals.canClaim(claim.address, claim.amount, proof);
    console.log(`  Can claim: ${canClaim}`);

    if (canClaim) {
      // Check if user already claimed
      const hasClaimed = await kairosKrystals.hasUserClaimed(claim.address);
      console.log(`  Already claimed: ${hasClaimed}`);

      if (!hasClaimed) {
        try {
          // User claims their tokens
          const claimTx = await kairosKrystals.connect(userSigner).claimTokens(claim.amount, proof, claim.reason);
          await claimTx.wait();

          console.log(`  ✅ Claimed ${ethers.formatEther(claim.amount)} KK`);
          console.log(`  Reason: ${claim.reason}`);
        } catch (error) {
          console.log(`  ❌ Claim failed: ${error.message}`);
        }
      } else {
        console.log(`  ⏭️  Already claimed, skipping`);
      }
    } else {
      console.log(`  ❌ Cannot claim (invalid proof or expired)`);
    }
  }

  // STEP 5: Check Final Balances
  console.log("\n📊 STEP 5: Final Balances");
  console.log("-".repeat(40));

  for (let i = 0; i < claimData.length; i++) {
    const claim = claimData[i];
    const balance = await kairosKrystals.balanceOf(claim.address);
    console.log(`User ${i + 1}: ${ethers.formatEther(balance)} KK`);
  }

  // STEP 6: Admin Functions
  console.log("\n🔧 STEP 6: Admin Functions");
  console.log("-".repeat(40));

  // Check claim statistics
  const [totalClaimed, merkleRootSet, claimPeriodActive] = await kairosKrystals.getClaimStats();
  console.log(`Merkle root set: ${merkleRootSet}`);
  console.log(`Claim period active: ${claimPeriodActive}`);

  // Reset a user's claim status (if needed)
  console.log("\nResetting user1's claim status for demo...");
  await kairosKrystals.resetClaimStatus(user1.address);
  console.log("✓ User1 can now claim again");

  // Extend claim period (if needed)
  const newEndTime = Math.floor(Date.now() / 1000) + 60 * 24 * 60 * 60; // 60 days
  await kairosKrystals.extendClaimPeriod(newEndTime);
  console.log(`✓ Claim period extended to ${new Date(newEndTime * 1000).toLocaleString()}`);

  console.log("\n" + "=" * 60);
  console.log("🎉 MERKLE CLAIMS EXAMPLE COMPLETE!");
  console.log("=" * 60);
}

main()
  .then(() => process.exit(0))
  .catch(error => {
    console.error(error);
    process.exit(1);
  });
