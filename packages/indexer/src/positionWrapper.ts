import schema from "ponder:schema";
import { safeOn } from "./lib/safeOn";
import { slackLogger } from "./lib/slackLogger";

// ─── Helpers ─────────────────────────────────────────────────────────────────

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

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

// ─── SwapPositionWrapper (ERC-721 wrapper over buyer swap positions) ─────────
//
// Lifecycle: wrap() mints (Transfer from 0x0, then PositionWrapped) →
// holder-to-holder Transfers move beneficial ownership → settle()/settleBatch()
// emits PositionSettled exactly once per token on the credit transition →
// unwrap()/redeem() burns (Transfer to 0x0, then PositionUnwrapped /
// PositionRedeemed). Mint/burn Transfers are skipped — the Position* events
// carry the same state change with more context. tokenIds are never reused,
// so the wrappedPosition row is insert-once and closed in place.

function registerSwapPositionWrapperHandlers(contractName: string, chain: string) {
  const evt = (name: string) => `${contractName}:${name}`;
  const posId = (tokenId: bigint | string) => `${chain}-${tokenId}`;

  safeOn(evt("PositionWrapped"), withErrorLogging(evt("PositionWrapped"), async ({ event, context }: any) => {
    const owner = addr(event.args.owner);
    const timestamp = Number(event.block.timestamp);
    await context.db.insert(schema.wrappedPositionEvent).values({
      id: event.id,
      chain,
      eventType: "PositionWrapped",
      tokenId: event.args.tokenId.toString(),
      swapId: event.args.swapId,
      owner,
      blockNumber: event.block.number.toString(),
      timestamp,
    });
    await context.db.insert(schema.wrappedPosition).values({
      id: posId(event.args.tokenId),
      chain,
      tokenId: event.args.tokenId.toString(),
      swapId: event.args.swapId,
      currentOwner: owner,
      status: "active",
      settled: false,
      wrappedAt: timestamp,
      blockNumber: event.block.number.toString(),
      timestamp,
    });
  }));

  safeOn(evt("Transfer"), withErrorLogging(evt("Transfer"), async ({ event, context }: any) => {
    const from = addr(event.args.from);
    const to = addr(event.args.to);
    // Mint/burn transfers duplicate PositionWrapped/PositionUnwrapped/PositionRedeemed.
    if (from === ZERO_ADDRESS || to === ZERO_ADDRESS) return;
    const id = posId(event.args.tokenId);
    const position = await context.db.find(schema.wrappedPosition, { id });
    await context.db.insert(schema.wrappedPositionEvent).values({
      id: event.id,
      chain,
      eventType: "Transfer",
      tokenId: event.args.tokenId.toString(),
      swapId: position?.swapId ?? "",
      owner: to,
      from,
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });
    await context.db.update(schema.wrappedPosition, { id }).set({
      currentOwner: to,
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });
  }));

  safeOn(evt("PositionSettled"), withErrorLogging(evt("PositionSettled"), async ({ event, context }: any) => {
    await context.db.insert(schema.wrappedPositionEvent).values({
      id: event.id,
      chain,
      eventType: "PositionSettled",
      tokenId: event.args.tokenId.toString(),
      swapId: event.args.swapId,
      amount: event.args.amount.toString(),
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });
    await context.db.update(schema.wrappedPosition, { id: posId(event.args.tokenId) }).set({
      settled: true,
      settledAmount: event.args.amount.toString(),
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });
  }));

  safeOn(evt("PositionUnwrapped"), withErrorLogging(evt("PositionUnwrapped"), async ({ event, context }: any) => {
    const timestamp = Number(event.block.timestamp);
    await context.db.insert(schema.wrappedPositionEvent).values({
      id: event.id,
      chain,
      eventType: "PositionUnwrapped",
      tokenId: event.args.tokenId.toString(),
      swapId: event.args.swapId,
      owner: addr(event.args.owner),
      blockNumber: event.block.number.toString(),
      timestamp,
    });
    await context.db.update(schema.wrappedPosition, { id: posId(event.args.tokenId) }).set({
      status: "unwrapped",
      closedAt: timestamp,
      blockNumber: event.block.number.toString(),
      timestamp,
    });
  }));

  safeOn(evt("PositionRedeemed"), withErrorLogging(evt("PositionRedeemed"), async ({ event, context }: any) => {
    const timestamp = Number(event.block.timestamp);
    await context.db.insert(schema.wrappedPositionEvent).values({
      id: event.id,
      chain,
      eventType: "PositionRedeemed",
      tokenId: event.args.tokenId.toString(),
      swapId: event.args.swapId,
      owner: addr(event.args.holder),
      amount: event.args.amount.toString(),
      blockNumber: event.block.number.toString(),
      timestamp,
    });
    await context.db.update(schema.wrappedPosition, { id: posId(event.args.tokenId) }).set({
      status: "redeemed",
      closedAt: timestamp,
      blockNumber: event.block.number.toString(),
      timestamp,
    });
  }));
}

registerSwapPositionWrapperHandlers("SwapPositionWrapperSepolia", "sepolia");
registerSwapPositionWrapperHandlers("SwapPositionWrapperBase", "base");
registerSwapPositionWrapperHandlers("SwapPositionWrapperMainnet", "mainnet");
registerSwapPositionWrapperHandlers("SwapPositionWrapperHardhat", "hardhat");
