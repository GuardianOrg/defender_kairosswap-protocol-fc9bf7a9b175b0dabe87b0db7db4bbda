import type { Address, Client } from "viem";
import { getBlockNumber, readContract, simulateContract } from "viem/actions";
import { NetRecipient, WAD } from "../constants";
import { bpsToWad } from "../math/order";
import type { LpDashboardEntry, SettlementResult, SwapNetAmount, SwapPosition } from "../types";
import { getListedMarketIds, getRetiredMarketIds } from "./markets";
import { getKairosContracts, resolveChainId, toBytes32 } from "./shared";

interface ChainOption {
  chainId?: number;
}

/** Read a swap position (Views.viewSwap). Throws if it doesn't exist. */
export async function getSwapPosition(client: Client, opts: ChainOption & { swapId: string }): Promise<SwapPosition> {
  const { views } = getKairosContracts(resolveChainId(client, opts.chainId));
  const id = toBytes32(opts.swapId, "swapId");
  const swap = await readContract(client, { ...views, functionName: "viewSwap", args: [id] });
  if (swap.entryTimestamp === 0n) throw new Error(`Swap ${opts.swapId} does not exist`);
  return { ...swap, id };
}

/**
 * Net amount the swap would settle for now and who receives it. Simulates
 * SwapCore.getFreshSwapNetAmount, which refreshes the floating index first, so the result is
 * current even when the oracle hasn't been poked recently.
 */
export async function getSwapNetAmount(client: Client, opts: ChainOption & { swapId: string }): Promise<SwapNetAmount> {
  const { swapCore } = getKairosContracts(resolveChainId(client, opts.chainId));
  const { result } = await simulateContract(client, {
    ...swapCore,
    functionName: "getFreshSwapNetAmount",
    args: [toBytes32(opts.swapId, "swapId")],
  });
  return { netAmount: result[0], netRecipient: result[1] };
}

export interface EarlyExitPreview {
  settlement: SettlementResult;
  /** True when the buyer pays the net (netRecipient = LP). */
  buyerOwes: boolean;
  /** Tokens returned to the buyer: remaining collateral plus the prefunded liquidation bounty. */
  totalReturned: bigint;
}

/**
 * Simulate exiting a swap early as `account` and reconstruct what the buyer gets back
 * (Utils.settleSwap: collateral ± settlement, then collateral + bounty released). Use
 * `totalReturned` to derive `minExitAmount` (see `earlyExitMinAmount`). Reverts the way the
 * real call would (e.g. E506 when early exit isn't allowed yet).
 *
 * For a wrapped position, pass the SwapPositionWrapper's address as `account`: the wrapper owns
 * the swap and is the caller SwapCore sees.
 */
export async function previewEarlyExit(
  client: Client,
  opts: ChainOption & { swapId: string; account: Address },
): Promise<EarlyExitPreview> {
  const chainId = resolveChainId(client, opts.chainId);
  const { swapCore } = getKairosContracts(chainId);
  const swapId = toBytes32(opts.swapId, "swapId");
  // Both reads at one block, so the collateral and the settlement describe the same state.
  const blockNumber = await getBlockNumber(client);
  const [swap, { result }] = await Promise.all([
    readContract(client, { ...getKairosContracts(chainId).views, functionName: "viewSwap", args: [swapId], blockNumber }),
    simulateContract(client, {
      ...swapCore,
      functionName: "exitSwapEarly",
      args: [[{ swapId, minExitAmount: 0n }], opts.account],
      account: opts.account,
      blockNumber,
    }),
  ]);
  const settlement = result[0]!;
  const buyerOwes = settlement.netRecipient === NetRecipient.LP;
  const remaining = buyerOwes
    ? swap.collateralBalance - settlement.settlementAmount
    : swap.collateralBalance + settlement.settlementAmount;
  return { settlement, buyerOwes, totalReturned: remaining + swap.liquidationBounty };
}

/** minExitAmount for exitSwapEarly: the previewed total returned, less `bps` tolerance (default 50). */
export const earlyExitMinAmount = (totalReturned: bigint, bps = 50): bigint =>
  (totalReturned * (WAD - bpsToWad(bps))) / WAD;

