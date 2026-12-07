import { NextRequest } from "next/server";
import { apiError, ok, parseChainId, throttle } from "~~/utils/agentApi/http";
import { explainRevert, parseSwapIds, positionState } from "~~/utils/agentApi/positions";
import {
  blockTimestamp,
  encodeCore,
  getIntegratorContracts,
  latestBlock,
  readMarketSnapshots,
  readSwapSnapshots,
  simulateCore,
} from "~~/utils/agentApi/reads";

/**
 * GET /api/public/build-settle?swapIds=0x…,0x…[&chainId=1]
 *
 * The unsigned SwapCore.makePayment call that settles matured swaps. Settlement is permissionless: any
 * account can send it and each swap pays its own owner. Ids that can't be settled yet are listed under
 * `skipped` with the reason; the rest are simulated together before the calldata is returned.
 */
export const dynamic = "force-dynamic";

const MAX_IDS = 25;

export async function GET(request: NextRequest) {
  const limited = throttle(request);
  if (limited) return limited;
  const chainId = parseChainId(request);
  if (typeof chainId !== "number") return chainId;
  const ids = parseSwapIds(request.nextUrl.searchParams.get("swapIds") ?? "", MAX_IDS);
  if (!ids) return apiError(400, "BAD_SWAP_IDS", `swapIds must be 1-${MAX_IDS} comma-separated bytes32 hex ids.`);

  try {
    const blockNumber = await latestBlock(chainId);
    const [now, swaps] = await Promise.all([
      blockTimestamp(chainId, blockNumber),
      readSwapSnapshots(chainId, ids, blockNumber),
    ]);
    const markets = new Map(
      (await readMarketSnapshots(chainId, [...new Set(swaps.map(s => s.swap.marketId))], blockNumber)).map(m => [
        m.id.toLowerCase(),
        m,
      ]),
    );

    const settleable: `0x${string}`[] = [];
    const skipped: { swapId: string; reason: string; maturesAt?: number }[] = [];
    for (const id of ids) {
      const snap = swaps.find(s => s.id === id);
      const market = snap && markets.get(snap.swap.marketId.toLowerCase());
      if (!snap || !market) {
        skipped.push({ swapId: id, reason: "not_found" });
        continue;
      }
      const term = BigInt(market.struct.swapTerm);
      const state = positionState({
        settled: snap.swap.settled,
        entryTimestamp: snap.swap.entryTimestamp,
        swapTerm: term,
        now,
      });
      if (state === "settled") skipped.push({ swapId: id, reason: "already_settled" });
      else if (state === "open") {
        skipped.push({ swapId: id, reason: "not_matured", maturesAt: Number(snap.swap.entryTimestamp + term) });
      } else settleable.push(id);
    }
    if (settleable.length === 0) {
      return apiError(409, "NOTHING_TO_SETTLE", "None of these swaps can be settled now.", undefined, { skipped });
    }

    const args = [settleable] as const;
    const sim = await simulateCore(chainId, "makePayment", args, blockNumber);
    if (!sim.ok) {
      const { code, message } = explainRevert(sim.errorName);
      return apiError(409, code, message, undefined, { settleable, skipped });
    }

    return ok(
      {
        version: 1,
        chainId,
        blockNumber: blockNumber.toString(),
        settleable,
        skipped,
        transactions: [
          {
            step: 1,
            description: "Settle the matured swaps. Permissionless: any account may send it; each swap pays its owner.",
            to: getIntegratorContracts(chainId).SwapCore!.address,
            function: "makePayment(bytes32[] swapIds)",
            args: { swapIds: settleable },
            data: encodeCore(chainId, "makePayment", args),
          },
        ],
      },
      5,
    );
  } catch (err) {
    console.error("[api/public/build-settle]", err);
    return apiError(502, "UPSTREAM_RPC", "Could not read the swaps from the chain. Retry shortly.");
  }
}
