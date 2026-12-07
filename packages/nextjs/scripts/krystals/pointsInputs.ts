/**
 * What a Krystals run reads from the indexer: the mainnet Points book (swaps, market set, prices,
 * decimals) as `useLeaderboard` reads it, so scripts score exactly what the app shows. Shared by
 * `snapshot.ts` and `betaReport.ts`.
 */
import { MARKET_WHITELIST, RETIRED_MARKETS } from "../../market_whitelist";
import whitelistData from "../../token_whitelist.json";
import { fetchAll, gqlString, queryIndexer } from "../../utils/competitionData";
import type { LeaderboardPricing, LeaderboardSwap } from "../../utils/leaderboard";
import { type Address, createPublicClient, http } from "viem";
import { mainnet } from "viem/chains";

export const DEFAULT_INDEXER = "https://idx.kairosswap.com/graphql";
export const SOURCE_CHAIN = "mainnet";
export const SOURCE_CHAIN_ID = mainnet.id;
/** EIP-7702 delegation designator: an EOA with code, still controlled by its key on every chain. */
const DELEGATION_PREFIX = "0xef0100";

/** Everything a run reads, so the result can be rebuilt offline and checked by anyone. */
export interface Season0Inputs {
  version: 1;
  chain: string;
  chainId: number;
  cutoff: number;
  indexer: { url: string; block: number; timestamp: number; fetchedAt: string };
  marketIds: string[];
  /** USD per whole token, as the app prices it (indexer price, or par when it has none). */
  prices: Record<string, number>;
  decimals: Record<string, number>;
  /** Wallets with contract code on mainnet at fetch time, lowercased. */
  contractWallets: string[];
  swaps: LeaderboardSwap[];
}

export const pricingFor = (inputs: Pick<Season0Inputs, "prices" | "decimals">): LeaderboardPricing => ({
  decimals: token => inputs.decimals[token],
  usdPrice: token => inputs.prices[token] ?? 1,
});

/** The markets the app's Points count: allowlisted or retired, in a whitelisted swap token. */
async function pointsMarketIds(indexerUrl: string): Promise<string[]> {
  const statsIds = new Set(
    [...(MARKET_WHITELIST[SOURCE_CHAIN_ID] ?? []), ...(RETIRED_MARKETS[SOURCE_CHAIN_ID] ?? [])].map(id =>
      id.toLowerCase(),
    ),
  );
  const tokens = new Set(
    ((whitelistData as Record<string, string[]>)[String(SOURCE_CHAIN_ID)] ?? []).map(t => t.toLowerCase()),
  );
  const markets = await fetchAll<{ marketId: string; swapToken: string }>(
    indexerUrl,
    "marketCreateds",
    `chain: "${SOURCE_CHAIN}"`,
    "timestamp",
    "marketId swapToken",
  );
  return markets
    .filter(m => statsIds.has(m.marketId.toLowerCase()) && tokens.has(m.swapToken.toLowerCase()))
    .map(m => m.marketId.toLowerCase())
    .sort();
}

async function indexerHead(indexerUrl: string): Promise<{ block: number; timestamp: number }> {
  const statusUrl = indexerUrl.replace(/\/graphql\/?$/, "") + "/status";
  const res = await fetch(statusUrl);
  if (!res.ok) throw new Error(`Indexer status HTTP ${res.status} (${statusUrl})`);
  const status = (await res.json()) as Record<string, { block?: { number?: number; timestamp?: number } } | undefined>;
  const block = status[SOURCE_CHAIN]?.block;
  if (typeof block?.number !== "number" || typeof block.timestamp !== "number") {
    throw new Error(`Indexer status has no block for "${SOURCE_CHAIN}" (${statusUrl})`);
  }
  return { block: block.number, timestamp: block.timestamp };
}

/**
 * The mainnet Points book as of `cutoff`, with `contractWallets` left empty (fill it with
 * `findContractWallets` when the run needs it). Fails closed if the indexer hasn't reached the cutoff.
 */
