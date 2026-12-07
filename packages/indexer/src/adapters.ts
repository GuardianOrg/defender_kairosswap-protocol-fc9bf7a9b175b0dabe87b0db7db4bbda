import schema from "ponder:schema";
import { safeOn } from "./lib/safeOn";
import { slackLogger } from "./lib/slackLogger";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function addr(address: string): string {
  return address.toLowerCase();
}

function withErrorLogging<T extends (...args: any[]) => Promise<void>>(
  handlerName: string,
  fn: T,
): T {
  return (async (...args: any[]) => {
    try {
      await fn(...args);
    } catch (error) {
      slackLogger.error(error, handlerName);
      throw error;
    }
  }) as T;
}

// ─── Vault V2 Factory ──────────────────────────────────────────────────────

safeOn("MockVaultV2FactoryBase:CreateVaultV2", withErrorLogging("MockVaultV2FactoryBase:CreateVaultV2", async ({ event, context }) => {
  await context.db.insert(schema.vaultCreated).values({
    id: event.id,
    chain: "base",
    owner: addr(event.args.owner),
    asset: addr(event.args.asset),
    salt: event.args.salt,
    vaultAddress: addr(event.args.newVaultV2),
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("MockVaultV2FactorySepolia:CreateVaultV2", withErrorLogging("MockVaultV2FactorySepolia:CreateVaultV2", async ({ event, context }) => {
  await context.db.insert(schema.vaultCreated).values({
    id: event.id,
    chain: "sepolia",
    owner: addr(event.args.owner),
    asset: addr(event.args.asset),
    salt: event.args.salt,
    vaultAddress: addr(event.args.newVaultV2),
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

// ─── Buyer Adapter Factory ─────────────────────────────────────────────────

safeOn("KairosBuyerAdapterFactoryBase:AdapterCreated", withErrorLogging("KairosBuyerAdapterFactoryBase:AdapterCreated", async ({ event, context }) => {
  await context.db.insert(schema.adapterCreated).values({
    id: event.id,
    chain: "base",
    vault: addr(event.args.vault),
    adapter: addr(event.args.adapter),
    asset: addr(event.args.asset),
    marketId: event.args.marketId,
    adapterType: "buyer",
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosBuyerAdapterFactorySepolia:AdapterCreated", withErrorLogging("KairosBuyerAdapterFactorySepolia:AdapterCreated", async ({ event, context }) => {
  await context.db.insert(schema.adapterCreated).values({
    id: event.id,
    chain: "sepolia",
    vault: addr(event.args.vault),
    adapter: addr(event.args.adapter),
    asset: addr(event.args.asset),
    marketId: event.args.marketId,
    adapterType: "buyer",
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

// ─── Market Adapter Factory (LP) ───────────────────────────────────────────

safeOn("KairosMarketAdapterFactoryBase:AdapterCreated", withErrorLogging("KairosMarketAdapterFactoryBase:AdapterCreated", async ({ event, context }) => {
  await context.db.insert(schema.adapterCreated).values({
    id: event.id,
    chain: "base",
    vault: addr(event.args.vault),
    adapter: addr(event.args.adapter),
    asset: addr(event.args.asset),
    marketId: event.args.marketId,
    adapterType: "market",
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosMarketAdapterFactorySepolia:AdapterCreated", withErrorLogging("KairosMarketAdapterFactorySepolia:AdapterCreated", async ({ event, context }) => {
  await context.db.insert(schema.adapterCreated).values({
    id: event.id,
    chain: "sepolia",
    vault: addr(event.args.vault),
    adapter: addr(event.args.adapter),
    asset: addr(event.args.asset),
    marketId: event.args.marketId,
    adapterType: "market",
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

// ─── Buyer Adapter events (factory-discovered) ────────────────────────────

safeOn("KairosBuyerAdapterBase:SwapBought", withErrorLogging("KairosBuyerAdapterBase:SwapBought", async ({ event, context }) => {
  await context.db.insert(schema.adapterSwapBought).values({
    id: event.id,
    chain: "base",
    adapter: addr(event.log.address),
    marketId: event.args.marketId,
    swapId: event.args.swapId,
    notionalAmount: event.args.notionalAmount,
    tokensConsumed: event.args.tokensConsumed,
    collateralAllocated: event.args.collateralAllocated,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosBuyerAdapterSepolia:SwapBought", withErrorLogging("KairosBuyerAdapterSepolia:SwapBought", async ({ event, context }) => {
  await context.db.insert(schema.adapterSwapBought).values({
    id: event.id,
    chain: "sepolia",
    adapter: addr(event.log.address),
    marketId: event.args.marketId,
    swapId: event.args.swapId,
    notionalAmount: event.args.notionalAmount,
    tokensConsumed: event.args.tokensConsumed,
    collateralAllocated: event.args.collateralAllocated,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosBuyerAdapterBase:PaymentMade", withErrorLogging("KairosBuyerAdapterBase:PaymentMade", async ({ event, context }) => {
  await context.db.insert(schema.adapterPaymentMade).values({
    id: event.id,
    chain: "base",
    adapter: addr(event.log.address),
    swapId: event.args.swapId,
    collateralReleased: event.args.collateralReleased,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosBuyerAdapterSepolia:PaymentMade", withErrorLogging("KairosBuyerAdapterSepolia:PaymentMade", async ({ event, context }) => {
  await context.db.insert(schema.adapterPaymentMade).values({
    id: event.id,
    chain: "sepolia",
    adapter: addr(event.log.address),
    swapId: event.args.swapId,
    collateralReleased: event.args.collateralReleased,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosBuyerAdapterBase:SwapRemoved", withErrorLogging("KairosBuyerAdapterBase:SwapRemoved", async ({ event, context }) => {
  await context.db.insert(schema.adapterSwapRemoved).values({
    id: event.id,
    chain: "base",
    adapter: addr(event.log.address),
    marketId: event.args.marketId,
    swapId: event.args.swapId,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosBuyerAdapterSepolia:SwapRemoved", withErrorLogging("KairosBuyerAdapterSepolia:SwapRemoved", async ({ event, context }) => {
  await context.db.insert(schema.adapterSwapRemoved).values({
    id: event.id,
    chain: "sepolia",
    adapter: addr(event.log.address),
    marketId: event.args.marketId,
    swapId: event.args.swapId,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosBuyerAdapterBase:Swept", withErrorLogging("KairosBuyerAdapterBase:Swept", async ({ event, context }) => {
  await context.db.insert(schema.adapterSwept).values({
    id: event.id,
    chain: "base",
    adapter: addr(event.log.address),
    adapterType: "buyer",
    amount: event.args.amount,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosBuyerAdapterSepolia:Swept", withErrorLogging("KairosBuyerAdapterSepolia:Swept", async ({ event, context }) => {
  await context.db.insert(schema.adapterSwept).values({
    id: event.id,
    chain: "sepolia",
    adapter: addr(event.log.address),
    adapterType: "buyer",
    amount: event.args.amount,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

// ─── Market Adapter (LP) events (factory-discovered) ───────────────────────

safeOn("KairosMarketAdapterBase:Allocated", withErrorLogging("KairosMarketAdapterBase:Allocated", async ({ event, context }) => {
  await context.db.insert(schema.adapterAllocated).values({
    id: event.id,
    chain: "base",
    adapter: addr(event.log.address),
    marketId: event.args.marketId,
    assets: event.args.assets,
    sharesReceived: event.args.sharesReceived,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosMarketAdapterSepolia:Allocated", withErrorLogging("KairosMarketAdapterSepolia:Allocated", async ({ event, context }) => {
  await context.db.insert(schema.adapterAllocated).values({
    id: event.id,
    chain: "sepolia",
    adapter: addr(event.log.address),
    marketId: event.args.marketId,
    assets: event.args.assets,
    sharesReceived: event.args.sharesReceived,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosMarketAdapterBase:Deallocated", withErrorLogging("KairosMarketAdapterBase:Deallocated", async ({ event, context }) => {
  await context.db.insert(schema.adapterDeallocated).values({
    id: event.id,
    chain: "base",
    adapter: addr(event.log.address),
    marketId: event.args.marketId,
    assets: event.args.assets,
    sharesBurned: event.args.sharesBurned,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosMarketAdapterSepolia:Deallocated", withErrorLogging("KairosMarketAdapterSepolia:Deallocated", async ({ event, context }) => {
  await context.db.insert(schema.adapterDeallocated).values({
    id: event.id,
    chain: "sepolia",
    adapter: addr(event.log.address),
    marketId: event.args.marketId,
    assets: event.args.assets,
    sharesBurned: event.args.sharesBurned,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosMarketAdapterBase:Swept", withErrorLogging("KairosMarketAdapterBase:Swept", async ({ event, context }) => {
  await context.db.insert(schema.adapterSwept).values({
    id: event.id,
    chain: "base",
    adapter: addr(event.log.address),
    adapterType: "market",
    amount: event.args.amount,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosMarketAdapterSepolia:Swept", withErrorLogging("KairosMarketAdapterSepolia:Swept", async ({ event, context }) => {
  await context.db.insert(schema.adapterSwept).values({
    id: event.id,
    chain: "sepolia",
    adapter: addr(event.log.address),
    adapterType: "market",
    amount: event.args.amount,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

// ─── Hardhat handlers (mirror Base/Sepolia) ────────────────────────────────

// Factory events
safeOn("MockVaultV2FactoryHardhat:CreateVaultV2", withErrorLogging("MockVaultV2FactoryHardhat:CreateVaultV2", async ({ event, context }: any) => {
  await context.db.insert(schema.vaultCreated).values({
    id: event.id,
    chain: "hardhat",
    owner: addr(event.args.owner),
    asset: addr(event.args.asset),
    salt: event.args.salt,
    vaultAddress: addr(event.args.newVaultV2),
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosBuyerAdapterFactoryHardhat:AdapterCreated", withErrorLogging("KairosBuyerAdapterFactoryHardhat:AdapterCreated", async ({ event, context }: any) => {
  await context.db.insert(schema.adapterCreated).values({
    id: event.id,
    chain: "hardhat",
    vault: addr(event.args.vault),
    adapter: addr(event.args.adapter),
    asset: addr(event.args.asset),
    marketId: event.args.marketId,
    adapterType: "buyer",
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosMarketAdapterFactoryHardhat:AdapterCreated", withErrorLogging("KairosMarketAdapterFactoryHardhat:AdapterCreated", async ({ event, context }: any) => {
  await context.db.insert(schema.adapterCreated).values({
    id: event.id,
    chain: "hardhat",
    vault: addr(event.args.vault),
    adapter: addr(event.args.adapter),
    asset: addr(event.args.asset),
    marketId: event.args.marketId,
    adapterType: "market",
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

// Buyer Adapter events
safeOn("KairosBuyerAdapterHardhat:SwapBought", withErrorLogging("KairosBuyerAdapterHardhat:SwapBought", async ({ event, context }: any) => {
  await context.db.insert(schema.adapterSwapBought).values({
    id: event.id,
    chain: "hardhat",
    adapter: addr(event.log.address),
    marketId: event.args.marketId,
    swapId: event.args.swapId,
    notionalAmount: event.args.notionalAmount,
    tokensConsumed: event.args.tokensConsumed,
    collateralAllocated: event.args.collateralAllocated,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosBuyerAdapterHardhat:PaymentMade", withErrorLogging("KairosBuyerAdapterHardhat:PaymentMade", async ({ event, context }: any) => {
  await context.db.insert(schema.adapterPaymentMade).values({
    id: event.id,
    chain: "hardhat",
    adapter: addr(event.log.address),
    swapId: event.args.swapId,
    collateralReleased: event.args.collateralReleased,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosBuyerAdapterHardhat:SwapRemoved", withErrorLogging("KairosBuyerAdapterHardhat:SwapRemoved", async ({ event, context }: any) => {
  await context.db.insert(schema.adapterSwapRemoved).values({
    id: event.id,
    chain: "hardhat",
    adapter: addr(event.log.address),
    marketId: event.args.marketId,
    swapId: event.args.swapId,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosBuyerAdapterHardhat:Swept", withErrorLogging("KairosBuyerAdapterHardhat:Swept", async ({ event, context }: any) => {
  await context.db.insert(schema.adapterSwept).values({
    id: event.id,
    chain: "hardhat",
    adapter: addr(event.log.address),
    adapterType: "buyer",
    amount: event.args.amount,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

// Market Adapter (LP) events
safeOn("KairosMarketAdapterHardhat:Allocated", withErrorLogging("KairosMarketAdapterHardhat:Allocated", async ({ event, context }: any) => {
  await context.db.insert(schema.adapterAllocated).values({
    id: event.id,
    chain: "hardhat",
    adapter: addr(event.log.address),
    marketId: event.args.marketId,
    assets: event.args.assets,
    sharesReceived: event.args.sharesReceived,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosMarketAdapterHardhat:Deallocated", withErrorLogging("KairosMarketAdapterHardhat:Deallocated", async ({ event, context }: any) => {
  await context.db.insert(schema.adapterDeallocated).values({
    id: event.id,
    chain: "hardhat",
    adapter: addr(event.log.address),
    marketId: event.args.marketId,
    assets: event.args.assets,
    sharesBurned: event.args.sharesBurned,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));

safeOn("KairosMarketAdapterHardhat:Swept", withErrorLogging("KairosMarketAdapterHardhat:Swept", async ({ event, context }: any) => {
  await context.db.insert(schema.adapterSwept).values({
    id: event.id,
    chain: "hardhat",
    adapter: addr(event.log.address),
    adapterType: "market",
    amount: event.args.amount,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
  });
}));
