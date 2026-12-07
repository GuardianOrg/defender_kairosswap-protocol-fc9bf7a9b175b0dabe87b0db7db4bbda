import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

import {
  AaveV3Base,
  AaveV3Sepolia,
  AaveV3Ethereum,
  AaveV3Arbitrum,
  AaveV3Optimism,
  AaveV3Polygon,
} from "@bgd-labs/aave-address-book";
import * as chains from "wagmi/chains";

// Morpho Blue Contracts
export const MorphoBlueContract: { [key: number]: `0x${string}` } = {
  [chains.mainnet.id]: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
  [chains.base.id]: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
  [chains.sepolia.id]: "0xd011EE229E7459ba1ddd22631eF7bF528d424A14",
  [chains.optimism.id]: "0xce95AfbB8EA029495c66020883F87aaE8864AF92",
  [chains.arbitrum.id]: "0x6c247b1F6182318877311737BaC0844bAa518F5e",
};

export const MorphoAdaptiveCurveIRM: { [key: number]: string } = {
  [chains.mainnet.id]: "0x870aC11D48B15DB9a138Cf899d20F13F79Ba00BC",
  [chains.base.id]: "0x46415998764C29aB2a25CbeA6254146D50D22687",
  [chains.sepolia.id]: "0x8C5dDCD3F601c91D1BF51c8ec26066010ACAbA7c",
};

// Morpho Market Ids
export const MorphoMainnetMarketIds: { [key: string]: string } = {
  ETH: "0xb323495f7e4148be5643a4ea4a8221eef163e4bccfdedc2a6f4696baacbc86cc",
  WBTC: "0x3a85e619751152991742810df6ec69ce473daef99e28a64ab2340d7b7ccfee49",
  CBBTC: "0x64d65c9a2d91c36d56fbc42d69e979335320169b3df63bf92789e2c8883fcc64",
  TBTC: "0xe4cfbee9af4ad713b41bf79f009ca02b17c001a0c0e7bd2e6a89b1111b3d3f08",
};

export const MorphoBaseMarketIds: { [key: string]: string } = {
  ETH: "0x8793cf302b8ffd655ab97bd1c695dbd967807e8367a65cb2f4edaf1380ba1bda",
  CBBTC: "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836",
  LBTC: "0x52a2a376586d0775e3e80621facc464f6e96d81c8cb70fd461527dde195a079f",
};

export const AaveProtocolDataProviderContract: {
  [key: number]: `0x${string}`;
} = {
  [chains.mainnet.id]: AaveV3Ethereum.AAVE_PROTOCOL_DATA_PROVIDER,
  [chains.sepolia.id]: AaveV3Sepolia.AAVE_PROTOCOL_DATA_PROVIDER,
  [chains.base.id]: AaveV3Base.AAVE_PROTOCOL_DATA_PROVIDER,
  [chains.arbitrum.id]: AaveV3Arbitrum.AAVE_PROTOCOL_DATA_PROVIDER,
  [chains.optimism.id]: AaveV3Optimism.AAVE_PROTOCOL_DATA_PROVIDER,
  [chains.polygon.id]: AaveV3Polygon.AAVE_PROTOCOL_DATA_PROVIDER,
};

const USDCContract: { [key: number]: `0x${string}` } = {
  [chains.mainnet.id]: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  [chains.base.id]: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  [chains.arbitrum.id]: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
  // [chains.sepolia.id]: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
  // aave: 0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8
  [chains.sepolia.id]: "0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8",

  [chains.optimism.id]: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
  [chains.polygon.id]: "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174",
  // aave: 0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8
};

// Comp USDC Contract cUSDCv3
// See https://docs.compound.finance/#networks
export const CometContract: { [key: number]: `0x${string}` } = {
  [chains.mainnet.id]: "0xc3d688B66703497DAA19211EEdff47f25384cdc3",
  [chains.base.id]: "0xb125E6687d4313864e53df431d5425969c15Eb2F",
  [chains.arbitrum.id]: "0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf",
  [chains.sepolia.id]: "0xAec1F48e02Cfb822Be958B68C7957156EB3F0b6e",
  [chains.optimism.id]: "0x2e44e174f7D53F0212823acC11C01A11d58c5bCB",
  [chains.polygon.id]: "0xF25212E676D1F7F89Cd72fFEe66158f541246445",
};

type PoolRateOracleConfig = {
  contract: "ReferenceRateCompound" | "ReferenceRateAave" | "ReferenceRateMorpho";
  pool: `0x${string}`; // pool/comet address
  description: string;
  borrowToken?: `0x${string}`; // Required for ReferenceRateAave
  marketId?: string; // Required for ReferenceRateMorpho
};

const localDeploy: PoolRateOracleConfig[] = [
  {
    contract: "ReferenceRateCompound",
    pool: CometContract[chains.base.id],
    description: "COMPOUND USDC Borrow APR",
  },
  {
    contract: "ReferenceRateAave",
    pool: AaveProtocolDataProviderContract[chains.base.id],
    description: "AAVE USDC Borrow APR",
    borrowToken: USDCContract[chains.base.id],
  },
  {
    contract: "ReferenceRateMorpho",
    pool: MorphoBlueContract[chains.base.id],
    marketId: MorphoBaseMarketIds.CBBTC,
    description: "MORPHO USDC/cbBTC Borrow APR",
  },
  {
    contract: "ReferenceRateMorpho",
    pool: MorphoBlueContract[chains.base.id],
    marketId: MorphoBaseMarketIds.ETH,
    description: "MORPHO USDC/ETH Borrow APR",
  },
];

