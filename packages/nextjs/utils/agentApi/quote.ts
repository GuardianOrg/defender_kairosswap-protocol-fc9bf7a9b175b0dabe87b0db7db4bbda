/**
 * Pure math and formatting behind the public agent API (`app/api/public/markets`, `app/api/public/quote`).
 *
 * Everything here mirrors what the app's OrderWidget sends to `SwapCore.buySwap`, so an agent that follows
 * a quote gets the same slippage protection a buyer in the UI gets. Kept free of RPC, React and Next so it
 * is unit-testable (`pnpm test:agent-api`). The chain reads live in `./reads.ts`.
 */
import { formatUnits, maxInt256, maxUint256, parseUnits } from "viem";
import { SECONDS_IN_YEAR, WAD, calculateLpCollateral } from "~~/utils/orderCalculations";

export type Direction = "BUY_FIXED" | "BUY_FLOATING";

/** Types.RateType: 0 = BUY_FIXED (pay fixed, receive floating), 1 = BUY_FLOATING (pay floating, receive fixed). */
export const directionOf = (rateType: number): Direction => (rateType === 0 ? "BUY_FIXED" : "BUY_FLOATING");

/** Slippage tolerances in basis points. Defaults match the OrderWidget's (rate 10, fee 10, total-in 50). */
export interface SlippageBps {
  rate: number;
  fee: number;
  totalIn: number;
}
export const DEFAULT_SLIPPAGE_BPS: SlippageBps = { rate: 10, fee: 10, totalIn: 50 };
/** Ceiling on any one tolerance, so a typo can't submit an effectively unprotected trade. */
export const MAX_SLIPPAGE_BPS = 1_000;

/** 1 bps = 0.01% = 1e14 WAD. */
export const bpsToWad = (bps: number): bigint => BigInt(Math.round(bps * 1e14));

export const isMarketId = (v: string): v is `0x${string}` => /^0x[0-9a-fA-F]{64}$/.test(v);

/**
 * Parse a human token amount ("2500", "2500.5") into base units. Returns null for anything that is not
 * a plain positive decimal or carries more fractional digits than the token has.
 */
export const parseTokenAmount = (value: string, decimals: number): bigint | null => {
  if (!/^\d+(\.\d+)?$/.test(value)) return null;
  const fraction = value.split(".")[1] ?? "";
  if (fraction.length > decimals) return null;
  const amount = parseUnits(value, decimals);
  return amount > 0n ? amount : null;
};

/** A WAD rate as a percent string with 4 decimals ("4.1234"). Signed: rates can be negative. */
export const wadToPercent = (wad: bigint): string => {
  const negative = wad < 0n;
  const abs = negative ? -wad : wad;
  // Round half up at the 4th decimal: 1e12 WAD = 0.0001%.
  const rounded = (abs + 5n * 10n ** 11n) / 10n ** 12n;
  const whole = rounded / 10_000n;
  const frac = (rounded % 10_000n).toString().padStart(4, "0");
  return `${negative && rounded !== 0n ? "-" : ""}${whole}.${frac}`;
};

export const wadField = (wad: bigint) => ({ wad: wad.toString(), percent: wadToPercent(wad) });
export const amountField = (raw: bigint, decimals: number) => ({
  raw: raw.toString(),
  formatted: formatUnits(raw, decimals),
});

/**
 * "Aave V3 USDC variable borrow rate" from a deployment record name such as
 * `CumulativeIndexBorrowAave_aave_v3_usdc_borrow`. Falls back to the raw name, or null when the oracle
 * has no record on this chain.
 */
export const referenceRateLabel = (oracleName: string | undefined): string | null => {
  if (!oracleName) return null;
  const aave = /aave_v3_([a-z0-9]+)_borrow/i.exec(oracleName);
  if (aave) return `Aave V3 ${aave[1].toUpperCase()} variable borrow rate`;
  return oracleName;
};

/** Human label for a market, e.g. "USDC · Aave V3 · 30d · BUY_FIXED". */
export const marketLabel = (symbol: string, oracleName: string | undefined, swapTerm: number, rateType: number) => {
  const source = oracleName && /aave_v3/i.test(oracleName) ? "Aave V3" : (oracleName ?? "unknown rate");
  const days = swapTerm / 86_400;
  const term = Number.isInteger(days) ? `${days}d` : `${(swapTerm / 3600).toFixed(1)}h`;
  return `${symbol} · ${source} · ${term} · ${directionOf(rateType)}`;
};

/**
 * The base rate buySwap sizes BUYER collateral off: the larger-magnitude quote of this market and its
 * twin (SwapCore.buySwap's collateralBaseRate block). Ties keep this market's own rate, as the contract does.
 */
