import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { formatUnits } from "viem";
import { KRYSTALS_ORDER_BOOKS, krystalsSwapChains, krystalsSwapMarkets, krystalsSwapTokens } from "~~/krystals_config";
import { INDEXER_URL } from "~~/utils/apiBase";
import { fetchAll, gqlString, queryIndexer } from "~~/utils/competitionData";
import {
  KRYSTALS_CHAIN_ID,
  earningPerDay,
  fetchKrystalsLatest,
  fetchKrystalsTree,
  getKrystalsDistributor,
  krystalsSupply,
} from "~~/utils/krystals/distributor";
import { KRYSTAL_DECIMALS } from "~~/utils/krystals/season0";
import { orderBookKind } from "~~/utils/krystals/season1";
import {
  BoardActivity,
  BoardBook,
  BoardSwap,
  LeaderboardEntry,
  buildLeaderboard,
  predictActivity,
  swapActivity,
  unpricedTokens,
} from "~~/utils/leaderboard";
import type { BookFill, BookSeries } from "~~/utils/orderBookTrades";
import { usdPriceOrPar } from "~~/utils/tokenWhitelist";

/** Open positions keep adding hold time, so standings re-derive on this cadence without refetching. */
const TICK_MS = 60_000;
/** Trades and Krystals are re-read on this cadence, so closes and claims show up on a long-open page. */
const REFRESH_MS = 5 * 60_000;
/** latest.json changes at most every 6 hours. */
const LATEST_REFRESH_MS = 5 * 60_000;

const nowSeconds = () => Math.floor(Date.now() / 1000);

export interface LeaderboardData {
  /** Ranked entries (see `buildLeaderboard`); empty until loaded. */
  entries: LeaderboardEntry[];
  isLoading: boolean;
  /** A fetch failed, or some swap cannot be valued — never a silently shorter board. */
  unavailable: boolean;
}

interface BoardData {
  activity: BoardActivity[];
  /** Lowercased wallet → KTK held (every Krystal claimed), 18-decimal units. */
  held: Map<string, bigint>;
  /** Lowercased wallet → what the distributor has minted to it, 18-decimal units. */
  distributorClaimed: Map<string, bigint>;
}

/**
 * Swaps in the markets that earn Krystals on each chain, in the listed swap tokens (krystals_config.ts), as the
 * krystals lambda reads them. `originalBuyer` is required, with no fallback to `buyer`: while a position is wrapped
 * `buyer` is the wrapper contract, which must never be ranked. Valued at the indexer's price, or par without one;
 * a token with no known decimals fails the load rather than dropping its swaps.
 */
async function fetchSwapActivity(): Promise<BoardActivity[]> {
  return Promise.all(
    krystalsSwapChains().map(async ({ chainId, indexer: chain }) => {
      const ids = [...krystalsSwapMarkets(chainId)];
      if (ids.length === 0) return { positions: [], volume: [] };
      const onChain = `chain: "${gqlString(chain)}"`;
      const [rows, priced] = await Promise.all([
        fetchAll<{
          swapId: string;
          originalBuyer: string;
          token: string;
          notionalAmount: string;
          buyerCollateral: string;
          entryTimestamp: number;
          swapTerm: number;
          status: string;
          closedTimestamp: number | null;
        }>(
          INDEXER_URL,
          "swapss",
          `${onChain}, marketId_in: [${ids.map(id => `"${gqlString(id)}"`).join(", ")}]`,
          "createdTimestamp",
          "swapId originalBuyer token notionalAmount buyerCollateral entryTimestamp swapTerm status closedTimestamp",
        ),
        queryIndexer<{
          tokenPriceSnapshots: { items: { token: string; priceUsd: number | null }[] };
          tokenMetricss: { items: { token: string; decimals: number }[] };
        }>(
          INDEXER_URL,
          `{ tokenPriceSnapshots(where: { ${onChain} }, limit: 1000) { items { token priceUsd } }
             tokenMetricss(where: { ${onChain} }, limit: 1000) { items { token decimals } } }`,
        ),
      ]);
      const tokens = krystalsSwapTokens(chainId);
      const swaps: BoardSwap[] = rows
        .filter(row => tokens.has(row.token.toLowerCase()))
        .map(row => ({
          swapId: row.swapId,
          trader: row.originalBuyer.toLowerCase(),
          token: row.token.toLowerCase(),
          notionalAmount: row.notionalAmount,
          buyerCollateral: row.buyerCollateral,
          entryTimestamp: Number(row.entryTimestamp),
          swapTerm: Number(row.swapTerm),
          status: row.status,
          closedTimestamp: row.closedTimestamp === null ? null : Number(row.closedTimestamp),
        }));
      const decimals = new Map(priced.tokenMetricss.items.map(i => [i.token.toLowerCase(), Number(i.decimals)]));
      const prices = new Map(
        priced.tokenPriceSnapshots.items.map(i => [i.token.toLowerCase(), Number(i.priceUsd ?? 0)]),
      );
      const pricing = {
        decimals: (token: string) => decimals.get(token),
        usdPrice: (t: string) => usdPriceOrPar(prices, t),
      };
      const unpriced = unpricedTokens(swaps, pricing);
      if (unpriced.length > 0) throw new Error(`No decimals for swap token(s) on ${chain}: ${unpriced.join(", ")}`);
      return swapActivity(swaps, pricing);
    }),
  );
}

