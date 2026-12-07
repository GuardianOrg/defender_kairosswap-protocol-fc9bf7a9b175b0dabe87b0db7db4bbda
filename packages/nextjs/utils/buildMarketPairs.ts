import { MarketData } from "~~/utils/swapMarkets";

export interface MarketPair {
  longRateMarket: MarketData;
  longRateMarketId: string;
  shortRateMarket: MarketData;
  shortRateMarketId: string;
}

/**
 * Build paired markets: match fixed rate markets (rateType === 0) with their
 * corresponding variable rate markets (rateType === 1).
 */
export function buildMarketPairs(markets: MarketData[], marketIds: string[]): MarketPair[] {
  const pairs: MarketPair[] = [];
  const marketMap = new Map<string, { market: MarketData; marketId: string }>();
  const processedMarkets = new Set<string>();

  // Create a map of all markets for easy lookup
  markets.forEach((market, index) => {
    const marketId = marketIds[index];
    marketMap.set(marketId, { market, marketId });
  });

  // Find pairs by looking for fixed rate markets and their corresponding variable rate markets
  markets.forEach((market, index) => {
    const marketId = marketIds[index];
    const correspondingId = market.correspondingMarketId;

    if (processedMarkets.has(marketId)) return;

    // Only process fixed rate markets (rateType === 0) as long rate markets
    if (market.rateType === 0) {
      if (correspondingId && correspondingId !== "0x0000000000000000000000000000000000000000000000000000000000000000") {
        const correspondingMarketData = marketMap.get(correspondingId);

        if (correspondingMarketData && correspondingMarketData.market.rateType === 1) {
          pairs.push({
            longRateMarket: market,
            longRateMarketId: marketId,
            shortRateMarket: correspondingMarketData.market,
            shortRateMarketId: correspondingId,
          });

          processedMarkets.add(marketId);
          processedMarkets.add(correspondingId);
        }
      }
    }
  });

  return pairs;
}

/**
 * Order pairs by swap term, shortest first — the order the markets tables list rows in.
 *
 * Both sides of a pair are minted in one createMarket call and share a term, so the fixed side's
 * is the pair's; it is also the one the Term cell renders. Returns a new array (callers slice it
 * for pagination), and the sort is stable, so equal terms keep their on-chain creation order.
 */
export function sortMarketPairsByTerm(pairs: MarketPair[]): MarketPair[] {
  // Terms are bigints: subtracting would yield a bigint, which Array.sort rejects.
  return [...pairs].sort((a, b) =>
    a.longRateMarket.swapTerm < b.longRateMarket.swapTerm
      ? -1
      : a.longRateMarket.swapTerm > b.longRateMarket.swapTerm
        ? 1
        : 0,
  );
}
