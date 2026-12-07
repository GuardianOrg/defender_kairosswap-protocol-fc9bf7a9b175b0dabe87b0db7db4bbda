/**
 * Quote for a fixed-rate loan: the swap notional is solved so the WHOLE new Aave debt is hedged while the user
 * still receives the amount they asked for (the swap's upfront cost is borrowed too — see `hedgedNotional`).
 *
 * The same solve serves "hedge my existing loan": pass the uncovered debt as `targetWhole`; the swap notional then
 * covers that debt plus the small extra borrow that pays for the swap.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { BandInputs, hedgedNotional, notionalConverged, protectionBand } from "../aave/math";
import { formatUnits, parseUnits } from "viem";
import {
  DEFAULT_RATE_SLIPPAGE_BPS,
  DEFAULT_TOTAL_IN_SLIPPAGE_BPS,
  FixRateQuote,
  useFixRateQuote,
} from "~~/utils/fixRate";
import { calculateLpCollateral } from "~~/utils/orderCalculations";
import type { MarketData } from "~~/utils/swapMarkets";

const WAD = 10n ** 18n;
const MAX_SOLVES = 4;
const bpsToWad = (bps: number): bigint => BigInt(Math.round(bps * 1e14));

export interface FixedRateLoanQuote {
  quote: FixRateQuote;
  /** Swap notional (token base units) — equals the new Aave debt for a new loan. */
  notional: bigint | undefined;
  /** Upper bound on the tokens the swap pulls (buySwap maxTotalIn). */
  maxTotalIn: bigint | undefined;
  /** buySwap ceiling on the all-in fixed rate. */
  rateBound: bigint | undefined;
  /** Swap upfront cost at the quote (collateral + bounty + protocol fee). */
  upfrontCost: bigint | undefined;
  /** Protection band at maturity (WAD). */
  band: { capWad: bigint; floorWad: bigint } | undefined;
  /** The quote has finished: either priced, or known to be invalid (exceeds liquidity / below minimum). */
  isComputed: boolean;
  /** Priced on one settled notional and valid — safe to submit. */
  isReady: boolean;
}

export const useFixedRateLoanQuote = (params: {
  market: MarketData | undefined;
  marketId: string | undefined;
  correspondingMarketId: string | undefined;
  /** Debt to hedge before the swap's own cost, whole units (debounced by the caller). */
  targetWhole: string;
  decimals: number | undefined;
  rateSlippageBps?: number;
  totalInSlippageBps?: number;
}): FixedRateLoanQuote => {
  const {
    market,
    marketId,
    correspondingMarketId,
    targetWhole,
    decimals,
    rateSlippageBps = DEFAULT_RATE_SLIPPAGE_BPS,
    totalInSlippageBps = DEFAULT_TOTAL_IN_SLIPPAGE_BPS,
  } = params;

  const decimalsReady = Number.isFinite(decimals) && (decimals as number) >= 0;
  const target = useMemo(() => {
    if (!decimalsReady || !targetWhole || Number(targetWhole) <= 0) return 0n;
    try {
      return parseUnits(targetWhole, decimals as number);
    } catch {
      return 0n;
    }
  }, [targetWhole, decimals, decimalsReady]);

  // Solved notional. Starts at the target (first quote measures the cost ratio), then one re-solve lands on it.
  const [notional, setNotional] = useState<bigint>(0n);
  // Re-solves per target — it lands in one or two; the cap stops a non-linear fee curve from re-quoting forever.
  const solves = useRef(0);
  useEffect(() => {
    solves.current = 0;
    setNotional(target);
  }, [target, marketId]);

  const notionalWhole = decimalsReady && notional > 0n ? formatUnits(notional, decimals as number) : "";
  const quote = useFixRateQuote(market, marketId, correspondingMarketId, notionalWhole, decimals);

  // Only trust a quote computed for the notional being solved (the collateral read lags a notional change by a render).
  const fresh = notionalWhole !== "" && quote.quotedNotionalWhole === notionalWhole;
  const maxTotalIn =
    fresh && quote.totalBuyerRequired !== null
      ? (quote.totalBuyerRequired * (WAD + bpsToWad(totalInSlippageBps))) / WAD
      : undefined;

  const next = maxTotalIn !== undefined && notional > 0n ? hedgedNotional(target, notional, maxTotalIn) : undefined;
  const converged = next !== undefined && (notionalConverged(notional, next) || solves.current >= MAX_SOLVES);

  useEffect(() => {
    if (next === undefined || converged || quote.isLoading) return;
    solves.current += 1;
    setNotional(next);
  }, [next, converged, quote.isLoading]);

  const rateBound = quote.liveSwapRateWad !== undefined ? quote.liveSwapRateWad + bpsToWad(rateSlippageBps) : undefined;

  const band = useMemo(() => {
    if (
      !market ||
      quote.allInRateWad === undefined ||
      quote.baseRateWad === undefined ||
      quote.requiredCollateral === null ||
      notional <= 0n
    ) {
      return undefined;
    }
    const inputs: BandInputs = {
      swapRateWad: quote.allInRateWad,
      buyerCollateral: quote.requiredCollateral,
      poolBacking: calculateLpCollateral(notional, quote.baseRateWad, market.swapTerm, market.leverageMultiplier),
      notional,
      termSeconds: Number(market.swapTerm),
      liquidationIncentiveWad: market.liquidationIncentive,
    };
    return protectionBand(inputs);
  }, [market, quote.allInRateWad, quote.baseRateWad, quote.requiredCollateral, notional]);

  // "Computed" and "valid" are separate: an amount over the available liquidity or under the market minimum is a
  // finished quote with an error to show (the fee read may never resolve for it), not one still loading.
  const isInvalid = target > 0n && (quote.exceedsLiquidity || quote.belowMinimum);
  const isPriced = target > 0n && converged && !quote.isLoading && rateBound !== undefined && maxTotalIn !== undefined;
  const isComputed = isInvalid || isPriced;
  const isReady = isPriced && !isInvalid;

  return {
    quote,
    notional: notional > 0n ? notional : undefined,
    maxTotalIn,
    rateBound,
    upfrontCost: quote.totalBuyerRequired ?? undefined,
    band,
    isComputed,
    isReady,
  };
};