const publicDeploy = (chainId: number): PoolRateOracleConfig[] => {
  return [
    {
      contract: "ReferenceRateCompound",
      pool: CometContract[chainId],
      description: "COMPOUND USDC Borrow APR",
    },
    {
      contract: "ReferenceRateAave",
      pool: AaveProtocolDataProviderContract[chainId],
      description: "AAVE USDC Borrow APR",
      borrowToken: USDCContract[chainId],
    },
    {
      contract: "ReferenceRateMorpho",
      pool: MorphoBlueContract[chainId],
      marketId: MorphoBaseMarketIds.CBBTC,
      description: "MORPHO USDC/cbBTC Borrow APR",
    },
    {
      contract: "ReferenceRateMorpho",
      pool: MorphoBlueContract[chainId],
      marketId: MorphoBaseMarketIds.ETH,
      description: "MORPHO USDC/ETH Borrow APR",
    },
  ];
};

const deployPoolRateOracles: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;
  const id = await hre.getChainId();
  const chainId = Number(id);
  console.log("🔍 Chain ID pool rate oracles:", chainId);

  // Configure pools per network. Fill in real addresses before deploying.
  const ORACLES_BY_NETWORK: Record<string, PoolRateOracleConfig[]> = {
    // Example for localhost/hardhat: set your local pool addresses
    hardhat: localDeploy,
    localhost: localDeploy,
    sepolia: publicDeploy(chainId),
    base: publicDeploy(chainId),
    // mainnet: [
    //   {
    //     contract: "ReferenceRateCompound",
    //     pool: "0x...", // comet on mainnet
    //     description: "COMET USDC borrow rate",
    //   },
    //   {
    //     contract: "ReferenceRateAave",
    //     pool: "0x...", // aave pool on mainnet
    //     description: "AAVE USDC borrow rate",
    //   },
    //   {
    //     contract: "ReferenceRateMorpho",
    //     pool: "0x...", // morpho pool on mainnet
    //     description: "MORPHO USDC borrow rate",
    //   },
    // ],
  };

  const networkName = hre.network.name;
  const items = ORACLES_BY_NETWORK[networkName] || [];

  if (items.length === 0) {
    console.log(`No pool rate oracle configs for network '${networkName}'. Skipping.`);
    return;
  }

  // Deploy contracts one by one to avoid nonce conflicts
  for (let i = 0; i < items.length; i++) {
    const item = items[i];

    if (!item.pool || item.pool === "0x0000000000000000000000000000000000000000") {
      console.log(`Skipping ${item.contract} due to empty pool address.`);
      continue;
    }

    // Validate borrowToken is provided for ReferenceRateAave
    if (
      item.contract === "ReferenceRateAave" &&
      (!item.borrowToken || item.borrowToken === "0x0000000000000000000000000000000000000000")
    ) {
      console.log(`Skipping ${item.contract} due to missing borrowToken address.`);
      continue;
    }

    // Validate marketId is provided for ReferenceRateMorpho
    if (
      item.contract === "ReferenceRateMorpho" &&
      (!item.marketId || item.marketId === "0x0000000000000000000000000000000000000000")
    ) {
      console.log(`Skipping ${item.contract} due to missing marketId.`);
      continue;
    }

    const suffix = item.description
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 32);

    const deploymentName = `${item.contract}_${suffix || "pool"}`;

    // Prepare constructor arguments based on contract type
    let args: any[];
    if (item.contract === "ReferenceRateAave") {
      args = [item.pool, item.description, item.borrowToken];
    } else if (item.contract === "ReferenceRateMorpho") {
      args = [item.pool, item.description, item.marketId];
    } else {
      args = [item.pool, item.description];
    }

    console.log(`🚀 Deploying ${item.contract} (${deploymentName})...`);

    try {
      const deployment = await deploy(deploymentName, {
        from: deployer,
        contract: item.contract,
        args: args,
        log: true,
        autoMine: true,
        waitConfirmations: 1, // Wait for 1 confirmation on live networks
        proxy: false, // Don't use proxy, only deploy if contract changed
      });

      console.log(`✅ Successfully deployed ${item.contract} (${deploymentName}) for pool ${item.pool}`);
      console.log(`📋 Contract address: ${deployment.address}`);

      // Transaction deployed successfully
      if (deployment.transactionHash) {
        console.log("✅ Transaction hash:", deployment.transactionHash);
      }

      // Add a small delay between deployments to ensure nonces are properly managed
      if (i < items.length - 1) {
        console.log("⏳ Waiting 2 seconds before next deployment...");
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
    } catch (error) {
      console.error(`❌ Failed to deploy ${item.contract} (${deploymentName}):`, error);
      throw error; // Re-throw to stop the deployment process
    }
  }
};

export default deployPoolRateOracles;

deployPoolRateOracles.tags = ["PoolRateOracles"];
// Ensure base oracles are deployed first to avoid nonce conflicts
// deployPoolRateOracles.dependencies = ["Oracles"];
