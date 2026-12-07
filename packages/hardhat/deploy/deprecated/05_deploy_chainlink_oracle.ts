import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

/**
 * Deploys the ChainlinkFunctionOracle (ChainlinkFunctionsConsumer)
 * This oracle fetches SOFR rates from the New York Fed API using Chainlink Functions
 *
 * @param hre HardhatRuntimeEnvironment object.
 */
const deployChainlinkOracle: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

  // Add a delay to ensure proper nonce management after OracleFactory
  console.log("⏳ Waiting 5 seconds for nonce synchronization...");
  await new Promise(resolve => setTimeout(resolve, 5000));

  console.log("🚀 Deploying ChainlinkFunctionOracle...");
  console.log("Deployer:", deployer);

  // Deploy the ChainlinkFunctionsConsumer contract
  const chainlinkOracle = await deploy("ChainlinkFunctionsConsumer", {
    from: deployer,
    args: [],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
  });
  console.log("🚀 ChainlinkFunctionOracle deployment fails in Hardhat for unknown reasons");
  console.log("🚀 DEPLOY WITH REMIX IF NEEDED");

  console.log("✅ ChainlinkFunctionOracle deployed successfully!");
  console.log("Contract Address:", chainlinkOracle.address);
  console.log("Contract Name: ChainlinkFunctionsConsumer");
  console.log("Network:", hre.network.name);

  // // Log important contract details
  // console.log("\n📋 Contract Details:");
  // console.log("- Description: SOFR");
  // console.log("- Decimals: 18");
  // console.log("- Router: 0xb83E47C2bC239B3bf370bc41e1459A34b41238D0 (Sepolia)");
  // console.log("- Gas Limit: 300,000");
  // console.log("- DON ID: fun-ethereum-sepolia-1");

  // console.log("\n⚠️  Important Notes:");
  // console.log("- This contract is configured for Sepolia testnet");
  // console.log("- You need a Chainlink Functions subscription ID to use it");
  // console.log("- The contract fetches SOFR rates from NY Fed API");
  // console.log("- Only the contract owner can send requests");

  // console.log("\n🔗 Next Steps:");
  // console.log("1. Get testnet LINK and ETH from: https://faucets.chain.link/");
  // console.log("2. Create a Chainlink Functions subscription");
  // console.log("3. Fund your subscription with LINK");
  // console.log("4. Call sendRequest() with your subscription ID");
};

export default deployChainlinkOracle;

// Tags are useful if you have multiple deploy files and only want to run one of them.
// e.g. yarn deploy --tags ChainlinkOracle
deployChainlinkOracle.tags = ["ChainlinkOracle"];

// Ensure this runs after OracleFactory deployment to avoid nonce conflicts
deployChainlinkOracle.dependencies = ["OracleFactory"];
