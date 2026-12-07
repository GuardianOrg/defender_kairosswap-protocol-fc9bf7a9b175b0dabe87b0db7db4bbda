/* eslint-disable @typescript-eslint/no-unused-vars */
import { ethers } from "hardhat";
import { KairosKrystals } from "../typechain-types";
import { MerkleTree } from "merkletreejs";
import { keccak256 } from "ethers";

/**
 * Example script showing different minting strategies for KairosKrystals
 * This demonstrates how to use all the minting methods without upgrading the contract
 */

async function main() {
  const [owner, user1, user2, user3, user4, user5] = await ethers.getSigners();

  // Deploy contract
  const KairosKrystalsFactory = await ethers.getContractFactory("KairosKrystals");
  const kairosKrystals = await KairosKrystalsFactory.deploy();
  await kairosKrystals.waitForDeployment();

  console.log("KairosKrystals deployed to:", await kairosKrystals.getAddress());
  console.log("=" * 60);

  // Strategy 1: Individual Minting (for small scale)
  console.log("\n1. Individual Minting Strategy");
  console.log("-".repeat(40));

  await kairosKrystals.mint(user1.address, ethers.parseEther("1000"), "Individual reward");
  await kairosKrystals.mint(user2.address, ethers.parseEther("500"), "Individual reward");

  console.log("✓ Minted to individual users");
  console.log(`User1 balance: ${ethers.formatEther(await kairosKrystals.balanceOf(user1.address))} KK`);
  console.log(`User2 balance: ${ethers.formatEther(await kairosKrystals.balanceOf(user2.address))} KK`);

  // Strategy 2: Batch Minting (for medium scale)
  console.log("\n2. Batch Minting Strategy");
  console.log("-".repeat(40));

  const recipients = [user3.address, user4.address, user5.address];
  const amounts = [ethers.parseEther("2000"), ethers.parseEther("1500"), ethers.parseEther("3000")];

  await kairosKrystals.batchMint(recipients, amounts, "Batch rewards");

  console.log("✓ Batch minted to multiple users");
  for (let i = 0; i < recipients.length; i++) {
    const balance = await kairosKrystals.balanceOf(recipients[i]);
    console.log(`User${i + 3} balance: ${ethers.formatEther(balance)} KK`);
  }

  // Strategy 3: Merkle Tree Claims (for large scale)
  console.log("\n3. Merkle Tree Claims Strategy");
  console.log("-".repeat(40));

  // Create merkle tree for claims
  const claimData = [
    { address: user1.address, amount: ethers.parseEther("500") },
    { address: user2.address, amount: ethers.parseEther("750") },
    { address: user3.address, amount: ethers.parseEther("1000") },
    { address: user4.address, amount: ethers.parseEther("2500") },
    { address: user5.address, amount: ethers.parseEther("5000") },
  ];

  // Generate merkle tree
  const leaves = claimData.map(item =>
    keccak256(ethers.solidityPacked(["address", "uint256"], [item.address, item.amount])),
  );
  const tree = new MerkleTree(leaves, keccak256, { sortPairs: true });
  const root = tree.getHexRoot();

  // Set merkle root in contract
  const claimPeriodEnd = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60; // 30 days
  await kairosKrystals.setMerkleRoot(root, claimPeriodEnd);

  console.log("✓ Merkle root set in contract");
  console.log(`Claim period ends: ${new Date(claimPeriodEnd * 1000).toLocaleString()}`);

  // Users claim their tokens
  for (const claim of claimData) {
    const leaf = keccak256(ethers.solidityPacked(["address", "uint256"], [claim.address, claim.amount]));
    const proof = tree.getHexProof(leaf);

    // Check if user can claim
    const canClaim = await kairosKrystals.canClaim(claim.address, claim.amount, proof);
    console.log(`User ${claim.address.slice(0, 6)}... can claim: ${canClaim}`);

    if (canClaim) {
      // User claims tokens
      const userSigner = await ethers.getSigner(claim.address);
      await kairosKrystals.connect(userSigner).claimTokens(claim.amount, proof, "Merkle claim reward");
      console.log(`✓ User claimed ${ethers.formatEther(claim.amount)} KK`);
    }
  }

  // Strategy 4: Hybrid Approach
  console.log("\n4. Hybrid Approach");
  console.log("-".repeat(40));

  // Reset some claim statuses for demonstration
  await kairosKrystals.resetClaimStatus(user1.address);
  await kairosKrystals.resetClaimStatus(user2.address);

  console.log("✓ Reset claim status for some users");
  console.log("Now you can use both batch minting AND merkle claims together");

  // Strategy 5: Special Minting Functions
  console.log("\n5. Special Minting Functions");
  console.log("-".repeat(40));

  // Mint with expiration (for time-limited rewards)
  const expirationTime = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60; // 7 days
  await kairosKrystals.mintWithExpiration(
    user1.address,
    ethers.parseEther("100"),
    "Time-limited reward",
    expirationTime,
  );

  // Mint with vesting (for locked rewards)
  const vestingDuration = 30 * 24 * 60 * 60; // 30 days
  await kairosKrystals.mintWithVesting(user2.address, ethers.parseEther("200"), "Vested reward", vestingDuration);

  console.log("✓ Minted time-limited and vested rewards");

  // Display final balances
  console.log("\n" + "=" * 60);
  console.log("FINAL BALANCES");
  console.log("=" * 60);

  for (let i = 1; i <= 5; i++) {
    const user = await ethers.getSigner(`user${i}`);
    const balance = await kairosKrystals.balanceOf(user.address);
    console.log(`User${i}: ${ethers.formatEther(balance)} KK`);
  }

  // Display claim statistics
  const [totalClaimed, merkleRootSet, claimPeriodActive] = await kairosKrystals.getClaimStats();
  console.log(`\nClaim Statistics:`);
  console.log(`- Merkle root set: ${merkleRootSet}`);
  console.log(`- Claim period active: ${claimPeriodActive}`);

  console.log("\n" + "=" * 60);
  console.log("ALL STRATEGIES IMPLEMENTED SUCCESSFULLY!");
  console.log("=" * 60);
}

main()
  .then(() => process.exit(0))
  .catch(error => {
    console.error(error);
    process.exit(1);
  });
