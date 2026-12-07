import { NextRequest } from "next/server";
import { type Address, isAddress } from "viem";
import { apiError, ok, parseChainId, throttle } from "~~/utils/agentApi/http";
import {
  exitPayoutCeiling,
  explainRevert,
  feeExcludedPayoutEstimate,
  isBytes32,
  liquidationHealth,
  minExitAmount,
  positionState,
} from "~~/utils/agentApi/positions";
import { amountField, wadField, wadToPercent } from "~~/utils/agentApi/quote";
import {
  blockTimestamp,
  encodeCore,
  expiredUnsettledIn,
  getIntegratorContracts,
  latestBlock,
  positionJson,
  readEarlyExitGainCapped,
  readMarketSnapshots,
  readSwapSnapshots,
  simulateCore,
} from "~~/utils/agentApi/reads";

/**
 * GET /api/public/build-exit?swapId=0x…&account=0x…[&chainId=1][&exitSlippageBps=50]
 *
 * The unsigned SwapCore.exitSwapEarly call that closes `account`'s swap before maturity, with a minimum
 * payout. The floor comes from getBuyerSettlementValue (the more conservative of the accrued and closeout
 * values while open), capped at collateral + bounty on an earlyExitGainCapped market (exitPayoutCeiling).
 * A simulated exit probes that ceiling: on the deployed SwapCore, whose closeout value includes the
 * early-exit fee, it passes and the floor stays tight; since #1430 the value excludes the fee, the probe
 * reverts E552, and the estimate drops by a bound on the fee (feeExcludedPayoutEstimate). Either way the
 * floor never sits above what the exit pays, and never silently becomes 0 (which disables the check).
 * The final call is simulated from `account`; a revert comes back as a 409 with what to do about it.
 *
 * Not TRM-screened, by design: closing a position only returns the owner's own funds, and refusing it would
 * trap them. Opening (/api/public/quote with account) is screened.
 */
export const dynamic = "force-dynamic";

const DEFAULT_SLIPPAGE_BPS = 50;
const MAX_SLIPPAGE_BPS = 1_000;

