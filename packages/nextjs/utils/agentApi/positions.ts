/**
 * Pure position logic for the public agent API (`/api/public/positions`, `position`, `build-exit`,
 * `build-settle`): lifecycle state, liquidation health, exit bounds and revert explanations. No RPC, React
 * or Next, so it is unit-testable (`pnpm test:agent-api`). Chain reads live in `./reads.ts`.
 */

export type PositionState = "open" | "awaiting_settlement" | "settled";

export const isBytes32 = (v: string): v is `0x${string}` => /^0x[0-9a-fA-F]{64}$/.test(v);

/** Comma-separated bytes32 ids, lowercased and de-duplicated. Null when any entry is malformed. */
export const parseSwapIds = (raw: string, max: number): `0x${string}`[] | null => {
  const ids = [
    ...new Set(
      raw
        .split(",")
        .map(s => s.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  if (ids.length === 0 || ids.length > max || !ids.every(isBytes32)) return null;
  return ids as `0x${string}`[];
};

/**
 * Where a swap is in its life. `awaiting_settlement`: matured but nobody has called makePayment yet;
 * anyone may, and until then it can neither be liquidated nor exited early.
 */
export const positionState = (args: {
  settled: boolean;
  entryTimestamp: bigint;
  swapTerm: bigint;
  now: bigint;
}): PositionState => {
  if (args.settled) return "settled";
  return args.now >= args.entryTimestamp + args.swapTerm ? "awaiting_settlement" : "open";
};

/**
 * Liquidation health from SwapCore.getSwapNetAmount (accrued to now), mirroring Utils.liquidateSwap's two
 * triggers. netRecipient 0 = the buyer owes the pool, 1 = the pool owes the buyer.
 *
 * - Buyer side: liquidatable once the accrued amount owed reaches `collateralBalance` (the bounty is
 *   prefunded separately). The buyer loses the collateral. `collateralUsedPercent` tracks it.
 * - Pool side: liquidatable once the accrued amount owed TO the buyer reaches the pool backing minus the
 *   liquidator's reward (backing × liquidationIncentive). The swap closes paying the buyer that capped
 *   gain, so it ends the upside rather than costing the buyer. `gainCapUsedPercent` tracks it.
 * `risk` grades the buyer's downside; either trigger reads "liquidatable", with `liquidationSide` saying
 * which. Only meaningful while `open`: nothing can be liquidated after maturity.
 */
export const liquidationHealth = (args: {
  netAmount: bigint;
  netRecipient: number;
  collateralBalance: bigint;
  poolCollateralBacking: bigint;
  /** Market liquidationIncentive, WAD. */
  liquidationIncentive: bigint;
}) => {
  const WAD = 10n ** 18n;
  const owedByBuyer = args.netRecipient === 0 ? args.netAmount : 0n;
  const owedToBuyer = args.netRecipient === 1 ? args.netAmount : 0n;
  const pctOf = (part: bigint, whole: bigint) =>
    whole === 0n ? (part > 0n ? 100 : 0) : Number((part * 10_000n) / whole) / 100;
  const poolTrigger = args.poolCollateralBacking - (args.poolCollateralBacking * args.liquidationIncentive) / WAD;
  const buyerSide = args.collateralBalance > 0n && owedByBuyer >= args.collateralBalance;
  const poolSide = args.poolCollateralBacking > 0n && owedToBuyer >= poolTrigger;
  const collateralUsedPercent = pctOf(owedByBuyer, args.collateralBalance);
  const risk =
    buyerSide || poolSide
      ? "liquidatable"
      : collateralUsedPercent >= 80
        ? "high"
        : collateralUsedPercent >= 50
          ? "elevated"
          : "low";
  return {
    owedByBuyer,
    owedToBuyer,
    cushion: args.collateralBalance > owedByBuyer ? args.collateralBalance - owedByBuyer : 0n,
    collateralUsedPercent,
    gainCapUsedPercent: pctOf(owedToBuyer, poolTrigger),
    liquidatable: buyerSide || poolSide,
    liquidationSide: buyerSide ? ("buyer" as const) : poolSide ? ("pool" as const) : null,
    risk,
  };
};

/**
 * The most an early exit can be expected to pay, from getBuyerSettlementValue (min of the accrued and
 * closeout values while open): the value itself, capped at collateral + bounty on an earlyExitGainCapped
 * market with the buyer owed (there the value includes a gain the exit retains). build-exit probes this
 * with a simulated exit: on a SwapCore whose closeout value includes the early-exit fee (the deployed one)
 * the exit pays at least this much, and the probe passes.
 */
export const exitPayoutCeiling = (args: {
  buyerValue: bigint;
  gainCapped: boolean;
  collateralBalance: bigint;
  liquidationBounty: bigint;
}): bigint => {
  const posted = args.collateralBalance + args.liquidationBounty;
  return args.gainCapped && args.buyerValue > posted ? posted : args.buyerValue;
};

/**
 * A lower bound on the exit payout when the closeout value excludes the early-exit fee (#1430 onward), so
 * the probe at the ceiling failed: `ceiling − fee × |ceiling − (collateral + bounty)|`, rounded down.
 *
 * The fee is charged on the net obligation `pre`, which is the value's distance from what was posted.
 * Buyer owes: the fee-free closeout is C+B − min(pre, C) and the exit pays C+B − min(pre·(1+f), C) ≥
 * closeout − f·pre, with pre ≤ C+B − value (value ≤ closeout). Buyer owed: the closeout is C+B + min(pre, P)
 * and the exit pays C+B + min(pre·(1−f), P) ≥ closeout − f·(closeout − C − B) ≥ value − f·(value − C − B).
 * Both are ≥ value − f·|value − (C+B)|.
 */
export const feeExcludedPayoutEstimate = (args: {
  ceiling: bigint;
  collateralBalance: bigint;
  liquidationBounty: bigint;
  /** Market earlyExitFee, WAD. */
  earlyExitFee: bigint;
}): bigint => {
  const WAD = 10n ** 18n;
  const posted = args.collateralBalance + args.liquidationBounty;
  const distance = args.ceiling > posted ? args.ceiling - posted : posted - args.ceiling;
  const feeBound = (args.earlyExitFee * distance + WAD - 1n) / WAD;
  return args.ceiling > feeBound ? args.ceiling - feeBound : 0n;
};

/**
 * Floor on the early-exit payout: `value × (1 − bps)`. Never 0 for a position with value: the contract
 * treats a zero minExitAmount as "no check", which would silently drop the slippage protection.
 */
export const minExitAmount = (value: bigint, slippageBps: number): bigint => {
  const floor = (value * BigInt(10_000 - Math.round(slippageBps))) / 10_000n;
  return value > 0n && floor === 0n ? 1n : floor;
};

/** What to do about the reverts an exit or settle simulation can hit. Unknown codes fall back to the name. */
const REVERT_HINTS: Record<string, string> = {
  E203: "The account does not own this swap.",
  E206: "The account is not authorized to act for the swap owner.",
  E450: "No oracle snapshot at expiry yet and the grace period has not passed. Retry later.",
  E500: "Swap does not exist.",
  E501: "Swap is already settled.",
  E502: "Swap has matured: settle it with makePayment instead of exiting early.",
  E506: "Swap was opened this block; exit from a later block.",
  E550: "This market does not allow early exit. Hold to maturity, then settle.",
  E552: "The exit payout fell below minExitAmount (rates moved). Re-build to re-price.",
  E415: "Another swap in this market has matured unsettled. Settle it first (see blockingSwapIds), then retry.",
  E610: "The rate oracle is stale. Retry later.",
  E611: "The base-rate oracle is stale. Retry later.",
};

export const explainRevert = (errorName: string | null): { code: string; message: string } => {
  const code = errorName ?? "REVERT";
  return { code, message: REVERT_HINTS[code] ?? `The transaction would revert (${code}).` };
};
