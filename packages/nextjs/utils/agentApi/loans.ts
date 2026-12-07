/**
 * Pure logic for fixed-rate Aave loans in the public agent API (`/api/public/loan-options`, `loan-quote`,
 * `build-loan`): the notional solve, loan amounts, health-factor floor and collateral lookup. It reuses the
 * app's own math (utils/aave/math.ts) so an agent's loan is sized exactly like one opened at /borrow.
 * No RPC, React or Next: unit-tested by `pnpm test:agent-api`.
 */
import { COLLATERAL_OPTIONS, type CollateralOption } from "../aave/addresses";
import {
  type AaveAccount,
  type CollateralParams,
  healthFactorWithNewDebt,
  hedgedNotional,
  notionalConverged,
  positionAfter,
} from "../aave/math";

/** Loan terms below this are not offered (the 1d markets are rate-signal markets). Mirrors utils/fixedRateLoan/markets. */
export const MIN_LOAN_TERM_SECONDS = 7 * 24 * 60 * 60;
/** The router call's deadline window, as in the app (utils/fixedRateLoan/open.ts). */
export const LOAN_DEADLINE_SECONDS = 30 * 60;
/** Re-solves per quote: it lands in one or two; the cap stops a non-linear fee curve from looping. */
export const MAX_SOLVES = 4;
/** Below this projected health factor the quote warns (the app's most aggressive preset is 1.3). */
export const LOW_HEALTH_FACTOR = 1.3;

export type LoanMode = "new" | "hedge";

/**
 * Solve the swap notional so the whole new Aave debt is hedged (utils/fixedRateLoan/quote.ts, server-side).
 * `priceMaxTotalIn(n)` returns the swap's maxTotalIn at notional n, or null when it can't be priced.
 *   new loan: the router borrows N, the swap takes ≤ maxTotalIn(N), the user receives ≥ target.
 *   hedge:    the existing debt is `target`; the swap's cost is borrowed too, so N covers debt + that cost.
 * Either way N = target / (1 − maxTotalIn/N), found by fixed-point iteration.
 */
export const solveHedgedNotional = async (
  target: bigint,
  priceMaxTotalIn: (notional: bigint) => Promise<bigint | null>,
): Promise<{ notional: bigint; maxTotalIn: bigint; solves: number } | null> => {
  let notional = target;
  for (let solves = 0; ; solves++) {
    const maxTotalIn = await priceMaxTotalIn(notional);
    if (maxTotalIn === null) return null;
    const next = hedgedNotional(target, notional, maxTotalIn);
    if (notionalConverged(notional, next) || solves >= MAX_SOLVES) return { notional, maxTotalIn, solves };
    notional = next;
  }
};

/**
 * What the router borrows and what the user ends up with.
 *   new:   borrowAmount = notional (the whole new debt); received = notional − totalIn.
 *   hedge: borrowAmount = maxTotalIn (just the swap's cost); received = the slack maxTotalIn − totalIn.
 */
export const loanAmounts = (mode: LoanMode, notional: bigint, maxTotalIn: bigint, totalIn: bigint) => {
  const borrowAmount = mode === "new" ? notional : maxTotalIn;
  return { borrowAmount, expectedReceived: borrowAmount > totalIn ? borrowAmount - totalIn : 0n };
};

/**
 * The router's minHealthFactor (WAD): 97% of the projected health factor, floored at 1.01 and capped at 50,
 * as the app sets it (app/borrow, LockRateModal). It guards against prices moving before the transaction.
 */
export const minHealthFactorWad = (projectedHealthFactor: number): bigint => {
  if (!Number.isFinite(projectedHealthFactor)) return 10n ** 18n;
  const hf = Math.max(1.01, Math.min(projectedHealthFactor, 50) * 0.97);
  return BigInt(Math.floor(hf * 1e4)) * 10n ** 14n;
};

/**
 * The Aave account after supplying `collateralTokens` of `collateral` (if any) and borrowing `borrowUsd`.
 * `existingTokens` is what the account already supplies of that same asset (moves the liquidation price).
 */
export const projectAccount = (
  account: AaveAccount,
  borrowUsd: number,
  collateral: CollateralParams | null,
  collateralTokens: number,
  existingTokens: number,
) => {
  if (!collateral) {
    return { healthFactor: healthFactorWithNewDebt(account, borrowUsd), liquidationPriceUsd: undefined };
  }
  return positionAfter(account, borrowUsd, collateral, collateralTokens, existingTokens);
};

/** A collateral option by symbol (case-insensitive), e.g. "ETH" (sent natively), "WETH", "wstETH", "WBTC", "cbBTC". */
export const findCollateral = (chainId: number, symbol: string): CollateralOption | undefined =>
  (COLLATERAL_OPTIONS[chainId] ?? []).find(o => o.symbol.toLowerCase() === symbol.toLowerCase());

export const collateralSymbols = (chainId: number) => (COLLATERAL_OPTIONS[chainId] ?? []).map(o => o.symbol);

/** Health factor as JSON: Infinity (no debt) becomes null, otherwise rounded to 4 decimals. */
export const hfJson = (hf: number) => (Number.isFinite(hf) ? Math.round(hf * 1e4) / 1e4 : null);

/** What to do about the reverts a loan simulation can hit (router errors, then buySwap's). */
const LOAN_REVERT_HINTS: Record<string, string> = {
  Expired: "The deadline passed. Re-build.",
  InsufficientCreditDelegation: "The router can't borrow for you yet: send the approveDelegation transaction first.",
  InsufficientCollateralAllowance: "The router can't pull the collateral yet: send the approve transaction first.",
  HealthFactorTooLow:
    "Prices moved and the Aave health factor would end below minHealthFactor. Re-quote, add collateral or borrow less.",
  UnsupportedRateSource: "This market's floating leg isn't the Aave borrow index the router allows for this asset.",
  InvalidNativeCollateral: "Native ETH must be sent as exactly collateralAmount with WETH as the collateral asset.",
  CollateralIsBorrowAsset: "The collateral can't be the asset being borrowed.",
  E510: "The fixed rate moved past rateBound. Re-quote and re-build.",
  E513: "The swap's cost moved past maxTotalIn. Re-quote and re-build.",
  E508: "Not enough market liquidity for this size. Borrow less or pick another term.",
  E503: "The loan is too small for this market's minimum.",
  E423: "The market's per-window buy budget is used up. Retry later or borrow less.",
};

export const explainLoanRevert = (errorName: string | null): { code: string; message: string } => {
  const code = errorName ?? "REVERT";
  return {
    code,
    message:
      LOAN_REVERT_HINTS[code] ??
      `The loan transaction would revert (${code}). Aave may refuse the borrow or supply; re-quote with the account to check health and LTV.`,
  };
};
