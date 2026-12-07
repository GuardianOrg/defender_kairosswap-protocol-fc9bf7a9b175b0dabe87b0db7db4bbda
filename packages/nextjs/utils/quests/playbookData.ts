import deployedContracts from "../../contracts/deployedContracts";
import { RATE_ORDER_BOOK_ABI } from "../../contracts/rateOrderBookAbi";
import {
  type CompetitionOrderBooks,
  type CompetitionSwap,
  HORIZON_QUEST,
  NO_ORDER_BOOKS,
  swapsNeedingValuation,
} from "../competition";
import { competitionBooks } from "../competitionBooks";
import {
  competitionMarketIds,
  fetchAll,
  fetchCompetitionBookActivity,
  fetchCompetitionSwaps,
  gqlString,
  lastBlockBefore,
  readCompetitionBooks,
  valueOpenSwaps,
  withOpenNet,
} from "../competitionData";
import { getFixedRateLoanRouter } from "../fixedRateLoan/router";
import { DAY_SECONDS, type PlaybookQuestConfig } from "./playbookQuest";
import { playbookSchedule } from "./playbookSchedule";
import { type Address, type Client, erc20Abi } from "viem";
import { readContract } from "viem/actions";

/**
 * The Playbook Quest's reads: one pipeline for the dashboard (in the browser), the referral boosts (a server route) and
 * the final calc (a script), so all three score the same trades. Built on the Horizon Quest's fetchers.
 */

/**
 * The quest window: its dates, or, unscheduled (a preview host before launch), one that started six days before
 * `now`'s UTC day, so testers see their recent trades count. Fixed per UTC day.
 */
export const playbookWindow = (
  config: PlaybookQuestConfig,
  now: number,
): { startTs: number; endTs: number; scheduled: boolean } => {
  const schedule = playbookSchedule();
  if (schedule) return { ...schedule, scheduled: true };
  const startTs = Math.floor(now / DAY_SECONDS) * DAY_SECONDS - 6 * DAY_SECONDS;
  return { startTs, endTs: startTs + config.durationDays * DAY_SECONDS, scheduled: false };
};

/** What the quest scores: every quest-market swap and Predict fill in the window, as the Horizon fetchers read them. */
export interface PlaybookSnapshot {
  /** Quest-market swaps opened in the window, open ones valued (withOpenNet). */
  swaps: CompetitionSwap[];
  /** Swaps the Borrow Fixed router opened (lowercased ids). */
  routerLoans: Set<string>;
  /** Every Predict book's fills, series and state (Horizon's books: 1-day and 7-day alike). */
  orderBooks: CompetitionOrderBooks;
  /** Each Predict book's series length, seconds, by lowercased address: a 1-day book's trades are 24h predictions. */
  bookSpacing: ReadonlyMap<string, number>;
}

/** Kept between reads: a book's spacing and the quest's end blocks never change once known. */
export interface PlaybookReadCache {
  bookSpacing?: ReadonlyMap<string, number>;
  endBlock?: bigint;
  bookEndBlock?: bigint;
}

/** Swaps the Borrow Fixed router opened in the window (`caller` is the router; the wallet is `originalBuyer`). */
export const fetchRouterLoanIds = async (
  indexerUrl: string,
  chain: string,
  router: string,
  startTs: number,
  endTs: number,
): Promise<Set<string>> => {
  const rows = await fetchAll<{ swapId: string }>(
    indexerUrl,
    "swapss",
    `chain: "${gqlString(chain)}", caller: "${gqlString(router.toLowerCase())}", createdTimestamp_gte: ${Math.floor(startTs)}, createdTimestamp_lt: ${Math.floor(endTs)}`,
    "createdTimestamp",
    "swapId",
  );
  return new Set(rows.map(r => r.swapId.toLowerCase()));
};

/**
 * Each Predict book's series length (its on-chain `seriesSpacing`, fixed at deploy), by address. Every book's trades
 * count toward P/L and friends' volume, as Horizon reads them; only a 1-day book's are 24h predictions (`taskOf`).
 */