/** Predict trades on every order book that earns Krystals (krystals_config.ts), wherever it is deployed. */
async function fetchPredictActivity(): Promise<BoardActivity> {
  const books: Record<string, BoardBook> = Object.fromEntries(
    Object.entries(KRYSTALS_ORDER_BOOKS)
      .filter(([, book]) => book.earns)
      .map(([address, book]) => [address, { kind: orderBookKind(book.name), decimals: book.decimals }]),
  );
  const addresses = Object.keys(books);
  if (addresses.length === 0) return { positions: [], volume: [] };
  const inBooks = `book_in: [${addresses.map(book => `"${gqlString(book)}"`).join(", ")}]`;
  const [fills, series] = await Promise.all([
    fetchAll<BookFill>(
      INDEXER_URL,
      "orderBookFills",
      inBooks,
      "timestamp",
      "id book expiry maker taker makerSide notional indexAtFill fixedLeg indexUnits fee rebate timestamp txHash",
    ),
    fetchAll<BookSeries & { book: string; expiry: number }>(
      INDEXER_URL,
      "orderBookSeriess",
      inBooks,
      "expiry",
      "book expiry indexLo indexHi settlementIndex finalizedAt",
    ),
  ]);
  return predictActivity(
    fills.map(f => ({
      ...f,
      book: f.book.toLowerCase(),
      maker: f.maker.toLowerCase(),
      taker: f.taker.toLowerCase(),
      expiry: Number(f.expiry),
      makerSide: Number(f.makerSide),
      timestamp: Number(f.timestamp),
    })),
    series.map(s => ({
      ...s,
      book: s.book.toLowerCase(),
      expiry: Number(s.expiry),
      settlementIndex: s.settlementIndex ?? null,
      finalizedAt: s.finalizedAt === null || s.finalizedAt === undefined ? null : Number(s.finalizedAt),
    })),
    books,
  );
}

/**
 * Krystals claimed: every wallet's KTK, which the indexer tracks on Base. And what the distributor has minted to each
 * wallet: its mints carry the reason "points" (KrystalsDistributor.MINT_REASON), which no other minter uses.
 */
async function fetchKrystalsHeld(): Promise<Pick<BoardData, "held" | "distributorClaimed">> {
  const [holders, mints] = await Promise.all([
    fetchAll<{ address: string; balance: string }>(
      INDEXER_URL,
      "krystalHolders",
      `balance_gt: "0"`,
      "address",
      "address balance",
    ),
    fetchAll<{ to: string; amount: string }>(INDEXER_URL, "krystalMints", `reason: "points"`, "timestamp", "to amount"),
  ]);
  const distributorClaimed = new Map<string, bigint>();
  for (const m of mints) {
    const to = m.to.toLowerCase();
    distributorClaimed.set(to, (distributorClaimed.get(to) ?? 0n) + BigInt(m.amount));
  }
  return { held: new Map(holders.map(h => [h.address.toLowerCase(), BigInt(h.balance)])), distributorClaimed };
}

