import { SwapCore } from "../typechain-types/contracts/SwapCore";

/**
 * Extract swapId from a buySwap transaction receipt.
 * Parses the SwapCreated event to get the swapId.
 */
export const extractSwapIdFromReceipt = (receipt: any, swapCore: SwapCore): string => {
  const iface = swapCore.interface;
  for (const log of receipt.logs) {
    try {
      const parsed = iface.parseLog(log);
      if (parsed && parsed.name === "SwapCreated") {
        return parsed.args.swapId;
      }
    } catch {
      // Skip logs that don't match
    }
  }
  throw new Error("SwapCreated event not found in receipt");
};

/**
 * Helper to execute buySwap and return the swapId.
 */
export const buySwapAndGetId = async (
  swapCore: SwapCore,
  buyer: any,
  marketId: string,
  notionalAmount: bigint,
  onBehalfOf?: string,
): Promise<string> => {
  const buyerAddress = onBehalfOf || (await buyer.getAddress());
  const maxInt256 = 2n ** 255n - 1n;
  const tx = await swapCore
    .connect(buyer)
    .buySwap(marketId, notionalAmount, buyerAddress, maxInt256, 0n, 2n ** 256n - 1n);
  const receipt = await tx.wait();
  if (!receipt) throw new Error("No transaction receipt");
  return extractSwapIdFromReceipt(receipt, swapCore);
};

/**
 * Parsed SwapClosed event data from a makePayment, exitSwapEarly, or liquidateSwap receipt.
 */
export interface SwapClosedEvent {
  marketId: string;
  swapId: string;
  onBehalfOf: string;
  caller: string;
  closureType: number;
  buyerCollateralReleased: bigint;
  lpCollateralReleased: bigint;
  amountSettled: bigint;
  totalPaymentsMade: bigint;
  netRecipient: number;
  floatingPayment: bigint;
  fixedPayment: bigint;
  earlyExitFee: bigint;
  floatingRate: bigint;
  netSettlement: bigint;
  liquidatorReward: bigint;
}

/** @deprecated Use SwapClosedEvent instead */
export type PaymentSettledEvent = SwapClosedEvent;

/**
 * Extract all SwapClosed events from a transaction receipt.
 */
export const extractSwapClosedEvents = (receipt: any, swapCore: SwapCore): SwapClosedEvent[] => {
  const iface = swapCore.interface;
  const events: SwapClosedEvent[] = [];
  for (const log of receipt.logs) {
    try {
      const parsed = iface.parseLog(log);
      if (parsed && parsed.name === "SwapClosed") {
        events.push({
          marketId: parsed.args[0],
          swapId: parsed.args[1],
          onBehalfOf: parsed.args[2],
          caller: parsed.args[3],
          closureType: Number(parsed.args[4]),
          buyerCollateralReleased: parsed.args[5],
          lpCollateralReleased: parsed.args[6],
          amountSettled: parsed.args[7],
          totalPaymentsMade: parsed.args[8],
          netRecipient: Number(parsed.args[9]),
          floatingPayment: parsed.args[10],
          fixedPayment: parsed.args[11],
          earlyExitFee: parsed.args[12],
          floatingRate: parsed.args[13],
          netSettlement: parsed.args[14],
          liquidatorReward: parsed.args[15],
        });
      }
    } catch {
      // Skip logs that don't match
    }
  }
  return events;
};

/**
 * Extract a single SwapClosed event, optionally filtered by swapId.
 */
export const extractSwapClosedEvent = (receipt: any, swapCore: SwapCore, swapId?: string): SwapClosedEvent => {
  const events = extractSwapClosedEvents(receipt, swapCore);
  if (swapId) {
    const event = events.find(e => e.swapId === swapId);
    if (!event) throw new Error(`SwapClosed event not found for swapId ${swapId}`);
    return event;
  }
  if (events.length === 0) throw new Error("SwapClosed event not found in receipt");
  return events[0];
};

/** @deprecated Use extractSwapClosedEvents instead */
export const extractPaymentSettledEvents = extractSwapClosedEvents;
/** @deprecated Use extractSwapClosedEvent instead */
export const extractPaymentSettledEvent = extractSwapClosedEvent;

export const getSwapPositionForTesting = async (swapId: string, swapCore: SwapCore) => {
  const swap = await swapCore.swapPositions(swapId);
  return {
    marketId: swap[0], // 0
    userAddress: swap[1], // 1
    settled: swap[2], // 2
    isEarlyExit: swap[3], // 3
    collateralBalance: swap[4], // 4
    notionalAmount: swap[5], // 5
    baseRate: swap[6], // 6
    swapRate: swap[7], // 7
    entryTimestamp: swap[8], // 8
    entryFloatingIndex: swap[9], // 9
    poolCollateralBacking: swap[10], // 10
    utilFee: swap[11], // 11
    riskPremium: swap[12], // 12
    liquidationBounty: swap[13], // 13
  };
};
