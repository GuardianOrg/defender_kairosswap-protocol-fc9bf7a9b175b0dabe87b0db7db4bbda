import { useMemo } from "react";
import { useScaffoldReadContract } from "~~/hooks/scaffold-eth";
import {
  MarketData,
  effectiveRate,
  useAvailableLiquidity,
  useBaseSwapRate,
  useCurrentReferenceRate,
  usePreviewUtilizationFee,
  useRiskPremium,
} from "~~/utils/swapMarkets";
// Type only, erased at build: /predict renders PredictionCard off this hook and must not ship /get-started's payoff maths.
import type { PreviewInput } from "~~/utils/trade/payoff";

const SECONDS_IN_YEAR = 365 * 24 * 60 * 60;
const WAD = 1e18;
const ZERO_MARKET_ID = /^0x0+$/;

export interface SideQuote {
  /** Return on collateral over the term if the variable rate holds (a decimal: 0.0326 = 3.26%). Signed. */
  yieldValue: number | null;
  /** `yieldValue` annualised, simple. Signed. */
  aprValue: number | null;
  /** True while `yieldValue` is still null and one of its reads is in flight (PredictionCard's spinner). */
  yieldLoading: boolean;
  /** Average variable rate over the term at which this side nets to zero after every fee, in WAD. Signed. */
  breakEvenWad: bigint | null;
  /**
   * The market's risk-premium oracle reports itself invalid, so a buy reverts E605 ("paused"). Every figure is
   * null meanwhile; `unavailable` is true as well once the other reads settle.
   */
  oracleInvalid: boolean;
  /**
   * Every read has settled and the quote still lacks its return or its break-even: a failed read, an invalid
   * risk-premium oracle, a twin quote that never resolved, or no liquidity to price against. Never true while a
   * read (liquidity included) is in flight, so `!unavailable && breakEvenWad === null` means "still loading".
   */
  unavailable: boolean;
  /**
   * The reads behind the same 1%-of-liquidity position, for utils/trade/payoff's `previewQuote`, so /get-started's
   * direction step can state its break-even, whether it can profit and what today's rate would return with the
   * review's maths (it runs that maths itself). Null until every read has landed, and whenever the premium is unread,
   * failed or invalid. Memoised: a new object only when a read changes. PredictionCard ignores it.
   */
  previewInput: PreviewInput | null;
}

/**
 * One side's quote at a 1%-of-liquidity trade: return over the term at today's rates, its annualised rate,
 * and the break-even reference rate.
 *
 * The return is assembled here rather than read off Views.calculateSwapRate: that preview returns 0
 * for a BUY_FLOATING market on a Cumulative oracle (the floating leg settles off index ratios), which
 * left the Down side with no rate to price and a leverage quoted off the MIN_RATE floor. Both sides
 * use the same shape instead — the leg the buyer receives minus the leg they pay, with the pool fee
 * (util fee + risk premium) on the paid leg — scaled by the leverage buySwap actually grants:
 * notional / calculateBuyerCollateral, which sizes collateral off the larger-magnitude base quote of
 * the pair (SwapCore.buySwap's collateralBaseRate), so the twin's quote is read too. The term cancels
 * out of return = leverage × spread × term/year, leaving leverageMultiplier × spread / collateralRate.
 *
 * Break-even is the variable rate at which the position nets to zero after every fee buySwap
 * charges: the pool fee, plus the protocol fee taken up front (notional × rate × term / year, never
 * returned at settlement) — an annual rate, so it shifts the threshold by exactly that rate. All-in
 * fixed rate + protocol fee on BUY_FIXED; fixed rate net of both fees on BUY_FLOATING. Every figure
 * is null while any input is unresolved: the premium hook reads 0 while loading, which would quote
 * it too favourably.
 *
 * Shared by PredictionCard (`/predict`) and the `/get-started` side step. `rateFloorWad` only goes into
 * `previewInput` (0 for a Cumulative oracle, whose rate cannot go below zero; null for a signed one).
 */