export const readBookSpacing = async (
  bookClient: Client,
  books: readonly { book: string }[],
): Promise<Map<string, number>> => {
  const spacings = await Promise.all(
    books.map(b =>
      readContract(bookClient, { address: b.book as Address, abi: RATE_ORDER_BOOK_ABI, functionName: "seriesSpacing" }),
    ),
  );
  return new Map(books.map((b, i) => [b.book.toLowerCase(), Number(spacings[i])]));
};

/**
 * Reads the quest window's trades up to `t` (open positions valued now, or at the quest's last block once it has
 * ended). Throws when a chain it needs can't be read, so a caller never scores a silently short set.
 */
export async function fetchPlaybookSnapshot(o: {
  config: PlaybookQuestConfig;
  indexerUrl: string;
  /** The indexer's name for the swaps' chain. */
  chain: string;
  /** The swaps' chain (valuation); the order books' chain. */
  client: Client | undefined;
  bookClient: Client | undefined;
  window: { startTs: number; endTs: number };
  t: number;
  cache: PlaybookReadCache;
}): Promise<PlaybookSnapshot> {
  const { config, indexerUrl, chain, client, bookClient, window, t, cache } = o;
  const ended = t >= window.endTs;
  const swapCoreAddress = (deployedContracts as Record<number, Record<string, { address: Address } | undefined>>)[
    config.chainId
  ]?.SwapCore?.address;
  const router = getFixedRateLoanRouter(config.chainId);
  const [rows, routerLoans] = await Promise.all([
    fetchCompetitionSwaps({
      indexerUrl,
      chain,
      marketIds: competitionMarketIds(config.chainId),
      startTs: window.startTs,
      endTs: window.endTs,
    }),
    router
      ? fetchRouterLoanIds(indexerUrl, chain, router, window.startTs, window.endTs)
      : Promise.resolve(new Set<string>()),
  ]);
  if (client && ended && cache.endBlock === undefined) cache.endBlock = await lastBlockBefore(client, window.endTs);
  const toValue = swapsNeedingValuation(rows, window.startTs, Math.min(t, window.endTs));
  const values =
    client && swapCoreAddress && toValue.length > 0
      ? await valueOpenSwaps(client, swapCoreAddress, toValue, { blockNumber: cache.endBlock })
      : new Map();
  let orderBooks: CompetitionOrderBooks = NO_ORDER_BOOKS;
  let bookSpacing: ReadonlyMap<string, number> = new Map();
  // Every book Horizon reads: a 7-day book's trades count toward P/L and friends' volume too.
  const books = competitionBooks(config.orderBookChainId);
  if (books.length > 0) {
    // Without the books' chain the quest would silently drop Predict trades: fail instead.
    if (!bookClient) throw new Error(`No client for chain ${config.orderBookChainId}`);
    bookSpacing = cache.bookSpacing ??= await readBookSpacing(bookClient, books);
    if (ended && cache.bookEndBlock === undefined) cache.bookEndBlock = await lastBlockBefore(bookClient, window.endTs);
    const [activity, state] = await Promise.all([
      fetchCompetitionBookActivity({
        indexerUrl,
        books: books.map(b => b.book),
        startTs: window.startTs,
        endTs: window.endTs,
      }),
      readCompetitionBooks(bookClient, books, { blockNumber: cache.bookEndBlock }),
    ]);
    orderBooks = { ...activity, books: state };
  }
  return { swaps: withOpenNet(rows, values), routerLoans, orderBooks, bookSpacing };
}

/** The decimals of the $1 tokens the quest prices (the Horizon Quest's `parTokens`), read once on-chain. */
export const readParDecimals = async (client: Client, tokens: Iterable<string>): Promise<Map<string, number>> => {
  const out = new Map<string, number>();
  for (const token of new Set([...tokens].map(t => t.toLowerCase()))) {
    if (!HORIZON_QUEST.parTokens.has(token)) continue;
    out.set(
      token,
      Number(await readContract(client, { address: token as Address, abi: erc20Abi, functionName: "decimals" })),
    );
  }
  return out;
};
