import { CUMULATIVE_INDEX_ABI } from "../contracts/cumulativeIndexAbi";
import { FUNDING_RATE_ORDER_BOOK_ABI } from "../contracts/fundingRateOrderBookAbi";
import { RATE_ORDER_BOOK_ABI } from "../contracts/rateOrderBookAbi";
import { MARKET_WHITELIST } from "../market_whitelist";
import {
  type CompetitionBet,
  type CompetitionBook,
  type CompetitionBookFill,
  type CompetitionBookSeries,
  type CompetitionOrderBooks,
  type CompetitionSwap,
  firstMoveTimestamp,
} from "./competition";
import { type Address, type Client, erc20Abi } from "viem";
import { getBlock, getBlockNumber, readContract, simulateContract } from "viem/actions";

/**
 * Data for the competition scorer — one path for the leaderboard tab and `scripts/competition.ts`,
 * so the live board and the final calc read exactly the same rows. No React, no wagmi config.
 */

const NET_OUTPUTS = [
  { name: "netAmount", type: "uint256" },
  { name: "netRecipient", type: "uint8" },
] as const;

/**
 * Accrued net payments. `getFreshSwapNetAmount` refreshes the rate index first (read via eth_call), so
 * it reverts while the oracle can't be read; `getSwapNetAmount` values from stored snapshots and is the
 * fallback, so an oracle outage in the quest's final block doesn't leave a swap unvaluable forever.
 */
export const NET_AMOUNT_ABI = [
  {
    type: "function",
    name: "getFreshSwapNetAmount",
    stateMutability: "nonpayable",
    inputs: [{ name: "swapId", type: "bytes32" }],
    outputs: NET_OUTPUTS,
  },
  {
    type: "function",
    name: "getSwapNetAmount",
    stateMutability: "view",
    inputs: [{ name: "swapId", type: "bytes32" }],
    outputs: NET_OUTPUTS,
  },
] as const;

/**
 * Markets the competition scores on a chain: the allowlist only, the markets listed in the web app
 * (the quest rules count nothing else; retired markets are out), lowercased. Always enforced,
 * whatever the build.
 */
export const competitionMarketIds = (chainId: number): string[] => [
  ...new Set((MARKET_WHITELIST[chainId] ?? []).map(id => id.toLowerCase())),
];

const SWAP_FIELDS =
  "swapId originalBuyer token marketId rateType swapTerm notionalAmount buyerCollateral protocolFee liquidationBounty entryTimestamp status closedTimestamp buyerCollateralReleased netRecipient";

interface SwapRow {
  swapId: string;
  originalBuyer: string;
  token: string;
  marketId: string;
  rateType: number;
  swapTerm: number;
  notionalAmount: string;
  buyerCollateral: string;
  protocolFee: string;
  liquidationBounty: string;
  entryTimestamp: number;
  status: string;
  closedTimestamp: number | null;
  buyerCollateralReleased: string | null;
  netRecipient: number | null;
}

export const gqlString = (value: string) =>
  value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/[\x00-\x1f]/g, "");