async function fetchBoardData(): Promise<BoardData> {
  const [swaps, predict, krystals] = await Promise.all([
    fetchSwapActivity(),
    fetchPredictActivity(),
    fetchKrystalsHeld(),
  ]);
  return { activity: [...swaps, predict], ...krystals };
}

const whole = (units: bigint) => Number(formatUnits(units, KRYSTAL_DECIMALS));

/**
 * The all-time leaderboard's data: every wallet that has traded where Krystals are earned, ranked by Krystals claimed,
 * with its swaps and Predict trades as shared metrics and its current earning rate. Reads the chains Krystals are
 * earned on from the indexer, whatever network the wallet is on, or with no wallet at all.
 */
export function useLeaderboard(): LeaderboardData {
  const board = useQuery({
    queryKey: ["krystalsLeaderboard", INDEXER_URL],
    queryFn: fetchBoardData,
    staleTime: REFRESH_MS,
    refetchInterval: REFRESH_MS,
  });

  // The same file and cache key as the portfolio's Krystals card (useKrystalsData); only one published for this
  // distributor speaks for it.
  const distributor = getKrystalsDistributor();
  const latest = useQuery({
    queryKey: ["krystalsLatest", distributor],
    queryFn: fetchKrystalsLatest,
    enabled: Boolean(distributor),
    refetchInterval: LATEST_REFRESH_MS,
  });
  const latestForDistributor =
    latest.data &&
    latest.data.chainId === KRYSTALS_CHAIN_ID &&
    latest.data.distributor?.toLowerCase() === distributor?.toLowerCase()
      ? latest.data
      : null;

  // Each wallet's lifetime total at the latest root (the same tree file and cache key as useKrystalsData). Its leaf
  // less what the distributor has minted to it is what it can still claim.
  const root = latestForDistributor?.root;
  const tree = useQuery({
    queryKey: ["krystalsTree", distributor, root],
    queryFn: () => fetchKrystalsTree(root!, distributor!),
    enabled: Boolean(distributor && root),
    staleTime: query => (query.state.data ? Infinity : 0),
  });

  const [nowSec, setNowSec] = useState(nowSeconds);
  useEffect(() => {
    const id = setInterval(() => setNowSec(nowSeconds()), TICK_MS);
    return () => clearInterval(id);
  }, []);
  // Fresh rows are scored against the time they arrived, not the last tick.
  useEffect(() => {
    if (board.dataUpdatedAt) setNowSec(nowSeconds());
  }, [board.dataUpdatedAt]);

  const entries = useMemo(() => {
    if (!board.data) return [];
    const cumulative = new Map(
      Object.entries(tree.data?.claims ?? {}).map(([account, claim]) => [account, BigInt(claim.cumulative)]),
    );
    const supply = krystalsSupply({
      held: board.data.held,
      distributorClaimed: board.data.distributorClaimed,
      cumulative,
    });
    const earning = latestForDistributor ? earningPerDay(latestForDistributor, nowSec) : null;
    return buildLeaderboard(
      board.data.activity,
      {
        claimed: new Map(supply.accounts.map(a => [a.account, whole(a.held)])),
        claimable: new Map(supply.accounts.map(a => [a.account, whole(a.claimable)])),
        earningPerDay: earning,
      },
      nowSec,
    );
  }, [board.data, tree.data, latestForDistributor, nowSec]);

  // The ranking needs the tree whenever a root is published: never rank on claimed alone while it loads or fails.
  const treePending = Boolean(distributor) && (latest.isPending || (Boolean(root) && tree.isPending));
  const treeFailed =
    (Boolean(distributor) && !latest.data && latest.isError) || (Boolean(root) && (tree.isError || tree.data === null));
  // A failed background refresh keeps the last standings on screen; only a failed first load is unavailable.
  return {
    entries,
    isLoading: board.isPending || treePending,
    unavailable: (!board.data && board.isError) || treeFailed,
  };
}
