import { useQuery } from "@tanstack/react-query";
import { INDEXER_URL } from "~~/utils/apiBase";
import { INDEXED_CHAIN_IDS } from "~~/utils/orderBookReads";

const REFRESH_MS = 8000;
/** The indexer's page size (Ponder's most); a busier series is read in more pages. */
const PAGE = 1000;
const NO_FILLS: Fill[] = [];

export type Fill = {
  tick: number;
  notional: bigint;
  maker: string;
  taker: string;
  makerSide: number;
  /** The book's index the fill traded at. */
  indexAtFill: bigint;
  /** Block time, unix seconds. */
  time: number;
  txHash: string;
  /** Unique per fill: the indexer's event id. */
  id: string;
};

type IndexedFill = {
  id: string;
  tick: number;
  notional: string;
  maker: string;
  taker: string;
  makerSide: number;
  indexAtFill: string;
  timestamp: number;
  txHash: string;
};

/** Every fill in `book`'s series at `expiry`, oldest first, from the indexer (packages/indexer orderBookFill). */
const fetchSeriesFills = async (book: string, expiry: number, signal?: AbortSignal) => {
  const fills: Fill[] = [];
  let after: string | null = null;
  do {
    const cursor: string = after ? `, after: "${after}"` : "";
    const query = `{
      orderBookFills(where: { book: "${book.toLowerCase()}", expiry: ${expiry} }, orderBy: "timestamp", orderDirection: "asc", limit: ${PAGE}${cursor}) {
        items { id tick notional maker taker makerSide indexAtFill timestamp txHash }
        pageInfo { hasNextPage endCursor }
      }
    }`;
    const res = await fetch(INDEXER_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
      signal,
    });
    if (!res.ok) throw new Error(`Indexer ${res.status}`);
    const json = (await res.json()) as {
      errors?: { message: string }[];
      data?: { orderBookFills: { items: IndexedFill[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } };
    };
    if (json.errors?.length || !json.data) throw new Error(json.errors?.[0]?.message ?? "Indexer: no data");
    const { items, pageInfo } = json.data.orderBookFills;
    for (const f of items)
      fills.push({
        tick: f.tick,
        notional: BigInt(f.notional),
        maker: f.maker,
        taker: f.taker,
        makerSide: f.makerSide,
        indexAtFill: BigInt(f.indexAtFill),
        time: f.timestamp,
        txHash: f.txHash,
        id: f.id,
      });
    after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (after);
  return fills;
};

/**
 * Every fill in the series so far, once it has opened (`openedAt`), from the indexer, polled. None on a chain the
 * indexer doesn't record (a local fork), rather than another chain's.
 */
export const useSeriesFills = (
  book: string | undefined,
  chainId: number,
  expiry: number,
  openedAt: bigint | undefined,
) => {
  const { data } = useQuery({
    queryKey: ["seriesFills", chainId, book?.toLowerCase(), expiry],
    queryFn: ({ signal }) => fetchSeriesFills(book!, expiry, signal),
    enabled: !!book && !!openedAt && INDEXED_CHAIN_IDS.includes(chainId),
    refetchInterval: REFRESH_MS,
  });
  return data ?? NO_FILLS;
};
