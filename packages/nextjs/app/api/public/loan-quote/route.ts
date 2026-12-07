import { NextRequest } from "next/server";
import { apiError, ok, parseChainId, throttle } from "~~/utils/agentApi/http";
import { isLoanError, parseLoanRequest, quoteLoan } from "~~/utils/agentApi/loanQuote";
import { getIntegratorContracts, latestBlock } from "~~/utils/agentApi/reads";

/**
 * GET /api/public/loan-quote?asset=USDC&amount=10000&termDays=30[&mode=new|hedge][&collateral=ETH&collateralAmount=5]
 *   [&account=0x…][&rateSlippageBps=10][&totalInSlippageBps=50][&chainId=1]
 *
 * Prices a fixed-rate Aave V3 loan: the fixed rate, the swap notional solved so the whole new debt is hedged,
 * what is borrowed and received, the protection band, and (with an account, or collateral for a new loan) the
 * Aave health factor after. `mode=hedge` fixes the rate on existing Aave debt instead, so its health figures
 * need the account. No transactions: see build-loan.
 * Not screened (read-only); build-loan is.
 */
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const limited = throttle(request);
  if (limited) return limited;
  const chainId = parseChainId(request);
  if (typeof chainId !== "number") return chainId;
  if (!getIntegratorContracts(chainId).AaveFixedRateLoanRouter) {
    return apiError(400, "LOANS_NOT_ON_CHAIN", "Fixed-rate loans are only offered on Ethereum mainnet (chainId 1).");
  }
  const req = parseLoanRequest(chainId, request.nextUrl.searchParams);
  if (isLoanError(req)) return apiError(req.status, req.code, req.message);

  try {
    const blockNumber = await latestBlock(chainId);
    const quote = await quoteLoan(chainId, req, blockNumber);
    if (isLoanError(quote)) return apiError(quote.status, quote.code, quote.message, undefined, quote.extra);
    return ok({ version: 1, chainId, blockNumber: blockNumber.toString(), ...quote.json }, 5);
  } catch (err) {
    console.error("[api/public/loan-quote]", err);
    return apiError(502, "UPSTREAM_RPC", "Could not price the loan from the chain. Retry shortly.");
  }
}
