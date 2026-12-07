import { useMemo } from "react";
import { useScaffoldReadContract } from "~~/hooks/scaffold-eth";
import { useLpDashboard } from "~~/utils/swapMarkets";

/** Raw market struct as decoded from `viewLPDashboard` (named fields). */
export interface LpMarket {
  rateType: number;
  swapToken: string;
  /** Swap term in seconds — the market's duration. */
  swapTerm: number;
  pool?: { totalShares: bigint };
}

export interface LpPosition {
  marketId: string;
  shares: bigint;
  /** Burn-priced, cap-aware value of every share (Views burnValue = getLpValue); a sole LP of a pool with open swaps withdraws one share less. */
  value: bigint;
  /** Uncapped fair share price (WAD midpoint) — informational, matches the historical field. */
  sharePrice: bigint;
  market: LpMarket | undefined;
  /** Swap token address — used to resolve the token's decimals for display. */
  swapToken: string | undefined;
  description: string;
  /**
   * Profit-vest anchor (WAD). The sharePrice at the deposit that began the current
   * vest window; while the window is active, withdrawals burn at min(sharePrice, entryPrice).
   * `0n` when the position carries no vest (e.g. fully-exited).
   */
  entryPrice: bigint;
  /** Unix seconds after which the profit-vest cap no longer applies. `0n` when none. */
  vestEndTimestamp: bigint;
  /**
   * True when withdrawing right now would be silently capped at `entryPrice`. Read
   * on-chain (Views.getLpVestState semantics via viewLPDashboard) — no client re-derivation.
   */
  capActive: boolean;
  /** Informational mark-to-market at the fair midpoint (shares × fairPrice). */
  fairValue: bigint;
  /** Price a deposit would mint at right now (WAD). */
  mintPrice: bigint;
  /** Price a withdrawal would burn at right now (WAD, before the vest cap). */
  burnPrice: bigint;
  /** This LP's pro-rata claim on the market's still-vesting settlement reserve (token decimals). */
  vestingClaim: bigint;
}

/**
 * Reads an account's LP positions via `Views.viewLPDashboard`, which returns
 * only the markets where the account actually holds shares — with burn-priced
 * withdrawable value, all three share prices, the on-chain profit-vest cap
 * state, and the settlement-vesting claim in one call.
 *
 * Pass `marketIds` to scope the query to a known set (e.g. a single market
 * page); omit it to query across every market on the contract.
 *
 * The `market` struct is used as decoded (named fields) — do NOT reconstruct it
 * into a positional tuple / run `processMarketData` on it: the on-chain Market
 * struct has drifted from the field order older helpers assume, which silently
 * mangled the result.
 */
export function useLpPositions(
  account?: string,
  marketIds?: string[],
): { positions: LpPosition[]; isLoading: boolean; error: Error | null } {
  const scopeToAll = !marketIds;

  const {
    data: allMarketIds,
    isLoading: allMarketIdsLoading,
    error: allMarketIdsError,
  } = useScaffoldReadContract({
    contractName: "SwapCore",
    functionName: "getAllMarketIds",
    query: { enabled: !!account && scopeToAll, staleTime: 30_000 },
  });

  const effectiveMarketIds = scopeToAll ? (allMarketIds as readonly string[] | undefined) : marketIds;

  const {
    entries,
    isLoading: positionsLoading,
    error: dashboardError,
  } = useLpDashboard(account, effectiveMarketIds ? [...effectiveMarketIds] : undefined);

  const positions = useMemo<LpPosition[]>(() => {
    if (!entries) return [];
    return entries.map(entry => ({
      marketId: entry.marketId,
      shares: entry.position.shares,
      value: entry.burnValue,
      sharePrice: entry.fairPrice,
      market: entry.market as LpMarket | undefined,
      swapToken: entry.market?.swapToken,
      description: entry.description,
      entryPrice: entry.position.entryPrice,
      vestEndTimestamp: entry.position.vestEndTimestamp,
      capActive: entry.capActive,
      fairValue: entry.fairValue,
      mintPrice: entry.mintPrice,
      burnPrice: entry.burnPrice,
      vestingClaim: entry.vestingClaim,
    }));
  }, [entries]);

  // When scoped to all markets, `viewLPDashboard` stays disabled (and thus
  // reports `isLoading: false`) until `getAllMarketIds` resolves — fold that
  // first hop in so callers don't briefly see an empty, non-loading result.
  const isLoading = scopeToAll ? allMarketIdsLoading || positionsLoading : positionsLoading;

  // Surface read failures instead of collapsing them into `positions: []` — a
  // Views deployment that predates the viewLPDashboard lens reverts this read,
  // which is indistinguishable from a genuinely empty wallet without the error.
  const error = (dashboardError as Error | null) ?? (scopeToAll ? ((allMarketIdsError as Error | null) ?? null) : null);

  return { positions, isLoading, error };
}
