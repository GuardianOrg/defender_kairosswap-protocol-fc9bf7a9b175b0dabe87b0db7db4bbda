/**
 * Pure math for the fixed-rate loan flow (no React, no chain reads) — unit-tested by `pnpm test:aave-math`.
 *
 * Units: USD amounts are plain numbers (Aave's 8-decimal base currency divided out), rates are annual fractions
 * (0.05 = 5%) unless a name says `Wad`, and Aave LTV / liquidation thresholds are basis points as Aave reports them.
 */

export const SECONDS_PER_YEAR = 31_536_000;
const WAD = 10n ** 18n;
const YEAR = BigInt(SECONDS_PER_YEAR);

// ── Rates ────────────────────────────────────────────────────────────

/** Aave's `currentVariableBorrowRate` (RAY, per-second compounded APR) → annual fraction. */
export const rayToApr = (rateRay: bigint): number => Number(rateRay) / 1e27;

/** APR → APY with per-second compounding — what the Aave app shows. */
export const aprToApy = (apr: number): number => Math.pow(1 + apr / SECONDS_PER_YEAR, SECONDS_PER_YEAR) - 1;

/**
 * APR → the simple annualized rate the same debt accrues over `termSeconds`: `(e^{apr·T/Y} − 1)·Y/T`.
 * This is the basis of the swap's floating leg (index growth over the term, annualized simply) and of its fixed
 * rate, so it is the like-for-like comparison with a Kairos fixed rate. It sits between APR and APY.
 */
export const aprToTermRate = (apr: number, termSeconds: number): number => {
  if (termSeconds <= 0) return apr;
  const t = termSeconds / SECONDS_PER_YEAR;
  return Math.expm1(apr * t) / t;
};

// ── Health factor & collateral sizing ────────────────────────────────

export interface AaveAccount {
  /** Existing collateral value (USD). */
  collateralUsd: number;
  /** Existing debt value (USD). */
  debtUsd: number;
  /** Collateral-weighted average liquidation threshold of the existing position (bps). */
  liquidationThresholdBps: number;
  /** Collateral-weighted average LTV of the existing position (bps). */
  ltvBps: number;
}

export const EMPTY_ACCOUNT: AaveAccount = { collateralUsd: 0, debtUsd: 0, liquidationThresholdBps: 0, ltvBps: 0 };

export interface CollateralParams {
  priceUsd: number;
  ltvBps: number;
  liquidationThresholdBps: number;
}

/**
 * Smallest amount of `collateral` (whole tokens) that lets the account take `newDebtUsd` more debt while
 * (a) staying within Aave's LTV (the borrow would revert otherwise) and (b) keeping health factor ≥ `targetHf`.
 * 0 when the existing collateral already covers it.
 */
export const requiredCollateralTokens = (
  account: AaveAccount,
  newDebtUsd: number,
  collateral: CollateralParams,
  targetHf: number,
): number => {
  const debt = account.debtUsd + newDebtUsd;
  if (collateral.priceUsd <= 0 || collateral.liquidationThresholdBps <= 0 || collateral.ltvBps <= 0) return Infinity;
  const existingLt = (account.collateralUsd * account.liquidationThresholdBps) / 10_000;
  const existingLtv = (account.collateralUsd * account.ltvBps) / 10_000;
  const forHf = (targetHf * debt - existingLt) / ((collateral.priceUsd * collateral.liquidationThresholdBps) / 10_000);
  const forLtv = (debt - existingLtv) / ((collateral.priceUsd * collateral.ltvBps) / 10_000);
  return Math.max(0, forHf, forLtv);
};

export interface PositionAfter {
  healthFactor: number;
  /** Debt / collateral value. */
  ltv: number;
  /** Collateral price at which HF reaches 1, holding everything else fixed (undefined if no new collateral). */
  liquidationPriceUsd: number | undefined;
}

/**
 * The account after supplying `collateralTokens` and borrowing `newDebtUsd`.
 *
 * `existingTokens` is what the user already has on Aave of this same asset (counted as collateral): its value is
 * inside `account.collateralUsd`, but it falls with the same price, so the liquidation price must move it together
 * with the new tokens rather than hold it constant.
 */
export const positionAfter = (
  account: AaveAccount,
  newDebtUsd: number,
  collateral: CollateralParams,
  collateralTokens: number,
  existingTokens = 0,
): PositionAfter => {
  const added = collateralTokens * collateral.priceUsd;
  const collateralUsd = account.collateralUsd + added;
  const debt = account.debtUsd + newDebtUsd;
  const lt = collateral.liquidationThresholdBps / 10_000;
  const existingLt = (account.collateralUsd * account.liquidationThresholdBps) / 10_000;
  const healthFactor = debt > 0 ? (existingLt + added * lt) / debt : Infinity;
  // HF = 1 when (other collateral's LT value) + (existing + new tokens of this asset)·p·LT = debt.
  const exposureTokens = existingTokens + collateralTokens;
  const otherLt = Math.max(0, existingLt - existingTokens * collateral.priceUsd * lt);
  const liquidationPriceUsd =
    exposureTokens > 0 && lt > 0 ? Math.max(0, (debt - otherLt) / (exposureTokens * lt)) : undefined;
  return { healthFactor, ltv: collateralUsd > 0 ? debt / collateralUsd : Infinity, liquidationPriceUsd };
};

