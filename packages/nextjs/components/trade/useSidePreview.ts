import { useMemo } from "react";
import { type SideQuote, useSideQuote } from "~~/hooks/useSideQuote";
import type { MarketData } from "~~/utils/swapMarkets";
import { type PayoffQuote, type PayoffSummary, previewQuote, summarize } from "~~/utils/trade/payoff";

/** A side's preview: useSideQuote's reads and the 1%-of-liquidity position they price, in the ticket's maths. */
export type SidePreview = SideQuote & { quote: PayoffQuote | null; summary: PayoffSummary | null };

/**
 * useSideQuote plus its preview position (`previewQuote`, `summarize`), memoised on the hook's `previewInput`. The
 * maths runs here, not in the hook, so /predict (which shares useSideQuote) does not ship or run it. Steps 2-4 state
 * their break-evens and fixed rates from it ("about", until an amount exists).
 */
export const useSidePreview = (
  market: MarketData,
  marketId: string,
  chainId: number,
  rateFloorWad: bigint | null,
): SidePreview => {
  const sideQuote = useSideQuote(market, marketId, chainId, rateFloorWad);
  const { previewInput } = sideQuote;
  const quote = useMemo(() => (previewInput ? previewQuote(previewInput) : null), [previewInput]);
  const summary = useMemo(() => (quote ? summarize(quote) : null), [quote]);
  return { ...sideQuote, quote, summary };
};
