import { NextRequest } from "next/server";
import { ok, parseChainId } from "~~/utils/agentApi/http";
import { getIntegratorContracts } from "~~/utils/agentApi/reads";

/**
 * GET /api/public/contracts?chainId=1 — addresses and full JSON ABIs of the contracts an integrator calls,
 * straight from the deployment records the app itself uses. With these an agent can do everything over
 * plain RPC (eth_call for reads, signed transactions for actions) and never needs this API again.
 * Static per deploy, so no RPC and no throttle.
 */
export const dynamic = "force-dynamic";

const ROLES: Record<string, string> = {
  SwapCore:
    "Protocol entry point (SwapStore proxy). buySwap, exitSwapEarly, makePayment, liquidateSwap, LP supply/withdraw. Approve tokens to this address.",
  Views:
    "Read-only quoting: calculateSwapRate, previewUtilizationFee, getBaseRate, getCalculatedAvailableLiquidity, viewMarkets, viewSwap.",
  Utils: "Library with public views: getOracleRate (current floating rate), getRiskPremiumOracleRate.",
  SwapFormulas: "Pure math: calculateBuyerCollateral, calculateLPCollateral.",
  Admin: "Protocol fee config: PROTOCOL_FEE_RATE.",
  AaveFixedRateLoanRouter:
    "One-tx fixed-rate Aave V3 loan: supply collateral, borrow variable, buy the matching BUY_FIXED swap (mainnet).",
  SwapPositionWrapper: "Optional ERC-721 wrapper that makes swap positions transferable NFTs.",
};

export function GET(request: NextRequest) {
  const chainId = parseChainId(request);
  if (typeof chainId !== "number") return chainId;
  const contracts = getIntegratorContracts(chainId);
  return ok(
    {
      version: 1,
      chainId,
      contracts: Object.fromEntries(
        Object.entries(contracts).map(([name, c]) => [name, { address: c.address, role: ROLES[name], abi: c.abi }]),
      ),
    },
    3600,
  );
}