export async function fetchPointsInputs(indexerUrl: string, cutoff: number): Promise<Season0Inputs> {
  const head = await indexerHead(indexerUrl);
  if (head.timestamp < cutoff) {
    throw new Error(`Indexer is at block ${head.block} (${head.timestamp}), before the cutoff ${cutoff}; wait for it`);
  }

  const marketIds = await pointsMarketIds(indexerUrl);
  if (marketIds.length === 0) throw new Error("No Points markets found on the indexer");
  const idList = marketIds.map(id => `"${gqlString(id)}"`).join(", ");
  // Same rows, fields and order as useLeaderboardSwaps, so the scorer sums in the same order.
  const rows = await fetchAll<{
    originalBuyer: string;
    token: string;
    notionalAmount: string;
    buyerCollateral: string;
    entryTimestamp: number;
    swapTerm: number;
    status: string;
    closedTimestamp: number | null;
  }>(
    indexerUrl,
    "swapss",
    `chain: "${SOURCE_CHAIN}", marketId_in: [${idList}]`,
    "createdTimestamp",
    "originalBuyer token notionalAmount buyerCollateral entryTimestamp swapTerm status closedTimestamp",
  );
  const swaps: LeaderboardSwap[] = rows.map(row => ({
    trader: row.originalBuyer.toLowerCase(),
    token: row.token.toLowerCase(),
    notionalAmount: row.notionalAmount,
    buyerCollateral: row.buyerCollateral,
    entryTimestamp: Number(row.entryTimestamp),
    swapTerm: Number(row.swapTerm),
    status: row.status,
    closedTimestamp: row.closedTimestamp ?? null,
  }));

  const priced = await queryIndexer<{
    tokenPriceSnapshots: { items: { token: string; priceUsd: number }[] };
    tokenMetricss: { items: { token: string; decimals: number }[] };
  }>(
    indexerUrl,
    `{ tokenPriceSnapshots(where: { chain: "${SOURCE_CHAIN}" }, limit: 1000) { items { token priceUsd } }
       tokenMetricss(where: { chain: "${SOURCE_CHAIN}" }, limit: 1000) { items { token decimals } } }`,
  );
  const indexerPrice = new Map(
    priced.tokenPriceSnapshots.items.map(i => [i.token.toLowerCase(), Number(i.priceUsd ?? 0)]),
  );
  const indexerDecimals = new Map(priced.tokenMetricss.items.map(i => [i.token.toLowerCase(), Number(i.decimals)]));
  const prices: Record<string, number> = {};
  const decimals: Record<string, number> = {};
  for (const token of [...new Set(swaps.map(s => s.token))].sort()) {
    const price = indexerPrice.get(token) ?? 0;
    prices[token] = price > 0 ? price : 1; // usdPriceOrPar
    const d = indexerDecimals.get(token);
    if (d !== undefined) decimals[token] = d;
  }

  return {
    version: 1,
    chain: SOURCE_CHAIN,
    chainId: SOURCE_CHAIN_ID,
    cutoff,
    indexer: { url: indexerUrl, block: head.block, timestamp: head.timestamp, fetchedAt: new Date().toISOString() },
    marketIds,
    prices,
    decimals,
    contractWallets: [],
    swaps,
  };
}

/** Wallets among `traders` with contract code on mainnet (EIP-7702 delegated EOAs excepted), lowercased. */
export async function findContractWallets(rpcUrl: string, traders: readonly string[]): Promise<string[]> {
  const client = createPublicClient({ chain: mainnet, transport: http(rpcUrl) });
  const contractWallets: string[] = [];
  for (const trader of [...new Set(traders)].sort()) {
    const code = await client.getCode({ address: trader as Address });
    if (code && code !== "0x" && !code.toLowerCase().startsWith(DELEGATION_PREFIX)) contractWallets.push(trader);
  }
  return contractWallets;
}