/** Escrowed payout SwapCore holds for a swap whose settlement transfer failed (0 if none). */
export async function getEscrowedCollateral(client: Client, opts: ChainOption & { swapId: string }): Promise<bigint> {
  const { swapCore } = getKairosContracts(resolveChainId(client, opts.chainId));
  return readContract(client, { ...swapCore, functionName: "escrowedCollateral", args: [toBytes32(opts.swapId, "swapId")] });
}

// ── Liquidity providers ────────────────────────────────────────────────────────────────

/**
 * An account's LP positions with burn/fair values and vesting state (Views.viewLPDashboard).
 * Defaults to the listed and retired markets (retired ones may still hold LP funds to withdraw);
 * rows with zero shares are dropped.
 */
export async function getLpPositions(
  client: Client,
  opts: ChainOption & { account: Address; marketIds?: readonly string[] },
): Promise<LpDashboardEntry[]> {
  const chainId = resolveChainId(client, opts.chainId);
  const ids = opts.marketIds
    ? opts.marketIds.map(id => toBytes32(id, "marketId"))
    : [...getListedMarketIds(chainId), ...getRetiredMarketIds(chainId)];
  if (ids.length === 0) return [];
  const { views } = getKairosContracts(chainId);
  const rows = await readContract(client, { ...views, functionName: "viewLPDashboard", args: [opts.account, [...ids]] });
  return rows.filter(r => r.position.shares > 0n);
}

/** Shares a deposit would mint and the mint price (Views.previewSupply). */
export async function previewSupply(
  client: Client,
  opts: ChainOption & { marketId: string; amount: bigint },
): Promise<{ sharesOut: bigint; mintPrice: bigint }> {
  const { views } = getKairosContracts(resolveChainId(client, opts.chainId));
  const [sharesOut, mintPrice] = await readContract(client, {
    ...views,
    functionName: "previewSupply",
    args: [toBytes32(opts.marketId, "marketId"), opts.amount],
  });
  return { sharesOut, mintPrice };
}

export interface WithdrawPreview {
  sharesBurned: bigint;
  amountOut: bigint;
  /** The profit-vest cap limits this exit's price. */
  capApplied: boolean;
  effectivePrice: bigint;
}

/** Shares burned and collateral returned for a withdrawal (Views.previewWithdraw). */
export async function previewWithdraw(
  client: Client,
  opts: ChainOption & { marketId: string; account: Address; amount: bigint },
): Promise<WithdrawPreview> {
  const { views } = getKairosContracts(resolveChainId(client, opts.chainId));
  const [sharesBurned, amountOut, capApplied, effectivePrice] = await readContract(client, {
    ...views,
    functionName: "previewWithdraw",
    args: [toBytes32(opts.marketId, "marketId"), opts.account, opts.amount],
  });
  return { sharesBurned, amountOut, capApplied, effectivePrice };
}

/** supplyCollateral's minSharesOut: previewed shares less `bps` (default 50). 0n disables the check. */
export const supplySlippage = (preview: { sharesOut: bigint }, bps = 50): { minSharesOut: bigint } => ({
  minSharesOut: (preview.sharesOut * (WAD - bpsToWad(bps))) / WAD,
});

/**
 * withdrawCollateral's slippage arguments. Both bounds are always set:
 * - minCollateralOut floors what a full exit pays out. SwapCore treats any `amount` at or above
 *   the position's value as a full exit, so an amount that was partial at preview can become full
 *   at inclusion if the price drops; on a true partial the payout is pinned to `amount`, so the
 *   floor never binds.
 * - maxSharesToRedeem caps the shares a partial exit burns (its collateral out is fixed).
 */
export const withdrawSlippage = (
  preview: WithdrawPreview,
  bps = 50,
): { minCollateralOut: bigint; maxSharesToRedeem: bigint } => {
  const tol = bpsToWad(bps);
  return {
    minCollateralOut: (preview.amountOut * (WAD - tol)) / WAD,
    maxSharesToRedeem: (preview.sharesBurned * (WAD + tol)) / WAD,
  };
};
