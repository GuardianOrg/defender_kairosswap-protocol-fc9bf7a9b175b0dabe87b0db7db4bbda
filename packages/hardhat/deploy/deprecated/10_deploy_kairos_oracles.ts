import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

/**
 * Deploys multiple versions of KairosOracle contracts with different descriptions
 * This allows for multiple oracle instances with different configurations
 *
 * @param hre HardhatRuntimeEnvironment object.
 */
const deployKairosOracles: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, log } = hre.deployments;

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const maxHour = 60 * 60; // 1 hour
  const max8Hours = 60 * 60 * 8; // 8 hours
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const maxDay = 60 * 60 * 24; // 24 hours

  // Configuration for different oracle instances
  const oracleConfigs = [
    // {
    //   name: "KairosOracle_SOFR",
    //   description: "Secured Overnight Financing Rate (SOFR)",
    //   maxAgeSec: maxDay, // 24 hours
    // },
    // {
    //   name: "KairosOracle_US30yrMortgage",
    //   description: "US 30yr Mortgage Rate",
    //   maxAgeSec: maxDay, // 24 hours
    // },
    // {
    //   name: "KairosOracle_Aave",
    //   description: "Aave USDC Borrow APR",
    //   maxAgeSec: maxHour, // 1 hour
    // },
    // {
    //   name: "KairosOracle_Morpho",
    //   description: "Morpho USDC/cbBTC Borrow APR",
    //   maxAgeSec: maxHour, // 1 hour
    // },
    // {
    //   name: "KairosOracle_Ethena",
    //   description: "Ethena sUSDe Yield",
    //   maxAgeSec: maxHour, // 1 hour
    // },
    // {
    //   name: "KairosOracle_HyperBTC",
    //   description: "Hyperliquid BTC Funding Rate",
    //   maxAgeSec: max8Hours, // 8 hours
    // },
    {
      name: "KairosOracle_HyperBTC_TWAR",
      description: "Hyperliquid BTC Funding TWARate",
      maxAgeSec: max8Hours, // 8 hours
    },
  ];

  log("🚀 Deploying Multiple KairosOracle Instances...");
  log(`Deployer: ${deployer}`);
  log(`Network: ${hre.network.name}`);
  log(`Total Oracles to Deploy: ${oracleConfigs.length}`);

  const deployedOracles: Array<{
    name: string;
    address: string;
    description: string;
    gasUsed?: number;
  }> = [];

  // Deploy each oracle instance
  for (let i = 0; i < oracleConfigs.length; i++) {
    const config = oracleConfigs[i];

    log(`\n📡 Deploying ${config.name}...`);
    log(`Description: ${config.description}`);

    try {
      const oracle = await deploy(config.name, {
        from: deployer,
        contract: "KairosOracleBeta", // Use the actual contract name
        args: [config.description, config.maxAgeSec],
        log: true,
        autoMine: true,
        waitConfirmations: 1,
        gasLimit: 2000000, // Set gas limit to avoid issues
        skipIfAlreadyDeployed: true,
      });

      if (oracle.newlyDeployed) {
        deployedOracles.push({
          name: config.name,
          address: oracle.address,
          description: config.description,
          gasUsed: oracle.receipt?.gasUsed ? Number(oracle.receipt.gasUsed) : undefined,
        });

        log(`✅ ${config.name} deployed successfully!`);
        log(`   Address: ${oracle.address}`);
        log(`   Gas Used: ${oracle.receipt?.gasUsed}`);
      } else {
        log(`⚠️  ${config.name} already deployed at ${oracle.address}`);
        deployedOracles.push({
          name: config.name,
          address: oracle.address,
          description: config.description,
        });
      }
    } catch (error) {
      log(`❌ Failed to deploy ${config.name}: ${error}`);
    }

    // Add a small delay between deployments to avoid nonce issues
    if (i < oracleConfigs.length - 1) {
      log("⏳ Waiting 2 seconds before next deployment...");
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }

  // Summary of all deployed oracles
  log("\n" + "=".repeat(60));
  log("📋 KAIROS ORACLES DEPLOYMENT SUMMARY");
  log("=".repeat(60));

  deployedOracles.forEach((oracle, index) => {
    log(`\n${index + 1}. ${oracle.name}`);
    log(`   Address: ${oracle.address}`);
    log(`   Description: ${oracle.description}`);
    if (oracle.gasUsed) {
      log(`   Gas Used: ${oracle.gasUsed}`);
    }
  });

  log("\n" + "=".repeat(60));
  log("🔧 ORACLE MANAGEMENT");
  log("=".repeat(60));
  log("Each oracle can be managed independently:");
  log("• setReferenceRate(uint256 newValue) - Update the reference rate");
  log("• getRate() - Get current rate and validity status");
  log("• latestRoundData() - Get Chainlink-compatible data");
  log("• decimals() - Returns 18 (WAD format)");
  log("• description() - Get oracle description");

  log("\n⚠️  IMPORTANT NOTES:");
  log("• All oracles start with reference rate = 0");
  log("• Use setReferenceRate() to set actual rates after deployment");
  log("• Rates should be in WAD format (18 decimals)");
  log("• Only the owner can update reference rates");

  log("\n🔗 NEXT STEPS:");
  log("1. Set appropriate reference rates for each oracle");
  log("2. Test oracle functionality with getRate()");
  log("3. Integrate with SwapCore contracts as needed");
  log("4. Consider implementing rate update automation");

  log("\n✅ KairosOracle deployment completed successfully!");
};

export default deployKairosOracles;

// Tag this deployment so it can be run independently
deployKairosOracles.tags = ["KairosOracles"];

// Skip this deployment if all oracles are already deployed
deployKairosOracles.skip = async (hre: HardhatRuntimeEnvironment) => {
  const { get } = hre.deployments;

  const oracleNames = [
    // "KairosOracle_SOFR",
    // "KairosOracle_US30yrMortgage",
    // "KairosOracle_Aave",
    // "KairosOracle_Morpho",
    // "KairosOracle_Ethena",
    // "KairosOracle_HyperBTC",
    "KairosOracle_HyperBTC_TWAR",
  ];

  try {
    // Check if all oracles are already deployed
    for (const name of oracleNames) {
      await get(name);
    }
    return true; // Skip if all are already deployed
  } catch {
    return false; // Deploy if any are missing
  }
};
