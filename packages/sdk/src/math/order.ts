/**
 * Order-sizing helpers, sized the way the Kairos app sizes orders. These are estimates
 * for driving inputs (sliders, "spend X" forms); the authoritative numbers for a trade come
 * from `getSwapQuote`, which reads the seasoned util fee at the block you submit against.
 */
import { SECONDS_IN_YEAR, WAD } from "../constants";
import { effectiveRate, mulDivUp } from "./formulas";

/**
 * Smallest notional whose LP collateral clears `minCollateral` (buySwap's E503 dust gate). The
 * LP side is always the binding one: it excludes fees and uses this market's own quote. Null
 * when the inputs can't produce a value.
 */
export const calculateMinNotional = (
  minCollateral: bigint,
  baseRate: bigint,
  term: bigint,
  leverageMultiplier: bigint,
): bigint | null => {
  const rateTimeFraction = mulDivUp(effectiveRate(baseRate), term, SECONDS_IN_YEAR);
  if (rateTimeFraction === 0n) return null;
  return mulDivUp(minCollateral, leverageMultiplier, rateTimeFraction);
};

/**
 * Estimated total buySwap pulls for `notional` (collateral + liquidation bounty + protocol fee)
 * with the collateral rate held fixed. `collateralRate` is the full rate collateral is sized
 * off: effectiveRate(collateralBaseRate) + utilFee + riskPremium.
 */
export const estimateTotalRequired = (
  notional: bigint,
  collateralRate: bigint,
  term: bigint,
  leverageMultiplier: bigint,
  liquidationIncentive: bigint,
  protocolFeeRate: bigint,
): bigint => {
  if (notional <= 0n || leverageMultiplier <= 0n) return 0n;
  const rateTimeFraction = mulDivUp(collateralRate, term, SECONDS_IN_YEAR);
  const collateral = mulDivUp(notional, rateTimeFraction, leverageMultiplier);
  const bounty = (collateral * liquidationIncentive) / WAD;
  const protocolFee = (notional * protocolFeeRate * term) / (SECONDS_IN_YEAR * WAD);
  return collateral + bounty + protocolFee;
};

/**
 * Inverse of `estimateTotalRequired` at the same fixed rate: the notional whose total spend is
 * `total`. Solves the unrounded form, so a round trip can land one base unit under `total`.
 * Treat one denomination as state and derive the other once; never round-trip back and forth.
 */
export const estimateNotionalForTotal = (
  total: bigint,
  collateralRate: bigint,
  term: bigint,
  leverageMultiplier: bigint,
  liquidationIncentive: bigint,
  protocolFeeRate: bigint,
): bigint => {
  if (total <= 0n || leverageMultiplier <= 0n) return 0n;
  const rateTimeFraction = mulDivUp(collateralRate, term, SECONDS_IN_YEAR);
  const denominator =
    rateTimeFraction * (WAD + liquidationIncentive) * SECONDS_IN_YEAR + protocolFeeRate * term * leverageMultiplier;
  if (denominator === 0n) return 0n;
  return (total * leverageMultiplier * WAD * SECONDS_IN_YEAR) / denominator;
};

/** Convert basis points to WAD (1 bps = 1e14). Accepts 0 to 10 000 (100%). */
export const bpsToWad = (bps: number): bigint => {
  if (!Number.isFinite(bps) || bps < 0 || bps > 10_000) throw new RangeError(`bps must be within 0..10000, got ${bps}`);
  return BigInt(Math.round(bps * 1e4)) * 10n ** 10n;
};
