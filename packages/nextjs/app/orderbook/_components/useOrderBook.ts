import { useMemo } from "react";
import { useSeriesFills } from "./useSeriesFills";
import { useQuery } from "@tanstack/react-query";
import { type Address, erc20Abi, zeroAddress } from "viem";
import { useAccount, useBlock, usePublicClient, useReadContract, useReadContracts } from "wagmi";
import { CUMULATIVE_INDEX_ABI } from "~~/contracts/cumulativeIndexAbi";
import { FUNDING_RATE_ORDER_BOOK_ABI } from "~~/contracts/fundingRateOrderBookAbi";
import { MULTICALL3_TIMESTAMP_ABI } from "~~/contracts/multicall3Abi";
import { RATE_ORDER_BOOK_ABI } from "~~/contracts/rateOrderBookAbi";
import {
  AAVE_ADAPTER_ABI,
  AAVE_POOL_ABI,
  COMET_ABI,
  COMPOUND_ADAPTER_ABI,
  FUNDING_SOURCE_ABI,
  INDEXED_CHAIN_IDS,
  aaveRate,
  cometRate,
  fetchSeriesOrders,
  fundingRate,
  indexGrowthRate,
  seedOrders,
} from "~~/utils/orderBookReads";
import type { BookProfile } from "~~/utils/orderBooks";
import {
  Account,
  type BookKind,
  HOUR,
  Order,
  Series,
  type SeriesSchedule,
  bookMath,
  carryIndex,
  deriveBook,
  seriesExpiry,
} from "~~/utils/rateOrderBook";

const REFRESH_MS = 4000;

/**
 * A book's series at `expiry`, in the app's one shape: the two books return different structs (only the
 * cumulative one records settlement observations), so each is read with its own ABI.
 */
export const useBookSeries = (
  kind: BookKind,
  book: string | undefined,
  chainId: number,
  expiries: number[],
  enabled = true,
  refetchInterval = REFRESH_MS,
) => {
  const on = enabled && !!book;
  const args = (expiry: number) => [BigInt(expiry)] as const;
  const cumulative = useReadContracts({
    allowFailure: false,
    contracts: expiries.map(
      e =>
        ({
          address: book ?? zeroAddress,
          abi: RATE_ORDER_BOOK_ABI,
          functionName: "getSeries",
          args: args(e),
          chainId,
        }) as const,
    ),
    query: { enabled: on && kind === "cumulative", refetchInterval },
  });
  const funding = useReadContracts({
    allowFailure: false,
    contracts: expiries.map(
      e =>
        ({
          address: book ?? zeroAddress,
          abi: FUNDING_RATE_ORDER_BOOK_ABI,
          functionName: "getSeries",
          args: args(e),
          chainId,
        }) as const,
    ),
    query: { enabled: on && kind === "funding", refetchInterval },
  });
  const read = kind === "funding" ? funding : cumulative;
  return {
    series: read.data as Series[] | undefined,
    refetch: () => void read.refetch(),
  };
};

/**
 * Each of `books`' series schedule (its seriesSpacing and expiryOffset), by lowercased address, and whether reading
 * them has failed (it is retried on the next mount or focus, or by `retry`, loading again meanwhile). Both are fixed at
 * deploy, so they are read once and kept.
 */
export const useBookSchedules = (chainId: number, books: readonly string[]) => {
  const { data, isError, refetch } = useReadContracts({
    allowFailure: false,
    contracts: books.flatMap(book => [
      { address: book, abi: RATE_ORDER_BOOK_ABI, functionName: "seriesSpacing", chainId } as const,
      { address: book, abi: RATE_ORDER_BOOK_ABI, functionName: "expiryOffset", chainId } as const,
    ]),
    query: { enabled: books.length > 0, staleTime: Infinity },
  });
  const schedules = useMemo(
    () =>
      data === undefined
        ? undefined
        : new Map<string, SeriesSchedule>(
            books.map((book, i) => [
              book.toLowerCase(),
              { spacing: Number(data[2 * i]), offset: Number(data[2 * i + 1]) },
            ]),
          ),
    [data, books],
  );
  return { schedules, failed: isError && data === undefined, retry: () => void refetch() };
};

