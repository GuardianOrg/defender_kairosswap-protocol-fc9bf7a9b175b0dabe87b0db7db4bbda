import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

const deployBaseRateOracle: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;
  const id = await hre.getChainId();
  const chainId = Number(id);
  console.log("🔍 Chain ID base rate avg oracle:", chainId);

  // Get all deployed pool rate oracles from the previous deployment
  const deployedOracles: string[] = [];

  try {
    // Get specific oracle deployments from the pool rate oracles deployment
    const allDeployments = await hre.deployments.all();

    // Define the exact oracle names we expect from 02_deploy_pool_rate_oracles.ts
    const expectedOracleNames = [
      "ReferenceRateCompound_compound_usdc_borrow_apr",
      "ReferenceRateAave_aave_usdc_borrow_apr",
      "ReferenceRateMorpho_morpho_usdc_cbbtc_borrow_apr",
      "ReferenceRateMorpho_morpho_usdc_eth_borrow_apr",
    ];

    for (const [name, deployment] of Object.entries(allDeployments)) {
      // Only include oracles that match our expected names exactly
      if (expectedOracleNames.includes(name) && deployment.address) {
        deployedOracles.push(deployment.address);
        console.log(`📋 Found oracle: ${name} at ${deployment.address}`);
      }
    }

    if (deployedOracles.length === 0) {
      console.log("⚠️  No pool rate oracles found. Make sure to deploy pool rate oracles first.");
      return;
    }

    console.log(`📊 Total oracles found: ${deployedOracles.length}`);
  } catch (error) {
    console.error("❌ Error getting deployed oracles:", error);
    throw error;
  }

  console.log("🚀 Deploying BaseSwapRate oracle...");

  try {
    const deployment = await deploy("BaseSwapRate", {
      from: deployer,
      contract: "BaseSwapRate",
      args: [deployedOracles], // Pass the array of oracle addresses to constructor
      log: true,
      autoMine: true,
      waitConfirmations: 1, // Wait for 1 confirmation on live networks
      proxy: false, // Don't use proxy, only deploy if contract changed
    });

    console.log(`✅ Successfully deployed BaseSwapRate oracle`);
    console.log(`📋 Contract address: ${deployment.address}`);
    console.log(`📊 Oracle addresses passed to constructor: ${deployedOracles.length}`);

    // Transaction deployed successfully
    if (deployment.transactionHash) {
      console.log("✅ Transaction hash:", deployment.transactionHash);
    }
  } catch (error) {
    console.error(`❌ Failed to deploy BaseSwapRate oracle:`, error);
    throw error; // Re-throw to stop the deployment process
  }
};

export default deployBaseRateOracle;

deployBaseRateOracle.tags = ["BaseRateOracle"];
// Ensure pool rate oracles are deployed first
deployBaseRateOracle.dependencies = ["PoolRateOracles"];