export async function queryIndexer<T>(indexerUrl: string, query: string): Promise<T> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(indexerUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Indexer HTTP ${res.status}`);
    const json = (await res.json()) as { data?: T; errors?: { message: string }[] };
    if (json.errors?.length) throw new Error(json.errors.map(e => e.message).join("; "));
    if (!json.data) throw new Error("Indexer returned no data");
    return json.data;
  } finally {
    clearTimeout(timeoutId);
  }
}

/** Walk every page of a cursor-paginated connection (Ponder caps a page at 1000 rows); fail closed. */
export async function fetchAll<Row>(
  indexerUrl: string,
  entity: string,
  where: string,
  orderBy: string,
  fields: string,
) {
  const rows: Row[] = [];
  let after: string | null = null;
  for (let page = 0; page < 100; page++) {
    const afterArg: string = after ? `, after: "${gqlString(after)}"` : "";
    const data: Record<string, { items: Row[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }> =
      await queryIndexer(
        indexerUrl,
        `{ ${entity}(where: { ${where} }, orderBy: "${orderBy}", orderDirection: "asc", limit: 1000${afterArg}) {
          items { ${fields} } pageInfo { hasNextPage endCursor } } }`,
      );
    rows.push(...data[entity].items);
    if (!data[entity].pageInfo.hasNextPage || !data[entity].pageInfo.endCursor) return rows;
    after = data[entity].pageInfo.endCursor;
  }
  throw new Error(`${entity} pagination exceeded safety cap (100 × 1000 rows)`);
}

export interface CompetitionSwapQuery {
  indexerUrl: string;
  /** Indexer `chain` value, e.g. "mainnet". */
  chain: string;
  marketIds: readonly string[];
  startTs: number;
  endTs: number;
}

/**
 * Every swap opened in [startTs, endTs) in the given markets, oldest first, with `openNet` unset and
 * `movedAt` = its first `SwapTransferred` (wrapping included). Fail-closed: a truncated page set throws.
 */
export async function fetchCompetitionSwaps(q: CompetitionSwapQuery): Promise<CompetitionSwap[]> {
  const ids = [...new Set(q.marketIds.map(id => id.toLowerCase()))];
  if (ids.length === 0) return [];
  const chain = `chain: "${gqlString(q.chain.toLowerCase())}"`;
  const [rows, transfers] = await Promise.all([
    fetchAll<SwapRow>(
      q.indexerUrl,
      "swapss",
      `${chain}, marketId_in: [${ids.map(id => `"${gqlString(id)}"`).join(", ")}], createdTimestamp_gte: ${Math.floor(q.startTs)}, createdTimestamp_lt: ${Math.floor(q.endTs)}`,
      "createdTimestamp",
      SWAP_FIELDS,
    ),
    fetchAll<{ swapId: string; timestamp: number }>(
      q.indexerUrl,
      "swapTransferreds",
      `${chain}, timestamp_gte: ${Math.floor(q.startTs)}`,
      "timestamp",
      "swapId timestamp",
    ),
  ]);
  const transfersBySwap = new Map<string, { timestamp: number }[]>();
  for (const tr of transfers) {
    const key = tr.swapId.toLowerCase();
    transfersBySwap.set(key, [...(transfersBySwap.get(key) ?? []), { timestamp: Number(tr.timestamp) }]);
  }
  return rows.map(row => {
    const trader = row.originalBuyer.toLowerCase();
    return {
      swapId: row.swapId,
      trader,
      movedAt: firstMoveTimestamp(transfersBySwap.get(row.swapId.toLowerCase()) ?? []),
      token: row.token.toLowerCase(),
      marketId: row.marketId.toLowerCase(),
      rateType: Number(row.rateType),
      swapTerm: Number(row.swapTerm),
      notionalAmount: row.notionalAmount,
      buyerCollateral: row.buyerCollateral,
      protocolFee: row.protocolFee,
      liquidationBounty: row.liquidationBounty,
      entryTimestamp: Number(row.entryTimestamp),
      status: row.status,
      closedTimestamp: row.closedTimestamp ?? null,
      buyerCollateralReleased: row.buyerCollateralReleased ?? null,
      netRecipient: row.netRecipient ?? null,
      openNet: null,
    };
  });
}

/**
 * The newest block the indexer has processed for `chain`, from Ponder's `/status` (served next to the
 * GraphQL endpoint). A final calc must not read the indexer before it reaches the quest's end block:
 * a lagging indexer returns complete-looking pages that simply miss the latest swaps and transfers.
 */
export async function indexedBlock(indexerUrl: string, chain: string): Promise<bigint> {
  const statusUrl = indexerUrl.replace(/\/graphql\/?$/, "") + "/status";
  const res = await fetch(statusUrl);
  if (!res.ok) throw new Error(`Indexer status HTTP ${res.status} (${statusUrl})`);
  const status = (await res.json()) as Record<string, { block?: { number?: number } } | undefined>;
  const number = status[chain]?.block?.number;
  if (typeof number !== "number") throw new Error(`Indexer status has no block for chain "${chain}" (${statusUrl})`);
  return BigInt(number);
}

/**
 * The last block with a timestamp strictly before `ts` — the block a quest ending at `ts` is valued
 * at, so a close in a block at or after the end never counts as inside the window.
 */
export async function lastBlockBefore(client: Client, ts: number): Promise<bigint> {
  const stamp = async (n: bigint) => Number((await getBlock(client, { blockNumber: n })).timestamp);
  let hi = await getBlockNumber(client);
  if ((await stamp(hi)) < ts) throw new Error(`No block at or after ${ts} yet`);
  let lo = 0n;
  // Invariant: stamp(lo) < ts ≤ stamp(hi), narrowed until adjacent.
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if ((await stamp(mid)) < ts) lo = mid;
    else hi = mid;
  }
  return lo;
}

/**
 * Fill `openNet` (buyer-signed accrued net) for the given swaps, at `blockNumber` for the final calc or
 * latest for the live board: `getFreshSwapNetAmount` first, then the stored-snapshot `getSwapNetAmount`
 * if the fresh read reverts. A swap neither can value (e.g. expired with no maturity snapshot) gets
 * `openNet` null, which the scorer reports as pending rather than as zero.
 */
export async function valueOpenSwaps(
  client: Client,
  swapCore: Address,
  swaps: readonly CompetitionSwap[],
  { blockNumber, concurrency = 6 }: { blockNumber?: bigint; concurrency?: number } = {},
): Promise<Map<string, bigint | null>> {
  const out = new Map<string, bigint | null>();
  const signed = ([netAmount, netRecipient]: readonly [bigint, number]) =>
    netRecipient === 0 ? -netAmount : netAmount;
  let next = 0;
  const worker = async () => {
    while (next < swaps.length) {
      const swap = swaps[next++];
      const args = [swap.swapId as `0x${string}`] as const;
      try {
        const { result } = await simulateContract(client, {
          address: swapCore,
          abi: NET_AMOUNT_ABI,
          functionName: "getFreshSwapNetAmount",
          args,
          blockNumber,
        });
        out.set(swap.swapId, signed(result));
      } catch {
        try {
          const result = await readContract(client, {
            address: swapCore,
            abi: NET_AMOUNT_ABI,
            functionName: "getSwapNetAmount",
            args,
            blockNumber,
          });
          out.set(swap.swapId, signed(result));
        } catch {
          out.set(swap.swapId, null);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, swaps.length) }, worker));
  return out;
}

/** Copy of `swaps` with `openNet` taken from `values` (swaps not in the map are left as they are). */
export const withOpenNet = (swaps: readonly CompetitionSwap[], values: ReadonlyMap<string, bigint | null>) =>
  swaps.map(s => (values.has(s.swapId) ? { ...s, openNet: values.get(s.swapId) ?? null } : s));

const BOOK_FILL_FIELDS =
  "id book expiry maker taker makerSide notional indexAtFill fixedLeg indexUnits fee rebate timestamp txHash";

export interface CompetitionBookQuery {
  indexerUrl: string;
  /** Lowercased book addresses. */
  books: readonly string[];
  startTs: number;
  endTs: number;
}

/**
 * Every fill before `endTs` in a series still running at `startTs`, on the given books, and those series. Fills
 * opened before the start are kept: a trade closed in the window must be matched against what it closes. Fail-closed:
 * a truncated page set, or a fill whose series is missing, throws.
 */
export async function fetchCompetitionBookActivity(
  q: CompetitionBookQuery,
): Promise<Pick<CompetitionOrderBooks, "fills" | "series">> {
  const books = [...new Set(q.books.map(b => b.toLowerCase()))];
  if (books.length === 0) return { fills: [], series: new Map() };
  const inBooks = `book_in: [${books.map(b => `"${gqlString(b)}"`).join(", ")}]`;
  const start = Math.floor(q.startTs);
  type FillRow = Omit<CompetitionBookFill, "expiry" | "makerSide" | "timestamp"> & {
    expiry: number | string;
    makerSide: number | string;
    timestamp: number | string;
  };
  type SeriesRow = Omit<CompetitionBookSeries, "finalizedAt"> & {
    book: string;
    expiry: number | string;
    finalizedAt: number | string | null;
  };
  const [fillRows, seriesRows] = await Promise.all([
    fetchAll<FillRow>(
      q.indexerUrl,
      "orderBookFills",
      `${inBooks}, expiry_gt: ${start}, timestamp_lt: ${Math.floor(q.endTs)}`,
      "timestamp",
      BOOK_FILL_FIELDS,
    ),
    fetchAll<SeriesRow>(
      q.indexerUrl,
      "orderBookSeriess",
      `${inBooks}, expiry_gt: ${start}`,
      "expiry",
      "book expiry indexLo indexHi settlementIndex finalizedAt",
    ),
  ]);
  const series = new Map<string, CompetitionBookSeries>();
  for (const s of seriesRows) {
    series.set(`${s.book.toLowerCase()}-${Number(s.expiry)}`, {
      indexLo: s.indexLo,
      indexHi: s.indexHi,
      settlementIndex: s.settlementIndex ?? null,
      finalizedAt: s.finalizedAt === null || s.finalizedAt === undefined ? null : Number(s.finalizedAt),
    });
  }
  const fills = fillRows.map(f => ({
    ...f,
    book: f.book.toLowerCase(),
    maker: f.maker.toLowerCase(),
    taker: f.taker.toLowerCase(),
    expiry: Number(f.expiry),
    makerSide: Number(f.makerSide),
    timestamp: Number(f.timestamp),
  }));
  for (const f of fills) {
    if (!series.has(`${f.book}-${f.expiry}`)) throw new Error(`Order book series ${f.book}-${f.expiry} not indexed`);
  }
  return { fills, series };
}

/**
 * Each book's collateral token and decimals, and its index as of `blockNumber` (latest when unset) with the time it
 * stands for: the index open trades are valued at, so the final calc values them at the quest's last block, as it does
 * open swaps. A cumulative book reads its index source at that block; a funding book its latest reported hour by then
 * (that hour's start is the time). An index that can't be read leaves `index` null and those trades pending.
 */
export async function readCompetitionBooks(
  client: Client,
  books: readonly { book: string; kind: CompetitionBook["kind"] }[],
  { blockNumber }: { blockNumber?: bigint } = {},
): Promise<Map<string, CompetitionBook>> {
  const block = await getBlock(client, blockNumber === undefined ? {} : { blockNumber });
  const blockTime = Number(block.timestamp);
  const out = new Map<string, CompetitionBook>();
  await Promise.all(
    books.map(async ({ book, kind }) => {
      const address = book as Address;
      // Immutable on the book, so read at the latest block.
      const token = await readContract(client, { address, abi: RATE_ORDER_BOOK_ABI, functionName: "collateralToken" });
      const decimals = await readContract(client, { address: token, abi: erc20Abi, functionName: "decimals" });
      let index: CompetitionBook["index"] = null;
      try {
        if (kind === "cumulative") {
          const source = await readContract(client, { address, abi: RATE_ORDER_BOOK_ABI, functionName: "indexSource" });
          const [value, valid] = await readContract(client, {
            address: source,
            abi: CUMULATIVE_INDEX_ABI,
            functionName: "getCumulativeIndex",
            blockNumber: block.number,
          });
          if (valid && value > 0n) index = { value, at: blockTime };
        } else {
          // The hour in progress is usually not reported yet; the one before it is.
          const hour = Math.floor(blockTime / 3600);
          for (const h of [hour, hour - 1]) {
            const [value, available] = await readContract(client, {
              address,
              abi: FUNDING_RATE_ORDER_BOOK_ABI,
              functionName: "indexAt",
              args: [BigInt(h)],
              blockNumber: block.number,
            });
            if (available) {
              index = { value, at: h * 3600 };
              break;
            }
          }
        }
      } catch {
        index = null;
      }
      out.set(book.toLowerCase(), { kind, token: token.toLowerCase(), decimals: Number(decimals), index });
    }),
  );
  return out;
}

/**
 * Rate Up/Down stakes in the window. Returns none until RateUpDown is deployed on Ethereum and its
 * `BetPlaced` / `RoundSettled` events are indexed (PR #1418); every category already scores bets.
 */
export async function fetchCompetitionBets(): Promise<CompetitionBet[]> {
  return [];
}
