import * as fs from "node:fs";
import * as path from "node:path";
import { createConfig, factory } from "ponder";
import { SwapCoreAbi } from "./abis/SwapCoreAbi";
import { SwapCoreAbi as SwapCoreSepoliaAbi } from "./abis/SwapCoreSepoliaAbi";
import { SwapCoreAbi as SwapCoreMainnetAbi } from "./abis/SwapCoreMainnetAbi";
import { SwapCoreHardhatAbi } from "./abis/SwapCoreHardhatAbi";
import { AdminAbi } from "./abis/AdminAbi";
import { RiskRateOracleAbi } from "./abis/RiskRateOracleAbi";
import { KairosBuyerAdapterFactoryAbi } from "./abis/KairosBuyerAdapterFactoryAbi";
import { KairosMarketAdapterFactoryAbi } from "./abis/KairosMarketAdapterFactoryAbi";
import { MockVaultV2FactoryAbi } from "./abis/MockVaultV2FactoryAbi";
import { KairosBuyerAdapterAbi } from "./abis/KairosBuyerAdapterAbi";
import { KairosMarketAdapterAbi } from "./abis/KairosMarketAdapterAbi";
import { KairosKrystalsAbi } from "./abis/KairosKrystalsAbi";
import { UpgradableRateOracleAbi } from "./abis/UpgradableRateOracleAbi";
import { UpgradableTenorRateOracleAbi } from "./abis/UpgradableTenorRateOracleAbi";
import { UpgradableSidedPremiumOracleAbi } from "./abis/UpgradableSidedPremiumOracleAbi";
import { SwapStoreGovernorAbi } from "./abis/SwapStoreGovernorAbi";
import { SwapPositionWrapperAbi } from "./abis/SwapPositionWrapperAbi";
import { CreFundingFeedAbi } from "./abis/CreFundingFeedAbi";
import { FundingRateOrderBookAbi } from "./abis/FundingRateOrderBookAbi";
import { RateOrderBookAbi } from "./abis/RateOrderBookAbi";
import { OrderBookGovernanceAbi } from "./abis/OrderBookGovernanceAbi";
import { BaseRateOracleAbi } from "./abis/BaseRateOracleAbi";
import { KairosSwapMarketplaceAbi } from "./abis/KairosSwapMarketplaceAbi";
import type { Abi } from "viem";
import { watchSources, type WatchChain, type WatchKind } from "./watchlist";

// A local chain's wrappers of one kind, from the artifacts `pnpm chain` writes. Each wrapper is named
// `<contract>_<spec.name>` by 23_deploy_upgradable_oracle_wrappers.ts. Every other chain's oracles come from
// watchlist.generated.ts: the deployed image holds packages/indexer alone, so ../hardhat is not there.
const HARDHAT_DEPLOYMENTS = path.resolve(__dirname, "../hardhat/deployments/localhost");
function resolveLocalWrappers(contractName: string): readonly `0x${string}`[] {
  const dir = HARDHAT_DEPLOYMENTS;
  if (!fs.existsSync(dir)) return [];
  const prefix = `${contractName}_`;
  const out: `0x${string}`[] = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.startsWith(prefix) || !file.endsWith(".json")) continue;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
      if (typeof j.address === "string" && /^0x[0-9a-fA-F]{40}$/.test(j.address)) {
        out.push(j.address as `0x${string}`);
      }
    } catch {
      // ignore unreadable / non-JSON entries
    }
  }
  return out;
}

const hardhatWrappers = {
  rate: resolveLocalWrappers("UpgradableRateOracle"),
  tenor: resolveLocalWrappers("UpgradableTenorRateOracle"),
  sidedPremium: resolveLocalWrappers("UpgradableSidedPremiumOracle"),
};
// UpgradableCumulativeRateOracle is intentionally not indexed — never deployed, and
// forbidden in front of index reference rates (audit finding; deploy tooling removed).

