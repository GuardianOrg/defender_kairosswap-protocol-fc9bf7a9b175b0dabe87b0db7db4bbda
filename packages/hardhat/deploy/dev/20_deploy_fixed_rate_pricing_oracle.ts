import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import { parseUnits } from "ethers";

type ForecastOracleConfig = {
  description: string;
  maxAgeSec: number;
  maxRateChangeWad: bigint;
  maxRateBoundWad: bigint;
  minRateBoundWad: bigint;
  absoluteMaxRate: bigint;
  absoluteMinRate: bigint;
  minUpdateIntervalSec: number;
  tenorBuckets: number[]; // seconds
  initialSigners: string[]; // authorized signer addresses
  requiredSignatures: number;
};

const TENOR_7D = 7 * 86400;
const TENOR_14D = 14 * 86400;
const TENOR_30D = 30 * 86400;
const TENOR_60D = 60 * 86400;
const TENOR_90D = 90 * 86400;
const TENOR_180D = 180 * 86400;
const TENOR_365D = 365 * 86400;

const DEFAULT_TENOR_BUCKETS = [TENOR_7D, TENOR_14D, TENOR_30D, TENOR_60D, TENOR_90D, TENOR_180D, TENOR_365D];

// KMS-derived signer address — set via KMS_ORACLE_SIGNER_ADDRESS env var before deployment
const KMS_ORACLE_SIGNER_ADDRESS = process.env.KMS_ORACLE_SIGNER_ADDRESS || "";

const publicDeploy = (): ForecastOracleConfig[] => {
  if (!KMS_ORACLE_SIGNER_ADDRESS) {
    throw new Error(
      "KMS_ORACLE_SIGNER_ADDRESS env var is required for public network deployments. " +
        "Derive it from the KMS public key before deploying.",
    );
  }

  return [
    {
      description: "Aave USDC Fixed Rate Forecast",
      maxAgeSec: 60 * 60 * 24, // 24 hours
      maxRateChangeWad: parseUnits("0.02", 18), // 2%
      maxRateBoundWad: parseUnits("0.50", 18), // 50%
      minRateBoundWad: 0n, // 0%
      absoluteMaxRate: parseUnits("2.0", 18), // 200%
      absoluteMinRate: 0n, // 0%
      minUpdateIntervalSec: 4 * 60 * 60, // 4 hours
      tenorBuckets: DEFAULT_TENOR_BUCKETS,
      initialSigners: [KMS_ORACLE_SIGNER_ADDRESS],
      requiredSignatures: 1,
    },
    {
      description: "Morpho USDC:cbBTC Fixed Rate Forecast",
      maxAgeSec: 60 * 60 * 24, // 24 hours
      maxRateChangeWad: parseUnits("0.03", 18), // 3% (Morpho rates more volatile)
      maxRateBoundWad: parseUnits("0.75", 18), // 75%
      minRateBoundWad: 0n, // 0%
      absoluteMaxRate: parseUnits("2.0", 18), // 200%
      absoluteMinRate: 0n, // 0%
      minUpdateIntervalSec: 4 * 60 * 60, // 4 hours
      tenorBuckets: DEFAULT_TENOR_BUCKETS,
      initialSigners: [KMS_ORACLE_SIGNER_ADDRESS],
      requiredSignatures: 1,
    },
    {
      description: "Compound USDC Fixed Rate Forecast",
      maxAgeSec: 60 * 60 * 24, // 24 hours
      maxRateChangeWad: parseUnits("0.02", 18), // 2%
      maxRateBoundWad: parseUnits("0.50", 18), // 50%
      minRateBoundWad: 0n, // 0%
      absoluteMaxRate: parseUnits("2.0", 18), // 200%
      absoluteMinRate: 0n, // 0%
      minUpdateIntervalSec: 4 * 60 * 60, // 4 hours
      tenorBuckets: DEFAULT_TENOR_BUCKETS,
      initialSigners: [KMS_ORACLE_SIGNER_ADDRESS],
      requiredSignatures: 1,
    },
    {
      description: "ETH Staking Fixed Rate Forecast",
      maxAgeSec: 60 * 60 * 24, // 24 hours
      maxRateChangeWad: parseUnits("0.01", 18), // 1% (staking rates move slowly)
      maxRateBoundWad: parseUnits("0.20", 18), // 20%
      minRateBoundWad: 0n, // 0%
      absoluteMaxRate: parseUnits("1.0", 18), // 100%
      absoluteMinRate: 0n, // 0%
      minUpdateIntervalSec: 4 * 60 * 60, // 4 hours
      tenorBuckets: DEFAULT_TENOR_BUCKETS,
      initialSigners: [KMS_ORACLE_SIGNER_ADDRESS],
      requiredSignatures: 1,
    },
  ];
};