/** Calldata bytes per Multicall3 aggregate in the book's first view, as the app's transport sizes them (services/web3/wagmiConfig.tsx). */
const SEED_BATCH_BYTES = 512;
const NO_ORDERS: Order[] = [];
/** How long the indexer's last answer stands while its later ones fail. */
const INDEXER_STALE_MS = 30_000;

/**
 * The book's resting orders in the series at `expiry`, from the indexer (fetchSeriesOrders): one request however long
 * the series has run, polled every `refetchInterval` (`false`: read once per (re)start and on a refetch). On a chain
 * the indexer doesn't record (a local fork), or while it can't answer, the orders near the best prices, read from the
 * book itself, stand in (`seed: false` skips them, for a caller that only needs totals: MarketTabs), and `loaded`
 * stays false, so a side with none showing isn't taken for an empty one. An answer stops standing once the indexer's
 * later answers have failed for INDEXER_STALE_MS, so an outage or a stalled indexer never leaves old orders quoted.
 */
export const useSeriesOrders = (
  book: string | undefined,
  chainId: number,
  expiry: number | undefined,
  refetchInterval: number | false = REFRESH_MS,
  { seed = true }: { seed?: boolean } = {},
) => {
  const client = usePublicClient({ chainId });
  const onIndexedChain = INDEXED_CHAIN_IDS.includes(chainId);
  const indexed = useQuery({
    queryKey: ["seriesOrders", chainId, book?.toLowerCase(), expiry],
    queryFn: ({ signal }) => fetchSeriesOrders(book!, chainId, expiry!, signal),
    enabled: !!book && expiry !== undefined && onIndexedChain,
    refetchInterval,
    retry: 1,
  });
  // React Query keeps the last answer through failed refetches: it stands only until those have gone on too long.
  const current =
    indexed.data !== undefined && (!indexed.isError || Date.now() - indexed.dataUpdatedAt < INDEXER_STALE_MS);
  const fallback = !!book && expiry !== undefined && seed && !current && (!onIndexedChain || indexed.isError);
  const { data: maxTick } = useReadContract({
    address: book ?? zeroAddress,
    abi: RATE_ORDER_BOOK_ABI,
    functionName: "maxTick",
    chainId,
    query: { enabled: fallback },
  });
  const firstView = useQuery({
    queryKey: ["seriesOrdersFirstView", chainId, book?.toLowerCase(), expiry],
    queryFn: () =>
      seedOrders(client!, book as Address, BigInt(expiry!), Number(maxTick), undefined, {
        batchSize: SEED_BATCH_BYTES,
      }),
    enabled: fallback && !!client && maxTick !== undefined,
    refetchInterval,
  });
  return {
    orders: (current ? indexed.data?.orders : fallback ? firstView.data : undefined) ?? NO_ORDERS,
    /** Every order in the series is known (the indexer has answered, recently), not just those near the best prices. */
    loaded: current,
    /**
     * The fullest view there is has arrived: every order, or, while the indexer is out (or on a chain it doesn't
     * record), the orders near the best prices read from the book, which `loaded` never covers.
     */
    answered: current || (fallback && firstView.data !== undefined),
    refetch: () => {
      // A refetch runs even while the query is disabled: never ask the indexer for another chain's book.
      if (onIndexedChain && book && expiry !== undefined) void indexed.refetch();
      if (fallback) void firstView.refetch();
    },
  };
};

export type OrderBookData = ReturnType<typeof useOrderBook>;

/** A book whose schedule has loaded, so the series it trades now is known. */
export type ScheduledBook = OrderBookData & { expiry: number };

export const isScheduled = <T extends OrderBookData>(data: T): data is T & { expiry: number } =>
  data.expiry !== undefined;

/**
 * `trades: false` skips the series' fill history, for a view that only quotes the book (the predict cards);
 * `refetchInterval` slows the live reads for a view that isn't trading; `pollWhenClosed: false` stops polling
 * what only a trade needs (the orders, the account, the wallet, the index) while the series isn't trading.
 */
