/**
 * Invariant catalog (§3C).
 *
 * Each invariant is a natural-language INTENT plus a testable PREDICATE the
 * sandbox can assert. These are transcribed from the KairosSwap Foundry suite
 * (`test-foundry/invariants/`) and `contracts/CLAUDE.md`. The predicates are
 * written against handles named `core` (ISwapCore) and `token` (the market's
 * ERC20), the same names the PoC template binds.
 *
 * This is versioned, hand-curated methodology — the durable asset (§2.4). It
 * improves independently of the model.
 */

import type { InvariantSpec } from "../types";

export const INVARIANT_CATALOG: InvariantSpec[] = [
  {
    id: "INV-POOL-LOCKED-LE-TOTAL",
    title: "Locked collateral never exceeds total collateral",
    intent:
      "A pool can never lock more collateral to back swaps than it actually holds; otherwise LP withdrawals or settlements would underflow.",
    predicate: "pool.lockedCollateral <= pool.totalCollateral // for every market",
    severityIfBroken: "critical",
    classes: ["rounding", "cross-market", "liquidation-gaming"],
    contracts: ["SwapCore", "lib/Utils", "lib/SwapFormulas"],
  },
  {
    id: "INV-SETTLE-SOLVENCY",
    title: "Token-balance solvency",
    intent:
      "SwapCore's ERC20 balance is always >= the sum of every market pool's totalCollateral. The protocol can always honor LP principal.",
    predicate: "token.balanceOf(address(core)) >= sum(markets[i].pool.totalCollateral)",
    severityIfBroken: "critical",
    classes: ["oracle-manipulation", "flash-loan", "share-price-inflation", "cross-market"],
    contracts: ["SwapCore", "lib/Utils"],
  },
  {
    id: "INV-SHARE-PRICE-FLOOR",
    title: "Share price never falls below MIN_SHARE_PRICE",
    intent:
      "Pool share price is floored at MIN_SHARE_PRICE (1e12). This blocks first-depositor / donation share-price inflation that would let an attacker steal a later depositor's principal via rounding.",
    predicate: "core.getPoolSharePrice(marketId) >= 1e12",
    severityIfBroken: "high",
    classes: ["first-depositor", "donation", "share-price-inflation", "rounding"],
    contracts: ["SwapCore", "lib/Utils", "lib/VirtualShareLib"],
  },
  {
    id: "INV-AVAILABLE-COLLATERAL-NONNEG",
    title: "Available LP collateral never underflows",
    intent:
      "totalLPAvailableCollateral is computed without underflow under all buy/settle/liquidate orderings; a wrap-around would mint phantom capacity.",
    predicate: "core.totalLPAvailableCollateral(marketId) >= 0 && no revert",
    severityIfBroken: "high",
    classes: ["rounding", "cross-tenor", "liquidation-gaming"],
    contracts: ["SwapCore", "lib/Utils"],
  },
  {
    id: "INV-SETTLED-IMMUTABLE",
    title: "Settled swaps are immutable",
    intent:
      "Once a swap is settled it can never be settled again or mutated; double-settlement would double-pay from the pool.",
    predicate: "settled swaps reject makePayment/exit/liquidate (E501) and their fields never change",
    severityIfBroken: "critical",
    classes: ["reentrancy", "settlement-griefing", "liquidation-gaming"],
    contracts: ["SwapCore", "lib/Utils"],
  },
  {
    id: "INV-LOCKED-EQ-ACTIVE-BACKING",
    title: "Locked collateral matches active-swap backing",
    intent:
      "pool.lockedCollateral equals the sum of pool backing across all active (unsettled) swaps in the market at all times.",
    predicate: "pool.lockedCollateral == sum(activeSwaps.poolBacking)",
    severityIfBroken: "critical",
    classes: ["cross-market", "cross-tenor", "rounding", "liquidation-gaming"],
    contracts: ["SwapCore", "lib/Utils"],
  },
  {
    id: "INV-SETTLE-ORDER-INDEPENDENT",
    title: "Settlement is order-independent within a batch",
    intent:
      "Settling a batch of swaps in any order yields identical pool state — bucket weighted sums must subtract exactly on removal.",
    predicate: "makePayment(perm(ids)) leaves identical pool/bucket state for any permutation",
    severityIfBroken: "high",
    classes: ["cross-tenor", "rounding", "settlement-griefing"],
    contracts: ["lib/Utils", "SwapCore"],
  },
  {
    id: "INV-UTILFEE-PATH-INDEPENDENT",
    title: "Utilization fee is path-independent",
    intent:
      "Splitting a trade over [uPre, uPost] yields the same total utilization fee as one trade — the fee is an integral over the curve, so trade-splitting cannot reduce fees.",
    predicate: "sum(fee(split_i)) == fee(one_trade) over the same utilization interval",
    severityIfBroken: "medium",
    classes: ["rounding", "cross-market"],
    contracts: ["lib/SwapFormulas"],
  },
  {
    id: "INV-INDEX-MONOTONE-FLOOR",
    title: "Cumulative index is monotone and floored",
    intent:
      "Under the Cumulative convention a decreasing oracle read is clamped up (IndexClamped) and the stored index is floored at MIN_INDEX (1e6); a rollback must never rewind settlement math.",
    predicate: "storedIndex_t >= max(MIN_INDEX, storedIndex_{t-1}) for Cumulative oracles",
    severityIfBroken: "high",
    classes: ["oracle-manipulation", "twar-manipulation"],
    contracts: ["lib/RateIndexLib", "oracles"],
  },
  {
    id: "INV-LIQ-THRESHOLD",
    title: "Liquidation triggers exactly at prefunded-collateral insolvency",
    intent:
      "A swap is liquidatable iff either side's PREFUNDED collateral cannot cover mark-to-market at the current index; the bounty is always prefunded and excluded from bucket aggregates.",
    predicate: "isSwapLiquidatable(id) <=> min(buyerPrefunded, lpBacking) < mtm(id, currentIndex)",
    severityIfBroken: "high",
    classes: ["liquidation-gaming", "oracle-manipulation", "cross-tenor"],
    contracts: ["lib/Utils", "SwapCore"],
  },
  {
    id: "INV-VEST-CAP",
    title: "LP profit-vest cap blocks NAV sandwiches",
    intent:
      "During a vest window a withdrawal burns shares at min(currentSharePrice, entryPrice); the anchor never ratchets up mid-window and blends DOWN on a below-anchor top-up (Octane M-07). A deposit → oracle-update → withdraw sandwich cannot extract vested LP profit.",
    predicate: "withdraw burn price <= min(currentSharePrice, position.entryPrice) while vesting",
    severityIfBroken: "high",
    classes: ["vest-cap-bypass", "oracle-manipulation", "share-price-inflation"],
    contracts: ["SwapCore", "lib/Utils", "lib/Views"],
  },
  {
    id: "INV-RATE-SIGNEDNESS",
    title: "Signed rates are preserved end-to-end",
    intent:
      "baseRate/swapRate/weightedLpRate are int256; negative rates are valid and 0 is never a missing-data sentinel. BUY_FLOATING.swapRate == 0 is a semantic convention, not a value.",
    predicate: "rate fields keep sign through buy → bucket → settle; no coercion of negatives to 0",
    severityIfBroken: "medium",
    classes: ["oracle-manipulation", "cross-tenor", "rounding"],
    contracts: ["SwapCore", "lib/SwapFormulas", "lib/Utils"],
  },
  {
    id: "INV-ADAPTER-NAV-HOLD-TO-MATURITY",
    title: "Adapter NAV is a running MTM, not a redemption quote",
    intent:
      "KairosBuyerAdapter.realAssets() is a running mark, and non-early-exit positions are hold-to-maturity; a depositor must not redeem a stale-high mark for more than the position can realize (Octane H-01).",
    predicate: "adapter redemption value <= realizable settlement value at current index",
    severityIfBroken: "high",
    classes: ["cross-market", "oracle-manipulation", "share-price-inflation"],
    contracts: ["adapters/KairosBuyerAdapter", "adapters/KairosMarketAdapter"],
  },
];

export function invariantById(id: string): InvariantSpec | undefined {
  return INVARIANT_CATALOG.find(i => i.id === id);
}
