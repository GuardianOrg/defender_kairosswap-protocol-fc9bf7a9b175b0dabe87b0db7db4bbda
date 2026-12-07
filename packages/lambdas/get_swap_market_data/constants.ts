import { getSecrets } from "./util/secretsManager";
import type { IndexSource } from "./types";

const SECRET_NAME = process.env.SECRET_NAME || "kairos/lambda/swap-market-data/dev";
process.env.SECRET_NAME = SECRET_NAME;
process.env.SERVICE_NAME = "swap-market-data";

// Database credentials — populated from Secrets Manager at runtime
export let DB_HOST = process.env.DATABASE_HOST || "";
export let DB_USER = process.env.DATABASE_USER || "";
export let DB_PASSWORD = process.env.DATABASE_PASS || "";
export let DB_DATABASE = process.env.DATABASE_DB || "";

// Network configurations — rpcUrls populated at runtime from Secrets Manager
export const NETWORK_CONFIGS: Record<string, { rpcUrl: string; chainId: number }> = {
  sepolia: {
    rpcUrl: process.env.ETH_NODE_URL_SEPOLIA || "",
    chainId: 11155111,
  },
  mainnet: {
    rpcUrl: process.env.ETH_NODE_URL_MAINNET || "",
    chainId: 1,
  },
  base: {
    rpcUrl: process.env.ETH_NODE_URL_BASE || "",
    chainId: 8453,
  },
  arbitrum: {
    rpcUrl: process.env.ETH_NODE_URL_ARBITRUM || "",
    chainId: 42161,
  },
  optimism: {
    rpcUrl: process.env.ETH_NODE_URL_OPTIMISM || "",
    chainId: 10,
  },
};

/**
 * Initializes DB credentials and NETWORK_CONFIGS from Secrets Manager.
 * Call once at the start of each Lambda invocation.
 */
export async function initializeSecrets(): Promise<void> {
  const secrets = await getSecrets(SECRET_NAME);

  // Expose all secret values to process.env so shared/network.ts helpers
  // (pickHealthyRpcUrl, etc.) can read ETH_NODE_URL_* and ALCHEMY_API_KEY.
  for (const [key, value] of Object.entries(secrets)) {
    if (value) {
      process.env[key] = value;
    }
  }

  // Populate DB credentials
  DB_HOST = secrets.DATABASE_HOST || DB_HOST;
  DB_USER = secrets.DATABASE_USER || DB_USER;
  DB_PASSWORD = secrets.DATABASE_PASS || DB_PASSWORD;
  DB_DATABASE = secrets.DATABASE_DB || DB_DATABASE;

  // Populate RPC URLs
  const rpcMapping: Record<string, string> = {
    sepolia: secrets.ETH_NODE_URL_SEPOLIA,
    mainnet: secrets.ETH_NODE_URL_MAINNET,
    base: secrets.ETH_NODE_URL_BASE,
    arbitrum: secrets.ETH_NODE_URL_ARBITRUM,
    optimism: secrets.ETH_NODE_URL_OPTIMISM,
  };

  for (const [network, url] of Object.entries(rpcMapping)) {
    if (url && NETWORK_CONFIGS[network]) {
      NETWORK_CONFIGS[network].rpcUrl = url;
    }
  }
}

// Mirror of packages/indexer/abis/SwapCore{,Sepolia}Abi.ts — sync after redeploy.
export const SWAP_CORE_CONTRACTS: Record<string, string> = {
  // Sepolia is the SwapStore (protocol address) from the 2026-08-24 bootstrap —
  // deployments/sepolia/SwapCore.json. Same SwapCore ABI; delegatecalls into SwapCoreImpl.
  sepolia: "0xa85A0ceba1332986B30d33EA1A90519Ce2c1c3D2",
  base: "0x43AA61834a0beBdC2023a0140aCFAb00A675EE90",
  // Mainnet SwapStore from the 2026-08-28 bootstrap — deployments/mainnet/SwapCore.json.
  mainnet: "0x8d271F5196Dd19E9C4A117ff8053285134582895",
};

// Views contract per network. Computes the convention-agnostic reference rate
// (handles cumulative-vs-instant oracles internally), so callers don't have
// to know the underlying oracle type. Mirrors deployedContracts.ts; sync
// after redeploy.
// MUST be the Views bound to the SwapCore above — verified at runtime via
// assertViewsBoundToCore (Views.core()). Re-point BOTH together after a redeploy.
export const VIEWS_CONTRACTS: Record<string, string> = {
  // Views.core() == the SwapStore above (verified on-chain 2026-08-24).
  sepolia: "0x181B9a99f2b2296Dd70529b5A4C8C7091C50aFF3",
  base: "0x233Df4536C38Bdc029ff54BfAC5F408A79dE95c4",
  // Views.core() == the mainnet SwapStore above (verified on-chain 2026-08-28).
  mainnet: "0x91a42cAEB51C016465A99396aF63cAe2D5Ac8bC0",
};

// Cumulative index sources (ICumulativeIndexSource) whose rate no SwapCore market records: each gets
// its own history rows, keyed by the source's address as market_id, which the order book's rate chart
// reads (RATE_HISTORY_MARKET in packages/nextjs/utils/rateOrderBook.ts). Base's order book Aave index is
// already the reference oracle of its SwapCore markets, so only Compound's is listed.
export const INDEX_SOURCES: IndexSource[] = [
  // OrderBookIndexBorrowCompound_compound_v3_usdc_borrow — deployments/base.
  { network: "base", address: "0xFed87a9228C00FeDc118EEdF916F66d3d9D48dcA" },
];

// Funding index sources (IFundingIndexSource): a perp's settled hourly funding, which the funding order
// books settle on. Each gets its own history rows, keyed by the source's address and stamped at each
// settlement hour (util/fundingUtils.ts), which the funding book's rate chart reads under the book's
// index source.
export const FUNDING_SOURCES: IndexSource[] = [
  // CreFundingFeed_hl_btc — deployments/base.
  { network: "base", address: "0x037c26656c63008EfdF18712E284BeD95fd31014" },
  // CreFundingFeed_hl_eth — deployments/base.
  { network: "base", address: "0xd08EEb32Cb69674134045d0c8e8a7213190D9159" },
];
