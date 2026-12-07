// Every order book source in ponder.config.ts, with its chain. Read by the Krystals handlers (src/rateOrderBook.ts)
// and the stress monitor, so a new book source is listed once.
export const ORDER_BOOK_SOURCES: ReadonlyArray<{ contract: string; chain: string }> = [
  { contract: "RateOrderBookBase", chain: "base" },
  { contract: "FundingRateOrderBookBase", chain: "base" },
  { contract: "RateOrderBookSepolia", chain: "sepolia" },
];
