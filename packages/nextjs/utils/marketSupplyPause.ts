import { useMemo } from "react";
import { useTargetNetwork } from "~~/hooks/scaffold-eth/useTargetNetwork";

/**
 * Markets whose LP supply path is paused in the app, keyed by chain id.
 *
 * A paused market's SupplyLiquidityWidget collapses to a notice — no deposit or withdraw
 * form, and the Withdraw tab is disabled — and the market is dropped from the Earn discovery
 * surfaces on the markets home (list, hero rails, term filter). Buying swaps is unaffected,
 * and the market page still renders by direct link. This is an app-level pause only — the
 * contract keeps accepting supplyCollateral and withdrawCollateral.
 */
const SUPPLY_PAUSED_MARKETS: Record<string, readonly string[]> = {
  // Ethereum mainnet — Aave V3 USDC 1d pair (BUY_FIXED, BUY_FLOATING), the 2026-09-27 early-exit-OFF
  // pair. Carries over the pause every earlier USDC 1d pair ran with; those are delisted
  // (market_whitelist.ts RETIRED_MARKETS), so they no longer need an entry.
  "1": [
    "0xa2642747404294d3a1fbde13d151c2462ee9a8adbc6dfa0b5e45c438af088743",
    "0xf294505ae8b1a5c1da4a957e544c50a043d6d886d099e1368f3b075f916203f4",
    // Aave V3 USDT 1d pair (2026-09-23), paused like the USDC 1d pair.
    "0x39731cdcee9683458e3379aafe1fbc7bba9e2fcadca796542d19d9c5bf46da33",
    "0x7c5623cdbe5bdca847908018c03def30b1f0f61a85750672ca5382e50d7f7a8b",
  ],
};

const setsByChain = new Map<number, Set<string>>();

/** Lowercased supply-paused ids for a chain. Empty set when the chain has no entries. */
export function getSupplyPausedMarketIds(chainId: number): Set<string> {
  let set = setsByChain.get(chainId);
  if (!set) {
    set = new Set((SUPPLY_PAUSED_MARKETS[String(chainId)] ?? []).map(id => id.toLowerCase()));
    setsByChain.set(chainId, set);
  }
  return set;
}

/** Pure check for non-hook call sites. */
export function isMarketSupplyPaused(chainId: number, marketId: string | undefined | null): boolean {
  if (!marketId) return false;
  return getSupplyPausedMarketIds(chainId).has(marketId.toLowerCase());
}

/** Whether `marketId` is supply-paused on the active browse/wallet network. */
export function useMarketSupplyPaused(marketId: string | undefined | null): boolean {
  const { targetNetwork } = useTargetNetwork();
  const chainId = targetNetwork.id;
  return useMemo(() => isMarketSupplyPaused(chainId, marketId), [chainId, marketId]);
}
