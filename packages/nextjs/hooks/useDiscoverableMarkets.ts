import { useMemo } from "react";
import { useMarketWhitelist } from "~~/utils/marketWhitelist";
import { MarketData, useAllMarketsView } from "~~/utils/swapMarkets";

/**
 * The markets a discovery surface may list: active markets on the target network, restricted to
 * the allowlist when it is enforced (prod builds / dev "Prod Only" toggle — see utils/marketWhitelist)
 * and with terminated markets dropped, since buying into one reverts.
 *
 * `markets[i]` and `marketIds[i]` stay aligned. `hiddenByAllowlist` is true when the chain has
 * markets but the allowlist removed all of them, so an empty state can say so instead of
 * "nothing deployed".
 */
export const useDiscoverableMarkets = () => {
  const { marketsData: rawMarkets, marketIds: rawMarketIds, isLoading, error } = useAllMarketsView(0, 100, true);
  const { isWhitelisted, enforced: whitelistActive } = useMarketWhitelist();

  const { markets, marketIds } = useMemo(() => {
    const markets: MarketData[] = [];
    const marketIds: string[] = [];
    // Iterate IDs as the source of truth so a partial markets array (e.g. during initial
    // hydration) does not mask allowlisted entries.
    rawMarketIds.forEach((id, i) => {
      const market = rawMarkets[i];
      if (!id || !market) return;
      if (whitelistActive && !isWhitelisted(id)) return;
      if (market.terminated) return;
      marketIds.push(id);
      markets.push(market);
    });
    return { markets, marketIds };
  }, [rawMarkets, rawMarketIds, isWhitelisted, whitelistActive]);

  return {
    markets,
    marketIds,
    isLoading,
    error,
    hiddenByAllowlist: whitelistActive && rawMarketIds.length > 0 && marketIds.length === 0,
  };
};
