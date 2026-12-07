"use client";

import { useMemo } from "react";
import { type MarketProtocol, protocolFromDescription } from "~~/utils/marketProtocol";
import { type MarketData, useOracleDescriptions } from "~~/utils/swapMarkets";

/**
 * Protocol of each market, keyed by lowercased reference-rate oracle address, plus the distinct
 * protocols present (sorted by label). `isLoading` holds until every description read settles.
 */
export const useMarketProtocols = (markets: readonly MarketData[] | undefined, chainId: number) => {
  const oracles = useMemo(() => (markets ?? []).map(m => m.referenceRateOracle), [markets]);
  const { descriptions, isLoading } = useOracleDescriptions(oracles, chainId);
  return useMemo(() => {
    const byOracle: Record<string, MarketProtocol> = {};
    const distinct = new Map<string, MarketProtocol>();
    for (const [oracle, description] of Object.entries(descriptions)) {
      const p = protocolFromDescription(description);
      if (!p) continue;
      byOracle[oracle] = p;
      distinct.set(p.key, p);
    }
    const protocolOf = (market: MarketData): MarketProtocol | undefined =>
      byOracle[market.referenceRateOracle?.toLowerCase()];
    const protocols = Array.from(distinct.values()).sort((a, b) => a.label.localeCompare(b.label));
    return { protocolOf, protocols, isLoading };
  }, [descriptions, isLoading]);
};
