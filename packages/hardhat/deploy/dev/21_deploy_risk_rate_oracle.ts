import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import { parseUnits } from "ethers";

type RiskRateOracleConfig = {
  suffix: string;
  description: string;
  maxAgeSec: number;
  maxRateChangeWad: bigint;
  maxRateBoundWad: bigint;
  minRateBoundWad: bigint;
  absoluteMaxRate: bigint;
  absoluteMinRate: bigint;
  minUpdateIntervalSec: number;
  tenorBuckets: number[];
  initialSigners: string[];
  requiredSignatures: number;
  wrapperTenors: { tenorSeconds: number; description: string }[];
};

const TENOR_1D = 1 * 86400;
const TENOR_30D = 30 * 86400;
const TENOR_60D = 60 * 86400;
const TENOR_90D = 90 * 86400;
const TENOR_180D = 180 * 86400;
const TENOR_365D = 365 * 86400;

// MUST match the Victory pricing lambda's TENORS_DAYS
// (packages/lambdas/pricing_oracle_victory/models/risk_premium.py) — every
// postRiskPremiums sends rates for all buckets in order, so a mismatch reverts
// every post. Kept in lockstep with the deploy-risk-rate-oracle task default.
const DEFAULT_TENOR_BUCKETS = [TENOR_1D, TENOR_30D, TENOR_60D, TENOR_90D, TENOR_180D, TENOR_365D];

const KMS_ORACLE_SIGNER_ADDRESS = process.env.KMS_ORACLE_SIGNER_ADDRESS || "";

const publicDeploy = (): RiskRateOracleConfig[] => {
  if (!KMS_ORACLE_SIGNER_ADDRESS) {
    throw new Error(
      "KMS_ORACLE_SIGNER_ADDRESS env var is required for public network deployments. " +
        "Derive it from the KMS public key before deploying.",
    );
  }

  return [
    {
      suffix: "aave_usdc",
      description: "Aave USDC Risk Rate",
      maxAgeSec: 60 * 60 * 24,
      maxRateChangeWad: parseUnits("0.01", 18), // 1%
      maxRateBoundWad: parseUnits("0.10", 18), // 10%
      minRateBoundWad: 0n,
      absoluteMaxRate: parseUnits("0.20", 18), // 20%
      absoluteMinRate: 0n,
      minUpdateIntervalSec: 4 * 60 * 60,
      tenorBuckets: DEFAULT_TENOR_BUCKETS,
      initialSigners: [KMS_ORACLE_SIGNER_ADDRESS],
      requiredSignatures: 1,
      wrapperTenors: [
        { tenorSeconds: TENOR_30D, description: "Aave USDC 30d Risk Premium" },
        { tenorSeconds: TENOR_60D, description: "Aave USDC 60d Risk Premium" },
        { tenorSeconds: TENOR_90D, description: "Aave USDC 90d Risk Premium" },
      ],
    },
    {
      suffix: "morpho_usdc_cbbtc",
      description: "Morpho USDC:cbBTC Risk Rate",
      maxAgeSec: 60 * 60 * 24,
      maxRateChangeWad: parseUnits("0.015", 18), // 1.5%
      maxRateBoundWad: parseUnits("0.15", 18), // 15%
      minRateBoundWad: 0n,
      absoluteMaxRate: parseUnits("0.20", 18),
      absoluteMinRate: 0n,
      minUpdateIntervalSec: 4 * 60 * 60,
      tenorBuckets: DEFAULT_TENOR_BUCKETS,
      initialSigners: [KMS_ORACLE_SIGNER_ADDRESS],
      requiredSignatures: 1,
      wrapperTenors: [
        { tenorSeconds: TENOR_30D, description: "Morpho cbBTC 30d Risk Premium" },
        { tenorSeconds: TENOR_60D, description: "Morpho cbBTC 60d Risk Premium" },
        { tenorSeconds: TENOR_90D, description: "Morpho cbBTC 90d Risk Premium" },
      ],
    },
    {
      suffix: "compound_usdc",
      description: "Compound USDC Risk Rate",
      maxAgeSec: 60 * 60 * 24,
      maxRateChangeWad: parseUnits("0.01", 18), // 1%
      maxRateBoundWad: parseUnits("0.10", 18), // 10%
      minRateBoundWad: 0n,
      absoluteMaxRate: parseUnits("0.20", 18),
      absoluteMinRate: 0n,
      minUpdateIntervalSec: 4 * 60 * 60,
      tenorBuckets: DEFAULT_TENOR_BUCKETS,
      initialSigners: [KMS_ORACLE_SIGNER_ADDRESS],
      requiredSignatures: 1,
      wrapperTenors: [
        { tenorSeconds: TENOR_30D, description: "Compound USDC 30d Risk Premium" },
        { tenorSeconds: TENOR_60D, description: "Compound USDC 60d Risk Premium" },
        { tenorSeconds: TENOR_90D, description: "Compound USDC 90d Risk Premium" },
      ],
    },
    {
      suffix: "eth_staking",
      description: "ETH Staking Risk Rate",
      maxAgeSec: 60 * 60 * 24,
      maxRateChangeWad: parseUnits("0.005", 18), // 0.5%
      maxRateBoundWad: parseUnits("0.05", 18), // 5%
      minRateBoundWad: 0n,
      absoluteMaxRate: parseUnits("0.20", 18),
      absoluteMinRate: 0n,
      minUpdateIntervalSec: 4 * 60 * 60,
      tenorBuckets: DEFAULT_TENOR_BUCKETS,
      initialSigners: [KMS_ORACLE_SIGNER_ADDRESS],
      requiredSignatures: 1,
      wrapperTenors: [
        { tenorSeconds: TENOR_30D, description: "ETH Staking 30d Risk Premium" },
        { tenorSeconds: TENOR_60D, description: "ETH Staking 60d Risk Premium" },
        { tenorSeconds: TENOR_90D, description: "ETH Staking 90d Risk Premium" },
      ],
    },
  ];
};