const baseEnabled = !!process.env.PONDER_RPC_URL_BASE;
const mainnetEnabled = !!process.env.PONDER_RPC_URL_MAINNET;
const sepoliaEnabled = !!process.env.PONDER_RPC_URL_SEPOLIA;
const chainEnabled: Record<WatchChain, boolean> = { mainnet: mainnetEnabled, base: baseEnabled, sepolia: sepoliaEnabled };

/** One Ponder source per watchlist group of `kind` (watchlist.ts says how they are grouped), on enabled chains. */
function watched<const A extends Abi>(kind: WatchKind, abi: A) {
  return Object.fromEntries(
    watchSources(kind)
      .filter(s => chainEnabled[s.chain])
      .map(s => [s.name, { chain: s.chain, abi, address: s.addresses, startBlock: s.startBlock }]),
  );
}
const hardhatEnabled = process.env.PONDER_RPC_URL_HARDHAT && process.env.HARDHAT_SWAP_CORE_ADDRESS;
const hardhatFactoriesEnabled =
  hardhatEnabled &&
  process.env.HARDHAT_BUYER_ADAPTER_FACTORY_ADDRESS &&
  process.env.HARDHAT_MARKET_ADAPTER_FACTORY_ADDRESS &&
  process.env.HARDHAT_VAULT_V2_FACTORY_ADDRESS;

// Optional secondary provider per chain: PONDER_RPC_URL_<CHAIN>_FALLBACK
// (BASE / MAINNET / SEPOLIA / HARDHAT). When set, Ponder gets `rpc: [primary,
// fallback]` and load-balances across both by observed latency, benching a
// provider that rate-limits (429) and reactivating it with backoff — so a
// primary outage or throttle degrades to the fallback instead of stalling
// indexing. With only the primary set, behaviour is unchanged (single URL).
// NOTE: Ponder 0.16 deprecates `maxRequestsPerSecond` ("handled automatically instead"), so an
// indexer's request rate cannot be capped from this config; Ponder only backs off after the
// provider has already rejected it. The cap that holds is on the provider side: give the
// indexers their own endpoint with a per-endpoint rate limit, so a backfill can never draw on
// the budget the pricing lambdas and the site depend on (2026-09-17/18 incidents).

function rpcUrls(primary: string, fallback: string | undefined): string | string[] {
  return fallback ? [primary, fallback] : primary;
}

// On a forked hardhat chain, blocks before this are real mainnet history with no
// activity from our newly-deployed contracts. Override via HARDHAT_START_BLOCK
// after each `pnpm chain` restart to avoid pointless backfill.
const hardhatStartBlock = Number(process.env.HARDHAT_START_BLOCK) || 44744000;

// Explicit event definition for factory pattern — avoids brittle abi[0] index references
const AdapterCreatedEvent = {
  anonymous: false,
  inputs: [
    { indexed: true, internalType: "address", name: "vault", type: "address" },
    { indexed: true, internalType: "address", name: "adapter", type: "address" },
    { indexed: true, internalType: "address", name: "asset", type: "address" },
    { indexed: false, internalType: "bytes32", name: "marketId", type: "bytes32" },
  ],
  name: "AdapterCreated",
  type: "event",
} as const;

// Production safety: a deployed indexer without DATABASE_URL must fail loudly,
// not silently fall back to pglite (ephemeral local storage) — indexed data
// would vanish on the next pod restart. `ponder dev` sets NODE_ENV=development;
// `ponder start` (the production runner) sets NODE_ENV=production. Fail-closed:
// only treat NODE_ENV === "development" as safe for the pglite fallback. Any
// other value (production, staging, test, undefined) requires DATABASE_URL.
const isLocalDev = process.env.NODE_ENV === "development";
if (!process.env.DATABASE_URL && !isLocalDev) {
  throw new Error(
    `[ponder.config] DATABASE_URL is required outside of local dev. ` +
      `NODE_ENV is ${JSON.stringify(process.env.NODE_ENV ?? null)}; only "development" enables the pglite fallback. ` +
      `Set DATABASE_URL, or run via \`ponder dev\` (which sets NODE_ENV=development).`,
  );
}

