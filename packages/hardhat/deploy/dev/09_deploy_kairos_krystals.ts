import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

const deployKairosKrystals: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, log } = hre.deployments;

  log("Deploying KairosTimeKrystals...");

  const kairosKrystals = await deploy("KairosTimeKrystals", {
    from: deployer,
    args: [], // No constructor arguments needed
    log: true,
    // Set gas limit to avoid issues
    gasLimit: 4000000,
  });

  if (kairosKrystals.newlyDeployed) {
    log(`KairosTimeKrystals deployed at ${kairosKrystals.address} using ${kairosKrystals.receipt?.gasUsed} gas`);

    // Log important information about the deployed contract
    log("=== KairosTimeKrystals Deployment Summary ===");
    log(`Contract Address: ${kairosKrystals.address}`);
    log(`Deployer: ${deployer}`);
    log(`Network: ${hre.network.name}`);
    log(`Block Number: ${kairosKrystals.receipt?.blockNumber}`);
    log("=========================================");

    // Log initial contract state
    log("=== Initial Contract State ===");
    log("✓ Transfers: DISABLED (owner can enable later)");
    log("✓ Minting: ENABLED");
    log("✓ Burning: ENABLED");
    log("✓ Supply: 0 (uncapped)");
    log("=============================");

    log("=== Next Steps ===");
    log("1. Use mint() to reward users for actions");
    log("2. Use batchMint() to reward multiple users");
    log("3. Use setTransfersEnabled(true) when ready to allow transfers");
    log("4. Use pause()/unpause() for emergency controls");
    log("==================");
  }
};

export default deployKairosKrystals;

// Tag this deployment so it can be run independently
deployKairosKrystals.tags = ["KairosTimeKrystals"];

// Skip this deployment if it's already deployed
deployKairosKrystals.skip = async (hre: HardhatRuntimeEnvironment) => {
  const { get } = hre.deployments;
  try {
    await get("KairosTimeKrystals");
    return true; // Skip if already deployed
  } catch {
    return false; // Deploy if not found
  }
};
