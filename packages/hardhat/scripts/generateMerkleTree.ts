import { ethers } from "hardhat";
import { MerkleTree } from "merkletreejs";
import { keccak256 } from "ethers";
import * as fs from "fs";

/**
 * Utility script to generate merkle trees for KairosKrystals claims
 * Use this to create merkle trees for your actual token distributions
 */

interface ClaimData {
  address: string;
  amount: string; // In ether units (e.g., "1000" for 1000 tokens)
  reason?: string;
}

async function generateMerkleTree() {
  console.log("🌳 Merkle Tree Generator for KairosKrystals");
  console.log("=".repeat(60));

  // STEP 1: Define your claim data
  // Replace this with your actual user data
  const claimData: ClaimData[] = [
    { address: "0x1234567890123456789012345678901234567890", amount: "1000", reason: "Early adopter" },
    { address: "0x2345678901234567890123456789012345678901", amount: "2500", reason: "Active trader" },
    { address: "0x3456789012345678901234567890123456789012", amount: "500", reason: "New user" },
    { address: "0x4567890123456789012345678901234567890123", amount: "5000", reason: "VIP member" },
    { address: "0x5678901234567890123456789012345678901234", amount: "1500", reason: "Referral bonus" },
    // Add more users as needed...
  ];

  console.log("📋 Claim Data:");
  claimData.forEach((claim, i) => {
    console.log(`  ${i + 1}. ${claim.address} - ${claim.amount} KK (${claim.reason || "No reason"})`);
  });

  // STEP 2: Generate merkle tree
  console.log("\n🌳 Generating Merkle Tree...");

  // Convert amounts to wei
  const leaves = claimData.map(claim =>
    keccak256(ethers.solidityPacked(["address", "uint256"], [claim.address, ethers.parseEther(claim.amount)])),
  );

  const tree = new MerkleTree(leaves, keccak256, { sortPairs: true });
  const root = tree.getHexRoot();

  console.log("✅ Merkle tree generated successfully!");
  console.log(`Root: ${root}`);
  console.log(`Total claims: ${claimData.length}`);

  // STEP 3: Generate proofs for each user
  console.log("\n🔐 Generating Proofs for Each User:");
  console.log("-".repeat(50));

  const proofs: { [address: string]: string[] } = {};

  for (let i = 0; i < claimData.length; i++) {
    const claim = claimData[i];
    const leaf = keccak256(
      ethers.solidityPacked(["address", "uint256"], [claim.address, ethers.parseEther(claim.amount)]),
    );
    const proof = tree.getHexProof(leaf);
    proofs[claim.address] = proof;

    console.log(`\nUser ${i + 1}: ${claim.address}`);
    console.log(`  Amount: ${claim.amount} KK`);
    console.log(`  Proof: [${proof.map(p => `"${p}"`).join(", ")}]`);
  }

  // STEP 4: Generate contract call data
  console.log("\n📝 Contract Setup Commands:");
  console.log("-".repeat(50));

  const claimPeriodEnd = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60; // 30 days
  console.log(`\n1. Set merkle root in contract:`);
  console.log(`   await kairosKrystals.setMerkleRoot("${root}", ${claimPeriodEnd});`);

  console.log(`\n2. Claim period ends: ${new Date(claimPeriodEnd * 1000).toLocaleString()}`);

  // STEP 5: Generate frontend integration code
  console.log("\n💻 Frontend Integration Code:");
  console.log("-".repeat(50));

  console.log(`
// Frontend code to check and claim tokens
async function checkClaim(userAddress: string, amount: string) {
  const leaf = keccak256(ethers.solidityPacked(["address", "uint256"], [userAddress, ethers.parseEther(amount)]));
  const proof = proofs[userAddress];
  
  if (!proof) {
    throw new Error("No claim available for this address");
  }
  
  // Check if user can claim
  const canClaim = await kairosKrystals.canClaim(userAddress, ethers.parseEther(amount), proof);
  
  if (canClaim) {
    // User can claim
    const tx = await kairosKrystals.claimTokens(ethers.parseEther(amount), proof, "User claim");
    await tx.wait();
    console.log("Claim successful!");
  } else {
    console.log("Cannot claim or already claimed");
  }
}
`);

  // STEP 6: Save data to file (optional)
  console.log("\n💾 Saving data to file...");

  const outputData = {
    merkleRoot: root,
    claimPeriodEnd: claimPeriodEnd,
    totalClaims: claimData.length,
    claims: claimData.map(claim => ({
      address: claim.address,
      amount: claim.amount,
      reason: claim.reason,
      proof: proofs[claim.address],
    })),
  };

  fs.writeFileSync("merkleData.json", JSON.stringify(outputData, null, 2));
  console.log("✅ Data saved to merkleData.json");

  console.log("\n" + "=".repeat(60));
  console.log("🎉 MERKLE TREE GENERATION COMPLETE!");
  console.log("=".repeat(60));
  console.log("\nNext steps:");
  console.log("1. Deploy your KairosKrystals contract");
  console.log("2. Call setMerkleRoot() with the generated root");
  console.log("3. Users can now claim with their proofs");
  console.log("4. Use the frontend code to integrate claims in your dApp");
}

// Run the generator
generateMerkleTree()
  .then(() => process.exit(0))
  .catch(error => {
    console.error(error);
    process.exit(1);
  });