export const useOrderBook = (
  profile: BookProfile,
  book: string | undefined,
  chainId: number,
  {
    trades = true,
    refetchInterval = REFRESH_MS,
    pollWhenClosed = true,
  }: { trades?: boolean; refetchInterval?: number; pollWhenClosed?: boolean } = {},
) => {
  const { address } = useAccount();
  const enabled = !!book;
  const funding = profile.kind === "funding";
  const contract = { address: book ?? zeroAddress, abi: RATE_ORDER_BOOK_ABI, chainId } as const;
  const fundingContract = { address: book ?? zeroAddress, abi: FUNDING_RATE_ORDER_BOOK_ABI, chainId } as const;

  // Chain time, not wall-clock: a local fork's clock moves with evm_increaseTime.
  const { data: block } = useBlock({ chainId, watch: true, query: { enabled } });
  const now = block ? Number(block.timestamp) : Math.floor(Date.now() / 1000);
  const books = useMemo(() => (book ? [book] : []), [book]);
  const { schedules, failed: scheduleFailed } = useBookSchedules(chainId, books);
  const schedule = schedules?.get(book?.toLowerCase() ?? "");
  // Unknown until the schedule loads: everything read for the series waits for it.
  const expiry = schedule && seriesExpiry(now, schedule);
  const exp = BigInt(expiry ?? 0);
  const account = address ?? zeroAddress;
  const hour = Math.floor(now / HOUR);

  // Views both books share, read through the cumulative book's ABI (same selectors and encoding).
  const { data: config } = useReadContracts({
    allowFailure: false,
    contracts: [
      { ...contract, functionName: "tickSize" },
      { ...contract, functionName: "maxTick" },
      { ...contract, functionName: "collateralToken" },
      { ...contract, functionName: "indexSource" },
      { ...contract, functionName: "cutoff" },
      { ...contract, functionName: "minOrderNotional" },
      { ...contract, functionName: "seriesLength" },
      { ...contract, functionName: "bandHalfWidth" },
    ],
    query: { enabled },
  });
  const [tickSize, maxTick, collateralToken, indexSource, cutoff, minOrderNotional, seriesLength, bandHalfWidth] =
    config ?? [];
  const { data: minRate } = useReadContract({
    ...fundingContract,
    functionName: "minRate",
    query: { enabled: enabled && funding },
  });
  const math = useMemo(
    () =>
      tickSize === undefined || (funding && minRate === undefined)
        ? undefined
        : bookMath(profile.kind, tickSize, funding ? BigInt(minRate!) : 0n),
    [profile.kind, funding, tickSize, minRate],
  );
  // The series that expired most recently before this one.
  const prevExpiry = expiry === undefined ? undefined : expiry - schedule!.spacing;

  const { series: seriesPair, refetch: refetchSeries } = useBookSeries(
    profile.kind,
    book,
    chainId,
    expiry === undefined ? [] : [expiry, prevExpiry!],
    expiry !== undefined,
    refetchInterval,
  );
  const [seriesRaw, prevSeriesRaw] = seriesPair ?? [];

  // Not yet open, or past its cutoff; until the series and cutoff load, it counts as trading. The series and the
  // current rate keep polling regardless, so the view notices it open and the rate stays live.
  const closed =
    !!seriesRaw &&
    expiry !== undefined &&
    cutoff !== undefined &&
    (seriesRaw.openedAt === 0n || now + Number(cutoff) >= expiry);
  const tradeInterval = pollWhenClosed || !closed ? refetchInterval : false;

  const { data: live, refetch: refetchLive } = useReadContracts({
    allowFailure: false,
    contracts: [
      { ...contract, functionName: "getAccount", args: [exp, account] },
      { ...contract, functionName: "maxTotalCollateral" },
      { ...contract, functionName: "totalCollateral" },
    ],
    query: { enabled: enabled && expiry !== undefined, refetchInterval: tradeInterval },
  });
  const [accountRaw, maxTotalCollateral, totalCollateral] = live ?? [];
  // Room left under the book-wide deposit cap.
  const depositRoom =
    maxTotalCollateral === undefined || totalCollateral === undefined
      ? undefined
      : maxTotalCollateral > totalCollateral
        ? maxTotalCollateral - totalCollateral
        : 0n;

  // The index a fill would use now: the adapter's live index, or the funding total at this hour (a
  // funding book doesn't trade until the hour is reported). The adapter's is read in one multicall with its block's
  // time, so it can be carried to `now`: the watched block polls more slowly than the index, and an index ahead of the
  // clock quotes a fill that can't happen.
  const multicall3 = usePublicClient({ chainId })?.chain.contracts?.multicall3?.address;
  const { data: cumulativeRead } = useReadContracts({
    contracts: [
      { address: indexSource ?? zeroAddress, abi: CUMULATIVE_INDEX_ABI, functionName: "getCumulativeIndex", chainId },
      {
        address: multicall3 ?? zeroAddress,
        abi: MULTICALL3_TIMESTAMP_ABI,
        functionName: "getCurrentBlockTimestamp",
        chainId,
      },
    ],
    query: { enabled: !!indexSource && !funding, refetchInterval: tradeInterval },
  });
  const [indexRead, timeRead] = cumulativeRead ?? [];
  const cumulativeIndex = indexRead?.result;
  const indexTime = timeRead?.result === undefined ? undefined : Number(timeRead.result);
  const { data: latestHour } = useReadContract({
    address: indexSource ?? zeroAddress,
    abi: FUNDING_SOURCE_ABI,
    functionName: "latestFundingHour",
    chainId,
    query: { enabled: !!indexSource && funding, refetchInterval },
  });
  const latest = latestHour === undefined ? undefined : Number(latestHour);
  const { data: fundingIndices } = useReadContracts({
    allowFailure: false,
    contracts: [
      { ...fundingContract, functionName: "indexAt", args: [BigInt(hour)] },
      { ...fundingContract, functionName: "indexAt", args: [BigInt(Math.max(1, latest ?? 1) - 1)] },
      { ...fundingContract, functionName: "indexAt", args: [BigInt(latest ?? 0)] },
    ],
    query: { enabled: enabled && funding && latest !== undefined, refetchInterval },
  });
  // Trading on a funding book waits for the current hour's report.
  const awaitingHour = funding && fundingIndices !== undefined && !fundingIndices[0][1] ? hour : undefined;

  const sourceRate = useCurrentRate(
    profile,
    indexSource as string | undefined,
    chainId,
    fundingIndices,
    refetchInterval,
  );
  const readIndex = cumulativeIndex?.[1] ? cumulativeIndex[0] : undefined;
  // A mock index publishes no rate: its growth since the book's last checkpoint stands in.
  const indexRateBook = profile.currentRate === "index";
  const { data: checkpoint } = useReadContract({
    ...contract,
    functionName: "latestCheckpoint",
    query: { enabled: enabled && indexRateBook, refetchInterval },
  });
  const currentRate = indexRateBook
    ? checkpoint && readIndex !== undefined && indexTime !== undefined
      ? indexGrowthRate(Number(checkpoint[0]), checkpoint[1], indexTime, readIndex)
      : undefined
    : sourceRate;
  const index = funding
    ? fundingIndices?.[0][1]
      ? fundingIndices[0][0]
      : undefined
    : readIndex !== undefined && indexTime !== undefined && currentRate !== undefined
      ? carryIndex(readIndex, indexTime, now, currentRate)
      : readIndex;

  const { data: walletUsdc, refetch: refetchWallet } = useReadContract({
    address: collateralToken ?? zeroAddress,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [account],
    chainId,
    query: { enabled: !!collateralToken && !!address, refetchInterval: tradeInterval },
  });

  const {
    orders,
    loaded: ordersLoaded,
    answered: ordersAnswered,
    refetch: refetchOrders,
  } = useSeriesOrders(book, chainId, expiry, tradeInterval);

  const derived = useMemo(() => deriveBook(orders, address, now), [orders, address, now]);

  const fills = useSeriesFills(
    trades && expiry !== undefined ? book : undefined,
    chainId,
    expiry ?? 0,
    seriesRaw?.openedAt || undefined,
  );
  const traded = useMemo(() => {
    const byTick = new Map<number, bigint>();
    for (const f of fills) byTick.set(f.tick, (byTick.get(f.tick) ?? 0n) + f.notional);
    return byTick;
  }, [fills]);

  const refetch = () => {
    refetchSeries();
    void refetchLive();
    refetchOrders();
    void refetchWallet();
  };

  return {
    profile,
    book,
    chainId,
    now,
    /** Whether `now` is the chain's (its latest block's time) rather than, until a block arrives, this browser's clock. */
    chainTime: block !== undefined,
    /** The series trading now, or the next to open; undefined until the book's schedule has loaded. */
    expiry,
    /** Reading the book's schedule failed, so its series can't be known yet. */
    scheduleFailed,
    /** The book's kind-specific math, once its tick size (and a funding book's minRate) has loaded. */
    math,
    tickSize: tickSize as bigint | undefined,
    maxTick: maxTick === undefined ? undefined : Number(maxTick),
    cutoff: cutoff === undefined ? undefined : Number(cutoff),
    seriesLength: seriesLength === undefined ? undefined : Number(seriesLength),
    /** Half the settlement band's width (WAD per year) the book gives a new series. */
    bandHalfWidth: bandHalfWidth as bigint | undefined,
    indexSource: indexSource as string | undefined,
    /** The floating rate right now (WAD per year), from the book's source. */
    currentRate,
    /** The hour a funding book is waiting on before it can trade, if its report is missing. */
    awaitingHour,
    /** Every fill in this series so far, and the notional traded at each tick. */
    fills,
    traded,
    minOrderNotional: minOrderNotional as bigint | undefined,
    collateralToken: collateralToken as string | undefined,
    depositRoom,
    series: seriesRaw,
    prevExpiry,
    prevSeries: prevExpiry === undefined ? undefined : prevSeriesRaw,
    account: accountRaw as Account | undefined,
    index,
    walletUsdc,
    connected: !!address,
    /** Whether the series' order scan has finished once, so an empty side really has no orders. */
    /** Every order in the series is known (the log scan has reached the head), not just those seeded near the best prices. */
    ordersLoaded,
    /** The fullest view of the orders there is has arrived (useSeriesOrders' `answered`). */
    ordersAnswered,
    ...derived,
    refetch,
  };
};

