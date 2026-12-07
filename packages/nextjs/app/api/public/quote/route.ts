import { NextRequest } from "next/server";
import { type Address, encodeFunctionData, erc20Abi, isAddress } from "viem";
import { apiError, ok, parseChainId, throttle, throttleScreening } from "~~/utils/agentApi/http";
import { priceSwap } from "~~/utils/agentApi/pricing";
import {
  DEFAULT_SLIPPAGE_BPS,
  MAX_SLIPPAGE_BPS,
  type SlippageBps,
  amountField,
  approvalAmounts,
  isMarketId,
  parseTokenAmount,
  wadField,
} from "~~/utils/agentApi/quote";
import {
  getIntegratorContracts,
  latestBlock,
  listingStatus,
  marketJson,
  readAllowance,
  readMarketSnapshots,
} from "~~/utils/agentApi/reads";
import { screenAgentAccount } from "~~/utils/agentApi/screening";
import { requiresApproveReset } from "~~/utils/approveReset";

/**
 * GET /api/public/quote?marketId=0x…&notional=2500[&account=0x…][&chainId=1][&rateSlippageBps=10]
 *   [&feeSlippageBps=10][&totalInSlippageBps=50]
 *
 * An executable quote for SwapCore.buySwap: rates, the exact tokens it will pull, the approval it needs and
 * the buySwap arguments with the same slippage bounds the app's order widget sends. Pass `account` to get
 * ready-to-sign calldata; `account` is TRM-screened first with the app's own rules (utils/trmScreening), and
 * a blocked or unscreenable wallet gets no quote. Omit `account` for a price-only quote. Nothing here signs or sends anything; the caller's own wallet does. Every figure
 * comes from on-chain view functions read at one block, so an agent can verify any of it over plain RPC.
 */
export const dynamic = "force-dynamic";

const parseSlippage = (params: URLSearchParams): SlippageBps | string => {
  const out = { ...DEFAULT_SLIPPAGE_BPS };
  for (const [param, key] of [
    ["rateSlippageBps", "rate"],
    ["feeSlippageBps", "fee"],
    ["totalInSlippageBps", "totalIn"],
  ] as const) {
    const raw = params.get(param);
    if (raw === null) continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > MAX_SLIPPAGE_BPS)
      return `${param} must be between 0 and ${MAX_SLIPPAGE_BPS}.`;
    out[key] = n;
  }
  return out;
};