export const useSideQuote = (
  market: MarketData,
  marketId: string,
  chainId: number,
  rateFloorWad: bigint | null = null,
): SideQuote => {
  // Capacity mirrors the contract's gate, which is keyed on the market's own base rate (not the
  // reference rate) — the same inputs OrderWidget uses, so the sizing matches the widget.
  const { baseRate, isLoading: baseRateLoading } = useBaseSwapRate(marketId, { watch: true });
  const baseRateWad = baseRate as bigint | undefined;
  const twinMarketId = ZERO_MARKET_ID.test(market.correspondingMarketId) ? undefined : market.correspondingMarketId;
  const { baseRate: twinBaseRate, isLoading: twinBaseRateLoading } = useBaseSwapRate(twinMarketId, { watch: true });
  const twinBaseRateWad = twinBaseRate as bigint | undefined;
  const { referenceRateWad, isLoading: referenceRateLoading } = useCurrentReferenceRate(marketId);
  const { availableLiquidity, isLoading: liquidityLoading } = useAvailableLiquidity(
    marketId,
    baseRateWad,
    market.swapTerm,
    market.leverageMultiplier,
  );
  const tradeSize = availableLiquidity ? availableLiquidity / 100n : undefined;

  const { utilizationFee, isLoading: utilFeeLoading } = usePreviewUtilizationFee(
    marketId,
    tradeSize && tradeSize > 0n ? tradeSize : undefined,
  );
  // The premium reads 0 while loading, after a failed read AND when the oracle reports itself
  // invalid — the last two are not "no premium" (buying then reverts E605), so all three withhold.
  const {
    riskPremiumWad,
    isLoading: riskPremiumLoading,
    error: riskPremiumError,
    oracleInvalid: riskPremiumOracleInvalid,
  } = useRiskPremium(market.riskPremiumOracle, chainId);
  const riskPremiumReady = !riskPremiumLoading && !riskPremiumError && !riskPremiumOracleInvalid;
  // Annual protocol fee rate set by Admin (same read as OrderWidget's Protocol Fee row, so react-query serves
  // both from one entry). Undefined until read: never treated as "no fee". The generated types widen a uint256
  // read to a union across the deployed chains' ABIs, hence the narrowing cast.
  const { data: protocolFeeRateRaw, isLoading: protocolFeeLoading } = useScaffoldReadContract({
    contractName: "Admin",
    functionName: "PROTOCOL_FEE_RATE",
    query: { staleTime: 30_000 },
  });
  const protocolFeeWad = protocolFeeRateRaw as bigint | undefined;

  let yieldValue: number | null = null;
  let aprValue: number | null = null;
  let breakEvenWad: bigint | null = null;
  if (baseRateWad !== undefined && utilizationFee !== undefined && riskPremiumReady) {
    const poolFeeWad = utilizationFee + riskPremiumWad;
    if (protocolFeeWad !== undefined) {
      const feesWad = poolFeeWad + protocolFeeWad;
      breakEvenWad = market.rateType === 0 ? baseRateWad + feesWad : baseRateWad - feesWad;
    }
    // Fail closed on a paired market whose twin quote is still resolving: pricing collateral off
    // this side alone can overstate the leverage.
    const twinReady = !twinMarketId || twinBaseRateWad !== undefined;
    if (referenceRateWad !== undefined && twinReady && market.swapTerm > 0n) {
      const collateralBaseRateWad =
        twinBaseRateWad !== undefined && effectiveRate(twinBaseRateWad) > effectiveRate(baseRateWad)
          ? twinBaseRateWad
          : baseRateWad;
      const collateralRateWad = effectiveRate(collateralBaseRateWad) + poolFeeWad;
      const spreadWad =
        market.rateType === 0
          ? referenceRateWad - (baseRateWad + poolFeeWad)
          : baseRateWad - (referenceRateWad + poolFeeWad);
      yieldValue = (Number(market.leverageMultiplier) / WAD) * (Number(spreadWad) / Number(collateralRateWad));
      aprValue = (yieldValue * SECONDS_IN_YEAR) / Number(market.swapTerm);
    }
  }

  const readsLoading =
    baseRateLoading ||
    twinBaseRateLoading ||
    referenceRateLoading ||
    utilFeeLoading ||
    riskPremiumLoading ||
    protocolFeeLoading;
  const yieldLoading = yieldValue === null && readsLoading;
  // The utilisation fee's read waits on the liquidity read (its size is 1% of liquidity), so a pending
  // liquidity read is "loading" too, not "unavailable". PredictionCard's spinner keeps its own rule above.
  const unavailable = !readsLoading && !liquidityLoading && (yieldValue === null || breakEvenWad === null);

  const side = market.rateType === 0 || market.rateType === 1 ? market.rateType : undefined;
  const previewNotional = tradeSize !== undefined && tradeSize > 0n ? tradeSize : undefined;
  const previewTwinReady = !twinMarketId || twinBaseRateWad !== undefined;
  const previewInput = useMemo(
    (): PreviewInput | null =>
      side !== undefined &&
      previewNotional !== undefined &&
      baseRateWad !== undefined &&
      previewTwinReady &&
      utilizationFee !== undefined &&
      riskPremiumReady &&
      protocolFeeWad !== undefined
        ? {
            side,
            notional: previewNotional,
            termSec: market.swapTerm,
            ownBaseWad: baseRateWad,
            twinBaseWad: twinBaseRateWad ?? null,
            utilFeeWad: utilizationFee,
            riskPremiumWad,
            protocolFeeRateWad: protocolFeeWad,
            leverageWad: market.leverageMultiplier,
            liqIncentiveWad: market.liquidationIncentive,
            rateFloorWad,
          }
        : null,
    [
      side,
      previewNotional,
      baseRateWad,
      previewTwinReady,
      twinBaseRateWad,
      utilizationFee,
      riskPremiumReady,
      riskPremiumWad,
      protocolFeeWad,
      market.swapTerm,
      market.leverageMultiplier,
      market.liquidationIncentive,
      rateFloorWad,
    ],
  );

  return {
    yieldValue,
    aprValue,
    yieldLoading,
    breakEvenWad,
    oracleInvalid: riskPremiumOracleInvalid,
    unavailable,
    previewInput,
  };
};
