import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

type TWAPOracleConfig = {
  referenceOracleDeploymentName: string; // Name of the deployed reference oracle contract
  maxAgeSec: number; // Maximum age in seconds before oracle is considered stale
  description: string; // Human-readable description
};

// Configuration for different networks
const localDeploy: TWAPOracleConfig[] = [
  {
    referenceOracleDeploymentName: "BaseSwapRate",
    maxAgeSec: 60 * 60, // 1 hour
    description: "TWAP Oracle - Base Swap Rate",
  },
];

const publicDeploy = (): TWAPOracleConfig[] => {
  return [
    {
      referenceOracleDeploymentName: "ReferenceRateCompound_compound_usdc_borrow_apr",
      maxAgeSec: 60 * 60, // 1 hour
      description: "COMPOUND TWAR Oracle",
    },
    {
      referenceOracleDeploymentName: "ReferenceRateAave_aave_usdc_borrow_apr",
      maxAgeSec: 60 * 60, // 1 hour
      description: "AAVE TWAR Oracle",
    },
    {
      referenceOracleDeploymentName: "ReferenceRateMorpho_morpho_usdc_cbbtc_borrow_apr",
      maxAgeSec: 60 * 60, // 1 hour
      description: "MORPHO cbBTC TWAR Oracle",
    },
    {
      referenceOracleDeploymentName: "ReferenceRateMorpho_morpho_usdc_eth_borrow_apr",
      maxAgeSec: 60 * 60, // 1 hour
      description: "MORPHO ETH TWAR Oracle",
    },
  ];
};

// Sepolia mock deployment names — same deployment names as publicDeploy so
// downstream scripts (17_deploy_base_markets) find them by name, but deployed
// as ReferenceRate (never-stale mock oracle) instead of TWAPOracle.
const sepoliaMockDeploymentNames = [
  "TWAPOracle_compound_twar_oracle",
  "TWAPOracle_aave_twar_oracle",
  "TWAPOracle_morpho_cbbtc_twar_oracle",
  "TWAPOracle_morpho_eth_twar_oracle",
];

const deployTWAPOracle: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;
  const id = await hre.getChainId();
  const chainId = Number(id);
  console.log("🔍 Chain ID TWAP Oracle:", chainId);

  // ===== SEPOLIA: deploy ReferenceRate mocks instead of real TWAR oracles =====
  if (hre.network.name === "sepolia") {
    console.log("📋 Sepolia: deploying ReferenceRate mock oracles as base rate oracles (never stale)");

    for (let i = 0; i < sepoliaMockDeploymentNames.length; i++) {
      const deploymentName = sepoliaMockDeploymentNames[i];
      console.log(`🚀 Deploying ${deploymentName} as ReferenceRate (mock)...`);

      try {
        const deployment = await deploy(deploymentName, {
          from: deployer,
          contract: "ReferenceRate",
          args: [], // ReferenceRate has no constructor args
          log: true,
          autoMine: true,
          waitConfirmations: 1,
          proxy: false,
        });

        console.log(`✅ Deployed ${deploymentName} (ReferenceRate mock) at: ${deployment.address}`);

        if (i < sepoliaMockDeploymentNames.length - 1) {
          console.log("⏳ Waiting 2 seconds before next deployment...");
          await new Promise(resolve => setTimeout(resolve, 2000));
        }
      } catch (error) {
        console.error(`❌ Failed to deploy ${deploymentName}:`, error);
        throw error;
      }
    }
    return;
  }

  // ===== Other networks: deploy real TWAPOracle contracts =====
  const ORACLES_BY_NETWORK: Record<string, TWAPOracleConfig[]> = {
    hardhat: localDeploy,
    localhost: localDeploy,
    base: publicDeploy(),
  };

  const networkName = hre.network.name;
  const items = ORACLES_BY_NETWORK[networkName] || [];

  if (items.length === 0) {
    console.log(`No TWAP oracle configs for network '${networkName}'. Skipping.`);
    return;
  }

  // Deploy contracts one by one to avoid nonce conflicts
  for (let i = 0; i < items.length; i++) {
    const item = items[i];

    // Get the reference spot rate address
    let referenceSpotRateAddress: string;

    try {
      const referenceOracle = await hre.deployments.get(item.referenceOracleDeploymentName);
      referenceSpotRateAddress = referenceOracle.address;
      console.log(`📋 Using ${item.referenceOracleDeploymentName} as reference: ${referenceSpotRateAddress}`);
    } catch {
      console.log(`⚠️  ${item.referenceOracleDeploymentName} not found. Skipping ${item.description}.`);
      continue;
    }

    // Create deployment name from description
    const suffix = item.description
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 32);

    const deploymentName = `TWAPOracle_${suffix}`;

    console.log(`🚀 Deploying ${deploymentName}...`);
    console.log(`📊 Parameters:`);
    console.log(`   - Reference Spot Rate Address: ${referenceSpotRateAddress}`);
    console.log(`   - Max Age (seconds): ${item.maxAgeSec}`);

    try {
      const deployment = await deploy(deploymentName, {
        from: deployer,
        contract: "TWAPOracle",
        args: [referenceSpotRateAddress, item.maxAgeSec, item.description],
        log: true,
        autoMine: true,
        waitConfirmations: 1,
        proxy: false,
      });

      console.log(`✅ Successfully deployed ${deploymentName}`);
      console.log(`📋 Contract address: ${deployment.address}`);
      console.log(`📊 Initial rate index: 1e18 (WAD)`);
      console.log(`📊 Buffer size: 1440 checkpoints (30 days at 30min intervals)`);

      if (deployment.transactionHash) {
        console.log("✅ Transaction hash:", deployment.transactionHash);
      }

      // Add a small delay between deployments to ensure nonces are properly managed
      if (i < items.length - 1) {
        console.log("⏳ Waiting 2 seconds before next deployment...");
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
    } catch (error) {
      console.error(`❌ Failed to deploy ${deploymentName}:`, error);
      throw error;
    }
  }
};

export default deployTWAPOracle;

deployTWAPOracle.tags = ["TWAPOracle"];
// Ensure base rate oracle is deployed first
// deployTWAPOracle.dependencies = ["BaseRateOracle"];
