import { NextRequest } from "next/server";
import { type Address, encodeFunctionData, erc20Abi, zeroAddress } from "viem";
import { AAVE_DEBT_TOKEN_ABI, COLLATERAL_AUTH, FIXED_RATE_LOAN_ROUTER_ABI } from "~~/utils/aave/abis";
import { apiError, ok, parseChainId, throttle, throttleScreening } from "~~/utils/agentApi/http";
import { isLoanError, parseLoanRequest, quoteLoan } from "~~/utils/agentApi/loanQuote";
import { LOAN_DEADLINE_SECONDS, explainLoanRevert, minHealthFactorWad } from "~~/utils/agentApi/loans";
import { approvalAmounts } from "~~/utils/agentApi/quote";
import { blockTimestamp, getIntegratorContracts, latestBlock, simulateLoan } from "~~/utils/agentApi/reads";
import { screenAgentAccount } from "~~/utils/agentApi/screening";
import { requiresApproveReset } from "~~/utils/approveReset";

/**
 * GET /api/public/build-loan — same parameters as loan-quote, with `account` required.
 *
 * The unsigned transactions that open a fixed-rate Aave V3 loan for `account`, in order:
 *   1. ERC-20 approve of the collateral to the router (only if needed; none for native ETH),
 *   2. approveDelegation on Aave's variable debt token so the router may borrow in the account's name
 *      (only if needed),
 *   3. AaveFixedRateLoanRouter.openFixedRateLoan: supply collateral, borrow, buy the matching BUY_FIXED swap.
 * Authorization is by on-chain approvals, not EIP-712 signatures, so it works for any wallet (the router
 * accepts empty signatures and checks the allowances). minHealthFactor is 97% of the projected Aave health
 * factor (floored at 1.01), as in the app. The router call is simulated when no approval is pending.
 *
 * TRM-screened: it opens a position, like /api/public/quote with an account.
 */
export const dynamic = "force-dynamic";

const EMPTY_DELEGATION_SIG = { deadline: 0n, signature: "0x" as const };
const EMPTY_COLLATERAL_SIG = { kind: COLLATERAL_AUTH.Allowance, nonce: 0n, deadline: 0n, signature: "0x" as const };

