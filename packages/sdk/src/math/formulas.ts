/**
 * Exact TypeScript mirrors of the SwapFormulas contract library.
 *
 * bigint arithmetic is unbounded, so Solidity's Math.mulDiv(a, b, c) is simply a * b / c
 * (floor) here, and Math.Rounding.Ceil is `mulDivUp`. Each function keeps the contract's
 * operation order and rounding steps so results match on-chain to the wei. Prefer an
 * on-chain read where one exists (the Views contract); these exist for functions the
 * contracts don't expose and for computing without an RPC round trip.
 */
import { MIN_RATE, SECONDS_IN_YEAR, WAD } from "../constants";

/** Math.mulDiv: floor(a * b / denominator). Throws on a zero denominator, as the contract reverts. */
export const mulDiv = (a: bigint, b: bigint, denominator: bigint): bigint => {
  if (denominator === 0n) throw new RangeError("mulDiv: division by zero");
  return (a * b) / denominator;
};
/** Math.mulDiv with Rounding.Ceil. Throws on a zero denominator, as the contract reverts. */
export const mulDivUp = (a: bigint, b: bigint, denominator: bigint): bigint => {
  if (denominator === 0n) throw new RangeError("mulDiv: division by zero");
  const product = a * b;
  return product === 0n ? 0n : (product - 1n) / denominator + 1n;
};

export const abs = (x: bigint): bigint => (x < 0n ? -x : x);

/** abs(rate) floored at MIN_RATE (SwapFormulas.effectiveRate). */
export const effectiveRate = (rate: bigint): bigint => {
  const a = abs(rate);
  return a < MIN_RATE ? MIN_RATE : a;
};

/**
 * Max notional a pool's collateral can back (SwapFormulas.calculateAvailableLiquidity).
 * Pass `Views.totalLPAvailableCollateral` (or pool.totalCollateral for total capacity).
 */
export const calculateAvailableLiquidity = (
  poolCollateral: bigint,
  baseRate: bigint,
  term: bigint,
  leverageMultiplier: bigint,
): bigint => {
  if (term === 0n) throw new RangeError("term must be > 0");
  return mulDiv(poolCollateral, leverageMultiplier * SECONDS_IN_YEAR, effectiveRate(baseRate)) / term;
};

/**
 * Buyer collateral for a notional (SwapFormulas.calculateBuyerCollateral): double-ceil over
 * effectiveRate(baseRate) + utilFee + riskPremium. buySwap passes the pair's larger-magnitude
 * base rate here (see `SwapQuote.collateralBaseRate`).
 */
export const calculateBuyerCollateral = (
  notional: bigint,
  baseRate: bigint,
  utilFee: bigint,
  riskPremium: bigint,
  term: bigint,
  leverageMultiplier: bigint,
): bigint => {
  const collateralRate = effectiveRate(baseRate) + utilFee + riskPremium;
  const rateTimeFraction = mulDivUp(collateralRate, term, SECONDS_IN_YEAR);
  return mulDivUp(notional, rateTimeFraction, leverageMultiplier);
};

/** LP collateral locked to back a notional (SwapFormulas.calculateLPCollateral). */
export const calculateLpCollateral = (
  notional: bigint,
  baseRate: bigint,
  term: bigint,
  leverageMultiplier: bigint,
): bigint => {
  const rateTimeFraction = mulDivUp(effectiveRate(baseRate), term, SECONDS_IN_YEAR);
  return mulDivUp(notional, rateTimeFraction, leverageMultiplier);
};

/**
 * Max leverage (WAD) for a swap rate and term (SwapFormulas.calculateMaxLeverage). The
 * contract function is internal, so this mirror is the only way to get it.
 */
export const calculateMaxLeverage = (swapRate: bigint, term: bigint, leverageMultiplier: bigint): bigint => {
  if (term === 0n) throw new RangeError("term must be > 0");
  return mulDiv(leverageMultiplier, WAD * SECONDS_IN_YEAR, effectiveRate(swapRate)) / term;
};

/** Antiderivative of the kinked utilization-fee curve (SwapFormulas._feeIntegral). */
export const feeIntegral = (u: bigint, utilFeeSlope: bigint, kinkUtilization: bigint, maxKinkFee: bigint): bigint => {
  if (u === 0n) return 0n;
  if (u <= kinkUtilization) return mulDiv(mulDiv(u, u, WAD), utilFeeSlope, 2n * WAD);
  const fAtKink = mulDiv(mulDiv(kinkUtilization, kinkUtilization, WAD), utilFeeSlope, 2n * WAD);
  const excess = u - kinkUtilization;
  const maxExcess = WAD - kinkUtilization;
  const linearTerm = mulDiv(mulDiv(utilFeeSlope, kinkUtilization, WAD), excess, WAD);
  const excessNorm = mulDiv(excess, WAD, maxExcess);
  const excessNormSq = mulDiv(excessNorm, excessNorm, WAD);
  const cubicTerm = mulDiv(mulDiv(excessNormSq, maxKinkFee, WAD), excess, 3n * WAD);
  return fAtKink + linearTerm + cubicTerm;
};

/**
 * Spot utilization fee for a trade (SwapFormulas.calculateUtilizationFee), WAD.
 *
 * NOT what buySwap charges: the contract prices against a seasoned (EMA) collateral total that
 * can't be reproduced off-chain. For a quote, read `Views.previewUtilizationFee` (the SDK's
 * `getSwapQuote` does). Use this for curve plots and what-if analysis.
 * Throws where the contract reverts (E706 / E707 / E702, and a zero trade size).
 */
export const calculateUtilizationFee = (
  tradeSize: bigint,
  availableLiquidity: bigint,
  totalLiquidity: bigint,
  utilFeeSlope: bigint,
  kinkUtilization: bigint,
  maxKinkFee: bigint,
): bigint => {
  if (totalLiquidity === 0n) throw new RangeError("totalLiquidity is 0 (E706)");
  if (availableLiquidity > totalLiquidity) throw new RangeError("availableLiquidity > totalLiquidity (E707)");
  if (tradeSize > availableLiquidity) throw new RangeError("tradeSize > availableLiquidity (E702)");
  const locked = totalLiquidity - availableLiquidity;
  const uPre = mulDiv(locked, WAD, totalLiquidity);
  const uPost = mulDiv(locked + tradeSize, WAD, totalLiquidity);
  const pre = feeIntegral(uPre, utilFeeSlope, kinkUtilization, maxKinkFee);
  const post = feeIntegral(uPost, utilFeeSlope, kinkUtilization, maxKinkFee);
  return mulDiv(post - pre, totalLiquidity, tradeSize);
};

/** Upfront protocol fee buySwap charges (SwapCore.buySwap: mulDiv(notional, feeRate * term, YEAR * WAD)). */
export const calculateProtocolFee = (notional: bigint, protocolFeeRate: bigint, term: bigint): bigint =>
  protocolFeeRate === 0n ? 0n : mulDiv(notional, protocolFeeRate * term, SECONDS_IN_YEAR * WAD);

/** Prefunded liquidation bounty buySwap adds on top of buyer collateral. */
export const calculateLiquidationBounty = (buyerCollateral: bigint, liquidationIncentive: bigint): bigint =>
  (buyerCollateral * liquidationIncentive) / WAD;
