import { NextRequest } from "next/server";
import { type Address, isAddress } from "viem";
import { apiError, ok, parseChainId, throttle } from "~~/utils/agentApi/http";
import { parseSwapIds } from "~~/utils/agentApi/positions";
import {
  blockTimestamp,
  indexedSwapsFor,
  isIndexerCursor,
  latestBlock,
  positionJson,
  readMarketSnapshots,
  readSwapSnapshots,
} from "~~/utils/agentApi/reads";

/**
 * GET /api/public/positions?account=0x…[&chainId=1][&includeClosed=true][&cursor=…][&closedCursor=…]
 *   [&swapIds=0x…,0x…]
 *
 * A wallet's swaps with live value and liquidation health. The list comes from the indexer and every open
 * position is re-read on-chain at one block. Pages of 50 open (newest first) and, with includeClosed, 100
 * closed; pass the returned `nextCursor.open` / `nextCursor.closed` back as `cursor` / `closedCursor`. Pass `swapIds` to skip the indexer (it is down, or a swap you
 * just opened is not indexed yet); only swaps `account` owns are returned. Read-only: no screening.
 */
export const dynamic = "force-dynamic";

const MAX_OPEN = 50;
const MAX_CLOSED = 100;

export async function GET(request: NextRequest) {
  const limited = throttle(request);
  if (limited) return limited;
  const chainId = parseChainId(request);
  if (typeof chainId !== "number") return chainId;

  const params = request.nextUrl.searchParams;
  const account = params.get("account") ?? "";
  if (!isAddress(account)) return apiError(400, "BAD_ACCOUNT", "account must be an address.");
  const includeClosed = params.get("includeClosed") === "true";
  const rawIds = params.get("swapIds");
  const explicitIds = rawIds === null ? null : parseSwapIds(rawIds, MAX_OPEN);
  const cursor = params.get("cursor") ?? undefined;
  const closedCursor = params.get("closedCursor") ?? undefined;
  if ((cursor && !isIndexerCursor(cursor)) || (closedCursor && !isIndexerCursor(closedCursor))) {
    return apiError(400, "BAD_CURSOR", "cursor / closedCursor must be a value returned in nextCursor.");
  }
  if (rawIds !== null && explicitIds === null) {
    return apiError(400, "BAD_SWAP_IDS", `swapIds must be 1-${MAX_OPEN} comma-separated bytes32 hex ids.`);
  }

  // Open and closed are separate status-filtered, cursor-paged queries, so an old open swap is never
  // crowded out by newer closed ones and nothing is cut off silently.
  type Page = Awaited<ReturnType<typeof indexedSwapsFor>>;
  let open: Page | null = null;
  let closed: Page | null = null;
  if (!explicitIds) {
    try {
      [open, closed] = await Promise.all([
        indexedSwapsFor(chainId, account as Address, "open", MAX_OPEN, cursor),
        includeClosed ? indexedSwapsFor(chainId, account as Address, "closed", MAX_CLOSED, closedCursor) : null,
      ]);
    } catch (err) {
      console.error("[api/public/positions] indexer", err);
      return apiError(
        503,
        "INDEXER_UNAVAILABLE",
        "Could not list positions from the indexer. Retry, or pass swapIds to read specific swaps on-chain.",
      );
    }
  }

  try {
    const openIds = explicitIds ?? open!.items.map(s => s.swapId);
    const blockNumber = await latestBlock(chainId);
    const [now, swaps] = await Promise.all([
      blockTimestamp(chainId, blockNumber),
      readSwapSnapshots(chainId, openIds, blockNumber),
    ]);
    const owned = swaps.filter(s => s.swap.userAddress.toLowerCase() === account.toLowerCase());
    const marketIds = [...new Set(owned.map(s => s.swap.marketId.toLowerCase() as `0x${string}`))];
    const markets = new Map(
      (await readMarketSnapshots(chainId, marketIds, blockNumber)).map(m => [m.id.toLowerCase(), m]),
    );
    const positions = owned.map(s => positionJson(s, markets.get(s.swap.marketId.toLowerCase()), now));

    return ok(
      {
        version: 1,
        chainId,
        blockNumber: blockNumber.toString(),
        account,
        source: explicitIds ? "swapIds" : "indexer",
        positions,
        // Requested ids that don't exist or belong to someone else (e.g. held by SwapPositionWrapper).
        skipped: explicitIds ? explicitIds.filter(id => !owned.some(s => s.id === id)) : undefined,
        closed: closed ? closed.items : undefined,
        // Non-null when more exist: pass back as `cursor` (open) / `closedCursor` (closed) for the next page.
        nextCursor: explicitIds
          ? undefined
          : { open: open!.nextCursor, closed: closed ? closed.nextCursor : undefined },
      },
      5,
    );
  } catch (err) {
    console.error("[api/public/positions]", err);
    return apiError(502, "UPSTREAM_RPC", "Could not read positions from the chain. Retry shortly.");
  }
}
