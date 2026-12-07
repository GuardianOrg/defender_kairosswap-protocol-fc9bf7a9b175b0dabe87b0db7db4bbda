import schema from "ponder:schema";
import { safeOn } from "./lib/safeOn";
import { slackLogger } from "./lib/slackLogger";

// ─── KairosSwapMarketplace (secondary market for wrapped positions) ──────────
//
// Sellers escrow a SwapPositionWrapper NFT and list it relative to the position's fair
// value; buyers fill at a price the contract computes from live FMV. The exchange app reads
// three tables:
//   marketplace_listing  each token's latest listing, with the position's fixed terms copied on
//   marketplace_market   running totals per market: active listings, fills, volume, fees, last sale
//   marketplace_event    the append-only tape, each row stamped with its listing's seller and market
//
// ListingUpdated, ListingCancelled, MarketplaceFeeForegone and ListingFilled all act on an
// open listing: the contract reverts them for a token that is not listed, so a missing
// listing row here is a handler bug and throws. A fill whose fee could not be delivered
// emits MarketplaceFeeForegone just before ListingFilled, in the same transaction; the
// amount is parked on the listing row and folded into the fill.

const BUY_FLOATING = 1; // Types.RateType: the position's fixed leg is baseRate (swapRate is 0)

const ERC20_SYMBOL_ABI = [
  { type: "function", name: "symbol", inputs: [], outputs: [{ type: "string" }], stateMutability: "view" },
] as const;

function addr(address: string): `0x${string}` {
  return address.toLowerCase() as `0x${string}`;
}

function withErrorLogging<T extends (...args: any[]) => Promise<void>>(handlerName: string, fn: T): T {
  return (async (...args: any[]) => {
    try {
      await fn(...args);
    } catch (error) {
      slackLogger.error(error, handlerName);
      throw error;
    }
  }) as T;
}

async function readSymbol(context: any, token: `0x${string}`): Promise<string | null> {
  try {
    return String(await context.client.readContract({ abi: ERC20_SYMBOL_ABI, address: token, functionName: "symbol" }));
  } catch {
    return null;
  }
}

function toWad(amount: bigint, decimals: number): bigint {
  return decimals <= 18 ? amount * 10n ** BigInt(18 - decimals) : amount / 10n ** BigInt(decimals - 18);
}

/** The position's fixed terms, from the core's SwapCreated as indexed in `swaps`. */
async function positionTerms(context: any, chain: string, swapId: string, marketId: string) {
  const swap = await context.db.find(schema.swaps, { id: `${chain}-${swapId}` });
  if (!swap) return { expiry: null, quotedRate: null, notional: null, notionalWad: null };
  const market = await context.db.find(schema.marketToken, { id: `${chain}-${marketId}` });
  const notional = BigInt(swap.notionalAmount);
  return {
    expiry: BigInt(swap.entryTimestamp) + BigInt(swap.swapTerm),
    quotedRate: BigInt(swap.rateType === BUY_FLOATING ? swap.baseRate : swap.swapRate),
    notional,
    notionalWad: market ? toWad(notional, market.decimals) : null,
  };
}

