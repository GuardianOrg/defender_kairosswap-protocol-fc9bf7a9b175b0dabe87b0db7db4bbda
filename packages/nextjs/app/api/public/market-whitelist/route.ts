import { NextResponse } from "next/server";
import { MARKET_WHITELIST, RETIRED_MARKETS } from "~~/market_whitelist";

/**
 * Public, CORS-open JSON view of `market_whitelist.ts` for integrators (e.g. Rocko checks a
 * market is still listed before offering it). `markets` is what the app shows — only these
 * should be offered to users; `retired` markets are delisted and must not be opened.
 * Ids are lowercased bytes32 hex, keyed by chain id. Static: it changes only on deploy.
 */
export const dynamic = "force-static";

const lowercase = (byChain: Readonly<Record<number, readonly `0x${string}`[]>>) =>
  Object.fromEntries(Object.entries(byChain).map(([chainId, ids]) => [chainId, ids.map(id => id.toLowerCase())]));

export function GET() {
  return NextResponse.json(
    { version: 1, markets: lowercase(MARKET_WHITELIST), retired: lowercase(RETIRED_MARKETS) },
    { headers: { "Cache-Control": "public, max-age=300, s-maxage=300" } },
  );
}
