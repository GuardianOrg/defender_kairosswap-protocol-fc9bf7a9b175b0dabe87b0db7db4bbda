/**
 * GraphQL client for querying the Ponder indexer.
 */

export interface IndexerSwap {
  swapId: string;
  marketId: string;
  entryTimestamp: number;
  swapTerm: number;
  notionalAmount: string;
  buyer: string;
}

interface GraphQLResponse {
  data?: {
    swapss?: {
      items: IndexerSwap[];
      totalCount: number;
    };
  };
  errors?: Array<{ message: string }>;
}

const FETCH_MAX_ATTEMPTS = 3;
const FETCH_RETRY_DELAY_MS = 2000;

/**
 * Fetch all open swaps from the indexer for a given chain.
 * Returns raw swap data — caller is responsible for filtering expired ones.
 *
 * Transient indexer errors (e.g. Postgres lock timeouts during autovacuum)
 * are retried; throws only after all attempts fail.
 */
export async function fetchOpenSwaps(indexerUrl: string, chain: string): Promise<IndexerSwap[]> {
  let lastError: Error = new Error("Indexer fetch not attempted");

  for (let attempt = 1; attempt <= FETCH_MAX_ATTEMPTS; attempt++) {
    try {
      return await fetchOpenSwapsOnce(indexerUrl, chain);
    } catch (err: any) {
      lastError = err;
      if (attempt < FETCH_MAX_ATTEMPTS) {
        console.warn(
          `Indexer fetch attempt ${attempt}/${FETCH_MAX_ATTEMPTS} failed for chain=${chain}: ${err.message}. Retrying in ${FETCH_RETRY_DELAY_MS}ms...`,
        );
        await new Promise(resolve => setTimeout(resolve, FETCH_RETRY_DELAY_MS));
      }
    }
  }

  throw lastError;
}

async function fetchOpenSwapsOnce(indexerUrl: string, chain: string): Promise<IndexerSwap[]> {
  const query = `
    query GetOpenSwaps($chain: String!) {
      swapss(
        where: { chain: $chain, status: "open" }
        limit: 1000
        orderBy: "entryTimestamp"
        orderDirection: "asc"
      ) {
        items {
          swapId
          marketId
          entryTimestamp
          swapTerm
          notionalAmount
          buyer
        }
        totalCount
      }
    }
  `;

  const response = await fetch(indexerUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables: { chain } }),
  });

  if (!response.ok) {
    throw new Error(`Indexer request failed: ${response.status} ${response.statusText}`);
  }

  const json: GraphQLResponse = await response.json();

  if (json.errors?.length) {
    throw new Error(`Indexer GraphQL errors: ${json.errors.map(e => e.message).join(", ")}`);
  }

  const items = json.data?.swapss?.items ?? [];
  const totalCount = json.data?.swapss?.totalCount ?? 0;

  console.log(`Indexer returned ${items.length} open swaps (totalCount: ${totalCount}) for chain=${chain}`);

  if (totalCount > 1000) {
    console.warn(`Warning: ${totalCount} open swaps exceed single-page limit of 1000. Some may be missed.`);
  }

  return items;
}

/**
 * Filter open swaps to only those that are expired (entryTimestamp + swapTerm < now).
 */
export function filterExpiredSwaps(swaps: IndexerSwap[], nowSeconds: number): IndexerSwap[] {
  return swaps.filter(s => s.entryTimestamp + s.swapTerm < nowSeconds);
}

/**
 * Group swaps by marketId.
 */
export function groupByMarket(swaps: IndexerSwap[]): Map<string, IndexerSwap[]> {
  const grouped = new Map<string, IndexerSwap[]>();
  for (const swap of swaps) {
    const existing = grouped.get(swap.marketId) ?? [];
    existing.push(swap);
    grouped.set(swap.marketId, existing);
  }
  return grouped;
}