function registerMarketplaceHandlers(contractName: string, chain: string) {
  const evt = (name: string) => `${contractName}:${name}`;
  const on = (name: string, handler: (args: any) => Promise<void>) =>
    safeOn(evt(name), withErrorLogging(evt(name), handler));
  const listingId = (marketplace: string, tokenId: bigint) => `${chain}-${marketplace}-${tokenId}`;
  const marketRowId = (marketplace: string, marketId: string) => `${chain}-${marketplace}-${marketId}`;

  async function openListing(name: string, event: any, context: any) {
    const id = listingId(addr(event.log.address), event.args.tokenId);
    const listing = await context.db.find(schema.marketplaceListing, { id });
    if (listing?.status !== "active") {
      throw new Error(`${contractName} ${name} for ${id}, which has no active listing (tx ${event.transaction.hash})`);
    }
    return listing;
  }

  // Columns every tape row has, taken from the listing the event acts on.
  const tapeRow = (event: any, listing: any) => ({
    id: BigInt(event.id),
    chain,
    marketplace: listing.marketplace,
    tokenId: event.args.tokenId as bigint,
    swapId: listing.swapId,
    marketId: listing.marketId,
    seller: listing.seller,
    paymentToken: listing.paymentToken,
    blockNumber: event.block.number as bigint,
    logIndex: Number(event.log.logIndex),
    timestamp: Number(event.block.timestamp),
    txHash: event.transaction.hash,
  });

  on("ListingCreated", async ({ event, context }) => {
    const marketplace = addr(event.log.address);
    const marketId = addr(event.args.marketId);
    const terms = {
      mode: Number(event.args.mode),
      param: event.args.param as bigint,
      floorPrice: event.args.floorPrice as bigint,
      expiresAt: event.args.expiresAt as bigint,
    };
    const listing = {
      chain,
      marketplace,
      tokenId: event.args.tokenId as bigint,
      swapId: addr(event.args.swapId),
      marketId,
      seller: addr(event.args.seller),
      paymentToken: addr(event.args.paymentToken),
      ...terms,
      feeBps: Number(event.args.feeBps),
      status: "active",
      createdId: BigInt(event.id),
      createdBlock: event.block.number as bigint,
      createdTimestamp: Number(event.block.timestamp),
      ...(await positionTerms(context, chain, addr(event.args.swapId), marketId)),
      fillFeeForegone: null,
      buyer: null,
      fillPrice: null,
      fillFmv: null,
      fillFee: null,
      closedTimestamp: null,
    };
    await context.db
      .insert(schema.marketplaceListing)
      .values({ id: listingId(marketplace, listing.tokenId), ...listing })
      .onConflictDoUpdate(listing);

    const marketRow = marketRowId(marketplace, marketId);
    const existing = await context.db.find(schema.marketplaceMarket, { id: marketRow });
    // A symbol or decimals that could not be read is tried again on the market's next listing.
    const label =
      existing?.paymentSymbol != null && existing.paymentDecimals != null
        ? {}
        : {
            paymentSymbol: await readSymbol(context, listing.paymentToken),
            paymentDecimals:
              (await context.db.find(schema.marketToken, { id: `${chain}-${marketId}` }))?.decimals ?? null,
          };
    if (existing) {
      await context.db
        .update(schema.marketplaceMarket, { id: marketRow })
        .set((row: any) => ({ activeListings: row.activeListings + 1, ...label }));
    } else {
      await context.db.insert(schema.marketplaceMarket).values({
        id: marketRow,
        chain,
        marketplace,
        marketId,
        paymentToken: listing.paymentToken,
        paymentSymbol: null,
        paymentDecimals: null,
        ...label,
        activeListings: 1,
        fills: 0,
        volume: 0n,
        feesCollected: 0n,
        feesForegone: 0n,
      });
    }

    await context.db
      .insert(schema.marketplaceEvent)
      .values({ ...tapeRow(event, listing), eventType: "Created", feeBps: listing.feeBps, ...terms });
  });

  on("ListingUpdated", async ({ event, context }) => {
    const listing = await openListing("ListingUpdated", event, context);
    const terms = {
      mode: Number(event.args.mode),
      param: event.args.param as bigint,
      floorPrice: event.args.floorPrice as bigint,
      expiresAt: event.args.expiresAt as bigint,
    };
    await context.db.update(schema.marketplaceListing, { id: listing.id }).set(terms);
    await context.db.insert(schema.marketplaceEvent).values({ ...tapeRow(event, listing), eventType: "Updated", ...terms });
  });

  on("ListingCancelled", async ({ event, context }) => {
    const listing = await openListing("ListingCancelled", event, context);
    const stale = Boolean(event.args.stale);
    await context.db
      .update(schema.marketplaceListing, { id: listing.id })
      .set({ status: stale ? "stale" : "cancelled", closedTimestamp: Number(event.block.timestamp) });
    await context.db
      .update(schema.marketplaceMarket, { id: marketRowId(listing.marketplace, listing.marketId) })
      .set((row: any) => ({ activeListings: row.activeListings - 1 }));
    await context.db.insert(schema.marketplaceEvent).values({
      ...tapeRow(event, listing),
      eventType: stale ? "StaleDelist" : "Cancelled",
      caller: addr(event.args.caller),
    });
  });

  on("MarketplaceFeeForegone", async ({ event, context }) => {
    const listing = await openListing("MarketplaceFeeForegone", event, context);
    const amount = event.args.amount as bigint;
    await context.db.update(schema.marketplaceListing, { id: listing.id }).set({ fillFeeForegone: amount });
    await context.db
      .update(schema.marketplaceMarket, { id: marketRowId(listing.marketplace, listing.marketId) })
      .set((row: any) => ({ feesForegone: row.feesForegone + amount }));
    await context.db.insert(schema.marketplaceEvent).values({
      ...tapeRow(event, listing),
      eventType: "FeeForegone",
      seller: addr(event.args.seller),
      feeForegone: amount,
    });
  });

  on("ListingFilled", async ({ event, context }) => {
    const listing = await openListing("ListingFilled", event, context);
    const price = event.args.price as bigint;
    const fmv = event.args.fmv as bigint;
    const fee = event.args.fee as bigint;
    const foregone: bigint = listing.fillFeeForegone ?? 0n;
    const buyer = addr(event.args.buyer);
    const timestamp = Number(event.block.timestamp);
    await context.db.update(schema.marketplaceListing, { id: listing.id }).set({
      status: "filled",
      buyer,
      fillPrice: price,
      fillFmv: fmv,
      fillFee: fee,
      closedTimestamp: timestamp,
    });
    await context.db
      .update(schema.marketplaceMarket, { id: marketRowId(listing.marketplace, listing.marketId) })
      .set((row: any) => ({
        activeListings: row.activeListings - 1,
        fills: row.fills + 1,
        volume: row.volume + price,
        feesCollected: row.feesCollected + (fee > foregone ? fee - foregone : 0n),
        lastSaleId: BigInt(event.id),
        lastSaleTokenId: event.args.tokenId as bigint,
        lastSalePrice: price,
        lastSaleFmv: fmv,
        lastSaleBlock: event.block.number as bigint,
        lastSaleTimestamp: timestamp,
      }));
    await context.db.insert(schema.marketplaceEvent).values({
      ...tapeRow(event, listing),
      eventType: "Filled",
      swapId: addr(event.args.swapId),
      seller: addr(event.args.seller),
      buyer,
      mode: Number(event.args.mode),
      price,
      fmv,
      fee,
      feeForegone: listing.fillFeeForegone ?? null,
    });
  });
}

registerMarketplaceHandlers("KairosSwapMarketplaceSepolia", "sepolia");
registerMarketplaceHandlers("KairosSwapMarketplaceBase", "base");
registerMarketplaceHandlers("KairosSwapMarketplaceMainnet", "mainnet");
registerMarketplaceHandlers("KairosSwapMarketplaceHardhat", "hardhat");