/**
 * The book's floating rate right now, WAD per year: Aave's variable borrow rate, Comet's borrow rate at
 * its utilization, or the latest funding hour annualized (from the book's own index reads).
 */
const useCurrentRate = (
  profile: BookProfile,
  indexSource: string | undefined,
  chainId: number,
  fundingIndices: readonly (readonly [bigint, boolean])[] | undefined,
  refetchInterval: number,
) => {
  const source = indexSource ?? zeroAddress;
  const aave = profile.currentRate === "aave";
  const compound = profile.currentRate === "compound";

  const { data: aaveTarget } = useReadContracts({
    allowFailure: true,
    contracts: [
      { address: source, abi: AAVE_ADAPTER_ABI, functionName: "aavePool", chainId },
      { address: source, abi: AAVE_ADAPTER_ABI, functionName: "asset", chainId },
    ],
    query: { enabled: !!indexSource && aave },
  });
  const aavePool = aaveTarget?.[0]?.result;
  const aaveAsset = aaveTarget?.[1]?.result;
  const { data: reserve } = useReadContract({
    address: aavePool ?? zeroAddress,
    abi: AAVE_POOL_ABI,
    functionName: "getReserveData",
    args: [aaveAsset ?? zeroAddress],
    chainId,
    query: { enabled: aave && !!aavePool && !!aaveAsset, refetchInterval },
  });

  const { data: comet } = useReadContract({
    address: source,
    abi: COMPOUND_ADAPTER_ABI,
    functionName: "comet",
    chainId,
    query: { enabled: !!indexSource && compound },
  });
  const { data: utilization } = useReadContract({
    address: comet ?? zeroAddress,
    abi: COMET_ABI,
    functionName: "getUtilization",
    chainId,
    query: { enabled: compound && !!comet, refetchInterval },
  });
  const { data: perSecond } = useReadContract({
    address: comet ?? zeroAddress,
    abi: COMET_ABI,
    functionName: "getBorrowRate",
    args: [utilization ?? 0n],
    chainId,
    query: {
      enabled: compound && !!comet && utilization !== undefined,
      refetchInterval,
      // Utilization moves every block, so each poll re-keys this read: the same Comet's last rate stands until it lands.
      placeholderData: (previous, previousQuery) => {
        const key = previousQuery?.queryKey[1];
        return key?.address === comet && key?.chainId === chainId ? previous : undefined;
      },
    },
  });

  if (aave) return reserve ? aaveRate(reserve.currentVariableBorrowRate) : undefined;
  if (compound) return perSecond === undefined ? undefined : cometRate(BigInt(perSecond));
  // The last reported hour's funding: the index step into it, annualized.
  const [, before, last] = fundingIndices ?? [];
  if (!before?.[1] || !last?.[1]) return undefined;
  return fundingRate(before[0], last[0]);
};