export async function GET(request: NextRequest) {
  const limited = throttle(request);
  if (limited) return limited;
  const chainId = parseChainId(request);
  if (typeof chainId !== "number") return chainId;
  const router = getIntegratorContracts(chainId).AaveFixedRateLoanRouter;
  if (!router)
    return apiError(400, "LOANS_NOT_ON_CHAIN", "Fixed-rate loans are only offered on Ethereum mainnet (chainId 1).");
  const req = parseLoanRequest(chainId, request.nextUrl.searchParams);
  if (isLoanError(req)) return apiError(req.status, req.code, req.message);
  if (!req.account) return apiError(400, "BAD_ACCOUNT", "account is required: the wallet that will borrow and sign.");
  const account = req.account;

  const limitedScreening = throttleScreening(request);
  if (limitedScreening) return limitedScreening;
  const screening = await screenAgentAccount(account);
  if (screening.status === "blocked") {
    return apiError(
      403,
      "ACCOUNT_BLOCKED",
      "This account is not eligible to use KairosSwap. See https://kairosswap.com/terms.",
    );
  }
  if (screening.status === "unavailable") {
    return apiError(503, "SCREENING_UNAVAILABLE", "Could not screen this account. Retry shortly.");
  }

  try {
    const blockNumber = await latestBlock(chainId);
    const [quote, now] = await Promise.all([
      quoteLoan(chainId, req, blockNumber),
      blockTimestamp(chainId, blockNumber),
    ]);
    if (isLoanError(quote)) return apiError(quote.status, quote.code, quote.message, undefined, quote.extra);
    const blocking = quote.warnings.filter(w => w.blocking);
    if (blocking.length > 0) {
      return apiError(409, "NOT_EXECUTABLE", "This loan would fail or is unsafe as requested.", undefined, {
        warnings: blocking,
      });
    }
    if (quote.projectedHealthFactor === null || !quote.aave.account) {
      return apiError(502, "UPSTREAM_RPC", "Could not read the account's Aave position. Retry shortly.");
    }

    const { aave, market, price, borrowAmount, collateralRaw, notional } = quote;
    const acct = quote.aave.account;
    const symbol = market.token.symbol;
    const native = req.collateral?.auth === "native";
    const steps: Record<string, unknown>[] = [];

    // 1. Collateral approval (ERC-20 collateral only).
    if (req.collateral && !native && collateralRaw > 0n) {
      const token = req.collateral.asset;
      for (const amount of approvalAmounts({
        required: collateralRaw,
        currentAllowance: acct.collateralAllowance ?? 0n,
        needsReset: requiresApproveReset(chainId, token),
      })) {
        steps.push({
          description:
            amount === 0n
              ? `Reset the ${req.collateral.symbol} allowance to 0 first: this token rejects raising a non-zero allowance.`
              : `Approve ${req.collateral.symbol} to the loan router so it can supply your collateral to Aave.`,
          to: token,
          function: "approve(address spender, uint256 amount)",
          args: { spender: router.address, amount: amount.toString() },
          value: "0",
          data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [router.address, amount] }),
        });
      }
    }

    // 2. Credit delegation: lets the router borrow `borrowAmount` in the account's name (and only for it).
    if (acct.borrowAllowance < borrowAmount) {
      steps.push({
        description: `Allow the loan router to borrow ${symbol} on Aave in your name (credit delegation), up to borrowAmount.`,
        to: aave.borrow.variableDebtToken,
        function: "approveDelegation(address delegatee, uint256 amount)",
        args: { delegatee: router.address, amount: borrowAmount.toString() },
        value: "0",
        data: encodeFunctionData({
          abi: AAVE_DEBT_TOKEN_ABI,
          functionName: "approveDelegation",
          args: [router.address, borrowAmount],
        }),
      });
    }

    // 3. The loan itself.
    const minHealthFactor = minHealthFactorWad(quote.projectedHealthFactor);
    const params = {
      collateralAsset: (req.collateral?.asset ?? zeroAddress) as Address,
      collateralAmount: collateralRaw,
      borrowAsset: market.struct.swapToken,
      borrowAmount,
      marketId: market.id,
      notional,
      rateBound: price.bounds.rateBound,
      maxTotalIn: price.bounds.maxTotalIn,
      minHealthFactor,
      deadline: now + BigInt(LOAN_DEADLINE_SECONDS),
    };
    const args = [params, EMPTY_DELEGATION_SIG, EMPTY_COLLATERAL_SIG] as const;
    const value = native ? collateralRaw : 0n;

    // The router call can only be simulated once the approvals above have landed.
    const pending = steps.length > 0;
    if (!pending) {
      const sim = await simulateLoan(chainId, args, value, account, blockNumber);
      if (!sim.ok) {
        const { code, message } = explainLoanRevert(sim.errorName);
        return apiError(409, code, message);
      }
    }
    steps.push({
      description: `Open the loan: ${req.collateral ? "supply collateral, " : ""}borrow ${symbol} on Aave and fix its rate with a ${req.termDays}-day Kairos swap.`,
      to: router.address,
      function:
        "openFixedRateLoan((address collateralAsset, uint256 collateralAmount, address borrowAsset, uint256 borrowAmount, bytes32 marketId, uint256 notional, int256 rateBound, uint256 maxTotalIn, uint256 minHealthFactor, uint256 deadline) p, (uint256 deadline, bytes signature) delegationSig, (uint8 kind, uint256 nonce, uint256 deadline, bytes signature) collateralSig)",
      args: {
        p: Object.fromEntries(Object.entries(params).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])),
        delegationSig: { deadline: "0", signature: "0x" },
        collateralSig: { kind: COLLATERAL_AUTH.Allowance, nonce: "0", deadline: "0", signature: "0x" },
      },
      value: value.toString(),
      data: encodeFunctionData({ abi: FIXED_RATE_LOAN_ROUTER_ABI, functionName: "openFixedRateLoan", args }),
    });

    return ok(
      {
        version: 1,
        chainId,
        blockNumber: blockNumber.toString(),
        ...quote.json,
        minHealthFactor: (Number(minHealthFactor) / 1e18).toFixed(4),
        deadline: Number(params.deadline),
        // False while approvals are pending: after they confirm, call build-loan again for a simulated call.
        simulated: !pending,
        transactions: steps.map((tx, i) => ({ step: i + 1, ...tx })),
        howToSend:
          "Send each transaction in step order from `account` (to, data, value). Wait for each to confirm. " +
          `The loan call expires at \`deadline\` (${LOAN_DEADLINE_SECONDS / 60} minutes); if it does, or prices move, build again.`,
      },
      5,
    );
  } catch (err) {
    console.error("[api/public/build-loan]", err);
    return apiError(502, "UPSTREAM_RPC", "Could not build the loan from chain state. Retry shortly.");
  }
}