/** Collateral risk presets: the health factor the suggested collateral targets. */
export const RISK_PRESETS = [
  { id: "conservative", label: "Conservative", targetHf: 2.0 },
  { id: "balanced", label: "Balanced", targetHf: 1.6 },
  { id: "aggressive", label: "Aggressive", targetHf: 1.3 },
] as const;
export type RiskPresetId = (typeof RISK_PRESETS)[number]["id"];

/** Round a token amount UP to `decimals` places as a canonical input string (never under-collateralize). */
export const ceilToDecimalsString = (amount: number, decimals: number): string => {
  if (!Number.isFinite(amount) || amount <= 0) return "0";
  const places = Math.min(decimals, 8);
  const factor = 10 ** places;
  const up = Math.ceil(amount * factor - 1e-9) / factor;
  return up.toFixed(places).replace(/\.?0+$/, "");
};

// ── Swap sizing ──────────────────────────────────────────────────────

/**
 * Swap notional that makes the whole new Aave debt hedged while the user still receives `loan`:
 * the router borrows N, the swap takes at most `maxTotalIn(N)` of it, the rest goes to the user. With
 * `maxTotalIn` ~ linear in N (collateral + bounty + protocol fee all scale with notional), N = loan / (1 − k),
 * k = maxTotalIn / N measured at the previous quote. Rounded up to a whole base unit.
 */
export const hedgedNotional = (loan: bigint, quotedNotional: bigint, quotedMaxTotalIn: bigint): bigint => {
  if (loan <= 0n || quotedNotional <= 0n || quotedMaxTotalIn >= quotedNotional) return loan;
  // N = loan · Nq / (Nq − Mq), ceil.
  const denominator = quotedNotional - quotedMaxTotalIn;
  return (loan * quotedNotional + denominator - 1n) / denominator;
};

/** Accept the quoted notional when re-solving would move it by less than `toleranceBps`. */
export const notionalConverged = (current: bigint, next: bigint, toleranceBps = 5n): boolean => {
  if (current === 0n) return next === 0n;
  const diff = next > current ? next - current : current - next;
  return diff * 10_000n <= current * toleranceBps;
};

// ── Protection band ──────────────────────────────────────────────────

export interface BandInputs {
  /** All-in fixed rate the buyer pays (WAD). */
  swapRateWad: bigint;
  /** Buyer collateral posted (token units, excludes bounty and protocol fee). */
  buyerCollateral: bigint;
  /** LP collateral backing the swap (token units). */
  poolBacking: bigint;
  notional: bigint;
  termSeconds: number;
  liquidationIncentiveWad: bigint;
}

/**
 * The range of Aave's average rate over the term inside which the swap holds to maturity (WAD):
 * - cap:   above it the pool side is liquidated — the user is paid the capped backing early and the loan is
 *          variable for the rest of the term. Pool is liquidatable once floating − fixed accrued ≥ P·(1−i).
 * - floor: below it the buyer side is liquidated — the prefunded collateral (and bounty) is forfeited and the loan
 *          continues at the (low) variable rate. Buyer is liquidatable once fixed − floating accrued ≥ C.
 * Both thresholds are evaluated at maturity, where they are tightest (they widen by T/t earlier in the term).
 */
export const protectionBand = (b: BandInputs): { capWad: bigint; floorWad: bigint } | undefined => {
  if (b.notional <= 0n || b.termSeconds <= 0) return undefined;
  const nt = b.notional * BigInt(b.termSeconds);
  const capWad = b.swapRateWad + (b.poolBacking * (WAD - b.liquidationIncentiveWad) * YEAR) / nt;
  const floorWad = b.swapRateWad - (b.buyerCollateral * WAD * YEAR) / nt;
  return { capWad, floorWad };
};

// ── Portfolio pairing ────────────────────────────────────────────────

export interface HedgeSwap {
  notional: bigint;
  swapRateWad: bigint;
  expiry: number;
}

/**
 * How much of an Aave debt the open swaps fix, and at what blended rate. Coverage is in bps (can exceed
 * 10,000 when the debt was repaid but the swap is still open).
 */
export const hedgeCoverage = (debt: bigint, swaps: HedgeSwap[]) => {
  const hedged = swaps.reduce((s, x) => s + x.notional, 0n);
  const blendedRateWad = hedged > 0n ? swaps.reduce((s, x) => s + x.notional * x.swapRateWad, 0n) / hedged : undefined;
  const coverageBps = debt > 0n ? Number((hedged * 10_000n) / debt) : hedged > 0n ? Infinity : 0;
  const nextExpiry = swaps.length ? Math.min(...swaps.map(s => s.expiry)) : undefined;
  const uncovered = debt > hedged ? debt - hedged : 0n;
  return { hedged, blendedRateWad, coverageBps, nextExpiry, uncovered };
};

/**
 * Effective borrow rate: hedged part at its fixed rate, the rest at the variable rate (both annual fractions).
 * Capped at 100% coverage — over-hedged notional doesn't lower the loan's cost.
 */
export const effectiveRate = (debt: bigint, hedged: bigint, fixedRate: number, variableRate: number): number => {
  if (debt <= 0n) return variableRate;
  const share = Math.min(1, Number(hedged) / Number(debt));
  return share * fixedRate + (1 - share) * variableRate;
};

/** Health factor after borrowing `newDebtUsd` more against the existing collateral only. */
export const healthFactorWithNewDebt = (account: AaveAccount, newDebtUsd: number): number => {
  const debt = account.debtUsd + newDebtUsd;
  return debt > 0 ? (account.collateralUsd * account.liquidationThresholdBps) / 10_000 / debt : Infinity;
};
