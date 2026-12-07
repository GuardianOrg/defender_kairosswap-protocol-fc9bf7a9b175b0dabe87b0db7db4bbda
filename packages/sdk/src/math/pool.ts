import { MIN_SHARE_PRICE, WAD } from "../constants";

/** Pool utilization as a WAD fraction: locked / total (0 for an empty pool). */
export const utilizationWad = (lockedCollateral: bigint, totalCollateral: bigint): bigint =>
  totalCollateral === 0n ? 0n : (lockedCollateral * WAD) / totalCollateral;

/** LP share value in collateral token units: shares × price / 1e18. */
export const sharesToAssets = (shares: bigint, sharePrice: bigint): bigint => (shares * sharePrice) / WAD;

/**
 * True when a pool has been wiped to (near) zero collateral while LP shares remain outstanding.
 * SwapCore then prices a fresh deposit at the MIN_SHARE_PRICE floor, diluting the depositor
 * into the dead shares immediately. Mirrors KairosMarketAdapter.allocate()'s guard:
 * shares > 0 && collateral * WAD < shares * (MIN_SHARE_PRICE + 1).
 */
export const isPoolWiped = (totalShares: bigint, totalCollateral: bigint): boolean =>
  totalShares > 0n && totalCollateral * WAD < totalShares * (MIN_SHARE_PRICE + 1n);