export default createConfig({
  // Local dev (NODE_ENV !== 'production' and no DATABASE_URL set): omit `database`
  // so Ponder falls back to its built-in pglite store (`.ponder/pglite`).
  // Postgres stays the path for any environment that provides DATABASE_URL.
  ...(process.env.DATABASE_URL
    ? {
        database: {
          kind: "postgres" as const,
          connectionString: process.env.DATABASE_URL,
        },
      }
    : {}),
  chains: {
    ...(mainnetEnabled && {
      mainnet: {
        id: 1,
        rpc: rpcUrls(process.env.PONDER_RPC_URL_MAINNET!, process.env.PONDER_RPC_URL_MAINNET_FALLBACK),
        // Mainnet targets ~12s block time; default 1000ms polling wastes RPC.
        pollingInterval: 4000,
      },
    }),
    ...(sepoliaEnabled && {
      sepolia: {
        id: 11155111,
        rpc: rpcUrls(process.env.PONDER_RPC_URL_SEPOLIA!, process.env.PONDER_RPC_URL_SEPOLIA_FALLBACK),
        // Sepolia targets ~12s block time; default 1000ms polling wastes RPC.
        pollingInterval: 4000,
      },
    }),
    ...(baseEnabled && {
      base: {
        id: 8453,
        rpc: rpcUrls(process.env.PONDER_RPC_URL_BASE!, process.env.PONDER_RPC_URL_BASE_FALLBACK),
        // Base produces a block every 2s. 1000ms keeps a block of headroom; the 500ms poll this
        // replaced was 2 eth_getBlockByNumber/s per indexer for nothing but tighter tail latency,
        // and both indexers share one rate-capped endpoint.
        pollingInterval: 1000,
      },
    }),
    ...(hardhatEnabled && {
      hardhat: {
        id: 31337,
        rpc: rpcUrls(process.env.PONDER_RPC_URL_HARDHAT!, process.env.PONDER_RPC_URL_HARDHAT_FALLBACK),
      },
    }),
  },
  contracts: {
    // ─── SwapCore ───────────────────────────────────────────────────────────
    ...(baseEnabled && {
      SwapCore: {
        chain: "base" as const,
        abi: SwapCoreAbi.abi,
        address: SwapCoreAbi.address,
        startBlock: 50574619,
      },
    }),
    ...(sepoliaEnabled && {
      // 2026-08-24 SwapStore bootstrap deploy: address is the SwapStore (protocol
      // address, saved as the synthetic `SwapCore` record in deployments/sepolia).
      SwapCoreSepolia: {
        chain: "sepolia" as const,
        abi: SwapCoreSepoliaAbi.abi,
        address: SwapCoreSepoliaAbi.address,
        startBlock: 11558790,
      },
    }),
    ...(mainnetEnabled && {
      // 2026-08-28 SwapStore bootstrap deploy: address is the SwapStore (protocol
      // address, saved as the synthetic `SwapCore` record in deployments/mainnet).
      // The record's receipt block (25856182) is the SwapCoreImpl deploy; the store
      // itself first has code at 25856185 (same block as the governor).
      SwapCoreMainnet: {
        chain: "mainnet" as const,
        abi: SwapCoreMainnetAbi.abi,
        address: SwapCoreMainnetAbi.address,
        startBlock: 25856185,
      },
    }),
    ...(hardhatEnabled && {
      SwapCoreHardhat: {
        chain: "hardhat" as const,
        abi: SwapCoreHardhatAbi.abi,
        address: SwapCoreHardhatAbi.address,
        startBlock: hardhatStartBlock,
      },
    }),

    // ─── SwapStoreGovernor (upgrade authority — governance surveillance) ────
    ...(baseEnabled && {
      SwapStoreGovernorBase: {
        chain: "base" as const,
        abi: SwapStoreGovernorAbi.abi,
        address: SwapStoreGovernorAbi.addresses.base as `0x${string}`,
        startBlock: SwapStoreGovernorAbi.startBlocks.base,
      },
    }),
    ...(sepoliaEnabled && {
      SwapStoreGovernorSepolia: {
        chain: "sepolia" as const,
        abi: SwapStoreGovernorAbi.abi,
        address: SwapStoreGovernorAbi.addresses.sepolia as `0x${string}`,
        startBlock: SwapStoreGovernorAbi.startBlocks.sepolia,
      },
    }),
    ...(mainnetEnabled && {
      SwapStoreGovernorMainnet: {
        chain: "mainnet" as const,
        abi: SwapStoreGovernorAbi.abi,
        address: SwapStoreGovernorAbi.addresses.mainnet as `0x${string}`,
        startBlock: SwapStoreGovernorAbi.startBlocks.mainnet,
      },
    }),
    ...(hardhatEnabled && process.env.HARDHAT_SWAP_STORE_GOVERNOR_ADDRESS && {
      SwapStoreGovernorHardhat: {
        chain: "hardhat" as const,
        abi: SwapStoreGovernorAbi.abi,
        address: process.env.HARDHAT_SWAP_STORE_GOVERNOR_ADDRESS as `0x${string}`,
        startBlock: hardhatStartBlock,
      },
    }),

    // ─── Admin ──────────────────────────────────────────────────────────────
    ...(sepoliaEnabled && {
      AdminSepolia: {
        chain: "sepolia" as const,
        abi: AdminAbi.abi,
        address: AdminAbi.addresses.sepolia as `0x${string}`,
        startBlock: AdminAbi.startBlocks.sepolia,
      },
    }),
    ...(baseEnabled && {
      AdminBase: {
        chain: "base" as const,
        abi: AdminAbi.abi,
        address: AdminAbi.addresses.base as `0x${string}`,
        startBlock: AdminAbi.startBlocks.base,
      },
    }),
    ...(mainnetEnabled && {
      AdminMainnet: {
        chain: "mainnet" as const,
        abi: AdminAbi.abi,
        address: AdminAbi.addresses.mainnet as `0x${string}`,
        startBlock: AdminAbi.startBlocks.mainnet,
      },
    }),
    ...(hardhatEnabled && process.env.HARDHAT_ADMIN_ADDRESS && {
      AdminHardhat: {
        chain: "hardhat" as const,
        abi: AdminAbi.abi,
        address: process.env.HARDHAT_ADMIN_ADDRESS as `0x${string}`,
        startBlock: hardhatStartBlock,
      },
    }),

    // ─── SwapPositionWrapper (ERC-721 wrapper over buyer swap positions) ────
    ...(sepoliaEnabled && {
      SwapPositionWrapperSepolia: {
        chain: "sepolia" as const,
        abi: SwapPositionWrapperAbi.abi,
        address: SwapPositionWrapperAbi.addresses.sepolia as `0x${string}`,
        startBlock: SwapPositionWrapperAbi.startBlocks.sepolia,
      },
    }),
    ...(baseEnabled && {
      SwapPositionWrapperBase: {
        chain: "base" as const,
        abi: SwapPositionWrapperAbi.abi,
        address: SwapPositionWrapperAbi.addresses.base as `0x${string}`,
        startBlock: SwapPositionWrapperAbi.startBlocks.base,
      },
    }),
    ...(mainnetEnabled && {
      SwapPositionWrapperMainnet: {
        chain: "mainnet" as const,
        abi: SwapPositionWrapperAbi.abi,
        address: SwapPositionWrapperAbi.addresses.mainnet as `0x${string}`,
        startBlock: SwapPositionWrapperAbi.startBlocks.mainnet,
      },
    }),
    ...(hardhatEnabled && process.env.HARDHAT_SWAP_POSITION_WRAPPER_ADDRESS && {
      SwapPositionWrapperHardhat: {
        chain: "hardhat" as const,
        abi: SwapPositionWrapperAbi.abi,
        address: process.env.HARDHAT_SWAP_POSITION_WRAPPER_ADDRESS as `0x${string}`,
        startBlock: hardhatStartBlock,
      },
    }),

    // ─── KairosSwapMarketplace (secondary market for wrapped positions) ────
    // Listings, fills and fees for the exchange app. Sepolia only for now.
    ...(sepoliaEnabled && {
      KairosSwapMarketplaceSepolia: {
        chain: "sepolia" as const,
        abi: KairosSwapMarketplaceAbi.abi,
        address: KairosSwapMarketplaceAbi.addresses.sepolia,
        startBlock: KairosSwapMarketplaceAbi.startBlocks.sepolia,
      },
    }),
    ...(hardhatEnabled && process.env.HARDHAT_KAIROS_MARKETPLACE_ADDRESS && {
      KairosSwapMarketplaceHardhat: {
        chain: "hardhat" as const,
        abi: KairosSwapMarketplaceAbi.abi,
        address: process.env.HARDHAT_KAIROS_MARKETPLACE_ADDRESS as `0x${string}`,
        startBlock: hardhatStartBlock,
      },
    }),

    // ─── KairosKrystals (Base only — KTK ERC20 reward token) ───────────────
    ...(baseEnabled && {
      KairosKrystalsBase: {
        chain: "base" as const,
        abi: KairosKrystalsAbi.abi,
        address: KairosKrystalsAbi.address,
        startBlock: KairosKrystalsAbi.startBlock,
      },
    }),

    // ─── RateOrderBook (deposits, fills and settlement, for Krystals and the app) ─
    // Same handlers on both chains (src/rateOrderBook.ts); Sepolia's test book earns nothing.
    ...(baseEnabled && {
      RateOrderBookBase: {
        chain: "base" as const,
        abi: RateOrderBookAbi.abi,
        address: RateOrderBookAbi.addresses.base,
        startBlock: RateOrderBookAbi.startBlocks.base,
      },
      // The funding books: the same handlers, on their own ABI (FundingRateOrderBookAbi.ts says why).
      FundingRateOrderBookBase: {
        chain: "base" as const,
        abi: FundingRateOrderBookAbi.abi,
        address: FundingRateOrderBookAbi.addresses.base,
        startBlock: FundingRateOrderBookAbi.startBlocks.base,
      },
    }),
    ...(sepoliaEnabled && {
      RateOrderBookSepolia: {
        chain: "sepolia" as const,
        abi: RateOrderBookAbi.abi,
        address: RateOrderBookAbi.addresses.sepolia,
        startBlock: RateOrderBookAbi.startBlocks.sepolia,
      },
    }),

    // ─── Watchlist (watchlist.ts): the listed markets' oracles, and the books' governance and index sources ─
    // Handlers: src/oracle.ts (RiskRateOracle and wrapper tables) and src/stressMonitor.
    ...watched("RiskRateOracle", RiskRateOracleAbi.abi),
    ...watched("UpgradableRateOracle", UpgradableRateOracleAbi.abi),
    ...watched("UpgradableTenorRateOracle", UpgradableTenorRateOracleAbi.abi),
    ...watched("UpgradableSidedPremiumOracle", UpgradableSidedPremiumOracleAbi.abi),
    ...watched("BaseRateOracle", BaseRateOracleAbi.abi),
    ...watched("CreFundingFeed", CreFundingFeedAbi.abi),
    ...watched("OrderBook", OrderBookGovernanceAbi.abi),

    ...(hardhatEnabled && process.env.HARDHAT_RISK_RATE_ORACLE_ADDRESS && {
      RiskRateOracleHardhat: {
        chain: "hardhat" as const,
        abi: RiskRateOracleAbi.abi,
        address: process.env.HARDHAT_RISK_RATE_ORACLE_ADDRESS as `0x${string}`,
        startBlock: hardhatStartBlock,
      },
    }),

    // ─── BaseUpgradableOracleWrapper on a local chain (the deployed chains are in the watchlist above) ─
    ...(hardhatEnabled && hardhatWrappers.rate.length > 0 && {
      UpgradableRateOracleHardhat: {
        chain: "hardhat" as const,
        abi: UpgradableRateOracleAbi.abi,
        address: hardhatWrappers.rate,
        startBlock: hardhatStartBlock,
      },
    }),
    ...(hardhatEnabled && hardhatWrappers.tenor.length > 0 && {
      UpgradableTenorRateOracleHardhat: {
        chain: "hardhat" as const,
        abi: UpgradableTenorRateOracleAbi.abi,
        address: hardhatWrappers.tenor,
        startBlock: hardhatStartBlock,
      },
    }),
    ...(hardhatEnabled && hardhatWrappers.sidedPremium.length > 0 && {
      UpgradableSidedPremiumOracleHardhat: {
        chain: "hardhat" as const,
        abi: UpgradableSidedPremiumOracleAbi.abi,
        address: hardhatWrappers.sidedPremium,
        startBlock: hardhatStartBlock,
      },
    }),

    // ─── Vault V2 Factory ──────────────────────────────────────────────────
    ...(baseEnabled && {
      MockVaultV2FactoryBase: {
        chain: "base" as const,
        abi: MockVaultV2FactoryAbi.abi,
        address: MockVaultV2FactoryAbi.addresses.base as `0x${string}`,
        startBlock: MockVaultV2FactoryAbi.startBlocks.base,
      },
    }),
    ...(sepoliaEnabled && {
      MockVaultV2FactorySepolia: {
        chain: "sepolia" as const,
        abi: MockVaultV2FactoryAbi.abi,
        address: MockVaultV2FactoryAbi.addresses.sepolia as `0x${string}`,
        startBlock: MockVaultV2FactoryAbi.startBlocks.sepolia,
      },
    }),
    ...(hardhatFactoriesEnabled && {
      MockVaultV2FactoryHardhat: {
        chain: "hardhat" as const,
        abi: MockVaultV2FactoryAbi.abi,
        address: process.env.HARDHAT_VAULT_V2_FACTORY_ADDRESS as `0x${string}`,
        startBlock: hardhatStartBlock,
      },
    }),

    // ─── Buyer Adapter Factory ─────────────────────────────────────────────
    ...(baseEnabled && {
      KairosBuyerAdapterFactoryBase: {
        chain: "base" as const,
        abi: KairosBuyerAdapterFactoryAbi.abi,
        address: KairosBuyerAdapterFactoryAbi.addresses.base as `0x${string}`,
        startBlock: KairosBuyerAdapterFactoryAbi.startBlocks.base,
      },
    }),
    ...(sepoliaEnabled && {
      KairosBuyerAdapterFactorySepolia: {
        chain: "sepolia" as const,
        abi: KairosBuyerAdapterFactoryAbi.abi,
        address: KairosBuyerAdapterFactoryAbi.addresses.sepolia as `0x${string}`,
        startBlock: KairosBuyerAdapterFactoryAbi.startBlocks.sepolia,
      },
    }),
    ...(hardhatFactoriesEnabled && {
      KairosBuyerAdapterFactoryHardhat: {
        chain: "hardhat" as const,
        abi: KairosBuyerAdapterFactoryAbi.abi,
        address: process.env.HARDHAT_BUYER_ADAPTER_FACTORY_ADDRESS as `0x${string}`,
        startBlock: hardhatStartBlock,
      },
    }),

    // ─── Market Adapter Factory (LP) ───────────────────────────────────────
    ...(baseEnabled && {
      KairosMarketAdapterFactoryBase: {
        chain: "base" as const,
        abi: KairosMarketAdapterFactoryAbi.abi,
        address: KairosMarketAdapterFactoryAbi.addresses.base as `0x${string}`,
        startBlock: KairosMarketAdapterFactoryAbi.startBlocks.base,
      },
    }),
    ...(sepoliaEnabled && {
      KairosMarketAdapterFactorySepolia: {
        chain: "sepolia" as const,
        abi: KairosMarketAdapterFactoryAbi.abi,
        address: KairosMarketAdapterFactoryAbi.addresses.sepolia as `0x${string}`,
        startBlock: KairosMarketAdapterFactoryAbi.startBlocks.sepolia,
      },
    }),
    ...(hardhatFactoriesEnabled && {
      KairosMarketAdapterFactoryHardhat: {
        chain: "hardhat" as const,
        abi: KairosMarketAdapterFactoryAbi.abi,
        address: process.env.HARDHAT_MARKET_ADAPTER_FACTORY_ADDRESS as `0x${string}`,
        startBlock: hardhatStartBlock,
      },
    }),

    // ─── Buyer Adapter instances (factory-discovered) ──────────────────────
    ...(baseEnabled && {
      KairosBuyerAdapterBase: {
        chain: "base" as const,
        abi: KairosBuyerAdapterAbi.abi,
        address: factory({
          address: KairosBuyerAdapterFactoryAbi.addresses.base as `0x${string}`,
          event: AdapterCreatedEvent,
          parameter: "adapter",
        }),
        startBlock: KairosBuyerAdapterFactoryAbi.startBlocks.base,
      },
    }),
    ...(sepoliaEnabled && {
      KairosBuyerAdapterSepolia: {
        chain: "sepolia" as const,
        abi: KairosBuyerAdapterAbi.abi,
        address: factory({
          address: KairosBuyerAdapterFactoryAbi.addresses.sepolia as `0x${string}`,
          event: AdapterCreatedEvent,
          parameter: "adapter",
        }),
        startBlock: KairosBuyerAdapterFactoryAbi.startBlocks.sepolia,
      },
    }),
    ...(hardhatFactoriesEnabled && {
      KairosBuyerAdapterHardhat: {
        chain: "hardhat" as const,
        abi: KairosBuyerAdapterAbi.abi,
        address: factory({
          address: process.env.HARDHAT_BUYER_ADAPTER_FACTORY_ADDRESS as `0x${string}`,
          event: AdapterCreatedEvent,
          parameter: "adapter",
        }),
        startBlock: hardhatStartBlock,
      },
    }),

    // ─── Market Adapter instances (factory-discovered) ─────────────────────
    ...(baseEnabled && {
      KairosMarketAdapterBase: {
        chain: "base" as const,
        abi: KairosMarketAdapterAbi.abi,
        address: factory({
          address: KairosMarketAdapterFactoryAbi.addresses.base as `0x${string}`,
          event: AdapterCreatedEvent,
          parameter: "adapter",
        }),
        startBlock: KairosMarketAdapterFactoryAbi.startBlocks.base,
      },
    }),
    ...(sepoliaEnabled && {
      KairosMarketAdapterSepolia: {
        chain: "sepolia" as const,
        abi: KairosMarketAdapterAbi.abi,
        address: factory({
          address: KairosMarketAdapterFactoryAbi.addresses.sepolia as `0x${string}`,
          event: AdapterCreatedEvent,
          parameter: "adapter",
        }),
        startBlock: KairosMarketAdapterFactoryAbi.startBlocks.sepolia,
      },
    }),
    ...(hardhatFactoriesEnabled && {
      KairosMarketAdapterHardhat: {
        chain: "hardhat" as const,
        abi: KairosMarketAdapterAbi.abi,
        address: factory({
          address: process.env.HARDHAT_MARKET_ADAPTER_FACTORY_ADDRESS as `0x${string}`,
          event: AdapterCreatedEvent,
          parameter: "adapter",
        }),
        startBlock: hardhatStartBlock,
      },
    }),
  },
});
