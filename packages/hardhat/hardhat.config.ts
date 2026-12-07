import * as dotenv from "dotenv";
import * as path from "path";
// Load env from monorepo root first (if exists), then from this package
dotenv.config({ path: path.join(__dirname, "../../.env") });
dotenv.config();
import { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-ethers";
import "@nomicfoundation/hardhat-chai-matchers";
import "@typechain/hardhat";
import "hardhat-gas-reporter";
import "hardhat-contract-sizer";
import "solidity-coverage";
import "@nomicfoundation/hardhat-verify";
import "hardhat-deploy";
import "hardhat-deploy-ethers";
import { task } from "hardhat/config";
import generateTsAbis from "./scripts/generateTsAbis";
import "./scripts/testTrading";
import "./tasks/createMarkets";
import "./tasks/deployUpgradableWrapper";
import "./tasks/deployCreFundingFeed";
import "./tasks/deployCreTenorPricingFeed";
import "./tasks/createCreLegacyMarket";
import "./tasks/checkCreDeployments";
import "./tasks/deployRiskRateOracle";
import "./tasks/deployRiskPremiumWrappers";
import "./tasks/repointWrapperDownstream";
import "./tasks/deployIndexBaseRateV1";
import "./tasks/deployMorphoBaseRateV1";
import "./tasks/deployMorphoBaseRateBlendV1";
import "./tasks/disableMarketCreationFee";
import "./tasks/setMarketCreationFee";
import "./tasks/rateUpDown";
import "./tasks/setRequiredTenors";
import "./tasks/fundTestMarkets";
import "./tasks/rateOrderBook";
import "./tasks/rateOrderBookMaker";
import "./tasks/swapStoreUpgrade";
import "./tasks/verifyRecords";
import "./tasks/rateOrderBookBacktest";

// If not set, it uses ours Alchemy's default API key.
// You can get your own at https://dashboard.alchemyapi.io
const providerApiKey = process.env.ALCHEMY_API_KEY || "oKxs-03sij-U_N0iOlrSsZFr29-IqbuF";
// If not set, it uses the hardhat account 0 private key.
// You can generate a random account with `yarn generate` or `yarn account:import` to import your existing PK
const deployerPrivateKey =
  process.env.__RUNTIME_DEPLOYER_PRIVATE_KEY ?? "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
// Etherscan v2 requires a single universal API key
const etherscanV2ApiKey = process.env.ETHERSCAN_API_KEY || process.env.ETHERSCAN_MAINNET_API_KEY;
// Back-compat fallbacks (deprecated):
const etherscanOptimisticApiKey = process.env.ETHERSCAN_OPTIMISTIC_API_KEY;
const basescanApiKey = process.env.BASESCAN_API_KEY;

// Helper to mask secrets in logs
const maskSecret = (value?: string) => {
  if (!value) return "undefined";
  const start = value.slice(0, 4);
  const end = value.slice(-4);
  return `${start}...${end} (len ${value.length})`;
};
// Temporary diagnostics for verification issues
// You can comment these out after confirming the right key is loaded
console.log("[verify] Using ETHERSCAN_API_KEY:", maskSecret(process.env.ETHERSCAN_API_KEY));
console.log("[verify] Using BASESCAN_API_KEY:", maskSecret(process.env.BASESCAN_API_KEY));

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.34",
    settings: {
      optimizer: {
        enabled: true,
        runs: 200, // Increased from 10 to 200 for better optimization
      },
      viaIR: true, // Enable viaIR to help with stack too deep and contract size
      // Match the Foundry profile (solc 0.8.34 defaults to cancun) so the size that
      // `forge build --sizes` reports is the size that actually deploys. Hardhat would
      // otherwise default to `paris` (no PUSH0), inflating bytecode by ~600 bytes and
      // pushing SwapCore over the 24,576-byte EIP-170 limit. Base and Ethereum mainnet
      // have both supported the Cancun opcodes since March 2024.
      evmVersion: "cancun",
    },
  },
  // `pnpm compile` runs `size-contracts` in the default warn-only mode. The
  // standalone Contract Sizes CI check sets CONTRACT_SIZER_STRICT=true so any
  // contract over the EIP-170 (24 KiB deployed) / EIP-3860 (48 KiB init code)
  // limit fails the task instead of only printing a warning.
  contractSizer: {
    runOnCompile: false,
    strict: process.env.CONTRACT_SIZER_STRICT === "true",
  },
  defaultNetwork: "localhost", // was "hardhat"
  namedAccounts: {
    deployer: {
      default: 0,
    },
  },

  networks: {
    // View the networks that are pre-configured.
    // If the network you are looking for is not here you can add new network settings
    localhost: {
      url: "http://127.0.0.1:8545",
      accounts: [
        deployerPrivateKey,
        // hardhat default accounts
        "0x59c6995e998f97a5a0044966f094538e8b8e6b2c5b3cfcf5b7c3c364a7e702c3", // Hardhat default account 1
        "0x5b3edc1e0a7c7c7e0a7c7c7e0a7c7c7e0a7c7c7e0a7c7c7e0a7c7c7e0a7c7c7e", // Hardhat default account 2
      ], // For local development only
      gasPrice: 7000000000, // 7 gwei (higher than the 6.358 gwei base fee)
    },
    // Local Anvil fork of Ethereum Sepolia (`anvil --fork-url <sepolia rpc>`): same URL as localhost but
    // chainId 11155111, so it needs its own deployments/ folder. Used for CRE `--broadcast` runs, which
    // route through Sepolia's MockKeystoneForwarder. Run with `npx hardhat --network sepoliaFork` (the
    // encrypted-key wrapper is not needed: the deployer is Anvil's pre-funded default account).
    sepoliaFork: {
      url: "http://127.0.0.1:8545",
      accounts: [deployerPrivateKey],
      deploy: ["deploy/swapcore"],
    },
    hardhat: {
      forking: {
        url: process.env.FORK_RPC_URL || process.env.ETH_NODE_URL_BASE || `https://mainnet.base.org`,
        enabled: process.env.MAINNET_FORKING_ENABLED === "true",
      },
      // Cap blockGasLimit at the EIP-7825 per-tx cap (2^24 = 16,777,216)
      // so default tx gasLimit (which inherits blockGasLimit) stays within
      // the Prague-enforced cap. Mirrors production behavior.
      blockGasLimit: 16_777_216,
      initialBaseFeePerGas: 0,
      allowUnlimitedContractSize: true,
      accounts: {
        count: 3,
      },
    },
    // Dedicated network profile for solidity-coverage runs
    coverage: {
      url: "http://127.0.0.1:8545",
      gas: 0xfffffffffff,
      blockGasLimit: 0x1fffffffffffff,
      allowUnlimitedContractSize: true,
      initialBaseFeePerGas: 0,
      accounts: [
        deployerPrivateKey,
        "0x59c6995e998f97a5a0044966f094538e8b8e6b2c5b3cfcf5b7c3c364a7e702c3",
        "0x5b3edc1e0a7c7c7e0a7c7c7e0a7c7c7e0a7c7c7e0a7c7c7e0a7c7c7e0a7c7c7e",
      ],
    },
    mainnet: {
      url: process.env.ETH_NODE_URL_MAINNET || `https://eth-mainnet.alchemyapi.io/v2/${providerApiKey}`,
      accounts: [deployerPrivateKey],
      gasPrice: "auto",
      gas: "auto",
      deploy: ["deploy/swapcore", "deploy/prod"],
    },
    sepolia: {
      url: `https://eth-sepolia.g.alchemy.com/v2/${providerApiKey}`,
      accounts: [deployerPrivateKey],
      gasPrice: "auto",
      gas: "auto",
    },
    arbitrum: {
      url: `https://arb-mainnet.g.alchemy.com/v2/${providerApiKey}`,
      accounts: [deployerPrivateKey],
    },
    arbitrumSepolia: {
      url: `https://arb-sepolia.g.alchemy.com/v2/${providerApiKey}`,
      accounts: [deployerPrivateKey],
    },
    optimism: {
      url: `https://opt-mainnet.g.alchemy.com/v2/${providerApiKey}`,
      accounts: [deployerPrivateKey],
      verify: {
        etherscan: {
          apiUrl: "https://api-optimistic.etherscan.io",
          apiKey: etherscanOptimisticApiKey,
        },
      },
    },
    optimismSepolia: {
      url: `https://opt-sepolia.g.alchemy.com/v2/${providerApiKey}`,
      accounts: [deployerPrivateKey],
      verify: {
        etherscan: {
          apiUrl: "https://api-sepolia-optimistic.etherscan.io",
          apiKey: etherscanOptimisticApiKey,
        },
      },
    },
    polygon: {
      url: `https://polygon-mainnet.g.alchemy.com/v2/${providerApiKey}`,
      accounts: [deployerPrivateKey],
    },
    polygonAmoy: {
      url: `https://polygon-amoy.g.alchemy.com/v2/${providerApiKey}`,
      accounts: [deployerPrivateKey],
    },
    polygonZkEvm: {
      url: `https://polygonzkevm-mainnet.g.alchemy.com/v2/${providerApiKey}`,
      accounts: [deployerPrivateKey],
    },
    polygonZkEvmCardona: {
      url: `https://polygonzkevm-cardona.g.alchemy.com/v2/${providerApiKey}`,
      accounts: [deployerPrivateKey],
    },
    gnosis: {
      url: "https://rpc.gnosischain.com",
      accounts: [deployerPrivateKey],
    },
    chiado: {
      url: "https://rpc.chiadochain.net",
      accounts: [deployerPrivateKey],
    },
    base: {
      // Prefer the dedicated archive RPC (QuickNode) when set — it's both faster
      // and more consistent across reads than the public RPC, which is
      // load-balanced and occasionally serves stale state mid-deploy (manifested
      // as UNPREDICTABLE_GAS_LIMIT when a later tx's estimateGas hits a node that
      // hasn't seen an earlier confirmed tx).
      url: process.env.ETH_NODE_URL_BASE || "https://mainnet.base.org",
      accounts: [deployerPrivateKey],
      gasPrice: "auto",
      gas: "auto",
      deploy: ["deploy/swapcore", "deploy/prod"],
      verify: {
        etherscan: {
          apiUrl: "https://api.basescan.org",
          apiKey: basescanApiKey,
        },
      },
    },
    baseSepolia: {
      url: "https://sepolia.base.org",
      accounts: [deployerPrivateKey],
      verify: {
        etherscan: {
          apiUrl: "https://api-sepolia.basescan.org",
          apiKey: basescanApiKey,
        },
      },
    },
    scrollSepolia: {
      url: "https://sepolia-rpc.scroll.io",
      accounts: [deployerPrivateKey],
    },
    scroll: {
      url: "https://rpc.scroll.io",
      accounts: [deployerPrivateKey],
    },
    celo: {
      url: "https://forno.celo.org",
      accounts: [deployerPrivateKey],
    },
    celoAlfajores: {
      url: "https://alfajores-forno.celo-testnet.org",
      accounts: [deployerPrivateKey],
    },
  },
  // Etherscan v2: use a single universal API key
  etherscan: {
    apiKey: etherscanV2ApiKey || basescanApiKey || etherscanOptimisticApiKey || "",
  },
  // Remove hardhat-deploy etherscan-verify apiKey override to avoid conflicts
  sourcify: {
    enabled: false,
  },
  gasReporter: {
    enabled: process.env.REPORT_GAS !== undefined,
    currency: "USD",
    gasPrice: 20, // gwei
    coinmarketcap: process.env.COINMARKETCAP_API_KEY,
    token: "ETH",
    gasPriceApi: "https://api.etherscan.io/api?module=proxy&action=eth_gasPrice",
    showMethodSig: true,
  },
  mocha: {
    timeout: 120000, // 120 seconds for all tests
  },
  paths: {
    // Default deploy folders for any network without an explicit `deploy` override.
    // Real prod networks (mainnet, base) override this to ["deploy/swapcore", "deploy/prod"].
    deploy: ["deploy/swapcore", "deploy/dev"],
  },
};

// Extend the deploy task
task("deploy").setAction(async (args, hre, runSuper) => {
  // Run the original deploy task
  await runSuper(args);
  // Force run the generateTsAbis script
  await generateTsAbis(hre);
});

export default config;
