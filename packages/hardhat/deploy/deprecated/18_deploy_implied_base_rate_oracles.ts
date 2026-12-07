import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

/**
 * List of market IDs to deploy ImpliedBaseRate oracles for
 * Add your market IDs here (bytes32 hex strings starting with 0x)
 */

// Local/testnet market IDs
const LOCAL_MARKET_IDS: string[] = [
  // "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
];

// Sepolia market IDs
const SEPOLIA_MARKET_IDS: string[] = [
  // Add your Sepolia market IDs here
];

// Base mainnet market IDs
const BASE_MARKET_IDS: string[] = [
  // Add your Base mainnet market IDs here
  "0xf0acc2cd18052975cc6b469e6f6a34aedcde63da995086855e9a1fdd257de351",
  "0xbcebbf16fe76391f54287f93159dc814fd6a632ce9e7f0c168c3b4fafa44b771",
];

const deployImpliedBaseRateOracles: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, get } = hre.deployments;
  const id = await hre.getChainId();
  const chainId = Number(id);

  console.log("🔍 Chain ID:", chainId);
  console.log("🌐 Network:", hre.network.name);
  console.log("📋 Deployer:", deployer);

  // Get SwapCore contract
  let swapCoreDeployment;
  try {
    swapCoreDeployment = await get("SwapCore");
    console.log(`✅ SwapCore found at: ${swapCoreDeployment.address}`);
  } catch {
    console.log("⚠️ SwapCore not found. Skipping ImpliedBaseRate oracle deployment.");
    return;
  }

  // Get market IDs for the current network
  const MARKET_IDS_BY_NETWORK: Record<string, string[]> = {
    hardhat: LOCAL_MARKET_IDS,
    localhost: LOCAL_MARKET_IDS,
    sepolia: SEPOLIA_MARKET_IDS,
    base: BASE_MARKET_IDS,
  };

  const marketIds = MARKET_IDS_BY_NETWORK[hre.network.name] || [];

  if (marketIds.length === 0) {
    console.log(`⚠️ No market IDs configured for network '${hre.network.name}'.`);
    console.log(`   Add market IDs to the ${hre.network.name.toUpperCase()}_MARKET_IDS array.`);
    return;
  }

  console.log(`🚀 Deploying ${marketIds.length} ImpliedBaseRate oracle(s)...`);

  // Deploy contracts one by one to avoid nonce conflicts
  for (let i = 0; i < marketIds.length; i++) {
    const marketId = marketIds[i];

    // Validate it's a bytes32 hex string
    if (!marketId.startsWith("0x") || marketId.length !== 66) {
      console.log(`⚠️ Invalid market ID format: ${marketId}. Must be 32-byte hex (66 chars). Skipping.`);
      continue;
    }

    // Create deployment name from market ID (shortened for readability)
    const marketIdShort = marketId.slice(0, 10);
    const deploymentName = `ImpliedBaseRate_${marketIdShort}`;

    console.log(`\n🚀 Deploying ${deploymentName}...`);
    console.log(`📊 Parameters:`);
    console.log(`   - Market ID: ${marketId}`);
    console.log(`   - SwapCore: ${swapCoreDeployment.address}`);

    // Get library addresses for linking
    let swapFormulas, utils;
    try {
      swapFormulas = await get("SwapFormulas");
      utils = await get("Utils");
    } catch (error) {
      console.error(`❌ Required libraries not found. Make sure SwapFormulas and Utils are deployed.`);
      console.error(error);
      continue;
    }

    try {
      const deployment = await deploy(deploymentName, {
        from: deployer,
        contract: "ImpliedBaseRate",
        args: [swapCoreDeployment.address, marketId],
        libraries: {
          SwapFormulas: swapFormulas.address,
          Utils: utils.address,
        },
        log: true,
        autoMine: true,
        waitConfirmations: 1,
        proxy: false,
      });

      console.log(`✅ Successfully deployed ${deploymentName}`);
      console.log(`📋 Contract address: ${deployment.address}`);

      // Get the description from the deployed contract
      try {
        const impliedBaseRate = await hre.ethers.getContractAt("ImpliedBaseRate", deployment.address);
        const description = await impliedBaseRate.description();
        console.log(`📝 Description: ${description}`);
      } catch (error) {
        console.log(`⚠️ Could not fetch description: ${error}`);
      }

      if (deployment.transactionHash) {
        console.log("✅ Transaction hash:", deployment.transactionHash);
      }

      // Add a small delay between deployments to ensure nonces are properly managed
      if (i < marketIds.length - 1) {
        console.log("⏳ Waiting 2 seconds before next deployment...");
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
    } catch (error) {
      console.error(`❌ Failed to deploy ${deploymentName}:`, error);
      // Continue with next deployment instead of throwing
      console.log("⏭️  Continuing with next deployment...");
    }
  }

  console.log("\n✅ ImpliedBaseRate oracle deployment complete!");
};

export default deployImpliedBaseRateOracles;

deployImpliedBaseRateOracles.tags = ["ImpliedBaseRate"];
deployImpliedBaseRateOracles.dependencies = ["SwapCore"];
