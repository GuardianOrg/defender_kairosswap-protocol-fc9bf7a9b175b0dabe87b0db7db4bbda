/**
 * Server core shared by /api/public/loan-quote and /api/public/build-loan: parse the request, find the loan
 * market, solve the swap notional so the whole new Aave debt is hedged, and project the Aave position. Every
 * swap figure comes from priceSwap (the same pricing as /api/public/quote) and every Aave figure from one
 * block of Aave V3 reads, so a build is exactly what was quoted.
 */
import {
  LOW_HEALTH_FACTOR,
  type LoanMode,
  collateralSymbols,
  findCollateral,
  hfJson,
  loanAmounts,
  projectAccount,
  solveHedgedNotional,
} from "./loans";
import { type SwapPrice, priceSwap } from "./pricing";
import {
  DEFAULT_SLIPPAGE_BPS,
  MAX_SLIPPAGE_BPS,
  type SlippageBps,
  amountField,
  parseTokenAmount,
  wadField,
} from "./quote";
import {
  type AaveLoanState,
  type AgentChainId,
  type MarketSnapshot,
  readAaveLoanState,
  readLoanMarkets,
} from "./reads";
import { type Address, encodeFunctionData, isAddress, parseAbi } from "viem";
import { AAVE_V3, type CollateralOption } from "~~/utils/aave/addresses";
import { type CollateralParams, RISK_PRESETS, protectionBand, requiredCollateralTokens } from "~~/utils/aave/math";

export interface LoanRequest {
  asset: string;
  amount: string;
  termDays: number;
  mode: LoanMode;
  collateral: CollateralOption | null;
  collateralAmount: string | null;
  account: Address | null;
  slippage: SlippageBps;
}

export type LoanError = { status: number; code: string; message: string; extra?: Record<string, unknown> };

/** Validate query params into a LoanRequest, or the 400 to return. */
export const parseLoanRequest = (chainId: number, params: URLSearchParams): LoanRequest | LoanError => {
  const bad = (code: string, message: string): LoanError => ({ status: 400, code, message });
  const asset = params.get("asset") ?? "";
  if (!asset) return bad("BAD_ASSET", 'asset is required: a symbol such as "USDC", or the token address.');
  const amount = params.get("amount") ?? "";
  if (!/^\d+(\.\d+)?$/.test(amount) || Number(amount) <= 0) {
    return bad("BAD_AMOUNT", 'amount must be a positive number of whole tokens, e.g. "10000".');
  }
  const termDays = Number(params.get("termDays"));
  if (!Number.isInteger(termDays) || termDays <= 0) return bad("BAD_TERM", "termDays must be a whole number of days.");
  const mode = (params.get("mode") ?? "new") as LoanMode;
  if (mode !== "new" && mode !== "hedge") return bad("BAD_MODE", 'mode must be "new" or "hedge".');

  const collateralSymbol = params.get("collateral");
  const collateral = collateralSymbol ? findCollateral(chainId, collateralSymbol) : null;
  if (collateralSymbol && !collateral) {
    return bad("BAD_COLLATERAL", `collateral must be one of: ${collateralSymbols(chainId).join(", ")}.`);
  }
  const collateralAmount = params.get("collateralAmount");
  if (collateral && (!collateralAmount || !/^\d+(\.\d+)?$/.test(collateralAmount) || Number(collateralAmount) <= 0)) {
    return bad("BAD_COLLATERAL_AMOUNT", "collateralAmount (whole tokens) is required with collateral.");
  }
  if (!collateral && collateralAmount) return bad("BAD_COLLATERAL", "collateralAmount needs collateral.");

  const account = params.get("account");
  if (account !== null && !isAddress(account)) return bad("BAD_ACCOUNT", "account must be an address.");

  const slippage = { ...DEFAULT_SLIPPAGE_BPS };
  for (const [param, key] of [
    ["rateSlippageBps", "rate"],
    ["totalInSlippageBps", "totalIn"],
  ] as const) {
    const raw = params.get(param);
    if (raw === null) continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > MAX_SLIPPAGE_BPS)
      return bad("BAD_SLIPPAGE", `${param} must be 0-${MAX_SLIPPAGE_BPS}.`);
    slippage[key] = n;
  }
  return {
    asset,
    amount,
    termDays,
    mode,
    collateral: collateral ?? null,
    collateralAmount: collateral ? collateralAmount : null,
    account: (account as Address | null) ?? null,
    slippage,
  };
};