export const collateralBaseRate = (ownBaseRate: bigint, twinBaseRate: bigint | undefined): bigint => {
  if (twinBaseRate === undefined) return ownBaseRate;
  const abs = (v: bigint) => (v < 0n ? -v : v);
  return abs(twinBaseRate) > abs(ownBaseRate) ? twinBaseRate : ownBaseRate;
};

/**
 * Everything buySwap pulls beyond the buyer collateral, matching SwapCore.buySwap's `totalBuyerRequired`:
 *   liquidationBounty = collateral × liquidationIncentive / WAD
 *   protocolFee       = notional × protocolFeeRate × term / (YEAR × WAD)
 * `buyerCollateral` must be the on-chain SwapFormulas.calculateBuyerCollateral result for this notional.
 */
export const buyerTotals = (args: {
  notional: bigint;
  buyerCollateral: bigint;
  liquidationIncentive: bigint;
  protocolFeeRate: bigint;
  swapTerm: bigint;
}) => {
  const liquidationBounty = (args.buyerCollateral * args.liquidationIncentive) / WAD;
  const protocolFee = (args.notional * args.protocolFeeRate * args.swapTerm) / (SECONDS_IN_YEAR * WAD);
  return { liquidationBounty, protocolFee, totalIn: args.buyerCollateral + liquidationBounty + protocolFee };
};

/**
 * The three buySwap slippage arguments, exactly as OrderWidget derives them:
 *   BUY_FIXED    rateBound = swapRate + rate tol (caps the fixed rate paid); maxMarkup = 0 (off: the
 *                rate bound already covers fees end to end)
 *   BUY_FLOATING rateBound = baseRate − rate tol (floors the fixed rate received);
 *                maxMarkup = utilFee + riskPremium + fee tol
 *   maxTotalIn   = totalIn × (1 + total-in tol) — needed because collateral is sized off abs(baseRate),
 *                which rateBound alone doesn't bound.
 */
export const buySwapBounds = (args: {
  rateType: number;
  swapRate: bigint;
  baseRate: bigint;
  utilFee: bigint;
  riskPremium: bigint;
  totalIn: bigint;
  slippage: SlippageBps;
}) => {
  const rateTol = bpsToWad(args.slippage.rate);
  const isFixed = args.rateType === 0;
  return {
    rateBound: isFixed ? args.swapRate + rateTol : args.baseRate - rateTol,
    maxMarkup: isFixed ? 0n : args.utilFee + args.riskPremium + bpsToWad(args.slippage.fee),
    maxTotalIn: (args.totalIn * (WAD + bpsToWad(args.slippage.totalIn))) / WAD,
  };
};

/** Sentinels that disable each buySwap check. Documented so agents recognise them; the API never sends them. */
export const DISABLED_BOUNDS = { rateBound: maxInt256, maxMarkup: 0n, maxTotalIn: maxUint256 } as const;

/**
 * Reasons buySwap would revert for this quote that can be seen before sending, with the contract error
 * each one maps to. An empty list does not guarantee success (rates move, the buy-rate limit E423 is not
 * previewed), but a non-empty one guarantees failure at the quoted state.
 */
export const preflightWarnings = (args: {
  notional: bigint;
  availableLiquidity: bigint;
  buyerCollateral: bigint;
  baseRate: bigint;
  swapTerm: bigint;
  leverageMultiplier: bigint;
  minCollateral: bigint;
  terminated: boolean;
}) => {
  const warnings: { code: string; message: string }[] = [];
  if (args.terminated) warnings.push({ code: "E304", message: "Market is terminated; it takes no new swaps." });
  if (args.notional > args.availableLiquidity) {
    warnings.push({
      code: "E508",
      message: `Notional exceeds available liquidity (${args.availableLiquidity} base units).`,
    });
  }
  const lpCollateral = calculateLpCollateral(args.notional, args.baseRate, args.swapTerm, args.leverageMultiplier);
  if (args.buyerCollateral < args.minCollateral || lpCollateral < args.minCollateral) {
    warnings.push({ code: "E503", message: "Notional too small: collateral would fall below the market minimum." });
  }
  return warnings;
};

/**
 * The ERC-20 approvals to send before buySwap, as amounts for `approve(SwapCore, amount)`:
 *   - allowance known and already covering `required` → none
 *   - reset-guarded token (USDT) with a non-zero allowance below `required` → [0, required], since
 *     raising a non-zero allowance straight to another non-zero value reverts
 *   - otherwise → [required]
 * `currentAllowance` is null when no account was given: then a single approve is returned and the
 * caller must tell the agent about the reset rule for guarded tokens.
 */
export const approvalAmounts = (args: {
  required: bigint;
  currentAllowance: bigint | null;
  needsReset: boolean;
}): bigint[] => {
  const { required, currentAllowance, needsReset } = args;
  if (currentAllowance === null) return [required];
  if (currentAllowance >= required) return [];
  return needsReset && currentAllowance > 0n ? [0n, required] : [required];
};