// localDeploy uses the deployer address as the signer (filled in at deploy time)
const localDeploy = (deployer: string): ForecastOracleConfig[] => [
  {
    description: "Mock Fixed Rate Forecast",
    maxAgeSec: 60 * 60 * 24, // 24 hours
    maxRateChangeWad: parseUnits("1.0", 18), // relaxed for testing
    maxRateBoundWad: parseUnits("1.0", 18), // 100%
    minRateBoundWad: 0n,
    absoluteMaxRate: parseUnits("1.0", 18), // 100%
    absoluteMinRate: parseUnits("-1.0", 18), // -100%
    minUpdateIntervalSec: 1, // 1 second — minimal cooldown for local testing
    tenorBuckets: DEFAULT_TENOR_BUCKETS,
    initialSigners: [deployer],
    requiredSignatures: 1,
  },
];

const sepoliaMockDeploymentNames = [
  "FixedRatePricingOracle_aave_usdc",
  "FixedRatePricingOracle_morpho_usdc_cbbtc",
  "FixedRatePricingOracle_compound_usdc",
  "FixedRatePricingOracle_eth_staking",
];

const deployFixedRatePricingOracle: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;
  const id = await hre.getChainId();
  const chainId = Number(id);
  console.log("🔍 Chain ID Fixed Rate Pricing Oracle:", chainId);

  // ===== SEPOLIA: deploy ReferenceRate mocks =====
  if (hre.network.name === "sepolia") {
    console.log("📋 Sepolia: deploying ReferenceRate mock oracles for fixed rate pricing (never stale)");

    for (let i = 0; i < sepoliaMockDeploymentNames.length; i++) {
      const deploymentName = sepoliaMockDeploymentNames[i];
      console.log(`🚀 Deploying ${deploymentName} as ReferenceRate (mock)...`);

      try {
        const deployment = await deploy(deploymentName, {
          from: deployer,
          contract: "ReferenceRate",
          args: [],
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

  // ===== Other networks: deploy real FixedRatePricingOracle contracts =====
  const LOCAL_NETWORKS = new Set(["hardhat", "localhost"]);
  const networkName = hre.network.name;
  const items = LOCAL_NETWORKS.has(networkName) ? localDeploy(deployer) : publicDeploy();

  if (items.length === 0) {
    console.log(`No FixedRatePricingOracle configs for network '${networkName}'. Skipping.`);
    return;
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i];

    const suffix = item.description
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48);

    const deploymentName = `FixedRatePricingOracle_${suffix}`;

    console.log(`🚀 Deploying ${deploymentName}...`);
    console.log(`📊 Parameters:`);
    console.log(`   - Description: ${item.description}`);
    console.log(`   - Max Age (seconds): ${item.maxAgeSec}`);
    console.log(`   - Max Rate Change: ${item.maxRateChangeWad.toString()}`);
    console.log(`   - Rate Bounds: [${item.minRateBoundWad.toString()}, ${item.maxRateBoundWad.toString()}]`);
    console.log(`   - Absolute Bounds: [${item.absoluteMinRate.toString()}, ${item.absoluteMaxRate.toString()}]`);
    console.log(`   - Min Update Interval (seconds): ${item.minUpdateIntervalSec}`);
    console.log(`   - Tenor Buckets: ${item.tenorBuckets.length} buckets`);
    console.log(`   - Initial Signers: ${item.initialSigners.join(", ")}`);
    console.log(`   - Required Signatures: ${item.requiredSignatures}`);

    try {
      const deployment = await deploy(deploymentName, {
        from: deployer,
        contract: "FixedRatePricingOracle",
        args: [
          item.description,
          item.maxAgeSec,
          item.maxRateChangeWad,
          item.maxRateBoundWad,
          item.minRateBoundWad,
          item.absoluteMaxRate,
          item.absoluteMinRate,
          item.minUpdateIntervalSec,
          item.tenorBuckets,
          item.initialSigners,
          item.requiredSignatures,
          true, // isPausable
        ],
        log: true,
        autoMine: true,
        waitConfirmations: 1,
        proxy: false,
      });

      console.log(`✅ Deployed ${deploymentName} at: ${deployment.address}`);
      console.log(`📊 Tenor buckets initialized in constructor: ${item.tenorBuckets.length} buckets`);

      if (deployment.transactionHash) {
        console.log("✅ Transaction hash:", deployment.transactionHash);
      }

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

export default deployFixedRatePricingOracle;

deployFixedRatePricingOracle.tags = ["FixedRatePricingOracle"];
