/* eslint-disable @typescript-eslint/no-unused-vars */
import { ethers } from "hardhat";
import { MerkleTree } from "merkletreejs";
import { keccak256 } from "ethers";

/**
 * Simple Merkle Claims Example for KairosKrystals
 */

async function main() {
  console.log("🌳 Simple Merkle Claims Example");
  console.log("=".repeat(50));

  const signers = await ethers.getSigners();
  const owner = signers[0];
  const user1 = signers[1] || signers[0];
  const user2 = signers[2] || signers[0];
  const user3 = signers[3] || signers[0];

  console.log(`Available signers: ${signers.length}`);

  // Deploy contract
  const KairosKrystalsFactory = await ethers.getContractFactory("KairosKrystals");
  const kairosKrystals = await KairosKrystalsFactory.deploy();
  await kairosKrystals.waitForDeployment();

  console.log("Contract deployed to:", await kairosKrystals.getAddress());

  // STEP 1: Create claim data
  console.log("\n📋 STEP 1: Create Claim Data");
  console.log("-".repeat(30));

  const claimData = [
    { address: user1.address, amount: ethers.parseEther("1000") },
    { address: user2.address, amount: ethers.parseEther("2500") },
    { address: user3.address, amount: ethers.parseEther("500") },
  ];

  console.log("Claim data:");
  claimData.forEach((claim, i) => {
    console.log(`  ${i + 1}. ${claim.address.slice(0, 8)}... - ${ethers.formatEther(claim.amount)} KK`);
  });

  // STEP 2: Generate merkle tree
  console.log("\n🌳 STEP 2: Generate Merkle Tree");
  console.log("-".repeat(30));

  const leaves = claimData.map(claim =>
    keccak256(ethers.solidityPacked(["address", "uint256"], [claim.address, claim.amount])),
  );

  const tree = new MerkleTree(leaves, keccak256, { sortPairs: true });
  const root = tree.getHexRoot();

  console.log("✓ Merkle tree generated");
  console.log(`Root: ${root}`);

  // STEP 3: Set merkle root in contract
  console.log("\n🔗 STEP 3: Set Merkle Root");
  console.log("-".repeat(30));

  const claimPeriodEnd = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60; // 30 days
  await kairosKrystals.setMerkleRoot(root, claimPeriodEnd);

  console.log("✓ Merkle root set in contract");
  console.log(`Claim period ends: ${new Date(claimPeriodEnd * 1000).toLocaleString()}`);

  // STEP 4: Users claim tokens
  console.log("\n💰 STEP 4: Users Claim Tokens");
  console.log("-".repeat(30));

  for (let i = 0; i < claimData.length; i++) {
    const claim = claimData[i];
    const userSigner = await ethers.getSigner(claim.address);

    console.log(`\nUser ${i + 1} (${claim.address.slice(0, 8)}...):`);

    // Generate proof
    const leaf = keccak256(ethers.solidityPacked(["address", "uint256"], [claim.address, claim.amount]));
    const proof = tree.getHexProof(leaf);

    // Check if can claim
    const canClaim = await kairosKrystals.canClaim(claim.address, claim.amount, proof);
    console.log(`  Can claim: ${canClaim}`);

    if (canClaim) {
      try {
        await kairosKrystals.connect(userSigner).claimTokens(claim.amount, proof, `Claim ${i + 1}`);
        console.log(`  ✅ Claimed ${ethers.formatEther(claim.amount)} KK`);
      } catch (error) {
        console.log(`  ❌ Claim failed: ${error.message}`);
      }
    }
  }

  // STEP 5: Check balances
  console.log("\n📊 STEP 5: Final Balances");
  console.log("-".repeat(30));

  for (let i = 0; i < claimData.length; i++) {
    const claim = claimData[i];
    const balance = await kairosKrystals.balanceOf(claim.address);
    console.log(`User ${i + 1}: ${ethers.formatEther(balance)} KK`);
  }

  console.log("\n" + "=" * 50);
  console.log("🎉 MERKLE CLAIMS EXAMPLE COMPLETE!");
  console.log("=".repeat(50));
}

main()
  .then(() => process.exit(0))
  .catch(error => {
    console.error(error);
    process.exit(1);
  });