export interface LoanQuote {
  market: MarketSnapshot;
  request: LoanRequest;
  target: bigint;
  notional: bigint;
  price: Extract<SwapPrice, { ok: true }>;
  borrowAmount: bigint;
  expectedReceived: bigint;
  collateralRaw: bigint;
  aave: AaveLoanState;
  projectedHealthFactor: number | null;
  /** Problems that make the loan fail or unsafe: build-loan refuses while any `blocking` one is present. */
  warnings: { code: string; message: string; blocking: boolean; transaction?: Record<string, unknown> }[];
  json: Record<string, unknown>;
}

export const quoteLoan = async (
  chainId: AgentChainId,
  req: LoanRequest,
  blockNumber: bigint,
): Promise<LoanQuote | LoanError> => {
  const markets = await readLoanMarkets(chainId, blockNumber);
  const wanted = req.asset.toLowerCase();
  const byAsset = markets.filter(m =>
    isAddress(req.asset) ? m.struct.swapToken.toLowerCase() === wanted : m.token.symbol.toLowerCase() === wanted,
  );
  const market = byAsset.find(m => m.struct.swapTerm === req.termDays * 86_400);
  if (!market) {
    return {
      status: 404,
      code: "LOAN_MARKET_NOT_FOUND",
      message: "No fixed-rate loan market for that asset and term. See loan-options for what is offered.",
      extra: { available: markets.map(m => ({ asset: m.token.symbol, termDays: m.struct.swapTerm / 86_400 })) },
    };
  }

  const { decimals, symbol } = market.token;
  const target = parseTokenAmount(req.amount, decimals);
  if (target === null)
    return { status: 400, code: "BAD_AMOUNT", message: `amount has more than ${decimals} decimals.` };
  const collateralRaw = req.collateral ? parseTokenAmount(req.collateralAmount!, req.collateral.decimals) : 0n;
  if (collateralRaw === null) {
    return {
      status: 400,
      code: "BAD_COLLATERAL_AMOUNT",
      message: `collateralAmount has more than ${req.collateral!.decimals} decimals.`,
    };
  }

  // Solve N so the whole new debt is hedged; keep each pricing so the final one is reused, not re-read.
  const priced = new Map<bigint, SwapPrice>();
  const solved = await solveHedgedNotional(target, async n => {
    const p = await priceSwap(chainId, market, n, req.slippage, blockNumber);
    priced.set(n, p);
    return p.ok ? p.bounds.maxTotalIn : null;
  });
  const price = solved && priced.get(solved.notional);
  if (!solved || !price?.ok) {
    return {
      status: 503,
      code: "ORACLE_UNAVAILABLE",
      message: "A rate oracle for this market is not returning a valid rate. Retry later.",
    };
  }
  const { notional } = solved;
  const { borrowAmount, expectedReceived } = loanAmounts(
    req.mode,
    notional,
    price.bounds.maxTotalIn,
    price.totals.totalIn,
  );

  const aave = await readAaveLoanState(
    chainId,
    { borrowAsset: market.struct.swapToken, collateral: req.collateral, account: req.account },
    blockNumber,
  );
  if (!aave) return { status: 502, code: "UPSTREAM_RPC", message: "Could not read Aave state. Retry shortly." };

  // Aave projection.
  const collateralParams: CollateralParams | null = aave.collateral
    ? {
        priceUsd: aave.collateral.priceUsd,
        ltvBps: aave.collateral.ltvBps,
        liquidationThresholdBps: aave.collateral.liquidationThresholdBps,
      }
    : null;
  // Aave turns collateral on automatically only on an account's first supply of a reserve. If the account
  // already supplies this asset with collateral off, the router's supply leaves it off: the new tokens add
  // nothing to health or borrowing power, so they are left out of the projection and the LTV check.
  const collateralDisabled = !!aave.account?.collateralSuppliedButDisabled;
  const countedCollateral = collateralDisabled ? null : collateralParams;
  const collateralTokens = req.collateral ? Number(req.collateralAmount) : 0;
  const borrowUsd = (Number(borrowAmount) / 10 ** decimals) * aave.borrow.priceUsd;
  const accountNow = aave.account?.aave ?? { collateralUsd: 0, debtUsd: 0, liquidationThresholdBps: 0, ltvBps: 0 };
  // Without an account, only a new loan can be projected, as a fresh position. A hedge fixes debt that
  // already sits on the account, so projecting it debt-free would understate the risk: its health figures
  // stay null (and the LTV check is skipped) until the account is given.
  const canProject = !!aave.account || (!!collateralParams && req.mode === "new");
  const projected = canProject
    ? projectAccount(
        accountNow,
        borrowUsd,
        countedCollateral,
        collateralTokens,
        aave.account?.existingCollateralTokens ?? 0,
      )
    : null;

  const warnings: LoanQuote["warnings"] = price.warnings.map(w => ({ ...w, blocking: true }));
  // Same guard as the app (/borrow, LockRateModal): E-mode changes borrowable assets and collateral
  // parameters, which neither the projection nor the router flow accounts for.
  if (aave.account && aave.account.eModeCategory > 0) {
    warnings.push({
      code: "EMODE_NOT_SUPPORTED",
      message: `This account uses Aave E-mode (category ${aave.account.eModeCategory}), which isn't supported for fixed-rate loans yet. Use an account outside E-mode.`,
      blocking: true,
    });
  }
  if (collateralDisabled && aave.collateral) {
    const reserve = aave.collateral.asset;
    warnings.push({
      code: "COLLATERAL_NOT_ENABLED",
      message:
        `This account already supplies ${aave.collateral.symbol} on Aave with collateral use turned off, so ` +
        "supplying more would not back the loan. Send the enclosed setUserUseReserveAsCollateral transaction " +
        "to turn it on, then quote again.",
      blocking: true,
      transaction: {
        to: AAVE_V3[chainId]!.pool,
        function: "setUserUseReserveAsCollateral(address asset, bool useAsCollateral)",
        args: { asset: reserve, useAsCollateral: true },
        value: "0",
        data: encodeFunctionData({
          abi: parseAbi(["function setUserUseReserveAsCollateral(address asset, bool useAsCollateral)"]),
          functionName: "setUserUseReserveAsCollateral",
          args: [reserve, true],
        }),
      },
    });
  }
  if (!aave.borrow.isActive || aave.borrow.isFrozen || !aave.borrow.borrowingEnabled) {
    warnings.push({
      code: "AAVE_BORROW_UNAVAILABLE",
      message: `Aave is not lending ${symbol} right now (reserve inactive, frozen or borrowing disabled).`,
      blocking: true,
    });
  }
  if (aave.collateral && !aave.collateral.usableAsCollateral) {
    warnings.push({
      code: "COLLATERAL_UNAVAILABLE",
      message: `${aave.collateral.symbol} can't be supplied as Aave collateral right now.`,
      blocking: true,
    });
  }
  if (projected && Number.isFinite(projected.healthFactor)) {
    if (projected.healthFactor < 1.01) {
      warnings.push({
        code: "HEALTH_FACTOR_TOO_LOW",
        message: "The Aave health factor after this loan would be below 1.01: add collateral or borrow less.",
        blocking: true,
      });
    } else if (projected.healthFactor < LOW_HEALTH_FACTOR) {
      warnings.push({
        code: "LOW_HEALTH_FACTOR",
        message: `The Aave health factor after this loan would be under ${LOW_HEALTH_FACTOR}: a small price move could get the Aave position liquidated.`,
        blocking: false,
      });
    }
  }
  // Aave refuses a borrow that takes debt past the LTV limit (a stricter line than health factor 1).
  if (canProject) {
    const addedLtvUsd = countedCollateral
      ? (collateralTokens * countedCollateral.priceUsd * countedCollateral.ltvBps) / 10_000
      : 0;
    const maxDebtUsd = (accountNow.collateralUsd * accountNow.ltvBps) / 10_000 + addedLtvUsd;
    if (accountNow.debtUsd + borrowUsd > maxDebtUsd) {
      warnings.push({
        code: "EXCEEDS_LTV",
        message: "This borrow exceeds what Aave lets the collateral support (LTV): add collateral or borrow less.",
        blocking: true,
      });
    }
  }
  const balance = aave.account?.collateralBalance;
  if (req.collateral && balance !== null && balance !== undefined && balance < collateralRaw) {
    warnings.push({
      code: "INSUFFICIENT_COLLATERAL_BALANCE",
      message: `The account holds less ${req.collateral.symbol} than collateralAmount.`,
      blocking: true,
    });
  }

  const band = protectionBand({
    swapRateWad: price.swapRate,
    buyerCollateral: price.buyerCollateral,
    poolBacking: price.maxGain,
    notional,
    termSeconds: market.struct.swapTerm,
    liquidationIncentiveWad: market.struct.liquidationIncentive,
  });
  const amt = (v: bigint) => amountField(v, decimals);

  const suggestions =
    req.mode === "new" && collateralParams
      ? RISK_PRESETS.map(p => ({
          preset: p.id,
          targetHealthFactor: p.targetHf,
          collateralTokens: Number(
            requiredCollateralTokens(accountNow, borrowUsd, collateralParams, p.targetHf).toFixed(8),
          ),
        }))
      : undefined;

  const json = {
    market: { marketId: market.id, asset: symbol, assetAddress: market.struct.swapToken, termDays: req.termDays },
    mode: req.mode,
    // new: what you asked to receive. hedge: the existing debt being fixed.
    amount: amt(target),
    fixedRate: wadField(price.swapRate),
    aaveVariableApr: wadField(aave.borrow.variableAprWad),
    swap: {
      notional: amt(notional),
      totalIn: amt(price.totals.totalIn),
      maxTotalIn: amt(price.bounds.maxTotalIn),
      rateBound: wadField(price.bounds.rateBound),
    },
    borrowAmount: amt(borrowAmount),
    expectedReceived: amt(expectedReceived),
    // The fixed rate holds to maturity while Aave's average variable rate over the term stays inside this
    // band. Above the cap the swap closes early paying its capped gain; below the floor its collateral is
    // forfeited. Either way the loan carries on at Aave's variable rate.
    protectionBand: band ? { cap: wadField(band.capWad), floor: wadField(band.floorWad) } : null,
    aave: {
      // Aave reports type(uint256).max for an account with no debt; that is "no health factor", not a number.
      healthFactorNow:
        aave.account && aave.account.aave.debtUsd > 0 ? hfJson(Number(aave.account.aave.healthFactorWad) / 1e18) : null,
      healthFactorAfter: projected ? hfJson(projected.healthFactor) : null,
      liquidationPriceUsd: projected?.liquidationPriceUsd ?? null,
      collateral: aave.collateral
        ? {
            symbol: aave.collateral.symbol,
            amount: req.collateralAmount,
            priceUsd: aave.collateral.priceUsd,
            liquidationThresholdPercent: aave.collateral.liquidationThresholdBps / 100,
          }
        : null,
      suggestedCollateral: suggestions,
    },
    executable: !warnings.some(w => w.blocking),
    warnings,
    slippageBps: { rate: req.slippage.rate, totalIn: req.slippage.totalIn },
    terms: "Use is subject to https://kairosswap.com/terms, including its restricted-jurisdiction rules.",
  };

  return {
    market,
    request: req,
    target,
    notional,
    price,
    borrowAmount,
    expectedReceived,
    collateralRaw,
    aave,
    projectedHealthFactor: projected?.healthFactor ?? null,
    warnings,
    json,
  };
};

export const isLoanError = (v: unknown): v is LoanError =>
  typeof v === "object" && v !== null && "code" in v && "status" in v;
