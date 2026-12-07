import { NextRequest, NextResponse } from "next/server";
import { snapshotCache } from "../../snapshotCache";
import { type Address, type PublicClient, createPublicClient, http } from "viem";
import { type Chain, base, sepolia } from "viem/chains";
import { IS_PROD_BUILD } from "~~/services/store/marketFilterStore";
import { type BooksSnapshot, readBookSnapshot, snapshotToJson } from "~~/utils/orderBookReads";
import { bookAddress, orderBookChainIds, predictBooks } from "~~/utils/orderBooks";

/**
 * Today's series on every order book on a chain and collateral (`usdc`, or `kusd` for the test books): what the
 * Predict cards quote, in one request (components/predict/useCardBook.ts). The chain is read at one block, the orders
 * come from the indexer. Each card would otherwise read it through the RPC proxy in several dependent rounds before it
 * showed a rate. The cards read the book themselves once a visitor goes to trade.
 *
 * Chain and collateral are in the path rather than the query, so a CDN that keys on the path alone still caches each
 * apart.
 *
 * Server-only: reads the private RPC URL (same env var as app/api/rpc/[chainId]), at first use since Amplify injects
 * env vars lazily. Unset falls back to viem's public RPC.
 */

/** A snapshot this young is served as it is. */
const FRESH_MS = 3_000;
/** An older one is served while a new read takes longer than REFRESH_WAIT_MS, up to this age. */
const STALE_MS = 30_000;
const REFRESH_WAIT_MS = 250;
/** A read still running after this long is abandoned for a new one. */
const STUCK_MS = 15_000;
/** Each RPC request's own limit. */
const RPC_TIMEOUT_MS = 8_000;
/** Calldata bytes per Multicall3 aggregate: the server isn't held to the browser transport's small chunks. */
const BATCH_BYTES = 8_192;

/** Sepolia's test book never reaches a prod build, whatever chain id a request names. */
const CHAINS: Record<number, { chain: Chain; rpcUrl: () => string | undefined }> = Object.fromEntries([
  [base.id, { chain: base, rpcUrl: () => process.env.RPC_URL_BASE }],
  ...(IS_PROD_BUILD ? [] : [[sepolia.id, { chain: sepolia, rpcUrl: () => process.env.RPC_URL_SEPOLIA }]]),
]);

const clients = new Map<number, PublicClient>();
const clientFor = (chainId: number) => {
  let client = clients.get(chainId);
  if (!client) {
    const { chain, rpcUrl } = CHAINS[chainId];
    client = createPublicClient({
      chain,
      // A round's calls go out as one JSON-RPC batch.
      transport: http(rpcUrl(), { batch: true, timeout: RPC_TIMEOUT_MS, retryCount: 1 }),
    }) as PublicClient;
    clients.set(chainId, client);
  }
  return client;
};

const cached = snapshotCache<string>({
  freshMs: FRESH_MS,
  staleMs: STALE_MS,
  waitMs: REFRESH_WAIT_MS,
  stuckMs: STUCK_MS,
});

/** Every listed book's snapshot at the head, as JSON. A book whose read fails is left out; its card reads it itself. */
const readBooks = async (chainId: number, usdc: boolean) => {
  const client = clientFor(chainId);
  const block = await client.getBlock();
  const books = predictBooks(chainId, usdc);
  const results = await Promise.allSettled(
    books.map(profile =>
      readBookSnapshot(client, chainId, profile, bookAddress(chainId, profile, usdc) as Address, block, {
        batchSize: BATCH_BYTES,
      }),
    ),
  );
  const snapshots = results.flatMap((r, i) => {
    if (r.status === "fulfilled") return [r.value];
    console.error(`predict books: ${books[i].id} on ${chainId} failed`, r.reason);
    return [];
  });
  if (books.length > 0 && snapshots.length === 0) throw new Error("No order book could be read");
  const payload: BooksSnapshot = { chainId, usdc, block: block.number, now: Number(block.timestamp), books: snapshots };
  return snapshotToJson(payload);
};

const COLLATERAL: Record<string, boolean> = { usdc: true, kusd: false };

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ chainId: string; collateral: string }> },
) {
  const { chainId: chainParam, collateral } = await params;
  const chainId = Number(chainParam);
  const usdc = COLLATERAL[collateral];
  if (!(chainId in CHAINS) || !orderBookChainIds().includes(chainId) || usdc === undefined) {
    return NextResponse.json({ error: "No order books here" }, { status: 404 });
  }
  try {
    const body = await cached(`${chainId}:${collateral}`, () => readBooks(chainId, usdc));
    return new NextResponse(body, {
      headers: {
        "Content-Type": "application/json",
        // A shared cache may hold it as briefly as this instance does: the books move every block.
        "Cache-Control": "public, max-age=0, s-maxage=2, stale-while-revalidate=10",
      },
    });
  } catch (error) {
    console.error(`predict books: ${chainId}/${collateral} unavailable`, error);
    return NextResponse.json(
      { error: "Order books unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
