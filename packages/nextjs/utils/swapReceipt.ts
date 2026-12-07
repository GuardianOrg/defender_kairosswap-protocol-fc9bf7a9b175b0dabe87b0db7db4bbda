/**
 * Turn a mined transaction's `SwapCreated` log into the optimistic portfolio entry the indexer will later
 * supersede. Shared by every flow that opens a swap (OrderWidget's buySwap, the fixed-rate loan router).
 */
import { type Abi, type TransactionReceipt, parseEventLogs } from "viem";
import type { OptimisticSwap } from "~~/services/store/store";

export interface CreatedSwap {
  optimistic: OptimisticSwap;
  /** Raw decoded event args (bigints intact) for success summaries. */
  args: Record<string, any>;
}

export const createdSwapFromReceipt = ({
  receipt,
  swapCoreAbi,
  owner,
  chain,
}: {
  receipt: TransactionReceipt;
  swapCoreAbi: Abi | undefined;
  /** The position owner (`onBehalfOf`). */
  owner: string;
  /** Indexer chain name. */
  chain: string;
}): CreatedSwap | undefined => {
  if (!swapCoreAbi) return undefined;
  const parsed = parseEventLogs({ abi: swapCoreAbi, logs: receipt.logs, eventName: "SwapCreated" as any });
  const event = parsed.find((e: any) => String(e.args?.onBehalfOf ?? "").toLowerCase() === owner.toLowerCase()) as any;
  if (!event) return undefined;
  const a = event.args;
  const swapId = String(a.swapId).toLowerCase();
  return {
    args: a,
    optimistic: {
      addedAt: Date.now(),
      id: `${chain}-${swapId}`,
      swapId,
      chain,
      marketId: String(a.marketId).toLowerCase(),
      buyer: String(a.onBehalfOf).toLowerCase(),
      caller: String(a.caller).toLowerCase(),
      notionalAmount: a.notionalAmount.toString(),
      buyerCollateral: a.buyerCollateral.toString(),
      poolCollateralBacking: a.poolCollateralBacking.toString(),
      swapRate: a.swapRate.toString(),
      baseRate: a.baseRate.toString(),
      entryTimestamp: Number(a.entryTimestamp),
      entryFloatingIndex: a.entryFloatingIndex.toString(),
      utilFee: a.utilFee.toString(),
      riskPremium: a.riskPremium.toString(),
      swapTerm: Number(a.swapTerm),
      rateType: Number(a.rateType),
      protocolFee: a.protocolFee.toString(),
      liquidationBounty: a.liquidationBounty?.toString() ?? "0",
      createdBlockNumber: receipt.blockNumber.toString(),
      createdTimestamp: Math.floor(Date.now() / 1000),
      status: "open",
      closureType: null,
      buyerCollateralReleased: null,
      lpCollateralReleased: null,
      amountSettled: null,
      totalPaymentsMade: null,
      netRecipient: null,
      floatingPayment: null,
      fixedPayment: null,
      earlyExitFee: null,
      floatingRate: null,
      netSettlement: null,
      closedBlockNumber: null,
      closedTimestamp: null,
    },
  };
};
