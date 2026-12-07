import type { SwapEntity } from "~~/hooks/useIndexer";
import type { SwapPosition } from "~~/utils/swapMarkets";

/**
 * Convert an indexer `swaps` row into the SwapPosition shape PositionsTableWidget renders.
 * Shared by the portfolio and NFT pages so both tables read a swap identically.
 */
export function swapEntityToPosition(swapEntity: SwapEntity): SwapPosition {
  const isSettled = swapEntity.status !== "open";

  return {
    // Identifiers
    swapId: swapEntity.swapId,
    marketId: swapEntity.marketId,
    userAddress: swapEntity.buyer,

    // Creation data
    notionalAmount: BigInt(swapEntity.notionalAmount || 0),
    poolCollateralBacking: BigInt(swapEntity.poolCollateralBacking || 0),
    swapRate: BigInt(swapEntity.swapRate || 0),
    baseRate: BigInt(swapEntity.baseRate || 0),
    entryTimestamp: BigInt(swapEntity.entryTimestamp || swapEntity.createdTimestamp || 0),

    // Buyer's collateral backing the swap — always the entry deposit. For closed
    // swaps, `buyerCollateralReleased` (below) carries the amount returned at close.
    collateralBalance: BigInt(swapEntity.buyerCollateral || 0),

    // Status
    settled: isSettled,
    isEarlyExit: swapEntity.status === "earlyExit",
    liquidated: swapEntity.status === "liquidated",

    // Fields from expanded SwapCreated event
    entryFloatingIndex: BigInt(swapEntity.entryFloatingIndex || 0),
    utilFee: BigInt(swapEntity.utilFee || 0),
    riskPremium: BigInt(swapEntity.riskPremium || 0),
    protocolFee: BigInt(swapEntity.protocolFee || 0),
    liquidationBounty: BigInt(swapEntity.liquidationBounty || 0),

    // From SwapClosed event (undefined while open)
    // Preserve null (don't coerce to 0n) so P&L code can distinguish
    // "indexer hasn't backfilled yet" from a genuine zero-settlement close.
    totalPaymentsMade: isSettled && swapEntity.totalPaymentsMade ? BigInt(swapEntity.totalPaymentsMade) : undefined,
    netRecipient: swapEntity.netRecipient ?? undefined,
    closureType: swapEntity.closureType ?? undefined,
    // Preserve null/undefined (don't coerce to 0n) so downstream P&L code
    // can distinguish "indexer hasn't backfilled yet" from "swap closed
    // with $0 returned" — the latter is a real loss; the former should
    // be excluded from the aggregate entirely. String "0" stays truthy
    // (a real zero-return liquidation is still represented as 0n).
    buyerCollateralReleased:
      isSettled && swapEntity.buyerCollateralReleased ? BigInt(swapEntity.buyerCollateralReleased) : undefined,
    lpCollateralReleased:
      isSettled && swapEntity.lpCollateralReleased ? BigInt(swapEntity.lpCollateralReleased) : undefined,
    amountSettled: isSettled && swapEntity.amountSettled ? BigInt(swapEntity.amountSettled) : undefined,
    floatingPayment: isSettled && swapEntity.floatingPayment ? BigInt(swapEntity.floatingPayment) : undefined,
    fixedPayment: isSettled && swapEntity.fixedPayment ? BigInt(swapEntity.fixedPayment) : undefined,
    earlyExitFee: isSettled && swapEntity.earlyExitFee ? BigInt(swapEntity.earlyExitFee) : undefined,
    floatingRate: isSettled && swapEntity.floatingRate ? BigInt(swapEntity.floatingRate) : undefined,
    // != null (not truthy): netSettlement can be a legitimate signed 0 (an even settlement) —
    // keep it as 0n rather than dropping the row as "not backfilled".
    netSettlement: isSettled && swapEntity.netSettlement != null ? BigInt(swapEntity.netSettlement) : undefined,
    closedTimestamp: swapEntity.closedTimestamp ?? undefined,
  };
}