export async function GET(request: NextRequest) {
  const limited = throttle(request);
  if (limited) return limited;
  const chainId = parseChainId(request);
  if (typeof chainId !== "number") return chainId;

  const params = request.nextUrl.searchParams;
  const swapId = (params.get("swapId") ?? "").toLowerCase();
  if (!isBytes32(swapId)) return apiError(400, "BAD_SWAP_ID", "swapId must be a 0x-prefixed bytes32 hex string.");
  const account = params.get("account") ?? "";
  if (!isAddress(account)) return apiError(400, "BAD_ACCOUNT", "account must be an address.");
  const rawBps = params.get("exitSlippageBps");
  const slippageBps = rawBps === null ? DEFAULT_SLIPPAGE_BPS : Number(rawBps);
  if (!Number.isFinite(slippageBps) || slippageBps < 0 || slippageBps > MAX_SLIPPAGE_BPS) {
    return apiError(400, "BAD_SLIPPAGE", `exitSlippageBps must be between 0 and ${MAX_SLIPPAGE_BPS}.`);
  }

  try {
    const blockNumber = await latestBlock(chainId);
    const [now, [snap]] = await Promise.all([
      blockTimestamp(chainId, blockNumber),
      readSwapSnapshots(chainId, [swapId], blockNumber),
    ]);
    if (!snap) return apiError(404, "SWAP_NOT_FOUND", "No swap with this id on this chain.");

    const contracts = getIntegratorContracts(chainId);
    const owner = snap.swap.userAddress.toLowerCase();
    if (owner !== account.toLowerCase()) {
      const wrapped = owner === contracts.SwapPositionWrapper?.address.toLowerCase();
      return apiError(
        403,
        "NOT_OWNER",
        wrapped
          ? "This swap is held by SwapPositionWrapper (as an NFT). Unwrap it to your account first."
          : "account does not own this swap.",
      );
    }

    const [market] = await readMarketSnapshots(chainId, [snap.swap.marketId], blockNumber);
    if (!market) return apiError(404, "MARKET_NOT_FOUND", "The swap's market does not exist on this chain.");
    const state = positionState({
      settled: snap.swap.settled,
      entryTimestamp: snap.swap.entryTimestamp,
      swapTerm: BigInt(market.struct.swapTerm),
      now,
    });
    if (state === "settled") return apiError(409, "ALREADY_SETTLED", "This swap is already settled.");
    if (state === "awaiting_settlement") {
      return apiError(409, "MATURED", "This swap has matured: settle it instead (build_settle / build-settle).");
    }
    if (!market.struct.earlyExitAllowed) {
      return apiError(
        409,
        "EARLY_EXIT_NOT_ALLOWED",
        "This market does not allow early exit. Hold to maturity, then settle.",
      );
    }
    if (snap.buyerValue === null) {
      return apiError(503, "VALUE_UNAVAILABLE", "Could not value the position (oracle unavailable). Retry later.");
    }

    // Pool-side liquidatable (the gain reached its cap): getBuyerSettlementValue then reports the liquidation
    // payout (collateral + bounty + backing − reward) and skips the closeout markdown, so an exit floor built
    // from it is unattainable. Liquidating is better for the owner anyway: liquidateSwap is permissionless
    // and pays its reward to the caller, so called from the owner it returns collateral + bounty + the whole
    // backing, more than any early exit.
    const health =
      snap.net &&
      liquidationHealth({
        netAmount: snap.net.amount,
        netRecipient: snap.net.recipient,
        collateralBalance: snap.swap.collateralBalance,
        poolCollateralBacking: snap.swap.poolCollateralBacking,
        liquidationIncentive: market.struct.liquidationIncentive,
      });
    if (health && health.liquidationSide === "pool") {
      return apiError(
        409,
        "POOL_LIQUIDATABLE",
        "Your gain reached its cap. Instead of exiting early, send liquidateSwap from your account: it closes the " +
          "swap and pays you collateral + bounty + the whole pool backing (the liquidator's reward goes to the caller).",
        undefined,
        {
          transaction: {
            to: contracts.SwapCore!.address,
            function: "liquidateSwap(bytes32 swapId)",
            args: { swapId },
            data: encodeCore(chainId, "liquidateSwap", [swapId]),
          },
        },
      );
    }

    const gainCapped = await readEarlyExitGainCapped(chainId, market.id, blockNumber);
    const ceiling = exitPayoutCeiling({
      buyerValue: snap.buyerValue,
      gainCapped,
      collateralBalance: snap.swap.collateralBalance,
      liquidationBounty: snap.swap.liquidationBounty,
    });
    const exitArgs = (floor: bigint) => [[{ swapId, minExitAmount: floor }], account as Address] as const;

    // Probe: does the exit pay at least the ceiling? It does on a SwapCore whose closeout value includes
    // the early-exit fee (the deployed one), and then the floor stays tight. Since #1430 the closeout value
    // excludes the fee, the probe reverts E552, and the estimate drops by a bound on the fee instead.
    let estimate = ceiling;
    let feeBounded = false;
    if (ceiling > 0n) {
      const probe = await simulateCore(chainId, "exitSwapEarly", exitArgs(ceiling), blockNumber, account as Address);
      if (!probe.ok && probe.errorName === "E552") {
        feeBounded = true;
        estimate = feeExcludedPayoutEstimate({
          ceiling,
          collateralBalance: snap.swap.collateralBalance,
          liquidationBounty: snap.swap.liquidationBounty,
          earlyExitFee: market.struct.earlyExitFee,
        });
      }
    }
    const minExit = minExitAmount(estimate, slippageBps);
    const args = exitArgs(minExit);
    const sim = await simulateCore(chainId, "exitSwapEarly", args, blockNumber, account as Address);
    if (!sim.ok) {
      const { code, message } = explainRevert(sim.errorName);
      const blockingSwapIds =
        code === "E415" ? await expiredUnsettledIn(chainId, market.id, market.struct.swapTerm, now) : undefined;
      return apiError(409, code, message, undefined, { blockingSwapIds });
    }

    const amt = (v: bigint) => amountField(v, market.token.decimals);
    return ok(
      {
        version: 1,
        chainId,
        blockNumber: blockNumber.toString(),
        position: positionJson(snap, market, now),
        exit: {
          // What the exit pays at least, at the quoted state: confirmed by simulation when feeBounded is false,
          // otherwise a bound after the early-exit fee (the exit may pay a little more).
          estimatedPayout: amt(estimate),
          feeBounded,
          gainCapped,
          minExitAmount: amt(minExit),
          exitSlippageBps: slippageBps,
          earlyExitFee: wadField(market.struct.earlyExitFee),
          note: gainCapped
            ? "Gain-capped market: an early exit pays at most collateral + bounty, so a winning position keeps its gain only by holding to maturity."
            : `The payout is net of the ${wadToPercent(market.struct.earlyExitFee)}% early-exit fee (charged on the amount owed) and the remaining-term rate projection.`,
        },
        transactions: [
          {
            step: 1,
            description: "Close the swap early. Reverts E552 if the payout falls below minExitAmount.",
            to: contracts.SwapCore!.address,
            function: "exitSwapEarly((bytes32 swapId, uint256 minExitAmount)[] requests, address onBehalfOf)",
            args: { requests: [{ swapId, minExitAmount: minExit.toString() }], onBehalfOf: account },
            data: encodeCore(chainId, "exitSwapEarly", args),
          },
        ],
      },
      5,
    );
  } catch (err) {
    console.error("[api/public/build-exit]", err);
    return apiError(502, "UPSTREAM_RPC", "Could not read the swap from the chain. Retry shortly.");
  }
}
