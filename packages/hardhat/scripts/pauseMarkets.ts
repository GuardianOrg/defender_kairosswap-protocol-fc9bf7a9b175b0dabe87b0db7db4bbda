import { ethers } from "hardhat";
import { Wallet } from "ethers";
import password from "@inquirer/password";

async function main() {
  console.log("=== Market Pause Management Script ===");
  console.log("");

  // Get encrypted key and decrypt it
  const encryptedKey = process.env.DEPLOYER_PRIVATE_KEY_ENCRYPTED;
  if (!encryptedKey) {
    throw new Error("DEPLOYER_PRIVATE_KEY_ENCRYPTED not found in environment variables");
  }

  const pass = await password({ message: "Enter password to decrypt private key:" });
  const wallet = await Wallet.fromEncryptedJson(encryptedKey, pass);

  console.log(`Using deployer wallet: ${wallet.address}`);

  // Verify we're using the correct deployer
  if (wallet.address.toLowerCase() !== "0xFA2aba6EDC760d9xc42d1642Fd164Fb21Ce53591A".toLowerCase()) {
    throw new Error(`Wrong deployer! Expected 0xFA2aba6EDC760d9c42d1642Fd164Fb21Ce53591A, got ${wallet.address}`);
  }

  // Create provider and signer
  const provider = ethers.provider;
  const signer = wallet.connect(provider);

  // SwapCore contract
  const swapCoreAddress = "0x652C91cd2356feE8857Dc9FD69Cb036B53741725";

  console.log(`\n--- SwapCore Contract ---`);
  console.log(`Address: ${swapCoreAddress}`);

  // Create contract instance
  const swapCore = new ethers.Contract(
    swapCoreAddress,
    ["function getAllMarketIds() view returns (bytes32[])", "function pauseMarket(bytes32 marketId, bool isPaused)"],
    signer,
  );

  // Function 1: Fetch all market IDs
  console.log(`\n--- Fetching All Market IDs ---`);
  const allMarketIds = await swapCore.getAllMarketIds();
  console.log(`Found ${allMarketIds.length} market IDs:`);

  allMarketIds.forEach((marketId: string, index: number) => {
    console.log(`${index + 1}. ${marketId}`);
  });

  // Function 2: Pause all markets (will skip if already paused)
  console.log(`\n--- Pausing Markets ---`);
  let successCount = 0;
  let failCount = 0;
  let alreadyPausedCount = 0;

  for (let i = 0; i < allMarketIds.length; i++) {
    const marketId = allMarketIds[i];
    try {
      console.log(`\nPausing market ${i + 1}/${allMarketIds.length}: ${marketId}`);
      const tx = await swapCore.pauseMarket(marketId, true);
      console.log(`  Transaction hash: ${tx.hash}`);

      const receipt = await tx.wait();
      console.log(`  ✅ Market paused successfully! Gas used: ${receipt.gasUsed.toString()}`);
      successCount++;
    } catch (error) {
      // Check if error is because market is already paused
      if (error.message.includes("already paused") || error.message.includes("MarketAlreadyPaused")) {
        console.log(`  ⏸️  Market already paused, skipping`);
        alreadyPausedCount++;
      } else {
        console.error(`  ❌ Error pausing market ${marketId}:`, error.message);
        failCount++;
      }
    }
  }

  console.log(`\n--- Summary ---`);
  console.log(`Successfully paused: ${successCount} markets`);
  console.log(`Already paused: ${alreadyPausedCount} markets`);
  console.log(`Failed to pause: ${failCount} markets`);

  console.log(`\n--- Script completed ---`);
}

main()
  .then(() => process.exit(0))
  .catch(error => {
    console.error(error);
    process.exit(1);
  });
