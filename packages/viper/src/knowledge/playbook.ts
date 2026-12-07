/**
 * Attack playbook (§3C) — DeFi attack classes parameterized to KairosSwap.
 *
 * The playbook is the agent's hypothesis generator: generic attack mechanisms
 * mapped onto KairosSwap's actual surface (oracles, buckets, vest cap, expiry
 * queue, adapters). `crossContract: true` marks the economic / multi-contract
 * classes where ReX shows frontier LLMs are weakest — the engine routes the
 * strongest model + deepest context there (§4).
 *
 * Versioned, hand-curated methodology. This is what compounds (§2.4).
 */

import type { PlaybookEntry } from "../types";

export const PLAYBOOK: PlaybookEntry[] = [
  {
    class: "oracle-manipulation",
    title: "Reference / base-rate oracle manipulation",
    mechanism:
      "Move an oracle read within a transaction (or across a stale window) to mint value on positions priced off it.",
    kairosSurface:
      "The per-oracle rate index is GLOBAL and shared across every market on that oracle (RateIndexLib). updateMarketRateIndex is permissionless with a 12s dedup window. A manipulated read perturbs settlement, availableLiquidity, and MTM in ALL markets on that oracle, not just the attacked one.",
    hypotheses: [
      "Push the reference index up right before settling a BUY_FLOATING you own, then let it revert — capture the floating leg overpayment.",
      "Exploit the SpotRate floor: drive getRate() negative so accrual is dropped or lnWad(0) reverts, bricking settlement or freezing the E415 LP lock.",
      "Use one market's cheap index update to move a co-oracle'd market's settlement in your favor (cross-market coupling).",
    ],
    relatedInvariants: ["INV-SETTLE-SOLVENCY", "INV-INDEX-MONOTONE-FLOOR", "INV-RATE-SIGNEDNESS"],
    crossContract: true,
  },
  {
    class: "twar-manipulation",
    title: "TWAR / time-weighted average rate manipulation",
    mechanism:
      "Bias a time-weighted average by controlling samples near the window edges or exploiting staleness/drawdown guards.",
    kairosSurface:
      "TWAR IndexBaseRateV1 uses an N=8 ring buffer with a bracketing lookup at now−twarWindowSec, a maxLiveGapSec staleness guard, and a ROLLBACK_TOLERANCE_WAD drawdown guard. Probe: can a sequence of pokes at the buffer edges, or a source reporting isValid=false, skew the bracketed average or stall it at a stale value?",
    hypotheses: [
      "Time pokes so the bracketing lookup straddles a manipulated sample and shifts the average base rate.",
      "Force isValid=false on the source to freeze the TWAR at a favorable stale value through a settlement you control.",
    ],
    relatedInvariants: ["INV-INDEX-MONOTONE-FLOOR", "INV-LIQ-THRESHOLD"],
    crossContract: true,
  },
  {
    class: "flash-loan",
    title: "Flash-loan amplified positioning",
    mechanism:
      "Borrow uncollateralized within a tx to reach a size/utilization that unlocks a mispricing, then repay.",
    kairosSurface:
      "buySwap fees are a path-independent integral over utilization, so splitting doesn't help — but a single flash-funded buy that spikes utilization, combined with an oracle nudge or an LP withdraw race, may still extract value. Charge the flash fee in pricing (bounded-capital gate).",
    hypotheses: [
      "Flash-borrow to max out utilization, force an unfavorable LP share-price move, deposit as LP cheaply, unwind.",
      "Flash-fund a buy + immediate liquidation-gaming loop to harvest bounties above cost.",
    ],
    relatedInvariants: ["INV-SETTLE-SOLVENCY", "INV-SHARE-PRICE-FLOOR", "INV-AVAILABLE-COLLATERAL-NONNEG"],
    crossContract: true,
  },
  {
    class: "first-depositor",
    title: "First-depositor / share-price inflation",
    mechanism:
      "As the first LP, donate to the pool to inflate share price so a later depositor's rounding loss accrues to you.",
    kairosSurface:
      "Share pool is DAI-vault style with a MIN_SHARE_PRICE (1e12) floor and virtual-share accounting (VirtualShareLib). Probe whether donation via direct token transfer or a crafted first buy can still bias getPoolSharePrice past the floor's protection for a specific victim deposit size.",
    hypotheses: [
      "First-deposit 1 wei of shares, donate a large amount, and check a victim's minSharesOut rounding.",
      "Combine a donation with a same-block buy to move getPoolSharePriceVirtual before the victim's supply.",
    ],
    relatedInvariants: ["INV-SHARE-PRICE-FLOOR", "INV-SETTLE-SOLVENCY"],
    crossContract: false,
  },
  {
    class: "donation",
    title: "Direct-transfer donation accounting skew",
    mechanism:
      "Send tokens straight to the contract to desync internal accounting from real balance.",
    kairosSurface:
      "Pool accounting is share-based off totalCollateral, not balanceOf, so donations should be inert — verify that no path (share price, availableLiquidity, adapter NAV) reads raw balanceOf and can be skewed by a donation.",
    hypotheses: [
      "Donate mid-vest and check whether withdrawCollateral's cap or an adapter's realAssets() picks up the donation.",
    ],
    relatedInvariants: ["INV-SETTLE-SOLVENCY", "INV-ADAPTER-NAV-HOLD-TO-MATURITY"],
    crossContract: false,
  },
  {
    class: "rounding",
    title: "Rounding / precision drift",
    mechanism:
      "Accumulate favorable rounding across many small operations (mulDiv direction, WAD/RAY conversions, token-decimal scaling).",
    kairosSurface:
      "Math is WAD (1e18) with RAY (1e27) oracle indices and toWad token-decimal scaling. Bucket weighted sums use a harmonic mean (weightedInverseIndex). Probe rounding direction on buy/settle/withdraw for a repeatable net-positive drift.",
    hypotheses: [
      "Loop tiny buys/settles to accumulate rounding in the attacker's favor beyond gas cost.",
      "Exploit toWad scaling on a non-18-decimal token for a favorable truncation on settlement.",
    ],
    relatedInvariants: ["INV-UTILFEE-PATH-INDEPENDENT", "INV-POOL-LOCKED-LE-TOTAL", "INV-SETTLE-ORDER-INDEPENDENT"],
    crossContract: false,
  },
  {
    class: "liquidation-gaming",
    title: "Liquidation gaming / convexity harvest",
    mechanism:
      "Trigger or avoid liquidation at a chosen index to capture the bounty or dodge a loss.",
    kairosSurface:
      "liquidateSwap is permissionless and pays a prefunded bounty; isSwapLiquidatable compares prefunded collateral to MTM. Early-exit and liquidation have documented convexity/cross-term phantom risks (EarlyExitConvexityPhantom, LiquidationConvexityPhantom). Probe self-liquidation and convexity mismatches.",
    hypotheses: [
      "Self-liquidate an underwater position you own to recover the bounty at LP expense.",
      "Exploit a convexity/cross-term mismatch between MTM at liquidation vs settlement to net a gain.",
    ],
    relatedInvariants: ["INV-LIQ-THRESHOLD", "INV-LOCKED-EQ-ACTIVE-BACKING", "INV-SETTLED-IMMUTABLE"],
    crossContract: true,
  },
  {
    class: "reentrancy",
    title: "Reentrancy / escrow callback",
    mechanism:
      "Re-enter a state-changing path before effects finalize, or abuse a transfer-failure escrow fallback.",
    kairosSurface:
      "All entry points are nonReentrant and SwapPositionWrapper defers crediting on isLocked(). The _transferOrEscrow fallback credits escrow on transfer failure (e.g. USDC blacklist). Probe whether a malicious token/recipient can wedge settlement into an inconsistent escrow state or double-credit.",
    hypotheses: [
      "Use a token with a transfer hook to re-enter during settlement and observe pre-effect state.",
      "Force _transferOrEscrow failure then claimEscrow in a way that double-counts settlementPayouts.",
    ],
    relatedInvariants: ["INV-SETTLED-IMMUTABLE", "INV-SETTLE-SOLVENCY"],
    crossContract: false,
  },
  {
    class: "cross-market",
    title: "Cross-market coupling via shared oracle / global index",
    mechanism:
      "Use state shared between markets (a global index, a shared oracle) to attack market B via cheap actions in market A.",
    kairosSurface:
      "The reference-rate index is global per oracle; multiple markets share oracles. availableLiquidity, MTM, and settlement in one market move when a co-oracle'd market's index is updated. This is exactly the cross-contract frontier ReX flags — spend the best model here.",
    hypotheses: [
      "Open a position in market B, then move the shared index cheaply via market A's permissionless update to settle B in your favor.",
    ],
    relatedInvariants: ["INV-SETTLE-SOLVENCY", "INV-INDEX-MONOTONE-FLOOR", "INV-LOCKED-EQ-ACTIVE-BACKING"],
    crossContract: true,
  },
  {
    class: "cross-tenor",
    title: "Cross-tenor / bucket aggregation bias",
    mechanism:
      "Exploit how positions of different tenors/entry-times aggregate into shared buckets for MTM.",
    kairosSurface:
      "Buckets store weighted sums (weightedLpRate, weightedInverseIndex harmonic mean, weightedEntryTime, weightedFeeTime). BucketAggregationBias and BucketMtmCrossTerm test cross-term errors. Seasoned-util-fee JIT-deposit suppression is neutralized via an EMA utilAcc — probe whether a crafted entry-time/tenor mix biases the bucket MTM.",
    hypotheses: [
      "Enter at a bucket edge with an extreme tenor to bias weightedInverseIndex and mismark the pool's MTM.",
      "JIT-deposit right before a bucket rollover to suppress your utilization fee below the EMA guard.",
    ],
    relatedInvariants: ["INV-LOCKED-EQ-ACTIVE-BACKING", "INV-SETTLE-ORDER-INDEPENDENT", "INV-UTILFEE-PATH-INDEPENDENT"],
    crossContract: true,
  },
  {
    class: "settlement-griefing",
    title: "Settlement / expiry-queue griefing",
    mechanism:
      "Block or delay settlement to freeze LP funds or force an unfavorable fallback.",
    kairosSurface:
      "LP ops revert (E415) while an expired-unsettled swap sits at the queue head. Settlement needs a post-maturity snapshot (E450) until expiry+grace, then falls back to extrapolation and terminates the market (H-2 fix). Probe whether an attacker can hold the freeze open or force the extrapolation fallback profitably.",
    hypotheses: [
      "Withhold the required post-maturity index snapshot to freeze LP withdrawals across the grace window.",
      "Force the dead-oracle extrapolation fallback at a chosen frozen index to settle your position favorably.",
    ],
    relatedInvariants: ["INV-SETTLED-IMMUTABLE", "INV-SETTLE-SOLVENCY", "INV-INDEX-MONOTONE-FLOOR"],
    crossContract: true,
  },
  {
    class: "vest-cap-bypass",
    title: "LP profit-vest cap bypass (NAV sandwich)",
    mechanism:
      "Deposit → move NAV up via an oracle update → withdraw the inflated value before it vests.",
    kairosSurface:
      "The vest cap burns at min(currentSharePrice, entryPrice) during the window, the anchor blends down on below-anchor top-ups (M-07), and a capped last-LP idle exit reverts E417. Probe whether a top-up ordering, adapter path, or full-exit edge case escapes the cap.",
    hypotheses: [
      "Structure a top-up + partial withdraw so the blended anchor lets some shares exit above min(price, anchor).",
      "Route the deposit/withdraw through KairosMarketAdapter to see if the adapter path skips the vest cap.",
    ],
    relatedInvariants: ["INV-VEST-CAP", "INV-SHARE-PRICE-FLOOR", "INV-ADAPTER-NAV-HOLD-TO-MATURITY"],
    crossContract: true,
  },
  {
    class: "access-control",
    title: "Access-control / authorization gaps",
    mechanism:
      "Call a privileged or on-behalf path without the intended consent.",
    kairosSurface:
      "Three tiers: protocol Ownable2Step + Admin (timelocked), per-market marketOwner (two-step), and bidirectional isAuthorized[user][operator] for onBehalfOf. supplyCollateral/withdraw/exit require auth; buySwap does not (caller pays). Probe onBehalfOf paths and market-ownership transfer for a consent bypass.",
    hypotheses: [
      "Find an onBehalfOf path that mutates another user's position without bidirectional authorization.",
      "Race acceptMarketOwnership or a timelock to gain market control early.",
    ],
    relatedInvariants: ["INV-SETTLED-IMMUTABLE", "INV-VEST-CAP"],
    crossContract: false,
  },
];

export function playbookForClasses(classes: string[]): PlaybookEntry[] {
  if (classes.length === 0) return PLAYBOOK;
  return PLAYBOOK.filter(p => classes.includes(p.class));
}
