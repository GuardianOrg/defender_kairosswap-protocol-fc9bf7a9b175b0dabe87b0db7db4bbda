import { NextRequest } from "next/server";
import { apiError, ok, parseChainId, throttle } from "~~/utils/agentApi/http";
import { wadField } from "~~/utils/agentApi/quote";
import {
  type AgentChainId,
  REFERENCE_NOTIONAL_TOKENS,
  getIntegratorContracts,
  latestBlock,
  listedMarketIds,
  marketJson,
  readIndicativeSwapRates,
  readMarketSnapshots,
} from "~~/utils/agentApi/reads";

/**
 * GET /api/public/markets?chainId=1 — every market the app lists on a chain, with live rates read on-chain
 * at one block. For agents and integrators; spec at /api/public/openapi.json. Only `listing: "listed"`
 * markets should be offered to users (same allowlist as /api/public/market-whitelist).
 */
export const dynamic = "force-dynamic";

const CACHE_TTL_MS = 15_000;
// Per-instance cache: a cost guard on the RPC, not a correctness mechanism. In-flight dedupes cold bursts.
const cache = new Map<AgentChainId, { body: unknown; expiresAt: number }>();
const inFlight = new Map<AgentChainId, Promise<unknown>>();

const load = async (chainId: AgentChainId) => {
  const blockNumber = await latestBlock(chainId);
  const snaps = await readMarketSnapshots(chainId, listedMarketIds(chainId), blockNumber);
  const indicative = await readIndicativeSwapRates(chainId, snaps, blockNumber);
  const contracts = getIntegratorContracts(chainId);
  return {
    version: 1,
    chainId,
    blockNumber: blockNumber.toString(),
    contracts: Object.fromEntries(Object.entries(contracts).map(([name, c]) => [name, c.address])),
    referenceNotionalTokens: REFERENCE_NOTIONAL_TOKENS.toString(),
    markets: snaps.map(m => {
      const rate = indicative(m.id);
      return {
        ...marketJson(chainId, m),
        // BUY_FIXED only: all-in fixed rate (base + util fee + premium) at the reference notional. Size
        // changes the util fee — call /api/public/quote for an executable figure.
        indicativeSwapRate: rate === null ? null : wadField(rate),
      };
    }),
  };
};

export async function GET(request: NextRequest) {
  const limited = throttle(request);
  if (limited) return limited;
  const chainId = parseChainId(request);
  if (typeof chainId !== "number") return chainId;

  const hit = cache.get(chainId);
  if (hit && hit.expiresAt > Date.now()) return ok(hit.body, 15);

  try {
    let pending = inFlight.get(chainId);
    if (!pending) {
      pending = load(chainId).finally(() => inFlight.delete(chainId));
      inFlight.set(chainId, pending);
    }
    const body = await pending;
    cache.set(chainId, { body, expiresAt: Date.now() + CACHE_TTL_MS });
    return ok(body, 15);
  } catch (err) {
    console.error("[api/public/markets]", err);
    return apiError(502, "UPSTREAM_RPC", "Could not read market state from the chain. Retry shortly.");
  }
}
