/**
 * Calculate the maximum notional size as a fraction of available liquidity,
 * rounded down to the nearest factor of 10. Returned in whole-token units
 * (slider display unit). Lower bound is enforced separately by the caller
 * via `calculateMinNotional`.
 *
 * `decimals` is the swapToken's ERC20 decimals; pass `undefined` while still
 * loading and the function returns 0 (slider disabled). 0 is a valid reading —
 * ERC20 permits zero-decimal tokens — so only a non-finite or negative value
 * counts as "not readable".
 *
 * `fraction` is the share of available liquidity to expose (default 0.1).
 * Pass 1.0 to allow the slider to reach the full pool capacity.
 */
export const calculateMaxNotionalSize = (
  availableLiquidity: bigint | number | undefined | null,
  decimals: number | undefined,
  fraction = 0.1,
): number => {
  if (availableLiquidity === undefined || availableLiquidity === null) return 0;
  if (!Number.isFinite(decimals) || (decimals as number) < 0) return 0;

  try {
    const liquidityNumber = typeof availableLiquidity === "bigint" ? Number(availableLiquidity) : availableLiquidity;
    const convertedLiquidity = liquidityNumber / 10 ** (decimals as number);

    const cappedLiquidity = convertedLiquidity * fraction;
    return Math.floor(cappedLiquidity / 10) * 10;
  } catch {
    return 0;
  }
};

/**
 * useSwapOrder's default maxTotalIn allowance, in bps over the quoted total: what a buy may pull if the quote moves
 * before it confirms. /get-started never edits it, so its Max chip and its pre-quote balance check are sized from this.
 */
export const DEFAULT_TOTAL_IN_SLIPPAGE_BPS = 50n;
/** A total-mode solve stops once the quoted total is within target / this (1e-4 = 0.01%) of the target. */
export const REFINE_TOLERANCE_RECIPROCAL = 10_000n;

export const SECONDS_IN_YEAR = 31_536_000n;
export const WAD = 10n ** 18n;
/** SwapFormulas.MIN_RATE — the floor effectiveRate() applies to abs(baseRate). */
export const MIN_RATE = 10n ** 14n;

export const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** Mirrors SwapFormulas.effectiveRate: abs(baseRate) floored at MIN_RATE. */
export const effectiveRateWad = (baseRateWad: bigint): bigint => {
  const absRate = baseRateWad < 0n ? -baseRateWad : baseRateWad;
  return absRate < MIN_RATE ? MIN_RATE : absRate;
};

/**
 * LP collateral buySwap requires to back `notional`, mirroring SwapFormulas.calculateLPCollateral's
 * double-ceil exactly (rate × term / year first, then notional × that / leverage) so a frontend gate
 * can never sit a wei under the contract's check. All amounts in swap-token base units; the rate is
 * this market's OWN base-rate quote (buySwap sizes LP backing off it, never the twin's).
 */
export const calculateLpCollateral = (
  notional: bigint,
  baseRateWad: bigint,
  swapTerm: bigint,
  leverageMultiplier: bigint,
): bigint => {
  const rateTimeFraction = ceilDiv(effectiveRateWad(baseRateWad) * swapTerm, SECONDS_IN_YEAR);
  return ceilDiv(notional * rateTimeFraction, leverageMultiplier);
};

/**
 * Smallest notional (swap-token base units) whose collateral clears the market's minCollateral —
 * the E503 dust gate in SwapCore.buySwap. The LP side is the binding one (its rate excludes the
 * util fee and risk premium and uses the own — never larger — quote, so it is always <= the buyer
 * side), hence the inverse of `calculateLpCollateral`. An estimate for the live rate: null when
 * the inputs can't produce one.
 */
export const calculateMinNotional = (
  minCollateral: bigint,
  baseRateWad: bigint,
  swapTerm: bigint,
  leverageMultiplier: bigint,
): bigint | null => {
  const rateTimeFraction = ceilDiv(effectiveRateWad(baseRateWad) * swapTerm, SECONDS_IN_YEAR);
  if (rateTimeFraction === 0n) return null;
  return ceilDiv(minCollateral * leverageMultiplier, rateTimeFraction);
};

/**
 * Everything buySwap pulls from the buyer for `notional`: the buyer collateral
 * (SwapFormulas.calculateBuyerCollateral's double ceil), plus the prefunded liquidation bounty and
 * the protocol fee, matching SwapCore.buySwap's `totalBuyerRequired`.
 *
 * `collateralRateWad` is the FULL rate the collateral is sized off — abs(collateralBaseRate) +
 * utilFee + riskPremium — because the caller already holds the seasoned fee. It is held FIXED here,
 * which is what makes this an estimate: the real utilFee is itself a function of notional, so this
 * only positions a control or seeds `estimateNotionalForTotal`. The authoritative figure is always
 * the on-chain calculateBuyerCollateral read.
 */
export const estimateTotalRequired = (
  notional: bigint,
  collateralRateWad: bigint,
  swapTerm: bigint,
  leverageMultiplier: bigint,
  liquidationIncentive: bigint,
  protocolFeeRateWad: bigint,
): bigint => {
  if (notional <= 0n || leverageMultiplier <= 0n) return 0n;
  const rateTimeFraction = ceilDiv(collateralRateWad * swapTerm, SECONDS_IN_YEAR);
  const collateral = ceilDiv(notional * rateTimeFraction, leverageMultiplier);
  const liquidationBounty = (collateral * liquidationIncentive) / WAD;
  const protocolFee = (notional * protocolFeeRateWad * swapTerm) / (SECONDS_IN_YEAR * WAD);
  return collateral + liquidationBounty + protocolFee;
};

/**
 * Inverse of `estimateTotalRequired` at the same fixed rate — the notional whose total spend is
 * `total`. Solving the ceil-free form
 *
 *   total = notional × rtf × (WAD + incentive) / (leverage × WAD)
 *         + notional × protocolFeeRate × term / (YEAR × WAD)
 *
 * for notional, keeping YEAR un-divided so the protocol-fee term doesn't lose a factor before it is
 * summed.
 *
 * NOT an exact inverse: `estimateTotalRequired` rounds four times (two ceils, two floors) and this
 * solves the unrounded form, so `estimateTotalRequired(estimateNotionalForTotal(t))` can land one
 * base unit under `t` when protocolFeeRate is non-zero, and iterating the pair walks a unit per
 * step. Callers must therefore treat one of the two denominations as state and derive the other
 * once — never round-trip a value back and forth through both.
 */
export const estimateNotionalForTotal = (
  total: bigint,
  collateralRateWad: bigint,
  swapTerm: bigint,
  leverageMultiplier: bigint,
  liquidationIncentive: bigint,
  protocolFeeRateWad: bigint,
): bigint => {
  if (total <= 0n || leverageMultiplier <= 0n) return 0n;
  const rateTimeFraction = ceilDiv(collateralRateWad * swapTerm, SECONDS_IN_YEAR);
  const denominator =
    rateTimeFraction * (WAD + liquidationIncentive) * SECONDS_IN_YEAR +
    protocolFeeRateWad * swapTerm * leverageMultiplier;
  if (denominator === 0n) return 0n;
  return (total * leverageMultiplier * WAD * SECONDS_IN_YEAR) / denominator;
};
