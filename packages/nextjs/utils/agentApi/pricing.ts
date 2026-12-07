/**
 * Price SwapCore.buySwap for one market and notional, exactly as the contract would: the reads buySwap makes,
 * the collateral it posts, everything it pulls, and the slippage bounds the app's order widget sends. Shared
 * by /api/public/quote and the fixed-rate loan quote, so a swap priced for a loan is priced like any other.
 */
import { type SlippageBps, buySwapBounds, buyerTotals, collateralBaseRate, preflightWarnings } from "./quote";
import { type AgentChainId, type MarketSnapshot, readBuyerCollateral, readPricing, readProtocolFeeRate } from "./reads";
import { calculateLpCollateral } from "~~/utils/orderCalculations";

const ZERO_ID = `0x${"0".repeat(64)}`;

export type SwapPrice =
  | {
      ok: true;
      baseRate: bigint;
      riskPremium: bigint;
      swapRate: bigint;
      utilFee: bigint;
      protocolFeeRate: bigint;
      buyerCollateral: bigint;
      totals: ReturnType<typeof buyerTotals>;
      bounds: ReturnType<typeof buySwapBounds>;
      warnings: ReturnType<typeof preflightWarnings>;
      /** Pool backing posted against the swap: caps the gain it can pay. */
      maxGain: bigint;
    }
  // Same reads buySwap makes: if they revert here (stale oracle E610/E611, negative premium E612), a buy
  // reverts too.
  | { ok: false; reason: "ORACLE_UNAVAILABLE" };

export const priceSwap = async (
  chainId: AgentChainId,
  snap: MarketSnapshot,
  notional: bigint,
  slippage: SlippageBps,
  blockNumber: bigint,
): Promise<SwapPrice> => {
  const s = snap.struct;
  const twinId = s.correspondingMarketId.toLowerCase() === ZERO_ID ? null : s.correspondingMarketId;
  const [pricing, protocolFeeRate] = await Promise.all([
    readPricing(chainId, snap.id, twinId, notional, blockNumber),
    readProtocolFeeRate(chainId, blockNumber),
  ]);
  const { baseRate, riskPremium } = snap;
  if (
    baseRate === null ||
    riskPremium === null ||
    pricing.swapRate === null ||
    pricing.utilFee === null ||
    pricing.twinBaseRate === null
  ) {
    return { ok: false, reason: "ORACLE_UNAVAILABLE" };
  }

  const swapTerm = BigInt(s.swapTerm);
  const buyerCollateral = await readBuyerCollateral(
    chainId,
    [
      notional,
      collateralBaseRate(baseRate, pricing.twinBaseRate),
      pricing.utilFee,
      riskPremium,
      swapTerm,
      s.leverageMultiplier,
    ],
    blockNumber,
  );
  const totals = buyerTotals({
    notional,
    buyerCollateral,
    liquidationIncentive: s.liquidationIncentive,
    protocolFeeRate,
    swapTerm,
  });
  return {
    ok: true,
    baseRate,
    riskPremium,
    swapRate: pricing.swapRate,
    utilFee: pricing.utilFee,
    protocolFeeRate,
    buyerCollateral,
    totals,
    bounds: buySwapBounds({
      rateType: s.rateType,
      swapRate: pricing.swapRate,
      baseRate,
      utilFee: pricing.utilFee,
      riskPremium,
      totalIn: totals.totalIn,
      slippage,
    }),
    warnings: preflightWarnings({
      notional,
      availableLiquidity: snap.availableLiquidity ?? 0n,
      buyerCollateral,
      baseRate,
      swapTerm,
      leverageMultiplier: s.leverageMultiplier,
      minCollateral: s.minCollateral,
      terminated: s.terminated,
    }),
    maxGain: calculateLpCollateral(notional, baseRate, swapTerm, s.leverageMultiplier),
  };
};
