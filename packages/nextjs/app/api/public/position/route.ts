import { NextRequest } from "next/server";
import { apiError, ok, parseChainId, throttle } from "~~/utils/agentApi/http";
import { isBytes32 } from "~~/utils/agentApi/positions";
import {
  blockTimestamp,
  latestBlock,
  positionJson,
  readMarketSnapshots,
  readSwapSnapshots,
} from "~~/utils/agentApi/reads";

/**
 * GET /api/public/position?swapId=0x…[&chainId=1] — one swap's state, value and liquidation health, read
 * on-chain at one block, with the actions available now (early exit, settle). Read-only: no screening.
 */
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const limited = throttle(request);
  if (limited) return limited;
  const chainId = parseChainId(request);
  if (typeof chainId !== "number") return chainId;
  const swapId = (request.nextUrl.searchParams.get("swapId") ?? "").toLowerCase();
  if (!isBytes32(swapId)) return apiError(400, "BAD_SWAP_ID", "swapId must be a 0x-prefixed bytes32 hex string.");

  try {
    const blockNumber = await latestBlock(chainId);
    const [now, [snap]] = await Promise.all([
      blockTimestamp(chainId, blockNumber),
      readSwapSnapshots(chainId, [swapId], blockNumber),
    ]);
    if (!snap) return apiError(404, "SWAP_NOT_FOUND", "No swap with this id on this chain.");
    const [market] = await readMarketSnapshots(chainId, [snap.swap.marketId], blockNumber);
    return ok(
      { version: 1, chainId, blockNumber: blockNumber.toString(), position: positionJson(snap, market, now) },
      5,
    );
  } catch (err) {
    console.error("[api/public/position]", err);
    return apiError(502, "UPSTREAM_RPC", "Could not read the swap from the chain. Retry shortly.");
  }
}