const localDeploy = (deployer: string): RiskRateOracleConfig[] => [
  {
    suffix: "mock",
    description: "Mock Risk Rate",
    maxAgeSec: 60 * 60 * 24,
    maxRateChangeWad: parseUnits("1.0", 18),
    maxRateBoundWad: parseUnits("1.0", 18),
    minRateBoundWad: 0n,
    absoluteMaxRate: parseUnits("1.0", 18),
    absoluteMinRate: 0n,
    minUpdateIntervalSec: 1,
    tenorBuckets: DEFAULT_TENOR_BUCKETS,
    initialSigners: [deployer],
    requiredSignatures: 1,
    wrapperTenors: [
      { tenorSeconds: TENOR_30D, description: "Mock 30d Risk Premium" },
      { tenorSeconds: TENOR_60D, description: "Mock 60d Risk Premium" },
      { tenorSeconds: TENOR_90D, description: "Mock 90d Risk Premium" },
    ],
  },
];

const deployRiskRateOracle: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;
  const id = await hre.getChainId();
  const chainId = Number(id);
  console.log("🔍 Chain ID Risk Rate Oracle:", chainId);

  if (hre.network.name === "sepolia") {
    console.log("📋 Sepolia: skipping RiskRateOracle deployment");
    return;
  }

  const LOCAL_NETWORKS = new Set(["hardhat", "localhost"]);
  const networkName = hre.network.name;
  const items = LOCAL_NETWORKS.has(networkName) ? localDeploy(deployer) : publicDeploy();

  if (items.length === 0) {
    console.log(`No RiskRateOracle configs for network '${networkName}'. Skipping.`);
    return;
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const oracleDeploymentName = `RiskRateOracle_${item.suffix}`;

    console.log(`🚀 Deploying ${oracleDeploymentName}...`);
    console.log(`📊 Parameters:`);
    console.log(`   - Description: ${item.description}`);
    console.log(`   - Max Rate Change: ${item.maxRateChangeWad.toString()}`);
    console.log(`   - Rate Bounds: [${item.minRateBoundWad.toString()}, ${item.maxRateBoundWad.toString()}]`);
    console.log(`   - Tenor Buckets: ${item.tenorBuckets.length} buckets`);

    try {
      const oracleDeployment = await deploy(oracleDeploymentName, {
        from: deployer,
        contract: "RiskRateOracle",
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

      console.log(`✅ Deployed ${oracleDeploymentName} at: ${oracleDeployment.address}`);

      // Wait for nonce to settle before deploying wrappers
      if (!LOCAL_NETWORKS.has(networkName)) {
        console.log("⏳ Waiting 5 seconds for nonce to settle...");
        await new Promise(resolve => setTimeout(resolve, 5000));
      }

      // Deploy a pair of UpgradableSidedPremiumOracle wrappers per configured tenor:
      // one with isUpperSide=true (BUY_FIXED riskPremiumOracle) and one with
      // isUpperSide=false (BUY_FLOATING riskPremiumOracle). Both share the same
      // RiskRateOracle downstream and pick their side at read time.
      for (const wrapper of item.wrapperTenors) {
        const tenorDays = wrapper.tenorSeconds / 86400;

        for (const side of [
          { isUp: true, suffix: "up" },
          { isUp: false, suffix: "lo" },
        ]) {
          const wrapperName = `RiskPremiumWrapper_${item.suffix}_${tenorDays}d_${side.suffix}`;
          console.log(`  📦 Deploying ${wrapperName}...`);

          const wrapperDeployment = await deploy(wrapperName, {
            from: deployer,
            contract: "UpgradableSidedPremiumOracle",
            args: [side.isUp, wrapper.tenorSeconds, oracleDeployment.address, deployer],
            log: true,
            autoMine: true,
            waitConfirmations: 1,
            proxy: false,
          });

          console.log(`  ✅ ${wrapperName} at: ${wrapperDeployment.address}`);

          if (!LOCAL_NETWORKS.has(networkName)) {
            await new Promise(resolve => setTimeout(resolve, 3000));
          }
        }
      }

      if (i < items.length - 1) {
        console.log("⏳ Waiting 5 seconds before next deployment...");
        await new Promise(resolve => setTimeout(resolve, 5000));
      }
    } catch (error) {
      console.error(`❌ Failed to deploy ${oracleDeploymentName}:`, error);
      throw error;
    }
  }
};

export default deployRiskRateOracle;

deployRiskRateOracle.tags = ["RiskRateOracle"];