export async function GET(request: NextRequest) {
  const limited = throttle(request);
  if (limited) return limited;
  const chainId = parseChainId(request);
  if (typeof chainId !== "number") return chainId;

  const params = request.nextUrl.searchParams;
  const marketId = (params.get("marketId") ?? "").toLowerCase();
  if (!isMarketId(marketId))
    return apiError(400, "BAD_MARKET_ID", "marketId must be a 0x-prefixed bytes32 hex string.");
  const account = params.get("account");
  if (account !== null && !isAddress(account)) return apiError(400, "BAD_ACCOUNT", "account must be an address.");
  const slippage = parseSlippage(params);
  if (typeof slippage === "string") return apiError(400, "BAD_SLIPPAGE", slippage);

  const listing = listingStatus(chainId, marketId);
  if (listing === "retired")
    return apiError(410, "MARKET_RETIRED", "This market is delisted; do not open positions in it.");
  if (listing === "unlisted") {
    return apiError(404, "MARKET_NOT_LISTED", "Not a listed market on this chain. See /api/public/markets.");
  }

  // Screen before any chain reads, so a blocked wallet costs no RPC. Fails closed.
  if (account !== null) {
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
      return apiError(
        503,
        "SCREENING_UNAVAILABLE",
        "Could not screen this account. Retry shortly, or omit `account` for a price-only quote.",
      );
    }
  }

  try {
    const blockNumber = await latestBlock(chainId);
    const [snap] = await readMarketSnapshots(chainId, [marketId], blockNumber);
    if (!snap) return apiError(404, "MARKET_NOT_FOUND", "Market does not exist on this chain.");
    const s = snap.struct;
    const { decimals } = snap.token;

    const notionalRaw = params.get("notional") ?? "";
    const notional = parseTokenAmount(notionalRaw, decimals);
    if (notional === null) {
      return apiError(
        400,
        "BAD_NOTIONAL",
        `notional must be a positive amount of ${snap.token.symbol} in whole tokens, at most ${decimals} decimals (e.g. "2500").`,
      );
    }

    const price = await priceSwap(chainId, snap, notional, slippage, blockNumber);
    if (!price.ok) {
      return apiError(
        503,
        "ORACLE_UNAVAILABLE",
        "A rate oracle for this market is not returning a valid rate. Retry later.",
      );
    }
    const { baseRate, riskPremium, buyerCollateral, totals, bounds, warnings, protocolFeeRate, maxGain } = price;
    const pricing = { swapRate: price.swapRate, utilFee: price.utilFee };

    const swapCore = getIntegratorContracts(chainId).SwapCore!;
    const buySwapArgs = [
      marketId,
      notional,
      (account ?? "0x0000000000000000000000000000000000000000") as Address,
      bounds.rateBound,
      bounds.maxMarkup,
      bounds.maxTotalIn,
    ] as const;
    const isFixed = s.rateType === 0;

    // Approvals: with an account we know its allowance and send only what is needed, including the
    // approve(0) reset USDT requires before raising a non-zero allowance. Without one, say so.
    const needsReset = requiresApproveReset(chainId, snap.token.address);
    const currentAllowance = account
      ? await readAllowance(chainId, snap.token.address, account as Address, swapCore.address, blockNumber)
      : null;
    const approvals = approvalAmounts({ required: bounds.maxTotalIn, currentAllowance, needsReset }).map(amount => ({
      description:
        amount === 0n
          ? `Reset the ${snap.token.symbol} allowance to 0 first: this token rejects raising a non-zero allowance.`
          : currentAllowance === null
            ? `Approve ${snap.token.symbol} to SwapCore for maxTotalIn (skip if your allowance already covers it).` +
              (needsReset
                ? ` ${snap.token.symbol} rejects raising a non-zero allowance: if yours is non-zero, approve 0 first.`
                : "")
            : `Approve ${snap.token.symbol} to SwapCore for maxTotalIn.`,
      to: snap.token.address,
      function: "approve(address spender, uint256 amount)",
      args: { spender: swapCore.address, amount: amount.toString() },
      data: account
        ? encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [swapCore.address, amount] })
        : null,
    }));
    const amt = (v: bigint) => amountField(v, decimals);

    return ok(
      {
        version: 1,
        chainId,
        blockNumber: blockNumber.toString(),
        market: marketJson(chainId, snap),
        notional: amt(notional),
        rates: {
          // BUY_FIXED: the fixed rate you pay. BUY_FLOATING: the fixed rate you receive is baseRate.
          fixedRate: wadField(isFixed ? pricing.swapRate : baseRate),
          baseRate: wadField(baseRate),
          utilizationFee: wadField(pricing.utilFee),
          riskPremium: wadField(riskPremium),
          currentFloatingRate: snap.floatingRate === null ? null : wadField(snap.floatingRate),
          protocolFeeRate: wadField(protocolFeeRate),
        },
        cost: {
          buyerCollateral: amt(buyerCollateral),
          liquidationBounty: amt(totals.liquidationBounty),
          protocolFee: amt(totals.protocolFee),
          totalIn: amt(totals.totalIn),
        },
        risk: {
          maxLoss: amt(totals.totalIn),
          // Settlement returns the buyer's collateral and bounty plus a pool-funded gain, which the pool
          // backing posted against this swap caps (Utils.settleSwap). maxGain is that cap; maxReturn is
          // the most that can come back gross. The protocol fee is never returned.
          maxGain: amt(maxGain),
          maxReturn: amt(buyerCollateral + totals.liquidationBounty + maxGain),
          liquidation:
            "Permissionless: anyone may liquidate once the net amount you owe, accrued to now, reaches your " +
            "posted buyerCollateral. The liquidationBounty goes to the liquidator. Monitor with " +
            "SwapCore.getSwapNetAmount(swapId) and exit early (if the market allows) before that point.",
          maturity: `Settles ${s.swapTerm} seconds after entry; anyone may call SwapCore.makePayment([swapId]).`,
          earlyExitAllowed: s.earlyExitAllowed,
        },
        executable: warnings.length === 0,
        warnings,
        currentAllowance: currentAllowance === null ? null : amt(currentAllowance),
        transactions: [
          ...approvals,
          {
            description: "Open the swap. Reverts E510/E511/E513 if the price moved past your tolerances.",
            to: swapCore.address,
            function:
              "buySwap(bytes32 marketId, uint256 notionalAmount, address onBehalfOf, int256 rateBound, uint256 maxMarkup, uint256 maxTotalIn)",
            args: {
              marketId,
              notionalAmount: notional.toString(),
              onBehalfOf: account ?? "<your address>",
              rateBound: bounds.rateBound.toString(),
              maxMarkup: bounds.maxMarkup.toString(),
              maxTotalIn: bounds.maxTotalIn.toString(),
            },
            data: account
              ? encodeFunctionData({ abi: swapCore.abi, functionName: "buySwap", args: buySwapArgs })
              : null,
          },
        ].map((tx, i) => ({ step: i + 1, ...tx })),
        slippageBps: slippage,
        terms: "Use is subject to https://kairosswap.com/terms, including its restricted-jurisdiction rules.",
      },
      5,
    );
  } catch (err) {
    console.error("[api/public/quote]", err);
    return apiError(502, "UPSTREAM_RPC", "Could not read market state from the chain. Retry shortly.");
  }
}
